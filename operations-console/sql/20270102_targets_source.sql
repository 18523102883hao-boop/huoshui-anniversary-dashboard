-- 候选迁移：仅创建新的分年目标源；不导入目标、不修改旧表或权限配置。
BEGIN;
CREATE TABLE IF NOT EXISTS assessment_private.department_target_tiers (
  target_year integer NOT NULL CHECK (target_year BETWEEN 2000 AND 2100),
  scope text NOT NULL CHECK (scope IN ('director', 'manager')),
  department text NOT NULL CHECK (department IN ('sales', 'coach', 'market', 'fitness')),
  tier integer NOT NULL CHECK (tier IN (100, 110, 120, 130, 140)),
  month integer NOT NULL CHECK (month BETWEEN 1 AND 12),
  amount_yuan numeric(18,2) NOT NULL CHECK (amount_yuan > 0),
  PRIMARY KEY (target_year, scope, department, tier, month)
);
CREATE TABLE IF NOT EXISTS assessment_private.department_target_imports (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  target_year integer NOT NULL CHECK (target_year = 2027),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  before_rows jsonb NOT NULL,
  after_rows jsonb NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  rolled_back_at timestamptz
);
ALTER TABLE assessment_private.department_target_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE assessment_private.department_target_imports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assessment_private.department_target_tiers, assessment_private.department_target_imports FROM PUBLIC;
REVOKE ALL ON SEQUENCE assessment_private.department_target_imports_id_seq FROM PUBLIC;

CREATE OR REPLACE FUNCTION assessment_private.apply_department_targets_2027(p_sha text, p_rows jsonb)
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_before jsonb;
  v_after jsonb;
  v_id bigint;
BEGIN
  IF p_sha !~ '^[0-9a-f]{64}$' OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) <> 480 THEN
    RAISE EXCEPTION 'Invalid target source';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('assessment.department_targets.2027'));
  LOCK TABLE assessment_private.department_target_tiers IN SHARE ROW EXCLUSIVE MODE;
  DROP TABLE IF EXISTS pg_temp.target_import_stage;
  CREATE TEMP TABLE target_import_stage (
    scope text NOT NULL, department text NOT NULL, tier integer NOT NULL, month integer NOT NULL,
    amount_yuan numeric(18,2) NOT NULL, PRIMARY KEY(scope, department, tier, month)
  ) ON COMMIT DROP;
  INSERT INTO target_import_stage
  SELECT scope, department, tier, month, amount_yuan
  FROM jsonb_to_recordset(p_rows) AS x(scope text, department text, tier integer, month integer, amount_yuan numeric);
  IF EXISTS (SELECT FROM target_import_stage WHERE scope NOT IN ('director','manager')
      OR department NOT IN ('sales','coach','market','fitness') OR tier NOT IN (100,110,120,130,140)
      OR month NOT BETWEEN 1 AND 12 OR amount_yuan <= 0 OR mod(amount_yuan, 1000) <> 0)
     OR (SELECT count(*) FROM target_import_stage) <> 480 THEN
    RAISE EXCEPTION 'Invalid or incomplete target rows';
  END IF;
  IF EXISTS (SELECT 1 FROM target_import_stage lo JOIN target_import_stage hi USING (scope, department, month)
      WHERE hi.tier > lo.tier AND hi.amount_yuan < lo.amount_yuan)
     OR EXISTS (SELECT FROM target_import_stage d JOIN target_import_stage m USING (department, month)
      WHERE d.scope='director' AND d.department IN ('sales','coach') AND d.tier=140
        AND m.scope='manager' AND m.tier=130 AND d.amount_yuan <> m.amount_yuan)
     OR EXISTS (SELECT FROM target_import_stage d JOIN target_import_stage m USING (department, month, tier)
      WHERE d.scope='director' AND d.department='market' AND m.scope='manager' AND d.amount_yuan <> m.amount_yuan)
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='director' AND department='sales' AND tier=140) <> 3600000
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='director' AND department='coach' AND tier=140) <> 4520000
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='manager' AND department='sales' AND tier=140) <> 3880000
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='manager' AND department='coach' AND tier=140) <> 4870000
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='director' AND department='market' AND tier=140 AND month <= 6) <> 350000
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='director' AND department='market' AND tier=140 AND month > 6) <> 1050000
     OR EXISTS (SELECT FROM target_import_stage WHERE department='fitness' AND tier=140 GROUP BY scope HAVING sum(amount_yuan) <> 300000)
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='director' AND department IN ('sales','coach','market') AND tier=140) <> 9520000
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='manager' AND department IN ('sales','coach','market') AND tier=140) <> 10150000
     OR (SELECT sum(amount_yuan) FROM target_import_stage WHERE scope='manager' AND department IN ('sales','coach','market') AND tier=140 AND month <= 2) <> 387000 THEN
    RAISE EXCEPTION 'Target reconciliation failed';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('scope',scope,'department',department,'tier',tier,'month',month,'amount_yuan',amount_yuan)
    ORDER BY scope,department,tier,month), '[]'::jsonb) INTO v_before
    FROM assessment_private.department_target_tiers WHERE target_year=2027;
  SELECT jsonb_agg(jsonb_build_object('scope',scope,'department',department,'tier',tier,'month',month,'amount_yuan',amount_yuan)
    ORDER BY scope,department,tier,month) INTO v_after FROM target_import_stage;
  IF v_before = v_after THEN RETURN NULL; END IF;
  INSERT INTO assessment_private.department_target_imports (target_year,source_sha256,before_rows,after_rows)
    VALUES (2027,p_sha,v_before,v_after) RETURNING id INTO v_id;
  DELETE FROM assessment_private.department_target_tiers WHERE target_year=2027;
  INSERT INTO assessment_private.department_target_tiers (target_year,scope,department,tier,month,amount_yuan)
    SELECT 2027,scope,department,tier,month,amount_yuan FROM target_import_stage;
  RETURN v_id;
END
$fn$;

CREATE OR REPLACE FUNCTION assessment_private.rollback_department_targets_2027(p_id bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE v_import assessment_private.department_target_imports%ROWTYPE; v_current jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('assessment.department_targets.2027'));
  LOCK TABLE assessment_private.department_target_tiers IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO v_import FROM assessment_private.department_target_imports WHERE id=p_id FOR UPDATE;
  IF NOT FOUND OR v_import.rolled_back_at IS NOT NULL THEN RAISE EXCEPTION 'Import missing or already rolled back'; END IF;
  IF EXISTS (SELECT FROM assessment_private.department_target_imports WHERE target_year=2027 AND id > p_id AND rolled_back_at IS NULL) THEN
    RAISE EXCEPTION 'A later target import is still active';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('scope',scope,'department',department,'tier',tier,'month',month,'amount_yuan',amount_yuan)
    ORDER BY scope,department,tier,month), '[]'::jsonb) INTO v_current
    FROM assessment_private.department_target_tiers WHERE target_year=2027;
  IF v_current <> v_import.after_rows THEN RAISE EXCEPTION 'Target rows changed since import'; END IF;
  DELETE FROM assessment_private.department_target_tiers WHERE target_year=2027;
  INSERT INTO assessment_private.department_target_tiers(target_year,scope,department,tier,month,amount_yuan)
    SELECT 2027,scope,department,tier,month,amount_yuan
    FROM jsonb_to_recordset(v_import.before_rows) AS x(scope text,department text,tier integer,month integer,amount_yuan numeric);
  UPDATE assessment_private.department_target_imports SET rolled_back_at=now() WHERE id=p_id;
END
$fn$;
REVOKE ALL ON FUNCTION assessment_private.apply_department_targets_2027(text,jsonb),
  assessment_private.rollback_department_targets_2027(bigint) FROM PUBLIC;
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
      EXECUTE format('REVOKE ALL ON TABLE assessment_private.department_target_tiers, assessment_private.department_target_imports FROM %I', r_name);
      EXECUTE format('REVOKE ALL ON SEQUENCE assessment_private.department_target_imports_id_seq FROM %I', r_name);
      EXECUTE format('REVOKE ALL ON FUNCTION assessment_private.apply_department_targets_2027(text,jsonb), assessment_private.rollback_department_targets_2027(bigint) FROM %I', r_name);
    END IF;
  END LOOP;
END
$revoke_roles$;
NOTIFY pgrst, 'reload schema';
COMMIT;
