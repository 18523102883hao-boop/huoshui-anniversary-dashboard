-- S4 收尾 · 精准收回历史匿名读取权限（幂等、单事务；仅在前置迁移与实际同步对账通过后执行）
--
-- 前置：
--   1) 已执行 operations-console/sql/20261223_sync_least_privilege.sql（最小权限同步 RPC）；
--   2) 已同步部署并实际运行新脚本完成同步对账（确认业务不再依赖 anon 直读 public 表）；
--   3) 已备份现有策略/授权（00 快照或运维记录）。
--
-- 收回范围（精准限定为以下 8 张历史公开表及其依赖视图；不触碰 assessment_private、不改表结构）：
--   public.deals, public.staff, public.products, public.targets,
--   public.worklogs, public.settings, public.wecom_deals, public.wecom_sync_meta
-- 以及 storage.objects 上遗留的 deal-media 匿名上传/读取策略（deal_media_anon_insert / deal_media_anon_select）。
-- 说明：收回后匿名/登录用户（anon/authenticated）直接 REST 读写这些表一律被拒；
--       管理中枢（4178/4179 BFF）、报表/TV（SECURITY DEFINER RPC）与最小权限同步脚本（assessment_task_ingester RPC）不受影响。
--       历史静态站点（huoshui-anniversary.app.workbuddy.host）与依赖 publishable key 的旧预览页不再能直读 Supabase。
-- 可重复执行；失败自动回滚；末尾 NOTIFY pgrst 在提交后生效。

BEGIN;

DO $precheck$
BEGIN
  IF to_regprocedure('public.assessment_sync_staff_roster()') IS NULL
     OR to_regprocedure('public.assessment_sync_facts_tables(date,date)') IS NULL
     OR to_regprocedure('public.assessment_sync_workload_upsert(jsonb)') IS NULL THEN
    RAISE EXCEPTION '请先执行 20261223_sync_least_privilege.sql 并完成同步脚本迁移';
  END IF;
  IF to_regclass('public.deals') IS NULL OR to_regclass('public.staff') IS NULL
     OR to_regclass('public.products') IS NULL OR to_regclass('public.targets') IS NULL
     OR to_regclass('public.worklogs') IS NULL OR to_regclass('public.settings') IS NULL
     OR to_regclass('public.wecom_deals') IS NULL OR to_regclass('public.wecom_sync_meta') IS NULL THEN
    RAISE EXCEPTION '历史公开表缺失，停止收权';
  END IF;
END
$precheck$;

-- 1) 收回 8 张公开表及全部依赖视图的表级/列级权限，并移除引用 anon/public 的遗留策略
DO $lock_public_sources$
DECLARE
  relation record;
  policy_row record;
BEGIN
  FOR relation IN
    WITH RECURSIVE source_relation(oid) AS (
      SELECT unnest(ARRAY[
        'public.deals'::regclass, 'public.staff'::regclass, 'public.products'::regclass,
        'public.targets'::regclass, 'public.worklogs'::regclass, 'public.settings'::regclass,
        'public.wecom_deals'::regclass, 'public.wecom_sync_meta'::regclass
      ])::oid
      UNION
      SELECT rw.ev_class FROM source_relation s
      JOIN pg_depend d ON d.refobjid = s.oid AND d.refclassid = 'pg_class'::regclass
      JOIN pg_rewrite rw ON rw.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
    )
    SELECT c.oid, n.nspname, c.relname, c.relkind,
      (SELECT string_agg(quote_ident(a.attname), ', ') FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
    FROM source_relation s
    JOIN pg_class c ON c.oid = s.oid
    JOIN pg_namespace n ON n.oid = c.relnamespace
  LOOP
    IF relation.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC, anon, authenticated', relation.nspname, relation.relname);
      IF relation.cols IS NOT NULL THEN
        EXECUTE format('REVOKE SELECT (%s) ON TABLE %I.%I FROM PUBLIC, anon, authenticated',
          relation.cols, relation.nspname, relation.relname);
      END IF;
      FOR policy_row IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = relation.nspname AND tablename = relation.relname
          AND ('anon' = ANY (roles) OR 'public' = ANY (roles))
      LOOP
        EXECUTE format('DROP POLICY %I ON %I.%I', policy_row.policyname, relation.nspname, relation.relname);
      END LOOP;
    END IF;
  END LOOP;
END
$lock_public_sources$;

-- 2) 收回历史 deal-media 存储桶的匿名策略（只删两条匿名策略，不影响其他桶/角色）
DO $drop_legacy_storage_policies$
DECLARE
  policy_name text;
BEGIN
  FOREACH policy_name IN ARRAY ARRAY['deal_media_anon_insert', 'deal_media_anon_select'] LOOP
    IF EXISTS (SELECT FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = policy_name) THEN
      EXECUTE format('DROP POLICY %I ON storage.objects', policy_name);
    END IF;
  END LOOP;
END
$drop_legacy_storage_policies$;

-- 3) 串联收口：任何引用经营源表的 SECURITY DEFINER 函数都不得被 anon/authenticated 执行
DO $lock_legacy_rpc$
DECLARE
  routine record;
BEGIN
  FOR routine IN
    SELECT p.oid, p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.prosecdef
      AND p.prosrc ~* '\m(wecom_deals|staff|targets|worklogs|wecom_sync_meta|deals|products|settings)\M'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', routine.signature);
  END LOOP;
END
$lock_legacy_rpc$;

-- 4) 验证：匿名/登录用户不得读取或写入上述 8 张公开表；不得残留匿名策略；最小权限同步 RPC 授权矩阵保持不变
DO $verify_anon_denied$
DECLARE
  relation record;
  r_name text;
  fn_sig text;
BEGIN
  FOR relation IN
    SELECT c.oid, n.nspname, c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = ANY (ARRAY[
      'public.deals'::regclass, 'public.staff'::regclass, 'public.products'::regclass,
      'public.targets'::regclass, 'public.worklogs'::regclass, 'public.settings'::regclass,
      'public.wecom_deals'::regclass, 'public.wecom_sync_meta'::regclass
    ])
  LOOP
    FOREACH r_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(r_name, relation.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
         OR has_any_column_privilege(r_name, relation.oid, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION '匿名/登录角色仍可访问 public.%', relation.relname;
      END IF;
    END LOOP;
    IF EXISTS (
      SELECT FROM pg_policies
      WHERE schemaname = relation.nspname AND tablename = relation.relname
        AND ('anon' = ANY (roles) OR 'public' = ANY (roles))
    ) THEN
      RAISE EXCEPTION 'public.% 仍存在匿名/公开策略', relation.relname;
    END IF;
  END LOOP;

  IF EXISTS (SELECT FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
             AND policyname IN ('deal_media_anon_insert', 'deal_media_anon_select')) THEN
    RAISE EXCEPTION 'storage.objects 仍存在遗留 deal-media 匿名策略';
  END IF;

  FOREACH fn_sig IN ARRAY ARRAY[
    'public.assessment_sync_staff_roster()',
    'public.assessment_sync_facts_tables(date,date)',
    'public.assessment_sync_workload_upsert(jsonb)'
  ] LOOP
    IF has_function_privilege('anon', fn_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', fn_sig, 'EXECUTE')
       OR NOT has_function_privilege('assessment_task_ingester', fn_sig, 'EXECUTE') THEN
      RAISE EXCEPTION '最小权限同步 RPC 授权矩阵异常：%', fn_sig;
    END IF;
  END LOOP;
END
$verify_anon_denied$;

NOTIFY pgrst, 'reload schema';

COMMIT;
