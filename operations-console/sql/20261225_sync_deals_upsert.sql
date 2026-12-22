BEGIN;

CREATE OR REPLACE FUNCTION public.assessment_sync_deals_upsert(
  p_since date, p_until date, p_rows jsonb, p_anomalies jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_synced_at timestamptz;
  written integer;
BEGIN
  IF p_since IS NULL OR p_until IS NULL OR p_since > p_until
     OR p_until - p_since > 31 OR p_until > timezone('Asia/Shanghai', now())::date
     OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_anomalies) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION '逐单同步参数无效' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_rows) = 0 OR jsonb_array_length(p_rows) > 2000
     OR length(p_rows::text) > 1000000 OR length(p_anomalies::text) > 500000 THEN
    RAISE EXCEPTION '逐单同步批次无有效数据或超出上限' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(26828, 1);
  v_synced_at := clock_timestamp();

  IF EXISTS (
    SELECT 1 FROM jsonb_populate_recordset(NULL::public.wecom_deals, p_rows) d
    WHERE d.deal_date IS NULL OR d.deal_date NOT BETWEEN p_since AND p_until
       OR d.dept IS NULL OR d.dept NOT IN ('会籍部', '泳训部')
       OR d.slot IS NULL OR d.slot NOT BETWEEN 1 AND 10
       OR d.staff_name IS NULL OR btrim(d.staff_name) = ''
       OR d.staff_raw IS NULL OR btrim(d.staff_raw) = ''
       OR d.amount IS NULL OR d.amount::text IN ('NaN','Infinity','-Infinity')
       OR NOT EXISTS (
         SELECT 1 FROM public.staff s
         WHERE s.name = d.staff_name
           AND s.role = CASE d.dept WHEN '会籍部' THEN 'sales' ELSE 'coach' END
           AND s.active IS DISTINCT FROM false AND s.is_test IS DISTINCT FROM true
       )
  ) THEN
    RAISE EXCEPTION '逐单日期、部门、员工或金额校验失败，未写库' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.wecom_deals AS saved
    (dept, staff_name, staff_raw, deal_date, slot, product, attribute, source, card_type, amount, raw, synced_at)
  SELECT d.dept, d.staff_name, d.staff_raw, d.deal_date, d.slot, d.product, d.attribute,
    d.source, d.card_type, d.amount, d.raw, v_synced_at
  FROM jsonb_populate_recordset(NULL::public.wecom_deals, p_rows) d
  ON CONFLICT (dept, staff_raw, deal_date, slot) DO UPDATE SET
    staff_name = excluded.staff_name, product = excluded.product, attribute = excluded.attribute,
    source = excluded.source, card_type = excluded.card_type, amount = excluded.amount,
    raw = excluded.raw, synced_at = excluded.synced_at;
  GET DIAGNOSTICS written = ROW_COUNT;

  INSERT INTO public.wecom_sync_meta (key, value, updated_at)
  VALUES ('deals_last_sync', jsonb_build_object(
    'synced_at', v_synced_at, 'range_start', p_since, 'range_end', p_until,
    'rows', written, 'anomalies', p_anomalies
  ), v_synced_at)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;

  RETURN jsonb_build_object('rows', written, 'synced_at', v_synced_at);
END
$fn$;

REVOKE ALL ON FUNCTION public.assessment_sync_deals_upsert(date,date,jsonb,jsonb)
FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader, assessment_advisor_bridge;
GRANT EXECUTE ON FUNCTION public.assessment_sync_deals_upsert(date,date,jsonb,jsonb) TO assessment_task_ingester;

DO $verify$
BEGIN
  IF NOT has_function_privilege('assessment_task_ingester','public.assessment_sync_deals_upsert(date,date,jsonb,jsonb)','EXECUTE')
     OR has_function_privilege('anon','public.assessment_sync_deals_upsert(date,date,jsonb,jsonb)','EXECUTE')
     OR has_function_privilege('authenticated','public.assessment_sync_deals_upsert(date,date,jsonb,jsonb)','EXECUTE') THEN
    RAISE EXCEPTION '逐单 RPC 权限校验失败';
  END IF;
END
$verify$;
NOTIFY pgrst, 'reload schema';
COMMIT;
