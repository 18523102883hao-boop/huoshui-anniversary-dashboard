
-- S4 经营参谋（Sales 28 总监专属）最小权限迁移 + 任务确认入草稿幂等防重
-- 归属：经营仓 operations-console（仅新增受限对象与幂等能力；不修改既有业务表/业绩/电视/报单函数体）
-- 执行前请先备份；回退见 operations-console/deploy/s4-advisor-rollback.sql
-- 幂等：可重复执行；不做破坏性 DDL；不放开 any 表直读/直写权限。

CREATE SCHEMA IF NOT EXISTS assessment_private;
REVOKE ALL ON SCHEMA assessment_private FROM PUBLIC, anon, authenticated;

DO $s4_roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_advisor_bridge') THEN
    CREATE ROLE assessment_advisor_bridge NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_director_reader') THEN
    CREATE ROLE assessment_director_reader NOLOGIN NOINHERIT;
  END IF;
END
$s4_roles$;

ALTER ROLE assessment_advisor_bridge NOLOGIN NOINHERIT;
ALTER ROLE assessment_director_reader NOLOGIN NOINHERIT;
GRANT assessment_advisor_bridge TO authenticator;
GRANT USAGE ON SCHEMA public TO assessment_advisor_bridge;

-- 1. 受限简报存取（承接既有周一 09:00 周复盘 / 周二至周日 08:30 晨报产出，保留聊天输出）
CREATE TABLE IF NOT EXISTS assessment_private.advisor_briefs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  brief_kind text NOT NULL CHECK (brief_kind IN ('morning', 'weekly')),
  run_key text NOT NULL UNIQUE CHECK (length(run_key) BETWEEN 6 AND 160),
  automation_id text NOT NULL CHECK (length(automation_id) BETWEEN 4 AND 80),
  headline text NOT NULL CHECK (length(headline) BETWEEN 2 AND 220),
  bullets jsonb NOT NULL CHECK (jsonb_typeof(bullets) = 'array' AND jsonb_array_length(bullets) BETWEEN 1 AND 8),
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence_refs) = 'array' AND jsonb_array_length(evidence_refs) <= 30),
  preview_actions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(preview_actions) = 'array' AND jsonb_array_length(preview_actions) <= 5),
  snapshot_ref jsonb NOT NULL CHECK (
    jsonb_typeof(snapshot_ref) = 'object' AND
    jsonb_typeof(snapshot_ref->'isGreen') = 'boolean' AND
    (snapshot_ref->>'overallStatus') IN ('正常', '需核对', '待补数') AND
    (snapshot_ref->>'asOfDate') ~ '^\d{4}-\d{2}-\d{2}$' AND
    ((snapshot_ref->>'isGreen')::boolean = ((snapshot_ref->>'overallStatus') = '正常'))
  ),
  generated_at timestamptz NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT advisor_brief_snapshot_green_consistency CHECK (((snapshot_ref->>'isGreen')::boolean = ((snapshot_ref->>'overallStatus') = '正常')))
);

-- 2. 页面追问异步队列（仅存脱敏问题/上下文/脱敏事实包与结构化答复；严禁自动入正式任务）
CREATE TABLE IF NOT EXISTS assessment_private.advisor_jobs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  actor_id text NOT NULL CHECK (length(btrim(actor_id)) BETWEEN 1 AND 80),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9:_.-]{8,120}$'),
  context_hash text NOT NULL CHECK (context_hash ~ '^[0-9a-f]{64}$'),
  question text NOT NULL CHECK (length(question) BETWEEN 2 AND 500),
  context jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(context) = 'object'),
  snapshot_ref jsonb NOT NULL CHECK (
    jsonb_typeof(snapshot_ref) = 'object' AND
    jsonb_typeof(snapshot_ref->'isGreen') = 'boolean' AND
    (snapshot_ref->>'overallStatus') IN ('正常', '需核对', '待补数') AND
    ((snapshot_ref->>'isGreen')::boolean = ((snapshot_ref->>'overallStatus') = '正常'))
  ),
  fact_pack jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'leased', 'running', 'succeeded', 'failed', 'timed_out', 'canceled')),
  attempt integer NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 5),
  max_attempts integer NOT NULL DEFAULT 2 CHECK (max_attempts BETWEEN 1 AND 5),
  leased_by text,
  lease_until timestamptz,
  expires_at timestamptz NOT NULL,
  answer text CHECK (answer IS NULL OR length(answer) <= 2000),
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence_refs) = 'array' AND jsonb_array_length(evidence_refs) <= 30),
  preview_actions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(preview_actions) = 'array' AND jsonb_array_length(preview_actions) <= 5),
  error text CHECK (error IS NULL OR length(error) <= 200),
  error_code text CHECK (error_code IS NULL OR length(error_code) <= 60),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT advisor_jobs_actor_idem_key UNIQUE (actor_id, idempotency_key),
  CONSTRAINT advisor_job_snapshot_green_consistency CHECK (((snapshot_ref->>'isGreen')::boolean = ((snapshot_ref->>'overallStatus') = '正常')))
);

CREATE INDEX IF NOT EXISTS idx_advisor_jobs_queue ON assessment_private.advisor_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS idx_advisor_jobs_actor ON assessment_private.advisor_jobs (actor_id, created_at DESC);

-- 3. 回访效果对照（确定性前后快照观察，仅标对照不推断因果）
CREATE TABLE IF NOT EXISTS assessment_private.advisor_effect_observations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  task_id text NOT NULL CHECK (length(btrim(task_id)) BETWEEN 4 AND 80),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  department text NOT NULL DEFAULT '跨部门' CHECK (length(department) <= 40),
  issued_date date NOT NULL,
  window_days integer NOT NULL DEFAULT 7 CHECK (window_days BETWEEN 1 AND 90),
  before_amount_cents bigint NOT NULL CHECK (before_amount_cents >= 0),
  before_count integer NOT NULL DEFAULT 0 CHECK (before_count >= 0),
  after_amount_cents bigint NOT NULL CHECK (after_amount_cents >= 0),
  after_count integer NOT NULL DEFAULT 0 CHECK (after_count >= 0),
  evidence_ref jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT advisor_effect_unique_observation UNIQUE (task_id, issued_date)
);

ALTER TABLE assessment_private.advisor_briefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE assessment_private.advisor_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE assessment_private.advisor_effect_observations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE assessment_private.advisor_briefs, assessment_private.advisor_jobs, assessment_private.advisor_effect_observations
  FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader, assessment_task_ingester, assessment_advisor_bridge;

-- 4. 总监只读简报与回访对照
CREATE OR REPLACE FUNCTION public.assessment_director_advisor_brief_latest(p_kind text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_kind text := btrim(coalesce(p_kind, ''));
  v_brief jsonb;
  v_effects jsonb;
BEGIN
  IF v_kind NOT IN ('morning', 'weekly') THEN
    RAISE EXCEPTION '简报类型仅支持 morning 或 weekly' USING ERRCODE = '22023';
  END IF;
  SELECT jsonb_build_object(
    'id', b.id,
    'briefKind', b.brief_kind,
    'runKey', b.run_key,
    'automationId', b.automation_id,
    'headline', b.headline,
    'bullets', b.bullets,
    'evidenceRefs', b.evidence_refs,
    'previewActions', b.preview_actions,
    'previewMode', 'read_only',
    'snapshotRef', b.snapshot_ref,
    'needsVerification', NOT (b.snapshot_ref->>'isGreen')::boolean,
    'isGreen', (b.snapshot_ref->>'isGreen')::boolean,
    'overallStatus', b.snapshot_ref->>'overallStatus',
    'storedAt', b.stored_at
  ) INTO v_brief
  FROM assessment_private.advisor_briefs b
  WHERE b.brief_kind = v_kind
  ORDER BY b.generated_at DESC, b.stored_at DESC
  LIMIT 1;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id,
    'taskId', e.task_id,
    'title', e.title,
    'department', e.department,
    'issuedDate', e.issued_date,
    'windowDays', e.window_days,
    'beforeAmountCents', e.before_amount_cents,
    'beforeCount', e.before_count,
    'afterAmountCents', e.after_amount_cents,
    'afterCount', e.after_count,
    'evidenceRef', e.evidence_ref
  ) ORDER BY e.issued_date DESC, e.created_at DESC), '[]'::jsonb)
  INTO v_effects
  FROM (
    SELECT * FROM assessment_private.advisor_effect_observations ORDER BY issued_date DESC, created_at DESC LIMIT 12
  ) e;

  RETURN jsonb_build_object(
    'brief', v_brief,
    'effects', v_effects,
    'generatedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
END
$fn$;

-- 5. 总监提交追问（幂等键 + 上下文哈希 + 快照绑定）
CREATE OR REPLACE FUNCTION public.assessment_director_advisor_job_submit(
  p_actor_id text,
  p_idempotency_key text,
  p_context_hash text,
  p_question text,
  p_context jsonb,
  p_snapshot_ref jsonb,
  p_fact_pack jsonb,
  p_ttl_ms integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_hash text := btrim(coalesce(p_context_hash, ''));
  v_question text := btrim(coalesce(p_question, ''));
  v_id uuid;
  v_status text;
  v_snap jsonb;
  v_expires timestamptz;
  v_existing_snap jsonb;
  v_existing_expires timestamptz;
  v_existing_hash text;
  v_ttl_ms integer := greatest(5000, least(coalesce(p_ttl_ms, 900000), 3600000));
BEGIN
  IF length(v_actor) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION '缺少操作者身份' USING ERRCODE = '22023';
  END IF;
  IF v_key !~ '^[A-Za-z0-9:_.-]{8,120}$' THEN
    RAISE EXCEPTION '幂等键格式无效' USING ERRCODE = '22023';
  END IF;
  IF v_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION '上下文哈希格式无效' USING ERRCODE = '22023';
  END IF;
  IF length(v_question) NOT BETWEEN 2 AND 500 THEN
    RAISE EXCEPTION '追问内容须为 2–500 字' USING ERRCODE = '22023';
  END IF;
  IF p_snapshot_ref IS NULL OR jsonb_typeof(p_snapshot_ref) <> 'object' OR jsonb_typeof(p_snapshot_ref->'isGreen') <> 'boolean' THEN
    RAISE EXCEPTION '缺少快照绑定信息' USING ERRCODE = '22023';
  END IF;
  IF (p_snapshot_ref->>'overallStatus') NOT IN ('正常', '需核对', '待补数') THEN
    RAISE EXCEPTION '快照总体状态无效' USING ERRCODE = '22023';
  END IF;
  IF (p_snapshot_ref->>'isGreen')::boolean <> ((p_snapshot_ref->>'overallStatus') = '正常') THEN
    RAISE EXCEPTION '快照状态与 is_green 不一致' USING ERRCODE = '23514';
  END IF;
  v_snap := p_snapshot_ref;

  SELECT j.id, j.status, j.snapshot_ref, j.expires_at, j.context_hash
    INTO v_id, v_status, v_existing_snap, v_existing_expires, v_existing_hash
  FROM assessment_private.advisor_jobs j
  WHERE j.actor_id = v_actor AND j.idempotency_key = v_key;
  IF FOUND THEN
    IF v_existing_hash IS DISTINCT FROM btrim(coalesce(p_context_hash, '')) THEN
      RAISE EXCEPTION '同一幂等键不能用于不同问题或上下文' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'jobId', v_id, 'status', v_status, 'idempotentReplay', true,
      'needsVerification', NOT (v_existing_snap->>'isGreen')::boolean, 'expiresAt', v_existing_expires
    );
  END IF;

  INSERT INTO assessment_private.advisor_jobs (
    actor_id, idempotency_key, context_hash, question, context, snapshot_ref, fact_pack, status, expires_at
  ) VALUES (
    v_actor, v_key, v_hash, v_question,
    coalesce(p_context, '{}'::jsonb), v_snap, p_fact_pack, 'queued',
    now() + (v_ttl_ms / 1000.0) * interval '1 second'
  )
  ON CONFLICT (actor_id, idempotency_key) DO NOTHING
  RETURNING id, status, expires_at INTO v_id, v_status, v_expires;

  IF v_id IS NULL THEN
    SELECT j.id, j.status, j.expires_at, j.context_hash, j.snapshot_ref INTO v_id, v_status, v_existing_expires, v_existing_hash, v_existing_snap
    FROM assessment_private.advisor_jobs j WHERE j.actor_id = v_actor AND j.idempotency_key = v_key;
    IF v_existing_hash IS DISTINCT FROM btrim(coalesce(p_context_hash, '')) THEN
      RAISE EXCEPTION '同一幂等键不能用于不同问题或上下文' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'jobId', v_id, 'status', v_status, 'idempotentReplay', true,
      'needsVerification', NOT (v_existing_snap->>'isGreen')::boolean, 'expiresAt', v_existing_expires
    );
  END IF;

  RETURN jsonb_build_object(
    'jobId', v_id, 'status', v_status, 'idempotentReplay', false,
    'needsVerification', NOT (v_snap->>'isGreen')::boolean, 'expiresAt', v_expires
  );
END
$fn$;

-- 内部维护：过期/租约超时推进（仅由 SECURITY DEFINER RPC 调用，不对外授权）
CREATE OR REPLACE FUNCTION assessment_private.advisor_jobs_maintain()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
BEGIN
  UPDATE assessment_private.advisor_jobs
     SET status = 'timed_out',
         error = coalesce(error, '参谋响应超时，请保留原问题与上下文重试'),
         error_code = 'TIMED_OUT',
         lease_until = NULL,
         updated_at = now()
   WHERE status IN ('queued', 'leased', 'running') AND expires_at <= now();

  UPDATE assessment_private.advisor_jobs
     SET status = 'queued', leased_by = NULL, lease_until = NULL, attempt = attempt + 1, updated_at = now()
   WHERE status IN ('leased', 'running') AND lease_until IS NOT NULL AND lease_until <= now()
     AND attempt < max_attempts AND expires_at > now();

  UPDATE assessment_private.advisor_jobs
     SET status = 'timed_out',
         error = coalesce(error, '参谋响应超时，请保留原问题与上下文重试'),
         error_code = 'TIMED_OUT',
         lease_until = NULL,
         updated_at = now()
   WHERE status IN ('leased', 'running') AND lease_until IS NOT NULL AND lease_until <= now()
     AND attempt >= max_attempts;
END
$fn$;

-- 6. 总监查询追问进度（任务视图：绝不下发 fact_pack / 租约 / actor 字段）
CREATE OR REPLACE FUNCTION public.assessment_director_advisor_job_status(p_job_id uuid, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  j assessment_private.advisor_jobs%ROWTYPE;
  v_base jsonb;
BEGIN
  PERFORM assessment_private.advisor_jobs_maintain();
  SELECT * INTO j FROM assessment_private.advisor_jobs WHERE id = p_job_id;
  IF NOT FOUND OR j.actor_id <> btrim(coalesce(p_actor_id, '')) THEN
    RAISE EXCEPTION '追问任务不存在或已过期' USING ERRCODE = 'P0002';
  END IF;
  v_base := jsonb_build_object(
    'id', j.id,
    'status', j.status,
    'question', j.question,
    'context', j.context,
    'snapshotRef', j.snapshot_ref,
    'needsVerification', NOT (j.snapshot_ref->>'isGreen')::boolean,
    'idempotentReplay', false,
    'attempt', j.attempt,
    'createdAt', j.created_at,
    'updatedAt', j.updated_at,
    'expiresAt', j.expires_at
  );
  IF j.status = 'succeeded' THEN
    RETURN v_base || jsonb_build_object(
      'answer', j.answer,
      'evidenceRefs', j.evidence_refs,
      'previewActions', j.preview_actions,
      'isGreen', (j.snapshot_ref->>'isGreen')::boolean,
      'completedAt', j.completed_at
    );
  ELSIF j.status IN ('failed', 'timed_out') THEN
    RETURN v_base || jsonb_build_object(
      'error', coalesce(j.error, CASE WHEN j.status = 'timed_out' THEN '参谋响应超时，请保留原问题与上下文重试' ELSE '参谋暂不可用，请稍后重试' END),
      'retryable', true
    );
  ELSIF j.status = 'canceled' THEN
    RETURN v_base || jsonb_build_object('error', '追问已取消', 'retryable', true);
  END IF;
  RETURN v_base;
END
$fn$;

-- 7. 本机 Pull Worker 领取 queued 任务（仅返回脱敏事实包与证据 ID）
CREATE OR REPLACE FUNCTION public.assessment_advisor_bridge_claim(p_worker_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_worker text := left(btrim(coalesce(p_worker_id, 'local-bridge')), 80);
  j assessment_private.advisor_jobs%ROWTYPE;
BEGIN
  IF length(v_worker) < 1 THEN
    RAISE EXCEPTION '缺少工作进程标识' USING ERRCODE = '22023';
  END IF;
  PERFORM assessment_private.advisor_jobs_maintain();
  SELECT * INTO j
  FROM assessment_private.advisor_jobs
  WHERE status = 'queued' AND expires_at > now()
  ORDER BY created_at ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  UPDATE assessment_private.advisor_jobs
     SET status = 'leased', leased_by = v_worker, lease_until = now() + interval '150 seconds', updated_at = now()
   WHERE id = j.id
  RETURNING * INTO j;
  RETURN jsonb_build_object(
    'jobId', j.id,
    'attempt', j.attempt,
    'leaseUntil', j.lease_until,
    'expiresAt', j.expires_at,
    'question', j.question,
    'context', j.context,
    'snapshotRef', j.snapshot_ref,
    'factPack', j.fact_pack
  );
END
$fn$;

-- 8. 本机 Pull Worker 回写结构化答复（Schema 校验 + 快照绑定 + is_green=false 禁全绿）
CREATE OR REPLACE FUNCTION public.assessment_advisor_bridge_complete(p_job_id uuid, p_worker_id text, p_result jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  j assessment_private.advisor_jobs%ROWTYPE;
  v_worker text := left(btrim(coalesce(p_worker_id, 'local-bridge')), 80);
  v_answer text := btrim(coalesce(p_result->>'answer', ''));
  v_evidence jsonb := coalesce(p_result->'evidenceRefs', '[]'::jsonb);
  v_actions jsonb := coalesce(p_result->'previewActions', '[]'::jsonb);
  v_res_snap jsonb := p_result->'snapshot';
BEGIN
  SELECT * INTO j FROM assessment_private.advisor_jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '追问任务不存在' USING ERRCODE = 'P0002';
  END IF;
  IF j.status = 'succeeded' THEN
    RETURN public.assessment_director_advisor_job_status(j.id, j.actor_id);
  END IF;
  IF j.status NOT IN ('leased', 'running') THEN
    RAISE EXCEPTION '任务状态不支持回写' USING ERRCODE = '22023';
  END IF;
  IF j.leased_by IS DISTINCT FROM v_worker THEN
    RAISE EXCEPTION '任务租约已失效' USING ERRCODE = '22023';
  END IF;
  IF length(v_answer) NOT BETWEEN 2 AND 2000 THEN
    RAISE EXCEPTION '答复内容须为 2–2000 字' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_evidence) <> 'array' OR jsonb_array_length(v_evidence) > 30 THEN
    RAISE EXCEPTION '证据引用格式无效' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_actions) <> 'array' OR jsonb_array_length(v_actions) > 5 THEN
    RAISE EXCEPTION '预览建议格式无效' USING ERRCODE = '22023';
  END IF;
  IF v_res_snap IS NOT NULL AND jsonb_typeof(v_res_snap) = 'object' THEN
    IF coalesce(v_res_snap->>'asOfDate', '') <> coalesce(j.snapshot_ref->>'asOfDate', '')
       OR coalesce(v_res_snap->>'schemaVersion', '') <> coalesce(j.snapshot_ref->>'schemaVersion', '')
       OR coalesce(v_res_snap->>'overallStatus', '') <> coalesce(j.snapshot_ref->>'overallStatus', '')
       OR (v_res_snap->>'isGreen') IS DISTINCT FROM (j.snapshot_ref->>'isGreen') THEN
      RAISE EXCEPTION '回写结果绑定的快照与追问不一致' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF (j.snapshot_ref->>'isGreen')::boolean = false
     AND (
       v_answer ~* 'is_green[[:space:]]*=[[:space:]]*true'
       OR regexp_replace(v_answer, '(未|不|非|待|需)[^，。；：[:space:]]{0,2}(全绿|核平|正常通过)', '', 'g')
          ~* '(数据|快照|全部|整体|核验|当前)[^，。；：[:space:]]{0,6}(全绿|核平|正常通过)'
     ) THEN
    RAISE EXCEPTION '快照未全绿时答复不得宣称全绿' USING ERRCODE = '22023';
  END IF;

  UPDATE assessment_private.advisor_jobs
     SET status = 'succeeded', answer = v_answer, evidence_refs = v_evidence, preview_actions = v_actions,
         error = NULL, error_code = NULL, lease_until = NULL, completed_at = now(), updated_at = now()
   WHERE id = j.id;

  RETURN public.assessment_director_advisor_job_status(j.id, j.actor_id);
END
$fn$;

-- 9. 本机 Pull Worker 标记失败（保留原问题，由总监端重试）
CREATE OR REPLACE FUNCTION public.assessment_advisor_bridge_fail(p_job_id uuid, p_worker_id text, p_error text, p_code text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  j assessment_private.advisor_jobs%ROWTYPE;
  v_worker text := left(btrim(coalesce(p_worker_id, 'local-bridge')), 80);
BEGIN
  SELECT * INTO j FROM assessment_private.advisor_jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '追问任务不存在' USING ERRCODE = 'P0002';
  END IF;
  IF j.status = 'succeeded' THEN
    RETURN public.assessment_director_advisor_job_status(j.id, j.actor_id);
  END IF;
  IF j.status NOT IN ('leased', 'running') THEN
    RAISE EXCEPTION '任务状态不支持标记失败' USING ERRCODE = '22023';
  END IF;
  IF j.leased_by IS DISTINCT FROM v_worker THEN
    RAISE EXCEPTION '任务租约已失效' USING ERRCODE = '22023';
  END IF;
  UPDATE assessment_private.advisor_jobs
     SET status = 'failed',
         error = left(coalesce(nullif(btrim(p_error), ''), '参谋服务暂不可用，请稍后重试'), 180),
         error_code = left(coalesce(nullif(btrim(p_code), ''), 'UPSTREAM_UNAVAILABLE'), 60),
         lease_until = NULL, updated_at = now()
   WHERE id = j.id;
  RETURN public.assessment_director_advisor_job_status(j.id, j.actor_id);
END
$fn$;

-- 10. 现有定时自动化受限写入简报（run_key 唯一幂等；保留聊天输出）
CREATE OR REPLACE FUNCTION public.assessment_advisor_bridge_put_brief(p_brief jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_kind text := btrim(coalesce(p_brief->>'briefKind', ''));
  v_run_key text := btrim(coalesce(p_brief->>'runKey', ''));
  v_snap jsonb := p_brief->'snapshotRef';
  v_id uuid;
  v_gen timestamptz;
BEGIN
  IF v_kind NOT IN ('morning', 'weekly') THEN
    RAISE EXCEPTION '简报类型仅支持 morning 或 weekly' USING ERRCODE = '22023';
  END IF;
  IF length(v_run_key) NOT BETWEEN 6 AND 160 THEN
    RAISE EXCEPTION '运行键格式无效' USING ERRCODE = '22023';
  END IF;
  IF v_snap IS NULL OR jsonb_typeof(v_snap) <> 'object' OR jsonb_typeof(v_snap->'isGreen') <> 'boolean' THEN
    RAISE EXCEPTION '缺少快照绑定信息' USING ERRCODE = '22023';
  END IF;
  IF (v_snap->>'overallStatus') NOT IN ('正常', '需核对', '待补数')
     OR ((v_snap->>'isGreen')::boolean <> ((v_snap->>'overallStatus') = '正常')) THEN
    RAISE EXCEPTION '快照状态与 is_green 不一致' USING ERRCODE = '23514';
  END IF;
  v_gen := coalesce(nullif(btrim(coalesce(p_brief->>'generatedAt', '')), '')::timestamptz, now());

  INSERT INTO assessment_private.advisor_briefs (
    brief_kind, run_key, automation_id, headline, bullets, evidence_refs, preview_actions, snapshot_ref, generated_at
  ) VALUES (
    v_kind, v_run_key,
    btrim(coalesce(p_brief->>'automationId', '')),
    btrim(coalesce(p_brief->>'headline', '')),
    coalesce(p_brief->'bullets', '[]'::jsonb),
    coalesce(p_brief->'evidenceRefs', '[]'::jsonb),
    coalesce(p_brief->'previewActions', '[]'::jsonb),
    v_snap, v_gen
  )
  ON CONFLICT (run_key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    RETURN jsonb_build_object('inserted', false, 'duplicate', true, 'runKey', v_run_key);
  END IF;
  RETURN jsonb_build_object('inserted', true, 'duplicate', false, 'runKey', v_run_key, 'id', v_id);
END
$fn$;

-- 11. 回访效果对照写入（task_id + issued_date 唯一幂等；非因果归因由读取端固定说明）
CREATE OR REPLACE FUNCTION public.assessment_advisor_bridge_put_effect(p_effect jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_task text := btrim(coalesce(p_effect->>'taskId', ''));
  v_issued date;
  v_id uuid;
BEGIN
  IF length(v_task) NOT BETWEEN 4 AND 80 THEN
    RAISE EXCEPTION '回访对照缺少任务标识' USING ERRCODE = '22023';
  END IF;
  v_issued := btrim(coalesce(p_effect->>'issuedDate', ''))::date;
  INSERT INTO assessment_private.advisor_effect_observations (
    task_id, title, department, issued_date, window_days,
    before_amount_cents, before_count, after_amount_cents, after_count, evidence_ref
  ) VALUES (
    v_task,
    btrim(coalesce(p_effect->>'title', '')),
    coalesce(nullif(btrim(coalesce(p_effect->>'department', '')), ''), '跨部门'),
    v_issued,
    least(90, greatest(1, coalesce((p_effect->>'windowDays')::integer, 7))),
    round((coalesce(p_effect->>'beforeAmount', '0'))::numeric * 100)::bigint,
    greatest(0, coalesce((p_effect->>'beforeCount')::integer, 0)),
    round((coalesce(p_effect->>'afterAmount', '0'))::numeric * 100)::bigint,
    greatest(0, coalesce((p_effect->>'afterCount')::integer, 0)),
    p_effect->'evidenceRef'
  )
  ON CONFLICT (task_id, issued_date) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('inserted', false, 'duplicate', true, 'taskId', v_task);
  END IF;
  RETURN jsonb_build_object('inserted', true, 'duplicate', false, 'taskId', v_task, 'id', v_id);
END
$fn$;

REVOKE ALL ON FUNCTION assessment_private.advisor_jobs_maintain() FROM PUBLIC, anon, authenticated, service_role, assessment_advisor_bridge, assessment_director_reader, assessment_manager_reader, assessment_task_ingester;

REVOKE ALL ON FUNCTION
  public.assessment_director_advisor_brief_latest(text),
  public.assessment_director_advisor_job_submit(text, text, text, text, jsonb, jsonb, jsonb, integer),
  public.assessment_director_advisor_job_status(uuid, text),
  public.assessment_advisor_bridge_claim(text),
  public.assessment_advisor_bridge_complete(uuid, text, jsonb),
  public.assessment_advisor_bridge_fail(uuid, text, text, text),
  public.assessment_advisor_bridge_put_brief(jsonb),
  public.assessment_advisor_bridge_put_effect(jsonb)
FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader, assessment_task_ingester, assessment_advisor_bridge;

GRANT EXECUTE ON FUNCTION
  public.assessment_director_advisor_brief_latest(text),
  public.assessment_director_advisor_job_submit(text, text, text, text, jsonb, jsonb, jsonb, integer),
  public.assessment_director_advisor_job_status(uuid, text)
TO assessment_director_reader;

GRANT EXECUTE ON FUNCTION
  public.assessment_advisor_bridge_claim(text),
  public.assessment_advisor_bridge_complete(uuid, text, jsonb),
  public.assessment_advisor_bridge_fail(uuid, text, text, text),
  public.assessment_advisor_bridge_put_brief(jsonb),
  public.assessment_advisor_bridge_put_effect(jsonb)
TO assessment_advisor_bridge;

-- 12. 任务盯办「确认入草稿」服务端幂等防重：扩展 assessment_director_task_mutate('create')
--     复用既有 source_dedupe_key 唯一索引；重复点击/重放返回已有草稿 ID（count=0, deduped=true），绝不双建。
CREATE OR REPLACE FUNCTION public.assessment_director_task_mutate(p_action text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_action text := btrim(coalesce(p_action, ''));
  v_id uuid;
  v_ids uuid[];
  v_affected uuid[] := ARRAY[]::uuid[];
  v_assignees text[];
  v_vis text;
  v_status text;
  v_title text;
  v_detail text;
  v_due date;
  v_source_type text;
  v_source_title text;
  v_created_by text;
  v_batch text;
  v_a_id text;
  v_a_name text;
  v_a_role text;
  v_row assessment_private.tasks%ROWTYPE;
  v_decision text;
  v_review_note text;
  v_idx integer;
  v_new_id uuid;
  v_src_note text;
  v_raw_due text;
  v_dedupe text;
  v_existing uuid;
BEGIN
  IF v_action = 'create' THEN
    v_title := btrim(coalesce(v_payload->>'title', ''));
    v_detail := coalesce(v_payload->>'detail', '');
    v_vis := coalesce(nullif(btrim(v_payload->>'visibility'), ''), 'team');
    v_status := coalesce(nullif(btrim(v_payload->>'status'), ''), 'open');
    IF v_status NOT IN ('open', 'draft') THEN
      RAISE EXCEPTION 'Invalid initial status' USING ERRCODE = '22023';
    END IF;
    v_raw_due := nullif(btrim(coalesce(v_payload->>'dueDate', '')), '');
    v_due := CASE WHEN v_raw_due IS NOT NULL THEN v_raw_due::date ELSE NULL END;
    v_source_type := coalesce(nullif(btrim(v_payload->>'sourceType'), ''), 'manual');
    v_source_title := coalesce(v_payload->>'sourceTitle', '');
    v_created_by := coalesce(nullif(btrim(v_payload->>'createdBy'), ''), 'director_zhanghao');
    v_dedupe := coalesce(nullif(btrim(coalesce(v_payload->>'sourceDedupeKey', '')), ''), nullif(btrim(coalesce(v_payload->>'dedupeKey', '')), ''));
    IF v_dedupe IS NOT NULL THEN
      IF v_status <> 'draft' THEN
        RAISE EXCEPTION '仅草稿支持幂等去重键' USING ERRCODE = '22023';
      END IF;
      IF v_dedupe !~ '^[A-Za-z0-9:_.-]{8,160}$' THEN
        RAISE EXCEPTION '幂等去重键格式无效' USING ERRCODE = '22023';
      END IF;
    END IF;

    IF jsonb_typeof(v_payload->'assigneeUserIds') = 'array' THEN
      SELECT coalesce(array_agg(DISTINCT val), ARRAY[]::text[])
      INTO v_assignees
      FROM (SELECT btrim(x) AS val FROM jsonb_array_elements_text(v_payload->'assigneeUserIds') x WHERE btrim(x) <> '') s;
    ELSIF nullif(btrim(coalesce(v_payload->>'assigneeUserId', '')), '') IS NOT NULL THEN
      v_assignees := ARRAY[btrim(v_payload->>'assigneeUserId')];
    ELSE
      v_assignees := ARRAY[]::text[];
    END IF;

    IF v_status = 'open' AND coalesce(array_length(v_assignees, 1), 0) = 0 THEN
      RAISE EXCEPTION '下发任务必须指定至少一位责任人' USING ERRCODE = '22023';
    END IF;

    IF v_dedupe IS NOT NULL THEN
      SELECT id INTO v_existing FROM assessment_private.tasks WHERE source_dedupe_key = v_dedupe;
      IF FOUND THEN
        RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_existing), 'count', 0, 'deduped', true);
      END IF;
    END IF;

    IF coalesce(array_length(v_assignees, 1), 0) = 0 THEN
      INSERT INTO assessment_private.tasks (
        title, detail, visibility, status, due_date, source_type, source_title, source_dedupe_key, created_by
      ) VALUES (
        v_title, v_detail, v_vis, 'draft', v_due, v_source_type, v_source_title, v_dedupe, v_created_by
      ) ON CONFLICT (source_dedupe_key) DO NOTHING
      RETURNING id INTO v_new_id;
      IF v_new_id IS NULL THEN
        SELECT id INTO v_new_id FROM assessment_private.tasks WHERE source_dedupe_key = v_dedupe;
        RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_new_id), 'count', 0, 'deduped', true);
      END IF;
      v_affected := array_append(v_affected, v_new_id);
    ELSE
      v_batch := CASE WHEN array_length(v_assignees, 1) > 1 THEN pg_catalog.gen_random_uuid()::text ELSE NULL END;
      FOREACH v_a_id IN ARRAY v_assignees LOOP
        SELECT name, role INTO v_a_name, v_a_role
        FROM assessment_private.task_assignees WHERE user_id = v_a_id AND active;
        IF NOT FOUND THEN
          RAISE EXCEPTION '未知责任人: %', v_a_id USING ERRCODE = '22023';
        END IF;
        INSERT INTO assessment_private.tasks (
          title, detail, assignee_user_id, assignee_name, assignee_role,
          visibility, status, due_date, batch_key, source_type, source_title, source_dedupe_key, created_by
        ) VALUES (
          v_title, v_detail, v_a_id, v_a_name, v_a_role,
          v_vis, v_status, v_due, v_batch, v_source_type, v_source_title, v_dedupe, v_created_by
        ) RETURNING id INTO v_new_id;
        v_affected := array_append(v_affected, v_new_id);
      END LOOP;
    END IF;

    RETURN jsonb_build_object('ok', true, 'affectedIds', to_jsonb(v_affected), 'count', coalesce(array_length(v_affected, 1), 0), 'deduped', false);
  END IF;

  IF v_action = 'update' THEN
    v_id := (v_payload->>'id')::uuid;
    SELECT * INTO v_row FROM assessment_private.tasks WHERE id = v_id AND status <> 'discarded' FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION '任务不存在' USING ERRCODE = 'P0002';
    END IF;

    v_title := CASE WHEN v_payload ? 'title' THEN btrim(coalesce(v_payload->>'title', '')) ELSE v_row.title END;
    v_detail := CASE WHEN v_payload ? 'detail' THEN coalesce(v_payload->>'detail', '') ELSE v_row.detail END;
    v_vis := CASE WHEN v_payload ? 'visibility' THEN coalesce(nullif(btrim(v_payload->>'visibility'), ''), v_row.visibility) ELSE v_row.visibility END;
    IF v_payload ? 'dueDate' THEN
      v_raw_due := nullif(btrim(coalesce(v_payload->>'dueDate', '')), '');
      v_due := CASE WHEN v_raw_due IS NOT NULL THEN v_raw_due::date ELSE NULL END;
    ELSE
      v_due := v_row.due_date;
    END IF;

    IF v_payload ? 'assigneeUserId' THEN
      v_a_id := nullif(btrim(coalesce(v_payload->>'assigneeUserId', '')), '');
      IF v_a_id IS NULL THEN
        v_a_name := '';
        v_a_role := NULL;
      ELSE
        SELECT name, role INTO v_a_name, v_a_role FROM assessment_private.task_assignees WHERE user_id = v_a_id AND active;
        IF NOT FOUND THEN
          RAISE EXCEPTION '未知责任人' USING ERRCODE = '22023';
        END IF;
      END IF;
    ELSE
      v_a_id := v_row.assignee_user_id;
      v_a_name := v_row.assignee_name;
      v_a_role := v_row.assignee_role;
    END IF;

    UPDATE assessment_private.tasks SET
      title = v_title,
      detail = v_detail,
      visibility = v_vis,
      due_date = v_due,
      assignee_user_id = v_a_id,
      assignee_name = v_a_name,
      assignee_role = v_a_role,
      updated_at = now()
    WHERE id = v_id;

    RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_id), 'count', 1);
  END IF;

  IF v_action = 'publish' THEN
    IF jsonb_typeof(v_payload->'ids') = 'array' THEN
      SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_ids FROM jsonb_array_elements_text(v_payload->'ids') x;
    ELSIF nullif(btrim(coalesce(v_payload->>'id', '')), '') IS NOT NULL THEN
      v_ids := ARRAY[(v_payload->>'id')::uuid];
    ELSE
      RAISE EXCEPTION '缺少要下发的草稿 ID' USING ERRCODE = '22023';
    END IF;

    IF array_length(v_ids, 1) = 1 AND nullif(btrim(coalesce(v_payload->>'id', '')), '') IS NOT NULL THEN
      v_id := v_ids[1];
      SELECT * INTO v_row FROM assessment_private.tasks WHERE id = v_id AND status = 'draft' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION '草稿不存在或状态已变更' USING ERRCODE = 'P0002';
      END IF;

      IF jsonb_typeof(v_payload->'assigneeUserIds') = 'array' THEN
        SELECT coalesce(array_agg(DISTINCT val), ARRAY[]::text[])
        INTO v_assignees
        FROM (SELECT btrim(x) AS val FROM jsonb_array_elements_text(v_payload->'assigneeUserIds') x WHERE btrim(x) <> '') s;
      ELSIF v_payload ? 'assigneeUserId' THEN
        v_a_id := nullif(btrim(coalesce(v_payload->>'assigneeUserId', '')), '');
        v_assignees := CASE WHEN v_a_id IS NOT NULL THEN ARRAY[v_a_id] ELSE ARRAY[]::text[] END;
      ELSIF v_row.assignee_user_id IS NOT NULL THEN
        v_assignees := ARRAY[v_row.assignee_user_id];
      ELSE
        v_assignees := ARRAY[]::text[];
      END IF;

      IF coalesce(array_length(v_assignees, 1), 0) = 0 THEN
        RAISE EXCEPTION '下发草稿必须指定至少一位责任人' USING ERRCODE = '22023';
      END IF;

      v_title := CASE WHEN v_payload ? 'title' THEN btrim(coalesce(v_payload->>'title', '')) ELSE v_row.title END;
      v_detail := CASE WHEN v_payload ? 'detail' THEN coalesce(v_payload->>'detail', '') ELSE v_row.detail END;
      v_vis := CASE WHEN v_payload ? 'visibility' THEN coalesce(nullif(btrim(v_payload->>'visibility'), ''), v_row.visibility) ELSE v_row.visibility END;
      IF v_payload ? 'dueDate' THEN
        v_raw_due := nullif(btrim(coalesce(v_payload->>'dueDate', '')), '');
        v_due := CASE WHEN v_raw_due IS NOT NULL THEN v_raw_due::date ELSE NULL END;
      ELSE
        v_due := v_row.due_date;
      END IF;

      v_batch := CASE WHEN array_length(v_assignees, 1) > 1 THEN pg_catalog.gen_random_uuid()::text ELSE NULL END;
      FOR v_idx IN 1..array_length(v_assignees, 1) LOOP
        v_a_id := v_assignees[v_idx];
        SELECT name, role INTO v_a_name, v_a_role FROM assessment_private.task_assignees WHERE user_id = v_a_id AND active;
        IF NOT FOUND THEN
          RAISE EXCEPTION '未知责任人: %', v_a_id USING ERRCODE = '22023';
        END IF;
        IF v_idx = 1 THEN
          UPDATE assessment_private.tasks SET
            title = v_title,
            detail = v_detail,
            visibility = v_vis,
            due_date = v_due,
            assignee_user_id = v_a_id,
            assignee_name = v_a_name,
            assignee_role = v_a_role,
            batch_key = v_batch,
            status = 'open',
            updated_at = now()
          WHERE id = v_id;
          v_affected := array_append(v_affected, v_id);
        ELSE
          INSERT INTO assessment_private.tasks (
            title, detail, assignee_user_id, assignee_name, assignee_role,
            visibility, status, due_date, batch_key,
            source_type, source_note_id, source_title, created_by
          ) VALUES (
            v_title, v_detail, v_a_id, v_a_name, v_a_role,
            v_vis, 'open', v_due, v_batch,
            v_row.source_type, v_row.source_note_id, v_row.source_title, v_row.created_by
          ) RETURNING id INTO v_new_id;
          v_affected := array_append(v_affected, v_new_id);
        END IF;
      END LOOP;
    ELSE
      FOREACH v_id IN ARRAY v_ids LOOP
        SELECT * INTO v_row FROM assessment_private.tasks WHERE id = v_id AND status = 'draft' FOR UPDATE;
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
        IF v_row.assignee_user_id IS NULL THEN
          RAISE EXCEPTION '草稿「%」未指定责任人，无法批量下发', v_row.title USING ERRCODE = '22023';
        END IF;
        UPDATE assessment_private.tasks SET status = 'open', updated_at = now() WHERE id = v_id;
        v_affected := array_append(v_affected, v_id);
      END LOOP;
    END IF;

    RETURN jsonb_build_object('ok', true, 'affectedIds', to_jsonb(v_affected), 'count', coalesce(array_length(v_affected, 1), 0));
  END IF;

  IF v_action = 'discard_draft' THEN
    v_id := (v_payload->>'id')::uuid;
    UPDATE assessment_private.tasks SET status = 'discarded', updated_at = now() WHERE id = v_id AND status = 'draft';
    IF NOT FOUND THEN
      RAISE EXCEPTION '草稿不存在或状态已变更' USING ERRCODE = 'P0002';
    END IF;
    RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_id), 'count', 1);
  END IF;

  IF v_action = 'discard_meeting' THEN
    v_src_note := nullif(btrim(coalesce(v_payload->>'sourceNoteId', '')), '');
    v_source_title := nullif(btrim(coalesce(v_payload->>'sourceTitle', '')), '');
    IF v_src_note IS NOT NULL THEN
      WITH upd AS (
        UPDATE assessment_private.tasks SET status = 'discarded', updated_at = now()
        WHERE status = 'draft' AND source_note_id = v_src_note
        RETURNING id
      )
      SELECT coalesce(array_agg(id), ARRAY[]::uuid[]) INTO v_affected FROM upd;
    ELSIF v_source_title IS NOT NULL THEN
      WITH upd AS (
        UPDATE assessment_private.tasks SET status = 'discarded', updated_at = now()
        WHERE status = 'draft' AND source_note_id IS NULL AND source_title = v_source_title
        RETURNING id
      )
      SELECT coalesce(array_agg(id), ARRAY[]::uuid[]) INTO v_affected FROM upd;
    ELSE
      RAISE EXCEPTION '缺少会议来源标识' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('ok', true, 'affectedIds', to_jsonb(v_affected), 'count', coalesce(array_length(v_affected, 1), 0));
  END IF;

  IF v_action = 'review' THEN
    v_id := (v_payload->>'id')::uuid;
    v_decision := btrim(coalesce(v_payload->>'decision', ''));
    v_review_note := btrim(coalesce(v_payload->>'reviewNote', ''));
    SELECT * INTO v_row FROM assessment_private.tasks WHERE id = v_id AND status = 'pending_review' FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION '任务当前不处于待验收状态' USING ERRCODE = 'P0002';
    END IF;

    IF v_decision = 'approve' THEN
      UPDATE assessment_private.tasks SET
        status = 'done',
        review_note = v_review_note,
        reviewed_at = now(),
        closed_at = now(),
        updated_at = now()
      WHERE id = v_id;
    ELSIF v_decision = 'reject' THEN
      IF length(v_review_note) < 2 OR length(v_review_note) > 500 THEN
        RAISE EXCEPTION '退回重做必须填写原因（2–500字）' USING ERRCODE = '22023';
      END IF;
      -- 退回重做严格保留原 due_date 不变
      UPDATE assessment_private.tasks SET
        status = 'open',
        review_note = v_review_note,
        reviewed_at = now(),
        closed_at = NULL,
        updated_at = now()
      WHERE id = v_id;
    ELSE
      RAISE EXCEPTION '无效的验收操作' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_id), 'count', 1);
  END IF;

  IF v_action = 'close' THEN
    v_id := (v_payload->>'id')::uuid;
    UPDATE assessment_private.tasks SET status = 'done', closed_at = now(), updated_at = now()
    WHERE id = v_id AND status IN ('open', 'pending_review');
    IF NOT FOUND THEN RAISE EXCEPTION '当前状态不可直接关闭' USING ERRCODE = 'P0002'; END IF;
    RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_id), 'count', 1);
  END IF;

  IF v_action = 'cancel' THEN
    v_id := (v_payload->>'id')::uuid;
    UPDATE assessment_private.tasks SET status = 'canceled', closed_at = now(), updated_at = now()
    WHERE id = v_id AND status IN ('draft', 'open', 'pending_review');
    IF NOT FOUND THEN RAISE EXCEPTION '任务不可取消' USING ERRCODE = 'P0002'; END IF;
    RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_id), 'count', 1);
  END IF;

  IF v_action = 'reopen' THEN
    v_id := (v_payload->>'id')::uuid;
    UPDATE assessment_private.tasks SET status = 'open', closed_at = NULL, updated_at = now()
    WHERE id = v_id AND status IN ('done', 'canceled');
    IF NOT FOUND THEN RAISE EXCEPTION '任务不可重新打开' USING ERRCODE = 'P0002'; END IF;
    RETURN jsonb_build_object('ok', true, 'affectedIds', jsonb_build_array(v_id), 'count', 1);
  END IF;

  RAISE EXCEPTION '不支持的任务操作: %', v_action USING ERRCODE = '22023';
END
$fn$;

REVOKE ALL ON FUNCTION public.assessment_director_task_mutate(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, assessment_manager_reader, assessment_task_ingester, assessment_advisor_bridge;
GRANT EXECUTE ON FUNCTION public.assessment_director_task_mutate(text, jsonb) TO assessment_director_reader;

DO $verify_s4_matrix$
BEGIN
  IF has_function_privilege('anon', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') OR
     has_function_privilege('assessment_director_reader', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') OR
     has_function_privilege('assessment_advisor_bridge', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') OR
     has_function_privilege('assessment_advisor_bridge', 'public.assessment_director_task_mutate(text, jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_director_advisor_job_submit(text, text, text, text, jsonb, jsonb, jsonb, integer)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_director_advisor_job_status(uuid, text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_complete(uuid, text, jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_fail(uuid, text, text, text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_put_brief(jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_put_effect(jsonb)', 'EXECUTE') OR
     has_table_privilege('anon', 'assessment_private.advisor_briefs', 'SELECT') OR
     has_table_privilege('authenticated', 'assessment_private.advisor_jobs', 'SELECT') OR
     has_table_privilege('assessment_director_reader', 'assessment_private.advisor_jobs', 'SELECT') OR
     has_table_privilege('assessment_advisor_bridge', 'assessment_private.advisor_briefs', 'SELECT') THEN
    RAISE EXCEPTION 'Invalid S4 advisor permission matrix';
  END IF;
END
$verify_s4_matrix$;

NOTIFY pgrst, 'reload schema';
