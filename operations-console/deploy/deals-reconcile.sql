-- Apply after report-upstream.sql and report-products.sql.
BEGIN;

DO $role$
BEGIN
  IF to_regprocedure('assessment_private.report_has_withdrawal(date)') IS NULL THEN
    RAISE EXCEPTION 'Apply the current report-upstream.sql before deals-reconcile.sql';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_deals_writer') THEN
    CREATE ROLE assessment_deals_writer NOLOGIN NOINHERIT;
  END IF;
END
$role$;
GRANT assessment_deals_writer TO authenticator;
GRANT USAGE ON SCHEMA public TO assessment_deals_writer;

-- Retire the previous entry point so old clients cannot certify an unsafe day.
DO $legacy$
BEGIN
  IF to_regprocedure('public.assessment_replace_deals(date,date,timestamptz,jsonb,jsonb,jsonb)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.assessment_replace_deals(date,date,timestamptz,jsonb,jsonb,jsonb)
      FROM PUBLIC, anon, authenticated, service_role, assessment_deals_writer;
  END IF;
END
$legacy$;

CREATE TABLE IF NOT EXISTS assessment_private.report_withdrawal_observations (
  day date NOT NULL,
  observed_at timestamptz NOT NULL,
  source_rows jsonb NOT NULL,
  PRIMARY KEY (day, observed_at)
);
REVOKE ALL ON assessment_private.report_withdrawal_observations
  FROM PUBLIC, anon, authenticated, assessment_deals_writer;

-- Keep the original observation even when a correction replaces the window.
INSERT INTO assessment_private.report_withdrawal_observations (day,observed_at,source_rows)
  SELECT w.day,w.observed_at,w.source_rows FROM assessment_private.deals_sync_windows w
  WHERE assessment_private.report_has_withdrawal(w.day)
  ON CONFLICT DO NOTHING;

-- Invalidate saved handoffs from before the withdrawal guard on upgrade.
DELETE FROM assessment_private.report_reconciled_days r
  WHERE assessment_private.report_has_withdrawal(r.day);

CREATE OR REPLACE FUNCTION public.assessment_replace_deals_v2(
  p_since date, p_until date, p_observed_at timestamptz, p_rows jsonb, p_manifest jsonb, p_anomalies jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $sync$
DECLARE
  day_key date;
  expected jsonb;
  actual jsonb;
  previous assessment_private.deals_sync_windows%ROWTYPE;
  row_count integer;
  withdrawal boolean;
BEGIN
  IF p_since IS NULL OR p_until IS NULL OR p_until < p_since OR p_until - p_since > 31
     OR p_observed_at IS NULL OR p_observed_at > statement_timestamp() + interval '1 minute'
     OR p_until > (p_observed_at AT TIME ZONE 'Asia/Shanghai')::date
     OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) = 0
     OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid source window' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(283572621, 1);

  IF EXISTS (SELECT FROM jsonb_populate_recordset(NULL::public.wecom_deals, p_rows) d
     WHERE d.deal_date IS NULL OR d.deal_date NOT BETWEEN p_since AND p_until
       OR d.dept IS NULL OR d.dept NOT IN ('泳训部','会籍部')
       OR nullif(btrim(d.staff_name),'') IS NULL OR nullif(btrim(d.staff_raw),'') IS NULL
       OR d.amount IS NULL OR d.amount <> round(d.amount,2) OR d.slot IS NULL OR d.slot NOT BETWEEN 1 AND 10) THEN
    RAISE EXCEPTION 'Invalid source deal' USING ERRCODE = '22023';
  END IF;

  FOR day_key IN SELECT p_since + n FROM generate_series(0, p_until-p_since) n LOOP
    expected := p_manifest -> day_key::text;
    SELECT jsonb_agg(jsonb_build_array(dept, staff_name, entries, cents) ORDER BY dept COLLATE "C", staff_name COLLATE "C")
      INTO actual
      FROM (SELECT dept, staff_name, count(*) entries, sum(amount * 100)::bigint cents
            FROM jsonb_populate_recordset(NULL::public.wecom_deals, p_rows) d
            WHERE d.deal_date = day_key GROUP BY dept,staff_name) teams;
    IF actual IS NULL OR expected IS DISTINCT FROM actual OR
       NOT EXISTS (SELECT FROM jsonb_array_elements(actual) item WHERE item->>0 = '泳训部') OR
       NOT EXISTS (SELECT FROM jsonb_array_elements(actual) item WHERE item->>0 = '会籍部') THEN
      RAISE EXCEPTION 'Source counts or cents do not certify day %', day_key USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(coalesce(p_anomalies->'daily_variance','[]'::jsonb)) item
               WHERE item->>'date' = day_key::text) THEN
      RAISE EXCEPTION 'Source daily total differs for day %', day_key USING ERRCODE = '22023';
    END IF;
    SELECT * INTO previous FROM assessment_private.deals_sync_windows WHERE day = day_key;
    IF FOUND AND previous.observed_at > p_observed_at THEN
      RAISE EXCEPTION 'Source observation is stale' USING ERRCODE = '40001';
    END IF;
    IF FOUND AND previous.observed_at = p_observed_at AND previous.source_rows IS DISTINCT FROM
       (SELECT jsonb_agg(item ORDER BY item) FROM jsonb_array_elements(p_rows) item WHERE (item->>'deal_date')::date = day_key) THEN
      RAISE EXCEPTION 'Source retry payload differs' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  DELETE FROM public.wecom_deals d WHERE d.deal_date BETWEEN p_since AND p_until
    AND d.dept IN ('泳训部','会籍部')
    AND NOT EXISTS (
      SELECT FROM jsonb_populate_recordset(NULL::public.wecom_deals, p_rows) incoming
      WHERE (incoming.dept,incoming.staff_raw,incoming.deal_date,incoming.slot) = (d.dept,d.staff_raw,d.deal_date,d.slot)
    );
  INSERT INTO public.wecom_deals (dept,staff_name,staff_raw,deal_date,slot,product,attribute,source,card_type,amount,raw,synced_at)
    SELECT dept,staff_name,staff_raw,deal_date,slot,product,attribute,source,card_type,amount,raw,p_observed_at
      FROM jsonb_populate_recordset(NULL::public.wecom_deals, p_rows)
    ON CONFLICT (dept,staff_raw,deal_date,slot) DO UPDATE SET
      staff_name = excluded.staff_name, product = excluded.product, attribute = excluded.attribute,
      source = excluded.source, card_type = excluded.card_type, amount = excluded.amount,
      raw = excluded.raw, synced_at = excluded.synced_at;
  GET DIAGNOSTICS row_count = ROW_COUNT;

  FOR day_key IN SELECT p_since + n FROM generate_series(0, p_until-p_since) n LOOP
    SELECT jsonb_agg(item ORDER BY item) INTO actual
      FROM jsonb_array_elements(p_rows) item WHERE (item->>'deal_date')::date = day_key;
    withdrawal := assessment_private.report_has_withdrawal(day_key);
    IF withdrawal THEN
      INSERT INTO assessment_private.report_withdrawal_observations (day,observed_at,source_rows)
        SELECT w.day,w.observed_at,w.source_rows FROM assessment_private.deals_sync_windows w WHERE w.day = day_key
        UNION ALL SELECT day_key,p_observed_at,actual
        ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO assessment_private.deals_sync_windows (day,observed_at,source_rows)
      VALUES (day_key,p_observed_at,actual)
      ON CONFLICT (day) DO UPDATE SET observed_at = excluded.observed_at, source_rows = excluded.source_rows;

    -- A corrected source can make a previously handed-off day provisional again.
    DELETE FROM assessment_private.report_reconciled_days WHERE day = day_key;
    IF NOT withdrawal
       AND day_key < (p_observed_at AT TIME ZONE 'Asia/Shanghai')::date AND EXISTS (
       SELECT FROM assessment_private.report_settings s WHERE s.singleton AND s.starts_on <= day_key
    ) AND NOT EXISTS (
      SELECT FROM (
        SELECT r.dept, s.name, count(*) entries, sum(r.amount_cents) cents
        FROM assessment_private.report_deals r JOIN public.staff s ON s.id::text = r.staff_id
        WHERE r.deal_date = day_key AND NOT r.is_test AND r.revoked_at IS NULL
        GROUP BY r.dept,s.name
      ) reported
      LEFT JOIN (
        SELECT d.dept,d.staff_name,count(*) entries,sum(d.amount*100) cents
        FROM public.wecom_deals d WHERE d.deal_date = day_key AND d.amount > 0 GROUP BY d.dept,d.staff_name
      ) source ON (source.dept,source.staff_name) = (reported.dept,reported.name)
      WHERE (source.entries,source.cents) IS DISTINCT FROM (reported.entries,reported.cents)
    ) THEN
      INSERT INTO assessment_private.report_reconciled_days (day,synced_at) VALUES (day_key,p_observed_at);
    END IF;
  END LOOP;

  INSERT INTO public.wecom_sync_meta (key,value,updated_at)
    VALUES ('deals_last_sync',jsonb_build_object('range_start',p_since,'range_end',p_until,
      'synced_at',p_observed_at,'rows',row_count,'anomalies',p_anomalies),p_observed_at)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE public.wecom_sync_meta.updated_at <= excluded.updated_at;

  RETURN jsonb_build_object('rows',row_count);
END
$sync$;
REVOKE ALL ON FUNCTION public.assessment_replace_deals_v2(date,date,timestamptz,jsonb,jsonb,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assessment_replace_deals_v2(date,date,timestamptz,jsonb,jsonb,jsonb) TO assessment_deals_writer;
COMMIT;
