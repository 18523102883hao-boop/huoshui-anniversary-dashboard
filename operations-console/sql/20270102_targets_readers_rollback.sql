-- 仅在当前函数仍为本迁移版本时恢复；目标数据独立回滚。
BEGIN;
DO $rollback$
DECLARE item record; current_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('assessment.department_targets.readers'));
  IF (SELECT count(*) FROM assessment_private.target_reader_function_backup) <> 3 THEN
    RAISE EXCEPTION 'Incomplete reader backup';
  END IF;
  FOR item IN SELECT * FROM assessment_private.target_reader_function_backup ORDER BY signature LOOP
    SELECT md5(prosrc) INTO current_hash FROM pg_proc WHERE oid=to_regprocedure(item.signature);
    IF current_hash IS DISTINCT FROM item.after_hash THEN RAISE EXCEPTION 'Reader has changed: %',item.signature; END IF;
  END LOOP;
  FOR item IN SELECT * FROM assessment_private.target_reader_function_backup ORDER BY signature LOOP
    EXECUTE item.before_definition;
    SELECT md5(prosrc) INTO current_hash FROM pg_proc WHERE oid=to_regprocedure(item.signature);
    IF current_hash IS DISTINCT FROM item.before_hash THEN RAISE EXCEPTION 'Reader restore failed: %',item.signature; END IF;
  END LOOP;
  DELETE FROM assessment_private.target_reader_function_backup;
END
$rollback$;
DROP FUNCTION IF EXISTS assessment_private.target_policy_2027(text, date);
NOTIFY pgrst, 'reload schema';
COMMIT;
