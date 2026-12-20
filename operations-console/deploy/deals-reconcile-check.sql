-- Read-only release gate. Run as the migration operator with ON_ERROR_STOP.
DO $check$
DECLARE
  writer regprocedure := to_regprocedure('public.assessment_replace_deals_v2(date,date,timestamptz,jsonb,jsonb,jsonb)');
  legacy regprocedure := to_regprocedure('public.assessment_replace_deals(date,date,timestamptz,jsonb,jsonb,jsonb)');
BEGIN
  IF to_regprocedure('assessment_private.report_has_withdrawal(date)') IS NULL
     OR to_regclass('assessment_private.deals_sync_windows') IS NULL
     OR to_regclass('assessment_private.report_reconciled_days') IS NULL
     OR position('report_has_withdrawal' IN pg_get_functiondef('assessment_private.snapshot(text,text,text)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Apply the current report-upstream.sql and preserve its snapshot wrapper';
  END IF;
  IF writer IS NULL OR to_regclass('assessment_private.report_withdrawal_observations') IS NULL THEN
    RAISE EXCEPTION 'Apply deals-reconcile.sql';
  END IF;
  IF (SELECT count(DISTINCT dept) FROM assessment_private.report_products
      WHERE dept IN ('会籍部','泳训部') AND name = '其他产品' AND allow_custom_name) <> 2 THEN
    RAISE EXCEPTION 'Apply report-products.sql';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_deals_writer'
                  AND NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper)
     OR NOT pg_has_role('authenticator', 'assessment_deals_writer', 'MEMBER')
     OR NOT has_function_privilege('assessment_deals_writer', writer, 'EXECUTE')
     OR has_function_privilege('anon', writer, 'EXECUTE')
     OR has_function_privilege('authenticated', writer, 'EXECUTE')
     OR has_function_privilege('service_role', writer, 'EXECUTE')
     OR has_table_privilege('assessment_deals_writer', 'public.wecom_deals', 'INSERT, UPDATE, DELETE')
     OR has_table_privilege('assessment_deals_writer', 'public.wecom_sync_meta', 'INSERT, UPDATE, DELETE')
     OR has_table_privilege('assessment_deals_writer', 'assessment_private.report_withdrawal_observations', 'SELECT, INSERT, UPDATE, DELETE')
     OR (legacy IS NOT NULL AND (
          has_function_privilege('anon', legacy, 'EXECUTE')
          OR has_function_privilege('authenticated', legacy, 'EXECUTE')
          OR has_function_privilege('service_role', legacy, 'EXECUTE')
          OR has_function_privilege('assessment_deals_writer', legacy, 'EXECUTE')
        )) THEN
    RAISE EXCEPTION 'Invalid dedicated writer ACL';
  END IF;
END
$check$;
