-- Apply after tv-upstream.sql. Reporting is disabled until starts_on is set.
BEGIN;

DO $role$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_report_writer') THEN
    CREATE ROLE assessment_report_writer NOLOGIN NOINHERIT;
  END IF;
END
$role$;
GRANT assessment_report_writer TO authenticator;
GRANT USAGE ON SCHEMA public TO assessment_report_writer;

CREATE TABLE IF NOT EXISTS assessment_private.report_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  starts_on date,
  accepting boolean NOT NULL DEFAULT false
);
ALTER TABLE assessment_private.report_settings
  ADD COLUMN IF NOT EXISTS accepting_2027 boolean NOT NULL DEFAULT false;
INSERT INTO assessment_private.report_settings (singleton) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS assessment_private.report_reconciled_days (
  day date PRIMARY KEY,
  synced_at timestamptz NOT NULL
);

-- Legacy metadata-only writes cannot certify a trading day.
DROP TRIGGER IF EXISTS assessment_report_reconciled ON public.wecom_sync_meta;
DROP FUNCTION IF EXISTS assessment_private.report_track_reconciliation();
CREATE TABLE IF NOT EXISTS assessment_private.deals_sync_windows (
  day date PRIMARY KEY,
  observed_at timestamptz NOT NULL,
  source_rows jsonb NOT NULL
);
REVOKE ALL ON assessment_private.deals_sync_windows FROM PUBLIC;

CREATE TABLE IF NOT EXISTS assessment_private.report_staff (
  actor_id text PRIMARY KEY,
  staff_id text NOT NULL UNIQUE,
  enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS assessment_private.report_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dept text NOT NULL CHECK (dept IN ('会籍部','泳训部','定金')),
  category text NOT NULL CHECK (category IN ('会籍卡','泳训课','健身','定金')),
  product_group text NOT NULL,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  allow_custom_name boolean NOT NULL DEFAULT false,
  UNIQUE (dept, name)
);
ALTER TABLE assessment_private.report_products
  ADD COLUMN IF NOT EXISTS allow_custom_name boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS assessment_private.report_deals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id text NOT NULL,
  staff_id text NOT NULL,
  request_id uuid NOT NULL,
  input jsonb NOT NULL,
  dept text NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 999999999),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  deal_type text NOT NULL CHECK (deal_type IN ('new','renewal')),
  attribute text NOT NULL CHECK (attribute IN ('新客','老客')),
  is_test boolean NOT NULL,
  deal_date date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  revoked_at timestamptz,
  event_seq bigint UNIQUE REFERENCES assessment_private.tv_celebration_events(seq),
  UNIQUE (actor_id, request_id)
);
CREATE INDEX IF NOT EXISTS report_deals_by_day ON assessment_private.report_deals (deal_date)
WHERE revoked_at IS NULL AND NOT is_test;

CREATE INDEX IF NOT EXISTS report_withdrawals_by_day ON assessment_private.report_deals (deal_date)
WHERE revoked_at IS NOT NULL AND NOT is_test;

-- No common transaction identity exists. A day with a formal withdrawal stays
-- provisional until a business-approved cross-source mapping can certify it.
CREATE OR REPLACE FUNCTION assessment_private.report_has_withdrawal(p_day date)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT FROM assessment_private.report_deals
    WHERE deal_date = p_day AND revoked_at IS NOT NULL AND NOT is_test
  )
$$;
REVOKE ALL ON FUNCTION assessment_private.report_has_withdrawal(date) FROM PUBLIC;

REVOKE ALL ON assessment_private.report_settings, assessment_private.report_reconciled_days, assessment_private.report_staff,
  assessment_private.report_products, assessment_private.report_deals
  FROM PUBLIC, anon, authenticated, assessment_report_writer, assessment_director_reader, assessment_manager_reader;

INSERT INTO storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
VALUES ('assessment-report-proof','assessment-report-proof',false,15728640,ARRAY['image/jpeg','image/png','video/mp4'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
GRANT USAGE ON SCHEMA storage TO assessment_report_writer;
GRANT INSERT, SELECT ON storage.objects TO assessment_report_writer;
DROP POLICY IF EXISTS assessment_report_proof_read ON storage.objects;
CREATE POLICY assessment_report_proof_read ON storage.objects FOR SELECT TO assessment_report_writer
  USING (bucket_id = 'assessment-report-proof' AND name LIKE 'reports/%');
DROP POLICY IF EXISTS assessment_report_proof_insert ON storage.objects;
CREATE POLICY assessment_report_proof_insert ON storage.objects FOR INSERT TO assessment_report_writer
  WITH CHECK (bucket_id = 'assessment-report-proof' AND
    name ~ '^reports/[0-9a-f]{64}/[0-9a-f-]{36}[.](jpg|png|mp4)$');
-- Restrictive policies keep any existing wildcard storage policies from exposing this bucket.
DROP POLICY IF EXISTS assessment_report_proof_private ON storage.objects;
CREATE POLICY assessment_report_proof_private ON storage.objects AS RESTRICTIVE
  FOR ALL TO anon, authenticated USING (bucket_id <> 'assessment-report-proof')
  WITH CHECK (bucket_id <> 'assessment-report-proof');

CREATE OR REPLACE FUNCTION assessment_private.report_receipt(d assessment_private.report_deals, today date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $receipt$
  SELECT jsonb_build_object('id', d.id, 'product', d.product_name, 'amountCents', d.amount_cents,
    'status', CASE WHEN d.revoked_at IS NULL THEN 'active' ELSE 'revoked' END,
    'createdAt', d.created_at, 'canRevoke', d.deal_date = today AND d.revoked_at IS NULL,
    'isTest', d.is_test, 'hasProof', d.input->>'proofPath' IS NOT NULL)
$receipt$;
REVOKE ALL ON FUNCTION assessment_private.report_receipt(assessment_private.report_deals,date)
  FROM PUBLIC, anon, authenticated, assessment_report_writer, assessment_director_reader, assessment_manager_reader;

CREATE OR REPLACE FUNCTION assessment_private.report_intake_open(
  business_day date, starts_on date, accepting boolean, accepting_2027 boolean
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $open$
  SELECT coalesce(accepting AND business_day >= starts_on AND
     ((business_day >= DATE '2026-12-01' AND business_day < DATE '2027-01-01') OR
      (accepting_2027 AND business_day >= DATE '2027-01-01' AND business_day < DATE '2028-01-01')),false);
$open$;
REVOKE ALL ON FUNCTION assessment_private.report_intake_open(date,date,boolean,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.assessment_report(p_action text, p_actor_id text, p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $report$
DECLARE
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  reporter record;
  product assessment_private.report_products%ROWTYPE;
  deal assessment_private.report_deals%ROWTYPE;
  v_input jsonb;
  v_custom_name text;
  v_product_name text;
  submitted_key uuid;
  seq_id bigint;
  can_submit boolean;
BEGIN
  SELECT s.id::text AS id, s.name, s.role, coalesce(s.is_test,false) AS is_test INTO reporter
    FROM assessment_private.report_staff m JOIN public.staff s ON s.id::text = m.staff_id
    WHERE m.actor_id = p_actor_id AND m.enabled AND s.active AND s.role IN ('coach','sales')
      AND (s.is_test OR EXISTS (
        SELECT FROM assessment_private.staff_scope scope WHERE scope.scope = 'manager' AND scope.staff_id = m.staff_id
      ));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reporting account not mapped' USING ERRCODE = '42501';
  END IF;

  -- Formal annual reporting and formal intake approval are configured independently.
  SELECT assessment_private.report_intake_open(today, starts_on, accepting, accepting_2027)
    INTO can_submit FROM assessment_private.report_settings WHERE singleton;
  IF p_action = 'context' THEN
    RETURN jsonb_build_object('name', reporter.name, 'today', today, 'accepting', coalesce(can_submit,false) OR reporter.is_test,
      'isTest', reporter.is_test, 'products', coalesce((SELECT jsonb_agg(
        jsonb_build_object('id', p.id, 'dept', p.dept, 'group', p.product_group, 'name', p.name,
          'custom', p.allow_custom_name)
        ORDER BY p.product_group, p.name) FROM assessment_private.report_products p WHERE p.enabled AND NOT (p.dept = '定金' AND (p.allow_custom_name OR p.name = '其他产品'))), '[]'::jsonb),
      'records', coalesce((SELECT jsonb_agg(assessment_private.report_receipt(q.deal,today) ORDER BY q.created_at DESC)
        FROM (SELECT d AS deal, d.created_at FROM assessment_private.report_deals d
          WHERE actor_id = p_actor_id ORDER BY created_at DESC LIMIT 100) q), '[]'::jsonb));
  END IF;

  IF p_action = 'proof_exists' THEN
    IF NOT reporter.is_test AND NOT coalesce(can_submit,false) THEN
      RAISE EXCEPTION 'Reporting intake paused' USING ERRCODE = '55000';
    END IF;
    RETURN jsonb_build_object('exists', EXISTS (SELECT FROM storage.objects o
      WHERE o.bucket_id = 'assessment-report-proof' AND o.name = p_input->>'path'));
  END IF;

  IF p_action = 'proof' THEN
    SELECT * INTO deal FROM assessment_private.report_deals d
      WHERE d.id = (p_input->>'id')::uuid AND d.actor_id = p_actor_id AND d.input->>'proofPath' IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Proof unavailable' USING ERRCODE = 'P0002'; END IF;
    RETURN jsonb_build_object('path', deal.input->>'proofPath');
  END IF;

  IF p_action = 'revoke' THEN
    -- Same transaction lock as deals-reconcile.sql.
    PERFORM pg_advisory_xact_lock(283572621, 1);
    UPDATE assessment_private.report_deals d SET revoked_at = coalesce(d.revoked_at,statement_timestamp())
      WHERE d.id = (p_input->>'id')::uuid AND d.actor_id = p_actor_id AND d.deal_date = today
      RETURNING * INTO deal;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Only own reports from today can be revoked' USING ERRCODE = 'P0002';
    END IF;
    IF NOT deal.is_test THEN
      DELETE FROM assessment_private.report_reconciled_days WHERE day = deal.deal_date;
    END IF;
    UPDATE assessment_private.tv_celebration_events SET revoked_at = deal.revoked_at WHERE seq = deal.event_seq;
    RETURN assessment_private.report_receipt(deal,today);
  END IF;

  IF p_action IS DISTINCT FROM 'submit' THEN
    RAISE EXCEPTION 'Invalid report operation' USING ERRCODE = '22023';
  END IF;

  v_input := p_input;
  IF v_input ? 'customProductName' THEN
    IF v_input->'customProductName' = 'null'::jsonb THEN
      v_input := v_input - 'customProductName';
    ELSIF jsonb_typeof(v_input->'customProductName') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'Invalid report fields' USING ERRCODE = '22023';
    ELSE
      v_custom_name := btrim(v_input->>'customProductName');
      IF v_custom_name = '' THEN
        v_input := v_input - 'customProductName';
      ELSE
        v_input := jsonb_set(v_input, '{customProductName}', to_jsonb(v_custom_name), true);
      END IF;
    END IF;
  END IF;

  submitted_key := (v_input->>'requestId')::uuid;
  IF submitted_key IS NULL THEN
    RAISE EXCEPTION 'Request key required' USING ERRCODE = '22023';
  END IF;
  -- Serialize retries even if the first response is lost after commit.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_actor_id || ':' || submitted_key::text, 0));
  SELECT * INTO deal FROM assessment_private.report_deals d
    WHERE d.actor_id = p_actor_id AND d.request_id = submitted_key;
  IF FOUND THEN
    IF deal.input IS DISTINCT FROM v_input THEN
      RAISE EXCEPTION 'Request key already used for different data' USING ERRCODE = '23505';
    END IF;
    RETURN assessment_private.report_receipt(deal,today);
  END IF;

  IF NOT reporter.is_test AND NOT coalesce(can_submit,false) THEN
    RAISE EXCEPTION 'Reporting intake paused' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO product FROM assessment_private.report_products p
    WHERE p.id = (v_input->>'productId')::uuid AND p.enabled AND NOT (p.dept = '定金' AND (p.allow_custom_name OR p.name = '其他产品'));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product unavailable' USING ERRCODE = '22023';
  END IF;
  IF (v_input->>'amountCents') !~ '^[1-9][0-9]{0,8}$'
     OR (v_input->>'quantity') !~ '^[1-9][0-9]{0,2}$'
     OR (v_input->>'dealType') NOT IN ('new','renewal')
     OR (v_input->>'attribute') NOT IN ('新客','老客')
     OR length(coalesce(v_input->>'customer','')) > 100 OR length(coalesce(v_input->>'note','')) > 300 THEN
    RAISE EXCEPTION 'Invalid report fields' USING ERRCODE = '22023';
  END IF;

  v_custom_name := NULL;
  IF v_input ? 'customProductName' THEN
    v_custom_name := v_input->>'customProductName';
    IF length(v_custom_name) > 120 OR v_custom_name ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Invalid report fields' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF product.allow_custom_name THEN
    IF v_custom_name IS NULL OR regexp_replace(v_custom_name, U&'[[:space:]\200B\200C\200D\200E\200F\3000]', '', 'g') = '' THEN
      RAISE EXCEPTION 'Custom product name required' USING ERRCODE = '22023';
    END IF;
    v_product_name := v_custom_name;
  ELSE
    IF v_custom_name IS NOT NULL THEN
      RAISE EXCEPTION 'Custom product name not allowed' USING ERRCODE = '22023';
    END IF;
    v_product_name := product.name;
  END IF;

  IF v_input->>'proofPath' IS NOT NULL AND NOT EXISTS (
    SELECT FROM storage.objects o WHERE o.bucket_id = 'assessment-report-proof'
      AND o.name = v_input->>'proofPath'
      AND split_part(split_part(o.name,'/',3),'.',1) = submitted_key::text
  ) THEN
    RAISE EXCEPTION 'Proof upload not recorded' USING ERRCODE = '22023';
  END IF;

  -- Serialize event allocation across reporting transactions. Row order follows commit order.
  PERFORM pg_advisory_xact_lock(290029);
  INSERT INTO assessment_private.tv_celebration_events
    (source,is_test,dept,staff_name,product_name,category,deal_type,attribute,amount,created_by,report_staff_id)
  VALUES (CASE WHEN reporter.is_test THEN 'test' ELSE 'realtime' END, reporter.is_test, product.dept, reporter.name,
    v_product_name,product.category,v_input->>'dealType',
    CASE WHEN reporter.is_test THEN '测试单' ELSE v_input->>'attribute' END,
    (v_input->>'amountCents')::numeric / 100, p_actor_id, reporter.id)
  RETURNING seq INTO seq_id;

  INSERT INTO assessment_private.report_deals (actor_id,staff_id,request_id,input,dept,product_name,category,
    amount_cents,quantity,deal_type,attribute,is_test,deal_date,event_seq)
  VALUES (p_actor_id,reporter.id,submitted_key,v_input,product.dept,v_product_name,product.category,
    (v_input->>'amountCents')::bigint,(v_input->>'quantity')::integer,v_input->>'dealType',v_input->>'attribute',
    reporter.is_test,today,seq_id)
  RETURNING * INTO deal;
  RETURN assessment_private.report_receipt(deal,today);
END
$report$;
REVOKE ALL ON FUNCTION public.assessment_report(text,text,jsonb)
  FROM PUBLIC, anon, authenticated, assessment_report_writer, assessment_director_reader, assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_report(text,text,jsonb) TO assessment_report_writer;
-- Keep the existing ACLs and reconciliation query intact. Run this migration again
-- after replacing the baseline snapshot with performance-upstream.sql.
DO $baseline$
BEGIN
  IF position('snapshot_reconciled' in pg_get_functiondef(
    'assessment_private.snapshot(text,text,text)'::regprocedure)) = 0 THEN
    DROP FUNCTION IF EXISTS assessment_private.snapshot_reconciled(text,text,text);
    ALTER FUNCTION assessment_private.snapshot(text,text,text) RENAME TO snapshot_reconciled;
  END IF;
END
$baseline$;

CREATE OR REPLACE FUNCTION assessment_private.snapshot(p_scope text,p_view text,p_range text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $snapshot$
DECLARE
  baseline jsonb := assessment_private.snapshot_reconciled(p_scope,p_view,p_range);
  today date := (baseline->>'today')::date;
  starts_on date;
  period_start date := CASE WHEN p_view = 'year' THEN DATE '2027-01-01' ELSE DATE '2026-12-01' END;
  period_end date := CASE WHEN p_view = 'year' THEN DATE '2028-01-01' ELSE DATE '2027-01-01' END;
  clipped date := greatest(period_start,least(today,period_end - 1));
  first_day date := CASE p_range WHEN 'yesterday' THEN greatest(period_start,today - 1)
    WHEN 'week' THEN greatest(period_start,date_trunc('week',today)::date) ELSE period_start END;
  end_day date := CASE p_range WHEN 'yesterday' THEN least(period_end,today)
    WHEN 'week' THEN clipped + 1 ELSE period_end END;
  merged jsonb;
  pending_days jsonb;
BEGIN
  SELECT s.starts_on INTO starts_on FROM assessment_private.report_settings s WHERE singleton;
  IF starts_on IS NULL OR starts_on > today THEN RETURN baseline; END IF;

  WITH business_days AS (
    SELECT d::date AS day FROM generate_series(greatest(first_day,starts_on)::timestamp,
      least(today,end_day - 1)::timestamp, '1 day'::interval) d
  ), provisional AS (
    SELECT day FROM business_days
    WHERE day = today OR assessment_private.report_has_withdrawal(day) OR NOT EXISTS (
      SELECT FROM assessment_private.report_reconciled_days r
      JOIN assessment_private.deals_sync_windows w ON (w.day,w.observed_at) = (r.day,r.synced_at)
      WHERE r.day = business_days.day
    )
  ), selected AS (
    SELECT entry AS data
    FROM jsonb_array_elements(baseline->'deals') entry
    WHERE NOT EXISTS (SELECT FROM provisional p WHERE p.day = (entry->>'deal_date')::date)
    UNION ALL
    SELECT jsonb_build_object('dept',r.dept,'staff_name', coalesce(nullif(btrim(s.name),''),
      nullif(btrim(policy.display_label),''),'员工-' || left(md5(r.staff_id),8)), 'deal_date',r.deal_date,
      'product',r.product_name,'card_type',r.category,'attribute',r.attribute,
      'amount',(r.amount_cents::numeric / 100)::numeric(12,2)::text)
    FROM assessment_private.report_deals r JOIN provisional p ON p.day = r.deal_date
    JOIN public.staff s ON s.id::text = r.staff_id AND NOT coalesce(s.is_test,false) AND s.role IN ('coach','sales')
    LEFT JOIN assessment_private.staff_scope policy ON policy.scope = p_scope AND policy.staff_id = r.staff_id
    WHERE r.revoked_at IS NULL AND NOT r.is_test AND (p_scope = 'director' OR policy.staff_id IS NOT NULL)
  ) SELECT coalesce((SELECT jsonb_agg(data ORDER BY data->>'deal_date',data->>'staff_name',data->>'product') FROM selected),'[]'::jsonb),
      coalesce((SELECT jsonb_agg(day ORDER BY day) FROM provisional),'[]'::jsonb)
      INTO merged,pending_days;
  RETURN baseline || jsonb_build_object('deals',merged,
    'policy', (baseline->'policy') || jsonb_build_object('reportLive', pending_days ? today::text, 'reportPending', pending_days - today::text));
END
$snapshot$;
REVOKE ALL ON FUNCTION assessment_private.snapshot(text,text,text), assessment_private.snapshot_reconciled(text,text,text)
  FROM PUBLIC, anon, authenticated, assessment_report_writer, assessment_director_reader, assessment_manager_reader;

-- Rebind the existing public entry points to the shared snapshot name.
CREATE OR REPLACE FUNCTION public.assessment_director_snapshot(p_view text, p_range text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT assessment_private.snapshot('director', p_view, p_range) $$;
CREATE OR REPLACE FUNCTION public.assessment_manager_snapshot(p_view text, p_range text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT assessment_private.snapshot('manager', p_view, p_range) $$;
COMMIT;
