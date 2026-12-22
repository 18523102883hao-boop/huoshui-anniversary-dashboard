-- S4 收尾 · 同步脚本最小权限迁移（幂等、单事务；本文件不收回匿名权限）
--
-- 目标：把依赖 publishable/anon key 直读 public 表的本机/Orca 同步脚本迁移到最小权限 RPC：
--   1) 仅 assessment_task_ingester（及 service_role）可执行：
--      - public.assessment_sync_staff_roster()                 -> 花名册最小字段（id,name,role,active,is_test）
--      - public.assessment_sync_facts_tables(p_from,p_to)      -> 经营事实所需表字段（不暴露 raw/phone/avatar）
--      - public.assessment_sync_workload_upsert(p_records)     -> 校验花名册后幂等 upsert worklogs（(staff_name,log_date)）
--   2) 不修改既有业务表结构（仅补 worklogs 唯一索引 IF NOT EXISTS，与既有 20261012 迁移一致）；
--   3) 不触碰匿名权限；需先完成脚本迁移与实际同步对账，再执行 20261224_revoke_anon_public_reads.sql；
--   4) 可重复执行；错误自动回滚（末尾 NOTIFY pgrst 在提交后生效）。

BEGIN;

DO $precheck$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_task_ingester') THEN
    RAISE EXCEPTION '缺少 assessment_task_ingester 角色；请先执行 deploy/tasks-upstream.sql';
  END IF;
  IF to_regclass('public.staff') IS NULL OR to_regclass('public.worklogs') IS NULL
     OR to_regclass('public.wecom_deals') IS NULL OR to_regclass('public.targets') IS NULL
     OR to_regclass('public.settings') IS NULL OR to_regclass('public.wecom_sync_meta') IS NULL THEN
    RAISE EXCEPTION '缺少经营源表（staff/worklogs/wecom_deals/targets/settings/wecom_sync_meta）';
  END IF;
END
$precheck$;

-- 与既有 20261012_worklogs_unique.sql 对齐，保证 ON CONFLICT (staff_name, log_date) 可用
CREATE UNIQUE INDEX IF NOT EXISTS worklogs_staff_date_unique
  ON public.worklogs (staff_name, log_date);

-- 1) 花名册最小字段只读
CREATE OR REPLACE FUNCTION public.assessment_sync_staff_roster()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id,
    'name', s.name,
    'role', s.role,
    'active', s.active,
    'is_test', s.is_test
  ) ORDER BY s.id), '[]'::jsonb)
  FROM public.staff s;
$fn$;

-- 2) 经营事实所需表字段只读（替代原 6 个 anon REST 表查询；p_to 为开区间上界）
CREATE OR REPLACE FUNCTION public.assessment_sync_facts_tables(p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_from date := p_from;
  v_to date := p_to;
BEGIN
  IF v_from IS NULL OR v_to IS NULL OR v_from > v_to OR (v_to - v_from) > 92 THEN
    RAISE EXCEPTION '无效的日期区间' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object(
    'staff', public.assessment_sync_staff_roster(),
    'wecom_deals', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'dept', d.dept,
        'staff_name', d.staff_name,
        'deal_date', d.deal_date,
        'slot', d.slot,
        'product', d.product,
        'card_type', d.card_type,
        'attribute', d.attribute,
        'amount', d.amount,
        'synced_at', d.synced_at
      ) ORDER BY d.deal_date, d.id)
      FROM public.wecom_deals d
      WHERE d.deal_date >= v_from AND d.deal_date < v_to
    ), '[]'::jsonb),
    'worklogs', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'staff_name', w.staff_name,
        'log_date', w.log_date,
        'metrics', w.metrics,
        'created_at', w.created_at
      ) ORDER BY w.log_date, w.id)
      FROM public.worklogs w
      WHERE w.log_date >= v_from AND w.log_date < v_to
    ), '[]'::jsonb),
    'targets', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', t.id,
        'scope', t.scope,
        'dept', t.dept,
        'staff_id', t.staff_id,
        'metric', t.metric,
        'period', t.period,
        'target_value', t.target_value
      ) ORDER BY t.id)
      FROM public.targets t
    ), '[]'::jsonb),
    'settings', coalesce((
      SELECT jsonb_agg(jsonb_build_object('key', s.key, 'value', s.value) ORDER BY s.key)
      FROM public.settings s
    ), '[]'::jsonb),
    'wecom_sync_meta', coalesce((
      SELECT jsonb_agg(jsonb_build_object('key', m.key, 'value', m.value, 'updated_at', m.updated_at) ORDER BY m.key)
      FROM public.wecom_sync_meta m
    ), '[]'::jsonb)
  );
END
$fn$;

-- 3) 工作量日报幂等 upsert（RPC 内校验花名册；任一记录不匹配则整批不写）
CREATE OR REPLACE FUNCTION public.assessment_sync_workload_upsert(p_records jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  rec jsonb;
  v_count integer := 0;
  v_name text;
  v_date date;
  v_role text;
  v_metrics jsonb;
  v_member public.staff%ROWTYPE;
BEGIN
  IF p_records IS NULL OR jsonb_typeof(p_records) <> 'array' THEN
    RAISE EXCEPTION '记录须为数组' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_records) > 5000 THEN
    RAISE EXCEPTION '单批记录数量超出上限' USING ERRCODE = '22023';
  END IF;
  FOR rec IN SELECT value FROM jsonb_array_elements(p_records) LOOP
    IF jsonb_typeof(rec) <> 'object' THEN
      RAISE EXCEPTION '记录格式无效' USING ERRCODE = '22023';
    END IF;
    v_name := btrim(coalesce(rec->>'staff_name', ''));
    v_role := btrim(coalesce(rec->>'role', ''));
    v_metrics := rec->'metrics';
    IF v_name = '' OR length(v_name) > 60 OR (rec->>'log_date') IS NULL
       OR (rec->>'log_date') !~ '^\d{4}-\d{2}-\d{2}$'
       OR v_role NOT IN ('coach', 'sales')
       OR v_metrics IS NULL OR jsonb_typeof(v_metrics) <> 'object'
       OR length(v_metrics::text) > 100000 THEN
      RAISE EXCEPTION '工作量记录字段无效' USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_date := (rec->>'log_date')::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION '工作量记录日期无效' USING ERRCODE = '22023';
    END;
    SELECT * INTO v_member FROM public.staff s WHERE s.name = v_name LIMIT 1;
    IF NOT FOUND OR coalesce(v_member.is_test, false) IS TRUE
       OR v_member.active IS FALSE OR v_member.role IS DISTINCT FROM v_role THEN
      RAISE EXCEPTION '员工或部门映射不匹配，未写库' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.worklogs (staff_name, log_date, metrics, created_at)
    VALUES (v_name, v_date, v_metrics, now())
    ON CONFLICT (staff_name, log_date) DO UPDATE SET metrics = EXCLUDED.metrics;
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('count', v_count);
END
$fn$;

-- 最小权限授权：仅 ingester 与管理角色 service_role；不授予 anon/authenticated/经理/总监/桥角色
REVOKE ALL ON FUNCTION public.assessment_sync_staff_roster() FROM PUBLIC, anon, authenticated, service_role,
  assessment_director_reader, assessment_manager_reader, assessment_advisor_bridge;
REVOKE ALL ON FUNCTION public.assessment_sync_facts_tables(date, date) FROM PUBLIC, anon, authenticated, service_role,
  assessment_director_reader, assessment_manager_reader, assessment_advisor_bridge;
REVOKE ALL ON FUNCTION public.assessment_sync_workload_upsert(jsonb) FROM PUBLIC, anon, authenticated, service_role,
  assessment_director_reader, assessment_manager_reader, assessment_advisor_bridge;

GRANT EXECUTE ON FUNCTION public.assessment_sync_staff_roster() TO assessment_task_ingester, service_role;
GRANT EXECUTE ON FUNCTION public.assessment_sync_facts_tables(date, date) TO assessment_task_ingester, service_role;
GRANT EXECUTE ON FUNCTION public.assessment_sync_workload_upsert(jsonb) TO assessment_task_ingester, service_role;

DO $verify_matrix$
BEGIN
  IF has_function_privilege('anon', 'public.assessment_sync_staff_roster()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.assessment_sync_workload_upsert(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.assessment_sync_staff_roster()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.assessment_sync_workload_upsert(jsonb)', 'EXECUTE')
     OR has_function_privilege('assessment_director_reader', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
     OR has_function_privilege('assessment_manager_reader', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
     OR has_function_privilege('assessment_advisor_bridge', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
     OR NOT has_function_privilege('assessment_task_ingester', 'public.assessment_sync_staff_roster()', 'EXECUTE')
     OR NOT has_function_privilege('assessment_task_ingester', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
     OR NOT has_function_privilege('assessment_task_ingester', 'public.assessment_sync_workload_upsert(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Invalid sync least-privilege RPC permission matrix';
  END IF;
END
$verify_matrix$;

NOTIFY pgrst, 'reload schema';

COMMIT;
