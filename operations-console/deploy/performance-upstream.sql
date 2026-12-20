-- Apply with the upstream migration owner, with ON_ERROR_STOP, during the rollout window.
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
END
$roles$;
ALTER ROLE assessment_director_reader NOLOGIN NOINHERIT;
ALTER ROLE assessment_manager_reader NOLOGIN NOINHERIT;
GRANT assessment_director_reader, assessment_manager_reader TO authenticator;
GRANT USAGE ON SCHEMA public TO assessment_director_reader, assessment_manager_reader;

CREATE TABLE IF NOT EXISTS assessment_private.staff_scope (
  scope text NOT NULL CHECK (scope IN ('director', 'manager')),
  staff_id text NOT NULL,
  display_label text,
  exclude_ranking boolean NOT NULL DEFAULT false,
  PRIMARY KEY (scope, staff_id)
);
-- 兼容已建表环境：移除旧版强制脱敏为「员工-xxx」的检查约束，恢复展示真实员工姓名
ALTER TABLE assessment_private.staff_scope DROP CONSTRAINT IF EXISTS staff_scope_display_label_check;
ALTER TABLE assessment_private.staff_scope DROP CONSTRAINT IF EXISTS staff_scope_scope_display_label_key;
ALTER TABLE assessment_private.staff_scope ALTER COLUMN display_label DROP NOT NULL;
CREATE TABLE IF NOT EXISTS assessment_private.annual_targets (
  scope text NOT NULL CHECK (scope IN ('director', 'manager')),
  department_role text NOT NULL CHECK (department_role IN ('coach', 'sales')),
  tier integer NOT NULL CHECK (tier IN (100, 110, 120, 130, 140)),
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (scope, department_role, tier)
);
CREATE TABLE IF NOT EXISTS assessment_private.annual_personal_targets (
  scope text NOT NULL,
  staff_id text NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (scope, staff_id),
  FOREIGN KEY (scope, staff_id) REFERENCES assessment_private.staff_scope (scope, staff_id)
);
CREATE TABLE IF NOT EXISTS assessment_private.workload_metrics (
  department_role text NOT NULL CHECK (department_role IN ('coach', 'sales')),
  metric text NOT NULL CHECK (length(metric) BETWEEN 1 AND 50),
  display_order integer NOT NULL DEFAULT 0,
  PRIMARY KEY (department_role, metric)
);
REVOKE ALL ON ALL TABLES IN SCHEMA assessment_private FROM PUBLIC, anon, authenticated,
  assessment_director_reader, assessment_manager_reader;

-- Revoke old table grants, column grants, and grants on dependent views including nested views.
DO $lock_sources$
DECLARE relation record;
BEGIN
  FOR relation IN
    WITH RECURSIVE source_relation(oid) AS (
      SELECT unnest(ARRAY[
        'public.wecom_deals'::regclass, 'public.staff'::regclass, 'public.targets'::regclass,
        'public.worklogs'::regclass, 'public.wecom_sync_meta'::regclass
      ])::oid
      UNION
      SELECT rw.ev_class FROM source_relation s
      JOIN pg_depend d ON d.refobjid = s.oid AND d.refclassid = 'pg_class'::regclass
      JOIN pg_rewrite rw ON rw.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
    )
    SELECT c.oid, n.nspname, c.relname,
      (SELECT string_agg(quote_ident(a.attname), ', ') FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
    FROM source_relation s JOIN pg_class c ON c.oid = s.oid JOIN pg_namespace n ON n.oid = c.relnamespace
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC, anon, authenticated, assessment_director_reader, assessment_manager_reader',
      relation.nspname, relation.relname);
    EXECUTE format('REVOKE SELECT (%s) ON TABLE %I.%I FROM PUBLIC, anon, authenticated, assessment_director_reader, assessment_manager_reader',
      relation.cols, relation.nspname, relation.relname);
    IF EXISTS (
      SELECT FROM unnest(ARRAY['anon','authenticated','assessment_director_reader','assessment_manager_reader']) AS r(name)
      WHERE has_table_privilege(r.name, relation.oid, 'SELECT')
        OR has_any_column_privilege(r.name, relation.oid, 'SELECT')
    ) THEN
      RAISE EXCEPTION 'Performance source still has inherited access';
    END IF;
  END LOOP;
END
$lock_sources$;

-- Definer RPCs can bypass table ACLs. Remove browser execution for existing functions
-- referencing these sources. Deployment also audits indirect helpers and exposed non-public schemas.
DO $lock_legacy_rpc$
DECLARE routine record;
BEGIN
  FOR routine IN
    SELECT p.oid, p.oid::regprocedure AS signature
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.prosecdef
      AND p.proname NOT IN ('assessment_director_snapshot', 'assessment_manager_snapshot')
      AND p.prosrc ~* '\m(wecom_deals|staff|targets|worklogs|wecom_sync_meta)\M'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, assessment_director_reader, assessment_manager_reader',
      routine.signature);
    IF has_function_privilege('anon', routine.oid, 'EXECUTE') OR
       has_function_privilege('authenticated', routine.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'Performance legacy function still has inherited access';
    END IF;
  END LOOP;
END
$lock_legacy_rpc$;

CREATE OR REPLACE FUNCTION assessment_private.snapshot(p_scope text, p_view text, p_range text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $snapshot$
DECLARE
  local_today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  period_start date;
  period_end date;
  clipped_today date;
  start_day date;
  end_day date;
  month_start date;
  prior_day date := local_today - 1;
BEGIN
  IF p_scope IS NULL OR p_view IS NULL OR p_range IS NULL OR
     p_scope NOT IN ('director','manager') OR p_view NOT IN ('month','year') OR
     p_range NOT IN ('month','week','yesterday') OR (p_view = 'year' AND p_range <> 'month') THEN
    RAISE EXCEPTION 'Invalid performance selection' USING ERRCODE = '22023';
  END IF;
  IF p_scope = 'manager' AND NOT EXISTS (
       SELECT FROM assessment_private.staff_scope WHERE scope = 'manager'
     ) THEN
    RAISE EXCEPTION 'Manager performance scope has no enabled staff' USING ERRCODE = '42501';
  END IF;
  period_start := CASE WHEN p_view = 'year' THEN DATE '2027-01-01' ELSE DATE '2026-12-01' END;
  period_end := CASE WHEN p_view = 'year' THEN DATE '2028-01-01' ELSE DATE '2027-01-01' END;
  clipped_today := greatest(period_start, least(local_today, period_end - 1));
  month_start := date_trunc('month', clipped_today)::date;
  start_day := CASE p_range WHEN 'yesterday' THEN greatest(period_start, prior_day)
    WHEN 'week' THEN greatest(period_start, date_trunc('week', local_today)::date) ELSE period_start END;
  end_day := CASE p_range WHEN 'yesterday' THEN least(period_end, local_today) WHEN 'week' THEN least(period_end, local_today + 1) ELSE period_end END;

  RETURN (
    WITH staff_rows AS MATERIALIZED (
      SELECT s.id::text AS source_id, s.name AS source_name, s.role::text AS role,
        coalesce(s.active, false) AS active, coalesce(s.is_test, false) AS is_test,
        coalesce(policy.exclude_ranking, false) AS exclude_ranking,
        p_scope || '-' || md5(s.id::text) AS output_id,
        -- 直接展示 public.staff.name 真实员工姓名（仅在源姓名为空时回退到 display_label 或短代号）
        coalesce(nullif(btrim(s.name), ''), nullif(btrim(policy.display_label), ''), '员工-' || left(md5(s.id::text), 8)) AS label
      FROM public.staff s
      LEFT JOIN assessment_private.staff_scope policy ON policy.scope = p_scope AND policy.staff_id = s.id::text
      WHERE s.role IN ('coach','sales') AND (p_scope = 'director' OR policy.staff_id IS NOT NULL)
    ), name_lookup AS MATERIALIZED (
      -- 按非测试员工唯一姓名关联成交与工作量记录
      SELECT st.* FROM staff_rows st
      WHERE (SELECT count(*) FROM public.staff src WHERE src.name = st.source_name AND coalesce(src.is_test, false) = false) = 1
    ), deal_rows AS (
      SELECT d.id, jsonb_build_object('dept', d.dept, 'staff_name', coalesce(st.label, nullif(btrim(d.staff_name), ''), '未归属员工'), 'deal_date', d.deal_date::date,
        'product', d.product, 'card_type', d.card_type, 'attribute', d.attribute, 'amount', d.amount::text) AS data
      FROM public.wecom_deals d LEFT JOIN name_lookup st ON st.source_name = d.staff_name
      WHERE d.deal_date >= start_day AND d.deal_date < end_day AND d.amount IS NOT NULL AND d.amount > 0
        AND (p_scope = 'director' OR st.source_id IS NOT NULL)
        AND NOT EXISTS (SELECT FROM public.staff test WHERE test.name = d.staff_name AND test.is_test IS TRUE)
    ), target_rows AS (
      SELECT t.id, jsonb_build_object('scope', 'person', 'staff_id', st.output_id, 'target_value', t.target_value::text) AS data
      FROM public.targets t JOIN staff_rows st ON st.source_id = t.staff_id::text AND NOT st.is_test
      WHERE p_view = 'month' AND t.period::text = to_char(period_start, 'YYYY-MM') AND t.metric = '业绩'
        AND t.scope = 'person' AND t.target_value IS NOT NULL
    ), log_rows AS (
      SELECT w.id, w.log_date::date AS log_date, st.label, coalesce((
        SELECT jsonb_object_agg(x.key, x.value) FROM jsonb_each(
          CASE WHEN jsonb_typeof(w.metrics::jsonb) = 'object' THEN w.metrics::jsonb ELSE '{}'::jsonb END
        ) x JOIN assessment_private.workload_metrics m ON m.department_role = st.role AND m.metric = x.key
        WHERE jsonb_typeof(x.value) = 'number'
      ), '{}'::jsonb) AS metrics
      FROM public.worklogs w JOIN name_lookup st ON st.source_name = w.staff_name AND NOT st.is_test
      WHERE (w.log_date >= month_start AND w.log_date < month_start + INTERVAL '1 month') OR w.log_date = prior_day
    ), metadata AS (
      SELECT value::jsonb AS payload FROM public.wecom_sync_meta WHERE key = 'deals_last_sync' LIMIT 1
    ), variance AS (
      SELECT jsonb_build_object('staff_name', st.label, 'date', x->>'date', 'dept', x->>'dept',
        'daily_amount', x->>'daily_amount', 'reported_amount', x->>'reported_amount', 'difference', x->>'difference') AS data
      FROM metadata m CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(m.payload#>'{anomalies,daily_variance}') = 'array'
          THEN m.payload#>'{anomalies,daily_variance}' ELSE '[]'::jsonb END
      ) x JOIN name_lookup st ON st.source_name = x->>'staff_name' AND NOT st.is_test
      WHERE (x->>'date') ~ '^\d{4}-\d{2}-\d{2}$'
        AND (x->>'daily_amount') ~ '^-?\d{1,18}(\.\d{1,6})?$'
        AND (x->>'reported_amount') ~ '^-?\d{1,18}(\.\d{1,6})?$'
        AND (x->>'difference') ~ '^-?\d{1,18}(\.\d{1,6})?$'
    ), account_anomalies AS (
      SELECT kind.name AS kind,
        jsonb_build_object('staff_name', st.label, 'accounts', coalesce((
          SELECT jsonb_agg(jsonb_build_object('name', coalesce(nullif(btrim(a.item->>'name'), ''), '账号-' || a.idx),
            'rows', CASE WHEN jsonb_typeof(a.item->'rows') = 'number' THEN a.item->'rows' ELSE '0'::jsonb END,
            'count', CASE WHEN jsonb_typeof(a.item->'count') = 'number' THEN a.item->'count' ELSE '0'::jsonb END,
            'amount', CASE WHEN (a.item->>'amount') ~ '^-?\d{1,18}(\.\d{1,6})?$' THEN a.item->>'amount' END)
            ORDER BY a.idx)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(x->'accounts') = 'array'
            THEN x->'accounts' ELSE '[]'::jsonb END) WITH ORDINALITY AS a(item, idx)
        ), '[]'::jsonb)) AS data
      FROM metadata m CROSS JOIN (VALUES ('merged_accounts'), ('account_checks')) kind(name)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.payload->'anomalies'->kind.name) = 'array'
        THEN m.payload->'anomalies'->kind.name ELSE '[]'::jsonb END) x
      JOIN name_lookup st ON st.source_name = x->>'staff_name' AND NOT st.is_test
    ), department_goals AS (
      SELECT t.department_role, jsonb_agg(t.amount::text ORDER BY t.tier) AS data
      FROM assessment_private.annual_targets t WHERE t.scope = p_scope
      GROUP BY t.department_role HAVING count(*) = 5
    ), metric_columns AS (
      SELECT department_role, jsonb_agg(metric ORDER BY display_order, metric) AS data
      FROM assessment_private.workload_metrics GROUP BY department_role
    )
    SELECT jsonb_build_object(
      'scope', p_scope, 'today', local_today,
      'staff', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', output_id, 'name', label, 'role', role, 'active', active,
        'is_test', is_test, 'exclude_ranking', exclude_ranking) ORDER BY source_id) FROM staff_rows), '[]'::jsonb),
      'deals', coalesce((SELECT jsonb_agg(data ORDER BY id) FROM deal_rows), '[]'::jsonb),
      'targets', coalesce((SELECT jsonb_agg(data ORDER BY id) FROM target_rows), '[]'::jsonb),
      'logs', coalesce((SELECT jsonb_agg(jsonb_build_object('staff_name', label, 'log_date', log_date, 'metrics', metrics) ORDER BY id)
        FROM log_rows WHERE log_date >= month_start AND log_date < month_start + INTERVAL '1 month'), '[]'::jsonb),
      'yesterdayLogs', coalesce((SELECT jsonb_agg(jsonb_build_object('staff_name', label) ORDER BY id)
        FROM log_rows WHERE log_date = prior_day), '[]'::jsonb),
      'meta', (SELECT jsonb_build_object('synced_at', payload->>'synced_at', 'range_start', payload->>'range_start',
        'range_end', payload->>'range_end', 'anomalies', jsonb_build_object(
          'blank_rows', CASE WHEN p_scope = 'director' AND jsonb_typeof(payload#>'{anomalies,blank_rows}') = 'number'
            THEN payload#>'{anomalies,blank_rows}' END,
          'unknown_staff', CASE WHEN p_scope = 'director' AND jsonb_typeof(payload#>'{anomalies,unknown_staff}') = 'array'
            THEN to_jsonb(array_fill(true, ARRAY[jsonb_array_length(payload#>'{anomalies,unknown_staff}')])) ELSE '[]'::jsonb END,
          'daily_variance', coalesce((SELECT jsonb_agg(data) FROM variance), '[]'::jsonb),
          'merged_accounts', coalesce((SELECT jsonb_agg(data) FROM account_anomalies WHERE kind = 'merged_accounts'), '[]'::jsonb),
          'account_checks', coalesce((SELECT jsonb_agg(data) FROM account_anomalies WHERE kind = 'account_checks'), '[]'::jsonb)
        )) FROM metadata),
      'policy', jsonb_build_object(
        'annualTargets', coalesce((SELECT jsonb_object_agg(department_role, data) FROM department_goals), '{}'::jsonb),
        'annualPersonalTargets', coalesce((SELECT jsonb_object_agg(st.label, t.amount::text)
          FROM assessment_private.annual_personal_targets t JOIN staff_rows st ON st.source_id = t.staff_id
          WHERE t.scope = p_scope AND NOT st.is_test), '{}'::jsonb),
        'workloadMetrics', coalesce((SELECT jsonb_object_agg(department_role, data) FROM metric_columns), '{}'::jsonb))
    )
  );
END
$snapshot$;
REVOKE ALL ON FUNCTION assessment_private.snapshot(text,text,text) FROM PUBLIC, anon, authenticated,
  assessment_director_reader, assessment_manager_reader;

CREATE OR REPLACE FUNCTION public.assessment_director_snapshot(p_view text, p_range text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT assessment_private.snapshot('director', p_view, p_range) $$;
CREATE OR REPLACE FUNCTION public.assessment_manager_snapshot(p_view text, p_range text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT assessment_private.snapshot('manager', p_view, p_range) $$;

REVOKE ALL ON FUNCTION public.assessment_director_snapshot(text,text), public.assessment_manager_snapshot(text,text)
  FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_director_snapshot(text,text) TO assessment_director_reader;
GRANT EXECUTE ON FUNCTION public.assessment_manager_snapshot(text,text) TO assessment_manager_reader;
DO $verify_matrix$
BEGIN
  IF has_function_privilege('anon', 'public.assessment_director_snapshot(text,text)', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_manager_snapshot(text,text)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_director_snapshot(text,text)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_manager_snapshot(text,text)', 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', 'public.assessment_manager_snapshot(text,text)', 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', 'public.assessment_director_snapshot(text,text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_director_snapshot(text,text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_manager_snapshot(text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Invalid performance RPC permission matrix';
  END IF;
END
$verify_matrix$;
NOTIFY pgrst, 'reload schema';
COMMIT;
