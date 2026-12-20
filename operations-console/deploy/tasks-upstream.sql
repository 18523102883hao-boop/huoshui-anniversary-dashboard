-- 「任务盯办」v1 独立增量迁移：不触碰业绩原表，不收回 anon 对业绩源表的既有读取权限。

CREATE SCHEMA IF NOT EXISTS assessment_private;
REVOKE ALL ON SCHEMA assessment_private FROM PUBLIC, anon, authenticated;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_task_ingester') THEN
    CREATE ROLE assessment_task_ingester NOLOGIN NOINHERIT;
  END IF;
END
$roles$;

ALTER ROLE assessment_task_ingester NOLOGIN NOINHERIT;
GRANT assessment_task_ingester TO authenticator;
GRANT USAGE ON SCHEMA public TO assessment_task_ingester;

CREATE TABLE IF NOT EXISTS assessment_private.task_assignees (
  user_id text PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  role text NOT NULL CHECK (role IN ('admin', 'manager')),
  aliases text[] NOT NULL DEFAULT '{}'::text[],
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0
);

INSERT INTO assessment_private.task_assignees (user_id, name, role, aliases, active, sort_order)
VALUES
  ('director_zhanghao', '张浩', 'admin', ARRAY['张浩', '浩哥', '总监', '我'], true, 1),
  ('pilot_coach_003', '冯迪', 'manager', ARRAY['冯迪', '迪哥', '泳训经理', '泳训'], true, 2),
  ('manager_fuyanke', '傅岩珂', 'manager', ARRAY['傅岩珂', '阿珂', '岩珂', '会籍经理', '会籍'], true, 3)
ON CONFLICT (user_id) DO UPDATE SET
  name = EXCLUDED.name,
  role = EXCLUDED.role,
  aliases = EXCLUDED.aliases,
  active = EXCLUDED.active,
  sort_order = EXCLUDED.sort_order;

CREATE TABLE IF NOT EXISTS assessment_private.tasks (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 1000),
  assignee_user_id text REFERENCES assessment_private.task_assignees(user_id),
  assignee_name text NOT NULL DEFAULT '',
  assignee_role text CHECK (assignee_role IS NULL OR assignee_role IN ('admin', 'manager')),
  visibility text NOT NULL DEFAULT 'team' CHECK (visibility IN ('team', 'director_only')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'pending_review', 'done', 'canceled', 'discarded')),
  due_date date,
  batch_key text,
  source_type text NOT NULL DEFAULT 'manual' CHECK (source_type IN ('getnote', 'local_whisper', 'manual', 'chat')),
  source_note_id text,
  source_title text NOT NULL DEFAULT '',
  source_dedupe_key text UNIQUE,
  submit_note text NOT NULL DEFAULT '' CHECK (length(submit_note) <= 500),
  evidence text NOT NULL DEFAULT '' CHECK (length(evidence) <= 500),
  submitted_by text,
  submitted_at timestamptz,
  review_note text NOT NULL DEFAULT '' CHECK (length(review_note) <= 500),
  reviewed_at timestamptz,
  closed_at timestamptz,
  created_by text NOT NULL DEFAULT 'system',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tasks_no_private_for_manager CHECK (NOT (visibility = 'director_only' AND assignee_role = 'manager')),
  CONSTRAINT tasks_open_requires_assignee CHECK (status NOT IN ('open', 'pending_review') OR assignee_user_id IS NOT NULL),
  CONSTRAINT tasks_pending_review_requires_proof CHECK (
    status <> 'pending_review' OR (length(btrim(submit_note)) >= 2 AND length(btrim(evidence)) >= 2)
  )
);

CREATE INDEX IF NOT EXISTS idx_tasks_status_due ON assessment_private.tasks (status, due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee_status ON assessment_private.tasks (assignee_user_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_source_note ON assessment_private.tasks (source_note_id);

REVOKE ALL ON TABLE assessment_private.task_assignees, assessment_private.tasks
  FROM PUBLIC, anon, authenticated, assessment_director_reader, assessment_manager_reader, assessment_task_ingester;

-- 1. 总监读取全部任务（含待审草稿与私密项，已丢弃草稿除外）
CREATE OR REPLACE FUNCTION public.assessment_director_tasks_list()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  local_today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
BEGIN
  RETURN (
    WITH active_rows AS (
      SELECT
        t.*,
        (t.status = 'open' AND t.due_date IS NOT NULL AND t.due_date < local_today) AS is_overdue,
        CASE
          WHEN t.status = 'draft' THEN round((extract(epoch FROM (now() - t.created_at)) / 3600.0)::numeric, 1)
          ELSE NULL
        END AS draft_age_hours
      FROM assessment_private.tasks t
      WHERE t.status <> 'discarded'
    )
    SELECT jsonb_build_object(
      'today', local_today,
      'assignees', coalesce((
        SELECT jsonb_agg(
          jsonb_build_object('userId', a.user_id, 'name', a.name, 'role', a.role)
          ORDER BY a.sort_order, a.user_id
        )
        FROM assessment_private.task_assignees a
        WHERE a.active
      ), '[]'::jsonb),
      'counts', jsonb_build_object(
        'draft', (SELECT count(*) FROM active_rows WHERE status = 'draft'),
        'overdue', (SELECT count(*) FROM active_rows WHERE is_overdue),
        'pendingReview', (SELECT count(*) FROM active_rows WHERE status = 'pending_review'),
        'open', (SELECT count(*) FROM active_rows WHERE status = 'open'),
        'done7d', (SELECT count(*) FROM active_rows WHERE status = 'done' AND closed_at IS NOT NULL AND (closed_at AT TIME ZONE 'Asia/Shanghai')::date >= local_today - 6),
        'staleDraft48h', (SELECT count(*) FROM active_rows WHERE status = 'draft' AND created_at <= now() - interval '48 hours')
      ),
      'tasks', coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', r.id,
            'title', r.title,
            'detail', r.detail,
            'assigneeUserId', r.assignee_user_id,
            'assigneeName', r.assignee_name,
            'assigneeRole', r.assignee_role,
            'visibility', r.visibility,
            'status', r.status,
            'dueDate', r.due_date,
            'isOverdue', r.is_overdue,
            'draftAgeHours', r.draft_age_hours,
            'batchKey', r.batch_key,
            'sourceType', r.source_type,
            'sourceNoteId', r.source_note_id,
            'sourceTitle', r.source_title,
            'submitNote', r.submit_note,
            'evidence', r.evidence,
            'submittedBy', r.submitted_by,
            'submittedAt', r.submitted_at,
            'reviewNote', r.review_note,
            'reviewedAt', r.reviewed_at,
            'closedAt', r.closed_at,
            'createdBy', r.created_by,
            'createdAt', r.created_at,
            'updatedAt', r.updated_at
          )
          ORDER BY
            CASE r.status
              WHEN 'pending_review' THEN 1
              WHEN 'open' THEN CASE WHEN r.is_overdue THEN 2 ELSE 3 END
              WHEN 'draft' THEN 4
              WHEN 'done' THEN 5
              ELSE 6
            END,
            r.due_date ASC NULLS LAST,
            r.created_at DESC
        )
        FROM active_rows r
      ), '[]'::jsonb)
    )
  );
END
$fn$;

-- 2. 总监任务变更（新建、编辑、审发拆分、单条/整场丢弃、验收关闭/退回、重开/取消）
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

    IF coalesce(array_length(v_assignees, 1), 0) = 0 THEN
      INSERT INTO assessment_private.tasks (
        title, detail, visibility, status, due_date, source_type, source_title, created_by
      ) VALUES (
        v_title, v_detail, v_vis, 'draft', v_due, v_source_type, v_source_title, v_created_by
      ) RETURNING id INTO v_new_id;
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
          visibility, status, due_date, batch_key, source_type, source_title, created_by
        ) VALUES (
          v_title, v_detail, v_a_id, v_a_name, v_a_role,
          v_vis, v_status, v_due, v_batch, v_source_type, v_source_title, v_created_by
        ) RETURNING id INTO v_new_id;
        v_affected := array_append(v_affected, v_new_id);
      END LOOP;
    END IF;

    RETURN jsonb_build_object('ok', true, 'affectedIds', to_jsonb(v_affected), 'count', coalesce(array_length(v_affected, 1), 0));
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

-- 3. 经理读取公开团队任务（数据库层硬脱敏：绝不暴露私密项/草稿，绝不暴露他人逾期红标与退回原因）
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

-- 4. 经理提交完成（仅限本人 open 公开任务，且强制成果说明 + 可核凭据）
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

-- 5. 本机自动化写入草稿池（强制 draft、幂等去重、私密禁自动绑经理）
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

-- 6. 每晚 20:00 风险摘要（平时普通新草稿静默不上报，只报逾期/到期/待验收/临期或超48h积压草稿）
CREATE OR REPLACE FUNCTION public.assessment_task_reminder_summary()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  local_today date := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;
  v_overdue jsonb;
  v_due_today jsonb;
  v_due_tomorrow jsonb;
  v_pending jsonb;
  v_urgent_drafts jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'assigneeName', assignee_name, 'dueDate', due_date) ORDER BY due_date, created_at), '[]'::jsonb)
  INTO v_overdue
  FROM assessment_private.tasks WHERE status = 'open' AND due_date IS NOT NULL AND due_date < local_today;

  SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'assigneeName', assignee_name, 'dueDate', due_date) ORDER BY created_at), '[]'::jsonb)
  INTO v_due_today
  FROM assessment_private.tasks WHERE status = 'open' AND due_date = local_today;

  SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'assigneeName', assignee_name, 'dueDate', due_date) ORDER BY created_at), '[]'::jsonb)
  INTO v_due_tomorrow
  FROM assessment_private.tasks WHERE status = 'open' AND due_date = local_today + 1;

  SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'assigneeName', assignee_name, 'submittedAt', submitted_at) ORDER BY submitted_at), '[]'::jsonb)
  INTO v_pending
  FROM assessment_private.tasks WHERE status = 'pending_review';

  SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'sourceTitle', source_title, 'dueDate', due_date, 'createdAt', created_at) ORDER BY due_date NULLS LAST, created_at), '[]'::jsonb)
  INTO v_urgent_drafts
  FROM assessment_private.tasks
  WHERE status = 'draft'
    AND ((due_date IS NOT NULL AND due_date <= local_today + 1) OR created_at <= now() - interval '48 hours');

  RETURN jsonb_build_object(
    'today', local_today,
    'hasRisk', (
      jsonb_array_length(v_overdue) > 0 OR
      jsonb_array_length(v_due_today) > 0 OR
      jsonb_array_length(v_due_tomorrow) > 0 OR
      jsonb_array_length(v_pending) > 0 OR
      jsonb_array_length(v_urgent_drafts) > 0
    ),
    'overdue', v_overdue,
    'dueToday', v_due_today,
    'dueTomorrow', v_due_tomorrow,
    'pendingReview', v_pending,
    'urgentOrStaleDrafts', v_urgent_drafts
  );
END
$fn$;

REVOKE ALL ON FUNCTION
  public.assessment_director_tasks_list(),
  public.assessment_director_task_mutate(text, jsonb),
  public.assessment_manager_tasks_list(text),
  public.assessment_manager_task_submit(uuid, text, text, text),
  public.assessment_ingest_task_draft(jsonb),
  public.assessment_task_reminder_summary()
FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader, assessment_task_ingester;

GRANT EXECUTE ON FUNCTION public.assessment_director_tasks_list() TO assessment_director_reader;
GRANT EXECUTE ON FUNCTION public.assessment_director_task_mutate(text, jsonb) TO assessment_director_reader;
GRANT EXECUTE ON FUNCTION public.assessment_manager_tasks_list(text) TO assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_manager_task_submit(uuid, text, text, text) TO assessment_manager_reader;
GRANT EXECUTE ON FUNCTION public.assessment_ingest_task_draft(jsonb) TO assessment_task_ingester;
GRANT EXECUTE ON FUNCTION public.assessment_task_reminder_summary() TO assessment_task_ingester;

DO $verify_tasks_matrix$
BEGIN
  IF has_function_privilege('anon', 'public.assessment_director_tasks_list()', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_manager_tasks_list(text)', 'EXECUTE') OR
     has_function_privilege('anon', 'public.assessment_ingest_task_draft(jsonb)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_director_tasks_list()', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_manager_tasks_list(text)', 'EXECUTE') OR
     has_function_privilege('authenticated', 'public.assessment_ingest_task_draft(jsonb)', 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', 'public.assessment_director_tasks_list()', 'EXECUTE') OR
     has_function_privilege('assessment_manager_reader', 'public.assessment_director_task_mutate(text, jsonb)', 'EXECUTE') OR
     has_function_privilege('assessment_task_ingester', 'public.assessment_director_tasks_list()', 'EXECUTE') OR
     has_function_privilege('assessment_task_ingester', 'public.assessment_manager_tasks_list(text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_director_tasks_list()', 'EXECUTE') OR
     NOT has_function_privilege('assessment_director_reader', 'public.assessment_director_task_mutate(text, jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_manager_tasks_list(text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_manager_reader', 'public.assessment_manager_task_submit(uuid, text, text, text)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_task_ingester', 'public.assessment_ingest_task_draft(jsonb)', 'EXECUTE') OR
     NOT has_function_privilege('assessment_task_ingester', 'public.assessment_task_reminder_summary()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Invalid tasks RPC permission matrix';
  END IF;
END
$verify_tasks_matrix$;

NOTIFY pgrst, 'reload schema';
