-- 事项 86 · 任务盯办会议纪要 / 白板配图 / 逐字文稿 回退脚本
-- 用法：仅在撤销本迁移时由 DBA 在维护窗口执行；执行前先备份（pg_dump -n assessment_private）。
-- 范围：只删除本迁移新增的 8 个会议纪要 RPC 与 meeting_notes / meeting_note_assets 两张表；
--       清理本迁移新增的 marketing 责任人任务行（不动既有 admin/manager 任务、不触碰其他对象）；
--       恢复 assessment_manager_tasks_list / assessment_manager_task_submit / assessment_ingest_task_draft 原始定义与
--       task_assignees / tasks 原始 CHECK 约束。
-- 幂等：可重复执行；末尾 NOTIFY pgrst 重载 schema 缓存。

BEGIN;

DROP FUNCTION IF EXISTS public.assessment_ingest_meeting_note(jsonb);
DROP FUNCTION IF EXISTS public.assessment_director_meeting_asset_get(text, text);
DROP FUNCTION IF EXISTS public.assessment_director_meeting_mutate(text, jsonb);
DROP FUNCTION IF EXISTS public.assessment_director_meeting_detail(text);
DROP FUNCTION IF EXISTS public.assessment_director_meetings_list(text);
DROP FUNCTION IF EXISTS public.assessment_manager_meeting_asset_get(text, text);
DROP FUNCTION IF EXISTS public.assessment_manager_meeting_detail(text, text);
DROP FUNCTION IF EXISTS public.assessment_manager_meetings_list(text, integer);

DROP TABLE IF EXISTS assessment_private.meeting_note_assets;
DROP TABLE IF EXISTS assessment_private.meeting_notes;

-- 仅清理本迁移新增的 marketing 责任人数据，随后恢复原始约束
DELETE FROM assessment_private.tasks WHERE assignee_role = 'marketing';
DELETE FROM assessment_private.task_assignees WHERE role = 'marketing';

ALTER TABLE assessment_private.tasks DROP CONSTRAINT IF EXISTS tasks_no_private_for_manager;
ALTER TABLE assessment_private.tasks
  ADD CONSTRAINT tasks_no_private_for_manager CHECK (NOT (visibility = 'director_only' AND assignee_role = 'manager'));

ALTER TABLE assessment_private.tasks DROP CONSTRAINT IF EXISTS tasks_assignee_role_check;
ALTER TABLE assessment_private.tasks
  ADD CONSTRAINT tasks_assignee_role_check CHECK (assignee_role IS NULL OR assignee_role IN ('admin', 'manager'));

ALTER TABLE assessment_private.task_assignees DROP CONSTRAINT IF EXISTS task_assignees_role_check;
ALTER TABLE assessment_private.task_assignees
  ADD CONSTRAINT task_assignees_role_check CHECK (role IN ('admin', 'manager'));

-- 恢复 assessment_manager_tasks_list 原始定义（仅 role = 'manager'，不含 sourceNoteId 输出）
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
    WHERE a.user_id = p_actor_id AND a.role = 'manager' AND a.active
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

-- 恢复 assessment_manager_task_submit 原始定义（仅 role = 'manager'）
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
    WHERE a.user_id = p_actor_id AND a.role = 'manager' AND a.active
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

-- 恢复 assessment_ingest_task_draft 原始定义（director_only 仅拦截 manager）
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
    IF v_vis = 'director_only' AND v_a_role = 'manager' THEN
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

DO $verify_meeting_notes_rollback$
DECLARE
  v_fn text;
BEGIN
  IF to_regclass('assessment_private.meeting_notes') IS NOT NULL
     OR to_regclass('assessment_private.meeting_note_assets') IS NOT NULL THEN
    RAISE EXCEPTION '会议纪要表未完全移除';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[
    'public.assessment_ingest_meeting_note(jsonb)',
    'public.assessment_director_meetings_list(text)',
    'public.assessment_director_meeting_detail(text)',
    'public.assessment_director_meeting_mutate(text, jsonb)',
    'public.assessment_director_meeting_asset_get(text, text)',
    'public.assessment_manager_meetings_list(text, integer)',
    'public.assessment_manager_meeting_detail(text, text)',
    'public.assessment_manager_meeting_asset_get(text, text)'
  ] LOOP
    IF to_regprocedure(v_fn) IS NOT NULL THEN
      RAISE EXCEPTION '会议纪要 RPC 未移除: %', v_fn;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid IN ('assessment_private.task_assignees'::regclass, 'assessment_private.tasks'::regclass)
      AND conname IN ('task_assignees_role_check', 'tasks_assignee_role_check', 'tasks_no_private_for_manager')
      AND pg_get_constraintdef(oid) LIKE '%marketing%'
  ) THEN
    RAISE EXCEPTION '任务责任人约束未恢复原始口径';
  END IF;
  IF NOT has_function_privilege('assessment_manager_reader', 'public.assessment_manager_tasks_list(text)', 'EXECUTE')
     OR NOT has_function_privilege('assessment_director_reader', 'public.assessment_director_tasks_list()', 'EXECUTE')
     OR NOT has_function_privilege('assessment_task_ingester', 'public.assessment_ingest_task_draft(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION '既有任务 RPC 权限在回滚后异常';
  END IF;
END
$verify_meeting_notes_rollback$;

COMMIT;

NOTIFY pgrst, 'reload schema';
