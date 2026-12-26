-- 模块 4 · CRM 客户公海（方案 A 原生轻量实现）增量迁移（2026-12-26，R1 复审修订）
-- 安全模式与 marketing_private 一致：
--   * 独立 schema crm_pool_private（不进入 public，不触碰任何既有业务表/角色/授权）；
--   * 4 张表：crm_leads（客户主档）/ crm_lead_orders（单次票订单）/ crm_lead_followups（跟进与预约）/ crm_lead_pool_logs（流转审计与批次）；
--   * 全部表 RLS 开启且零 policy；表/序列权限从 PUBLIC、anon、authenticated、service_role、crm_pool_bff 全部收回；
--   * 角色 crm_pool_bff（NOLOGIN NOINHERIT）仅被授予 12 个 public.crm_pool_* SECURITY DEFINER RPC 的 EXECUTE；
--   * 权限切片、部门隔离、硬脱敏与受控枚举由 BFF 第一道执行，数据库 RPC 以事务、约束、条件更新、统一键 advisory lock 做第二道强校验；
--   * 时间边界全部使用固定 UTC 时长（interval '24 hours' / '72 hours' / '168 hours'），不随会话时区/夏令时漂移；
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

-- 2. 私有辅助函数（仅 SECURITY DEFINER RPC 内部调用；先建后用于数据清洗）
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

-- 来源渠道 / 票种受控白名单：未知自由文本一律归一为「其他」，杜绝姓名/手机号随自由文本进入公海 DTO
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

-- 3. 4 张表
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
  department text NOT NULL DEFAULT '' CHECK (length(department) <= 20),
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
  is_synthetic boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_leads_status_owner_check CHECK (
    (pool_status = 'pool' AND owner_id = '') OR (pool_status IN ('claimed', 'converted', 'invalid_stopped') AND owner_id <> '')
  ),
  CONSTRAINT crm_leads_invalid_frozen_check CHECK (pool_status <> 'invalid_stopped' OR frozen_reason <> ''),
  CONSTRAINT crm_leads_claim_times_check CHECK (pool_status <> 'claimed' OR claimed_at IS NOT NULL),
  CONSTRAINT crm_leads_import_batch_status_check CHECK (import_batch_id = '' OR pool_status IN ('pool', 'claimed', 'converted', 'invalid_stopped'))
);
ALTER TABLE crm_pool_private.crm_leads
  ADD COLUMN IF NOT EXISTS department text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS is_synthetic boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS crm_leads_owner_status_idx ON crm_pool_private.crm_leads (owner_id, pool_status);
CREATE INDEX IF NOT EXISTS crm_leads_status_cooldown_idx ON crm_pool_private.crm_leads (pool_status, cooldown_until);
CREATE INDEX IF NOT EXISTS crm_leads_batch_idx ON crm_pool_private.crm_leads (import_batch_id);
CREATE INDEX IF NOT EXISTS crm_leads_department_status_idx ON crm_pool_private.crm_leads (department, pool_status, last_visit_at DESC);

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

-- 3.1 既有数据清洗 + 受控枚举/部门约束（升级旧版迁移时也保证满足白名单）
UPDATE crm_pool_private.crm_leads
SET source_channel = crm_pool_private.sanitize_source(source_channel)
WHERE source_channel IS DISTINCT FROM crm_pool_private.sanitize_source(source_channel);
UPDATE crm_pool_private.crm_leads
SET ticket_types = coalesce((
  SELECT jsonb_agg(DISTINCT crm_pool_private.sanitize_ticket(x))
  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(ticket_types) = 'array' THEN ticket_types ELSE '[]'::jsonb END) AS x
  WHERE crm_pool_private.sanitize_ticket(x) <> ''
), '[]'::jsonb)
WHERE NOT (ticket_types <@ '["成人单次票","亲子单次票","儿童单次票","其他"]'::jsonb);
UPDATE crm_pool_private.crm_lead_orders
SET ticket_type = crm_pool_private.sanitize_ticket(ticket_type)
WHERE ticket_type IS DISTINCT FROM crm_pool_private.sanitize_ticket(ticket_type);
UPDATE crm_pool_private.crm_lead_orders
SET source = crm_pool_private.sanitize_source(source)
WHERE source IS DISTINCT FROM crm_pool_private.sanitize_source(source);
UPDATE crm_pool_private.crm_leads
SET department = CASE WHEN pool_status = 'pool' THEN '' WHEN department IN ('huiji', 'yongxun', 'admin') THEN department ELSE 'admin' END
WHERE (pool_status = 'pool' AND department <> '') OR (pool_status <> 'pool' AND department NOT IN ('huiji', 'yongxun', 'admin'));

DO $constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_leads_source_enum_check') THEN
    ALTER TABLE crm_pool_private.crm_leads ADD CONSTRAINT crm_leads_source_enum_check
      CHECK (source_channel IN ('', '排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_leads_ticket_enum_check') THEN
    ALTER TABLE crm_pool_private.crm_leads ADD CONSTRAINT crm_leads_ticket_enum_check
      CHECK (jsonb_typeof(ticket_types) = 'array' AND ticket_types <@ '["成人单次票","亲子单次票","儿童单次票","其他"]'::jsonb);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_leads_department_enum_check') THEN
    ALTER TABLE crm_pool_private.crm_leads ADD CONSTRAINT crm_leads_department_enum_check
      CHECK (department IN ('', 'huiji', 'yongxun', 'admin'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_lead_orders_ticket_enum_check') THEN
    ALTER TABLE crm_pool_private.crm_lead_orders ADD CONSTRAINT crm_lead_orders_ticket_enum_check
      CHECK (ticket_type IN ('', '成人单次票', '亲子单次票', '儿童单次票', '其他'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_lead_orders_source_enum_check') THEN
    ALTER TABLE crm_pool_private.crm_lead_orders ADD CONSTRAINT crm_lead_orders_source_enum_check
      CHECK (source IN ('', '排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他'));
  END IF;
END
$constraints$;

-- 3.2 RLS 默认 deny + 表/序列权限全部收回
ALTER TABLE crm_pool_private.crm_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_pool_private.crm_lead_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_pool_private.crm_lead_followups ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_pool_private.crm_lead_pool_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  crm_pool_private.crm_leads, crm_pool_private.crm_lead_orders,
  crm_pool_private.crm_lead_followups, crm_pool_private.crm_lead_pool_logs
FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA crm_pool_private FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;
REVOKE ALL ON FUNCTION
  crm_pool_private.crm_fail(text), crm_pool_private.new_id(text),
  crm_pool_private.sanitize_source(text), crm_pool_private.sanitize_ticket(text)
FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;

-- 兼容旧版签名：删除已废弃/变更签名的公开 RPC（幂等；R3 新增锁内部门授权/有界分页/定向导入上下文）
DROP FUNCTION IF EXISTS public.crm_pool_list(text);
DROP FUNCTION IF EXISTS public.crm_pool_claim(text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_recycle(timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_detail(text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_action(text, jsonb);
DROP FUNCTION IF EXISTS public.crm_pool_recycle(timestamptz, text);
DROP FUNCTION IF EXISTS public.crm_pool_import_context();
DROP FUNCTION IF EXISTS public.crm_pool_owner_return_all(text, text, text, text, timestamptz, text[]);
DROP FUNCTION IF EXISTS public.crm_pool_owner_return_all(text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz, text[]);
DROP FUNCTION IF EXISTS public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz);

-- 4. 对外最小权限 RPC（public schema；SECURITY DEFINER + 固定 search_path = pg_catalog）

-- 4.1 服务端分页/筛选列表（BFF 强制 pageSize<=50；返回脱敏筛选所需原始行由 BFF 统一映射 DTO）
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

-- 4.2 单条详情（仅返回目标客户 + 有界分页的最新跟进/流转日志 + 原领取人 7 天冷却标记；默认各 50 条 + total/has_more）
CREATE OR REPLACE FUNCTION public.crm_pool_detail(
  p_lead_id text, p_actor_id text, p_now timestamptz,
  p_followup_limit integer DEFAULT 50, p_followup_offset integer DEFAULT 0,
  p_log_limit integer DEFAULT 50, p_log_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_followups jsonb;
  v_logs jsonb;
  v_followups_total bigint := 0;
  v_logs_total bigint := 0;
  v_fu_limit integer := least(100, greatest(1, coalesce(p_followup_limit, 50)));
  v_fu_offset integer := greatest(0, coalesce(p_followup_offset, 0));
  v_log_limit integer := least(100, greatest(1, coalesce(p_log_limit, 50)));
  v_log_offset integer := greatest(0, coalesce(p_log_offset, 0));
  v_blocked boolean := false;
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_now timestamptz := coalesce(p_now, now());
BEGIN
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = btrim(coalesce(p_lead_id, ''));
  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'lead', NULL, 'followups', '[]'::jsonb, 'followups_total', 0, 'followups_has_more', false,
      'logs', '[]'::jsonb, 'logs_total', 0, 'logs_has_more', false, 'original_claimer_blocked', false
    );
  END IF;
  SELECT count(*) INTO v_followups_total FROM crm_pool_private.crm_lead_followups f WHERE f.lead_id = v_lead.id;
  SELECT coalesce(jsonb_agg(to_jsonb(f) - 'seq' ORDER BY f.created_at DESC, f.id DESC), '[]'::jsonb)
  INTO v_followups
  FROM (
    SELECT * FROM crm_pool_private.crm_lead_followups f
    WHERE f.lead_id = v_lead.id ORDER BY f.created_at DESC, f.id DESC
    LIMIT v_fu_limit OFFSET v_fu_offset
  ) f;
  SELECT count(*) INTO v_logs_total FROM crm_pool_private.crm_lead_pool_logs lg WHERE lg.lead_id = v_lead.id;
  SELECT coalesce(jsonb_agg(to_jsonb(lg) - 'seq' ORDER BY lg.created_at DESC, lg.id DESC), '[]'::jsonb)
  INTO v_logs
  FROM (
    SELECT * FROM crm_pool_private.crm_lead_pool_logs lg
    WHERE lg.lead_id = v_lead.id ORDER BY lg.created_at DESC, lg.id DESC
    LIMIT v_log_limit OFFSET v_log_offset
  ) lg;
  IF v_lead.pool_status = 'pool' AND v_actor <> '' THEN
    SELECT EXISTS (
      SELECT 1 FROM crm_pool_private.crm_lead_pool_logs lg
      WHERE lg.lead_id = v_lead.id AND lg.action IN ('return', 'recycle')
        AND lg.before_owner_id = v_actor AND lg.created_at > v_now - interval '168 hours'
    ) INTO v_blocked;
  END IF;
  RETURN jsonb_build_object(
    'lead', to_jsonb(v_lead) - 'seq',
    'followups', v_followups, 'followups_total', v_followups_total,
    'followups_has_more', (v_fu_offset + v_fu_limit) < v_followups_total,
    'logs', v_logs, 'logs_total', v_logs_total,
    'logs_has_more', (v_log_offset + v_log_limit) < v_logs_total,
    'original_claimer_blocked', v_blocked
  );
END
$fn$;

-- 4.3 轻量聚合看板（当前周期与累计口径分离；按部门/可信员工目录过滤；不返回全表/全日志）
CREATE OR REPLACE FUNCTION public.crm_pool_aggregate(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_args jsonb := coalesce(p_args, '{}'::jsonb);
  v_dept text := btrim(coalesce(v_args->>'department', ''));
  v_now timestamptz := coalesce(nullif(btrim(coalesce(v_args->>'now', '')), '')::timestamptz, now());
  v_can_import boolean := coalesce((v_args->'canImport') = 'true'::jsonb, false);
  v_owner_ids text[];
  v_result jsonb;
BEGIN
  IF v_args ? 'ownerIds' AND jsonb_typeof(v_args->'ownerIds') = 'array' THEN
    SELECT coalesce(array_agg(x), ARRAY[]::text[]) INTO v_owner_ids
    FROM jsonb_array_elements_text(v_args->'ownerIds') AS x;
  ELSE
    v_owner_ids := NULL;
  END IF;
  WITH scoped_leads AS (
    SELECT l.* FROM crm_pool_private.crm_leads l
    WHERE v_dept = '' OR l.pool_status = 'pool' OR l.department = v_dept
  ),
  scoped_logs AS (
    SELECT lg.* FROM crm_pool_private.crm_lead_pool_logs lg
    WHERE lg.action IN ('import_batch', 'rollback_batch')
       OR v_owner_ids IS NULL
       OR lg.before_owner_id = ANY(v_owner_ids)
       OR lg.after_owner_id = ANY(v_owner_ids)
       OR lg.actor_id = ANY(v_owner_ids)
  ),
  scoped_followups AS (
    SELECT f.* FROM crm_pool_private.crm_lead_followups f WHERE f.lead_id IN (SELECT id FROM scoped_leads)
  ),
  owner_ids AS (
    SELECT owner_id AS id FROM scoped_leads WHERE owner_id <> '' AND owner_id <> 'system'
    UNION
    SELECT before_owner_id FROM scoped_logs WHERE before_owner_id <> '' AND before_owner_id <> 'system'
    UNION
    SELECT after_owner_id FROM scoped_logs WHERE after_owner_id <> '' AND after_owner_id <> 'system'
    UNION
    SELECT actor_id FROM scoped_logs WHERE actor_id <> '' AND actor_id <> 'system'
  ),
  owner_rows AS (
    SELECT
      i.id AS owner_id,
      coalesce((
        SELECT max(x) FROM (
          SELECT l.owner_name AS x FROM scoped_leads l WHERE l.owner_id = i.id
          UNION ALL
          SELECT lg.actor_name AS x FROM scoped_logs lg WHERE lg.actor_id = i.id
        ) s WHERE btrim(coalesce(x, '')) <> ''
      ), i.id) AS owner_name,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'claim' AND lg.after_owner_id = i.id) AS claimed_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action IN ('return', 'recycle', 'admin_return') AND lg.before_owner_id = i.id) AS returned_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'recycle' AND lg.before_owner_id = i.id) AS recycled_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'admin_return' AND lg.before_owner_id = i.id) AS admin_returned_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'transfer' AND lg.before_owner_id = i.id) AS transferred_out_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'convert' AND lg.before_owner_id = i.id) AS converted_events,
      (SELECT count(*) FROM scoped_leads l WHERE l.owner_id = i.id AND l.pool_status = 'claimed') AS holding,
      (SELECT count(*) FROM scoped_leads l WHERE l.owner_id = i.id AND l.pool_status = 'converted') AS converted_total,
      (SELECT count(*) FROM scoped_leads l WHERE l.owner_id = i.id AND l.pool_status IN ('claimed', 'converted') AND l.intent_level IN ('high', 'medium')) AS intent_total,
      (SELECT count(*) FROM scoped_leads l WHERE l.owner_id = i.id AND l.pool_status IN ('claimed', 'converted') AND l.appointment_at IS NOT NULL) AS appointment_total,
      (SELECT count(*) FROM scoped_leads l WHERE l.owner_id = i.id AND l.pool_status = 'claimed' AND (
        (l.first_followup_at IS NULL AND l.claimed_at <= v_now - interval '24 hours')
        OR (l.first_followup_at IS NOT NULL AND coalesce(l.last_followup_at, l.first_followup_at) <= v_now - interval '168 hours')
      )) AS overdue_total,
      (SELECT count(*) FROM scoped_leads l WHERE l.owner_id = i.id AND l.claimed_at IS NOT NULL
        AND l.first_followup_at IS NOT NULL AND l.first_followup_at >= l.claimed_at
        AND l.first_followup_at < l.claimed_at + interval '24 hours') AS first_followup_24h
    FROM owner_ids i
  ),
  totals AS (
    SELECT
      (SELECT count(*) FROM scoped_leads) AS leads_total,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status = 'pool') AS pool_remaining,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status = 'pool' AND l.cooldown_until IS NOT NULL AND l.cooldown_until > v_now) AS pool_cooldown,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status = 'claimed') AS held,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status = 'converted') AS converted,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status = 'invalid_stopped') AS invalid_stopped,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status = 'claimed' AND (
        (l.first_followup_at IS NULL AND l.claimed_at <= v_now - interval '24 hours')
        OR (l.first_followup_at IS NOT NULL AND coalesce(l.last_followup_at, l.first_followup_at) <= v_now - interval '168 hours')
      )) AS overdue,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status IN ('claimed', 'converted') AND l.appointment_at IS NOT NULL) AS appointment,
      (SELECT count(*) FROM scoped_leads l WHERE l.pool_status IN ('claimed', 'converted') AND l.intent_level IN ('high', 'medium')) AS intent,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'claim') AS claimed_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action IN ('return', 'recycle', 'admin_return')) AS returned_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'recycle') AS recycled_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'admin_return') AS admin_returned_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'transfer') AS transferred_total,
      (SELECT count(*) FROM scoped_logs lg WHERE lg.action = 'convert') AS converted_events,
      (SELECT count(*) FROM scoped_leads l WHERE l.owner_id <> '' AND l.claimed_at IS NOT NULL
        AND l.first_followup_at IS NOT NULL AND l.first_followup_at >= l.claimed_at
        AND l.first_followup_at < l.claimed_at + interval '24 hours') AS first_followup_24h,
      (SELECT count(*) FROM scoped_followups) AS followups_total
  )
  SELECT jsonb_build_object(
    'generated_at', v_now,
    'totals', jsonb_build_object(
      'leads_total', t.leads_total, 'pool_remaining', t.pool_remaining, 'pool_cooldown', t.pool_cooldown,
      'held', t.held, 'holding', t.held, 'converted', t.converted, 'invalid_stopped', t.invalid_stopped,
      'overdue', t.overdue, 'appointment', t.appointment, 'intent', t.intent,
      'claimed_total', t.claimed_total, 'returned_total', t.returned_total,
      'recycled_total', t.recycled_total, 'admin_returned_total', t.admin_returned_total,
      'transferred_total', t.transferred_total, 'converted_events', t.converted_events,
      'first_followup_24h', t.first_followup_24h, 'followups_total', t.followups_total
    ),
    'funnel', jsonb_build_object(
      'current_cycle', jsonb_build_object(
        'held', t.held, 'first_followup_24h', t.first_followup_24h, 'intent', t.intent,
        'appointment', t.appointment, 'converted', t.converted, 'overdue', t.overdue
      ),
      'cumulative', jsonb_build_object(
        'claimed_total', t.claimed_total, 'returned_total', t.returned_total,
        'recycled_total', t.recycled_total, 'admin_returned_total', t.admin_returned_total,
        'transferred_total', t.transferred_total, 'converted_events', t.converted_events,
        'followups_total', t.followups_total
      )
    ),
    'owners', coalesce((
      SELECT jsonb_agg(to_jsonb(o) ORDER BY o.claimed_total DESC, o.owner_id ASC)
      FROM (
        SELECT owner_id, owner_name, claimed_total, first_followup_24h, intent_total, appointment_total,
               converted_total, converted_events, returned_total, recycled_total, admin_returned_total,
               transferred_out_total, overdue_total, holding
        FROM owner_rows
        WHERE v_owner_ids IS NULL OR owner_id = ANY(v_owner_ids)
      ) o
    ), '[]'::jsonb),
    'batches', CASE WHEN v_can_import THEN coalesce((
      SELECT jsonb_agg(to_jsonb(b) - 'seq' ORDER BY b.created_at DESC)
      FROM (
        SELECT seq, batch_id, action, actor_name, detail, created_at
        FROM scoped_logs
        WHERE action IN ('import_batch', 'rollback_batch')
        ORDER BY created_at DESC LIMIT 50
      ) b
    ), '[]'::jsonb) ELSE '[]'::jsonb END,
    'active_total', (SELECT count(*) FROM scoped_leads l WHERE l.pool_status <> 'pool')
  ) INTO v_result
  FROM totals t;
  RETURN v_result;
END
$fn$;

-- 4.4 原子乐观锁领取（库容 20 / 双冷却 / 逾期禁领 / 部门落库；统一目标归属人 advisory lock 先于客户行锁）
CREATE OR REPLACE FUNCTION public.crm_pool_claim(p_lead_id text, p_actor_id text, p_actor_name text, p_department text, p_now timestamptz)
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
  v_dept text := btrim(coalesce(p_department, ''));
  v_count integer;
BEGIN
  IF v_actor = '' OR length(v_actor) > 80 THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTOR');
  END IF;
  IF v_dept NOT IN ('huiji', 'yongxun', 'admin') THEN
    PERFORM crm_pool_private.crm_fail('DEPARTMENT_UNMAPPED');
  END IF;
  -- 所有增加库容的入口统一使用目标归属人键：先锁归属人，再锁客户行（固定顺序避免死锁）
  PERFORM pg_advisory_xact_lock(hashtext('crm_pool_capacity:' || v_actor));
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
      AND l.before_owner_id = v_actor AND l.created_at > v_now - interval '168 hours'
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
      OR (x.first_followup_at IS NOT NULL AND coalesce(x.last_followup_at, x.first_followup_at) <= v_now - interval '168 hours')
    )
  ) THEN
    PERFORM crm_pool_private.crm_fail('OVERDUE_CLAIM_BLOCKED');
  END IF;
  UPDATE crm_pool_private.crm_leads SET
    pool_status = 'claimed', owner_id = v_actor, owner_name = v_name, department = v_dept, claimed_at = v_now,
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

-- 4.5 新建跟进/预约（仅当前归属人；空号/明确拒联自动转 invalid_stopped 并写审计；预约 result 统一 NULL）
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

-- 4.6 状态流转（return / stop / convert / transfer / admin_return）
-- 转交与领取共用目标归属人 advisory lock，且先锁归属人再锁客户行（固定顺序）；审计摘要与内存统一为 160 字。
-- N1：p_allowed_departments 为 NULL 表示 admin/归属人本人不限部门；否则须在持有客户行锁后复验当前部门授权（防跨部门 TOCTOU）
CREATE OR REPLACE FUNCTION public.crm_pool_action(p_action text, p_payload jsonb, p_allowed_departments text[] DEFAULT NULL)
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
  v_target_dept text := btrim(coalesce(v_p->>'toOwnerDepartment', ''));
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
  -- 固定加锁顺序：转交先锁目标归属人容量锁，再锁客户行（与 crm_pool_claim / 批量转交一致）
  IF v_action = 'transfer' AND v_target <> '' THEN
    PERFORM pg_advisory_xact_lock(hashtext('crm_pool_capacity:' || v_target));
  END IF;
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM crm_pool_private.crm_fail('LEAD_NOT_FOUND');
  END IF;
  v_prev := v_lead.owner_id;
  -- N1：必须在校验/写入前，基于已持有 FOR UPDATE 行锁的最新部门快照复验经理部门授权
  IF p_allowed_departments IS NOT NULL AND NOT (v_lead.department = ANY(p_allowed_departments)) THEN
    PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
  END IF;

  IF v_action = 'return' THEN
    IF v_lead.owner_id <> v_actor THEN PERFORM crm_pool_private.crm_fail('NOT_LEAD_OWNER'); END IF;
    IF v_lead.pool_status <> 'claimed' THEN PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE'); END IF;
    IF v_reason NOT IN ('暂无意向', '未接通', '预算不符', '其他') THEN PERFORM crm_pool_private.crm_fail('INVALID_REASON'); END IF;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'pool', owner_id = '', owner_name = '', department = '', claimed_at = NULL,
      first_followup_at = NULL, last_followup_at = NULL, next_followup_at = NULL,
      appointment_at = NULL, appointment_note = '', intent_level = '',
      cooldown_until = v_now + interval '72 hours', last_pool_reason = v_reason, frozen_reason = '', unfreeze_at = NULL, updated_at = v_now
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
    IF v_target_dept NOT IN ('huiji', 'yongxun', 'admin') THEN
      PERFORM crm_pool_private.crm_fail('INVALID_TARGET_OWNER');
    END IF;
    IF p_allowed_departments IS NOT NULL AND NOT (v_target_dept = ANY(p_allowed_departments)) THEN
      PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
    END IF;
    SELECT count(*) INTO v_count FROM crm_pool_private.crm_leads x WHERE x.owner_id = v_target AND x.pool_status = 'claimed';
    IF v_count >= 20 THEN PERFORM crm_pool_private.crm_fail('CAPACITY_LIMIT_REACHED'); END IF;
    UPDATE crm_pool_private.crm_leads SET
      owner_id = v_target, owner_name = coalesce(nullif(v_target_name, ''), v_target),
      department = v_target_dept,
      claimed_at = v_now, first_followup_at = NULL, last_followup_at = NULL, next_followup_at = NULL, intent_level = '', updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'transfer', v_prev, v_target, v_actor, v_actor_name, left(v_note, 160), jsonb_build_object('note', v_note), v_now);
  ELSIF v_action = 'admin_return' THEN
    IF v_lead.pool_status <> 'claimed' THEN PERFORM crm_pool_private.crm_fail('LEAD_NOT_ACTIVE'); END IF;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'pool', owner_id = '', owner_name = '', department = '', claimed_at = NULL,
      first_followup_at = NULL, last_followup_at = NULL, next_followup_at = NULL,
      appointment_at = NULL, appointment_note = '', intent_level = '',
      cooldown_until = NULL, last_pool_reason = left(coalesce(nullif(v_reason, ''), '主管回池'), 160), frozen_reason = '', unfreeze_at = NULL, updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'admin_return', v_prev, '', v_actor, v_actor_name, '主管回池', jsonb_build_object('note', v_note), v_now);
  END IF;
  SELECT * INTO v_lead FROM crm_pool_private.crm_leads WHERE id = v_lead.id;
  RETURN to_jsonb(v_lead) - 'seq';
END
$fn$;

-- 4.7 自动回收（幂等可调度；p_department 非空时仅回收本部门客户；固定 UTC 小时边界；N1 行锁内复验部门授权）
CREATE OR REPLACE FUNCTION public.crm_pool_recycle(p_now timestamptz, p_department text DEFAULT '', p_allowed_departments text[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz := coalesce(p_now, now());
  v_dept text := btrim(coalesce(p_department, ''));
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_kind text;
  v_prev text;
  v_count integer := 0;
  v_ids jsonb := '[]'::jsonb;
BEGIN
  IF v_dept NOT IN ('', 'huiji', 'yongxun', 'admin') THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTOR');
  END IF;
  FOR v_lead IN
    SELECT * FROM crm_pool_private.crm_leads l
    WHERE l.pool_status = 'claimed'
      AND (v_dept = '' OR l.department = v_dept)
      AND (
        (l.first_followup_at IS NULL AND l.claimed_at <= v_now - interval '24 hours')
        OR (l.first_followup_at IS NOT NULL AND coalesce(l.last_followup_at, l.first_followup_at) <= v_now - interval '168 hours')
      ) ORDER BY l.id FOR UPDATE
  LOOP
    -- N1：行锁持有后复验部门授权，任何未授权行立即中止整事务
    IF p_allowed_departments IS NOT NULL AND NOT (v_lead.department = ANY(p_allowed_departments)) THEN
      PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
    END IF;
    v_kind := CASE WHEN v_lead.first_followup_at IS NULL THEN 'system_no_first_followup_24h' ELSE 'system_no_followup_7d' END;
    v_prev := v_lead.owner_id;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'pool', owner_id = '', owner_name = '', department = '', claimed_at = NULL,
      first_followup_at = NULL, last_followup_at = NULL, next_followup_at = NULL,
      appointment_at = NULL, appointment_note = '', intent_level = '',
      cooldown_until = v_now + interval '72 hours', last_pool_reason = v_kind, frozen_reason = '', unfreeze_at = NULL, updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'recycle', v_prev, '', 'system', 'system', v_kind, v_now);
    v_count := v_count + 1;
    v_ids := v_ids || to_jsonb(v_lead.id);
  END LOOP;
  RETURN jsonb_build_object('recycled', v_count, 'leadIds', v_ids);
END
$fn$;

-- 4.8 批次导入（幂等 + 指纹冲突 409 + 批次内计数对账 + 空批次拒绝 + 受控枚举清洗；整批原子）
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
  v_fixture text := left(btrim(coalesce(v_b->>'fixtureId', '')), 80);
  v_fingerprint text := btrim(coalesce(v_b->>'fingerprint', ''));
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
  v_batch_leads integer;
  v_batch_orders integer;
  v_summary jsonb;
  v_stored_fp text;
BEGIN
  IF v_batch_id !~ '^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$' THEN
    PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
  END IF;
  IF v_fingerprint !~ '^[a-f0-9]{64}$' THEN
    PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
  END IF;
  IF jsonb_typeof(v_leads) <> 'array' THEN
    PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('crm_pool_batch:' || v_batch_id));
  SELECT to_jsonb(l) - 'seq' INTO v_log FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'rollback_batch' AND l.batch_id = v_batch_id LIMIT 1;
  IF v_log IS NOT NULL THEN
    PERFORM crm_pool_private.crm_fail('BATCH_ROLLED_BACK');
  END IF;
  SELECT to_jsonb(l) - 'seq' INTO v_log FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'import_batch' AND l.batch_id = v_batch_id LIMIT 1;
  IF v_log IS NOT NULL THEN
    v_stored_fp := coalesce(v_log->'detail'->>'fingerprint', '');
    IF v_stored_fp = '' OR v_stored_fp <> v_fingerprint THEN
      PERFORM crm_pool_private.crm_fail('BATCH_CONFLICT');
    END IF;
    SELECT count(*) INTO v_batch_leads FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch_id;
    SELECT count(*) INTO v_batch_orders FROM crm_pool_private.crm_lead_orders o
      WHERE o.import_batch_id = v_batch_id OR o.lead_id IN (SELECT l.id FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch_id);
    v_summary := jsonb_build_object(
      'leads', coalesce((v_log->'detail'->>'leads')::integer, 0),
      'orders', coalesce((v_log->'detail'->>'orders')::integer, 0),
      'source', coalesce(v_log->'detail'->>'source', ''),
      'fixtureId', coalesce(v_log->'detail'->>'fixtureId', '')
    );
    RETURN jsonb_build_object(
      'idempotent', true, 'insertedLeads', 0, 'insertedOrders', 0, 'batchId', v_batch_id,
      'summary', v_summary, 'fingerprint', v_stored_fp,
      'batchCounts', jsonb_build_object('leads', v_batch_leads, 'orders', v_batch_orders)
    );
  END IF;
  IF jsonb_array_length(v_leads) = 0 THEN
    PERFORM crm_pool_private.crm_fail('EMPTY_IMPORT_BATCH');
  END IF;
  IF jsonb_array_length(v_leads) > 2000 THEN
    PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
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
    SELECT coalesce(jsonb_agg(DISTINCT crm_pool_private.sanitize_ticket(o->>'ticket_type')), '[]'::jsonb)
      INTO v_tickets FROM jsonb_array_elements(v_orders) o
      WHERE crm_pool_private.sanitize_ticket(o->>'ticket_type') <> '';
    INSERT INTO crm_pool_private.crm_leads (
      id, phone, phone_masked, name, name_masked, source_channel, pool_status, owner_id, owner_name, department,
      order_count, last_visit_at, ticket_types, import_batch_id, is_synthetic, created_at, updated_at
    ) VALUES (
      v_lead_id, v_phone, v_phone_masked, v_name, v_name_masked,
      coalesce(nullif(crm_pool_private.sanitize_source(v_lead->>'source_channel'), ''), nullif(crm_pool_private.sanitize_source(v_source), ''), '其他'),
      'pool', '', '', '', jsonb_array_length(v_orders), v_visit, v_tickets, v_batch_id, true, v_now, v_now
    );
    v_i := v_i + 1;
    FOR v_order IN SELECT value FROM jsonb_array_elements(v_orders) LOOP
      IF btrim(coalesce(v_order->>'order_no', '')) = '' OR btrim(coalesce(v_order->>'dedupe_key', '')) = '' THEN
        PERFORM crm_pool_private.crm_fail('INVALID_BATCH');
      END IF;
      INSERT INTO crm_pool_private.crm_lead_orders (
        id, lead_id, phone, order_no, dedupe_key, ticket_type, consumed_at, redeemed_at, source, import_batch_id, created_at
      ) VALUES (
        crm_pool_private.new_id('cpo'), v_lead_id, v_phone,
        left(btrim(coalesce(v_order->>'order_no', '')), 80),
        left(btrim(coalesce(v_order->>'dedupe_key', '')), 120),
        crm_pool_private.sanitize_ticket(v_order->>'ticket_type'),
        nullif(btrim(coalesce(v_order->>'consumed_at', '')), '')::timestamptz,
        nullif(btrim(coalesce(v_order->>'redeemed_at', '')), '')::timestamptz,
        crm_pool_private.sanitize_source(v_order->>'source'),
        v_batch_id, v_now
      );
      v_o := v_o + 1;
    END LOOP;
  END LOOP;

  v_summary := jsonb_build_object('leads', v_i, 'orders', v_o, 'source', v_source, 'fixtureId', v_fixture);
  INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, actor_id, actor_name, batch_id, detail, created_at)
  VALUES (
    crm_pool_private.new_id('cplog'), '', 'import_batch', v_actor, v_actor_name, v_batch_id,
    v_summary || jsonb_build_object('fingerprint', v_fingerprint), v_now
  );
  -- N3：纯事务内批次级对账——仅统计本批次归属记录（import_batch_id），绝不跨快照做全表差值
  SELECT count(*) INTO v_batch_leads FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch_id;
  SELECT count(*) INTO v_batch_orders FROM crm_pool_private.crm_lead_orders o
    WHERE o.import_batch_id = v_batch_id OR o.lead_id IN (SELECT l.id FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch_id);
  RETURN jsonb_build_object(
    'idempotent', false, 'insertedLeads', v_i, 'insertedOrders', v_o, 'batchId', v_batch_id,
    'summary', v_summary, 'fingerprint', v_fingerprint,
    'batchCounts', jsonb_build_object('leads', v_batch_leads, 'orders', v_batch_orders)
  );
END
$fn$;

-- 4.9 导入上下文（N7：按本次批次候选手机号/订单去重键做精准定向查询；绝不整表拉取历史主档/订单/日志）
CREATE OR REPLACE FUNCTION public.crm_pool_import_context(p_phones text[] DEFAULT NULL, p_order_keys text[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_phones text[] := coalesce(p_phones, ARRAY[]::text[]);
  v_keys text[] := coalesce(p_order_keys, ARRAY[]::text[]);
  v_result jsonb;
BEGIN
  SELECT jsonb_build_object(
    'phones', coalesce((
      SELECT jsonb_agg(l.phone ORDER BY l.phone) FROM crm_pool_private.crm_leads l
      WHERE l.phone = ANY(v_phones)
    ), '[]'::jsonb),
    'orderKeys', coalesce((
      SELECT jsonb_agg(o.dedupe_key ORDER BY o.dedupe_key) FROM crm_pool_private.crm_lead_orders o
      WHERE o.dedupe_key = ANY(v_keys)
    ), '[]'::jsonb),
    'counts', jsonb_build_object(
      'leads', (SELECT count(*) FROM crm_pool_private.crm_leads),
      'orders', (SELECT count(*) FROM crm_pool_private.crm_lead_orders)
    ),
    'batches', coalesce((
      SELECT jsonb_agg(to_jsonb(b) - 'seq' ORDER BY b.created_at DESC)
      FROM (
        SELECT seq, batch_id, action, actor_name, detail, created_at
        FROM crm_pool_private.crm_lead_pool_logs
        WHERE action IN ('import_batch', 'rollback_batch')
        ORDER BY created_at DESC LIMIT 100
      ) b
    ), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END
$fn$;

-- 4.10 按 import_batch_id 一键回滚（B1：先按固定顺序锁定整批客户行，再在锁内复查状态/跟进/所有非 import_batch 日志）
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
  v_lock record;
  v_leads integer;
  v_orders integer;
  v_expected_leads integer;
  v_expected_orders integer;
  v_leads_before integer;
  v_orders_before integer;
  v_leads_after integer;
  v_orders_after integer;
  v_summary jsonb;
BEGIN
  IF v_batch = '' THEN
    PERFORM crm_pool_private.crm_fail('BATCH_NOT_FOUND');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('crm_pool_batch:' || v_batch));
  SELECT to_jsonb(l) - 'seq' INTO v_import FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'import_batch' AND l.batch_id = v_batch LIMIT 1;
  IF v_import IS NULL THEN
    PERFORM crm_pool_private.crm_fail('BATCH_NOT_FOUND');
  END IF;
  v_summary := jsonb_build_object(
    'leads', coalesce((v_import->'detail'->>'leads')::integer, 0),
    'orders', coalesce((v_import->'detail'->>'orders')::integer, 0),
    'source', coalesce(v_import->'detail'->>'source', ''),
    'fixtureId', coalesce(v_import->'detail'->>'fixtureId', '')
  );
  SELECT to_jsonb(l) - 'seq' INTO v_rolled FROM crm_pool_private.crm_lead_pool_logs l WHERE l.action = 'rollback_batch' AND l.batch_id = v_batch LIMIT 1;
  IF v_rolled IS NOT NULL THEN
    SELECT count(*) INTO v_leads_before FROM crm_pool_private.crm_leads;
    SELECT count(*) INTO v_orders_before FROM crm_pool_private.crm_lead_orders;
    RETURN jsonb_build_object(
      'idempotent', true, 'alreadyRolledBack', true, 'removedLeads', 0, 'removedOrders', 0, 'batchId', v_batch,
      'summary', v_summary,
      'tableCounts', jsonb_build_object('leadsBefore', v_leads_before, 'ordersBefore', v_orders_before, 'leadsAfter', v_leads_before, 'ordersAfter', v_orders_before)
    );
  END IF;
  -- 统一加锁顺序：先锁同批全部客户行（ORDER BY id FOR UPDATE），再复查状态与历史日志
  FOR v_lock IN
    SELECT l.id FROM crm_pool_private.crm_leads l WHERE l.import_batch_id = v_batch ORDER BY l.id FOR UPDATE
  LOOP
    NULL;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM crm_pool_private.crm_leads l
    WHERE l.import_batch_id = v_batch AND (
      l.pool_status <> 'pool'
      OR EXISTS (SELECT 1 FROM crm_pool_private.crm_lead_followups f WHERE f.lead_id = l.id)
      OR EXISTS (SELECT 1 FROM crm_pool_private.crm_lead_pool_logs lg WHERE lg.lead_id = l.id AND lg.action <> 'import_batch')
    )
  ) THEN
    PERFORM crm_pool_private.crm_fail('ROLLBACK_BLOCKED');
  END IF;
  SELECT count(*) INTO v_leads_before FROM crm_pool_private.crm_leads;
  SELECT count(*) INTO v_orders_before FROM crm_pool_private.crm_lead_orders;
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
  SELECT count(*) INTO v_leads_after FROM crm_pool_private.crm_leads;
  SELECT count(*) INTO v_orders_after FROM crm_pool_private.crm_lead_orders;
  RETURN jsonb_build_object(
    'idempotent', false, 'alreadyRolledBack', false, 'removedLeads', v_leads, 'removedOrders', v_orders, 'batchId', v_batch,
    'summary', v_summary,
    'tableCounts', jsonb_build_object('leadsBefore', v_leads_before, 'ordersBefore', v_orders_before, 'leadsAfter', v_leads_after, 'ordersAfter', v_orders_after)
  );
END
$fn$;

-- 4.11 按人一键回池（单事务原子；锁源归属人容量锁后按 id 顺序锁定其全部在库客户；无冷却；N1 行锁内复验部门授权）
CREATE OR REPLACE FUNCTION public.crm_pool_owner_return_all(
  p_owner_id text, p_actor_id text, p_actor_name text, p_note text, p_now timestamptz,
  p_allowed_departments text[] DEFAULT NULL, p_expected_lead_ids text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_owner text := btrim(coalesce(p_owner_id, ''));
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_actor_name text := btrim(coalesce(p_actor_name, p_actor_id, ''));
  v_note text := left(btrim(coalesce(p_note, '')), 500);
  v_now timestamptz := coalesce(p_now, now());
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_lock record;
  v_count integer := 0;
  v_ids jsonb := '[]'::jsonb;
BEGIN
  IF v_owner = '' OR v_actor = '' THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTOR');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('crm_pool_capacity:' || v_owner));
  -- 先按 id 顺序锁定源归属人当前在库客户，再核验前置检查时的期望清单与部门授权（N1 批量 TOCTOU）
  FOR v_lock IN
    SELECT l.id FROM crm_pool_private.crm_leads l
    WHERE l.owner_id = v_owner AND l.pool_status = 'claimed' ORDER BY l.id FOR UPDATE
  LOOP
    NULL;
  END LOOP;
  IF p_expected_lead_ids IS NOT NULL AND EXISTS (
    SELECT 1 FROM unnest(p_expected_lead_ids) AS eid
    WHERE NOT EXISTS (
      SELECT 1 FROM crm_pool_private.crm_leads l
      WHERE l.id = eid AND l.owner_id = v_owner AND l.pool_status = 'claimed'
        AND (p_allowed_departments IS NULL OR l.department = ANY(p_allowed_departments))
    )
  ) THEN
    PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
  END IF;
  FOR v_lead IN
    SELECT * FROM crm_pool_private.crm_leads l
    WHERE l.owner_id = v_owner AND l.pool_status = 'claimed' ORDER BY l.id FOR UPDATE
  LOOP
    IF p_allowed_departments IS NOT NULL AND NOT (v_lead.department = ANY(p_allowed_departments)) THEN
      PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
    END IF;
    UPDATE crm_pool_private.crm_leads SET
      pool_status = 'pool', owner_id = '', owner_name = '', department = '', claimed_at = NULL,
      first_followup_at = NULL, last_followup_at = NULL, next_followup_at = NULL,
      appointment_at = NULL, appointment_note = '', intent_level = '',
      cooldown_until = NULL, last_pool_reason = '主管回池', frozen_reason = '', unfreeze_at = NULL, updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'admin_return', v_owner, '', v_actor, v_actor_name, '主管回池', jsonb_build_object('note', v_note), v_now);
    v_count := v_count + 1;
    v_ids := v_ids || to_jsonb(v_lead.id);
  END LOOP;
  RETURN jsonb_build_object('owner_id', v_owner, 'affected', v_count, 'leadIds', v_ids, 'action', 'admin_return');
END
$fn$;

-- 4.12 按人一键转交（单事务原子；先按固定顺序获取涉及归属人容量锁，再按 id 顺序锁定源归属人全部在库客户；容量/自转/去向校验失败整批回滚；N1 行锁内复验部门授权）
CREATE OR REPLACE FUNCTION public.crm_pool_owner_transfer_all(
  p_owner_id text, p_to_owner_id text, p_to_owner_name text, p_to_owner_department text,
  p_actor_id text, p_actor_name text, p_note text, p_now timestamptz,
  p_allowed_departments text[] DEFAULT NULL, p_expected_lead_ids text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_owner text := btrim(coalesce(p_owner_id, ''));
  v_target text := btrim(coalesce(p_to_owner_id, ''));
  v_target_name text := btrim(coalesce(p_to_owner_name, p_to_owner_id, ''));
  v_target_dept text := btrim(coalesce(p_to_owner_department, ''));
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_actor_name text := btrim(coalesce(p_actor_name, p_actor_id, ''));
  v_note text := left(btrim(coalesce(p_note, '主管批量转交')), 500);
  v_now timestamptz := coalesce(p_now, now());
  v_key text;
  v_lock record;
  v_lead crm_pool_private.crm_leads%ROWTYPE;
  v_count integer := 0;
  v_target_held integer;
  v_ids jsonb := '[]'::jsonb;
BEGIN
  IF v_owner = '' OR v_actor = '' OR v_target = '' THEN
    PERFORM crm_pool_private.crm_fail('INVALID_ACTOR');
  END IF;
  -- 固定顺序获取所有涉及归属人的容量锁（防止与领取/单转交/反向批量转交互锁）
  FOR v_key IN
    SELECT DISTINCT k FROM unnest(ARRAY[v_owner, v_target]) AS k ORDER BY k
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('crm_pool_capacity:' || v_key));
  END LOOP;
  -- 先按 id 顺序锁定源归属人的全部在库客户（N1：行锁内复验经理部门授权；任一越界整批回滚）
  FOR v_lock IN
    SELECT l.id, l.department FROM crm_pool_private.crm_leads l
    WHERE l.owner_id = v_owner AND l.pool_status = 'claimed' ORDER BY l.id FOR UPDATE
  LOOP
    IF p_allowed_departments IS NOT NULL AND NOT (v_lock.department = ANY(p_allowed_departments)) THEN
      PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
    END IF;
  END LOOP;
  IF p_expected_lead_ids IS NOT NULL AND EXISTS (
    SELECT 1 FROM unnest(p_expected_lead_ids) AS eid
    WHERE NOT EXISTS (
      SELECT 1 FROM crm_pool_private.crm_leads l
      WHERE l.id = eid AND l.owner_id = v_owner AND l.pool_status = 'claimed'
        AND (p_allowed_departments IS NULL OR l.department = ANY(p_allowed_departments))
    )
  ) THEN
    PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
  END IF;
  SELECT count(*) INTO v_count FROM crm_pool_private.crm_leads l WHERE l.owner_id = v_owner AND l.pool_status = 'claimed';
  IF v_count = 0 THEN
    RETURN jsonb_build_object('from_owner_id', v_owner, 'to_owner_id', v_target, 'to_owner_name', v_target_name, 'affected', 0, 'leadIds', v_ids, 'action', 'transfer');
  END IF;
  IF v_target = v_owner THEN
    PERFORM crm_pool_private.crm_fail('TRANSFER_TO_SELF');
  END IF;
  IF v_target_dept NOT IN ('huiji', 'yongxun', 'admin') THEN
    PERFORM crm_pool_private.crm_fail('INVALID_TARGET_OWNER');
  END IF;
  IF p_allowed_departments IS NOT NULL AND NOT (v_target_dept = ANY(p_allowed_departments)) THEN
    PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
  END IF;
  SELECT count(*) INTO v_target_held FROM crm_pool_private.crm_leads l
    WHERE l.owner_id = v_target AND l.pool_status = 'claimed';
  IF v_target_held + v_count > 20 THEN
    PERFORM crm_pool_private.crm_fail('CAPACITY_LIMIT_REACHED');
  END IF;
  FOR v_lead IN
    SELECT * FROM crm_pool_private.crm_leads l
    WHERE l.owner_id = v_owner AND l.pool_status = 'claimed' ORDER BY l.id FOR UPDATE
  LOOP
    IF p_allowed_departments IS NOT NULL AND NOT (v_lead.department = ANY(p_allowed_departments)) THEN
      PERFORM crm_pool_private.crm_fail('FORBIDDEN_DEPARTMENT');
    END IF;
    UPDATE crm_pool_private.crm_leads SET
      owner_id = v_target, owner_name = coalesce(nullif(v_target_name, ''), v_target),
      department = v_target_dept, claimed_at = v_now, first_followup_at = NULL, last_followup_at = NULL,
      next_followup_at = NULL, intent_level = '', updated_at = v_now
    WHERE id = v_lead.id;
    INSERT INTO crm_pool_private.crm_lead_pool_logs (id, lead_id, action, before_owner_id, after_owner_id, actor_id, actor_name, reason, detail, created_at)
    VALUES (crm_pool_private.new_id('cplog'), v_lead.id, 'transfer', v_owner, v_target, v_actor, v_actor_name, left(v_note, 160), jsonb_build_object('note', v_note), v_now);
    v_ids := v_ids || to_jsonb(v_lead.id);
  END LOOP;
  RETURN jsonb_build_object('from_owner_id', v_owner, 'to_owner_id', v_target, 'to_owner_name', v_target_name, 'affected', v_count, 'leadIds', v_ids, 'action', 'transfer');
END
$fn$;

-- 5. 权限矩阵：先全收回，再仅授予 crm_pool_bff 对 12 个 RPC 的 EXECUTE
REVOKE ALL ON FUNCTION
  public.crm_pool_list_page(jsonb),
  public.crm_pool_detail(text, text, timestamptz, integer, integer, integer, integer),
  public.crm_pool_aggregate(jsonb),
  public.crm_pool_claim(text, text, text, text, timestamptz),
  public.crm_pool_followup(jsonb),
  public.crm_pool_action(text, jsonb, text[]),
  public.crm_pool_recycle(timestamptz, text, text[]),
  public.crm_pool_import_batch(jsonb, text, text, timestamptz),
  public.crm_pool_import_context(text[], text[]),
  public.crm_pool_rollback_batch(text, text, text, timestamptz),
  public.crm_pool_owner_return_all(text, text, text, text, timestamptz, text[], text[]),
  public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz, text[], text[])
FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;

GRANT EXECUTE ON FUNCTION
  public.crm_pool_list_page(jsonb),
  public.crm_pool_detail(text, text, timestamptz, integer, integer, integer, integer),
  public.crm_pool_aggregate(jsonb),
  public.crm_pool_claim(text, text, text, text, timestamptz),
  public.crm_pool_followup(jsonb),
  public.crm_pool_action(text, jsonb, text[]),
  public.crm_pool_recycle(timestamptz, text, text[]),
  public.crm_pool_import_batch(jsonb, text, text, timestamptz),
  public.crm_pool_import_context(text[], text[]),
  public.crm_pool_rollback_batch(text, text, text, timestamptz),
  public.crm_pool_owner_return_all(text, text, text, text, timestamptz, text[], text[]),
  public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz, text[], text[])
TO crm_pool_bff;

-- 6. 迁移内自检：权限/RLS/对象数量异常即抛错回滚整个事务
DO $verify_crm_pool_matrix$
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'crm_pool_private' AND c.relkind = 'r' AND c.relname IN ('crm_leads', 'crm_lead_orders', 'crm_lead_followups', 'crm_lead_pool_logs')) <> 4 THEN
    RAISE EXCEPTION '客户公海 4 张表未全部创建';
  END IF;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'crm\_pool\_%') <> 12 THEN
    RAISE EXCEPTION '客户公海 RPC 数量应恰好为 12 个';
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
