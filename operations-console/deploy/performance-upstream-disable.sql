-- Stop both new RPCs without restoring legacy public access or deleting private configuration.
BEGIN;
REVOKE EXECUTE ON FUNCTION public.assessment_director_snapshot(text,text) FROM assessment_director_reader;
REVOKE EXECUTE ON FUNCTION public.assessment_manager_snapshot(text,text) FROM assessment_manager_reader;
NOTIFY pgrst, 'reload schema';
COMMIT;
