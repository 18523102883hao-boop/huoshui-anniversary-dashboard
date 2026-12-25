-- 经理日报（《每日工作汇报（销售业绩）》）幂等 SQL 迁移
-- 注意：仅创建隔离表 assessment_private.manager_daily_reports 与 2 个最小权限 RPC，
-- 严禁修改既有旧表结构、严禁修改现有 16 个 assessment_* RPC 或其 ACL。
-- 启用 RLS（default-deny），不向 anon / authenticated / assessment_manager_reader 开放任何读写权限。
BEGIN;

CREATE SCHEMA IF NOT EXISTS assessment_private;
REVOKE ALL ON SCHEMA assessment_private FROM PUBLIC, anon, authenticated;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_director_reader') THEN
    CREATE ROLE assessment_director_reader NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_manager_reader') THEN
    CREATE ROLE assessment_manager_reader NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_manager_reports_writer') THEN
    CREATE ROLE assessment_manager_reports_writer NOLOGIN NOINHERIT;
  END IF;
END
$roles$;

ALTER ROLE assessment_director_reader NOLOGIN NOINHERIT;
ALTER ROLE assessment_manager_reader NOLOGIN NOINHERIT;
ALTER ROLE assessment_manager_reports_writer NOLOGIN NOINHERIT;

GRANT assessment_director_reader, assessment_manager_reader, assessment_manager_reports_writer TO authenticator;
GRANT USAGE ON SCHEMA public TO assessment_director_reader, assessment_manager_reader, assessment_manager_reports_writer;

CREATE TABLE IF NOT EXISTS assessment_private.manager_daily_reports (
  id bigserial PRIMARY KEY,
  manager_wecom_id text NOT NULL CHECK (length(btrim(manager_wecom_id)) BETWEEN 1 AND 128),
  manager_name text NOT NULL CHECK (length(btrim(manager_name)) BETWEEN 1 AND 64),
  dept text NOT NULL CHECK (length(btrim(dept)) BETWEEN 1 AND 64),
  report_date date NOT NULL,
  self_daily_sales numeric(18,2),
  self_mtd_sales numeric(18,2),
  self_monthly_target numeric(18,2),
  today_work text,
  tomorrow_plan text,
  work_types text[] NOT NULL DEFAULT '{}'::text[],
  estimated_hours numeric(10,2),
  item_count integer,
  saturation text,
  raw_record jsonb NOT NULL DEFAULT '{}'::jsonb,
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT manager_daily_reports_wecom_date_key UNIQUE (manager_wecom_id, report_date)
);

CREATE INDEX IF NOT EXISTS idx_manager_daily_reports_date_dept
  ON assessment_private.manager_daily_reports (report_date DESC, dept);

-- 强制启用 RLS 且保持 default-deny（不添加任何放开给 anon / manager / PUBLIC 的 policy）
ALTER TABLE assessment_private.manager_daily_reports ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE assessment_private.manager_daily_reports
  FROM PUBLIC, anon, authenticated,
       assessment_director_reader, assessment_manager_reader, assessment_manager_reports_writer;
REVOKE ALL ON SEQUENCE assessment_private.manager_daily_reports_id_seq
  FROM PUBLIC, anon, authenticated,
       assessment_director_reader, assessment_manager_reader, assessment_manager_reports_writer;

DO $revoke_other_roles$
DECLARE
  r_name text;
BEGIN
  FOREACH r_name IN ARRAY ARRAY['assessment_deals_writer', 'assessment_report_writer', 'assessment_task_ingester']
  LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE assessment_private.manager_daily_reports FROM %I', r_name);
      EXECUTE format('REVOKE ALL ON SEQUENCE assessment_private.manager_daily_reports_id_seq FROM %I', r_name);
    END IF;
  END LOOP;
END
$revoke_other_roles$;

-- 1. 受控幂等写入 RPC（仅授权给 service_role 与 assessment_manager_reports_writer）
CREATE OR REPLACE FUNCTION public.assessment_upsert_manager_daily_reports(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $upsert$
DECLARE
  v_item jsonb;
  v_idx integer := 0;
  v_total integer := 0;
  v_inserted integer := 0;
  v_updated integer := 0;
  v_wecom_id text;
  v_name text;
  v_dept text;
  v_report_date date;
  v_daily_sales numeric(18,2);
  v_mtd_sales numeric(18,2);
  v_monthly_target numeric(18,2);
  v_today_work text;
  v_tomorrow_plan text;
  v_work_types text[];
  v_estimated_hours numeric(10,2);
  v_item_count integer;
  v_saturation text;
  v_raw_record jsonb;
  v_synced_at timestamptz;
  v_seen_keys text[] := ARRAY[]::text[];
  v_key text;
  v_is_insert boolean;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_rows must be a jsonb array' USING ERRCODE = '22023';
  END IF;

  v_total := jsonb_array_length(p_rows);
  IF v_total = 0 THEN
    RETURN jsonb_build_object('upserted', 0, 'inserted', 0, 'updated', 0);
  END IF;
  IF v_total > 1000 THEN
    RAISE EXCEPTION 'p_rows batch exceeds 1000 rows' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_rows)
  LOOP
    v_idx := v_idx + 1;
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'row % must be a jsonb object', v_idx USING ERRCODE = '22023';
    END IF;

    v_wecom_id := nullif(btrim(v_item->>'manager_wecom_id'), '');
    v_name := nullif(btrim(v_item->>'manager_name'), '');
    v_dept := nullif(btrim(v_item->>'dept'), '');
    IF v_wecom_id IS NULL OR length(v_wecom_id) > 128
       OR v_name IS NULL OR length(v_name) > 64
       OR v_dept IS NULL OR length(v_dept) > 64 THEN
      RAISE EXCEPTION 'row % missing or invalid manager identity fields', v_idx USING ERRCODE = '22023';
    END IF;

    IF nullif(btrim(v_item->>'report_date'), '') IS NULL THEN
      RAISE EXCEPTION 'row % missing report_date', v_idx USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_report_date := (v_item->>'report_date')::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'row % has invalid report_date', v_idx USING ERRCODE = '22023';
    END;

    -- 检查单批内部是否存在重复 (manager_wecom_id, report_date)
    v_key := v_wecom_id || E'\x1f' || v_report_date::text;
    IF v_key = ANY(v_seen_keys) THEN
      RAISE EXCEPTION 'duplicate (manager_wecom_id, report_date) in batch at row %', v_idx USING ERRCODE = '22023';
    END IF;
    v_seen_keys := array_append(v_seen_keys, v_key);

    -- 校验可选数值字段
    BEGIN
      v_daily_sales := CASE WHEN nullif(btrim(v_item->>'self_daily_sales'), '') IS NULL THEN NULL ELSE (v_item->>'self_daily_sales')::numeric(18,2) END;
      v_mtd_sales := CASE WHEN nullif(btrim(v_item->>'self_mtd_sales'), '') IS NULL THEN NULL ELSE (v_item->>'self_mtd_sales')::numeric(18,2) END;
      v_monthly_target := CASE WHEN nullif(btrim(v_item->>'self_monthly_target'), '') IS NULL THEN NULL ELSE (v_item->>'self_monthly_target')::numeric(18,2) END;
      v_estimated_hours := CASE WHEN nullif(btrim(v_item->>'estimated_hours'), '') IS NULL THEN NULL ELSE (v_item->>'estimated_hours')::numeric(10,2) END;
      v_item_count := CASE WHEN nullif(btrim(v_item->>'item_count'), '') IS NULL THEN NULL ELSE (v_item->>'item_count')::integer END;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'row % has invalid numeric field', v_idx USING ERRCODE = '22023';
    END;

    -- 校验 work_types：缺失或 null 归为空数组，非数组直接报错
    IF NOT (v_item ? 'work_types') OR jsonb_typeof(v_item->'work_types') = 'null' THEN
      v_work_types := '{}'::text[];
    ELSIF jsonb_typeof(v_item->'work_types') = 'array' THEN
      IF EXISTS (
        SELECT FROM jsonb_array_elements(v_item->'work_types') elem
        WHERE jsonb_typeof(elem) <> 'string'
      ) THEN
        RAISE EXCEPTION 'row % work_types elements must be strings', v_idx USING ERRCODE = '22023';
      END IF;
      SELECT coalesce(array_agg(elem_text), '{}'::text[])
        INTO v_work_types
        FROM jsonb_array_elements_text(v_item->'work_types') AS elem_text;
    ELSE
      RAISE EXCEPTION 'row % work_types must be an array', v_idx USING ERRCODE = '22023';
    END IF;

    -- 校验 raw_record：缺失或 null 归为空对象，非对象直接报错
    IF NOT (v_item ? 'raw_record') OR jsonb_typeof(v_item->'raw_record') = 'null' THEN
      v_raw_record := '{}'::jsonb;
    ELSIF jsonb_typeof(v_item->'raw_record') = 'object' THEN
      v_raw_record := v_item->'raw_record';
    ELSE
      RAISE EXCEPTION 'row % raw_record must be an object', v_idx USING ERRCODE = '22023';
    END IF;

    v_today_work := v_item->>'today_work';
    v_tomorrow_plan := v_item->>'tomorrow_plan';
    v_saturation := v_item->>'saturation';

    BEGIN
      v_synced_at := CASE WHEN nullif(btrim(v_item->>'synced_at'), '') IS NULL THEN now() ELSE (v_item->>'synced_at')::timestamptz END;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'row % has invalid synced_at', v_idx USING ERRCODE = '22023';
    END;

    INSERT INTO assessment_private.manager_daily_reports (
      manager_wecom_id, manager_name, dept, report_date,
      self_daily_sales, self_mtd_sales, self_monthly_target,
      today_work, tomorrow_plan, work_types,
      estimated_hours, item_count, saturation,
      raw_record, synced_at, created_at, updated_at
    ) VALUES (
      v_wecom_id, v_name, v_dept, v_report_date,
      v_daily_sales, v_mtd_sales, v_monthly_target,
      v_today_work, v_tomorrow_plan, v_work_types,
      v_estimated_hours, v_item_count, v_saturation,
      v_raw_record, v_synced_at, now(), now()
    )
    ON CONFLICT (manager_wecom_id, report_date) DO UPDATE SET
      manager_name = EXCLUDED.manager_name,
      dept = EXCLUDED.dept,
      self_daily_sales = EXCLUDED.self_daily_sales,
      self_mtd_sales = EXCLUDED.self_mtd_sales,
      self_monthly_target = EXCLUDED.self_monthly_target,
      today_work = EXCLUDED.today_work,
      tomorrow_plan = EXCLUDED.tomorrow_plan,
      work_types = EXCLUDED.work_types,
      estimated_hours = EXCLUDED.estimated_hours,
      item_count = EXCLUDED.item_count,
      saturation = EXCLUDED.saturation,
      raw_record = EXCLUDED.raw_record,
      synced_at = EXCLUDED.synced_at,
      updated_at = pg_catalog.clock_timestamp()
    RETURNING (xmax = 0) INTO v_is_insert;

    IF v_is_insert THEN
      v_inserted := v_inserted + 1;
    ELSE
      v_updated := v_updated + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('upserted', v_total, 'inserted', v_inserted, 'updated', v_updated);
END
$upsert$;

-- 源级状态记录独立于日报正文，失败和零行成功也可记录。
CREATE TABLE IF NOT EXISTS assessment_private.manager_report_source_health (
  source text PRIMARY KEY CHECK (source IN ('legacy', 'market')),
  status text NOT NULL CHECK (status IN (
    'ok', 'not_configured', 'failed_config', 'failed_read', 'failed_transform', 'failed_validation', 'failed_write'
  )),
  attempted_at timestamptz NOT NULL,
  last_success_at timestamptz,
  success_through_date date
);
ALTER TABLE assessment_private.manager_report_source_health ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assessment_private.manager_report_source_health FROM PUBLIC, anon, authenticated, service_role,
  assessment_director_reader, assessment_manager_reader, assessment_manager_reports_writer;

CREATE OR REPLACE FUNCTION public.assessment_set_manager_report_source_health(
  p_source text, p_status text, p_attempted_at timestamptz, p_through_date date
) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $health$
  INSERT INTO assessment_private.manager_report_source_health AS h
    (source, status, attempted_at, last_success_at, success_through_date)
  VALUES (p_source, p_status, p_attempted_at,
    CASE WHEN p_status = 'ok' THEN p_attempted_at END,
    CASE WHEN p_status = 'ok' THEN p_through_date END)
  ON CONFLICT (source) DO UPDATE SET
    status = CASE WHEN h.attempted_at <= EXCLUDED.attempted_at THEN EXCLUDED.status ELSE h.status END,
    attempted_at = greatest(h.attempted_at, EXCLUDED.attempted_at),
    last_success_at = greatest(h.last_success_at, EXCLUDED.last_success_at),
    success_through_date = greatest(h.success_through_date, EXCLUDED.success_through_date)
  WHERE h.attempted_at <= EXCLUDED.attempted_at
     OR h.last_success_at IS NULL OR h.last_success_at < EXCLUDED.last_success_at;
$health$;
REVOKE ALL ON FUNCTION public.assessment_set_manager_report_source_health(text, text, timestamptz, date)
  FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader, assessment_manager_reports_writer;
GRANT EXECUTE ON FUNCTION public.assessment_set_manager_report_source_health(text, text, timestamptz, date)
  TO service_role, assessment_manager_reports_writer;

-- 2. 总监只读查询 RPC（仅授权给 assessment_director_reader 与 service_role）
CREATE OR REPLACE FUNCTION public.assessment_director_manager_reports(
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $read$
DECLARE
  v_to date := coalesce(p_to, (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date);
  v_from date := coalesce(p_from, v_to - 30);
  v_rows jsonb;
BEGIN
  IF v_to < v_from OR (v_to - v_from) > 366 THEN
    RAISE EXCEPTION 'Invalid report date range' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'manager_wecom_id', r.manager_wecom_id,
    'manager_name', r.manager_name,
    'dept', r.dept,
    'report_date', r.report_date,
    'self_daily_sales', r.self_daily_sales,
    'self_mtd_sales', r.self_mtd_sales,
    'self_monthly_target', r.self_monthly_target,
    'today_work', r.today_work,
    'tomorrow_plan', r.tomorrow_plan,
    'work_types', to_jsonb(r.work_types),
    'estimated_hours', r.estimated_hours,
    'item_count', r.item_count,
    'saturation', r.saturation,
    'raw_record', r.raw_record,
    'synced_at', r.synced_at,
    'created_at', r.created_at,
    'updated_at', r.updated_at
  ) ORDER BY r.report_date DESC, r.dept ASC, r.manager_name ASC), '[]'::jsonb)
    INTO v_rows
    FROM assessment_private.manager_daily_reports r
   WHERE r.report_date BETWEEN v_from AND v_to;

  RETURN jsonb_build_object(
    'from', v_from,
    'to', v_to,
    'count', jsonb_array_length(v_rows),
    'source_health', coalesce((
      SELECT jsonb_object_agg(h.source, to_jsonb(h) - 'source')
      FROM assessment_private.manager_report_source_health h
    ), '{}'::jsonb),
    'rows', v_rows
  );
END
$read$;

-- 最小权限授权矩阵
REVOKE ALL ON FUNCTION
  public.assessment_upsert_manager_daily_reports(jsonb),
  public.assessment_director_manager_reports(date, date)
FROM PUBLIC, anon, authenticated, service_role,
     assessment_director_reader, assessment_manager_reader, assessment_manager_reports_writer;

GRANT EXECUTE ON FUNCTION public.assessment_upsert_manager_daily_reports(jsonb)
  TO service_role, assessment_manager_reports_writer;
GRANT EXECUTE ON FUNCTION public.assessment_director_manager_reports(date, date)
  TO assessment_director_reader, service_role;

DO $verify_manager_reports_matrix$
DECLARE
  v_rls_enabled boolean;
  v_table regclass := 'assessment_private.manager_daily_reports'::regclass;
  v_upsert regprocedure := 'public.assessment_upsert_manager_daily_reports(jsonb)'::regprocedure;
  v_read regprocedure := 'public.assessment_director_manager_reports(date,date)'::regprocedure;
BEGIN
  SELECT c.relrowsecurity INTO v_rls_enabled FROM pg_class c WHERE c.oid = v_table;
  IF v_rls_enabled IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'RLS must be enabled on assessment_private.manager_daily_reports';
  END IF;

  IF has_table_privilege('anon', v_table, 'SELECT, INSERT, UPDATE, DELETE') OR
     has_table_privilege('authenticated', v_table, 'SELECT, INSERT, UPDATE, DELETE') OR
     has_table_privilege('assessment_manager_reader', v_table, 'SELECT, INSERT, UPDATE, DELETE') OR
     has_table_privilege('assessment_director_reader', v_table, 'SELECT, INSERT, UPDATE, DELETE') OR
     has_table_privilege('assessment_manager_reports_writer', v_table, 'SELECT, INSERT, UPDATE, DELETE') THEN
    RAISE EXCEPTION 'Unexpected direct table privilege on assessment_private.manager_daily_reports';
  END IF;

  IF has_function_privilege('anon', v_upsert, 'EXECUTE') OR
     has_function_privilege('authenticated', v_upsert, 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', v_upsert, 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', v_upsert, 'EXECUTE') OR
     NOT has_function_privilege('service_role', v_upsert, 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reports_writer', v_upsert, 'EXECUTE') THEN
    RAISE EXCEPTION 'Invalid ACL on assessment_upsert_manager_daily_reports';
  END IF;

  IF has_function_privilege('anon', v_read, 'EXECUTE') OR
     has_function_privilege('authenticated', v_read, 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', v_read, 'EXECUTE') OR
     has_function_privilege('assessment_manager_reports_writer', v_read, 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', v_read, 'EXECUTE') OR
     NOT has_function_privilege('service_role', v_read, 'EXECUTE') THEN
    RAISE EXCEPTION 'Invalid ACL on assessment_director_manager_reports';
  END IF;
END
$verify_manager_reports_matrix$;

NOTIFY pgrst, 'reload schema';
COMMIT;
