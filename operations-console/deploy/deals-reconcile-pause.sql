-- Stop new sync writes after pausing the job owner and draining in-flight work.
BEGIN;
REVOKE EXECUTE ON FUNCTION public.assessment_replace_deals_v2(date,date,timestamptz,jsonb,jsonb,jsonb)
FROM assessment_deals_writer;
COMMIT;
