-- Apply after tv-upstream.sql, report-upstream.sql and report-products.sql.
-- Enables server-to-server reporting through an Edge Function bridge without legacy HS256 JWTs.
BEGIN;

CREATE TABLE IF NOT EXISTS assessment_private.report_bridge_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

REVOKE ALL ON assessment_private.report_bridge_keys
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
  RETURN public.assessment_report(p_action, p_actor_id, coalesce(p_input, '{}'::jsonb));
END
$bridge$;

REVOKE ALL ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb)
  FROM PUBLIC, anon, authenticated,
       assessment_director_reader, assessment_manager_reader, assessment_report_writer;
GRANT EXECUTE ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb) TO service_role;

-- Keep the legacy Data API writer revoked and preserve existing TV / manager / director grants.
REVOKE EXECUTE ON FUNCTION public.assessment_report(text,text,jsonb) FROM assessment_report_writer;
REVOKE SELECT, INSERT ON storage.objects FROM assessment_report_writer;

DO $test_role_cleanup$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login') THEN
    EXECUTE 'REVOKE ALL ON assessment_private.report_bridge_keys FROM assessment_report_test_login';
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
    IF has_table_privilege(r, 'assessment_private.report_bridge_keys', 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'Unexpected table privilege on report_bridge_keys for %', r;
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

  IF has_function_privilege('assessment_report_writer', 'public.assessment_report(text,text,jsonb)', 'EXECUTE')
     OR has_table_privilege('assessment_report_writer', 'storage.objects', 'SELECT,INSERT') THEN
    RAISE EXCEPTION 'Legacy assessment_report_writer grants must remain revoked';
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login') THEN
    IF has_table_privilege('assessment_report_test_login', 'assessment_private.report_bridge_keys', 'SELECT,INSERT,UPDATE,DELETE')
       OR has_function_privilege('assessment_report_test_login', 'public.assessment_report_bridge(text,text,text,jsonb)', 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected bridge privilege for assessment_report_test_login';
    END IF;
  END IF;
END
$verify$;

NOTIFY pgrst, 'reload schema';
COMMIT;
