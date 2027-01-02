-- 电视大屏 2027 动态分月分部门目标增量补丁（严格脱敏；仅在已核对生产函数版本上应用，不直接执行）。
BEGIN;
DO $precheck$
BEGIN
  IF to_regprocedure('assessment_private.tv_snapshot(bigint,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'Missing assessment_private.tv_snapshot(bigint,timestamptz); apply deploy/tv-upstream.sql first';
  END IF;
  IF to_regprocedure('assessment_private.target_policy_2027(text,date)') IS NULL THEN
    RAISE EXCEPTION 'Missing assessment_private.target_policy_2027(text,date); apply 20270102_targets_readers.sql first';
  END IF;
END
$precheck$;

-- 独立备份表，避免改动 target_reader_function_backup 的 3 行断言。
CREATE TABLE IF NOT EXISTS assessment_private.tv_target_function_backup (
  signature text PRIMARY KEY,
  before_definition text NOT NULL,
  before_hash text NOT NULL,
  after_hash text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE assessment_private.tv_target_function_backup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE assessment_private.tv_target_function_backup FROM PUBLIC;

-- 按快照月份与当期显式五档计算 tvTarget（2026-12 保持兼容，2027+ 缺失或失配时失败关闭）。
CREATE OR REPLACE FUNCTION assessment_private.tv_target_policy(p_snap jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $policy$
DECLARE
  v_today_text text := btrim(coalesce(p_snap->>'today', ''));
  v_today date;
  v_period text;
  v_target_period text;
  v_monthly jsonb;
  v_role text;
  v_arr jsonb;
  v_clean_tiers jsonb;
  v_base_text text;
  v_sprint_text text;
  v_elem jsonb;
  v_valid boolean;
  v_base numeric;
  v_sprint numeric;
  v_total_base numeric := 0;
  v_total_sprint numeric := 0;
  v_dept_count integer := 0;
  v_departments jsonb := '{}'::jsonb;
BEGIN
  IF v_today_text ~ '^\d{4}-\d{2}-\d{2}$' THEN
    BEGIN
      v_today := v_today_text::date;
    EXCEPTION WHEN others THEN
      v_today := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
    END;
  ELSE
    v_today := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  END IF;
  v_period := to_char(v_today, 'YYYY-MM');

  IF v_today < DATE '2027-01-01' THEN
    RETURN jsonb_build_object(
      'period', v_period,
      'configured', true,
      'deptBaseline', '123100',
      'totalBaseline', '246200',
      'sprintTier', 140,
      'sprintDeptTarget', '172340',
      'sprintTotalTarget', '344680',
      'tiers', jsonb_build_array(100, 110, 120, 130, 140),
      'departments', jsonb_build_object(
        'sales', jsonb_build_object(
          'baseline', '123100',
          'sprintTarget', '172340',
          'tiers', jsonb_build_array('123100', '135410', '147720', '160030', '172340')
        ),
        'coach', jsonb_build_object(
          'baseline', '123100',
          'sprintTarget', '172340',
          'tiers', jsonb_build_array('123100', '135410', '147720', '160030', '172340')
        )
      )
    );
  END IF;

  v_target_period := btrim(coalesce(p_snap->'policy'->>'targetPeriod', ''));
  v_monthly := p_snap->'policy'->'monthlyTargets';

  IF v_target_period = v_period AND v_monthly IS NOT NULL AND jsonb_typeof(v_monthly) = 'object' THEN
    FOREACH v_role IN ARRAY ARRAY['sales', 'coach']::text[]
    LOOP
      v_arr := v_monthly->v_role;
      IF v_arr IS NOT NULL AND jsonb_typeof(v_arr) = 'array' AND jsonb_array_length(v_arr) = 5 THEN
        v_valid := true;
        FOR v_elem IN SELECT value FROM jsonb_array_elements(v_arr)
        LOOP
          IF jsonb_typeof(v_elem) <> 'string' OR (v_elem #>> '{}') !~ '^\d+(\.\d{1,6})?$' THEN
            v_valid := false;
            EXIT;
          END IF;
        END LOOP;
        IF v_valid THEN
          v_base := (v_arr->>0)::numeric;
          v_sprint := (v_arr->>4)::numeric;
          IF v_base > 0 AND v_sprint > 0 THEN
            SELECT jsonb_agg(regexp_replace(t.val, '(\.[0-9]*[1-9])0+$|\.0+$', '\1') ORDER BY t.ord)
            INTO v_clean_tiers
            FROM jsonb_array_elements_text(v_arr) WITH ORDINALITY AS t(val, ord);
            v_base_text := regexp_replace(v_base::text, '(\.[0-9]*[1-9])0+$|\.0+$', '\1');
            v_sprint_text := regexp_replace(v_sprint::text, '(\.[0-9]*[1-9])0+$|\.0+$', '\1');
            v_total_base := v_total_base + v_base;
            v_total_sprint := v_total_sprint + v_sprint;
            v_dept_count := v_dept_count + 1;
            v_departments := v_departments || jsonb_build_object(
              v_role, jsonb_build_object(
                'baseline', v_base_text,
                'sprintTarget', v_sprint_text,
                'tiers', v_clean_tiers
              )
            );
          END IF;
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF v_dept_count = 0 THEN
    RETURN jsonb_build_object(
      'period', v_period,
      'configured', false,
      'deptBaseline', NULL,
      'totalBaseline', NULL,
      'sprintTier', 140,
      'sprintDeptTarget', NULL,
      'sprintTotalTarget', NULL,
      'tiers', jsonb_build_array(100, 110, 120, 130, 140),
      'departments', '{}'::jsonb
    );
  END IF;

  RETURN jsonb_build_object(
    'period', v_period,
    'configured', true,
    'deptBaseline', round(v_total_base / v_dept_count, 0)::text,
    'totalBaseline', regexp_replace(v_total_base::text, '(\.[0-9]*[1-9])0+$|\.0+$', '\1'),
    'sprintTier', 140,
    'sprintDeptTarget', round(v_total_sprint / v_dept_count, 0)::text,
    'sprintTotalTarget', regexp_replace(v_total_sprint::text, '(\.[0-9]*[1-9])0+$|\.0+$', '\1'),
    'tiers', jsonb_build_array(100, 110, 120, 130, 140),
    'departments', v_departments
  );
END
$policy$;
REVOKE ALL ON FUNCTION assessment_private.tv_target_policy(jsonb) FROM PUBLIC;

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
      EXECUTE format('REVOKE ALL ON TABLE assessment_private.tv_target_function_backup FROM %I', r_name);
      EXECUTE format('REVOKE ALL ON FUNCTION assessment_private.tv_target_policy(jsonb) FROM %I', r_name);
    END IF;
  END LOOP;
END
$revoke_roles$;

DO $migration$
DECLARE
  v_sig text := 'assessment_private.tv_snapshot(bigint,timestamptz)';
  v_expected text := 'f0f369244d9110729dae03570b96df90';
  v_hash text;
  v_def text;
  v_changed text;
  v_old text := $old$  v_policy := coalesce(v_snap->'policy', '{}'::jsonb) || jsonb_build_object(
    'tvTarget', jsonb_build_object(
      'deptBaseline', '123100',
      'totalBaseline', '246200',
      'sprintTier', 140,
      'sprintDeptTarget', '172340',
      'sprintTotalTarget', '344680',
      'tiers', jsonb_build_array(100, 110, 120, 130, 140)
    )
  );$old$;
  v_new text := $new$  v_policy := coalesce(v_snap->'policy', '{}'::jsonb) || jsonb_build_object(
    'tvTarget', assessment_private.tv_target_policy(v_snap)
  );$new$;
  v_after_hash text;
  v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('assessment.tv_snapshot.targets'));
  IF EXISTS (SELECT FROM assessment_private.tv_target_function_backup WHERE signature = v_sig) THEN
    SELECT md5(prosrc) INTO v_hash FROM pg_proc WHERE oid = to_regprocedure(v_sig);
    SELECT after_hash INTO v_after_hash FROM assessment_private.tv_target_function_backup WHERE signature = v_sig;
    IF v_hash IS DISTINCT FROM v_after_hash THEN
      RAISE EXCEPTION 'tv_snapshot has changed since target migration: %', v_sig;
    END IF;
    RETURN;
  END IF;

  SELECT md5(prosrc), pg_get_functiondef(oid) INTO v_hash, v_def
  FROM pg_proc WHERE oid = to_regprocedure(v_sig);
  IF v_hash IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'Unexpected production tv_snapshot hash: % (expected %)', v_hash, v_expected;
  END IF;

  v_count := (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'tv_snapshot patch anchor mismatch (matches=%)', v_count;
  END IF;

  v_changed := replace(v_def, v_old, v_new);
  EXECUTE v_changed;

  INSERT INTO assessment_private.tv_target_function_backup (signature, before_definition, before_hash, after_hash)
  SELECT v_sig, v_def, v_hash, md5(prosrc)
  FROM pg_proc WHERE oid = to_regprocedure(v_sig);
END
$migration$;

NOTIFY pgrst, 'reload schema';
COMMIT;
