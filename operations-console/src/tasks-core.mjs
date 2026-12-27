import { StoreError } from './store-utils.mjs';

export const TASK_VISIBILITIES = Object.freeze(['team', 'director_only']);
export const TASK_SOURCE_TYPES = Object.freeze(['getnote', 'local_whisper', 'manual', 'chat', 'marketing']);
export const TASK_STATUSES = Object.freeze(['draft', 'open', 'pending_review', 'done', 'canceled', 'discarded']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function invalid(message, field = '') {
  return new StoreError('INVALID_INPUT', message, 400, field);
}

/** 校验任务 UUID 格式 */
export function validateTaskId(id) {
  const text = String(id ?? '').trim();
  if (!UUID_RE.test(text)) throw invalid('任务编号格式无效', 'id');
  return text.toLowerCase();
}

/** 校验任务标题（1–160 字） */
export function validateTitle(value) {
  const text = String(value ?? '').trim();
  if (text.length < 1 || text.length > 160) {
    throw invalid('任务标题须为 1–160 字', 'title');
  }
  return text;
}

/** 校验任务详细说明（<= 1000 字） */
export function validateDetail(value) {
  const text = String(value ?? '');
  if (text.length > 1000) {
    throw invalid('任务说明不能超过 1000 字', 'detail');
  }
  return text;
}

/** 校验截止日期（允许空，或严格有效的 YYYY-MM-DD） */
export function validateDueDate(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const match = DATE_RE.exec(text);
  if (!match) throw invalid('截止日期格式须为 YYYY-MM-DD', 'dueDate');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw invalid(`截止日期「${text}」不是有效日期`, 'dueDate');
  }
  return text;
}

/** 校验可见范围 */
export function validateVisibility(value, fallback = 'team') {
  const text = String(value ?? '').trim() || fallback;
  if (!TASK_VISIBILITIES.includes(text)) {
    throw invalid('可见范围仅支持团队公开或仅总监可见', 'visibility');
  }
  return text;
}

/** 校验来源类型 */
export function validateSourceType(value, fallback = 'manual') {
  const text = String(value ?? '').trim() || fallback;
  if (!TASK_SOURCE_TYPES.includes(text)) {
    throw invalid('任务来源类型无效', 'sourceType');
  }
  return text;
}

/** 提取并去重责任人 ID 数组 */
export function normalizeAssigneeUserIds(payload) {
  if (Array.isArray(payload?.assigneeUserIds)) {
    const deduped = [];
    const seen = new Set();
    for (const raw of payload.assigneeUserIds) {
      if (typeof raw !== 'string') throw invalid('责任人编号格式无效', 'assigneeUserIds');
      const val = raw.trim();
      if (!val) continue;
      if (val.length > 80) throw invalid('责任人编号长度无效', 'assigneeUserIds');
      if (!seen.has(val)) {
        seen.add(val);
        deduped.push(val);
      }
    }
    return deduped;
  }
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'assigneeUserId')) {
    const val = String(payload.assigneeUserId ?? '').trim();
    if (val.length > 80) throw invalid('责任人编号长度无效', 'assigneeUserId');
    return val ? [val] : [];
  }
  return null;
}

/** 校验幂等去重键（建议确认入草稿时用于复用 source_dedupe_key 唯一索引） */
export function validateSourceDedupeKey(value, status = 'draft') {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const text = String(value).trim();
  if (text.length < 8 || text.length > 160 || !/^[A-Za-z0-9:_.\-]+$/.test(text)) {
    throw invalid('幂等去重键须为 8–160 位字母数字及 : _ . -', 'sourceDedupeKey');
  }
  if (status !== 'draft') {
    throw invalid('仅草稿支持幂等去重键（请先将建议确认入草稿）', 'sourceDedupeKey');
  }
  return text;
}

/** 校验总监新建任务参数（createdBy 强制由服务端身份注入） */
export function validateCreateTaskPayload(payload, actor) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const title = validateTitle(body.title);
  const detail = validateDetail(body.detail ?? '');
  const visibility = validateVisibility(body.visibility, 'team');
  const status = String(body.status ?? 'open').trim() || 'open';
  if (status !== 'open' && status !== 'draft') {
    throw invalid('初始状态仅支持直接下发或存为草稿', 'status');
  }
  const dueDate = validateDueDate(body.dueDate);
  const sourceType = validateSourceType(body.sourceType, 'manual');
  const sourceTitle = String(body.sourceTitle ?? '').trim().slice(0, 200);
  const sourceDedupeKey = validateSourceDedupeKey(body.sourceDedupeKey ?? body.dedupeKey, status);
  const assigneeUserIds = normalizeAssigneeUserIds(body) || [];
  if (status === 'open' && assigneeUserIds.length === 0) {
    throw invalid('下发任务必须指定至少一位责任人', 'assigneeUserIds');
  }
  return {
    title,
    detail,
    assigneeUserIds,
    visibility,
    status,
    dueDate,
    sourceType,
    sourceTitle,
    sourceDedupeKey,
    createdBy: String(actor?.id || 'director_zhanghao')
  };
}

/** 校验总监 PATCH /api/tasks/:id（支持单条更新/审发/丢弃/关闭/取消/重开，及 :id='batch' 批量操作） */
export function validateDirectorPatchPayload(idParam, payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const rawId = String(idParam ?? '').trim();

  if (rawId === 'batch') {
    const action = String(body.action ?? '').trim();
    if (action === 'publish') {
      if (!Array.isArray(body.ids) || body.ids.length === 0) {
        throw invalid('请选择至少一条待下发的草稿', 'ids');
      }
      if (body.ids.length > 100) {
        throw invalid('单次最多批量下发 100 条草稿', 'ids');
      }
      const ids = [...new Set(body.ids.map((item) => validateTaskId(item)))];
      return { action: 'publish', payload: { ids } };
    }
    if (action === 'discard_meeting') {
      const sourceNoteId = String(body.sourceNoteId ?? '').trim();
      const sourceTitle = String(body.sourceTitle ?? '').trim();
      if (!sourceNoteId && !sourceTitle) {
        throw invalid('缺少会议来源标识', 'sourceTitle');
      }
      return {
        action: 'discard_meeting',
        payload: {
          ...(sourceNoteId ? { sourceNoteId } : {}),
          ...(sourceTitle ? { sourceTitle } : {})
        }
      };
    }
    throw invalid('批量任务操作仅支持一键下发或整场丢弃', 'action');
  }

  const id = validateTaskId(rawId);
  const action = String(body.action ?? 'update').trim() || 'update';

  if (action === 'update') {
    const patch = { id };
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(body, 'title')) {
      patch.title = validateTitle(body.title);
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'detail')) {
      patch.detail = validateDetail(body.detail);
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'visibility')) {
      patch.visibility = validateVisibility(body.visibility, '');
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'dueDate')) {
      patch.dueDate = validateDueDate(body.dueDate);
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'assigneeUserId')) {
      const assigneeId = String(body.assigneeUserId ?? '').trim();
      if (assigneeId.length > 80) throw invalid('责任人编号长度无效', 'assigneeUserId');
      patch.assigneeUserId = assigneeId || null;
      changed = true;
    }
    if (!changed) throw invalid('请提供需要修改的任务内容');
    return { action: 'update', payload: patch };
  }

  if (action === 'publish') {
    const patch = { id };
    if (Object.prototype.hasOwnProperty.call(body, 'title')) {
      patch.title = validateTitle(body.title);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'detail')) {
      patch.detail = validateDetail(body.detail);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'visibility')) {
      patch.visibility = validateVisibility(body.visibility, '');
    }
    if (Object.prototype.hasOwnProperty.call(body, 'dueDate')) {
      patch.dueDate = validateDueDate(body.dueDate);
    }
    const assignees = normalizeAssigneeUserIds(body);
    if (assignees !== null) {
      if (assignees.length === 0) throw invalid('下发草稿必须指定至少一位责任人', 'assigneeUserIds');
      patch.assigneeUserIds = assignees;
    }
    return { action: 'publish', payload: patch };
  }

  if (action === 'discard_draft' || action === 'close' || action === 'cancel' || action === 'reopen') {
    return { action, payload: { id } };
  }

  throw invalid('不支持的任务操作类型', 'action');
}

/** 校验经理提交完成参数（必填成果说明与可核查凭据，各 2–500 字） */
export function validateManagerSubmitPayload(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const submitNote = String(body.submitNote ?? '').trim();
  const evidence = String(body.evidence ?? '').trim();
  if (submitNote.length < 2 || submitNote.length > 500) {
    throw invalid('请填写完成成果说明（2–500 字）', 'submitNote');
  }
  if (evidence.length < 2 || evidence.length > 500) {
    throw invalid('请填写可核查凭据（2–500 字）', 'evidence');
  }
  return { submitNote, evidence };
}

/** 校验总监验收参数（退回重做必填 2–500 字原因） */
export function validateReviewTaskPayload(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const decision = String(body.decision ?? '').trim();
  if (decision !== 'approve' && decision !== 'reject') {
    throw invalid('验收决定仅支持确认关闭或退回重做', 'decision');
  }
  const reviewNote = String(body.reviewNote ?? '').trim();
  if (decision === 'reject') {
    if (reviewNote.length < 2 || reviewNote.length > 500) {
      throw invalid('退回重做必须填写原因（2–500 字）', 'reviewNote');
    }
  } else if (reviewNote.length > 500) {
    throw invalid('验收备注不能超过 500 字', 'reviewNote');
  }
  return { decision, reviewNote };
}

function isSafeChineseMessage(text) {
  return typeof text === 'string' && text.length >= 2 && text.length <= 120 && /[\u4e00-\u9fa5]/.test(text) && !/[;{}\n\r]/.test(text);
}

/** 将 Supabase PostgREST / PostgreSQL RPC 错误映射为清晰中文 StoreError，绝不透传底层 SQL 细节 */
export function mapTasksRpcError(errorBody, httpStatus = 500) {
  const code = String(errorBody?.code ?? '').trim();
  const rawMessage = String(errorBody?.message ?? '').trim();
  const details = String(errorBody?.details ?? '').trim();
  const combined = `${rawMessage} ${details}`;

  if (code === '23514') {
    if (combined.includes('tasks_no_private_for_manager')) {
      return new StoreError('CONSTRAINT_VIOLATION', '「仅总监可见」任务不能指派给经理', 400, 'visibility');
    }
    if (combined.includes('tasks_open_requires_assignee')) {
      return new StoreError('CONSTRAINT_VIOLATION', '下发任务必须指定至少一位责任人', 400, 'assigneeUserIds');
    }
    if (combined.includes('tasks_pending_review_requires_proof')) {
      return new StoreError('CONSTRAINT_VIOLATION', '提交完成必须填写成果说明与可核查凭据（各 2–500 字）', 400);
    }
    return new StoreError('CONSTRAINT_VIOLATION', '任务数据不符合业务约束，请检查后重试', 400);
  }

  if (code === '40001') {
    return new StoreError('CONFLICT', isSafeChineseMessage(rawMessage) ? rawMessage : '会议内容已更新，请重新查看并确认后再公开', 409, 'version');
  }
  if (code === '22023') {
    return new StoreError('INVALID_INPUT', isSafeChineseMessage(rawMessage) ? rawMessage : '任务参数不符合要求', 400);
  }
  if (code === '23503') {
    return new StoreError('INVALID_INPUT', '所选责任人不存在或已停用', 400, 'assigneeUserIds');
  }
  if (code === '22P02') {
    return new StoreError('INVALID_INPUT', '任务编号或日期格式无效', 400);
  }
  if (code === 'P0002') {
    return new StoreError('NOT_FOUND', isSafeChineseMessage(rawMessage) ? rawMessage : '任务不存在或当前状态不支持该操作', 404);
  }
  if (code === '42501') {
    return new StoreError('FORBIDDEN', isSafeChineseMessage(rawMessage) ? rawMessage : '无权执行该任务操作', 403);
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return new StoreError('FORBIDDEN', '无权执行该任务操作', 403);
  }
  return new StoreError('UPSTREAM_UNAVAILABLE', '任务数据服务暂不可用，请稍后再试', 502);
}
