-- CRM P3 · 恢复 20261226 的 RPC、枚举与权限；保留客户、订单和跟进。
-- 若已有 P3 新枚举，旧 CHECK 校验将失败，整笔事务回滚并保持 P3 生效。
-- 回滚前应由数据负责人审核并单独处理不兼容值；本脚本不会自动降级或删除订单数据。
BEGIN;

CREATE OR REPLACE FUNCTION crm_pool_private.sanitize_source(p_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT CASE
    WHEN btrim(coalesce(p_value, '')) = '' THEN ''
    WHEN btrim(p_value) IN ('排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他') THEN btrim(p_value)
    ELSE '其他'
  END;
$fn$;

CREATE OR REPLACE FUNCTION crm_pool_private.sanitize_ticket(p_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT CASE
    WHEN btrim(coalesce(p_value, '')) = '' THEN ''
    WHEN btrim(p_value) IN ('成人单次票', '亲子单次票', '儿童单次票', '其他') THEN btrim(p_value)
    ELSE '其他'
  END;
$fn$;

ALTER TABLE crm_pool_private.crm_leads
  DROP CONSTRAINT IF EXISTS crm_leads_source_enum_check,
  DROP CONSTRAINT IF EXISTS crm_leads_ticket_enum_check,
  ADD CONSTRAINT crm_leads_source_enum_check
      CHECK (source_channel IN ('', '排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他')),
  ADD CONSTRAINT crm_leads_ticket_enum_check
      CHECK (jsonb_typeof(ticket_types) = 'array' AND ticket_types <@ '["成人单次票","亲子单次票","儿童单次票","其他"]'::jsonb);

ALTER TABLE crm_pool_private.crm_lead_orders
  DROP CONSTRAINT IF EXISTS crm_lead_orders_ticket_enum_check,
  DROP CONSTRAINT IF EXISTS crm_lead_orders_source_enum_check,
  ADD CONSTRAINT crm_lead_orders_ticket_enum_check
      CHECK (ticket_type IN ('', '成人单次票', '亲子单次票', '儿童单次票', '其他')),
  ADD CONSTRAINT crm_lead_orders_source_enum_check
      CHECK (source IN ('', '排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他'));

CREATE OR REPLACE FUNCTION public.crm_pool_list_page(p_query jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_q jsonb := coalesce(p_query, '{}'::jsonb);
  v_status text := lower(btrim(coalesce(v_q->>'status', 'pool')));
  v_source text := btrim(coalesce(v_q->>'source', ''));
  v_search text := btrim(coalesce(v_q->>'search', ''));
  v_owner text := btrim(coalesce(v_q->>'ownerId', ''));
  v_dept text := btrim(coalesce(v_q->>'department', ''));
  v_actor text := btrim(coalesce(v_q->>'actorId', ''));
  v_now timestamptz := coalesce(nullif(btrim(coalesce(v_q->>'now', '')), '')::timestamptz, now());
  v_page integer := 1;
  v_size integer := 30;
  v_page_text text := btrim(coalesce(v_q->>'page', ''));
  v_size_text text := btrim(coalesce(v_q->>'pageSize', ''));
  v_pattern text;
  v_total bigint;
  v_items jsonb;
BEGIN
  IF v_status NOT IN ('pool', 'claimed', 'converted', 'invalid_stopped', 'history', 'active', 'all') THEN
    PERFORM crm_pool_private.crm_fail('INVALID_RESOURCE');
  END IF;
  -- N8：页码必须为 1..10000 的整数（先正则后转换，避免超大数字触发 22003 溢出）
  IF v_page_text <> '' THEN
    IF v_page_text !~ '^[0-9]{1,5}$' OR v_page_text::integer < 1 OR v_page_text::integer > 10000 THEN
      PERFORM crm_pool_private.crm_fail('INVALID_PAGE');
    END IF;
    v_page := v_page_text::integer;
  END IF;
  IF v_size_text <> '' AND v_size_text ~ '^[0-9]{1,3}$' THEN
    v_size := least(100, greatest(1, v_size_text::integer));
  END IF;
  IF v_search <> '' THEN
    v_pattern := '%' || replace(replace(replace(v_search, '!', '!!'), '%', '!%'), '_', '!_') || '%';
  END IF;
  WITH filtered AS (
    SELECT l.*,
      CASE WHEN v_actor <> '' AND l.pool_status = 'pool' THEN EXISTS (
        SELECT 1 FROM crm_pool_private.crm_lead_pool_logs lg
        WHERE lg.lead_id = l.id AND lg.action IN ('return', 'recycle')
          AND lg.before_owner_id = v_actor
          AND lg.created_at > v_now - interval '168 hours'
      ) ELSE false END AS original_claimer_blocked
    FROM crm_pool_private.crm_leads l
    WHERE (CASE
        WHEN v_status = 'all' THEN true
        WHEN v_status = 'active' THEN l.pool_status <> 'pool'
        WHEN v_status = 'history' THEN l.pool_status IN ('converted', 'invalid_stopped')
        ELSE l.pool_status = v_status
      END)
      AND (v_source = '' OR l.source_channel = v_source)
      AND (v_owner = '' OR l.owner_id = v_owner)
      AND (v_dept = '' OR l.department = v_dept)
      AND (v_pattern IS NULL
        OR l.phone_masked ILIKE v_pattern ESCAPE '!'
        OR l.name_masked ILIKE v_pattern ESCAPE '!'
        OR l.id ILIKE v_pattern ESCAPE '!'
        OR l.source_channel ILIKE v_pattern ESCAPE '!'
        OR l.ticket_types::text ILIKE v_pattern ESCAPE '!')
  ),
  paged AS (
    SELECT * FROM filtered
    ORDER BY (CASE WHEN v_status = 'active' THEN CASE WHEN pool_status = 'claimed' THEN 0 ELSE 1 END ELSE 0 END),
             last_visit_at DESC NULLS LAST, id ASC
    LIMIT v_size OFFSET (v_page - 1) * v_size
  )
  SELECT
    (SELECT count(*) FROM filtered),
    coalesce((
      SELECT jsonb_agg(to_jsonb(t) - 'seq'
        ORDER BY (CASE WHEN v_status = 'active' THEN CASE WHEN t.pool_status = 'claimed' THEN 0 ELSE 1 END ELSE 0 END),
                 t.last_visit_at DESC NULLS LAST, t.id ASC)
      FROM paged t
    ), '[]'::jsonb)
  INTO v_total, v_items;
  RETURN jsonb_build_object(
    'items', v_items, 'total', v_total, 'page', v_page, 'pageSize', v_size,
    'hasMore', (v_page * v_size) < v_total
  );
END
$fn$;

CREATE OR REPLACE FUNCTION public.crm_pool_followup(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_p jsonb := coalesce(p_payload, '{}'::jsonb);
  v_id text := coalesce(nullif(btrim(coalesce(v_p->>'id', '')), ''), crm_pool_private.new_id('cpf'));
  v_lead_id text := btrim(coalesce(v_p->>'leadId', ''));
  v_actor text := btrim(coalesce(v_p->>'actorId', ''));
  v_actor_name text := btrim(coalesce(v_p->>'actorName', v_p->>'actorId', ''));
  v_kind text := lower(btrim(coalesce(v_p->>'kind', 'followup')));
  v_result text := nullif(btrim(coalesce(v_p->>'result', '')), '');
  v_intent text := btrim(coalesce(v_p->>'intentLevel', ''));
  v_note text := left(btrim(coalesce(v_p->>'note', '')), 1000);
  v_next timestamptz := NULL;
  v_appt timestamptz := NULL;
  v_appt_note text := left(btrim(coalesce(v_p->>'appointmentNote', '')), 500);
  v_now timestamptz := coalesce(nullif(btrim(coalesce(v_p->>'now', '')), '')::timestamptz, now());
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_followup jsonb;
BEGIN
  IF v_actor = '' OR length(v_actor) > 80 THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTOR');
  END IF;
  IF v_kind NOT IN ('followup', 'appointment') THEN
    PERFORM crm_pool_private.crm_fail('INVALID_FOLLOWUP');
  END IF;
  IF v_intent NOT IN ('', 'high', 'medium', 'low', 'none') THEN
    PERFORM crm_pool_private.crm_fail('INVALID_FOLLOWUP');
  END IF;
  IF nullif(btrim(coalesce(v_p->>'nextFollowupAt', '')), '') IS NOT NULL THEN
    v_next := (v_p->>'nextFollowupAt')::timestamptz;
  END IF;
  IF nullif(btrim(coalesce(v_p->>'appointmentAt', '')), '') IS NOT NULL THEN
    v_appt := (v_p->>'appointmentAt')::timestamptz;
  END IF;
  IF v_kind = 'appointment' THEN
    IF v_appt IS NULL THEN
      PERFORM crm_pool_private.crm_fail('INVALID_APPOINTMENT');
    END IF;
    v_result := NULL;
  ELSE
    IF v_result IS NULL OR v_result NOT IN ('connected', 'no_answer', 'invalid_number', 'refused') THEN
      PERFORM crm_pool_private.crm_fail('INVALID_FOLLOWUP');
    END IF;
    IF v_next IS NOT NULL AND v_next < v_now - interval '60 seconds' THEN
      PERFORM crm_pool_private.crm_fail('INVALID_FOLLOWUP');
    END IF;
  END IF;
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM crm_pool_private.crm_fail('LEAD_NOT_FOUND');
  END IF;
  IF v_lead.pool_status <> 'claimed' THEN
    PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE');
  END IF;
  IF v_lead.owner_id <> v_actor THEN
    PERFORM crm_pool_private.crm_fail('NOT_LEAD_OWNER');
  END IF;

  INSERT INTO crm_pool_private.crm_lead_followups (id, lead_id, kind, result, intent_level, note, next_followup_at, appointment_at, appointment_note, actor_id, actor_name, created_at)
  VALUES (v_id, v_lead.id, v_kind, v_result, v_intent, v_note, v_next, v_appt, v_appt_note, v_actor, v_actor_name, v_now);
  SELECT to_jsonb(f) - 'seq' INTO v_followup FROM crm_pool_private.crm_lead_followups f WHERE f.id = v_id;

  IF v_kind = 'appointment' THEN
    UPDATE crm_pool_private.crm_leads SET
      first_followup_at = coalesce(first_followup_at, v_now), last_followup_at = v_now,
      appointment_at = v_appt, appointment_note = v_appt_note,
      next_followup_at = coalesce(v_next, next_followup_at),
      intent_level = CASE WHEN v_intent <> '' THEN v_intent ELSE intent_level END,
      updated_at = v_now
    WHERE id = v_lead.id;
  ELSIF v_result IN ('invalid_number', 'refused') THEN
    UPDATE crm_pool_private.crm_leads SET
      first_followup_at = coalesce(first_followup_at, v_now), last_followup_at = v_now,
      pool_status = 'invalid_stopped',
      frozen_reason = CASE WHEN v_result = 'invalid_number' THEN '空号' ELSE '明确拒联' END,
      unfreeze_at = NULL, next_followup_at = NULL, appointment_at = NULL, appointment_note = '',
      intent_level = CASE WHEN v_intent <> '' THEN v_intent ELSE 'none' END,
      updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (
      crm_pool_private.new_id('cplog'), v_lead.id, 'invalid_stop', v_lead.owner_id, v_lead.owner_id, v_actor, v_actor_name,
      CASE WHEN v_result = 'invalid_number' THEN '空号' ELSE '明确拒联' END,
      jsonb_build_object('followup_id', v_id, 'source', 'followup'), v_now
    );
  ELSE
    UPDATE crm_pool_private.crm_leads SET
      first_followup_at = coalesce(first_followup_at, v_now), last_followup_at = v_now,
      next_followup_at = coalesce(v_next, next_followup_at),
      intent_level = CASE WHEN v_intent <> '' THEN v_intent ELSE intent_level END,
      appointment_at = coalesce(v_appt, appointment_at),
      appointment_note = CASE WHEN v_appt IS NOT NULL THEN v_appt_note ELSE appointment_note END,
      updated_at = v_now
    WHERE id = v_lead.id;
  END IF;
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead.id;
  RETURN jsonb_build_object('lead', to_jsonb(v_lead) - 'seq', 'followup', v_followup);
END
$fn$;

REVOKE ALL ON FUNCTION crm_pool_private.sanitize_source(text), crm_pool_private.sanitize_ticket(text)
  FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;
REVOKE ALL ON FUNCTION public.crm_pool_list_page(jsonb), public.crm_pool_followup(jsonb)
  FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;
GRANT EXECUTE ON FUNCTION public.crm_pool_list_page(jsonb), public.crm_pool_followup(jsonb) TO crm_pool_bff;

NOTIFY pgrst, 'reload schema';
COMMIT;
