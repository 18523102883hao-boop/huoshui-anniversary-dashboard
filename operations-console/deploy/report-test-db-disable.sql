-- Leave formal intake and the legacy reporter RPC disabled. Preserve receipts.
BEGIN;
ALTER ROLE assessment_report_test_login NOLOGIN;
REVOKE EXECUTE ON FUNCTION assessment_private.report_test_session(text,text,jsonb) FROM assessment_report_test_login;
REVOKE USAGE ON SCHEMA assessment_private FROM assessment_report_test_login;
COMMIT;
