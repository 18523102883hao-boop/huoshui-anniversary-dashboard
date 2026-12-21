-- Sales 28 本机自动化最小权限 SQL 迁移（幂等）
-- 严格边界：
-- 1. 仅新增 1 个严格只读 STABLE SECURITY DEFINER RPC：public.assessment_sales28_report_deals(date, date)
-- 2. 仅向既有最小权限角色 assessment_task_ingester 追加 3 个既有 RPC 的 EXECUTE 权限
-- 3. 严禁修改既有表结构、既有 18 个 RPC 函数体，严禁授予 mutate/report/bridge/tv 写管理或表直读权限
BEGIN;

DO $precheck$
BEGIN
  IF to_regclass('assessment_private.report_deals') IS NULL
     OR to_regclass('assessment_private.report_reconciled_days') IS NULL THEN
    RAISE EXCEPTION 'Missing report_deals or report_reconciled_days; apply report-upstream.sql first';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_task_ingester') THEN
    RAISE EXCEPTION 'Missing role assessment_task_ingester; apply tasks-upstream.sql first';
  END IF;
  IF to_regprocedure('public.assessment_upsert_manager_daily_reports(jsonb)') IS NULL
     OR to_regprocedure('public.assessment_director_manager_reports(date,date)') IS NULL
     OR to_regprocedure('public.assessment_director_tasks_list()') IS NULL THEN
    RAISE EXCEPTION 'Missing prerequisite RPCs; apply manager_daily_reports and tasks-upstream migrations first';
  END IF;
END
$precheck$;

-- 1. 新增严格只读 RPC：返回指定日期区间内非测试、未撤销的 report_deals 明细（绝不暴露 actor_id 或原始 input）
CREATE OR REPLACE FUNCTION public.assessment_sales28_report_deals(
  p_from date,
  p_to date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $sales28_report_deals$
DECLARE
  v_result jsonb;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR (p_to - p_from) > 62 THEN
    RAISE EXCEPTION 'Invalid report_deals date range' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'deal_date', r.deal_date,
    'dept', r.dept,
    'staff_id', r.staff_id,
    'staff_name', coalesce(nullif(btrim(s.name), ''), '未归属员工'),
    'product_name', r.product_name,
    'category', r.category,
    'amount_cents', r.amount_cents,
    'quantity', r.quantity,
    'deal_type', r.deal_type,
    'attribute', r.attribute,
    'is_reconciled', (rd.day IS NOT NULL),
    'created_at', r.created_at
  ) ORDER BY r.deal_date ASC, r.created_at ASC), '[]'::jsonb)
    INTO v_result
    FROM assessment_private.report_deals r
    LEFT JOIN public.staff s ON s.id::text = r.staff_id
    LEFT JOIN assessment_private.report_reconciled_days rd ON rd.day = r.deal_date
   WHERE r.deal_date BETWEEN p_from AND p_to
     AND coalesce(r.is_test, false) = false
     AND r.revoked_at IS NULL;

  RETURN v_result;
END
$sales28_report_deals$;

-- 收口新增只读 RPC 权限
REVOKE ALL ON FUNCTION public.assessment_sales28_report_deals(date, date)
  FROM PUBLIC, anon, authenticated;

DO $revoke_other_roles$
DECLARE
  r_name text;
BEGIN
  FOREACH r_name IN ARRAY ARRAY[
    'assessment_manager_reader',
    'assessment_deals_writer',
    'assessment_report_writer',
    'assessment_manager_reports_writer'
  ]
  LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r_name) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.assessment_sales28_report_deals(date, date) FROM %I', r_name);
    END IF;
  END LOOP;
END
$revoke_other_roles$;

GRANT EXECUTE ON FUNCTION public.assessment_sales28_report_deals(date, date)
  TO assessment_director_reader, assessment_task_ingester, service_role;

-- 2. 为本机既有最小权限角色 assessment_task_ingester 仅追加以下 3 个既有 RPC 执行权
GRANT EXECUTE ON FUNCTION public.assessment_upsert_manager_daily_reports(jsonb) TO assessment_task_ingester;
GRANT EXECUTE ON FUNCTION public.assessment_director_manager_reports(date, date) TO assessment_task_ingester;
GRANT EXECUTE ON FUNCTION public.assessment_director_tasks_list() TO assessment_task_ingester;

-- 3. 权限矩阵自检（禁止项与放行项双重锁死）
DO $verify_sales28_local_grants$
DECLARE
  v_report_deals regprocedure := 'public.assessment_sales28_report_deals(date,date)'::regprocedure;
  v_upsert regprocedure := 'public.assessment_upsert_manager_daily_reports(jsonb)'::regprocedure;
  v_mgr_read regprocedure := 'public.assessment_director_manager_reports(date,date)'::regprocedure;
  v_tasks_list regprocedure := 'public.assessment_director_tasks_list()'::regprocedure;
  v_tasks_mutate regprocedure := to_regprocedure('public.assessment_director_task_mutate(text,jsonb)');
  v_report_fn regprocedure := to_regprocedure('public.assessment_report(text,text,jsonb)');
  v_bridge_fn regprocedure := to_regprocedure('public.assessment_report_bridge(text,text,jsonb)');
  v_tv_manage regprocedure := to_regprocedure('public.assessment_tv_manage_devices(text,jsonb)');
BEGIN
  IF has_function_privilege('anon', v_report_deals, 'EXECUTE')
     OR has_function_privilege('authenticated', v_report_deals, 'EXECUTE')
     OR NOT has_function_privilege('assessment_director_reader', v_report_deals, 'EXECUTE')
     OR NOT has_function_privilege('assessment_task_ingester', v_report_deals, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_report_deals, 'EXECUTE') THEN
    RAISE EXCEPTION 'Invalid ACL on assessment_sales28_report_deals';
  END IF;

  IF NOT has_function_privilege('assessment_task_ingester', v_upsert, 'EXECUTE')
     OR NOT has_function_privilege('assessment_task_ingester', v_mgr_read, 'EXECUTE')
     OR NOT has_function_privilege('assessment_task_ingester', v_tasks_list, 'EXECUTE') THEN
    RAISE EXCEPTION 'Missing expected RPC grants for assessment_task_ingester';
  END IF;

  IF has_function_privilege('anon', v_upsert, 'EXECUTE')
     OR has_function_privilege('authenticated', v_upsert, 'EXECUTE')
     OR has_function_privilege('anon', v_mgr_read, 'EXECUTE')
     OR has_function_privilege('authenticated', v_mgr_read, 'EXECUTE')
     OR has_function_privilege('anon', v_tasks_list, 'EXECUTE')
     OR has_function_privilege('authenticated', v_tasks_list, 'EXECUTE') THEN
    RAISE EXCEPTION 'Unexpected anon/authenticated grant detected';
  END IF;

  IF (v_tasks_mutate IS NOT NULL AND has_function_privilege('assessment_task_ingester', v_tasks_mutate, 'EXECUTE'))
     OR (v_report_fn IS NOT NULL AND has_function_privilege('assessment_task_ingester', v_report_fn, 'EXECUTE'))
     OR (v_bridge_fn IS NOT NULL AND has_function_privilege('assessment_task_ingester', v_bridge_fn, 'EXECUTE'))
     OR (v_tv_manage IS NOT NULL AND has_function_privilege('assessment_task_ingester', v_tv_manage, 'EXECUTE')) THEN
    RAISE EXCEPTION 'Forbidden write/admin RPC granted to assessment_task_ingester';
  END IF;

  IF has_table_privilege('assessment_task_ingester', 'assessment_private.report_deals', 'SELECT, INSERT, UPDATE, DELETE')
     OR has_table_privilege('assessment_task_ingester', 'assessment_private.manager_daily_reports', 'SELECT, INSERT, UPDATE, DELETE')
     OR has_table_privilege('assessment_task_ingester', 'assessment_private.tasks', 'SELECT, INSERT, UPDATE, DELETE') THEN
    RAISE EXCEPTION 'Forbidden direct table privilege granted to assessment_task_ingester';
  END IF;
END
$verify_sales28_local_grants$;

NOTIFY pgrst, 'reload schema';
COMMIT;
