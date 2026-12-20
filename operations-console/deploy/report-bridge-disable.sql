-- One-click disable/revoke for the Edge Function report bridge.
-- Preserves audit rows, TV snapshots and manager/director board grants; leaves legacy writer revoked.
BEGIN;

DO $disable$
BEGIN
  IF to_regclass('assessment_private.report_bridge_keys') IS NOT NULL THEN
    UPDATE assessment_private.report_bridge_keys
      SET enabled = false, revoked_at = coalesce(revoked_at, now())
      WHERE enabled OR revoked_at IS NULL;
  END IF;

  IF to_regprocedure('public.assessment_report_bridge(text,text,text,jsonb)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb)
      FROM PUBLIC, anon, authenticated, service_role,
           assessment_director_reader, assessment_manager_reader, assessment_report_writer;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login') THEN
      EXECUTE 'REVOKE ALL ON FUNCTION public.assessment_report_bridge(text,text,text,jsonb) FROM assessment_report_test_login';
    END IF;
  END IF;

  IF to_regprocedure('public.assessment_report(text,text,jsonb)') IS NOT NULL
     AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_writer') THEN
    REVOKE EXECUTE ON FUNCTION public.assessment_report(text,text,jsonb) FROM assessment_report_writer;
  END IF;
END
$disable$;

NOTIFY pgrst, 'reload schema';
COMMIT;
