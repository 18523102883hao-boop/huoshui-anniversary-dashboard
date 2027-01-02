import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { StoreError } from './store-utils.mjs';

/**
 * Sales 28 经营参谋（总监专属）—— 纯确定性核心约束：
 * 1. 简报与追问均绑定确定性快照（as_of_date / generated_at / schema_version / overall_status / is_green / manager_sync_status），
 *    只要 is_green=false 必须明示 needsVerification=true，禁止全绿表述；
 * 2. 三段式门禁：预览建议（零写入）→ 人工确认入草稿（POST /api/tasks, status='draft'）→ 另行下发（publish）；
 *    advisor_jobs 状态机仅允许 queued → leased → running → succeeded | failed | timed_out | canceled；
 * 3. 脱敏防火墙：规范化写入/下发前剔除 11 位手机号、凭据、Token 与原始行；
 * 4. 所有金额运算使用 BigInt 精确计算，对照观察不推断因果。
 */

export const ADVISOR_BRIEF_KINDS = Object.freeze(['morning', 'weekly']);
export const ADVISOR_JOB_STATUSES = Object.freeze(['queued', 'leased', 'running', 'succeeded', 'failed', 'timed_out', 'canceled']);
export const ADVISOR_TERMINAL_STATUSES = Object.freeze(['succeeded', 'failed', 'timed_out', 'canceled']);
export const ADVISOR_OVERALL_STATUSES = Object.freeze(['正常', '需核对', '待补数']);
export const ADVISOR_EVIDENCE_KINDS = Object.freeze(['audit', 'staff', 'dept', 'day', 'product', 'tier', 'nodays']);
export const ADVISOR_TONES = Object.freeze(['ok', 'warn', 'info', 'danger']);

export const ADVISOR_LIMITS = Object.freeze({
  questionMin: 2,
  questionMax: 500,
  briefTextMax: 400,
  briefBulletsMax: 8,
  briefHeadlineMax: 220,
  evidenceRefsMax: 30,
  previewActionsMax: 5,
  draftTitleMax: 160,
  draftDetailMax: 1000,
  keyMax: 160,
  jobTtlMs: 15 * 60 * 1000,
  leaseTtlMs: 150 * 1000,
  bridgeClockSkewMs: 60 * 1000
});

const KEY_RE = /^[A-Za-z0-9:_.\-]{6,160}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9:_.\-]{8,120}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE_11_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const SECRET_VALUE_RE = /(?:bearer\s+[a-z0-9._\-]{8,}|sk-[a-z0-9]{10,}|password\s*[:=]\s*\S+|api[_-]?key\s*[:=]\s*\S+|service_role|raw_record)/i;
const FORBIDDEN_KEYS = new Set(['raw_record', 'rawRecord', 'actor_id', 'actorId', 'manager_wecom_id', 'managerWecomId', 'input', 'password', 'token', 'secret', 'authorization', 'cookie']);

function invalid(message, field = '') {
  return new StoreError('INVALID_INPUT', message, 400, field);
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requiredText(value, field, { min = 1, max = 400, label = '内容' } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < min || text.length > max) {
    throw invalid(`${label}须为 ${min}–${max} 字`, field);
  }
  return text;
}

/** 将任意 11 位手机号形态脱敏为 [手机号]，防止 PII 进入模型上下文或落库展示 */
export function redactPhones(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(PHONE_11_RE, '[手机号]');
}

export function containsPhone(value) {
  PHONE_11_RE.lastIndex = 0;
  const hit = PHONE_11_RE.test(String(value ?? ''));
  PHONE_11_RE.lastIndex = 0;
  return hit;
}

/** 递归检查禁止字段与密钥形态（白名单之外绝不透传） */
export function assertNoSecretsDeep(value, path = 'payload') {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (SECRET_VALUE_RE.test(value)) throw invalid('内容包含敏感凭据或原始记录字段，请移除后重试', path);
    return;
  }
  if (typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecretsDeep(item, `${path}[${index}]`));
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw invalid('内容包含禁止透传的敏感字段', `${path}.${key}`);
    assertNoSecretsDeep(entry, `${path}.${key}`);
  }
}

/* ------------------------------ 快照绑定 ------------------------------ */

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function normalizeSnapshotMeta(raw) {
  if (!isPlainObject(raw)) throw invalid('缺少快照绑定信息', 'snapshot');
  const asOf = String(raw.asOfDate ?? raw.as_of_date ?? '').trim();
  const asOfDate = asOf.length >= 10 ? asOf.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate) || !Number.isFinite(Date.parse(asOfDate + 'T00:00:00Z'))) {
    throw invalid('快照日期格式须为 YYYY-MM-DD', 'snapshot.asOfDate');
  }
  const generatedAt = String(raw.generatedAt ?? raw.generated_at ?? '').trim();
  if (!generatedAt || !ISO_TS_RE.test(generatedAt) || !Number.isFinite(Date.parse(generatedAt))) {
    throw invalid('快照生成时间格式无效', 'snapshot.generatedAt');
  }
  const schemaVersion = requiredText(raw.schemaVersion ?? raw.schema_version, 'snapshot.schemaVersion', { min: 3, max: 80, label: '快照版本' });
  const overallStatus = String(raw.overallStatus ?? raw.overall_status ?? '').trim();
  if (!ADVISOR_OVERALL_STATUSES.includes(overallStatus)) {
    throw invalid('快照总体状态无效', 'snapshot.overallStatus');
  }
  if (typeof raw.isGreen !== 'boolean' && typeof raw.is_green !== 'boolean') {
    throw invalid('is_green 必须为布尔值', 'snapshot.isGreen');
  }
  const isGreen = raw.isGreen === true || raw.is_green === true;
  // 强一致：只要总体状态非「正常」，绝不允许 is_green=true；反之两者必须同步
  if (isGreen !== (overallStatus === '正常')) {
    throw invalid('快照状态与 is_green 不一致（需核对/待补数不得标记为全绿）', 'snapshot.isGreen');
  }
  const managerSyncStatus = requiredText(raw.managerSyncStatus ?? raw.manager_sync_status, 'snapshot.managerSyncStatus', { min: 1, max: 40, label: '经理同步状态' });
  const errorsRaw = raw.sourceErrors ?? raw.source_errors ?? [];
  if (!Array.isArray(errorsRaw) || errorsRaw.length > 20) throw invalid('异常源列表格式无效', 'snapshot.sourceErrors');
  const sourceErrors = errorsRaw.map((item) => {
    const text = typeof item === 'string' ? item : isPlainObject(item) ? String(item.message ?? item.source ?? '') : '';
    const clean = redactPhones(text).slice(0, 240);
    if (!clean) throw invalid('异常源说明不能为空', 'snapshot.sourceErrors');
    return clean;
  });
  return {
    asOfDate,
    generatedAt,
    schemaVersion,
    overallStatus,
    isGreen,
    managerSyncStatus,
    sourceErrors: [...new Set(sourceErrors)],
    needsVerification: !isGreen
  };
}

/* ------------------------------ 证据引用白名单 ------------------------------ */

export function sanitizeEvidenceRef(raw) {
  if (!isPlainObject(raw)) throw invalid('证据引用格式无效', 'evidence');
  const kind = String(raw.kind ?? '').trim();
  if (!ADVISOR_EVIDENCE_KINDS.includes(kind)) throw invalid('证据引用类型无效', 'evidence.kind');
  const label = redactPhones(String(raw.label ?? '').trim()).slice(0, 120);
  if (!label) throw invalid('证据引用缺少标题', 'evidence.label');
  const ref = { kind, label };
  const strField = (key, max = 120) => {
    if (raw[key] === null || raw[key] === undefined || String(raw[key]).trim() === '') return;
    const val = redactPhones(String(raw[key]).trim()).slice(0, max);
    if (val) ref[key] = val;
  };
  if (kind === 'staff') { strField('name'); strField('dept'); }
  else if (kind === 'dept') { strField('dept'); strField('name'); }
  else if (kind === 'day') { strField('day'); strField('date'); }
  else if (kind === 'product') { strField('product'); strField('name'); strField('dept'); }
  else if (kind === 'tier') {
    const pct = Number(raw.pct ?? raw.tier);
    if (Number.isFinite(pct) && pct >= 100 && pct <= 200) ref.pct = Math.round(pct);
    strField('name');
  } else if (kind === 'audit') { strField('date'); }
  else if (kind === 'nodays') { strField('name'); }
  if (raw.id !== undefined) strField('id', 80);
  assertNoSecretsDeep(ref, 'evidence');
  return ref;
}

function normalizeEvidenceRefs(raw, field = 'evidenceRefs', { required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) throw invalid('缺少证据引用', field);
    return [];
  }
  if (!Array.isArray(raw) || raw.length > ADVISOR_LIMITS.evidenceRefsMax) {
    throw invalid(`证据引用须为不超过 ${ADVISOR_LIMITS.evidenceRefsMax} 条的数组`, field);
  }
  return raw.map(sanitizeEvidenceRef);
}

/* ------------------------------ 简报写入校验 ------------------------------ */

export function validatePreviewAction(raw) {
  if (!isPlainObject(raw)) throw invalid('预览建议草稿格式无效', 'previewActions');
  const suggestedDraftKey = requiredText(raw.suggestedDraftKey ?? raw.suggested_draft_key, 'previewActions.suggestedDraftKey', { min: 6, max: ADVISOR_LIMITS.keyMax, label: '建议草稿键' });
  if (!KEY_RE.test(suggestedDraftKey)) throw invalid('建议草稿键包含非法字符', 'previewActions.suggestedDraftKey');
  const title = redactPhones(requiredText(raw.title, 'previewActions.title', { min: 1, max: ADVISOR_LIMITS.draftTitleMax, label: '草稿标题' }));
  const detail = redactPhones(String(raw.detail ?? raw.summary ?? '').trim());
  if (detail.length > ADVISOR_LIMITS.draftDetailMax) throw invalid('草稿说明不能超过 1000 字', 'previewActions.detail');
  if (SECRET_VALUE_RE.test(detail)) throw invalid('草稿说明包含敏感凭据或原始记录字段', 'previewActions.detail');
  const visibility = String(raw.visibility ?? 'team').trim() || 'team';
  if (!['team', 'director_only'].includes(visibility)) throw invalid('草稿可见范围无效', 'previewActions.visibility');
  const department = redactPhones(String(raw.department ?? '').trim()).slice(0, 40);
  const assignee = redactPhones(String(raw.assignee ?? '').trim()).slice(0, 80);
  let dueDate = null;
  if (raw.dueDate !== undefined && raw.dueDate !== null && String(raw.dueDate).trim() !== '') {
    const text = String(raw.dueDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || new Date(text + 'T00:00:00Z').toISOString().slice(0, 10) !== text) {
      throw invalid('建议截止日期格式无效', 'previewActions.dueDate');
    }
    dueDate = text;
  }
  const evidenceRef = raw.evidenceRef ? sanitizeEvidenceRef(raw.evidenceRef) : null;
  return {
    suggestedDraftKey,
    title,
    detail,
    department,
    assignee,
    visibility,
    dueDate,
    evidenceRef
  };
}

export function validateBriefPut(payload) {
  if (!isPlainObject(payload)) throw invalid('简报内容格式无效');
  assertNoSecretsDeep(payload, 'brief');
  const briefKind = String(payload.briefKind ?? payload.kind ?? '').trim();
  if (!ADVISOR_BRIEF_KINDS.includes(briefKind)) throw invalid('简报类型仅支持 morning 或 weekly', 'briefKind');
  const runKey = requiredText(payload.runKey ?? payload.run_key, 'runKey', { min: 6, max: ADVISOR_LIMITS.keyMax, label: '运行键' });
  if (!KEY_RE.test(runKey)) throw invalid('运行键包含非法字符', 'runKey');
  const automationId = requiredText(payload.automationId ?? payload.automation_id, 'automationId', { min: 4, max: 80, label: '自动化标识' });
  const snapshot = normalizeSnapshotMeta(payload.snapshot ?? payload);
  const headline = redactPhones(requiredText(payload.headline, 'headline', { min: 2, max: ADVISOR_LIMITS.briefHeadlineMax, label: '简报结论' }));
  const bulletsRaw = payload.bullets;
  if (!Array.isArray(bulletsRaw) || bulletsRaw.length < 1 || bulletsRaw.length > ADVISOR_LIMITS.briefBulletsMax) {
    throw invalid(`简报要点须为 1–${ADVISOR_LIMITS.briefBulletsMax} 条`, 'bullets');
  }
  const bullets = bulletsRaw.map((item, index) => {
    if (!isPlainObject(item)) throw invalid('简报要点格式无效', `bullets[${index}]`);
    const tag = redactPhones(String(item.tag ?? '').trim()).slice(0, 20) || '要点';
    const tone = String(item.tone ?? 'info').trim();
    if (!ADVISOR_TONES.includes(tone)) throw invalid('简报要点语气标签无效', `bullets[${index}].tone`);
    const text = redactPhones(requiredText(item.text, `bullets[${index}].text`, { min: 2, max: ADVISOR_LIMITS.briefTextMax, label: '简报要点' }));
    const evidence = sanitizeEvidenceRef(item.evidence ?? item.evidenceRef);
    return { tag, tone, text, evidence };
  });
  const evidenceRefs = normalizeEvidenceRefs(payload.evidenceRefs, 'evidenceRefs');
  let previewActions = [];
  if (payload.previewActions !== undefined && payload.previewActions !== null) {
    if (!Array.isArray(payload.previewActions) || payload.previewActions.length > ADVISOR_LIMITS.previewActionsMax) {
      throw invalid(`预览建议最多 ${ADVISOR_LIMITS.previewActionsMax} 条`, 'previewActions');
    }
    previewActions = payload.previewActions.map(validatePreviewAction);
  }
  if (previewActions.length === 0 && payload.suggestedDraft) {
    previewActions = [validatePreviewAction(payload.suggestedDraft)];
  }
  // 简报要点证据并入证据清单（去重）
  const mergedEvidence = [...evidenceRefs];
  const seen = new Set(mergedEvidence.map((e) => JSON.stringify(e)));
  for (const bullet of bullets) {
    const key = JSON.stringify(bullet.evidence);
    if (!seen.has(key)) { seen.add(key); mergedEvidence.push(bullet.evidence); }
  }
  if (mergedEvidence.length > ADVISOR_LIMITS.evidenceRefsMax) throw invalid('证据引用数量超出上限', 'evidenceRefs');
  const generatedAt = payload.generatedAt ?? payload.generated_at ?? snapshot.generatedAt;
  if (typeof generatedAt !== 'string' || !ISO_TS_RE.test(generatedAt) || !Number.isFinite(Date.parse(generatedAt))) {
    throw invalid('简报生成时间格式无效', 'generatedAt');
  }
  return {
    briefKind,
    runKey,
    automationId,
    headline,
    bullets,
    evidenceRefs: mergedEvidence,
    previewActions,
    generatedAt,
    snapshot
  };
}

/* ------------------------------ 追问提交与状态机 ------------------------------ */

export function validateContext(raw) {
  const ctx = isPlainObject(raw) ? raw : {};
  const view = String(ctx.view ?? 'month').trim();
  const range = String(ctx.range ?? 'month').trim();
  if (!['month', 'year'].includes(view)) throw invalid('追问区间视图无效', 'context.view');
  if (!['month', 'week', 'yesterday'].includes(range) || (view === 'year' && range !== 'month')) {
    throw invalid('追问统计区间无效', 'context.range');
  }
  const deptFilter = String(ctx.deptFilter ?? 'all').trim() || 'all';
  if (!['all', '泳训部', '会籍部'].includes(deptFilter)) throw invalid('追问部门范围无效', 'context.deptFilter');
  const periodLabel = redactPhones(String(ctx.periodLabel ?? '').trim()).slice(0, 40);
  const deptLabel = redactPhones(String(ctx.deptLabel ?? '').trim()).slice(0, 40);
  const snapshot = normalizeSnapshotMeta(ctx.snapshot ?? ctx.snapshotRef);
  return { view, range, deptFilter, periodLabel, deptLabel, snapshot };
}

export function validateAskPayload(payload, actor) {
  if (!isPlainObject(payload)) throw invalid('追问内容格式无效');
  const rawQuestion = typeof payload.question === 'string' ? payload.question.trim() : '';
  if (rawQuestion.length < ADVISOR_LIMITS.questionMin || rawQuestion.length > ADVISOR_LIMITS.questionMax) {
    throw invalid(`追问内容须为 ${ADVISOR_LIMITS.questionMin}–${ADVISOR_LIMITS.questionMax} 字`, 'question');
  }
  if (SECRET_VALUE_RE.test(rawQuestion)) {
    throw invalid('追问内容不能包含凭据、令牌或原始记录字段', 'question');
  }
  const question = redactPhones(rawQuestion);
  const idempotencyKey = String(payload.idempotencyKey ?? '').trim();
  if (!IDEMPOTENCY_RE.test(idempotencyKey)) {
    throw invalid('幂等键格式无效（8–120 位字母数字及 : _ . -）', 'idempotencyKey');
  }
  const context = validateContext(payload.context ?? payload);
  const contextHash = computeContextHash({ question, context });
  return {
    question,
    idempotencyKey,
    context,
    contextHash,
    directorId: String(actor?.id ?? '').trim() || 'unknown'
  };
}

export function computeContextHash({ question, context }) {
  return createHash('sha256').update(JSON.stringify({
    question,
    view: context.view,
    range: context.range,
    deptFilter: context.deptFilter,
    snapshot: context.snapshot
  })).digest('hex');
}

export function validateJobId(raw) {
  const text = String(raw ?? '').trim();
  if (!UUID_RE.test(text)) throw invalid('追问任务编号格式无效', 'jobId');
  return text.toLowerCase();
}

export function validateBridgeJobId(raw) {
  const text = String(raw ?? '').trim();
  if (!/^[A-Za-z0-9:_\-]{8,80}$/.test(text)) throw invalid('任务编号格式无效', 'jobId');
  return text;
}

export function isTerminalJobStatus(status) {
  return ADVISOR_TERMINAL_STATUSES.includes(status);
}

export function nextJobStatus(current, action) {
  const transitions = {
    claim: { queued: 'leased' },
    start: { leased: 'running' },
    succeed: { leased: 'succeeded', running: 'succeeded' },
    fail: { leased: 'failed', running: 'failed' },
    timeout: { queued: 'timed_out', leased: 'timed_out', running: 'timed_out' },
    cancel: { queued: 'canceled', leased: 'canceled' }
  };
  const next = transitions[action]?.[current];
  if (!next) throw new StoreError('CONFLICT', `任务状态 ${current} 不支持操作 ${action}`, 409);
  return next;
}

/** 判断任务是否已超时（排队超过 TTL 或租约过期） */
export function evaluateJobTimeout(job, nowMs = Date.now()) {
  if (!job || isTerminalJobStatus(job.status)) return false;
  if (job.expiresAt && Date.parse(job.expiresAt) <= nowMs) return true;
  if ((job.status === 'leased' || job.status === 'running') && job.leaseUntil && Date.parse(job.leaseUntil) <= nowMs) return true;
  return false;
}

export function buildSnapshotRef(snapshot) {
  return {
    asOfDate: snapshot.asOfDate,
    generatedAt: snapshot.generatedAt,
    schemaVersion: snapshot.schemaVersion,
    overallStatus: snapshot.overallStatus,
    isGreen: snapshot.isGreen,
    managerSyncStatus: snapshot.managerSyncStatus,
    sourceErrors: snapshot.sourceErrors,
    needsVerification: snapshot.needsVerification
  };
}

/** 对外任务视图：绝不下发内部租约/操作者字段 */
export function buildJobView(job) {
  if (!job) return null;
  const base = {
    id: job.id,
    status: job.status,
    question: job.question,
    context: job.context,
    snapshotRef: job.snapshotRef,
    needsVerification: !job.snapshotRef?.isGreen,
    idempotentReplay: job.idempotentReplay === true,
    attempt: job.attempt ?? 1,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    expiresAt: job.expiresAt
  };
  if (job.status === 'succeeded') {
    base.answer = job.answer;
    base.evidenceRefs = job.evidenceRefs || [];
    base.previewActions = job.previewActions || [];
    base.isGreen = job.snapshotRef?.isGreen === true;
    base.completedAt = job.completedAt || null;
  } else if (job.status === 'failed' || job.status === 'timed_out') {
    base.error = job.error || (job.status === 'timed_out' ? '参谋响应超时，请保留原问题与上下文重试' : '参谋暂不可用，请稍后重试');
    base.retryable = true;
  } else if (job.status === 'canceled') {
    base.error = '追问已取消';
    base.retryable = true;
  }
  return base;
}

/** 回写结果校验（本机 Pull Worker → BFF 前同样校验） */
export function validateJobResult(payload) {
  if (!isPlainObject(payload)) throw invalid('参谋回写内容格式无效');
  const answer = redactPhones(requiredText(payload.answer, 'answer', { min: 2, max: 2000, label: '答复内容' }));
  if (SECRET_VALUE_RE.test(answer)) throw invalid('答复内容包含敏感凭据或原始记录字段', 'answer');
  if (containsPhone(payload.answer)) {
    // redactPhones 已在上面处理，此处仅保留防御性检查（正常不会触发）
  }
  const evidenceRefs = normalizeEvidenceRefs(payload.evidenceRefs ?? [], 'evidenceRefs');
  let previewActions = [];
  if (payload.previewActions !== undefined && payload.previewActions !== null) {
    if (!Array.isArray(payload.previewActions) || payload.previewActions.length > ADVISOR_LIMITS.previewActionsMax) {
      throw invalid(`预览建议最多 ${ADVISOR_LIMITS.previewActionsMax} 条`, 'previewActions');
    }
    previewActions = payload.previewActions.map(validatePreviewAction);
  }
  const snapshot = payload.snapshot ? normalizeSnapshotMeta(payload.snapshot) : null;
  return { answer, evidenceRefs, previewActions, snapshot };
}

/** 拦截模型/参谋输出中任何把 is_green=false 描述为全绿的误导性表述（放行「未全绿/需核对」等否定式） */
export function containsFalseGreenClaim(answer, isGreen) {
  if (isGreen) return false;
  const text = String(answer ?? '');
  if (/is_green\s*=\s*true/i.test(text)) return true;
  const re = /(?:数据|快照|全部|整体|核验|当前)[^，。；：\n]{0,6}?(全绿|核平|正常通过)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const segment = match[0];
    const between = segment.slice(0, segment.length - match[1].length);
    if (!/[未不非待需]/.test(between)) return true;
  }
  return false;
}

/* ------------------------------ 本机桥 HMAC 签名 ------------------------------ */

function toBufferHex(value) {
  const str = String(value ?? '').trim();
  if (!/^[0-9a-f]{64}$/i.test(str)) return null;
  return Buffer.from(str, 'hex');
}

export function bridgeBodyHash(bodyText) {
  return createHash('sha256').update(String(bodyText ?? '')).digest('hex');
}

export function signBridgeRequest({ secret, timestamp, nonce, method, path, bodyHash }) {
  return createHmac('sha256', String(secret))
    .update(`${timestamp}\n${nonce}\n${String(method || 'POST').toUpperCase()}\n${path}\n${bodyHash}`)
    .digest('hex');
}

export function validateBridgeSignature({
  secret, headers = {}, method = 'POST', path = '', bodyText = '', nowMs = Date.now(), clockSkewMs = ADVISOR_LIMITS.bridgeClockSkewMs
}) {
  if (!secret) throw new StoreError('NOT_CONFIGURED', '本机参谋桥尚未配置', 503);
  const get = (name) => String(headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()] ?? '').trim();
  const timestamp = get('x-advisor-timestamp');
  const nonce = get('x-advisor-nonce');
  const signature = get('x-advisor-signature');
  if (!timestamp || !nonce || !signature) {
    throw new StoreError('FORBIDDEN', '缺少本机桥签名头', 403);
  }
  if (!/^\d{10,16}$/.test(timestamp) || !/^[A-Za-z0-9_-]{8,80}$/.test(nonce)) {
    throw new StoreError('FORBIDDEN', '本机桥签名头格式无效', 403);
  }
  const tsMs = Number(timestamp);
  if (Math.abs(nowMs - tsMs) > clockSkewMs) {
    throw new StoreError('FORBIDDEN', '本机桥签名已过期，请校准时钟后重试', 403);
  }
  const expected = signBridgeRequest({ secret, timestamp, nonce, method, path, bodyHash: bridgeBodyHash(bodyText) });
  const a = toBufferHex(expected);
  const b = toBufferHex(signature);
  if (!a || !b || a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new StoreError('FORBIDDEN', '本机桥签名校验失败', 403);
  }
  return { timestamp: tsMs, nonce };
}

/* ------------------------------ 整数金额与快照事实包 ------------------------------ */

function moneyScale(values) {
  let scale = 0;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const frac = String(value).split('.')[1] || '';
    if (frac.length > scale) scale = frac.length;
  }
  return Math.min(scale, 6);
}

function makeMoney(values) {
  const scale = moneyScale(values);
  const factor = 10n ** BigInt(scale);
  const parse = (value) => {
    const str = String(value ?? '0').trim().replace(/,/g, '');
    const neg = str.startsWith('-');
    const clean = neg ? str.slice(1) : str;
    const [whole = '0', frac = ''] = clean.split('.');
    const digits = BigInt((whole || '0') + frac.padEnd(scale, '0').slice(0, scale));
    return neg ? -digits : digits;
  };
  const formatInt = new Intl.NumberFormat('zh-CN');
  const text = (value) => {
    if (value === null || value === undefined) return null;
    const neg = value < 0n;
    const abs = neg ? -value : value;
    const whole = formatInt.format(abs / factor);
    if (scale === 0) return (neg ? '−' : '') + whole;
    const frac = (abs % factor).toString().padStart(scale, '0').replace(/0+$/, '');
    return (neg ? '−' : '') + whole + (frac ? '.' + frac : '');
  };
  const currency = (value) => (value === null || value === undefined ? null : '¥' + text(value));
  const compact = (value) => {
    if (value === null || value === undefined) return null;
    const abs = value < 0n ? -value : value;
    const whole = abs / factor;
    const rem = abs % factor;
    const frac = (Number(rem) / Number(factor));
    return Number(whole) + frac;
  };
  return { scale, factor, parse, text, currency, compact };
}

const DAY_MS = 86400000;
const toDay = (key) => new Date(String(key) + 'T00:00:00Z').getTime();
const shiftDay = (key, delta) => new Date(toDay(key) + delta * DAY_MS).toISOString().slice(0, 10);
const dayDiff = (later, earlier) => Math.round((toDay(later) - toDay(earlier)) / DAY_MS);
const DEPARTMENTS = Object.freeze([
  { name: '泳训部', role: 'coach' },
  { name: '会籍部', role: 'sales' }
]);
const TIERS = Object.freeze([100, 110, 120, 130, 140]);

/**
 * 由规范化业绩快照（GET /api/performance/snapshot 同源结构）生成脱敏聚合事实包：
 * - 仅保留聚合指标与白名单证据 ID，绝不含逐单原始行、手机号、账号或凭据；
 * - 所有总额使用 BigInt 精确计算（保留原始小数位）。
 */
export function buildAdvisorFactPack(snapshot, { view = 'month', range = 'month', deptFilter = 'all', periodLabel = '', deptLabel = '', snapshotRef = null } = {}) {
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.deals) || !Array.isArray(snapshot.staff)) {
    throw invalid('业绩快照格式无效，无法生成事实包', 'facts');
  }
  const safeView = view === 'year' ? 'year' : 'month';
  const safeRange = safeView === 'year' ? 'month' : (['month', 'week', 'yesterday'].includes(range) ? range : 'month');
  const scope = snapshot.scope === 'manager' ? 'manager' : 'director';
  const today = String(snapshot.today || '').slice(0, 10);
  const explicit2027 = today.startsWith('2027-');
  const policyValid = !explicit2027 || snapshot.policy?.targetPeriod === today.slice(0, 7);
  const activeMonthlyTargets = policyValid ? (snapshot.policy?.monthlyTargets || {}) : {};
  const activeAnnualTargets = policyValid ? (snapshot.policy?.annualTargets || {}) : {};
  const basePeriod = safeView === 'year'
    ? { start: '2027-01-01', end: '2028-01-01' }
    : { start: today.slice(0, 7) + '-01', end: '' };
  basePeriod.end = (() => {
    if (safeView === 'year') return '2028-01-01';
    const [y, m] = today.split('-').map(Number);
    return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  })();
  // 月份结束：下月 1 日
  const monthEnd = basePeriod.end;
  const baseStart = safeView === 'year' ? '2027-01-01' : today.slice(0, 7) + '-01';
  const baseEnd = safeView === 'year' ? '2028-01-01' : monthEnd;
  const clampDay = (d) => (d < baseStart ? baseStart : d >= baseEnd ? shiftDay(baseEnd, -1) : d);
  let rangeStart = baseStart;
  let rangeEnd = shiftDay(baseEnd, -1);
  if (safeRange === 'yesterday' && safeView !== 'year') {
    const y = shiftDay(clampDay(today), -1);
    rangeStart = y < baseStart ? baseStart : y;
    rangeEnd = rangeStart;
  } else if (safeRange === 'week' && safeView !== 'year') {
    const base = clampDay(today);
    const dow = (new Date(base + 'T00:00:00Z').getUTCDay() + 6) % 7;
    const mon = shiftDay(base, -dow);
    rangeStart = mon < baseStart ? baseStart : mon;
    rangeEnd = base;
  }
  const allAmounts = snapshot.deals.map((d) => d.amount).filter((a) => a !== null && a !== undefined);
  const targetAmounts = (snapshot.targets || []).map((t) => t.target_value).filter(Boolean);
  const annualAmounts = Object.values(activeAnnualTargets).flat().filter((v) => v !== null && v !== undefined).map(String);
  const monthlyAmounts = Object.values(activeMonthlyTargets).flat().filter((v) => v !== null && v !== undefined).map(String);
  const baselineAmount = snapshot.policy?.december?.baseline;
  const money = makeMoney([...allAmounts, ...targetAmounts, ...annualAmounts, ...monthlyAmounts, baselineAmount, '0']);
  const parseMoney = (v) => money.parse(v);

  const tests = new Set((snapshot.staff || []).filter((p) => p.is_test || p.isTest).map((p) => p.name));
  const eligibleDeals = (snapshot.deals || []).filter((d) => !tests.has(d.staff_name) && d.amount != null && parseMoney(d.amount) > 0n);

  // 目标：2027 显式读取按月/全年五档（缺失置 null，严禁反算或回退 2026-12）；2026-12 保留原逻辑
  const baseDays = BigInt(Math.max(1, dayDiff(baseEnd, baseStart)));
  const rangeDays = BigInt(Math.max(1, dayDiff(shiftDay(rangeEnd, 1), rangeStart)));
  const isMonth = safeView === 'month';
  const monthScale = (value) => (isMonth && safeRange !== 'month' ? (value * rangeDays) / baseDays : value);
  const deptGoalByName = new Map(DEPARTMENTS.map((dept) => {
    if (isMonth && explicit2027) {
      const raw = activeMonthlyTargets?.[dept.role]?.[0];
      return [dept.name, raw == null || raw === '' ? null : monthScale(parseMoney(raw))];
    }
    if (isMonth) {
      return [dept.name, monthScale(parseMoney(baselineAmount ?? (scope === 'director' ? '114300' : '123100')))];
    }
    const rawAnnual = activeAnnualTargets?.[dept.role]?.[0];
    return [dept.name, rawAnnual == null || rawAnnual === '' ? null : parseMoney(rawAnnual)];
  }));
  const personGoalById = new Map();
  for (const row of snapshot.targets || []) {
    if (row.scope === 'person' && row.target_value != null) {
      personGoalById.set(String(row.staff_id), isMonth ? monthScale(parseMoney(row.target_value)) : null);
    }
  }
  const annualPersonal = snapshot.policy?.annualPersonalTargets || {};

  const inRange = (dateStr) => dateStr >= rangeStart && dateStr <= rangeEnd;
  const rangeDeals = eligibleDeals.filter((d) => inRange(String(d.deal_date || '')));

  const deptMap = new Map(DEPARTMENTS.map((d) => [d.name, { name: d.name, role: d.role, actual: 0n, count: 0 }]));
  let depositTotal = 0n; let depositCount = 0;
  let allActual = 0n;
  const dealByStaff = new Map();
  const lastDealByStaff = new Map();
  for (const d of rangeDeals) {
    const amt = parseMoney(d.amount);
    allActual += amt;
    if (d.dept === '定金') { depositTotal += amt; depositCount += 1; continue; }
    const dept = deptMap.get(d.dept);
    if (dept) { dept.actual += amt; dept.count += 1; }
    dealByStaff.set(d.staff_name, (dealByStaff.get(d.staff_name) || 0n) + amt);
    if (!lastDealByStaff.has(d.staff_name) || String(d.deal_date) > lastDealByStaff.get(d.staff_name)) lastDealByStaff.set(d.staff_name, String(d.deal_date));
  }
  // 昨日对照（全馆 / 可见范围快照内聚合）
  const yesterday = shiftDay(today, -1);
  const yDeals = eligibleDeals.filter((d) => String(d.deal_date) === yesterday);
  let yTotal = 0n;
  const yByDept = new Map();
  for (const d of yDeals) {
    const amt = parseMoney(d.amount); yTotal += amt;
    const key = d.dept;
    const slot = yByDept.get(key) || { actual: 0n, count: 0 };
    slot.actual += amt; slot.count += 1; yByDept.set(key, slot);
  }

  const goalValues = scope === 'director'
    ? [...deptGoalByName.values()]
    : [deptGoalByName.get('泳训部') ?? null];
  const goalAll = goalValues.every((v) => v != null) ? goalValues.reduce((a, b) => a + b, 0n) : null;
  const completion = goalAll != null && goalAll > 0n ? Number(allActual) / Number(goalAll) : null;
  const totalDays = Math.max(1, dayDiff(baseEnd, baseStart));
  const elapsedDays = safeView === 'year' && today < baseStart
    ? 0
    : Math.max(0, Math.min(totalDays, dayDiff(clampDay(today), baseStart) + 1));
  const remainDays = Math.max(0, totalDays - elapsedDays);
  const timeProgress = elapsedDays / totalDays;

  // 工作量汇总（同员工同日取最后一行）
  const workByStaff = new Map();
  const latestLog = new Map();
  for (const log of snapshot.logs || []) {
    if (!inRange(String(log.log_date || ''))) continue;
    latestLog.set(`${log.staff_name}\u001f${log.log_date}`, log);
  }
  for (const log of latestLog.values()) {
    const slot = workByStaff.get(log.staff_name) || { days: 0, metrics: {} };
    slot.days += 1;
    for (const [key, val] of Object.entries(log.metrics || {})) {
      const n = Number(val);
      if (Number.isFinite(n)) slot.metrics[key] = (slot.metrics[key] || 0) + n;
    }
    workByStaff.set(log.staff_name, slot);
  }
  const workMetricKeys = new Map();
  for (const [role, keys] of Object.entries(snapshot.policy?.workloadMetrics || {})) {
    workMetricKeys.set(role, Array.isArray(keys) ? keys.slice(0, 20) : []);
  }

  const staffOut = [];
  for (const person of snapshot.staff || []) {
    if (person.is_test || person.isTest || person.exclude_ranking) continue;
    const dept = DEPARTMENTS.find((d) => d.role === person.role);
    if (!dept) continue;
    const actual = (dealByStaff.get(person.name) || 0n);
    const hasDeal = rangeDeals.some((d) => d.staff_name === person.name);
    if (!person.active && !hasDeal) continue;
    const goal = isMonth ? (personGoalById.get(String(person.id)) ?? null) : (annualPersonal[person.name] != null ? parseMoney(annualPersonal[person.name]) : null);
    const lastDeal = lastDealByStaff.get(person.name) || null;
    const daysSince = lastDeal ? Math.max(0, dayDiff(clampDay(today), lastDeal)) : Math.max(0, dayDiff(clampDay(today), baseStart));
    const work = workByStaff.get(person.name) || null;
    const completionRate = goal && goal > 0n ? Number(actual) / Number(goal) : null;
    staffOut.push({
      id: String(person.id),
      name: person.name,
      dept: dept.name,
      role: person.role,
      actual,
      goal,
      deficit: goal != null && goal > actual ? goal - actual : (goal != null ? 0n : null),
      completionRate,
      dealCount: rangeDeals.filter((d) => d.staff_name === person.name).length,
      lastDeal,
      daysSince,
      workDays: work?.days || 0,
      workload: work ? work.metrics : null
    });
  }
  staffOut.sort((a, b) => (b.actual > a.actual ? 1 : b.actual < a.actual ? -1 : a.name.localeCompare(b.name, 'zh-CN')));
  const withGoal = staffOut.filter((p) => p.goal != null);
  const maxDeficit = [...withGoal].sort((a, b) => (b.deficit > a.deficit ? 1 : b.deficit < a.deficit ? -1 : 0))[0] || null;
  const minRate = [...withGoal].sort((a, b) => (a.completionRate ?? 0) - (b.completionRate ?? 0))[0] || null;
  const longestIdle = [...staffOut].sort((a, b) => b.daysSince - a.daysSince || (b.actual > a.actual ? 1 : -1))[0] || null;

  const diffAbs = (item) => {
    const raw = String(item?.difference ?? '0').replace(/[¥,\s]/g, '').replace('−', '-');
    const n = makeMoney([raw, '0']).parse(raw);
    return n < 0n ? -n : n;
  };
  const variances = [...(snapshot.meta?.anomalies?.daily_variance || [])]
    .map((v) => {
      const diffVal = parseMoney(v.difference);
      return {
        date: String(v.date || ''), staffName: v.staff_name, dept: v.dept,
        dailyAmount: money.currency(parseMoney(v.daily_amount)),
        reportedAmount: money.currency(parseMoney(v.reported_amount)),
        difference: money.currency(diffVal),
        direction: diffVal > 0n ? '逐单高于日报' : diffVal < 0n ? '逐单低于日报' : '与日报持平',
        _abs: diffVal < 0n ? -diffVal : diffVal
      };
    })
    .sort((a, b) => (b._abs > a._abs ? 1 : b._abs < a._abs ? -1 : a.date.localeCompare(b.date)))
    .map(({ _abs, ...rest }) => rest);

  const deptOut = DEPARTMENTS
    .map((d) => {
      const slot = deptMap.get(d.name);
      const goal = deptGoalByName.get(d.name);
      return {
        name: d.name, actual: money.text(slot.actual), actualCents: money.compact(slot.actual),
        goal: goal == null ? null : money.text(goal),
        completion: goal != null && goal > 0n ? Number((slot.actual * 1000n) / goal) / 1000 : null, count: slot.count
      };
    });

  const tierGroups = [];
  if (isMonth) {
    const groups = DEPARTMENTS.map((d) => {
      const dept = deptMap.get(d.name);
      const goal = deptGoalByName.get(d.name);
      return { name: d.name, roles: [d.role], actual: dept.actual, goal };
    });
    if (scope === 'director' && groups.length === DEPARTMENTS.length) {
      const totalGoal = groups.every((g) => g.goal != null) ? groups.reduce((s, g) => s + g.goal, 0n) : null;
      groups.unshift({
        name: '双部门合计',
        roles: DEPARTMENTS.map((d) => d.role),
        actual: groups.reduce((s, g) => s + g.actual, 0n),
        goal: totalGoal
      });
    }
    for (const grp of groups) {
      tierGroups.push({
        name: grp.name,
        rows: TIERS.map((tier, idx) => {
          let target;
          if (explicit2027) {
            const rawList = grp.roles.map((role) => activeMonthlyTargets?.[role]?.[idx]);
            target = rawList.every((v) => v != null && v !== '')
              ? monthScale(rawList.reduce((s, v) => s + parseMoney(v), 0n))
              : null;
          } else {
            target = grp.goal == null ? null : (grp.goal * BigInt(tier)) / 100n;
          }
          if (target == null) return { tier, target: null, gap: null, hit: false, daily: null };
          const hit = grp.actual >= target;
          const gap = target > grp.actual ? target - grp.actual : 0n;
          const daily = remainDays > 0 && !hit ? (gap / BigInt(remainDays)) / 100n : 0n;
          return { tier, target: money.text(target), gap: money.text(gap), hit, daily: money.text(daily) };
        })
      });
    }
  } else {
    const levels = TIERS.map((tier, idx) => {
      const goals = DEPARTMENTS.map((d) => activeAnnualTargets?.[d.role]?.[idx]);
      const total = goals.every((v) => v != null && v !== '')
        ? goals.reduce((s, v) => s + parseMoney(v), 0n)
        : null;
      return {
        tier, target: total == null ? null : money.text(total),
        gap: total == null ? null : (total > allActual ? money.text(total - allActual) : '0'),
        hit: total != null && allActual >= total
      };
    });
    tierGroups.push({ name: '年度五档', rows: levels });
  }

  const evidence = [
    { id: 'ev_audit', kind: 'audit', label: '核账与差额明细（只读）' },
    ...(longestIdle ? [{ id: 'ev_nodays', kind: 'nodays', label: '连续未开单预警名单' }] : []),
    { id: 'ev_tier_100', kind: 'tier', label: '100% 基准档位缺口', pct: 100 },
    { id: 'ev_yesterday', kind: 'day', label: `昨日成交明细（${yesterday}）`, day: yesterday }
  ];
  for (const dept of deptOut) evidence.push({ id: `ev_dept_${dept.name}`, kind: 'dept', label: `${dept.name}部门下钻`, dept: dept.name });
  for (const person of staffOut.slice(0, 12)) evidence.push({ id: `ev_staff_${person.name}`, kind: 'staff', label: `员工下钻 ${person.name}`, name: person.name, dept: person.dept });

  const verifyStatus = snapshot.policy?.reportLive
    ? '今日快报 · 待日报核对'
    : variances.length > 0 ? `待核对 · ${variances.length} 条差额`
      : snapshot.policy?.reportPending ? '含待核对快报' : '已核平';

  return {
    kind: 'sales28.advisor_fact_pack.v1',
    scope,
    selection: { view: safeView, range: safeRange, deptFilter, periodLabel, deptLabel },
    snapshotRef,
    today,
    yesterday,
    rangeStart,
    rangeEnd,
    verifyStatus,
    totals: {
      allActual: money.text(allActual), allActualCurrency: money.currency(allActual),
      allGoal: goalAll == null ? null : money.text(goalAll),
      completionPct: completion == null ? null : Number((completion * 100).toFixed(1)),
      depositTotal: money.text(depositTotal), depositTotalCurrency: money.currency(depositTotal), depositCount,
      elapsedDays, remainDays, totalDays, timeProgressPct: Number((timeProgress * 100).toFixed(1)),
      varianceCount: variances.length
    },
    variances: variances.slice(0, 10),
    yesterdaySummary: {
      date: yesterday, total: money.text(yTotal), totalCurrency: money.currency(yTotal), count: yDeals.length,
      byDept: [...yByDept.entries()].map(([name, slot]) => ({ name, actual: money.text(slot.actual), count: slot.count }))
    },
    departments: deptOut,
    staff: staffOut.map((p) => ({
      name: p.name, dept: p.dept, role: p.role, actual: money.text(p.actual), goal: money.text(p.goal),
      deficit: money.text(p.deficit), completionPct: p.completionRate == null ? null : Number((p.completionRate * 100).toFixed(1)),
      dealCount: p.dealCount, lastDeal: p.lastDeal, daysSince: p.daysSince, workDays: p.workDays,
      workload: p.workload
    })),
    highlights: {
      maxDeficit: maxDeficit ? { name: maxDeficit.name, dept: maxDeficit.dept, deficit: money.text(maxDeficit.deficit), completionPct: Number((maxDeficit.completionRate * 100).toFixed(1)) } : null,
      minRate: minRate ? { name: minRate.name, dept: minRate.dept, completionPct: Number((minRate.completionRate * 100).toFixed(1)) } : null,
      longestIdle: longestIdle ? { name: longestIdle.name, dept: longestIdle.dept, daysSince: longestIdle.daysSince, lastDeal: longestIdle.lastDeal } : null,
      topVariance: variances[0] || null
    },
    tierGroups,
    workloadMetricKeys: Object.fromEntries(workMetricKeys),
    evidence
  };
}

/* ------------------------------ 确定性参谋答复（本机桥默认 responder） ------------------------------ */

const EVIDENCE_BY_KIND = {
  audit: (pack) => pack.evidence.find((e) => e.kind === 'audit'),
  nodays: (pack) => pack.evidence.find((e) => e.kind === 'nodays'),
  tier: (pack) => pack.evidence.find((e) => e.kind === 'tier') || pack.evidence.find((e) => e.kind === 'audit'),
  day: (pack) => pack.evidence.find((e) => e.kind === 'day'),
  staff: (name) => null,
  dept: (dept) => null
};

function pickEvidence(pack, kind, param) {
  if (kind === 'staff') {
    return pack.evidence.find((e) => e.kind === 'staff' && e.name === param) || pack.evidence.find((e) => e.kind === 'staff') || pack.evidence[0];
  }
  if (kind === 'dept') return pack.evidence.find((e) => e.kind === 'dept' && e.dept === param) || pack.evidence.find((e) => e.kind === 'dept') || pack.evidence[0];
  return (EVIDENCE_BY_KIND[kind] || (() => pack.evidence[0]))(pack) || pack.evidence[0];
}

/**
 * 确定性本机参谋答复（不依赖外网/模型）：只引用脱敏事实包与证据 ID，
 * is_green=false 时强制明示需核对，绝不输出全绿结论。
 */
export function buildDeterministicAdvisorReply({ question, context, factPack, snapshotRef }) {
  const pack = factPack || {};
  const totals = pack.totals || {};
  const highlights = pack.highlights || {};
  const ctxLabel = `${context.periodLabel || '当前区间'} · ${context.deptLabel || '全部部门'}`;
  const isGreen = snapshotRef?.isGreen === true;
  const varCount = totals.varianceCount ?? 0;
  const q = String(question || '');
  let answer = '';
  const evidences = [];

  if (/核账|差额|对账|对不上|核对/.test(q)) {
    answer = varCount > 0
      ? `基于当前快照（${ctxLabel}，截至 ${snapshotRef?.asOfDate || '—'}）：共 ${varCount} 条只读差额，方向仅标注不推断原因。建议先核对 ${pack.highlights?.topVariance?.date || '最近差额日'} 的逐单与日报归档日期差异，再处理部门间进度差。`
      : `基于当前快照（${ctxLabel}，截至 ${snapshotRef?.asOfDate || '—'}）：核账差额为 0 条，可按正常节奏推进未开单跟进与档位缺口盘点。`;
    evidences.push(pickEvidence(pack, 'audit'));
    if (pack.yesterday) evidences.push(pickEvidence(pack, 'day'));
  } else if (/欠额|完成率|不是同一|双线|最低/.test(q)) {
    const maxDef = highlights.maxDeficit;
    const minRate = highlights.minRate;
    answer = maxDef && minRate
      ? `基于当前快照（${ctxLabel}）：最大欠额为 ${maxDef.name}（欠 ¥${maxDef.deficit}，完成率 ${maxDef.completionPct}%），最低完成率为 ${minRate.name}（${minRate.completionPct}%）；两者目标基数不同，需分别安排辅导与跟进。`
      : `基于当前快照（${ctxLabel}）：当前区间缺少完整个人目标，无法区分最大欠额与最低完成率。`;
    evidences.push(pickEvidence(pack, 'staff', maxDef?.name));
    if (minRate && minRate.name !== maxDef?.name) evidences.push(pickEvidence(pack, 'staff', minRate.name));
  } else if (/未开单|预警|停单|不开单/.test(q)) {
    const idle = highlights.longestIdle;
    answer = idle
      ? `基于当前快照（${ctxLabel}）：连续未开单最长为 ${idle.name}（${idle.dept}，${idle.daysSince} 天，最近成交 ${idle.lastDeal || '区间无成交'}）。建议先核对本人近期邀约记录，再安排 1v1 复盘。`
      : `基于当前快照（${ctxLabel}）：当前可见范围内无未开单人员。`;
    evidences.push(pickEvidence(pack, 'nodays'));
  } else if (/未填|工作量|填报/.test(q)) {
    const unfilled = (pack.staff || []).filter((p) => !p.workDays).map((p) => p.name);
    answer = unfilled.length
      ? `基于当前快照（${ctxLabel}）：本期未填报工作量 ${unfilled.length} 人（${unfilled.slice(0, 6).join('、')}）。建议提醒补录后再复核过程漏斗。`
      : `基于当前快照（${ctxLabel}）：当前可见员工均已填报工作量。`;
    evidences.push(pickEvidence(pack, 'nodays'));
  } else {
    answer = `基于当前快照（${ctxLabel}，截至 ${snapshotRef?.asOfDate || '—'}）：全馆/可见范围实绩 ${totals.allActualCurrency || '—'}，基准达成 ${totals.completionPct == null ? '待配置' : totals.completionPct + '%'}；最大欠额 ${highlights.maxDeficit?.name || '暂无'}，最低完成率 ${highlights.minRate?.name || '暂无'}，未开单最长 ${highlights.longestIdle?.name || '暂无'}。建议按核账优先、双线跟进、未开单盘点的顺序推进。`;
    evidences.push(pickEvidence(pack, 'audit'), pickEvidence(pack, 'tier'), pickEvidence(pack, 'nodays'));
  }

  if (!isGreen) {
    answer = `【需核对 · 数据未全绿（${snapshotRef?.overallStatus || '需核对'}）】${answer}`;
  }

  const uniqueEv = [];
  const seen = new Set();
  for (const ev of evidences) {
    if (!ev) continue;
    const clean = sanitizeEvidenceRef({ kind: ev.kind, label: ev.label, ...(ev.name ? { name: ev.name } : {}), ...(ev.dept ? { dept: ev.dept } : {}), ...(ev.day ? { day: ev.day } : {}), ...(ev.pct ? { pct: ev.pct } : {}) });
    const key = JSON.stringify(clean);
    if (!seen.has(key)) { seen.add(key); uniqueEv.push(clean); }
  }

  const keyPart = createHash('sha256').update(`${context.deptFilter}|${q}`).digest('hex').slice(0, 10);
  const draftTitle = `【参谋建议】${q.slice(0, 30)}${q.length > 30 ? '…' : ''}`.slice(0, 160);
  const dept = context.deptFilter === 'all' ? '跨部门' : context.deptFilter;
  const previewAction = {
    suggestedDraftKey: `advisor:ask:${keyPart}`,
    title: draftTitle,
    detail: `${answer}\n\n（来源：Sales 28 参谋，快照 ${snapshotRef?.asOfDate || '—'}，is_green=${isGreen}${isGreen ? '' : '，需人工核对'}；确认后仅入草稿箱，需另行下发。）`.slice(0, 1000),
    department: dept,
    assignee: context.deptFilter === 'all' ? '待指派主管' : `${context.deptFilter}主管`,
    visibility: 'team',
    dueDate: null,
    evidenceRef: uniqueEv[0] || null
  };
  return { answer, evidenceRefs: uniqueEv, previewActions: [previewAction], snapshot: snapshotRef };
}

/** 由简报生成预览草稿（缺省备用键），确保三段式门禁使用同一建议键 */
export function buildDraftFromPreviewAction(action, { jobId = null } = {}) {
  const baseKey = String(action.suggestedDraftKey || '').trim();
  const key = baseKey.startsWith('advisor:') ? baseKey : `advisor:${baseKey}`;
  return {
    sourceDedupeKey: key.slice(0, 160),
    title: action.title,
    detail: action.detail,
    visibility: action.visibility || 'team',
    dueDate: action.dueDate || null,
    sourceType: 'chat',
    sourceTitle: jobId ? `Sales 28 参谋追问 ${jobId}` : 'Sales 28 经营参谋'
  };
}

/* ------------------------------ 回访效果对照（确定性 BigInt） ------------------------------ */

export function buildEffectTracking(items = []) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 12).map((item) => {
    const before = Number(item.beforeAmount ?? 0);
    const after = Number(item.afterAmount ?? 0);
    const beforeCount = Number(item.beforeCount ?? 0);
    const afterCount = Number(item.afterCount ?? 0);
    const money = makeMoney([before.toFixed(2), after.toFixed(2)]);
    const b = money.parse(before.toFixed(2));
    const a = money.parse(after.toFixed(2));
    const diff = a - b;
    const signed = `${diff > 0n ? '+' : ''}${money.text(diff)}`;
    return {
      id: item.id || null,
      taskId: item.taskId || null,
      title: redactPhones(String(item.title ?? '')),
      department: redactPhones(String(item.department ?? '')),
      issuedDate: String(item.issuedDate ?? '').slice(0, 10),
      windowDays: Number(item.windowDays ?? 7),
      before: { amount: money.currency(b), count: beforeCount },
      after: { amount: money.currency(a), count: afterCount },
      delta: { amount: `¥${signed}`, count: afterCount - beforeCount },
      caveat: '对照观察，非因果归因',
      evidenceRef: item.evidenceRef ? sanitizeEvidenceRef(item.evidenceRef) : null
    };
  });
}

export function validateEffectObservation(raw) {
  if (!isPlainObject(raw)) throw invalid('回访对照记录格式无效');
  const title = redactPhones(requiredText(raw.title, 'title', { min: 1, max: 160, label: '回访标题' }));
  const department = redactPhones(String(raw.department ?? '').trim() || '跨部门').slice(0, 40);
  const issuedDate = String(raw.issuedDate ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(issuedDate) || !Number.isFinite(Date.parse(issuedDate + 'T00:00:00Z'))) {
    throw invalid('回访日期格式无效', 'issuedDate');
  }
  const num = (value, field, { min = 0, max = 1e12 } = {}) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw invalid('回访数值无效', field);
    return Math.round(n * 100) / 100;
  };
  const windowDays = Number.isInteger(Number(raw.windowDays)) && Number(raw.windowDays) >= 1 && Number(raw.windowDays) <= 90 ? Number(raw.windowDays) : 7;
  const evidenceRef = raw.evidenceRef ? sanitizeEvidenceRef(raw.evidenceRef) : null;
  return {
    taskId: raw.taskId ? validateBridgeJobId(raw.taskId) : null,
    title, department, issuedDate, windowDays,
    beforeAmount: num(raw.beforeAmount, 'beforeAmount'),
    beforeCount: Math.max(0, Math.round(num(raw.beforeCount, 'beforeCount', { max: 1e7 }))),
    afterAmount: num(raw.afterAmount, 'afterAmount'),
    afterCount: Math.max(0, Math.round(num(raw.afterCount, 'afterCount', { max: 1e7 }))),
    evidenceRef
  };
}

export { DEPARTMENTS as ADVISOR_DEPARTMENTS };
