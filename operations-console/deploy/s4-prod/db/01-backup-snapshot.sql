-- S4 上线前只读备份快照（不修改任何对象/数据；可重复执行）
-- 用法：在 Supabase SQL Editor 执行，将结果整体复制/下载保存为
--       s4_pre_backup_<YYYYMMDDTHHMMSSZ>.json（受控保存，不写入仓库/日志）。
-- 覆盖：
--   1) public.assessment_director_task_mutate(text, jsonb) 当前完整定义、属主、ACL；
--   2) public 下全部 assessment_* 函数签名/属主/ACL/prosrc md5；
--   3) assessment_private schema 及其全部表、列、约束、索引、RLS、ACL、策略、函数定义；
--   4) assessment_* 角色属性及成员关系；
--   5) S4 将新增的 advisor_* RPC/表/角色当前是否已存在（用于判断迁移前状态/幂等重跑）；
--   6) assessment_private.tasks 的 source_dedupe_key 使用计数；
--   7) 既有 20261221 迁移标记 RPC 是否存在。
-- 若本机/跳板机具备 pg_dump 与 PROD_DB_URL，另建议执行（完整逻辑备份，受控保存）：
--   pg_dump "$PROD_DB_URL" --schema=assessment_private --format=custom \
--     --file="s4_pre_assessment_private_$(date -u +%Y%m%dT%H%M%SZ).dump"
-- 或使用 Supabase 控制台 Database → Backups 创建一次手动备份。

WITH target_fn AS (
  SELECT to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') AS foid
)
SELECT jsonb_pretty(jsonb_build_object(
  'captured_at', now(),
  'database', current_database(),
  'current_user', current_user,
  'task_mutate_function', (
    SELECT jsonb_build_object(
      'signature', p.oid::regprocedure::text,
      'owner', pg_get_userbyid(p.proowner),
      'acl', p.proacl::text[],
      'definition', pg_get_functiondef(p.oid)
    )
    FROM target_fn t
    JOIN pg_proc p ON p.oid = t.foid
  ),
  'public_assessment_functions', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'signature', p.oid::regprocedure::text,
      'owner', pg_get_userbyid(p.proowner),
      'acl', p.proacl::text[],
      'security_definer', p.prosecdef,
      'prosrc_md5', md5(p.prosrc)
    ) ORDER BY p.oid::regprocedure::text), '[]'::jsonb)
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'assessment\_%' AND p.prokind = 'f'
  ),
  'schema_assessment_private', (
    SELECT jsonb_build_object(
      'owner', pg_get_userbyid(n.nspowner),
      'acl', n.nspacl::text[]
    )
    FROM pg_namespace n WHERE n.nspname = 'assessment_private'
  ),
  'assessment_private_tables', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'table', c.relname,
      'owner', pg_get_userbyid(c.relowner),
      'rls_enabled', c.relrowsecurity,
      'force_rls', c.relforcerowsecurity,
      'acl', c.relacl::text[],
      'columns', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
          'name', a.attname,
          'type', format_type(a.atttypid, a.atttypmod),
          'not_null', a.attnotnull,
          'default', pg_get_expr(ad.adbin, ad.adrelid)
        ) ORDER BY a.attnum), '[]'::jsonb)
        FROM pg_attribute a
        LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      ),
      'constraints', (
        SELECT coalesce(jsonb_agg(con.conname || ' :: ' || pg_get_constraintdef(con.oid) ORDER BY con.conname), '[]'::jsonb)
        FROM pg_constraint con WHERE con.conrelid = c.oid
      ),
      'indexes', (
        SELECT coalesce(jsonb_agg(indexdef ORDER BY indexname), '[]'::jsonb)
        FROM pg_indexes WHERE schemaname = 'assessment_private' AND tablename = c.relname
      )
    ) ORDER BY c.relname), '[]'::jsonb)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'assessment_private' AND c.relkind = 'r'
  ),
  'assessment_private_functions', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'signature', p.oid::regprocedure::text,
      'owner', pg_get_userbyid(p.proowner),
      'acl', p.proacl::text[],
      'definition', pg_get_functiondef(p.oid)
    ) ORDER BY p.oid::regprocedure::text), '[]'::jsonb)
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'assessment_private' AND p.prokind = 'f'
  ),
  'assessment_private_policies', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'table', tablename,
      'policy', policyname,
      'cmd', cmd,
      'roles', roles,
      'qual', qual,
      'with_check', with_check
    ) ORDER BY tablename, policyname), '[]'::jsonb)
    FROM pg_policies WHERE schemaname = 'assessment_private'
  ),
  'roles', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'rolname', rolname,
      'rolsuper', rolsuper,
      'rolcanlogin', rolcanlogin,
      'rolinherit', rolinherit,
      'rolbypassrls', rolbypassrls
    ) ORDER BY rolname), '[]'::jsonb)
    FROM pg_roles
    WHERE rolname LIKE 'assessment\_%' OR rolname = 'authenticator'
  ),
  'role_memberships', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'role', r.rolname,
      'member', m.rolname,
      'grantor', pg_get_userbyid(am.grantor)
    ) ORDER BY r.rolname, m.rolname), '[]'::jsonb)
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid
    JOIN pg_roles m ON m.oid = am.member
    WHERE r.rolname LIKE 'assessment\_%' OR m.rolname LIKE 'assessment\_%' OR r.rolname = 'authenticator'
  ),
  'existing_s4_objects_before_migration', jsonb_build_object(
    'brief_rpc', to_regprocedure('public.assessment_director_advisor_brief_latest(text)')::text,
    'job_submit_rpc', to_regprocedure('public.assessment_director_advisor_job_submit(text,text,text,text,jsonb,jsonb,jsonb,integer)')::text,
    'job_status_rpc', to_regprocedure('public.assessment_director_advisor_job_status(uuid,text)')::text,
    'claim_rpc', to_regprocedure('public.assessment_advisor_bridge_claim(text)')::text,
    'complete_rpc', to_regprocedure('public.assessment_advisor_bridge_complete(uuid,text,jsonb)')::text,
    'fail_rpc', to_regprocedure('public.assessment_advisor_bridge_fail(uuid,text,text,text)')::text,
    'put_brief_rpc', to_regprocedure('public.assessment_advisor_bridge_put_brief(jsonb)')::text,
    'put_effect_rpc', to_regprocedure('public.assessment_advisor_bridge_put_effect(jsonb)')::text,
    'briefs_table', to_regclass('assessment_private.advisor_briefs')::text,
    'jobs_table', to_regclass('assessment_private.advisor_jobs')::text,
    'effects_table', to_regclass('assessment_private.advisor_effect_observations')::text,
    'bridge_role_exists', EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'assessment_advisor_bridge')
  ),
  'tasks_dedupe_usage', (
    SELECT jsonb_build_object(
      'total', count(*),
      'with_key', count(*) FILTER (WHERE source_dedupe_key IS NOT NULL),
      'advisor_key', count(*) FILTER (WHERE source_dedupe_key LIKE 'advisor:%')
    )
    FROM assessment_private.tasks
  ),
  'prior_20261221_migrations_present', jsonb_build_object(
    'manager_daily_reports_rpc', to_regprocedure('public.assessment_director_manager_reports(date,date)') IS NOT NULL,
    'sales28_report_deals_rpc', to_regprocedure('public.assessment_sales28_report_deals(date,date)') IS NOT NULL,
    'upsert_manager_daily_reports_rpc', to_regprocedure('public.assessment_upsert_manager_daily_reports(jsonb)') IS NOT NULL
  )
)) AS s4_pre_backup_snapshot;
