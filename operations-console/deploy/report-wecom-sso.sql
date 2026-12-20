-- Apply after tv-upstream.sql, report-upstream.sql, report-products.sql and report-bridge.sql.
-- Adds idempotent WeCom OAuth2 silent SSO staff binding & resolution through the existing Edge Function bridge.
-- Rollback / cleanup: apply deploy/report-wecom-sso-disable.sql (restores bridge function, drops resolve_wecom_actor,
-- and documents optional wecom_userid cleanup without touching historical report deals or TV/board grants).
BEGIN;

ALTER TABLE assessment_private.report_staff
  ADD COLUMN IF NOT EXISTS wecom_userid text;

DO $wecom_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'assessment_private.report_staff'::regclass
      AND conname = 'report_staff_wecom_userid_key'
  ) THEN
    ALTER TABLE assessment_private.report_staff
      ADD CONSTRAINT report_staff_wecom_userid_key UNIQUE (wecom_userid);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'assessment_private.report_staff'::regclass
      AND conname = 'report_staff_wecom_userid_check'
  ) THEN
    ALTER TABLE assessment_private.report_staff
      ADD CONSTRAINT report_staff_wecom_userid_check
      CHECK (wecom_userid IS NULL OR (btrim(wecom_userid) <> '' AND length(wecom_userid) <= 128 AND btrim(wecom_userid) = wecom_userid));
  END IF;
END
$wecom_constraints$;

REVOKE ALL ON assessment_private.report_staff
  FROM PUBLIC, anon, authenticated, service_role,
       assessment_director_reader, assessment_manager_reader, assessment_report_writer;

CREATE OR REPLACE FUNCTION assessment_private.resolve_wecom_actor(
  p_wecom_userid text,
  p_wecom_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $resolve$
DECLARE
  v_userid text := btrim(coalesce(p_wecom_userid, ''));
  v_name text := btrim(coalesce(p_wecom_name, ''));
  v_existing record;
  v_name_count integer := 0;
  v_candidate record;
  v_bound_actor text;
BEGIN
  IF v_userid = '' OR length(v_userid) > 128 THEN
    RAISE EXCEPTION 'WeCom userid invalid' USING ERRCODE = '22023';
  END IF;
  IF length(v_name) > 128 THEN
    RAISE EXCEPTION 'WeCom name invalid' USING ERRCODE = '22023';
  END IF;

  -- 1. 优先按已固化的 wecom_userid 精确查找（若已绑定但账号已停用/离职，绝不回落姓名重绑）
  SELECT m.actor_id, m.staff_id, m.enabled, s.name AS staff_name, s.role, s.active,
         coalesce(s.is_test, false) AS is_test,
         (
           s.role IN ('coach', 'sales')
           AND (
             coalesce(s.is_test, false)
             OR EXISTS (
               SELECT FROM assessment_private.staff_scope scope
               WHERE scope.scope = 'manager' AND scope.staff_id = m.staff_id
             )
           )
         ) AS can_report
    INTO v_existing
    FROM assessment_private.report_staff m
    LEFT JOIN public.staff s ON s.id::text = m.staff_id
    WHERE m.wecom_userid = v_userid;

  IF FOUND THEN
    IF v_existing.enabled AND coalesce(v_existing.active, false) AND v_existing.can_report THEN
      RETURN jsonb_build_object(
        'actorId', v_existing.actor_id,
        'staffId', v_existing.staff_id,
        'staffName', v_existing.staff_name,
        'role', v_existing.role,
        'isTest', v_existing.is_test,
        'matchedBy', 'wecom_userid'
      );
    END IF;
    RAISE EXCEPTION 'WeCom staff unmatched' USING ERRCODE = '42501';
  END IF;

  -- 2. 未绑定且企微姓名非空：仅当全名册中精确匹配恰好 1 名在职可报单且未绑定员工时，固化写入 wecom_userid
  IF v_name = '' THEN
    RAISE EXCEPTION 'WeCom staff unmatched' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('wecom_bind_uid:' || v_userid, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('wecom_bind_name:' || v_name, 0));

  -- 加锁后复查一次 wecom_userid，防并发重复绑定
  SELECT m.actor_id, m.staff_id, m.enabled, s.name AS staff_name, s.role, s.active,
         coalesce(s.is_test, false) AS is_test,
         (
           s.role IN ('coach', 'sales')
           AND (
             coalesce(s.is_test, false)
             OR EXISTS (
               SELECT FROM assessment_private.staff_scope scope
               WHERE scope.scope = 'manager' AND scope.staff_id = m.staff_id
             )
           )
         ) AS can_report
    INTO v_existing
    FROM assessment_private.report_staff m
    LEFT JOIN public.staff s ON s.id::text = m.staff_id
    WHERE m.wecom_userid = v_userid;

  IF FOUND THEN
    IF v_existing.enabled AND coalesce(v_existing.active, false) AND v_existing.can_report THEN
      RETURN jsonb_build_object(
        'actorId', v_existing.actor_id,
        'staffId', v_existing.staff_id,
        'staffName', v_existing.staff_name,
        'role', v_existing.role,
        'isTest', v_existing.is_test,
        'matchedBy', 'wecom_userid'
      );
    END IF;
    RAISE EXCEPTION 'WeCom staff unmatched' USING ERRCODE = '42501';
  END IF;

  -- 同名冲突防护：若存在多条同名的在职报单员工（即使其中有已绑定者），一律拒绝自动绑定
  SELECT count(*)::integer INTO v_name_count
    FROM assessment_private.report_staff m
    JOIN public.staff s ON s.id::text = m.staff_id
    WHERE btrim(s.name) = v_name
      AND m.enabled
      AND s.active
      AND s.role IN ('coach', 'sales')
      AND (
        coalesce(s.is_test, false)
        OR EXISTS (
          SELECT FROM assessment_private.staff_scope scope
          WHERE scope.scope = 'manager' AND scope.staff_id = m.staff_id
        )
      );

  IF v_name_count <> 1 THEN
    RAISE EXCEPTION 'WeCom staff unmatched' USING ERRCODE = '42501';
  END IF;

  SELECT m.actor_id, m.staff_id, m.wecom_userid, s.name AS staff_name, s.role,
         coalesce(s.is_test, false) AS is_test
    INTO v_candidate
    FROM assessment_private.report_staff m
    JOIN public.staff s ON s.id::text = m.staff_id
    WHERE btrim(s.name) = v_name
      AND m.wecom_userid IS NULL
      AND m.enabled
      AND s.active
      AND s.role IN ('coach', 'sales')
      AND (
        coalesce(s.is_test, false)
        OR EXISTS (
          SELECT FROM assessment_private.staff_scope scope
          WHERE scope.scope = 'manager' AND scope.staff_id = m.staff_id
        )
      );

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WeCom staff unmatched' USING ERRCODE = '42501';
  END IF;

  UPDATE assessment_private.report_staff
    SET wecom_userid = v_userid
    WHERE actor_id = v_candidate.actor_id
      AND wecom_userid IS NULL
    RETURNING actor_id INTO v_bound_actor;

  IF v_bound_actor IS NULL THEN
    RAISE EXCEPTION 'WeCom staff unmatched' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'actorId', v_candidate.actor_id,
    'staffId', v_candidate.staff_id,
    'staffName', v_candidate.staff_name,
    'role', v_candidate.role,
    'isTest', v_candidate.is_test,
    'matchedBy', 'name_bound'
  );
END
$resolve$;

REVOKE ALL ON FUNCTION assessment_private.resolve_wecom_actor(text,text)
  FROM PUBLIC, anon, authenticated, service_role,
       assessment_director_reader, assessment_manager_reader, assessment_report_writer;

CREATE OR REPLACE FUNCTION public.assessment_report_bridge(
  p_key_hash text,
  p_action text,
  p_actor_id text,
  p_input jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $bridge$
BEGIN
  IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Bridge key invalid' USING ERRCODE = '42501';
  END IF;
  PERFORM FROM assessment_private.report_bridge_keys
    WHERE key_hash = p_key_hash AND enabled AND revoked_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bridge key invalid' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'resolve_wecom_actor' THEN
    RETURN assessment_private.resolve_wecom_actor(
      coalesce(p_input, '{}'::jsonb)->>'wecomUserId',
      coalesce(p_input, '{}'::jsonb)->>'wecomName'
    );
  END IF;

  RETURN public.assessment_report(p_action, p_actor_id, coalesce(p_input, '{}'::jsonb));
END
$bridge$;

REVOKE ALL ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb)
  FROM PUBLIC, anon, authenticated,
       assessment_director_reader, assessment_manager_reader, assessment_report_writer;
GRANT EXECUTE ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb) TO service_role;

DO $test_role_cleanup$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login') THEN
    EXECUTE 'REVOKE ALL ON assessment_private.report_staff FROM assessment_report_test_login';
    EXECUTE 'REVOKE ALL ON FUNCTION assessment_private.resolve_wecom_actor(text,text) FROM assessment_report_test_login';
    EXECUTE 'REVOKE ALL ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb) FROM assessment_report_test_login';
  END IF;
END
$test_role_cleanup$;

DO $verify$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY[
    'anon', 'authenticated', 'service_role',
    'assessment_director_reader', 'assessment_manager_reader', 'assessment_report_writer'
  ] LOOP
    IF has_table_privilege(r, 'assessment_private.report_staff', 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'Unexpected table privilege on report_staff for %', r;
    END IF;
    IF has_function_privilege(r, 'assessment_private.resolve_wecom_actor(text,text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected execute privilege on resolve_wecom_actor for %', r;
    END IF;
  END LOOP;

  FOREACH r IN ARRAY ARRAY[
    'anon', 'authenticated',
    'assessment_director_reader', 'assessment_manager_reader', 'assessment_report_writer'
  ] LOOP
    IF has_function_privilege(r, 'public.assessment_report_bridge(text,text,text,jsonb)', 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected execute privilege on assessment_report_bridge for %', r;
    END IF;
  END LOOP;

  IF NOT has_function_privilege('service_role', 'public.assessment_report_bridge(text,text,text,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role must be able to execute assessment_report_bridge';
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login') THEN
    IF has_table_privilege('assessment_report_test_login', 'assessment_private.report_staff', 'SELECT,INSERT,UPDATE,DELETE')
       OR has_function_privilege('assessment_report_test_login', 'assessment_private.resolve_wecom_actor(text,text)', 'EXECUTE')
       OR has_function_privilege('assessment_report_test_login', 'public.assessment_report_bridge(text,text,text,jsonb)', 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected WeCom SSO privilege for assessment_report_test_login';
    END IF;
  END IF;
END
$verify$;

NOTIFY pgrst, 'reload schema';
COMMIT;
