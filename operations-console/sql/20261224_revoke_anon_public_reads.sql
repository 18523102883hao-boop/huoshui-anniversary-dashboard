-- S4 生产已生效的匿名读取收口。完成最小权限同步及核对后执行。
-- 原有写权限、RLS 策略及其他业务表授权继续有效。
BEGIN;

DO $revoke$
DECLARE
  relation regclass;
  cols text;
BEGIN
  IF to_regprocedure('public.assessment_sync_staff_roster()') IS NULL
     OR to_regprocedure('public.assessment_sync_facts_tables(date,date)') IS NULL
     OR to_regprocedure('public.assessment_sync_workload_upsert(jsonb)') IS NULL
     OR to_regprocedure('public.assessment_sync_deals_upsert(date,date,jsonb,jsonb)') IS NULL THEN
    RAISE EXCEPTION '请先安装并核对最小权限同步 RPC';
  END IF;

  FOREACH relation IN ARRAY ARRAY[
    'public.staff'::regclass, 'public.targets'::regclass, 'public.worklogs'::regclass,
    'public.wecom_deals'::regclass, 'public.wecom_sync_meta'::regclass
  ] LOOP
    EXECUTE format('REVOKE SELECT ON TABLE %s FROM anon', relation);
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols
    FROM pg_attribute WHERE attrelid = relation AND attnum > 0 AND NOT attisdropped;
    IF cols IS NOT NULL THEN
      EXECUTE format('REVOKE SELECT (%s) ON TABLE %s FROM anon', cols, relation);
    END IF;
    IF has_any_column_privilege('anon', relation, 'SELECT') THEN
      RAISE EXCEPTION 'anon 仍可读取 %', relation;
    END IF;
  END LOOP;
END
$revoke$;

NOTIFY pgrst, 'reload schema';
COMMIT;
