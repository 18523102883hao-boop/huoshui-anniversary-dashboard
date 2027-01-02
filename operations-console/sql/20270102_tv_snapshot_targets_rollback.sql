-- 仅在当前 assessment_private.tv_snapshot 仍为本迁移版本时逐字节恢复原定义。
BEGIN;
DO $rollback$
DECLARE
  v_sig text := 'assessment_private.tv_snapshot(bigint,timestamptz)';
  v_item record;
  v_current_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('assessment.tv_snapshot.targets'));
  IF (SELECT count(*) FROM assessment_private.tv_target_function_backup) <> 1 THEN
    RAISE EXCEPTION 'Incomplete tv_snapshot backup';
  END IF;
  SELECT * INTO v_item FROM assessment_private.tv_target_function_backup WHERE signature = v_sig;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Missing backup row for %', v_sig;
  END IF;
  SELECT md5(prosrc) INTO v_current_hash FROM pg_proc WHERE oid = to_regprocedure(v_item.signature);
  IF v_current_hash IS DISTINCT FROM v_item.after_hash THEN
    RAISE EXCEPTION 'tv_snapshot has changed since migration: %', v_item.signature;
  END IF;
  EXECUTE v_item.before_definition;
  SELECT md5(prosrc) INTO v_current_hash FROM pg_proc WHERE oid = to_regprocedure(v_item.signature);
  IF v_current_hash IS DISTINCT FROM v_item.before_hash THEN
    RAISE EXCEPTION 'tv_snapshot restore hash mismatch: %', v_item.signature;
  END IF;
  DELETE FROM assessment_private.tv_target_function_backup WHERE signature = v_sig;
END
$rollback$;
DROP FUNCTION IF EXISTS assessment_private.tv_target_policy(jsonb);
NOTIFY pgrst, 'reload schema';
COMMIT;
