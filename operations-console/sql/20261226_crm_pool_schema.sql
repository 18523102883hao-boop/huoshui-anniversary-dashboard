-- 模块 4 · CRM 客户公海（方案 A 原生轻量实现）增量迁移（2026-12-26）
-- 安全模式与 marketing_private 一致：
--   * 独立 schema crm_pool_private（不进入 public，不触碰任何既有业务表/角色/授权）；
--   * 4 张表：crm_leads（客户主档）/ crm_lead_orders（单次票订单）/ crm_lead_followups（跟进与预约）/ crm_lead_pool_logs（流转审计与批次）；
--   * 全部表 RLS 开启且零 policy；表/序列权限从 PUBLIC、anon、authenticated、service_role、crm_pool_bff 全部收回；
--   * 角色 crm_pool_bff（NOLOGIN NOINHERIT）仅被授予 7 个 public.crm_pool_* SECURITY DEFINER RPC 的 EXECUTE；
--   * 服务端 BFF 为第一道权限/脱敏/规则执行点，数据库 RPC 以事务、约束、条件更新、advisory lock 做第二道强校验；
--   * 冗余表不含任何真实客户数据；所有验证仅使用合成号段。
-- 幂等：可重复执行；末尾 NOTIFY pgrst 重载 schema 缓存。执行前请先备份（pg_dump 覆盖 crm_pool_private/相关对象）。

BEGIN;

-- 1. 独立 schema 与最小权限角色
CREATE SCHEMA IF NOT EXISTS crm_pool_private;
REVOKE ALL ON SCHEMA crm_pool_private FROM PUBLIC, anon, authenticated, service_role;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'crm_pool_bff') THEN
    CREATE ROLE crm_pool_bff NOLOGIN NOINHERIT;
  END IF;
END
$roles$;
ALTER ROLE crm_pool_bff NOLOGIN NOINHERIT;
GRANT crm_pool_bff TO authenticator;
GRANT USAGE ON SCHEMA public TO crm_pool_bff;

-- 2. 4 张表
CREATE TABLE IF NOT EXISTS crm_pool_private.crm_leads (
  seq bigserial,
  id text PRIMARY KEY CHECK (length(btrim(id)) BETWEEN 1 AND 80),
  phone text NOT NULL UNIQUE CHECK (phone ~ '^1[3-9][0-9]{9}$'),
  phone_masked text NOT NULL CHECK (phone_masked ~ '^1[0-9]{2}\*{4}[0-9]{4}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  name_masked text NOT NULL DEFAULT '' CHECK (length(name_masked) <= 80),
  source_channel text NOT NULL DEFAULT '' CHECK (length(source_channel) <= 80),
  pool_status text NOT NULL DEFAULT 'pool' CHECK (pool_status IN ('pool', 'claimed', 'converted', 'invalid_stopped')),
  owner_id text NOT NULL DEFAULT '' CHECK (length(owner_id) <= 80),
  owner_name text NOT NULL DEFAULT '' CHECK (length(owner_name) <= 80),
  claimed_at timestamptz,
  first_followup_at timestamptz,
  last_followup_at timestamptz,
  next_followup_at timestamptz,
  appointment_at timestamptz,
  appointment_note text NOT NULL DEFAULT '' CHECK (length(appointment_note) <= 500),
  intent_level text NOT NULL DEFAULT '' CHECK (intent_level IN ('', 'high', 'medium', 'low', 'none')),
  order_count integer NOT NULL DEFAULT 0 CHECK (order_count >= 0),
  last_visit_at timestamptz,
  ticket_types jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(ticket_types) = 'array'),
  cooldown_until timestamptz,
  frozen_reason text NOT NULL DEFAULT '' CHECK (length(frozen_reason) <= 80),
  unfreeze_at timestamptz,
  last_pool_reason text NOT NULL DEFAULT '' CHECK (length(last_pool_reason) <= 160),
  import_batch_id text NOT NULL DEFAULT '' CHECK (length(import_batch_id) <= 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_leads_status_owner_check CHECK (
    (pool_status = 'pool' AND owner_id = '') OR (pool_status IN ('claimed', 'converted', 'invalid_stopped') AND owner_id <> '')
  ),
  CONSTRAINT crm_leads_invalid_frozen_check CHECK (pool_status <> 'invalid_stopped' OR frozen_reason <> ''),
  CONSTRAINT crm_leads_claim_times_check CHECK (pool_status <> 'claimed' OR claimed_at IS NOT NULL),
  CONSTRAINT crm_leads_import_batch_status_check CHECK (import_batch_id = '' OR pool_status IN ('pool', 'claimed', 'converted', 'invalid_stopped'))
);
CREATE INDEX IF NOT EXISTS crm_leads_owner_status_idx ON crm_pool_private.crm_leads (owner_id, pool_status);
CREATE INDEX IF NOT EXISTS crm_leads_status_cooldown_idx ON crm_pool_private.crm_leads (pool_status, cooldown_until);
CREATE INDEX IF NOT EXISTS crm_leads_batch_idx ON crm_pool_private.crm_leads (import_batch_id);

CREATE TABLE IF NOT EXISTS crm_pool_private.crm_lead_orders (
  seq bigserial,
  id text PRIMARY KEY CHECK (length(btrim(id)) BETWEEN 1 AND 80),
  lead_id text NOT NULL REFERENCES crm_pool_private.crm_leads (id) ON DELETE CASCADE,
  phone text NOT NULL CHECK (phone ~ '^1[3-9][0-9]{9}$'),
  order_no text NOT NULL CHECK (length(btrim(order_no)) BETWEEN 1 AND 80),
  dedupe_key text NOT NULL UNIQUE CHECK (length(btrim(dedupe_key)) BETWEEN 1 AND 120),
  ticket_type text NOT NULL DEFAULT '' CHECK (length(ticket_type) <= 40),
  consumed_at timestamptz,
  redeemed_at timestamptz,
  source text NOT NULL DEFAULT '' CHECK (length(source) <= 40),
  import_batch_id text NOT NULL DEFAULT '' CHECK (length(import_batch_id) <= 64),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crm_lead_orders_lead_idx ON crm_pool_private.crm_lead_orders (lead_id);
CREATE INDEX IF NOT EXISTS crm_lead_orders_batch_idx ON crm_pool_private.crm_lead_orders (import_batch_id);

CREATE TABLE IF NOT EXISTS crm_pool_private.crm_lead_followups (
  seq bigserial,
  id text PRIMARY KEY CHECK (length(btrim(id)) BETWEEN 1 AND 80),
  lead_id text NOT NULL REFERENCES crm_pool_private.crm_leads (id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'followup' CHECK (kind IN ('followup', 'appointment')),
  result text CHECK (result IS NULL OR result IN ('connected', 'no_answer', 'invalid_number', 'refused')),
  intent_level text NOT NULL DEFAULT '' CHECK (intent_level IN ('', 'high', 'medium', 'low', 'none')),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
  next_followup_at timestamptz,
  appointment_at timestamptz,
  appointment_note text NOT NULL DEFAULT '' CHECK (length(appointment_note) <= 500),
  actor_id text NOT NULL CHECK (length(btrim(actor_id)) BETWEEN 1 AND 80),
  actor_name text NOT NULL DEFAULT '' CHECK (length(actor_name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_lead_followups_kind_shape CHECK (
    (kind = 'followup' AND result IS NOT NULL) OR (kind = 'appointment' AND appointment_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS crm_lead_followups_lead_idx ON crm_pool_private.crm_lead_followups (lead_id, created_at DESC);

CREATE TABLE IF NOT EXISTS crm_pool_private.crm_lead_pool_logs (
  seq bigserial,
  id text PRIMARY KEY CHECK (length(btrim(id)) BETWEEN 1 AND 80),
  lead_id text NOT NULL DEFAULT '' CHECK (length(lead_id) <= 80),
  action text NOT NULL CHECK (action IN ('import_batch', 'rollback_batch', 'claim', 'return', 'recycle', 'invalid_stop', 'convert', 'transfer', 'admin_return')),
  before_owner_id text NOT NULL DEFAULT '' CHECK (length(before_owner_id) <= 80),
  after_owner_id text NOT NULL DEFAULT '' CHECK (length(after_owner_id) <= 80),
  actor_id text NOT NULL DEFAULT '' CHECK (length(actor_id) <= 80),
  actor_name text NOT NULL DEFAULT '' CHECK (length(actor_name) <= 80),
  reason text NOT NULL DEFAULT '' CHECK (length(reason) <= 160),
  batch_id text NOT NULL DEFAULT '' CHECK (length(batch_id) <= 64),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crm_lead_pool_logs_lead_idx ON crm_pool_private.crm_lead_pool_logs (lead_id, created_at DESC);
CREATE INDEX IF NOT EXISTS crm_lead_pool_logs_batch_idx ON crm_pool_private.crm_lead_pool_logs (batch_id, action);

-- 3. RLS 默认 deny + 表/序列权限全部收回
ALTER TABLE crm_pool_private.crm_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_pool_private.crm_lead_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_pool_private.crm_lead_followups ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_pool_private.crm_lead_pool_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  crm_pool_private.crm_leads, crm_pool_private.crm_lead_orders,
  crm_pool_private.crm_lead_followups, crm_pool_private.crm_lead_pool_logs
FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA crm_pool_private FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;

-- 4. 私有辅助函数（仅 SECURITY DEFINER RPC 内部调用）
CREATE OR REPLACE FUNCTION crm_pool_private.crm_fail(p_code text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $fn$
BEGIN
  RAISE EXCEPTION 'CRM_POOL:%', p_code USING ERRCODE = 'P0001';
END
$fn$;

CREATE OR REPLACE FUNCTION crm_pool_private.new_id(p_prefix text)
RETURNS text
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog
AS $fn$
  SELECT left(coalesce(p_prefix, 'id'), 12) || '_' || md5(random()::text || clock_timestamp()::text || pg_backend_pid()::text || coalesce(p_prefix, ''));
$fn$;

REVOKE ALL ON FUNCTION crm_pool_private.crm_fail(text), crm_pool_private.new_id(text)
FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;

-- 5. 对外最小权限 RPC（public schema；SECURITY DEFINER + 固定 search_path = pg_catalog）

-- 5.1 列表（仅 BFF 调用；BFF 负责按角色切片、硬脱敏与字段白名单）
CREATE OR REPLACE FUNCTION public.crm_pool_list(p_resource text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_resource text := lower(btrim(coalesce(p_resource, '')));
  v_rows jsonb;
BEGIN
  IF v_resource = 'leads' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(t) - 'seq' ORDER BY t.seq), '[]'::jsonb) INTO v_rows FROM crm_pool_private.crm_leads t;
  ELSIF v_resource = 'orders' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(t) - 'seq' ORDER BY t.seq), '[]'::jsonb) INTO v_rows FROM crm_pool_private.crm_lead_orders t;
  ELSIF v_resource = 'followups' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(t) - 'seq' ORDER BY t.seq), '[]'::jsonb) INTO v_rows FROM crm_pool_private.crm_lead_followups t;
  ELSIF v_resource = 'logs' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(t) - 'seq' ORDER BY t.seq), '[]'::jsonb) INTO v_rows FROM crm_pool_private.crm_lead_pool_logs t;
  ELSE
    PERFORM crm_pool_private.crm_fail('INVALID_RESOURCE');
  END IF;
  RETURN v_rows;
END
$fn$;

-- 5.2 原子乐观锁领取（库容 20 / 双冷却 / 逾期禁领 / 条件更新影响行数=0 即被抢）
CREATE OR REPLACE FUNCTION public.crm_pool_claim(p_lead_id text, p_actor_id text, p_actor_name text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_now timestamptz := coalesce(p_now, now());
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_name text := btrim(coalesce(p_actor_name, p_actor_id, ''));
  v_lead_id text := btrim(coalesce(p_lead_id, ''));
  v_count integer;
BEGIN
  IF v_actor = '' OR length(v_actor) > 80 THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTOR');
  END IF;
  -- 同一操作者串行化：保证“库容 20 / 逾期禁领”检查与领取原子一致
  PERFORM pg_advisory_xact_lock(hashtext('crm_pool_claim_actor:' || v_actor));
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM crm_pool_private.crm_fail('LEAD_NOT_FOUND');
  END IF;
  IF v_lead.pool_status <> 'pool' THEN
    IF v_lead.pool_status = 'claimed' THEN
      PERFORM crm_pool_private.crm_fail('LEAD_ALREADY_CLAIMED');
    ELSE
      PERFORM crm_pool_private.crm_fail('LEAD_NOT_CLAIMABLE');
    END IF;
  END IF;
  IF v_lead.cooldown_until IS NOT NULL AND v_lead.cooldown_until > v_now THEN
    PERFORM crm_pool_private.crm_fail('COOLDOWN_ACTIVE');
  END IF;
  IF EXISTS (
    SELECT 1 FROM crm_pool_private.crm_lead_pool_logs l
    WHERE l.lead_id = v_lead.id AND l.action IN ('return', 'recycle')
      AND l.before_owner_id = v_actor AND l.created_at > v_now - interval '7 days'
  ) THEN
    PERFORM crm_pool_private.crm_fail('COOLDOWN_ACTIVE');
  END IF;
  SELECT count(*) INTO v_count FROM crm_pool_private.crm_leads x
   WHERE x.owner_id = v_actor AND x.pool_status = 'claimed';
  IF v_count >= 20 THEN
    PERFORM crm_pool_private.crm_fail('CAPACITY_LIMIT_REACHED');
  END IF;
  IF EXISTS (
    SELECT 1 FROM crm_pool_private.crm_leads x
    WHERE x.owner_id = v_actor AND x.pool_status = 'claimed' AND (
      (x.first_followup_at IS NULL AND x.claimed_at <= v_now - interval '24 hours')
      OR (x.first_followup_at IS NOT NULL AND coalesce(x.last_followup_at, x.first_followup_at) <= v_now - interval '7 days')
    )
  ) THEN
    PERFORM crm_pool_private.crm_fail('OVERDUE_CLAIM_BLOCKED');
  END IF;
  UPDATE crm_pool_private.crm_leads SET
    pool_status = 'claimed', owner_id = v_actor, owner_name = v_name, claimed_at = v_now,
    first_followup_at = NULL, last_followup_at = NULL, next_followup_at = NULL,
    appointment_at = NULL, appointment_note = '', intent_level = '',
    cooldown_until = NULL, frozen_reason = '', unfreeze_at = NULL, last_pool_reason = '', updated_at = v_now
  WHERE id = v_lead.id AND pool_status = 'pool' AND (cooldown_until IS NULL OR cooldown_until <= v_now);
  IF NOT FOUND THEN
    SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead.id;
    IF v_lead.pool_status = 'claimed' THEN
      PERFORM crm_pool_private.crm_fail('LEAD_ALREADY_CLAIMED');
    ELSIF v_lead.cooldown_until IS NOT NULL AND v_lead.cooldown_until > v_now THEN
      PERFORM crm_pool_private.crm_fail('COOLDOWN_ACTIVE');
    ELSE
      PERFORM crm_pool_private.crm_fail('LEAD_NOT_CLAIMABLE');
    END IF;
  END IF;
  INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, created_at)
  VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'claim', '', v_actor, v_actor, v_name, v_now);
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead.id;
  RETURN to_jsonb(v_lead) - 'seq';
END
$fn$;

-- 5.3 新建跟进/预约（仅当前归属人；空号/明确拒联自动转 invalid_stopped 并写审计）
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

-- 5.4 状态流转（return / stop / convert / transfer / admin_return）
CREATE OR REPLACE FUNCTION public.crm_pool_action(p_action text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_action text := lower(btrim(coalesce(p_action, '')));
  v_p jsonb := coalesce(p_payload, '{}'::jsonb);
  v_lead_id text := btrim(coalesce(v_p->>'leadId', ''));
  v_actor text := btrim(coalesce(v_p->>'actorId', ''));
  v_actor_name text := btrim(coalesce(v_p->>'actorName', v_p->>'actorId', ''));
  v_reason text := btrim(coalesce(v_p->>'reason', ''));
  v_note text := left(btrim(coalesce(v_p->>'note', '')), 500);
  v_target text := btrim(coalesce(v_p->>'toOwnerId', ''));
  v_target_name text := btrim(coalesce(v_p->>'toOwnerName', v_p->>'toOwnerId', ''));
  v_now timestamptz := coalesce(nullif(btrim(coalesce(v_p->>'now', '')), '')::timestamptz, now());
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_prev text;
  v_count integer;
BEGIN
  IF v_actor = '' OR length(v_actor) > 80 THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTOR');
  END IF;
  IF v_action NOT IN ('return', 'stop', 'convert', 'transfer', 'admin_return') THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTION');
  END IF;
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM crm_pool_private.crm_fail('LEAD_NOT_FOUND');
  END IF;
  v_prev := v_lead.owner_id;

  IF v_action = 'return' THEN
    IF v_lead.owner_id <> v_actor THEN PERFORM crm_pool_private.crm_fail('NOT_LEAD_OWNER'); END IF;
    IF v_lead.pool_status <> 'claimed' THEN PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE'); END IF;
    IF v_reason NOT IN ('暂无意向', '未接通', '预算不符', '其他') THEN PERFORM crm_pool_private.crm_fail('INVALID_REASON'); END IF;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'pool', owner_id = '', owner_name = '', claimed_at = NULL, first_followup_at = NULL, last_followup_at = NULL,
      next_followup_at = NULL, appointment_at = NULL, appointment_note = '', intent_level = '',
      cooldown_until = v_now + interval '3 days', last_pool_reason = v_reason, frozen_reason = '', unfreeze_at = NULL, updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'return', v_prev, '', v_actor, v_actor_name, v_reason, v_now);
  ELSIF v_action = 'stop' THEN
    IF v_lead.owner_id <> v_actor THEN PERFORM crm_pool_private.crm_fail('NOT_LEAD_OWNER'); END IF;
    IF v_lead.pool_status <> 'claimed' THEN PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE'); END IF;
    IF v_reason NOT IN ('空号', '明确拒联', '主动停联') THEN PERFORM crm_pool_private.crm_fail('INVALID_REASON'); END IF;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'invalid_stopped', frozen_reason = v_reason, unfreeze_at = NULL,
      next_followup_at = NULL, appointment_at = NULL, appointment_note = '', updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'invalid_stop', v_prev, v_prev, v_actor, v_actor_name, v_reason, v_now);
  ELSIF v_action = 'convert' THEN
    IF v_lead.owner_id <> v_actor AND NOT coalesce((v_p->>'supervisor')::boolean, false) THEN
      PERFORM crm_pool_private.crm_fail('NOT_LEAD_OWNER');
    END IF;
    IF v_lead.pool_status <> 'claimed' THEN PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE'); END IF;
    UPDATE crm_pool_private.crm_leads SET pool_status = 'converted', next_followup_at = NULL, updated_at = v_now WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'convert', v_prev, v_prev, v_actor, v_actor_name, left(v_note, 160), jsonb_build_object('note', v_note), v_now);
  ELSIF v_action = 'transfer' THEN
    IF v_lead.pool_status <> 'claimed' THEN PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE'); END IF;
    IF v_target = '' THEN PERFORM crm_pool_private.crm_fail('INVALID_TARGET_OWNER'); END IF;
    IF v_target = v_lead.owner_id THEN PERFORM crm_pool_private.crm_fail('TRANSFER_TO_SELF'); END IF;
    SELECT count(*) INTO v_count FROM crm_pool_private.crm_leads x WHERE x.owner_id = v_target AND x.pool_status = 'claimed';
    IF v_count >= 20 THEN PERFORM crm_pool_private.crm_fail('CAPACITY_LIMIT_REACHED'); END IF;
    UPDATE crm_pool_private.crm_leads SET
      owner_id = v_target, owner_name = coalesce(nullif(v_target_name, ''), v_target),
      claimed_at = v_now, first_followup_at = NULL, last_followup_at = NULL, next_followup_at = NULL, intent_level = '', updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'transfer', v_prev, v_target, v_actor, v_actor_name, left(v_note, 160), jsonb_build_object('note', v_note), v_now);
  ELSIF v_action = 'admin_return' THEN
    IF v_lead.pool_status <> 'claimed' THEN PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE'); END IF;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'pool', owner_id = '', owner_name = '', claimed_at = NULL, first_followup_at = NULL, last_followup_at = NULL,
      next_followup_at = NULL, appointment_at = NULL, appointment_note = '', intent_level = '',
      cooldown_until = NULL, last_pool_reason = coalesce(nullif(v_reason, ''), '主管回池'), frozen_reason = '', unfreeze_at = NULL, updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'admin_return', v_prev, '', v_actor, v_actor_name, '主管回池', jsonb_build_object('note', v_note), v_now);
  END IF;
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead.id;
  RETURN to_jsonb(v_lead) - 'seq';
END
$fn$;

-- 5.5 自动回收（幂等可调度：领取 24h 未首跟 或 连续 7 天无新跟进；写 system_* 日志、保留历史、触发全局 3 天冷却与原领取人 7 天限制）
CREATE OR REPLACE FUNCTION public.crm_pool_recycle(p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz := coalesce(p_now, now());
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_kind text;
  v_prev text;
  v_count integer := 0;
  v_ids jsonb := '[]'::jsonb;
BEGIN
  FOR v_lead IN
    SELECT * FROM crm_pool_private.crm_leads l
    WHERE l.pool_status = 'claimed' AND (
      (l.first_followup_at IS NULL AND l.claimed_at <= v_now - interval '24 hours')
      OR (l.first_followup_at IS NOT NULL AND coalesce(l.last_followup_at, l.first_followup_at) <= v_now - interval '7 days')
    ) ORDER BY l.id FOR UPDATE
  LOOP
    v_kind := CASE WHEN v_lead.first_followup_at IS NULL THEN 'system_no_first_followup_24h' ELSE 'system_no_followup_7d' END;
    v_prev := v_lead.owner_id;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'pool', owner_id = '', owner_name = '', claimed_at = NULL, first_followup_at = NULL, last_followup_at = NULL,
      next_followup_at = NULL, appointment_at = NULL, appointment_note = '', intent_level = '',
      cooldown_until = v_now + interval '3 days', last_pool_reason = v_kind, frozen_reason = '', unfreeze_at = NULL, updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'recycle', v_prev, '', 'system', 'system', v_kind, v_now);
    v_count := v_count + 1;
    v_ids := v_ids || to_jsonb(v_lead.id);
  END LOOP;
  RETURN jsonb_build_object('recycled', v_count, 'leadIds', v_ids);
END
$fn$;

-- 5.6 批次导入（幂等；整批原子；重复运行 0 新增；已回滚批次禁止复用）
CREATE OR REPLACE FUNCTION public.crm_pool_import_batch(p_batch jsonb, p_actor_id text, p_actor_name text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_b jsonb := coalesce(p_batch, '{}'::jsonb);
  v_batch_id text := btrim(coalesce(v_b->>'batchId', ''));
  v_source text := left(btrim(coalesce(v_b->>'sourceName', '')), 200);
  v_leads jsonb := coalesce(v_b->'leads', '[]'::jsonb);
  v_now timestamptz := coalesce(p_now, now());
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_actor_name text := btrim(coalesce(p_actor_name, p_actor_id, ''));
  v_log jsonb;
  v_lead jsonb;
  v_order jsonb;
  v_phone text;
  v_lead_id text;
  v_name text;
  v_phone_masked text;
  v_name_masked text;
  v_orders jsonb;
  v_visit timestamptz;
  v_tickets jsonb;
  v_i integer := 0;
  v_o integer := 0;
BEGIN
  IF v_batch_id !~ '^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$' THEN
    PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
  END IF;
  IF jsonb_typeof(v_leads) <> 'array' OR jsonb_array_length(v_leads) = 0 OR jsonb_array_length(v_leads) > 2000 THEN
    PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('crm_pool_batch:' || v_batch_id));
  SELECT to_jsonb(l) - 'seq' INTO v_log FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'rollback_batch' AND l.batch_id = v_batch_id LIMIT 1;
  IF v_log IS NOT NULL THEN
    PERFORM crm_pool_private.crm_fail('BATCH_ROLLED_BACK');
  END IF;
  SELECT to_jsonb(l) - 'seq' INTO v_log FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'import_batch' AND l.batch_id = v_batch_id LIMIT 1;
  IF v_log IS NOT NULL THEN
    RETURN jsonb_build_object('idempotent', true, 'insertedLeads', 0, 'insertedOrders', 0, 'batchId', v_batch_id, 'summary', coalesce(v_log->'detail', '{}'::jsonb));
  END IF;

  FOR v_lead IN SELECT value FROM jsonb_array_elements(v_leads) LOOP
    v_phone := btrim(coalesce(v_lead->>'phone', ''));
    IF v_phone !~ '^1[3-9][0-9]{9}$' THEN
      PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
    END IF;
    IF EXISTS (SELECT 1 FROM crm_pool_private.crm_leads l WHERE l.phone = v_phone) THEN
      PERFORM crm_pool_private.crm_fail('IMPORT_CONFLICT');
    END IF;
    v_lead_id := left(btrim(coalesce(v_lead->>'id', '')), 80);
    IF v_lead_id = '' OR EXISTS (SELECT 1 FROM crm_pool_private.crm_leads l WHERE l.id = v_lead_id) THEN
      PERFORM crm_pool_private.crm_fail('IMPORT_CONFLICT');
    END IF;
    v_name := left(btrim(coalesce(v_lead->>'name', '')), 80);
    IF v_name = '' THEN
      PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
    END IF;
    v_phone_masked := coalesce(nullif(v_lead->>'phone_masked', ''), substr(v_phone, 1, 3) || '****' || substr(v_phone, 8, 4));
    v_name_masked := coalesce(nullif(v_lead->>'name_masked', ''), substr(v_name, 1, 1) || '**');
    v_orders := coalesce(v_lead->'orders', '[]'::jsonb);
    IF jsonb_typeof(v_orders) <> 'array' OR jsonb_array_length(v_orders) = 0 THEN
      PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
    END IF;
    SELECT max(coalesce(nullif(o->>'redeemed_at', '')::timestamptz, nullif(o->>'consumed_at', '')::timestamptz))
      INTO v_visit FROM jsonb_array_elements(v_orders) o;
    SELECT coalesce(jsonb_agg(DISTINCT nullif(btrim(coalesce(o->>'ticket_type', '')), '')), '[]'::jsonb)
      INTO v_tickets FROM jsonb_array_elements(v_orders) o WHERE nullif(btrim(coalesce(o->>'ticket_type', '')), '') IS NOT NULL;
    INSERT INTO crm_pool_private.crm_leads (
      id, phone, phone_masked, name, name_masked, source_channel, pool_status, owner_id, owner_name,
      order_count, last_visit_at, ticket_types, import_batch_id, created_at, updated_at
    ) VALUES (
      v_lead_id, v_phone, v_phone_masked, v_name, v_name_masked,
      left(coalesce(nullif(btrim(v_lead->>'source_channel'), ''), nullif(v_source, ''), '模拟导入'), 80),
      'pool', '', '', jsonb_array_length(v_orders), v_visit, v_tickets, v_batch_id, v_now, v_now
    );
    v_i := v_i + 1;
    FOR v_order IN SELECT value FROM jsonb_array_elements(v_orders) LOOP
      INSERT INTO crm_pool_private.crm_lead_orders (
        id, lead_id, phone, order_no, dedupe_key, ticket_type, consumed_at, redeemed_at, source, import_batch_id, created_at
      ) VALUES (
        crm_pool_private.new_id('cpo'), v_lead_id, v_phone,
        left(btrim(coalesce(v_order->>'order_no', '')), 80),
        left(btrim(coalesce(v_order->>'dedupe_key', '')), 120),
        left(btrim(coalesce(v_order->>'ticket_type', '')), 40),
        nullif(btrim(coalesce(v_order->>'consumed_at', '')), '')::timestamptz,
        nullif(btrim(coalesce(v_order->>'redeemed_at', '')), '')::timestamptz,
        left(btrim(coalesce(v_order->>'source', '')), 40),
        v_batch_id, v_now
      );
      v_o := v_o + 1;
    END LOOP;
  END LOOP;

  INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, actor_id, actor_name, batch_id, detail, created_at)
  VALUES (
    crm_pool_private.new_id('cplog'), '', 'import_batch', v_actor, v_actor_name, v_batch_id,
    jsonb_build_object('leads', v_i, 'orders', v_o, 'source', v_source), v_now
  );
  RETURN jsonb_build_object('idempotent', false, 'insertedLeads', v_i, 'insertedOrders', v_o, 'batchId', v_batch_id, 'summary', jsonb_build_object('leads', v_i, 'orders', v_o, 'source', v_source));
END
$fn$;

-- 5.7 按 import_batch_id 一键回滚（已领取/已跟进/已成交批次拒绝；校验数量一致后删除主档与订单并保留回滚审计）
CREATE OR REPLACE FUNCTION public.crm_pool_rollback_batch(p_batch_id text, p_actor_id text, p_actor_name text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_batch text := btrim(coalesce(p_batch_id, ''));
  v_now timestamptz := coalesce(p_now, now());
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_actor_name text := btrim(coalesce(p_actor_name, p_actor_id, ''));
  v_import jsonb;
  v_rolled jsonb;
  v_leads integer;
  v_orders integer;
  v_expected_leads integer;
  v_expected_orders integer;
BEGIN
  IF v_batch = '' THEN
    PERFORM crm_pool_private.crm_fail('BATCH_NOT_FOUND');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('crm_pool_batch:' || v_batch));
  SELECT to_jsonb(l) - 'seq' INTO v_import FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'import_batch' AND l.batch_id = v_batch LIMIT 1;
  IF v_import IS NULL THEN
    PERFORM crm_pool_private.crm_fail('BATCH_NOT_FOUND');
  END IF;
  SELECT to_jsonb(l) - 'seq' INTO v_rolled FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'rollback_batch' AND l.batch_id = v_batch LIMIT 1;
  IF v_rolled IS NOT NULL THEN
    RETURN jsonb_build_object('idempotent', true, 'alreadyRolledBack', true, 'removedLeads', 0, 'removedOrders', 0, 'batchId', v_batch);
  END IF;
  IF EXISTS (
    SELECT 1 FROM crm_pool_private.crm_leads l
    WHERE l.import_batch_id = v_batch AND (
      l.pool_status <> 'pool' OR EXISTS (SELECT 1 FROM crm_pool_private.crm_lead_followups f WHERE f.lead_id = l.id)
    )
  ) THEN
    PERFORM crm_pool_private.crm_fail('ROLLBACK_BLOCKED');
  END IF;
  SELECT count(*) INTO v_leads FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch;
  SELECT count(*) INTO v_orders FROM crm_pool_private.crm_lead_orders o
   WHERE o.import_batch_id = v_batch OR o.lead_id IN (SELECT l.id FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch);
  v_expected_leads := coalesce((v_import->'detail'->>'leads')::integer, -1);
  v_expected_orders := coalesce((v_import->'detail'->>'orders')::integer, -1);
  IF v_expected_leads >= 0 AND v_expected_leads <> v_leads THEN
    PERFORM crm_pool_private.crm_fail('ROLLBACK_MISMATCH');
  END IF;
  IF v_expected_orders >= 0 AND v_expected_orders <> v_orders THEN
    PERFORM crm_pool_private.crm_fail('ROLLBACK_MISMATCH');
  END IF;
  DELETE FROM crm_pool_private.crm_lead_orders o
   WHERE o.import_batch_id = v_batch OR o.lead_id IN (SELECT l.id FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch);
  DELETE FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch;
  INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, actor_id, actor_name, batch_id, detail, created_at)
  VALUES (
    crm_pool_private.new_id('cplog'), '', 'rollback_batch', v_actor, v_actor_name, v_batch,
    jsonb_build_object('leads', v_leads, 'orders', v_orders), v_now
  );
  RETURN jsonb_build_object('idempotent', false, 'alreadyRolledBack', false, 'removedLeads', v_leads, 'removedOrders', v_orders, 'batchId', v_batch);
END
$fn$;

-- 6. 权限矩阵：先全收回，再仅授予 crm_pool_bff 对 7 个 RPC 的 EXECUTE
REVOKE ALL ON FUNCTION
  public.crm_pool_list(text),
  public.crm_pool_claim(text, text, text, timestamptz),
  public.crm_pool_followup(jsonb),
  public.crm_pool_action(text, jsonb),
  public.crm_pool_recycle(timestamptz),
  public.crm_pool_import_batch(jsonb, text, text, timestamptz),
  public.crm_pool_rollback_batch(text, text, text, timestamptz)
FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;

GRANT EXECUTE ON FUNCTION
  public.crm_pool_list(text),
  public.crm_pool_claim(text, text, text, timestamptz),
  public.crm_pool_followup(jsonb),
  public.crm_pool_action(text, jsonb),
  public.crm_pool_recycle(timestamptz),
  public.crm_pool_import_batch(jsonb, text, text, timestamptz),
  public.crm_pool_rollback_batch(text, text, text, timestamptz)
TO crm_pool_bff;

-- 7. 迁移内自检：权限/RLS 异常即抛错回滚整个事务
DO $verify_crm_pool_matrix$
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'crm_pool_private' AND c.relkind = 'r' AND c.relname IN ('crm_leads', 'crm_lead_orders', 'crm_lead_followups', 'crm_lead_pool_logs')) <> 4 THEN
    RAISE EXCEPTION '客户公海 4 张表未全部创建';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'crm_pool_private' AND c.relkind = 'r' AND NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION '客户公海表未全部启用 RLS';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'crm_pool_private') THEN
    RAISE EXCEPTION 'crm_pool_private 不应存在任何 RLS policy';
  END IF;
  IF has_schema_privilege('anon', 'crm_pool_private', 'USAGE')
     OR has_schema_privilege('authenticated', 'crm_pool_private', 'USAGE')
     OR has_schema_privilege('service_role', 'crm_pool_private', 'USAGE')
     OR has_schema_privilege('crm_pool_bff', 'crm_pool_private', 'USAGE') THEN
    RAISE EXCEPTION 'crm_pool_private schema 不应向非所有者开放 USAGE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'crm_pool_private' AND c.relkind = 'r' AND (
      has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT') OR
      has_table_privilege('service_role', c.oid, 'SELECT') OR has_table_privilege('crm_pool_bff', c.oid, 'SELECT') OR
      has_table_privilege('anon', c.oid, 'INSERT') OR has_table_privilege('authenticated', c.oid, 'INSERT') OR
      has_table_privilege('crm_pool_bff', c.oid, 'INSERT') OR has_table_privilege('crm_pool_bff', c.oid, 'UPDATE') OR
      has_table_privilege('crm_pool_bff', c.oid, 'DELETE') OR has_table_privilege('anon', c.oid, 'UPDATE') OR
      has_table_privilege('anon', c.oid, 'DELETE')
    )
  ) THEN
    RAISE EXCEPTION '客户公海表存在越权直读/直写授权';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'crm\_pool\_%' AND (
      has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') OR
      has_function_privilege('service_role', p.oid, 'EXECUTE') OR NOT has_function_privilege('crm_pool_bff', p.oid, 'EXECUTE')
    )
  ) THEN
    RAISE EXCEPTION '客户公海 RPC 权限矩阵异常（仅 crm_pool_bff 可执行）';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'crm_pool_private' AND (
      has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') OR
      has_function_privilege('service_role', p.oid, 'EXECUTE') OR has_function_privilege('crm_pool_bff', p.oid, 'EXECUTE')
    )
  ) THEN
    RAISE EXCEPTION '客户公海私有辅助函数不应可被外部角色直接执行';
  END IF;
END
$verify_crm_pool_matrix$;

COMMIT;

NOTIFY pgrst, 'reload schema';
