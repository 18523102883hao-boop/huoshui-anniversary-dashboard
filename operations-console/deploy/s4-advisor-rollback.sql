
-- S4 经营参谋回退脚本（仅回退本次迁移新增对象；不触碰业绩/电视/报单/既有任务数据）
-- 用法：先备份目标库，再由 DBA 在维护窗口执行；若线上 BFF 已配置 ADVISOR_* 环境变量请先移除并重启。
-- 1) 移除本机桥令牌角色与相关授权（若角色仍被其他对象依赖，请先人工确认）
DROP FUNCTION IF EXISTS public.assessment_advisor_bridge_put_effect(jsonb);
DROP FUNCTION IF EXISTS public.assessment_advisor_bridge_put_brief(jsonb);
DROP FUNCTION IF EXISTS public.assessment_advisor_bridge_fail(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.assessment_advisor_bridge_complete(uuid, text, jsonb);
DROP FUNCTION IF EXISTS public.assessment_advisor_bridge_claim(text);
DROP FUNCTION IF EXISTS public.assessment_director_advisor_job_status(uuid, text);
DROP FUNCTION IF EXISTS public.assessment_director_advisor_job_submit(text, text, text, text, jsonb, jsonb, jsonb, integer);
DROP FUNCTION IF EXISTS public.assessment_director_advisor_brief_latest(text);
DROP FUNCTION IF EXISTS assessment_private.advisor_jobs_maintain();

-- 2) 移除新增受限表（含合成/真实简报、追问、回访观察数据；删除前请确认已备份）
DROP TABLE IF EXISTS assessment_private.advisor_effect_observations;
DROP TABLE IF EXISTS assessment_private.advisor_jobs;
DROP TABLE IF EXISTS assessment_private.advisor_briefs;

-- 3) 还原 assessment_director_task_mutate 原实现（不含幂等去重扩展）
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

REVOKE ALL ON FUNCTION public.assessment_director_task_mutate(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, assessment_manager_reader, assessment_task_ingester;
GRANT EXECUTE ON FUNCTION public.assessment_director_task_mutate(text, jsonb) TO assessment_director_reader;

-- 4) 角色清理（需确认无其他对象依赖）
DO $cleanup_roles$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'assessment_advisor_bridge') THEN
    EXECUTE 'REVOKE ALL ON SCHEMA public FROM assessment_advisor_bridge';
    EXECUTE 'REVOKE assessment_advisor_bridge FROM authenticator';
    EXECUTE 'DROP ROLE assessment_advisor_bridge';
  END IF;
END
$cleanup_roles$;

NOTIFY pgrst, 'reload schema';
