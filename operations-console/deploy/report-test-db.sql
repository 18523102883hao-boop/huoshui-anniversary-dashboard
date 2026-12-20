-- Apply after report-upstream.sql, through the existing authorized migration operator.
-- Prepare a separate, direct PostgreSQL identity. Do not add it to authenticator.
BEGIN;

DO $setup$
BEGIN
  IF current_user IN (
    'anon', 'authenticated', 'authenticator', 'service_role',
    'assessment_director_reader', 'assessment_manager_reader', 'assessment_report_writer'
  ) THEN
    RAISE EXCEPTION 'Run test reporting migration as an authorized database admin role';
  END IF;
  IF NOT EXISTS (
    SELECT FROM assessment_private.report_settings
    WHERE singleton AND NOT accepting AND starts_on IS NULL
  ) THEN
    RAISE EXCEPTION 'Formal reporting must be paused and no cutover scheduled';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login') THEN
    CREATE ROLE assessment_report_test_login NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4;
  END IF;
  ALTER ROLE assessment_report_test_login SET statement_timeout = '5000';
  IF EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'assessment_report_test_login'
      AND (rolsuper OR rolinherit OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
        OR rolconnlimit <> 4)
  ) THEN
    RAISE EXCEPTION 'Unexpected attributes on the test runtime role';
  END IF;
  IF EXISTS (
    SELECT FROM pg_auth_members m
    WHERE m.member = 'assessment_report_test_login'::regrole
       OR (m.roleid = 'assessment_report_test_login'::regrole
           AND NOT (m.member = current_user::regrole
                    AND m.admin_option
                    AND NOT pg_has_role(m.member, 'assessment_report_test_login', 'USAGE')))
  ) THEN
    RAISE EXCEPTION 'Test role must have no membership and must not be assumable';
  END IF;
END
$setup$;

-- Stop direct invocation of the report RPC via the old Data API writer in this
-- test-only mode. Existing TV readers and their grants are outside this change.
REVOKE EXECUTE ON FUNCTION public.assessment_report(text,text,jsonb) FROM assessment_report_writer;
REVOKE SELECT, INSERT ON storage.objects FROM assessment_report_writer;

CREATE OR REPLACE FUNCTION assessment_private.report_test_session(p_action text, p_actor_id text, p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $test$
DECLARE
  result jsonb;
BEGIN
  IF session_user <> 'assessment_report_test_login' THEN
    RAISE EXCEPTION 'Test runtime login required' USING ERRCODE = '42501';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('context','submit','revoke') THEN
    RAISE EXCEPTION 'Unsupported test reporting action' USING ERRCODE = '22023';
  END IF;

  -- Lock through the nested call so a concurrent cutover or employee edit
  -- cannot turn an isolated test submission into a formal transaction.
  PERFORM FROM assessment_private.report_settings
    WHERE singleton AND NOT accepting AND starts_on IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Test-only intake is paused' USING ERRCODE = '55000';
  END IF;
  PERFORM FROM assessment_private.report_staff m JOIN public.staff s ON s.id::text = m.staff_id
    WHERE m.actor_id = p_actor_id AND m.enabled AND s.active AND s.is_test IS TRUE AND s.role IN ('coach','sales')
    FOR SHARE OF m,s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Isolated reporting account not mapped' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'submit' THEN
    IF p_input->>'proofPath' IS NOT NULL OR coalesce(p_input->>'customer','') <> '' OR coalesce(p_input->>'note','') <> '' THEN
      RAISE EXCEPTION 'Test reports accept synthetic transaction fields only' USING ERRCODE = '22023';
    END IF;
    p_input := jsonb_build_object('requestId',p_input->>'requestId','productId',p_input->>'productId',
      'amountCents',p_input->'amountCents','quantity',p_input->'quantity',
      'dealType',p_input->>'dealType','attribute',p_input->>'attribute')
      || CASE WHEN p_input ? 'customProductName'
        THEN jsonb_build_object('customProductName', p_input->>'customProductName')
        ELSE '{}'::jsonb END;
  ELSIF p_action = 'revoke' THEN
    PERFORM FROM assessment_private.report_deals
      WHERE id = (p_input->>'id')::uuid AND actor_id = p_actor_id AND is_test FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Test report not found' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  result := public.assessment_report(p_action,p_actor_id,p_input);
  IF p_action = 'context' THEN
    RETURN result || jsonb_build_object('testOnly',true,'records',coalesce((
      SELECT jsonb_agg(receipt) FROM jsonb_array_elements(result->'records') receipt
      WHERE receipt->>'isTest' = 'true'
    ),'[]'::jsonb));
  END IF;
  RETURN result;
END
$test$;

REVOKE ALL ON FUNCTION assessment_private.report_test_session(text,text,jsonb)
  FROM PUBLIC, anon, authenticated, assessment_director_reader, assessment_manager_reader, assessment_report_writer;
GRANT USAGE ON SCHEMA assessment_private TO assessment_report_test_login;
GRANT EXECUTE ON FUNCTION assessment_private.report_test_session(text,text,jsonb) TO assessment_report_test_login;

DO $verify$
BEGIN
  IF has_schema_privilege('assessment_report_test_login','assessment_private','CREATE')
     OR has_table_privilege('assessment_report_test_login','assessment_private.report_deals','SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('assessment_report_test_login','public.wecom_deals','SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('assessment_report_test_login','storage.objects','SELECT,INSERT')
     OR has_function_privilege('assessment_report_test_login','public.assessment_report(text,text,jsonb)','EXECUTE')
     OR has_function_privilege('assessment_report_writer','public.assessment_report(text,text,jsonb)','EXECUTE')
     OR has_function_privilege('authenticated','assessment_private.report_test_session(text,text,jsonb)','EXECUTE') THEN
    RAISE EXCEPTION 'Invalid test report access matrix';
  END IF;
END
$verify$;
NOTIFY pgrst, 'reload schema';
COMMIT;
