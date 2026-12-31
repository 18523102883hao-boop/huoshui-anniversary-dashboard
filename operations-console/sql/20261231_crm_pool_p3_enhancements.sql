-- CRM P3 · 在 20261226 CRM 基线之后执行。仅更新函数和枚举 CHECK，不更新任何数据行。
BEGIN;

CREATE OR REPLACE FUNCTION crm_pool_private.sanitize_source(p_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT CASE
    WHEN btrim(coalesce(p_value, '')) = '' THEN ''
    WHEN btrim(p_value) IN ('排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他', '抖音团购', '美团大众', '小红书', '转介绍') THEN btrim(p_value)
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
    WHEN btrim(p_value) IN ('成人单次票', '亲子单次票', '儿童单次票', '次卡', '周卡', '月卡', '年卡', '私教课', '泳训课', '其他') THEN btrim(p_value)
    ELSE '其他'
  END;
$fn$;

ALTER TABLE crm_pool_private.crm_leads
  DROP CONSTRAINT IF EXISTS crm_leads_source_enum_check,
  DROP CONSTRAINT IF EXISTS crm_leads_ticket_enum_check,
  ADD CONSTRAINT crm_leads_source_enum_check
      CHECK (source_channel IN ('', '排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他', '抖音团购', '美团大众', '小红书', '转介绍')),
  ADD CONSTRAINT crm_leads_ticket_enum_check
      CHECK (jsonb_typeof(ticket_types) = 'array' AND ticket_types <@ '["成人单次票","亲子单次票","儿童单次票","次卡","周卡","月卡","年卡","私教课","泳训课","其他"]'::jsonb);

ALTER TABLE crm_pool_private.crm_lead_orders
  DROP CONSTRAINT IF EXISTS crm_lead_orders_ticket_enum_check,
  DROP CONSTRAINT IF EXISTS crm_lead_orders_source_enum_check,
  ADD CONSTRAINT crm_lead_orders_ticket_enum_check
      CHECK (ticket_type IN ('', '成人单次票', '亲子单次票', '儿童单次票', '次卡', '周卡', '月卡', '年卡', '私教课', '泳训课', '其他')),
  ADD CONSTRAINT crm_lead_orders_source_enum_check
      CHECK (source IN ('', '排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他', '抖音团购', '美团大众', '小红书', '转介绍'));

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
    coalesce(CASE WHEN v_status = 'pool' THEN (
      -- 公海专用分支，无跟进查询，字段白名单与 BFF 脱敏 DTO 对齐。
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', t.id, 'pool_status', t.pool_status,
          'name_masked', t.name_masked, 'phone_masked', t.phone_masked,
          'source_channel', t.source_channel, 'order_count', t.order_count,
          'last_visit_at', t.last_visit_at, 'ticket_types', t.ticket_types,
          'cooldown_until', t.cooldown_until, 'is_synthetic', t.is_synthetic,
          'last_pool_reason', t.last_pool_reason,
          'original_claimer_blocked', t.original_claimer_blocked
        )
        ORDER BY (CASE WHEN v_status = 'active' THEN CASE WHEN t.pool_status = 'claimed' THEN 0 ELSE 1 END ELSE 0 END),
                 t.last_visit_at DESC NULLS LAST, t.id ASC)
      FROM paged t
    ) ELSE (
      SELECT jsonb_agg(
        CASE WHEN t.pool_status = 'pool' THEN jsonb_build_object(
          'id', t.id, 'pool_status', t.pool_status,
          'name_masked', t.name_masked, 'phone_masked', t.phone_masked,
          'source_channel', t.source_channel, 'order_count', t.order_count,
          'last_visit_at', t.last_visit_at, 'ticket_types', t.ticket_types,
          'cooldown_until', t.cooldown_until, 'is_synthetic', t.is_synthetic,
          'last_pool_reason', t.last_pool_reason,
          'original_claimer_blocked', t.original_claimer_blocked
        )
        ELSE (to_jsonb(t) - 'seq') || jsonb_build_object(
          'last_followup_note', left(coalesce(f.note, ''), 120),
          'last_followup_result', CASE WHEN f.kind = 'appointment' THEN 'appointment' ELSE coalesce(f.result, '') END,
          'last_followup_kind', coalesce(f.kind, '')
        ) END
        ORDER BY (CASE WHEN v_status = 'active' THEN CASE WHEN t.pool_status = 'claimed' THEN 0 ELSE 1 END ELSE 0 END),
                 t.last_visit_at DESC NULLS LAST, t.id ASC)
      FROM paged t
      LEFT JOIN LATERAL (
        SELECT f.note, f.result, f.kind
        FROM crm_pool_private.crm_lead_followups f
        WHERE t.pool_status <> 'pool' AND f.lead_id = t.id
        ORDER BY f.created_at DESC, f.id DESC LIMIT 1
      ) f ON true
    ) END, '[]'::jsonb)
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
  v_expected_updated_at timestamptz := nullif(btrim(coalesce(v_p->>'expectedUpdatedAt', '')), '')::timestamptz;
  v_version timestamptz;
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

  IF v_expected_updated_at IS NOT NULL AND v_lead.updated_at IS NOT NULL
     AND abs(extract(epoch FROM (v_lead.updated_at - v_expected_updated_at))) > 0.001 THEN
    PERFORM crm_pool_private.crm_fail('LEAD_VERSION_CONFLICT');
  END IF;
  -- 在同一时钟刻度下连续写入，也要推进到超过版本校验的 1ms 容差。
  v_now := greatest(v_now, v_lead.last_followup_at + interval '1 millisecond');
  v_version := greatest(v_now, v_lead.updated_at + interval '2 milliseconds');

  INSERT INTO crm_pool_private.crm_lead_followups (id, lead_id, kind, result, intent_level, note, next_followup_at, appointment_at, appointment_note, actor_id, actor_name, created_at)
  VALUES (v_id, v_lead.id, v_kind, v_result, v_intent, v_note, v_next, v_appt, v_appt_note, v_actor, v_actor_name, v_now);
  SELECT to_jsonb(f) - 'seq' INTO v_followup FROM crm_pool_private.crm_lead_followups f WHERE f.id = v_id;

  IF v_kind = 'appointment' THEN
    UPDATE crm_pool_private.crm_leads SET
      first_followup_at = coalesce(first_followup_at, v_now), last_followup_at = v_now,
      appointment_at = v_appt, appointment_note = v_appt_note,
      next_followup_at = coalesce(v_next, next_followup_at),
      intent_level = CASE WHEN v_intent <> '' THEN v_intent ELSE intent_level END,
      updated_at = v_version
    WHERE id = v_lead.id;
  ELSIF v_result IN ('invalid_number', 'refused') THEN
    UPDATE crm_pool_private.crm_leads SET
      first_followup_at = coalesce(first_followup_at, v_now), last_followup_at = v_now,
      pool_status = 'invalid_stopped',
      frozen_reason = CASE WHEN v_result = 'invalid_number' THEN '空号' ELSE '明确拒联' END,
      unfreeze_at = NULL, next_followup_at = NULL, appointment_at = NULL, appointment_note = '',
      intent_level = CASE WHEN v_intent <> '' THEN v_intent ELSE 'none' END,
      updated_at = v_version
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
      updated_at = v_version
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

DO $check$
DECLARE
  v_function text;
  v_role text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['public.crm_pool_list_page(jsonb)', 'public.crm_pool_followup(jsonb)'] LOOP
    IF NOT has_function_privilege('crm_pool_bff', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'P3 missing BFF permission on %', v_function;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'P3 unexpected permission on % for %', v_function, v_role;
      END IF;
    END LOOP;
  END LOOP;
  IF crm_pool_private.sanitize_source('转介绍') <> '转介绍'
     OR crm_pool_private.sanitize_ticket('次卡') <> '次卡'
     OR crm_pool_private.sanitize_ticket('未知票种') <> '其他' THEN
    RAISE EXCEPTION 'P3 CRM enum self-check failed';
  END IF;
END
$check$;

NOTIFY pgrst, 'reload schema';
COMMIT;
