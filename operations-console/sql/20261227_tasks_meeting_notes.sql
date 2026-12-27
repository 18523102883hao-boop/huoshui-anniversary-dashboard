-- 事项 86 · 任务盯办整合得到大脑整场会议纪要、持久化白板图与折叠逐字文稿（增量迁移）
--
-- 安全模式与既有任务盯办 / 营销 / CRM 迁移保持一致：
--   * 复用 assessment_private 独立 schema；新增 meeting_notes（会议主档）与 meeting_note_assets（持久化白板配图）；
--   * 两张表开启 RLS 且零 policy；schema / 表 / 序列 / 函数权限从 PUBLIC、anon、authenticated、service_role
--     及无关 BFF 角色（marketing_bff、crm_pool_bff，若存在）全部收回；
--   * 复用既有 3 个最小权限角色（零新增 JWT 密钥）：
--       - assessment_task_ingester  仅可执行 public.assessment_ingest_meeting_note(jsonb)
--       - assessment_director_reader 仅可执行 4 个总监端会议 RPC
--       - assessment_manager_reader  仅可执行 3 个经理端会议 RPC（SQL 层硬性强制 visibility = 'team'）
--   * 默认仅总监可见：所有新同步与历史回填一律 director_only，分诊分类仅作提示；
--     预检/脚本/SQL 均禁止按文本、元数据或同步载荷自动公开，仅 assessment_director_reader（总监）
--     可通过 assessment_director_meeting_mutate 逐场公开/撤回（公开须在同一 UPDATE 原子比对 detail/list 返回的 content_hash/version，缺失或过期拒绝；撤回立即执行）；旧自动公开记录在迁移时转待审，
--     人工锁定决定保留；内容指纹变化的新内容必须由总监重新确认后才可公开。
--   * 列表 RPC 绝不返回 transcript_text 与图片 content_base64；逐字文稿按需走详情 RPC，配图走独立二进制接口；
--   * 对既有任务口径的最小兼容调整：task_assignees / tasks 允许 role='marketing' 的白名单市场部负责人（如冉梦婷）
--     接收任务并在经理视图（assessment_manager_tasks_list）可见与提交；director_only 仍严禁指派给 manager/marketing；
--     assessment_manager_tasks_list 额外下发 sourceNoteId，供经理端一键跳回来源会议纪要。
--   * 幂等：可重复执行；单事务；末尾 DO $verify$ 自检 + NOTIFY pgrst, 'reload schema'。
--   * 执行前请备份：pg_dump -n assessment_private。

BEGIN;

-- 0. 前置校验：既有任务盯办迁移必须已执行（角色/表存在）
DO $precheck$
BEGIN
  IF to_regclass('assessment_private.tasks') IS NULL OR to_regclass('assessment_private.task_assignees') IS NULL THEN
    RAISE EXCEPTION '缺少 assessment_private.tasks / task_assignees，请先执行 deploy/tasks-upstream.sql';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_task_ingester')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_director_reader')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_manager_reader') THEN
    RAISE EXCEPTION '缺少既有最小权限角色（assessment_task_ingester / assessment_director_reader / assessment_manager_reader）';
  END IF;
END
$precheck$;

-- 1. schema 权限收紧（不创建新角色、不改动既有任务表结构之外的对象）
CREATE SCHEMA IF NOT EXISTS assessment_private;
REVOKE ALL ON SCHEMA assessment_private
  FROM PUBLIC, anon, authenticated, service_role,
       assessment_director_reader, assessment_manager_reader, assessment_task_ingester;

DO $revoke_extra_schema$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['marketing_bff', 'crm_pool_bff'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA assessment_private FROM %I', v_role);
    END IF;
  END LOOP;
END
$revoke_extra_schema$;

-- 2. 会议纪要主档
CREATE TABLE IF NOT EXISTS assessment_private.meeting_notes (
  note_id text PRIMARY KEY CHECK (note_id ~ '^[A-Za-z0-9_-]{4,80}$'),
  source text NOT NULL DEFAULT 'getnote' CHECK (source IN ('getnote', 'local_whisper', 'manual')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  note_url text NOT NULL DEFAULT '' CHECK (note_url = '' OR note_url ~ '^https://[^[:space:]]+$'),
  note_type text NOT NULL DEFAULT 'meeting' CHECK (length(note_type) BETWEEN 1 AND 40),
  recorded_at timestamptz,
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 86400),
  duration_text text NOT NULL DEFAULT '' CHECK (length(duration_text) <= 120),
  participants_text text NOT NULL DEFAULT '' CHECK (length(participants_text) <= 200),
  content_type_text text NOT NULL DEFAULT '' CHECK (length(content_type_text) <= 120),
  recording_info jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(recording_info) = 'object'),
  summary_md text NOT NULL DEFAULT '' CHECK (length(summary_md) <= 200000),
  transcript_text text NOT NULL DEFAULT '' CHECK (length(transcript_text) <= 600000),
  transcript_chars integer NOT NULL DEFAULT 0 CHECK (transcript_chars BETWEEN 0 AND 600000),
  chapters jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(chapters) = 'array'),
  quotes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(quotes) = 'array'),
  triage_status text NOT NULL CHECK (triage_status IN ('auto_team', 'sensitive', 'external', 'unclear')),
  triage_reason text NOT NULL DEFAULT '' CHECK (length(triage_reason) <= 300),
  visibility text NOT NULL DEFAULT 'director_only' CHECK (visibility IN ('team', 'director_only')),
  visibility_locked_by_director boolean NOT NULL DEFAULT false,
  visibility_locked_at timestamptz,
  content_hash text NOT NULL DEFAULT '' CHECK (content_hash = '' OR content_hash ~ '^[0-9a-f]{32}$'),
  source_updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3. 持久化白板配图（base64 入库，零匿名桶、零外链依赖）
CREATE TABLE IF NOT EXISTS assessment_private.meeting_note_assets (
  note_id text NOT NULL REFERENCES assessment_private.meeting_notes(note_id) ON DELETE CASCADE,
  asset_id text NOT NULL CHECK (asset_id ~ '^[a-z0-9_]{6,64}$'),
  kind text NOT NULL DEFAULT 'image' CHECK (kind IN ('image')),
  source_url text NOT NULL DEFAULT '' CHECK (length(source_url) <= 2000),
  mime_type text NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 3145728),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  alt_text text NOT NULL DEFAULT '' CHECK (length(alt_text) <= 200),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 999),
  content_base64 text NOT NULL CHECK (
    length(content_base64) BETWEEN 4 AND 4400000 AND content_base64 ~ '^[A-Za-z0-9+/]+={0,2}$'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, asset_id)
);

CREATE INDEX IF NOT EXISTS idx_meeting_notes_recorded_at
  ON assessment_private.meeting_notes (recorded_at DESC NULLS LAST, created_at DESC, note_id DESC);
CREATE INDEX IF NOT EXISTS idx_meeting_notes_visibility_recorded
  ON assessment_private.meeting_notes (visibility, recorded_at DESC NULLS LAST, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meeting_notes_triage
  ON assessment_private.meeting_notes (triage_status, recorded_at DESC NULLS LAST);

-- 3.1 兼容已有旧版表结构：补充内容指纹列，并执行离线合成验证的历史数据迁移策略：
--     (a) 旧自动公开记录（visibility='team' 且无总监人工锁定）一律转仅总监待审；
--     (b) 已由总监人工公开/撤回（visibility_locked_by_director=true）的决定保留；
--     (c) 回填内容指纹，供后续同版本重跑保留决定、内容变化重置为待总监重新确认。
ALTER TABLE assessment_private.meeting_notes
  ADD COLUMN IF NOT EXISTS content_hash text NOT NULL DEFAULT '';

-- 按实际解码图片字节重算并核对既有配图摘要/长度（若历史声明值不一致，以实际值修正版本口径）
UPDATE assessment_private.meeting_notes m
SET content_hash = md5(
  coalesce(m.title, '') || E'\n' ||
  coalesce(m.note_url, '') || E'\n' ||
  coalesce(m.note_type, '') || E'\n' ||
  coalesce(extract(epoch from m.recorded_at)::bigint, 0)::text || E'\n' ||
  coalesce(m.duration_seconds::text, '') || E'\n' ||
  coalesce(m.duration_text, '') || E'\n' ||
  coalesce(m.participants_text, '') || E'\n' ||
  coalesce(m.content_type_text, '') || E'\n' ||
  coalesce(m.recording_info::text, '{}') || E'\n' ||
  coalesce(m.summary_md, '') || E'\n' ||
  coalesce(m.transcript_text, '') || E'\n' ||
  coalesce(m.chapters::text, '[]') || E'\n' ||
  coalesce(m.quotes::text, '[]') || E'\n' ||
  coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', a.asset_id,
      'sha', encode(sha256(decode(a.content_base64, 'base64')), 'hex'),
      'size', octet_length(decode(a.content_base64, 'base64')),
      'alt', a.alt_text,
      'sort', a.sort_order
    ) ORDER BY a.asset_id)
    FROM assessment_private.meeting_note_assets a
    WHERE a.note_id = m.note_id
  ), '[]'::jsonb)::text
);

UPDATE assessment_private.meeting_notes
SET visibility = 'director_only',
    visibility_locked_by_director = false,
    visibility_locked_at = NULL,
    updated_at = now()
WHERE visibility = 'team' AND NOT visibility_locked_by_director;

ALTER TABLE assessment_private.meeting_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE assessment_private.meeting_note_assets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE assessment_private.meeting_notes, assessment_private.meeting_note_assets
  FROM PUBLIC, anon, authenticated, service_role,
       assessment_director_reader, assessment_manager_reader, assessment_task_ingester;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA assessment_private
  FROM PUBLIC, anon, authenticated, service_role,
       assessment_director_reader, assessment_manager_reader, assessment_task_ingester;

DO $revoke_extra_tables$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['marketing_bff', 'crm_pool_bff'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE assessment_private.meeting_notes, assessment_private.meeting_note_assets FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA assessment_private FROM %I', v_role);
    END IF;
  END LOOP;
END
$revoke_extra_tables$;

-- 4. 既有任务口径最小兼容：允许白名单市场部负责人（role='marketing'）作为任务责任人，
--    但 director_only 任务仍严禁指派给 manager / marketing。
ALTER TABLE assessment_private.task_assignees DROP CONSTRAINT IF EXISTS task_assignees_role_check;
ALTER TABLE assessment_private.task_assignees
  ADD CONSTRAINT task_assignees_role_check CHECK (role IN ('admin', 'manager', 'marketing'));

ALTER TABLE assessment_private.tasks DROP CONSTRAINT IF EXISTS tasks_assignee_role_check;
ALTER TABLE assessment_private.tasks
  ADD CONSTRAINT tasks_assignee_role_check CHECK (assignee_role IS NULL OR assignee_role IN ('admin', 'manager', 'marketing'));

ALTER TABLE assessment_private.tasks DROP CONSTRAINT IF EXISTS tasks_no_private_for_manager;
ALTER TABLE assessment_private.tasks
  ADD CONSTRAINT tasks_no_private_for_manager CHECK (NOT (visibility = 'director_only' AND assignee_role IN ('manager', 'marketing')));

-- 受控市场部负责人责任人档案（白名单 WEB_TASKS_VIEWER_PHONES 命中的 marketing 账号在 BFF 映射到此 ID）：
-- 与既有三位责任人种子一致仅存姓名/角色/别名，绝不存手机号或密钥；回滚脚本会清理该 marketing 行。
INSERT INTO assessment_private.task_assignees (user_id, name, role, aliases, active, sort_order)
VALUES
  ('marketing_ranmengting', '冉梦婷', 'marketing', ARRAY['冉梦婷', '梦婷', '市场部', '市场部负责人'], true, 4)
ON CONFLICT (user_id) DO UPDATE SET
  name = EXCLUDED.name,
  role = EXCLUDED.role,
  aliases = EXCLUDED.aliases,
  active = EXCLUDED.active,
  sort_order = EXCLUDED.sort_order;

-- 5. 既有经理任务视图/提交通道最小兼容：允许 role IN ('manager','marketing')；
--    并在任务 JSON 中补充 sourceNoteId，供经理端从关联任务一键跳回来源会议纪要。
CREATE OR REPLACE FUNCTION public.assessment_manager_tasks_list(p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  local_today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM assessment_private.task_assignees a
    WHERE a.user_id = p_actor_id AND a.role IN ('manager', 'marketing') AND a.active
  ) THEN
    RAISE EXCEPTION '仅经理账号可调用经理任务视图' USING ERRCODE = '42501';
  END IF;

  RETURN (
    WITH visible_rows AS (
      SELECT
        t.id,
        t.title,
        t.detail,
        t.assignee_user_id,
        t.assignee_name,
        t.visibility,
        t.status,
        t.due_date,
        t.source_type,
        t.source_note_id,
        t.source_title,
        (t.assignee_user_id = p_actor_id) AS is_mine,
        CASE
          WHEN t.assignee_user_id = p_actor_id AND t.status = 'open' AND t.due_date IS NOT NULL AND t.due_date < local_today THEN true
          ELSE false
        END AS is_overdue,
        CASE WHEN t.assignee_user_id = p_actor_id THEN t.submit_note ELSE '' END AS submit_note,
        CASE WHEN t.assignee_user_id = p_actor_id THEN t.evidence ELSE '' END AS evidence,
        t.submitted_at,
        CASE WHEN t.assignee_user_id = p_actor_id THEN t.review_note ELSE '' END AS review_note,
        t.reviewed_at,
        t.closed_at,
        t.created_at,
        t.updated_at
      FROM assessment_private.tasks t
      WHERE t.visibility = 'team'
        AND t.status IN ('open', 'pending_review', 'done')
    )
    SELECT jsonb_build_object(
      'today', local_today,
      'actorId', p_actor_id,
      'counts', jsonb_build_object(
        'myOverdue', (SELECT count(*) FROM visible_rows WHERE is_mine AND is_overdue),
        'myOpen', (SELECT count(*) FROM visible_rows WHERE is_mine AND status = 'open'),
        'myPendingReview', (SELECT count(*) FROM visible_rows WHERE is_mine AND status = 'pending_review'),
        'teamOpen', (SELECT count(*) FROM visible_rows WHERE status = 'open')
      ),
      'tasks', coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', r.id,
            'title', r.title,
            'detail', r.detail,
            'assigneeUserId', r.assignee_user_id,
            'assigneeName', r.assignee_name,
            'visibility', r.visibility,
            'status', r.status,
            'dueDate', r.due_date,
            'isMine', r.is_mine,
            'isOverdue', r.is_overdue,
            'sourceType', r.source_type,
            'sourceNoteId', r.source_note_id,
            'sourceTitle', r.source_title,
            'submitNote', r.submit_note,
            'evidence', r.evidence,
            'submittedAt', r.submitted_at,
            'reviewNote', r.review_note,
            'reviewedAt', r.reviewed_at,
            'closedAt', r.closed_at,
            'createdAt', r.created_at,
            'updatedAt', r.updated_at
          )
          ORDER BY
            CASE WHEN r.is_mine THEN 0 ELSE 1 END,
            CASE r.status WHEN 'open' THEN 1 WHEN 'pending_review' THEN 2 ELSE 3 END,
            r.is_overdue DESC,
            r.due_date ASC NULLS LAST,
            r.created_at DESC
        )
        FROM visible_rows r
      ), '[]'::jsonb)
    )
  );
END
$fn$;

CREATE OR REPLACE FUNCTION public.assessment_manager_task_submit(
  p_task_id uuid,
  p_actor_id text,
  p_submit_note text,
  p_evidence text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_note text := btrim(coalesce(p_submit_note, ''));
  v_ev text := btrim(coalesce(p_evidence, ''));
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM assessment_private.task_assignees a
    WHERE a.user_id = p_actor_id AND a.role IN ('manager', 'marketing') AND a.active
  ) THEN
    RAISE EXCEPTION '无权操作经理任务' USING ERRCODE = '42501';
  END IF;

  IF length(v_note) < 2 OR length(v_note) > 500 OR length(v_ev) < 2 OR length(v_ev) > 500 THEN
    RAISE EXCEPTION '提交完成必须填写成果说明与可核查凭据（各 2–500 字）' USING ERRCODE = '22023';
  END IF;

  UPDATE assessment_private.tasks SET
    status = 'pending_review',
    submit_note = v_note,
    evidence = v_ev,
    submitted_by = p_actor_id,
    submitted_at = now(),
    updated_at = now()
  WHERE id = p_task_id
    AND assignee_user_id = p_actor_id
    AND visibility = 'team'
    AND status = 'open';

  IF NOT FOUND THEN
    RAISE EXCEPTION '仅可提交指派给自己的进行中公开任务' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object('ok', true, 'id', p_task_id, 'status', 'pending_review');
END
$fn$;

-- 本机自动化写入草稿池：director_only 同样不得自动绑定市场部责任人
CREATE OR REPLACE FUNCTION public.assessment_ingest_task_draft(p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_item jsonb;
  v_title text;
  v_detail text;
  v_hint text;
  v_vis text;
  v_due date;
  v_src_type text;
  v_src_note text;
  v_src_title text;
  v_dedupe text;
  v_a_id text;
  v_a_name text;
  v_a_role text;
  v_inserted integer := 0;
  v_skipped integer := 0;
  v_row_id uuid;
  v_raw_due text;
BEGIN
  IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION '待入库草稿须为不超过 100 条的数组' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_title := btrim(coalesce(v_item->>'title', ''));
    IF length(v_title) = 0 THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    IF length(v_title) > 160 THEN v_title := left(v_title, 160); END IF;
    v_detail := left(coalesce(v_item->>'detail', ''), 1000);
    v_vis := CASE WHEN coalesce(v_item->>'visibility', 'team') = 'director_only' THEN 'director_only' ELSE 'team' END;
    v_raw_due := nullif(btrim(coalesce(v_item->>'dueDate', '')), '');
    v_due := CASE WHEN v_raw_due ~ '^\d{4}-\d{2}-\d{2}$' THEN v_raw_due::date ELSE NULL END;
    v_src_type := CASE WHEN v_item->>'sourceType' IN ('getnote', 'local_whisper', 'manual', 'chat') THEN v_item->>'sourceType' ELSE 'getnote' END;
    v_src_note := nullif(btrim(coalesce(v_item->>'sourceNoteId', '')), '');
    v_src_title := left(coalesce(v_item->>'sourceTitle', ''), 200);
    v_dedupe := nullif(btrim(coalesce(v_item->>'dedupeKey', '')), '');

    v_hint := btrim(coalesce(v_item->>'assigneeHint', ''));
    v_a_id := NULL;
    v_a_name := '';
    v_a_role := NULL;
    IF v_hint <> '' THEN
      SELECT a.user_id, a.name, a.role INTO v_a_id, v_a_name, v_a_role
      FROM assessment_private.task_assignees a
      WHERE a.active AND (a.name = v_hint OR v_hint = ANY(a.aliases))
      ORDER BY a.sort_order
      LIMIT 1;
    END IF;
    IF v_vis = 'director_only' AND v_a_role IN ('manager', 'marketing') THEN
      v_a_id := NULL;
      v_a_name := '';
      v_a_role := NULL;
    END IF;

    v_row_id := NULL;
    IF v_dedupe IS NOT NULL THEN
      INSERT INTO assessment_private.tasks (
        title, detail, assignee_user_id, assignee_name, assignee_role,
        visibility, status, due_date, source_type, source_note_id, source_title, source_dedupe_key, created_by
      ) VALUES (
        v_title, v_detail, v_a_id, v_a_name, v_a_role,
        v_vis, 'draft', v_due, v_src_type, v_src_note, v_src_title, v_dedupe, 'automation_ingester'
      )
      ON CONFLICT (source_dedupe_key) DO NOTHING
      RETURNING id INTO v_row_id;
    ELSE
      INSERT INTO assessment_private.tasks (
        title, detail, assignee_user_id, assignee_name, assignee_role,
        visibility, status, due_date, source_type, source_note_id, source_title, created_by
      ) VALUES (
        v_title, v_detail, v_a_id, v_a_name, v_a_role,
        v_vis, 'draft', v_due, v_src_type, v_src_note, v_src_title, 'automation_ingester'
      )
      RETURNING id INTO v_row_id;
    END IF;

    IF v_row_id IS NOT NULL THEN
      v_inserted := v_inserted + 1;
    ELSE
      v_skipped := v_skipped + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('insertedCount', v_inserted, 'skippedCount', v_skipped);
END
$fn$;

-- 6. 同步写入 RPC（仅 assessment_task_ingester）：幂等 upsert 会议主档与配图，保护总监手动锁定；
--    不完整同步（contentComplete=false）原子保留既有成功版本、首次不完整强制 director_only 待审，
--    并对空逐字稿/空配图/空摘要的降级覆盖做 SQL 层防御性拦截。
CREATE OR REPLACE FUNCTION public.assessment_ingest_meeting_note(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_note_id text;
  v_title text;
  v_note_url text;
  v_note_type text;
  v_recorded_at timestamptz;
  v_duration_seconds integer;
  v_duration_text text;
  v_participants_text text;
  v_content_type_text text;
  v_recording_info jsonb;
  v_summary_md text;
  v_transcript_text text;
  v_chapters jsonb;
  v_quotes jsonb;
  v_triage_status text;
  v_triage_reason text;
  v_visibility text;
  v_force boolean;
  v_source_updated_at timestamptz;
  v_assets jsonb;
  v_asset jsonb;
  v_asset_id text;
  v_asset_ids text[] := ARRAY[]::text[];
  v_mime text;
  v_byte_size integer;
  v_sha text;
  v_b64 text;
  v_alt text;
  v_sort integer;
  v_existed boolean := false;
  v_stored_visibility text;
  v_locked boolean;
  v_asset_count integer := 0;
  v_raw_duration text;
  v_raw_recorded text;
  v_raw_updated text;
  v_complete boolean := false;
  v_incomplete_reason text;
  v_requested_visibility text;
  v_stored_triage_status text;
  v_stored_triage_reason text;
  v_existing_triage_status text;
  v_existing_triage_reason text;
  v_existing_transcript_chars integer := 0;
  v_existing_asset_count integer := 0;
  v_existing_summary_chars integer := 0;
  v_incoming_transcript text;
  v_incoming_summary text;
  v_incoming_asset_count integer := 0;
  v_degraded boolean := false;
  v_requested_complete boolean := false;
  v_incoming_transcript_blank boolean := false;
  v_incoming_summary_blank boolean := false;
  v_reason_parts text[];
  v_existing_hash text := '';
  v_incoming_hash text := '';
  v_final_visibility text := 'director_only';
  v_final_locked boolean := false;
  v_content_changed boolean := false;
  v_auto_publish_blocked boolean := false;
  v_decision_preserved boolean := false;
  v_actual_byte_size integer;
  v_actual_sha text;
  v_prevalidated_asset_ids text[] := ARRAY[]::text[];
BEGIN
  IF jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION '会议写入参数须为对象' USING ERRCODE = '22023';
  END IF;

  v_note_id := btrim(coalesce(v_payload->>'noteId', ''));
  IF v_note_id !~ '^[A-Za-z0-9_-]{4,80}$' THEN
    RAISE EXCEPTION '会议编号格式无效' USING ERRCODE = '22023';
  END IF;

  -- 完整性标记默认 false（失败关闭）：只有同步侧确认逐字稿与全部白名单配图均成功时才允许覆盖；所有同步一律默认仅总监可见、禁止自动公开；
  -- 数据库层独立复核：即使调用方传 contentComplete=true，空串/纯空白文稿或摘要仍判不完整（首次仅总监、既有成功版本保留）。
  v_requested_complete := lower(coalesce(p_payload->>'contentComplete', 'false')) IN ('true', 't', '1', 'yes');
  v_incomplete_reason := left(nullif(btrim(coalesce(p_payload->>'incompleteReason', '')), ''), 160);
  v_requested_visibility := btrim(coalesce(v_payload->>'visibility', ''));
  v_incoming_transcript := coalesce(v_payload->>'transcriptText', '');
  v_incoming_summary := coalesce(v_payload->>'summaryMd', '');
  -- 注意：btrim 默认只去空格，不去换行/制表符；此处用 [[:space:]] 覆盖空串与纯空白（空格/换行/制表符）。
  v_incoming_transcript_blank := v_incoming_transcript ~ '^[[:space:]]*$';
  v_incoming_summary_blank := v_incoming_summary ~ '^[[:space:]]*$';
  v_complete := v_requested_complete AND NOT v_incoming_transcript_blank AND NOT v_incoming_summary_blank;
  IF NOT v_complete THEN
    v_reason_parts := ARRAY[]::text[];
    IF v_incomplete_reason IS NOT NULL THEN
      v_reason_parts := array_cat(v_reason_parts, string_to_array(v_incomplete_reason, ';'));
    END IF;
    IF v_incoming_transcript_blank THEN
      v_reason_parts := array_append(v_reason_parts, 'transcript_empty');
    END IF;
    IF v_incoming_summary_blank THEN
      v_reason_parts := array_append(v_reason_parts, 'summary_empty');
    END IF;
    SELECT left(coalesce(nullif(string_agg(DISTINCT part, ';'), ''), 'sync_incomplete'), 160)
      INTO v_incomplete_reason
      FROM unnest(v_reason_parts) AS part;
  END IF;
  v_incoming_asset_count := CASE WHEN jsonb_typeof(v_payload->'assets') = 'array' THEN jsonb_array_length(v_payload->'assets') ELSE 0 END;
  v_assets := CASE WHEN jsonb_typeof(v_payload->'assets') = 'array' THEN v_payload->'assets' ELSE '[]'::jsonb END;
  IF jsonb_array_length(v_assets) > 12 THEN
    RAISE EXCEPTION '单场会议配图超过 12 张上限' USING ERRCODE = '22023';
  END IF;

  -- 配图入库前原子预校验：严格 base64 解码后，用数据库内置 decode/sha256 按实际字节重算长度与摘要，
  -- 与声明 byteSize/sha256 不一致立即报错回滚整条 RPC（尚未写入任何主档/配图，既有成功版本与公开/撤回决定保持不变）；
  -- 版本指纹随后也使用实际解码字节的 sha256 与长度，而非声明字段。
  FOR v_asset IN SELECT value FROM jsonb_array_elements(v_assets) LOOP
    v_asset_id := btrim(coalesce(v_asset->>'assetId', ''));
    IF v_asset_id !~ '^[a-z0-9_]{6,64}$' THEN
      RAISE EXCEPTION '会议配图编号格式无效' USING ERRCODE = '22023';
    END IF;
    IF v_asset_id = ANY(v_prevalidated_asset_ids) THEN
      RAISE EXCEPTION '会议配图编号重复' USING ERRCODE = '22023';
    END IF;
    v_prevalidated_asset_ids := array_append(v_prevalidated_asset_ids, v_asset_id);
    v_mime := btrim(coalesce(v_asset->>'mimeType', ''));
    IF v_mime NOT IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif') THEN
      RAISE EXCEPTION '会议配图格式无效' USING ERRCODE = '22023';
    END IF;
    v_byte_size := CASE WHEN coalesce(v_asset->>'byteSize', '') ~ '^\d{1,8}$' THEN (v_asset->>'byteSize')::integer ELSE 0 END;
    IF v_byte_size < 1 OR v_byte_size > 3145728 THEN
      RAISE EXCEPTION '会议配图大小超出 3 MiB 上限' USING ERRCODE = '22023';
    END IF;
    v_sha := btrim(coalesce(v_asset->>'sha256', ''));
    IF v_sha !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION '会议配图摘要无效' USING ERRCODE = '22023';
    END IF;
    v_b64 := coalesce(v_asset->>'contentBase64', '');
    IF length(v_b64) < 4 OR length(v_b64) > 4400000 OR v_b64 !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
      RAISE EXCEPTION '会议配图内容无效' USING ERRCODE = '22023';
    END IF;
    v_actual_byte_size := octet_length(decode(v_b64, 'base64'));
    v_actual_sha := encode(sha256(decode(v_b64, 'base64')), 'hex');
    IF v_actual_byte_size <> v_byte_size THEN
      RAISE EXCEPTION '会议配图实际字节长度与声明不一致' USING ERRCODE = '22023';
    END IF;
    IF v_actual_sha <> v_sha THEN
      RAISE EXCEPTION '会议配图实际 SHA-256 摘要与声明不一致' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- 行级锁：存在既有会议时先锁定该行再读取当前可见范围/锁定/内容指纹并判定，避免并发撤回或版本变更被旧快照覆盖
  SELECT visibility, visibility_locked_by_director, content_hash, triage_status, triage_reason, transcript_chars, length(summary_md)
    INTO v_stored_visibility, v_locked, v_existing_hash, v_existing_triage_status, v_existing_triage_reason,
         v_existing_transcript_chars, v_existing_summary_chars
  FROM assessment_private.meeting_notes
  WHERE note_id = v_note_id
  FOR UPDATE;
  v_existed := FOUND;
  IF v_existed THEN
    SELECT count(*)::int INTO v_existing_asset_count
    FROM assessment_private.meeting_note_assets WHERE note_id = v_note_id;
    -- 防御性降级检测：即使调用方误标 complete，也不允许用空白逐字稿/空配图/空白摘要覆盖既有成功版本。
    v_degraded := (v_existing_transcript_chars > 0 AND v_incoming_transcript_blank)
      OR (v_existing_asset_count > 0 AND v_incoming_asset_count = 0)
      OR (v_existing_summary_chars > 0 AND v_incoming_summary_blank);
    IF NOT v_complete OR v_degraded THEN
      -- 原子保留既有成功版本：不更新主档、不删除/不改动任何配图、不改 visibility（含总监手动公开/撤回锁定）。
      RETURN jsonb_build_object(
        'ok', true,
        'applied', false,
        'incomplete', true,
        'wasExisting', true,
        'preservedExisting', true,
        'noteId', v_note_id,
        'visibility', v_stored_visibility,
        'requestedVisibility', left(v_requested_visibility, 40),
        'visibilityLockedByDirector', v_locked,
        'visibilityOverrideBlocked', (
          v_locked
          AND left(v_requested_visibility, 40) <> v_stored_visibility
        ),
        'triageStatus', v_existing_triage_status,
        'triageReason', v_existing_triage_reason,
        'contentHash', v_existing_hash,
        'contentChanged', false,
        'decisionPreserved', v_locked,
        'autoPublishBlocked', (v_requested_visibility = 'team' OR lower(coalesce(v_payload->>'forceVisibility', 'false')) IN ('true', 't', '1', 'yes')),
        'forceVisibilityIgnored', lower(coalesce(v_payload->>'forceVisibility', 'false')) IN ('true', 't', '1', 'yes'),
        'requiresDirectorReview', (v_stored_visibility = 'director_only' AND NOT v_locked),
        'assetCount', v_existing_asset_count,
        'transcriptChars', v_existing_transcript_chars,
        'incompleteReason', CASE WHEN NOT v_complete THEN v_incomplete_reason ELSE 'degraded_update_blocked' END
      );
    END IF;
  END IF;

  v_title := btrim(coalesce(v_payload->>'title', ''));
  IF length(v_title) < 1 OR length(v_title) > 200 THEN
    RAISE EXCEPTION '会议标题须为 1–200 字' USING ERRCODE = '22023';
  END IF;
  v_note_url := left(coalesce(v_payload->>'noteUrl', ''), 500);
  IF v_note_url <> '' AND v_note_url !~ '^https://[^[:space:]]+$' THEN
    RAISE EXCEPTION '会议来源链接无效' USING ERRCODE = '22023';
  END IF;
  v_note_type := left(coalesce(nullif(btrim(v_payload->>'noteType'), ''), 'meeting'), 40);
  v_raw_recorded := nullif(btrim(coalesce(v_payload->>'recordedAt', '')), '');
  v_recorded_at := CASE WHEN v_raw_recorded IS NOT NULL THEN v_raw_recorded::timestamptz ELSE NULL END;
  v_raw_duration := nullif(btrim(coalesce(v_payload->>'durationSeconds', '')), '');
  v_duration_seconds := CASE
    WHEN v_raw_duration IS NOT NULL AND v_raw_duration ~ '^\d{1,6}$' AND v_raw_duration::integer <= 86400 THEN v_raw_duration::integer
    ELSE NULL
  END;
  v_duration_text := left(coalesce(v_payload->>'durationText', ''), 120);
  v_participants_text := left(coalesce(v_payload->>'participantsText', ''), 200);
  v_content_type_text := left(coalesce(v_payload->>'contentTypeText', ''), 120);
  v_recording_info := CASE WHEN jsonb_typeof(v_payload->'recordingInfo') = 'object' THEN v_payload->'recordingInfo' ELSE '{}'::jsonb END;
  v_summary_md := coalesce(v_payload->>'summaryMd', '');
  IF length(v_summary_md) > 200000 THEN
    RAISE EXCEPTION '会议总结超出长度上限' USING ERRCODE = '22023';
  END IF;
  v_transcript_text := coalesce(v_payload->>'transcriptText', '');
  IF length(v_transcript_text) > 600000 THEN
    RAISE EXCEPTION '逐字文稿超出长度上限' USING ERRCODE = '22023';
  END IF;
  v_chapters := CASE WHEN jsonb_typeof(v_payload->'chapters') = 'array' THEN v_payload->'chapters' ELSE '[]'::jsonb END;
  v_quotes := CASE WHEN jsonb_typeof(v_payload->'quotes') = 'array' THEN v_payload->'quotes' ELSE '[]'::jsonb END;
  v_triage_status := btrim(coalesce(v_payload->>'triageStatus', ''));
  IF v_triage_status NOT IN ('auto_team', 'sensitive', 'external', 'unclear') THEN
    RAISE EXCEPTION '会议分诊状态无效' USING ERRCODE = '22023';
  END IF;
  v_triage_reason := left(coalesce(v_payload->>'triageReason', ''), 300);
  v_visibility := btrim(coalesce(v_payload->>'visibility', ''));
  IF v_visibility NOT IN ('team', 'director_only') THEN
    RAISE EXCEPTION '会议可见范围仅支持向经理公开或仅总监可见' USING ERRCODE = '22023';
  END IF;
  v_requested_visibility := v_visibility;
  IF NOT v_complete THEN
    -- 首次不完整同步不得公开：强制 director_only，并把常规线索分类降级为待总监人工复核
    v_visibility := 'director_only';
    v_stored_triage_status := CASE WHEN v_triage_status = 'auto_team' THEN 'unclear' ELSE v_triage_status END;
    v_stored_triage_reason := left(
      CASE
        WHEN v_triage_status = 'auto_team'
          THEN '同步内容不完整（' || v_incomplete_reason || '），失败关闭仅总监可见'
        ELSE v_triage_reason || '；同步内容不完整（' || v_incomplete_reason || '）'
      END, 300);
  ELSE
    v_stored_triage_status := v_triage_status;
    v_stored_triage_reason := v_triage_reason;
  END IF;
  v_raw_updated := nullif(btrim(coalesce(v_payload->>'sourceUpdatedAt', '')), '');
  v_source_updated_at := CASE WHEN v_raw_updated IS NOT NULL THEN v_raw_updated::timestamptz ELSE NULL END;

  -- 内容指纹（与迁移回填口径一致）：覆盖标题/来源链接/类型/录制时间/时长/参会人/内容类型/录音信息/纪要/逐字稿/章节/金句/白板图实际解码字节 sha256 与长度及顺序；
  -- 任何可见内容变化都会使旧的人工公开确认失效，新内容必须由总监重新确认后才可公开。
  SELECT md5(
    v_title || E'\n' ||
    v_note_url || E'\n' ||
    v_note_type || E'\n' ||
    coalesce(extract(epoch from v_recorded_at)::bigint, 0)::text || E'\n' ||
    coalesce(v_duration_seconds::text, '') || E'\n' ||
    v_duration_text || E'\n' ||
    v_participants_text || E'\n' ||
    v_content_type_text || E'\n' ||
    coalesce(v_recording_info::text, '{}') || E'\n' ||
    v_summary_md || E'\n' ||
    v_transcript_text || E'\n' ||
    coalesce(v_chapters::text, '[]') || E'\n' ||
    coalesce(v_quotes::text, '[]') || E'\n' ||
    coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', btrim(coalesce(a->>'assetId', '')),
        'sha', encode(sha256(decode(btrim(coalesce(a->>'contentBase64', '')), 'base64')), 'hex'),
        'size', octet_length(decode(btrim(coalesce(a->>'contentBase64', '')), 'base64')),
        'alt', left(coalesce(nullif(a->>'altText', ''), '会议白板图'), 200),
        'sort', CASE WHEN coalesce(a->>'sortOrder', '') ~ '^\d{1,3}$' THEN least((a->>'sortOrder')::integer, 999) ELSE 0 END
      ) ORDER BY btrim(coalesce(a->>'assetId', '')))
      FROM jsonb_array_elements(v_assets) a
    ), '[]'::jsonb)::text
  ) INTO v_incoming_hash;

  v_force := lower(coalesce(v_payload->>'forceVisibility', 'false')) IN ('true', 't', '1', 'yes');
  v_auto_publish_blocked := (v_requested_visibility = 'team' OR v_force);
  IF v_existed THEN
    v_content_changed := (coalesce(v_existing_hash, '') IS DISTINCT FROM v_incoming_hash);
    IF v_locked AND NOT v_content_changed THEN
      -- 同版本重跑：保留总监已确认的公开或撤回决定及锁定时间（同步载荷不可覆盖）
      v_final_visibility := v_stored_visibility;
      v_final_locked := true;
      v_decision_preserved := true;
    ELSIF v_locked AND v_content_changed AND v_stored_visibility = 'director_only' THEN
      -- 人工撤回决定保留；新内容仍保持仅总监可见
      v_final_visibility := 'director_only';
      v_final_locked := true;
      v_decision_preserved := true;
    ELSE
      -- 首次写入、未人工确认、或内容已变化使旧公开确认失效：一律仅总监可见待确认
      v_final_visibility := 'director_only';
      v_final_locked := false;
    END IF;
  ELSE
    -- 所有新会议默认仅总监可见：分类仅作提示，同步载荷中的 visibility/forceVisibility 均不可自动公开
    v_final_visibility := 'director_only';
    v_final_locked := false;
  END IF;

  INSERT INTO assessment_private.meeting_notes (
    note_id, source, title, note_url, note_type, recorded_at, duration_seconds, duration_text,
    participants_text, content_type_text, recording_info, summary_md, transcript_text, transcript_chars,
    chapters, quotes, triage_status, triage_reason, visibility, visibility_locked_by_director, content_hash, source_updated_at
  ) VALUES (
    v_note_id, 'getnote', v_title, v_note_url, v_note_type, v_recorded_at, v_duration_seconds, v_duration_text,
    v_participants_text, v_content_type_text, v_recording_info, v_summary_md, v_transcript_text, length(v_transcript_text),
    v_chapters, v_quotes, v_stored_triage_status, v_stored_triage_reason, v_final_visibility, false, v_incoming_hash, v_source_updated_at
  )
  ON CONFLICT (note_id) DO UPDATE SET
    source = EXCLUDED.source,
    title = EXCLUDED.title,
    note_url = EXCLUDED.note_url,
    note_type = EXCLUDED.note_type,
    recorded_at = EXCLUDED.recorded_at,
    duration_seconds = EXCLUDED.duration_seconds,
    duration_text = EXCLUDED.duration_text,
    participants_text = EXCLUDED.participants_text,
    content_type_text = EXCLUDED.content_type_text,
    recording_info = EXCLUDED.recording_info,
    summary_md = EXCLUDED.summary_md,
    transcript_text = EXCLUDED.transcript_text,
    transcript_chars = EXCLUDED.transcript_chars,
    chapters = EXCLUDED.chapters,
    quotes = EXCLUDED.quotes,
    triage_status = EXCLUDED.triage_status,
    triage_reason = EXCLUDED.triage_reason,
    visibility = v_final_visibility,
    visibility_locked_by_director = CASE
      WHEN v_final_locked THEN assessment_private.meeting_notes.visibility_locked_by_director
      ELSE false
    END,
    visibility_locked_at = CASE
      WHEN v_final_locked THEN assessment_private.meeting_notes.visibility_locked_at
      ELSE NULL
    END,
    content_hash = v_incoming_hash,
    source_updated_at = EXCLUDED.source_updated_at,
    updated_at = now();

  SELECT visibility, visibility_locked_by_director INTO v_stored_visibility, v_locked
  FROM assessment_private.meeting_notes WHERE note_id = v_note_id;

  FOR v_asset IN SELECT value FROM jsonb_array_elements(v_assets) LOOP
    v_asset_id := btrim(coalesce(v_asset->>'assetId', ''));
    IF v_asset_id !~ '^[a-z0-9_]{6,64}$' THEN
      RAISE EXCEPTION '会议配图编号格式无效' USING ERRCODE = '22023';
    END IF;
    IF v_asset_id = ANY(v_asset_ids) THEN
      RAISE EXCEPTION '会议配图编号重复' USING ERRCODE = '22023';
    END IF;
    v_mime := btrim(coalesce(v_asset->>'mimeType', ''));
    IF v_mime NOT IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif') THEN
      RAISE EXCEPTION '会议配图格式无效' USING ERRCODE = '22023';
    END IF;
    v_byte_size := CASE WHEN coalesce(v_asset->>'byteSize', '') ~ '^\d{1,8}$' THEN (v_asset->>'byteSize')::integer ELSE 0 END;
    IF v_byte_size < 1 OR v_byte_size > 3145728 THEN
      RAISE EXCEPTION '会议配图大小超出 3 MiB 上限' USING ERRCODE = '22023';
    END IF;
    v_sha := btrim(coalesce(v_asset->>'sha256', ''));
    IF v_sha !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION '会议配图摘要无效' USING ERRCODE = '22023';
    END IF;
    v_b64 := coalesce(v_asset->>'contentBase64', '');
    IF length(v_b64) < 4 OR length(v_b64) > 4400000 OR v_b64 !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
      RAISE EXCEPTION '会议配图内容无效' USING ERRCODE = '22023';
    END IF;
    IF octet_length(decode(v_b64, 'base64')) <> v_byte_size THEN
      RAISE EXCEPTION '会议配图大小校验失败' USING ERRCODE = '22023';
    END IF;
    v_alt := left(coalesce(nullif(v_asset->>'altText', ''), '会议白板图'), 200);
    v_sort := CASE WHEN coalesce(v_asset->>'sortOrder', '') ~ '^\d{1,3}$' THEN least((v_asset->>'sortOrder')::integer, 999) ELSE 0 END;
    v_asset_ids := array_append(v_asset_ids, v_asset_id);
    INSERT INTO assessment_private.meeting_note_assets (
      note_id, asset_id, kind, source_url, mime_type, byte_size, sha256, alt_text, sort_order, content_base64
    ) VALUES (
      v_note_id, v_asset_id, 'image', left(coalesce(v_asset->>'sourceUrl', ''), 2000), v_mime, v_byte_size, v_sha, v_alt, v_sort, v_b64
    )
    ON CONFLICT (note_id, asset_id) DO UPDATE SET
      mime_type = EXCLUDED.mime_type,
      byte_size = EXCLUDED.byte_size,
      sha256 = EXCLUDED.sha256,
      source_url = EXCLUDED.source_url,
      alt_text = EXCLUDED.alt_text,
      sort_order = EXCLUDED.sort_order,
      content_base64 = EXCLUDED.content_base64,
      updated_at = now();
    v_asset_count := v_asset_count + 1;
  END LOOP;

  -- 仅在完整同步时清理过期配图；不完整同步永不删除既有配图
  IF v_complete THEN
    DELETE FROM assessment_private.meeting_note_assets a
    WHERE a.note_id = v_note_id AND NOT (a.asset_id = ANY(v_asset_ids));
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'applied', true,
    'incomplete', NOT v_complete,
    'preservedExisting', false,
    'noteId', v_note_id,
    'wasExisting', v_existed,
    'visibility', v_stored_visibility,
    'requestedVisibility', v_requested_visibility,
    'visibilityLockedByDirector', v_locked,
    'visibilityOverrideBlocked', v_requested_visibility <> v_stored_visibility,
    'contentHash', v_incoming_hash,
    'contentChanged', v_content_changed,
    'decisionPreserved', v_decision_preserved,
    'autoPublishBlocked', v_auto_publish_blocked,
    'forceVisibilityIgnored', v_force,
    'requiresDirectorReview', (v_stored_visibility = 'director_only' AND NOT v_locked),
    'triageStatus', v_stored_triage_status,
    'triageReason', v_stored_triage_reason,
    'assetCount', v_asset_count,
    'transcriptChars', length(v_transcript_text),
    'incompleteReason', CASE WHEN v_complete THEN '' ELSE v_incomplete_reason END
  );
END
$fn$;

-- 7. 总监端会议 RPC（仅 assessment_director_reader）
CREATE OR REPLACE FUNCTION public.assessment_director_meetings_list(p_filter text DEFAULT 'all')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  local_today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  v_filter text := nullif(btrim(coalesce(p_filter, '')), '');
BEGIN
  IF v_filter IS NOT NULL AND v_filter NOT IN ('all', 'team', 'director_only') THEN
    RAISE EXCEPTION '会议筛选参数无效' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object(
    'today', local_today,
    'counts', jsonb_build_object(
      'all', (SELECT count(*) FROM assessment_private.meeting_notes),
      'team', (SELECT count(*) FROM assessment_private.meeting_notes WHERE visibility = 'team'),
      'director_only', (SELECT count(*) FROM assessment_private.meeting_notes WHERE visibility = 'director_only')
    ),
    'meetings', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'noteId', m.note_id,
          'title', m.title,
          'noteUrl', m.note_url,
          'noteType', m.note_type,
          'recordedAt', m.recorded_at,
          'durationSeconds', m.duration_seconds,
          'durationText', m.duration_text,
          'participantsText', m.participants_text,
          'contentTypeText', m.content_type_text,
          'recordingInfo', m.recording_info,
          'summaryMd', m.summary_md,
          'transcriptChars', m.transcript_chars,
          'transcriptAvailable', (m.transcript_chars > 0),
          'chapters', m.chapters,
          'quotes', m.quotes,
          'triageStatus', m.triage_status,
          'triageReason', m.triage_reason,
          'visibility', m.visibility,
          'version', m.content_hash,
          'contentHash', m.content_hash,
          'visibilityLockedByDirector', m.visibility_locked_by_director,
          'visibilityLockedAt', m.visibility_locked_at,
          'sourceUpdatedAt', m.source_updated_at,
          'createdAt', m.created_at,
          'updatedAt', m.updated_at,
          'assets', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'assetId', a.asset_id,
              'mimeType', a.mime_type,
              'byteSize', a.byte_size,
              'altText', a.alt_text,
              'sortOrder', a.sort_order,
              'url', '/assessment/api/tasks/meetings/' || m.note_id || '/assets/' || a.asset_id
            ) ORDER BY a.sort_order, a.asset_id)
            FROM assessment_private.meeting_note_assets a
            WHERE a.note_id = m.note_id
          ), '[]'::jsonb)
        )
        ORDER BY m.recorded_at DESC NULLS LAST, m.created_at DESC, m.note_id DESC
      )
      FROM assessment_private.meeting_notes m
      WHERE (v_filter IS NULL OR v_filter = 'all' OR m.visibility = v_filter)
    ), '[]'::jsonb)
  );
END
$fn$;

CREATE OR REPLACE FUNCTION public.assessment_director_meeting_detail(p_note_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_note_id text := btrim(coalesce(p_note_id, ''));
  v_result jsonb;
BEGIN
  IF v_note_id !~ '^[A-Za-z0-9_-]{4,80}$' THEN
    RAISE EXCEPTION '会议编号格式无效' USING ERRCODE = '22023';
  END IF;
  SELECT jsonb_build_object(
    'noteId', m.note_id,
    'title', m.title,
    'noteUrl', m.note_url,
    'noteType', m.note_type,
    'recordedAt', m.recorded_at,
    'durationSeconds', m.duration_seconds,
    'durationText', m.duration_text,
    'participantsText', m.participants_text,
    'contentTypeText', m.content_type_text,
    'recordingInfo', m.recording_info,
    'summaryMd', m.summary_md,
    'transcriptText', m.transcript_text,
    'transcriptChars', m.transcript_chars,
    'transcriptAvailable', (m.transcript_chars > 0),
    'chapters', m.chapters,
    'quotes', m.quotes,
    'triageStatus', m.triage_status,
    'triageReason', m.triage_reason,
    'visibility', m.visibility,
    'version', m.content_hash,
    'contentHash', m.content_hash,
    'visibilityLockedByDirector', m.visibility_locked_by_director,
    'visibilityLockedAt', m.visibility_locked_at,
    'sourceUpdatedAt', m.source_updated_at,
    'createdAt', m.created_at,
    'updatedAt', m.updated_at,
    'assets', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'assetId', a.asset_id,
        'mimeType', a.mime_type,
        'byteSize', a.byte_size,
        'altText', a.alt_text,
        'sortOrder', a.sort_order,
        'url', '/assessment/api/tasks/meetings/' || m.note_id || '/assets/' || a.asset_id
      ) ORDER BY a.sort_order, a.asset_id)
      FROM assessment_private.meeting_note_assets a
      WHERE a.note_id = m.note_id
    ), '[]'::jsonb)
  ) INTO v_result
  FROM assessment_private.meeting_notes m
  WHERE m.note_id = v_note_id;
  IF v_result IS NULL THEN
    RAISE EXCEPTION '会议纪要不存在' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_result;
END
$fn$;

CREATE OR REPLACE FUNCTION public.assessment_director_meeting_mutate(p_action text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_action text := btrim(coalesce(p_action, ''));
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_note_id text := btrim(coalesce(v_payload->>'noteId', ''));
  v_visibility text := btrim(coalesce(v_payload->>'visibility', ''));
  v_expected_version text := btrim(coalesce(
    nullif(v_payload->>'version', ''),
    nullif(v_payload->>'contentHash', ''),
    nullif(v_payload->>'expectedVersion', ''),
    nullif(v_payload->>'content_hash', ''),
    ''
  ));
  v_current_version text;
  v_updated timestamptz;
BEGIN
  IF v_action <> 'set_visibility' THEN
    RAISE EXCEPTION '不支持的会议操作类型' USING ERRCODE = '22023';
  END IF;
  IF v_note_id !~ '^[A-Za-z0-9_-]{4,80}$' THEN
    RAISE EXCEPTION '会议编号格式无效' USING ERRCODE = '22023';
  END IF;
  IF v_visibility NOT IN ('team', 'director_only') THEN
    RAISE EXCEPTION '会议可见范围仅支持向经理公开或仅总监可见' USING ERRCODE = '22023';
  END IF;
  IF v_visibility = 'team' THEN
    -- 公开必须在同一条 UPDATE 内比对版本：缺失版本拒绝；版本过期（后台同步已更新内容）拒绝且不改任何状态
    IF v_expected_version = '' THEN
      RAISE EXCEPTION '公开会议必须携带当前查看的内容版本，请重新查看并确认' USING ERRCODE = '22023';
    END IF;
    UPDATE assessment_private.meeting_notes SET
      visibility = 'team',
      visibility_locked_by_director = true,
      visibility_locked_at = now(),
      updated_at = now()
    WHERE note_id = v_note_id AND content_hash = v_expected_version
    RETURNING updated_at, content_hash INTO v_updated, v_current_version;
    IF NOT FOUND THEN
      SELECT content_hash INTO v_current_version FROM assessment_private.meeting_notes WHERE note_id = v_note_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION '会议纪要不存在' USING ERRCODE = 'P0002';
      END IF;
      RAISE EXCEPTION '会议内容已更新为较新版本，请重新查看并确认后再公开' USING ERRCODE = '40001';
    END IF;
  ELSE
    -- 撤回为仅总监可见属于安全方向，始终立即执行，不要求版本匹配（旧页面/旧调用也可立即撤回）
    UPDATE assessment_private.meeting_notes SET
      visibility = 'director_only',
      visibility_locked_by_director = true,
      visibility_locked_at = now(),
      updated_at = now()
    WHERE note_id = v_note_id
    RETURNING updated_at, content_hash INTO v_updated, v_current_version;
    IF NOT FOUND THEN
      RAISE EXCEPTION '会议纪要不存在' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  RETURN jsonb_build_object(
    'ok', true,
    'noteId', v_note_id,
    'visibility', v_visibility,
    'visibilityLockedByDirector', true,
    'updatedAt', v_updated,
    'version', v_current_version,
    'contentHash', v_current_version
  );
END
$fn$;

CREATE OR REPLACE FUNCTION public.assessment_director_meeting_asset_get(p_note_id text, p_asset_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_note_id text := btrim(coalesce(p_note_id, ''));
  v_asset_id text := btrim(coalesce(p_asset_id, ''));
  v_result jsonb;
BEGIN
  IF v_note_id !~ '^[A-Za-z0-9_-]{4,80}$' OR v_asset_id !~ '^[a-z0-9_]{6,64}$' THEN
    RAISE EXCEPTION '会议配图不存在' USING ERRCODE = 'P0002';
  END IF;
  SELECT jsonb_build_object(
    'noteId', a.note_id,
    'assetId', a.asset_id,
    'mimeType', a.mime_type,
    'byteSize', a.byte_size,
    'sha256', a.sha256,
    'contentBase64', a.content_base64
  ) INTO v_result
  FROM assessment_private.meeting_note_assets a
  WHERE a.note_id = v_note_id AND a.asset_id = v_asset_id;
  IF v_result IS NULL THEN
    RAISE EXCEPTION '会议配图不存在' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_result;
END
$fn$;

-- 8. 经理端会议 RPC（仅 assessment_manager_reader）：SQL 层硬性强制 visibility = 'team'
CREATE OR REPLACE FUNCTION public.assessment_manager_meetings_list(p_actor_id text, p_limit integer DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  local_today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM assessment_private.task_assignees a
    WHERE a.user_id = v_actor AND a.role IN ('manager', 'marketing') AND a.active
  ) THEN
    RAISE EXCEPTION '仅经理或任务盯办白名单账号可查看会议纪要' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'today', local_today,
    'actorId', v_actor,
    'counts', jsonb_build_object(
      'team', (SELECT count(*) FROM assessment_private.meeting_notes WHERE visibility = 'team')
    ),
    'meetings', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'noteId', m.note_id,
          'title', m.title,
          'noteUrl', m.note_url,
          'noteType', m.note_type,
          'recordedAt', m.recorded_at,
          'durationSeconds', m.duration_seconds,
          'durationText', m.duration_text,
          'participantsText', m.participants_text,
          'contentTypeText', m.content_type_text,
          'recordingInfo', m.recording_info,
          'summaryMd', m.summary_md,
          'transcriptChars', m.transcript_chars,
          'transcriptAvailable', (m.transcript_chars > 0),
          'chapters', m.chapters,
          'quotes', m.quotes,
          'visibility', m.visibility,
          'sourceUpdatedAt', m.source_updated_at,
          'createdAt', m.created_at,
          'updatedAt', m.updated_at,
          'assets', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'assetId', a.asset_id,
              'mimeType', a.mime_type,
              'byteSize', a.byte_size,
              'altText', a.alt_text,
              'sortOrder', a.sort_order,
              'url', '/assessment/api/tasks/meetings/' || m.note_id || '/assets/' || a.asset_id
            ) ORDER BY a.sort_order, a.asset_id)
            FROM assessment_private.meeting_note_assets a
            WHERE a.note_id = m.note_id
          ), '[]'::jsonb),
          -- 关联任务统计严格只计 visibility='team' 且 open/pending_review/done，绝不计入 draft 或 director_only
          'taskStats', jsonb_build_object(
            'myOpen', (
              SELECT count(*) FROM assessment_private.tasks t
              WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'open' AND t.assignee_user_id = v_actor
            ),
            'myPendingReview', (
              SELECT count(*) FROM assessment_private.tasks t
              WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'pending_review' AND t.assignee_user_id = v_actor
            ),
            'myDone', (
              SELECT count(*) FROM assessment_private.tasks t
              WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'done' AND t.assignee_user_id = v_actor
            ),
            'teamOpen', (
              SELECT count(*) FROM assessment_private.tasks t
              WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'open'
            ),
            'teamTotal', (
              SELECT count(*) FROM assessment_private.tasks t
              WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status IN ('open', 'pending_review', 'done')
            )
          )
        )
        ORDER BY m.recorded_at DESC NULLS LAST, m.created_at DESC, m.note_id DESC
      )
      FROM (
        SELECT mn.*
        FROM assessment_private.meeting_notes mn
        WHERE mn.visibility = 'team'
        ORDER BY mn.recorded_at DESC NULLS LAST, mn.created_at DESC, mn.note_id DESC
        LIMIT v_limit
      ) m
    ), '[]'::jsonb)
  );
END
$fn$;

CREATE OR REPLACE FUNCTION public.assessment_manager_meeting_detail(p_note_id text, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_note_id text := btrim(coalesce(p_note_id, ''));
  v_actor text := btrim(coalesce(p_actor_id, ''));
  v_result jsonb;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM assessment_private.task_assignees a
    WHERE a.user_id = v_actor AND a.role IN ('manager', 'marketing') AND a.active
  ) THEN
    RAISE EXCEPTION '仅经理或任务盯办白名单账号可查看会议纪要' USING ERRCODE = '42501';
  END IF;
  IF v_note_id !~ '^[A-Za-z0-9_-]{4,80}$' THEN
    RAISE EXCEPTION '会议纪要不存在或未向经理公开' USING ERRCODE = 'P0002';
  END IF;
  SELECT jsonb_build_object(
    'noteId', m.note_id,
    'title', m.title,
    'noteUrl', m.note_url,
    'noteType', m.note_type,
    'recordedAt', m.recorded_at,
    'durationSeconds', m.duration_seconds,
    'durationText', m.duration_text,
    'participantsText', m.participants_text,
    'contentTypeText', m.content_type_text,
    'recordingInfo', m.recording_info,
    'summaryMd', m.summary_md,
    'transcriptText', m.transcript_text,
    'transcriptChars', m.transcript_chars,
    'transcriptAvailable', (m.transcript_chars > 0),
    'chapters', m.chapters,
    'quotes', m.quotes,
    'visibility', m.visibility,
    'sourceUpdatedAt', m.source_updated_at,
    'createdAt', m.created_at,
    'updatedAt', m.updated_at,
    'assets', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'assetId', a.asset_id,
        'mimeType', a.mime_type,
        'byteSize', a.byte_size,
        'altText', a.alt_text,
        'sortOrder', a.sort_order,
        'url', '/assessment/api/tasks/meetings/' || m.note_id || '/assets/' || a.asset_id
      ) ORDER BY a.sort_order, a.asset_id)
      FROM assessment_private.meeting_note_assets a
      WHERE a.note_id = m.note_id
    ), '[]'::jsonb),
    'taskStats', jsonb_build_object(
      'myOpen', (
        SELECT count(*) FROM assessment_private.tasks t
        WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'open' AND t.assignee_user_id = v_actor
      ),
      'myPendingReview', (
        SELECT count(*) FROM assessment_private.tasks t
        WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'pending_review' AND t.assignee_user_id = v_actor
      ),
      'myDone', (
        SELECT count(*) FROM assessment_private.tasks t
        WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'done' AND t.assignee_user_id = v_actor
      ),
      'teamOpen', (
        SELECT count(*) FROM assessment_private.tasks t
        WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status = 'open'
      ),
      'teamTotal', (
        SELECT count(*) FROM assessment_private.tasks t
        WHERE t.source_note_id = m.note_id AND t.visibility = 'team' AND t.status IN ('open', 'pending_review', 'done')
      )
    )
  ) INTO v_result
  FROM assessment_private.meeting_notes m
  WHERE m.note_id = v_note_id AND m.visibility = 'team';
  IF v_result IS NULL THEN
    RAISE EXCEPTION '会议纪要不存在或未向经理公开' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_result;
END
$fn$;

CREATE OR REPLACE FUNCTION public.assessment_manager_meeting_asset_get(p_note_id text, p_asset_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_note_id text := btrim(coalesce(p_note_id, ''));
  v_asset_id text := btrim(coalesce(p_asset_id, ''));
  v_result jsonb;
BEGIN
  IF v_note_id !~ '^[A-Za-z0-9_-]{4,80}$' OR v_asset_id !~ '^[a-z0-9_]{6,64}$' THEN
    RAISE EXCEPTION '会议配图不存在或未公开' USING ERRCODE = 'P0002';
  END IF;
  SELECT jsonb_build_object(
    'noteId', a.note_id,
    'assetId', a.asset_id,
    'mimeType', a.mime_type,
    'byteSize', a.byte_size,
    'sha256', a.sha256,
    'contentBase64', a.content_base64
  ) INTO v_result
  FROM assessment_private.meeting_note_assets a
  JOIN assessment_private.meeting_notes m ON m.note_id = a.note_id AND m.visibility = 'team'
  WHERE a.note_id = v_note_id AND a.asset_id = v_asset_id;
  IF v_result IS NULL THEN
    RAISE EXCEPTION '会议配图不存在或未公开' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_result;
END
$fn$;

-- 9. 权限矩阵：先全收回，再按角色逐一授权
REVOKE ALL ON FUNCTION
  public.assessment_ingest_meeting_note(jsonb),
  public.assessment_director_meetings_list(text),
  public.assessment_director_meeting_detail(text),
  public.assessment_director_meeting_mutate(text, jsonb),
  public.assessment_director_meeting_asset_get(text, text),
  public.assessment_manager_meetings_list(text, integer),
  public.assessment_manager_meeting_detail(text, text),
  public.assessment_manager_meeting_asset_get(text, text)
FROM PUBLIC, anon, authenticated, service_role,
     assessment_director_reader, assessment_manager_reader, assessment_task_ingester;

DO $revoke_extra_functions$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['marketing_bff', 'crm_pool_bff'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION public.assessment_ingest_meeting_note(jsonb), public.assessment_director_meetings_list(text), public.assessment_director_meeting_detail(text), public.assessment_director_meeting_mutate(text, jsonb), public.assessment_director_meeting_asset_get(text, text), public.assessment_manager_meetings_list(text, integer), public.assessment_manager_meeting_detail(text, text), public.assessment_manager_meeting_asset_get(text, text) FROM %I',
        v_role
      );
    END IF;
  END LOOP;
END
$revoke_extra_functions$;

GRANT EXECUTE ON FUNCTION public.assessment_ingest_meeting_note(jsonb) TO assessment_task_ingester;

GRANT EXECUTE ON FUNCTION
  public.assessment_director_meetings_list(text),
  public.assessment_director_meeting_detail(text),
  public.assessment_director_meeting_mutate(text, jsonb),
  public.assessment_director_meeting_asset_get(text, text)
TO assessment_director_reader;

GRANT EXECUTE ON FUNCTION
  public.assessment_manager_meetings_list(text, integer),
  public.assessment_manager_meeting_detail(text, text),
  public.assessment_manager_meeting_asset_get(text, text)
TO assessment_manager_reader;

-- 10. 迁移内自检：RLS / 零 policy / 权限矩阵 / SECURITY DEFINER + search_path / 约束
DO $verify_meeting_notes_matrix$
DECLARE
  v_role text;
  v_table text;
  v_priv text;
  v_idx integer;
  v_fn text;
  v_owner text;
  v_fns text[] := ARRAY[
    'public.assessment_ingest_meeting_note(jsonb)',
    'public.assessment_director_meetings_list(text)',
    'public.assessment_director_meeting_detail(text)',
    'public.assessment_director_meeting_mutate(text, jsonb)',
    'public.assessment_director_meeting_asset_get(text, text)',
    'public.assessment_manager_meetings_list(text, integer)',
    'public.assessment_manager_meeting_detail(text, text)',
    'public.assessment_manager_meeting_asset_get(text, text)'
  ];
  v_owners text[] := ARRAY[
    'assessment_task_ingester',
    'assessment_director_reader',
    'assessment_director_reader',
    'assessment_director_reader',
    'assessment_director_reader',
    'assessment_manager_reader',
    'assessment_manager_reader',
    'assessment_manager_reader'
  ];
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'assessment_private' AND c.relkind = 'r'
        AND c.relname IN ('meeting_notes', 'meeting_note_assets')) <> 2 THEN
    RAISE EXCEPTION '会议纪要两张表未全部创建';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'assessment_private.meeting_notes'::regclass
      AND attname = 'content_hash' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'meeting_notes 缺少 content_hash 内容指纹列';
  END IF;
  IF position('content_hash' in pg_get_functiondef('public.assessment_director_meeting_mutate(text,jsonb)'::regprocedure)) = 0
     OR position('40001' in pg_get_functiondef('public.assessment_director_meeting_mutate(text,jsonb)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION '总监会议公开 RPC 必须在同一条 UPDATE 中比对 content_hash 并拒绝过期版本';
  END IF;
  IF position('sha256(decode' in replace(pg_get_functiondef('public.assessment_ingest_meeting_note(jsonb)'::regprocedure), ' ', '')) = 0
     OR position('FORUPDATE' in replace(upper(pg_get_functiondef('public.assessment_ingest_meeting_note(jsonb)'::regprocedure)), ' ', '')) = 0 THEN
    RAISE EXCEPTION '会议同步写入 RPC 必须按实际解码字节计算 sha256 并在判定前锁定既有会议行';
  END IF;
  -- 迁移后不得存在未经总监人工确认锁定的公开记录（旧自动公开已转仅总监待审）
  IF EXISTS (
    SELECT 1 FROM assessment_private.meeting_notes
    WHERE visibility = 'team' AND NOT visibility_locked_by_director
  ) THEN
    RAISE EXCEPTION '存在无总监人工确认锁定的公开会议记录';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'assessment_private' AND c.relkind = 'r'
      AND c.relname IN ('meeting_notes', 'meeting_note_assets') AND NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION '会议纪要表未全部启用 RLS';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'assessment_private' AND tablename IN ('meeting_notes', 'meeting_note_assets')) THEN
    RAISE EXCEPTION '会议纪要表不应存在任何 RLS policy';
  END IF;

  FOR v_role IN
    SELECT rolname FROM pg_roles
    WHERE rolname IN (
      'anon', 'authenticated', 'service_role', 'assessment_director_reader',
      'assessment_manager_reader', 'assessment_task_ingester', 'marketing_bff', 'crm_pool_bff'
    )
  LOOP
    IF has_schema_privilege(v_role, 'assessment_private', 'USAGE')
       OR has_schema_privilege(v_role, 'assessment_private', 'CREATE') THEN
      RAISE EXCEPTION 'assessment_private schema 存在越权授权: %', v_role;
    END IF;
    FOREACH v_table IN ARRAY ARRAY['assessment_private.meeting_notes', 'assessment_private.meeting_note_assets'] LOOP
      FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(v_role, v_table, v_priv) THEN
          RAISE EXCEPTION '会议纪要表存在越权直读/直写授权: % % %', v_role, v_table, v_priv;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  FOR v_idx IN 1..array_length(v_fns, 1) LOOP
    v_fn := v_fns[v_idx];
    v_owner := v_owners[v_idx];
    IF to_regprocedure(v_fn) IS NULL THEN
      RAISE EXCEPTION '缺少会议纪要 RPC: %', v_fn;
    END IF;
    IF NOT has_function_privilege(v_owner, v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION '会议纪要 RPC 未授予预期角色: % -> %', v_fn, v_owner;
    END IF;
    FOR v_role IN
      SELECT rolname FROM pg_roles
      WHERE rolname IN (
        'anon', 'authenticated', 'service_role', 'assessment_director_reader',
        'assessment_manager_reader', 'assessment_task_ingester', 'marketing_bff', 'crm_pool_bff'
      )
    LOOP
      IF v_role <> v_owner AND has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION '会议纪要 RPC 权限矩阵异常: % 不应可被 % 执行', v_fn, v_role;
      END IF;
    END LOOP;
    IF EXISTS (
      SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
      WHERE p.oid = v_fn::regprocedure AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION '会议纪要 RPC 不应向 PUBLIC 授予 EXECUTE: %', v_fn;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = v_fn::regprocedure
        AND p.prosecdef = true
        AND coalesce('search_path=pg_catalog' = ANY(p.proconfig), false)
    ) THEN
      RAISE EXCEPTION '会议纪要 RPC 必须为 SECURITY DEFINER 且 SET search_path = pg_catalog: %', v_fn;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'assessment_private.task_assignees'::regclass
      AND conname = 'task_assignees_role_check'
      AND pg_get_constraintdef(oid) LIKE '%marketing%'
  ) THEN
    RAISE EXCEPTION 'task_assignees 角色约束未兼容 marketing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'assessment_private.tasks'::regclass
      AND conname = 'tasks_assignee_role_check'
      AND pg_get_constraintdef(oid) LIKE '%marketing%'
  ) THEN
    RAISE EXCEPTION 'tasks.assignee_role 约束未兼容 marketing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'assessment_private.tasks'::regclass
      AND conname = 'tasks_no_private_for_manager'
      AND pg_get_constraintdef(oid) LIKE '%marketing%'
  ) THEN
    RAISE EXCEPTION 'tasks_no_private_for_manager 未禁止 director_only 指派给 marketing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM assessment_private.task_assignees
    WHERE user_id = 'marketing_ranmengting' AND role = 'marketing' AND active
  ) THEN
    RAISE EXCEPTION '缺少受控市场部负责人责任人档案 marketing_ranmengting';
  END IF;
END
$verify_meeting_notes_matrix$;

COMMIT;

NOTIFY pgrst, 'reload schema';
