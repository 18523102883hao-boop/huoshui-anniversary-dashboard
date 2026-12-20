-- Rollback / disable WeCom SSO bridge resolution without touching report deals,
-- TV celebrations, or manager/director performance grants.
-- Note: wecom_userid column is preserved by default so re-enabling keeps existing bindings.
-- To also wipe bindings after disable, run manually:
--   UPDATE assessment_private.report_staff SET wecom_userid = NULL;
--   ALTER TABLE assessment_private.report_staff DROP COLUMN IF EXISTS wecom_userid;
BEGIN;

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

DO $test_role_cleanup$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb) FROM assessment_report_test_login';
  END IF;
END
$test_role_cleanup$;

DROP FUNCTION IF EXISTS assessment_private.resolve_wecom_actor(text,text);

NOTIFY pgrst, 'reload schema';
COMMIT;
