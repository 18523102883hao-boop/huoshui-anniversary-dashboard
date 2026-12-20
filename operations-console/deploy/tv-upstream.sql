-- 办公室实时电视大屏（Item 29 Phase 1）增量迁移：
-- 1. 仅在 assessment_private 新增 tv_devices 与 tv_celebration_events 两张私有表；
-- 2. 不触碰小程序 / CloudBase，不收回 anon 对既有源表的读取权限；
-- 3. 全部 5 个 public RPC 均为 SECURITY DEFINER SET search_path = pg_catalog，先 REVOKE ALL 再最小授权。
BEGIN;

CREATE SCHEMA IF NOT EXISTS assessment_private;
REVOKE ALL ON SCHEMA assessment_private FROM PUBLIC, anon, authenticated;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_director_reader') THEN
    CREATE ROLE assessment_director_reader NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_manager_reader') THEN
    CREATE ROLE assessment_manager_reader NOLOGIN NOINHERIT;
  END IF;
END
$roles$;

ALTER ROLE assessment_director_reader NOLOGIN NOINHERIT;
ALTER ROLE assessment_manager_reader NOLOGIN NOINHERIT;
GRANT assessment_director_reader, assessment_manager_reader TO authenticator;
GRANT USAGE ON SCHEMA public TO assessment_director_reader, assessment_manager_reader;

-- 电视设备授权表：仅存配对码与设备令牌的 SHA-256 哈希，不保存明文
CREATE TABLE IF NOT EXISTS assessment_private.tv_devices (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 80),
  token_hash text UNIQUE,
  pair_code_hash text UNIQUE,
  pair_expires_at timestamptz,
  paired_at timestamptz,
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_by text
);

CREATE INDEX IF NOT EXISTS idx_tv_devices_created_at ON assessment_private.tv_devices (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tv_devices_active_token ON assessment_private.tv_devices (token_hash) WHERE revoked_at IS NULL AND paired_at IS NOT NULL;

-- 电视喜报事件表：仅用于大屏弹窗动效与音乐触发（测试单绝不写入 wecom_deals / deals）
CREATE TABLE IF NOT EXISTS assessment_private.tv_celebration_events (
  seq bigserial PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE DEFAULT pg_catalog.gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('test', 'realtime')),
  is_test boolean NOT NULL DEFAULT false,
  dept text NOT NULL CHECK (dept IN ('泳训部', '会籍部', '定金')),
  staff_name text NOT NULL CHECK (length(btrim(staff_name)) BETWEEN 1 AND 60),
  product_name text NOT NULL CHECK (length(btrim(product_name)) BETWEEN 1 AND 120),
  category text NOT NULL CHECK (category IN ('会籍卡', '泳训课', '健身', '定金')),
  deal_type text NOT NULL CHECK (deal_type IN ('new', 'renewal')),
  attribute text NOT NULL CHECK (attribute IN ('新客', '老客', '测试单')),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  media_type text CHECK (media_type IS NULL OR media_type IN ('image', 'gif', 'video')),
  media_url text CHECK (media_url IS NULL OR length(media_url) <= 500),
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE assessment_private.tv_celebration_events ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
ALTER TABLE assessment_private.tv_celebration_events ADD COLUMN IF NOT EXISTS report_staff_id text;

CREATE INDEX IF NOT EXISTS idx_tv_celebration_events_created_at ON assessment_private.tv_celebration_events (created_at DESC);

REVOKE ALL ON TABLE assessment_private.tv_devices, assessment_private.tv_celebration_events
  FROM PUBLIC, anon, authenticated, assessment_director_reader, assessment_manager_reader;

-- 1. 设备管理 RPC（仅总监 assessment_director_reader 可执行）
CREATE OR REPLACE FUNCTION public.assessment_tv_manage_devices(
  p_action text,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_label text;
  v_pair_code_hash text;
  v_pair_expires_at timestamptz;
  v_created_by text;
  v_id uuid;
  v_revoked_by text;
  v_row assessment_private.tv_devices%ROWTYPE;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('list', 'create', 'revoke') THEN
    RAISE EXCEPTION 'Invalid tv device action' USING ERRCODE = '22023';
  END IF;

  IF p_action = 'list' THEN
    RETURN jsonb_build_object(
      'devices', coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', d.id,
            'label', d.label,
            'paired_at', d.paired_at,
            'pair_expires_at', d.pair_expires_at,
            'created_at', d.created_at,
            'last_seen_at', d.last_seen_at,
            'revoked_at', d.revoked_at,
            'status', CASE
              WHEN d.revoked_at IS NOT NULL THEN 'revoked'
              WHEN d.paired_at IS NOT NULL THEN 'paired'
              WHEN d.pair_expires_at IS NOT NULL AND d.pair_expires_at <= now() THEN 'expired'
              ELSE 'pending'
            END
          )
          ORDER BY d.created_at DESC
        )
        FROM assessment_private.tv_devices d
      ), '[]'::jsonb)
    );
  END IF;

  IF p_action = 'create' THEN
    v_label := btrim(coalesce(v_payload->>'label', ''));
    v_pair_code_hash := btrim(coalesce(v_payload->>'pair_code_hash', ''));
    v_created_by := btrim(coalesce(v_payload->>'created_by', ''));
    IF length(v_label) < 1 OR length(v_label) > 80 THEN
      RAISE EXCEPTION 'Invalid tv device label' USING ERRCODE = '22023';
    END IF;
    IF v_pair_code_hash !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Invalid pair code hash' USING ERRCODE = '22023';
    END IF;
    IF length(v_created_by) < 1 OR length(v_created_by) > 80 THEN
      RAISE EXCEPTION 'Invalid created_by' USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_pair_expires_at := (v_payload->>'pair_expires_at')::timestamptz;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Invalid pair_expires_at' USING ERRCODE = '22023';
    END;
    IF v_pair_expires_at IS NULL OR v_pair_expires_at <= now() THEN
      RAISE EXCEPTION 'pair_expires_at must be in the future' USING ERRCODE = '22023';
    END IF;

    INSERT INTO assessment_private.tv_devices (label, pair_code_hash, pair_expires_at, created_by)
    VALUES (v_label, v_pair_code_hash, v_pair_expires_at, v_created_by)
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
      'device', jsonb_build_object(
        'id', v_row.id,
        'label', v_row.label,
        'paired_at', v_row.paired_at,
        'pair_expires_at', v_row.pair_expires_at,
        'created_at', v_row.created_at,
        'last_seen_at', v_row.last_seen_at,
        'revoked_at', v_row.revoked_at,
        'status', 'pending'
      )
    );
  END IF;

  -- revoke
  BEGIN
    v_id := (v_payload->>'id')::uuid;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Invalid tv device id' USING ERRCODE = '22023';
  END;
  v_revoked_by := btrim(coalesce(v_payload->>'revoked_by', ''));
  IF v_id IS NULL OR length(v_revoked_by) < 1 OR length(v_revoked_by) > 80 THEN
    RAISE EXCEPTION 'Invalid revoke payload' USING ERRCODE = '22023';
  END IF;

  UPDATE assessment_private.tv_devices
  SET
    revoked_at = coalesce(revoked_at, now()),
    revoked_by = coalesce(revoked_by, v_revoked_by),
    pair_code_hash = NULL
  WHERE id = v_id
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TV device not found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'device', jsonb_build_object(
      'id', v_row.id,
      'label', v_row.label,
      'paired_at', v_row.paired_at,
      'pair_expires_at', v_row.pair_expires_at,
      'created_at', v_row.created_at,
      'last_seen_at', v_row.last_seen_at,
      'revoked_at', v_row.revoked_at,
      'status', 'revoked'
    )
  );
END
$fn$;

-- 2. 一次性核销配对码 RPC（仅 assessment_manager_reader 可执行）
CREATE OR REPLACE FUNCTION public.assessment_tv_redeem_pair(
  p_pair_code_hash text,
  p_new_token_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_row assessment_private.tv_devices%ROWTYPE;
BEGIN
  IF p_pair_code_hash IS NULL OR p_pair_code_hash !~ '^[0-9a-f]{64}$' OR
     p_new_token_hash IS NULL OR p_new_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid pair redeem payload' USING ERRCODE = '22023';
  END IF;

  UPDATE assessment_private.tv_devices
  SET
    token_hash = p_new_token_hash,
    paired_at = now(),
    last_seen_at = now(),
    pair_code_hash = NULL
  WHERE pair_code_hash = p_pair_code_hash
    AND revoked_at IS NULL
    AND paired_at IS NULL
    AND pair_expires_at > now()
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pair code invalid or expired' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'label', v_row.label,
    'paired_at', v_row.paired_at
  );
END
$fn$;

-- 3. 设备令牌实时校验 RPC（仅 assessment_manager_reader 可执行）
CREATE OR REPLACE FUNCTION public.assessment_tv_verify_device(
  p_token_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_row assessment_private.tv_devices%ROWTYPE;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('valid', false);
  END IF;

  SELECT * INTO v_row
  FROM assessment_private.tv_devices
  WHERE token_hash = p_token_hash
    AND revoked_at IS NULL
    AND paired_at IS NOT NULL
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false);
  END IF;

  IF v_row.last_seen_at IS NULL OR v_row.last_seen_at < now() - interval '60 seconds' THEN
    UPDATE assessment_private.tv_devices
    SET last_seen_at = now()
    WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'valid', true,
    'id', v_row.id,
    'label', v_row.label,
    'last_seen_at', v_row.last_seen_at
  );
END
$fn$;

-- 4. 发射隔离测试喜报 RPC（授权总监与经理角色，绝不写入 wecom_deals / deals）
CREATE OR REPLACE FUNCTION public.assessment_tv_emit_test_event(
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_dept text := btrim(coalesce(v_payload->>'dept', ''));
  v_staff_name text := btrim(coalesce(v_payload->>'staff_name', ''));
  v_product_name text := btrim(coalesce(v_payload->>'product_name', ''));
  v_category text := btrim(coalesce(v_payload->>'category', ''));
  v_deal_type text := btrim(coalesce(v_payload->>'deal_type', 'new'));
  v_created_by text := btrim(coalesce(v_payload->>'created_by', ''));
  v_media_type text := nullif(btrim(coalesce(v_payload->>'media_type', '')), '');
  v_media_url text := nullif(btrim(coalesce(v_payload->>'media_url', '')), '');
  v_amount numeric(12,2);
  v_row assessment_private.tv_celebration_events%ROWTYPE;
BEGIN
  IF v_dept NOT IN ('泳训部', '会籍部', '定金') THEN
    RAISE EXCEPTION 'Invalid dept' USING ERRCODE = '22023';
  END IF;
  IF length(v_staff_name) < 1 OR length(v_staff_name) > 60 THEN
    RAISE EXCEPTION 'Invalid staff_name' USING ERRCODE = '22023';
  END IF;
  IF length(v_product_name) < 1 OR length(v_product_name) > 120 THEN
    RAISE EXCEPTION 'Invalid product_name' USING ERRCODE = '22023';
  END IF;
  IF v_category NOT IN ('会籍卡', '泳训课', '健身', '定金') THEN
    RAISE EXCEPTION 'Invalid category' USING ERRCODE = '22023';
  END IF;
  IF v_deal_type NOT IN ('new', 'renewal') THEN
    RAISE EXCEPTION 'Invalid deal_type' USING ERRCODE = '22023';
  END IF;
  IF length(v_created_by) < 1 OR length(v_created_by) > 80 THEN
    RAISE EXCEPTION 'Invalid created_by' USING ERRCODE = '22023';
  END IF;
  IF v_media_type IS NOT NULL AND v_media_type NOT IN ('image', 'gif', 'video') THEN
    RAISE EXCEPTION 'Invalid media_type' USING ERRCODE = '22023';
  END IF;
  IF v_media_url IS NOT NULL AND length(v_media_url) > 500 THEN
    RAISE EXCEPTION 'Invalid media_url' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_amount := round((v_payload->>'amount')::numeric, 2);
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Invalid amount' USING ERRCODE = '22023';
  END;
  IF v_amount IS NULL OR v_amount <= 0 OR v_amount > 9999999.99 THEN
    RAISE EXCEPTION 'Amount must be positive' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(290029);
  INSERT INTO assessment_private.tv_celebration_events (
    source, is_test, dept, staff_name, product_name, category, deal_type,
    attribute, amount, media_type, media_url, created_by
  )
  VALUES (
    'test', true, v_dept, v_staff_name, v_product_name, v_category, v_deal_type,
    '测试单', v_amount, v_media_type, v_media_url, v_created_by
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'seq', v_row.seq,
    'event_id', v_row.event_id,
    'created_at', v_row.created_at
  );
END
$fn$;

-- 5. 电视大屏经理口径快照：内部共用实现 + 兼容旧入口 + 首次快照最近窗口入口
CREATE OR REPLACE FUNCTION assessment_private.tv_snapshot(
  p_after_seq bigint,
  p_since timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_snap jsonb;
  v_after bigint := greatest(0::bigint, coalesce(p_after_seq, 0::bigint));
  v_latest_seq bigint;
  v_events jsonb;
  v_meta jsonb;
  v_policy jsonb;
BEGIN
  -- 强制仅取经理当月实时口径，绝不触碰总监 140% 目标
  v_snap := assessment_private.snapshot('manager', 'month', 'month');

  -- 剥除内部审计字段（anomalies / daily_variance / merged_accounts 等），仅保留基础同步元数据
  v_meta := CASE
    WHEN v_snap->'meta' IS NULL OR jsonb_typeof(v_snap->'meta') <> 'object' THEN NULL
    ELSE jsonb_build_object(
      'synced_at', v_snap->'meta'->>'synced_at',
      'range_start', v_snap->'meta'->>'range_start',
      'range_end', v_snap->'meta'->>'range_end'
    )
  END;

  v_policy := coalesce(v_snap->'policy', '{}'::jsonb) || jsonb_build_object(
    'tvTarget', jsonb_build_object(
      'deptBaseline', '123100',
      'totalBaseline', '246200',
      'sprintTier', 140,
      'sprintDeptTarget', '172340',
      'sprintTotalTarget', '344680',
      'tiers', jsonb_build_array(100, 110, 120, 130, 140)
    )
  );

  SELECT coalesce(max(seq), 0)::bigint INTO v_latest_seq
  FROM assessment_private.tv_celebration_events;

  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'seq', e.seq,
      'event_id', e.event_id,
      'source', e.source,
      'is_test', e.is_test,
      'dept', e.dept,
      'staff_name', e.staff_name,
      'product_name', e.product_name,
      'category', e.category,
      'deal_type', e.deal_type,
      'attribute', e.attribute,
      'amount', e.amount::text,
      'media_type', e.media_type,
      'media_url', e.media_url,
      'created_at', e.created_at
    )
    ORDER BY e.seq ASC
  ), '[]'::jsonb)
  INTO v_events
  FROM (
    SELECT *
    FROM assessment_private.tv_celebration_events
    WHERE seq > v_after
      AND (p_since IS NULL OR created_at >= p_since)
      AND revoked_at IS NULL AND (is_test OR report_staff_id IS NULL OR EXISTS (
        SELECT FROM assessment_private.staff_scope m WHERE m.scope = 'manager' AND m.staff_id = report_staff_id
      ))
    ORDER BY seq ASC
    LIMIT 20
  ) e;

  RETURN jsonb_build_object(
    'scope', 'manager',
    'today', v_snap->'today',
    'staff', coalesce(v_snap->'staff', '[]'::jsonb),
    'deals', coalesce(v_snap->'deals', '[]'::jsonb),
    'targets', coalesce(v_snap->'targets', '[]'::jsonb),
    'logs', coalesce(v_snap->'logs', '[]'::jsonb),
    'yesterdayLogs', coalesce(v_snap->'yesterdayLogs', '[]'::jsonb),
    'meta', v_meta,
    'policy', v_policy,
    'tv', jsonb_build_object(
      'latest_seq', v_latest_seq,
      'events', v_events,
      'revoked_event_ids', coalesce((
        SELECT jsonb_agg(r.event_id) FROM (
          SELECT event_id FROM assessment_private.tv_celebration_events
          WHERE revoked_at > statement_timestamp() - interval '1 hour'
          ORDER BY revoked_at DESC LIMIT 200
        ) r
      ), '[]'::jsonb)
    )
  );
END
$fn$;

-- 5a. 兼容旧客户端：保留 assessment_tv_snapshot(bigint) 签名与按 seq 增量语义
CREATE OR REPLACE FUNCTION public.assessment_tv_snapshot(
  p_after_seq bigint DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
BEGIN
  RETURN assessment_private.tv_snapshot(
    greatest(0::bigint, coalesce(p_after_seq, 0::bigint)),
    NULL::timestamptz
  );
END
$fn$;

-- 5b. 首次快照入口：仅回放最近 5 分钟内（或调用方指定的更窄窗口）可见事件，绝不回放历史旧单
CREATE OR REPLACE FUNCTION public.assessment_tv_snapshot_recent(
  p_after_seq bigint DEFAULT 0,
  p_since timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz := statement_timestamp();
  v_floor timestamptz := v_now - interval '5 minutes';
  v_since timestamptz;
BEGIN
  -- 客户端时钟超前或落后越界时一律回落到服务端 5 分钟窗口，避免浏览器时钟偏差吞事件。
  IF p_since IS NULL OR p_since > v_now OR p_since < v_floor THEN
    v_since := v_floor;
  ELSE
    v_since := p_since;
  END IF;
  RETURN assessment_private.tv_snapshot(
    greatest(0::bigint, coalesce(p_after_seq, 0::bigint)),
    v_since
  );
END
$fn$;

-- 最小权限矩阵：先全部回收，再按角色精确授权
REVOKE ALL ON FUNCTION
  public.assessment_tv_manage_devices(text, jsonb),
  public.assessment_tv_redeem_pair(text, text),
  public.assessment_tv_verify_device(text),
  public.assessment_tv_emit_test_event(jsonb),
  public.assessment_tv_snapshot(bigint),
  public.assessment_tv_snapshot_recent(bigint, timestamptz),
  assessment_private.tv_snapshot(bigint, timestamptz)
FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader;

GRANT EXECUTE ON FUNCTION public.assessment_tv_manage_devices(text, jsonb) TO assessment_director_reader;
GRANT EXECUTE ON FUNCTION public.assessment_tv_redeem_pair(text, text) TO assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_tv_verify_device(text) TO assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_tv_emit_test_event(jsonb) TO assessment_director_reader, assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_tv_snapshot(bigint) TO assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_tv_snapshot_recent(bigint, timestamptz) TO assessment_manager_reader;

-- 迁移期权限矩阵自检断言：任何越权立即回滚
DO $verify_tv_matrix$
BEGIN
  IF has_table_privilege('anon', 'assessment_private.tv_devices', 'SELECT') OR
     has_table_privilege('authenticated', 'assessment_private.tv_devices', 'SELECT') OR
     has_table_privilege('assessment_director_reader', 'assessment_private.tv_devices', 'SELECT') OR
     has_table_privilege('assessment_manager_reader', 'assessment_private.tv_devices', 'SELECT') OR
     has_table_privilege('anon', 'assessment_private.tv_celebration_events', 'SELECT') OR
     has_table_privilege('authenticated', 'assessment_private.tv_celebration_events', 'SELECT') OR
     has_table_privilege('assessment_director_reader', 'assessment_private.tv_celebration_events', 'SELECT') OR
     has_table_privilege('assessment_manager_reader', 'assessment_private.tv_celebration_events', 'SELECT') THEN
    RAISE EXCEPTION 'Invalid TV private table privilege matrix';
  END IF;

  IF has_function_privilege('anon', 'public.assessment_tv_manage_devices(text,jsonb)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_tv_manage_devices(text,jsonb)', 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', 'public.assessment_tv_manage_devices(text,jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_tv_manage_devices(text,jsonb)', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_tv_redeem_pair(text,text)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_tv_redeem_pair(text,text)', 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', 'public.assessment_tv_redeem_pair(text,text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_tv_redeem_pair(text,text)', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_tv_verify_device(text)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_tv_verify_device(text)', 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', 'public.assessment_tv_verify_device(text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_tv_verify_device(text)', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_tv_emit_test_event(jsonb)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_tv_emit_test_event(jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_tv_emit_test_event(jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_tv_emit_test_event(jsonb)', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_tv_snapshot(bigint)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_tv_snapshot(bigint)', 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', 'public.assessment_tv_snapshot(bigint)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_tv_snapshot(bigint)', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_tv_snapshot_recent(bigint,timestamptz)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_tv_snapshot_recent(bigint,timestamptz)', 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', 'public.assessment_tv_snapshot_recent(bigint,timestamptz)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_tv_snapshot_recent(bigint,timestamptz)', 'EXECUTE') OR
     has_function_privilege('anon', 'assessment_private.tv_snapshot(bigint,timestamptz)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'assessment_private.tv_snapshot(bigint,timestamptz)', 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', 'assessment_private.tv_snapshot(bigint,timestamptz)', 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', 'assessment_private.tv_snapshot(bigint,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Invalid TV RPC permission matrix';
  END IF;
END
$verify_tv_matrix$;

NOTIFY pgrst, 'reload schema';
COMMIT;
