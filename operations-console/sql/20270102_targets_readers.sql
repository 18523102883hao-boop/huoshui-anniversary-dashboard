-- 候选迁移：仅允许在已核对的生产函数版本上应用；不直接执行。
BEGIN;
DO $precheck$
BEGIN
  IF to_regclass('assessment_private.department_target_tiers') IS NULL THEN
    RAISE EXCEPTION 'Missing assessment_private.department_target_tiers; apply 20270102_targets_source.sql first';
  END IF;
END
$precheck$;

CREATE TABLE IF NOT EXISTS assessment_private.target_reader_function_backup (
  signature text PRIMARY KEY,
  before_definition text NOT NULL,
  before_hash text NOT NULL,
  after_hash text NOT NULL
);
ALTER TABLE assessment_private.target_reader_function_backup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assessment_private.target_reader_function_backup FROM PUBLIC;

CREATE OR REPLACE FUNCTION assessment_private.target_policy_2027(p_scope text,p_today date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $policy$
  WITH allowed AS (
    SELECT unnest(CASE WHEN p_scope='director' THEN ARRAY['sales','coach','market','fitness']::text[]
      ELSE ARRAY(SELECT DISTINCT s.role::text FROM public.staff s
        JOIN assessment_private.staff_scope ss ON ss.staff_id=s.id::text AND ss.scope='manager'
        WHERE s.role::text IN ('sales','coach')) END) AS department
  ), monthly AS (
    SELECT t.department, jsonb_agg(t.amount_yuan::text ORDER BY t.tier) AS values
    FROM assessment_private.department_target_tiers t JOIN allowed a USING (department)
    WHERE t.target_year=2027 AND t.scope=p_scope AND t.month=extract(month FROM p_today)::integer
    GROUP BY t.department HAVING count(*)=5
  ), year_tier AS (
    SELECT t.department,t.tier,sum(t.amount_yuan) AS amount
    FROM assessment_private.department_target_tiers t JOIN allowed a USING (department)
    WHERE t.target_year=2027 AND t.scope=p_scope GROUP BY t.department,t.tier HAVING count(*)=12
  ), yearly AS (
    SELECT department,jsonb_agg(amount::text ORDER BY tier) AS values FROM year_tier GROUP BY department HAVING count(*)=5
  ), manager_monthly AS (
    SELECT department,jsonb_agg(amount_yuan::text ORDER BY tier) AS values
    FROM assessment_private.department_target_tiers WHERE p_scope='director' AND scope='manager'
      AND target_year=2027 AND month=extract(month FROM p_today)::integer
    GROUP BY department HAVING count(*)=5
  ), all_monthly_dept AS (
    SELECT t.month, t.department, jsonb_agg(t.amount_yuan::text ORDER BY t.tier) AS values
    FROM assessment_private.department_target_tiers t
    WHERE p_scope='director' AND t.scope='director' AND t.target_year=2027
    GROUP BY t.month, t.department HAVING count(*)=5
  ), all_monthly AS (
    SELECT format('2027-%s', lpad(month::text, 2, '0')) AS period,
      jsonb_object_agg(department, values) AS values
    FROM all_monthly_dept GROUP BY month
  ), all_manager_monthly_dept AS (
    SELECT t.month, t.department, jsonb_agg(t.amount_yuan::text ORDER BY t.tier) AS values
    FROM assessment_private.department_target_tiers t
    WHERE p_scope='director' AND t.scope='manager' AND t.target_year=2027
    GROUP BY t.month, t.department HAVING count(*)=5
  ), all_manager_monthly AS (
    SELECT format('2027-%s', lpad(month::text, 2, '0')) AS period,
      jsonb_object_agg(department, values) AS values
    FROM all_manager_monthly_dept GROUP BY month
  )
  SELECT jsonb_build_object(
    'targetPeriod',to_char(p_today,'YYYY-MM'),
    'monthlyTargets',coalesce((SELECT jsonb_object_agg(department,values) FROM monthly),'{}'::jsonb),
    'annualTargets',coalesce((SELECT jsonb_object_agg(department,values) FROM yearly),'{}'::jsonb),
    'managerMonthlyTargets',coalesce((SELECT jsonb_object_agg(department,values) FROM manager_monthly),'{}'::jsonb),
    'monthlyTargetsByMonth',coalesce((SELECT jsonb_object_agg(period,values) FROM all_monthly),'{}'::jsonb),
    'managerMonthlyTargetsByMonth',coalesce((SELECT jsonb_object_agg(period,values) FROM all_manager_monthly),'{}'::jsonb))
$policy$;
REVOKE ALL ON FUNCTION assessment_private.target_policy_2027(text,date) FROM PUBLIC;
DO $revoke_roles$
DECLARE
  r_name text;
BEGIN
  FOREACH r_name IN ARRAY ARRAY[
    'anon', 'authenticated', 'assessment_director_reader', 'assessment_manager_reader',
    'assessment_task_ingester', 'assessment_deals_writer', 'assessment_report_writer',
    'assessment_manager_reports_writer', 'assessment_advisor_bridge'
  ]
  LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE assessment_private.target_reader_function_backup FROM %I', r_name);
      EXECUTE format('REVOKE ALL ON FUNCTION assessment_private.target_policy_2027(text,date) FROM %I', r_name);
    END IF;
  END LOOP;
END
$revoke_roles$;

DO $migration$
DECLARE
  signatures text[] := ARRAY['assessment_private.snapshot_reconciled(text,text,text)',
    'assessment_private.snapshot(text,text,text)','public.assessment_sync_facts_tables(date,date)'];
  expected text[] := ARRAY['3c5dd373f51bf398c3e4481311f91e6b','f9e03ebb34094abed12f3048c99f073d','c49e3a5d9e6a79932df47fa9f8c0e12f'];
  sig text; def text; changed text; old text; replacement text; hash text; n integer; i integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('assessment.department_targets.readers'));
  IF (SELECT count(*) FROM assessment_private.target_reader_function_backup) = 3 THEN
    FOR i IN 1..3 LOOP
      SELECT md5(prosrc) INTO hash FROM pg_proc WHERE oid=to_regprocedure(signatures[i]);
      IF hash IS DISTINCT FROM (SELECT after_hash FROM assessment_private.target_reader_function_backup WHERE signature=signatures[i]) THEN
        RAISE EXCEPTION 'Reader has changed since target migration: %', signatures[i];
      END IF;
    END LOOP;
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM assessment_private.target_reader_function_backup) THEN RAISE EXCEPTION 'Incomplete reader backup'; END IF;
  FOR i IN 1..3 LOOP
    sig := signatures[i];
    SELECT md5(prosrc), pg_get_functiondef(oid) INTO hash,def FROM pg_proc WHERE oid=to_regprocedure(sig);
    IF hash IS DISTINCT FROM expected[i] THEN RAISE EXCEPTION 'Unexpected production reader: %', sig; END IF;
    changed := def;
    IF i=1 THEN
      old := $old$period_start := CASE WHEN p_view = 'year' THEN DATE '2027-01-01' ELSE DATE '2026-12-01' END;$old$;
      replacement := $new$period_start := CASE WHEN p_view = 'year' THEN DATE '2027-01-01' WHEN local_today >= DATE '2027-01-01' AND local_today < DATE '2028-01-01' THEN date_trunc('month',local_today)::date ELSE DATE '2026-12-01' END;$new$;
    ELSIF i=2 THEN
      old := $old$period_start date := CASE WHEN p_view = 'year' THEN DATE '2027-01-01' ELSE DATE '2026-12-01' END;$old$;
      replacement := $new$period_start date := CASE WHEN p_view = 'year' THEN DATE '2027-01-01' WHEN today >= DATE '2027-01-01' AND today < DATE '2028-01-01' THEN date_trunc('month',today)::date ELSE DATE '2026-12-01' END;$new$;
    ELSE
      old := $old$    'staff', public.assessment_sync_staff_roster(),$old$;
      replacement := $new$    'target_tiers', coalesce((SELECT jsonb_agg(jsonb_build_object('target_year',t.target_year,'scope',t.scope,'department',t.department,'tier',t.tier,'month',t.month,'amount_yuan',t.amount_yuan) ORDER BY t.scope,t.department,t.tier,t.month) FROM assessment_private.department_target_tiers t WHERE t.target_year=2027 AND make_date(t.target_year,t.month,1) >= date_trunc('month',v_from)::date AND make_date(t.target_year,t.month,1) < v_to), '[]'::jsonb),
    'staff', public.assessment_sync_staff_roster(),$new$;
    END IF;
    n := (length(changed)-length(replace(changed,old,'')))/length(old);
    IF n<>1 THEN RAISE EXCEPTION 'Reader patch anchor mismatch: %',sig; END IF;
    changed := replace(changed,old,replacement);
    IF i IN (1,2) THEN
      IF i=1 THEN
        old := $old$period_end := CASE WHEN p_view = 'year' THEN DATE '2028-01-01' ELSE DATE '2027-01-01' END;$old$;
        replacement := $new$period_end := CASE WHEN p_view = 'year' THEN DATE '2028-01-01' WHEN local_today >= DATE '2027-01-01' AND local_today < DATE '2028-01-01' THEN (date_trunc('month',local_today) + interval '1 month')::date ELSE DATE '2027-01-01' END;$new$;
      ELSE
        old := $old$period_end date := CASE WHEN p_view = 'year' THEN DATE '2028-01-01' ELSE DATE '2027-01-01' END;$old$;
        replacement := $new$period_end date := CASE WHEN p_view = 'year' THEN DATE '2028-01-01' WHEN today >= DATE '2027-01-01' AND today < DATE '2028-01-01' THEN (date_trunc('month',today) + interval '1 month')::date ELSE DATE '2027-01-01' END;$new$;
      END IF;
      n := (length(changed)-length(replace(changed,old,'')))/length(old);
      IF n<>1 THEN RAISE EXCEPTION 'Reader period anchor mismatch: %',sig; END IF;
      changed := replace(changed,old,replacement);
    END IF;
    IF i=2 THEN
      old := E'BEGIN\n  SELECT s.starts_on INTO starts_on';
      replacement := E'BEGIN\n  IF p_view = ''year'' OR (today >= DATE ''2027-01-01'' AND today < DATE ''2028-01-01'') THEN\n    baseline := jsonb_set(baseline, ''{policy}'', coalesce(baseline->''policy'', ''{}''::jsonb) || assessment_private.target_policy_2027(p_scope, CASE WHEN today < DATE ''2027-01-01'' OR today >= DATE ''2028-01-01'' THEN DATE ''2027-01-01'' ELSE today END));\n  END IF;\n  SELECT s.starts_on INTO starts_on';
      n := (length(changed)-length(replace(changed,old,'')))/length(old);
      IF n<>1 THEN RAISE EXCEPTION 'Reader policy anchor mismatch: %',sig; END IF;
      changed := replace(changed,old,replacement);
    END IF;
    EXECUTE changed;
    INSERT INTO assessment_private.target_reader_function_backup(signature,before_definition,before_hash,after_hash)
      SELECT sig,def,hash,md5(prosrc) FROM pg_proc WHERE oid=to_regprocedure(sig);
  END LOOP;
END
$migration$;
NOTIFY pgrst, 'reload schema';
COMMIT;
