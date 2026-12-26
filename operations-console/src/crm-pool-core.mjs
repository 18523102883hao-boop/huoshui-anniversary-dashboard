import { createHash } from 'node:crypto';
import { StoreError } from './store-utils.mjs';

/**
 * 模块 4 · CRM 客户公海（方案 A 原生实现）纯业务规则：
 * - 手机号标准化 / 硬脱敏 / 姓名脱敏；池状态、跟进结果、退回/停联原因字典；
 * - 库容 20、24h 未首跟 / 连续 7 天未跟进自动回收、逾期禁领、全局冷却 3 天 + 原领取人 7 天双冷却边界；
 * - 模拟批次导入流水线：格式校验 → 排除（已有会员/已有归属/禁联/授权未核实）→ 按手机号合并多笔订单 → 预检报告；
 * - 合成夹具（689 行 / 排卡课 544 行 / 518 有效 / 325 去重候选 / 400 合并订单），100% 虚构号码，不读任何真实 Excel。
 * 红线：真实规则与权限永远在 BFF 与数据库 RPC 双重校验；前端只做展示。
 */

export const CRM_POOL_LIMIT = 20;
export const CRM_FIRST_FOLLOWUP_HOURS = 24;
export const CRM_STALE_FOLLOWUP_DAYS = 7;
export const CRM_GLOBAL_COOLDOWN_DAYS = 3;
export const CRM_ORIGINAL_CLAIMER_DAYS = 7;
export const CRM_POOL_STATUSES = Object.freeze(['pool', 'claimed', 'converted', 'invalid_stopped']);
export const CRM_POOL_STATUS_LABELS = Object.freeze({ pool: '公海', claimed: '跟进中', converted: '已成交', invalid_stopped: '无效停联' });
export const CRM_FOLLOWUP_RESULTS = Object.freeze(['connected', 'no_answer', 'invalid_number', 'refused']);
export const CRM_FOLLOWUP_RESULT_LABELS = Object.freeze({ connected: '已接通', no_answer: '未接通', invalid_number: '空号', refused: '明确拒联' });
export const CRM_INTENT_LEVELS = Object.freeze(['', 'high', 'medium', 'low', 'none']);
export const CRM_INTENT_LABELS = Object.freeze({ '': '待判断', high: '高', medium: '中', low: '低', none: '无意向' });
export const CRM_RETURN_REASONS = Object.freeze(['暂无意向', '未接通', '预算不符', '其他']);
export const CRM_STOP_REASONS = Object.freeze(['空号', '明确拒联', '主动停联']);
export const CRM_MAX_NOTE = 1000;
export const CRM_MAX_BATCH_ROWS = 2000;
export const CRM_BATCH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
export const CRM_IMPORT_EXCLUSION_LABELS = Object.freeze({
  invalid_format: '格式无效',
  existing_member: '已有会员',
  has_owner: '已有归属',
  do_not_contact: '禁联名单',
  authorization_unverified: '授权未核实'
});
export const CRM_RECYCLE_REASONS = Object.freeze({
  no_first_followup_24h: 'system_no_first_followup_24h',
  no_followup_7d: 'system_no_followup_7d'
});

export const CRM_POOL_ERRORS = Object.freeze({
  LEAD_NOT_FOUND: [404, '客户不存在'],
  LEAD_ALREADY_CLAIMED: [409, '该客户已被其他同事领取，请刷新列表'],
  LEAD_NOT_CLAIMABLE: [409, '该客户当前不可领取'],
  COOLDOWN_ACTIVE: [409, '冷却期未结束，暂不可领取该客户'],
  CAPACITY_LIMIT_REACHED: [409, '在库已达上限 20 人，请先跟进、成交、停联或退回后再领取'],
  OVERDUE_CLAIM_BLOCKED: [409, '名下有超期未跟进客户，请先消化后再领取新客户'],
  NOT_LEAD_OWNER: [403, '仅当前归属人可操作该客户'],
  LEAD_NOT_ACTIVE: [409, '当前客户状态不可执行该操作'],
  INVALID_REASON: [400, '请选择有效的原因'],
  INVALID_ACTION: [400, '不支持的客户流转操作'],
  INVALID_TARGET_OWNER: [400, '请选择有效的接收人'],
  TRANSFER_TO_SELF: [400, '不能转交给当前归属人'],
  INVALID_FOLLOWUP: [400, '跟进信息格式无效'],
  INVALID_APPOINTMENT: [400, '预约时间格式无效'],
  INVALID_BATCH: [400, '导入批次数据无效'],
  BATCH_NOT_FOUND: [404, '导入批次不存在'],
  BATCH_ROLLED_BACK: [409, '该批次已回滚，请使用新的批次号重新导入'],
  ROLLBACK_BLOCKED: [409, '批次内客户已被领取、跟进或成交，不能回滚'],
  ROLLBACK_MISMATCH: [409, '回滚数量与导入记录不一致，已中止'],
  IMPORT_CONFLICT: [409, '导入数据与现有客户冲突'],
  INVALID_RESOURCE: [400, '不支持的客户公海资源'],
  INVALID_ACTOR: [400, '操作人身份无效']
});

export function crmPoolError(code, field = '') {
  const [status, message] = CRM_POOL_ERRORS[code] || [400, '客户公海操作失败'];
  return new StoreError(code, message, status, field);
}

/** 把数据库 RPC 抛出的 `CRM_POOL:<CODE>` 文本错误映射回标准 StoreError */
export function mapCrmPoolRpcError(errorBody, httpStatus = 0) {
  const message = String(errorBody?.message ?? '').trim();
  const match = /CRM_POOL:([A-Z0-9_]+)/.exec(message);
  if (match && CRM_POOL_ERRORS[match[1]]) return crmPoolError(match[1]);
  const code = String(errorBody?.code ?? '').trim();
  if (code === '23505') return crmPoolError('IMPORT_CONFLICT');
  if (code === '42501' || httpStatus === 401 || httpStatus === 403) return new StoreError('FORBIDDEN', '无权访问客户公海数据服务', 403);
  return new StoreError('UPSTREAM_UNAVAILABLE', '客户公海数据服务暂不可用，请稍后再试', 502);
}

/* ------------------------------ 手机号 / 姓名脱敏与时间边界 ------------------------------ */

/** 标准化大陆手机号：去空格/横线/括号，兼容 +86/86 前缀；非法返回空串 */
export function normalizeCrmPhone(raw) {
  if (raw === null || raw === undefined) return '';
  let digits = String(raw).replace(/[^\d]/g, '');
  if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2);
  else if (digits.startsWith('0086')) digits = digits.slice(4);
  if (!/^1[3-9]\d{9}$/.test(digits)) return '';
  return digits;
}

export function isValidCrmPhone(raw) {
  const phone = normalizeCrmPhone(raw);
  return Boolean(phone) && String(raw ?? '').replace(/[^\d]/g, '').replace(/^(?:0086|86)(?=1[3-9]\d{9}$)/, '') === phone;
}

export function maskCrmPhone(phone) {
  const text = String(phone ?? '');
  return /^\d{11}$/.test(text) ? `${text.slice(0, 3)}****${text.slice(7)}` : '';
}

export function maskCrmName(name) {
  const chars = [...String(name ?? '').trim()];
  if (!chars.length) return '';
  if (chars.length === 1) return `${chars[0]}*`;
  if (chars.length === 2) return `${chars[0]}*`;
  return `${chars[0]}${'*'.repeat(chars.length - 2)}${chars[chars.length - 1]}`;
}

export function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : NaN;
}

export function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

export function addHours(ms, hours) {
  return ms + Math.round(hours * 3600000);
}

/** 逾期判定（仅跟进中 claimed 客户）：领取后 24h 未首跟，或距最近一次跟进满 7 天（含边界） */
export function overdueKindOf(lead, nowMs) {
  if (!lead || lead.pool_status !== 'claimed') return '';
  const claimedAt = toMs(lead.claimed_at);
  if (!Number.isFinite(claimedAt)) return '';
  const first = lead.first_followup_at ? toMs(lead.first_followup_at) : NaN;
  const last = lead.last_followup_at ? toMs(lead.last_followup_at) : NaN;
  if (!Number.isFinite(first)) {
    return claimedAt <= nowMs - CRM_FIRST_FOLLOWUP_HOURS * 3600000 ? CRM_RECYCLE_REASONS.no_first_followup_24h : '';
  }
  const basis = Number.isFinite(last) ? last : first;
  return basis <= nowMs - CRM_STALE_FOLLOWUP_DAYS * 86400000 ? CRM_RECYCLE_REASONS.no_followup_7d : '';
}

export function isLeadOverdue(lead, nowMs) {
  return Boolean(overdueKindOf(lead, nowMs));
}

/** 全局冷却：退回/自动回收后 3 天内任何人不可领取（含边界：cooldown_until <= now 才可领） */
export function globalCooldownActive(lead, nowMs) {
  const until = lead?.cooldown_until ? toMs(lead.cooldown_until) : NaN;
  return Number.isFinite(until) && until > nowMs;
}

/** 原领取人 7 天冷却：最近 7 天内有本人退回/回收（或被系统回收）记录时不可重领同一客户 */
export function originalClaimerBlocked(logs, leadId, actorId, nowMs) {
  if (!actorId) return false;
  const since = nowMs - CRM_ORIGINAL_CLAIMER_DAYS * 86400000;
  return (Array.isArray(logs) ? logs : []).some((log) => String(log.lead_id || '') === String(leadId)
    && ['return', 'recycle'].includes(String(log.action || ''))
    && String(log.before_owner_id || '') === String(actorId)
    && toMs(log.created_at) > since);
}

/** 某归属人名下违规/逾期统计（用于禁领判断与看板） */
export function ownerOverdueStats(leads, ownerId, nowMs) {
  let noFirst = 0;
  let noFollowup = 0;
  for (const lead of leads || []) {
    if (lead.owner_id !== ownerId || lead.pool_status !== 'claimed') continue;
    const kind = overdueKindOf(lead, nowMs);
    if (kind === CRM_RECYCLE_REASONS.no_first_followup_24h) noFirst += 1;
    else if (kind === CRM_RECYCLE_REASONS.no_followup_7d) noFollowup += 1;
  }
  return { noFirst, noFollowup, total: noFirst + noFollowup, blocked: noFirst + noFollowup > 0 };
}

export function countClaimedForOwner(leads, ownerId) {
  return (leads || []).filter((lead) => lead.owner_id === ownerId && lead.pool_status === 'claimed').length;
}

/* ------------------------------ 安全 DTO（硬脱敏） ------------------------------ */

/** 公海/未领取客户：仅脱敏字段，绝不含明文手机号/姓名/跟进记录 */
export function toPoolLeadDto(lead, { nowMs, logs = [], actorId = '' } = {}) {
  const cooldownActive = globalCooldownActive(lead, nowMs);
  const originalBlocked = originalClaimerBlocked(logs, lead.id, actorId, nowMs);
  return {
    id: lead.id,
    pool_status: 'pool',
    name_masked: lead.name_masked || maskCrmName(lead.name),
    phone_masked: lead.phone_masked || maskCrmPhone(lead.phone),
    source_channel: lead.source_channel || '',
    order_count: Number(lead.order_count) || 0,
    last_visit_at: lead.last_visit_at || null,
    ticket_types: Array.isArray(lead.ticket_types) ? lead.ticket_types : [],
    cooldown_until: lead.cooldown_until || null,
    cooldown_active: cooldownActive,
    original_claimer_blocked: originalBlocked,
    reason: lead.last_pool_reason || ''
  };
}

/** 归属人/主管/管理员可见的完整客户 DTO（含明文手机号与姓名；含跟进/预约/成交状态） */
export function toOwnedLeadDto(lead, { nowMs, followups = [] } = {}) {
  const kind = overdueKindOf(lead, nowMs);
  return {
    id: lead.id,
    pool_status: lead.pool_status,
    pool_status_label: CRM_POOL_STATUS_LABELS[lead.pool_status] || lead.pool_status,
    name: lead.name,
    name_masked: lead.name_masked || maskCrmName(lead.name),
    phone: lead.phone,
    phone_masked: lead.phone_masked || maskCrmPhone(lead.phone),
    source_channel: lead.source_channel || '',
    owner_id: lead.owner_id || '',
    owner_name: lead.owner_name || '',
    claimed_at: lead.claimed_at || null,
    first_followup_at: lead.first_followup_at || null,
    last_followup_at: lead.last_followup_at || null,
    next_followup_at: lead.next_followup_at || null,
    appointment_at: lead.appointment_at || null,
    appointment_note: lead.appointment_note || '',
    intent_level: lead.intent_level || '',
    intent_label: CRM_INTENT_LABELS[lead.intent_level || ''] || '待判断',
    order_count: Number(lead.order_count) || 0,
    last_visit_at: lead.last_visit_at || null,
    ticket_types: Array.isArray(lead.ticket_types) ? lead.ticket_types : [],
    frozen_reason: lead.frozen_reason || '',
    unfreeze_at: lead.unfreeze_at || null,
    cooldown_until: lead.cooldown_until || null,
    last_pool_reason: lead.last_pool_reason || '',
    import_batch_id: lead.import_batch_id || '',
    overdue: Boolean(kind),
    overdue_kind: kind,
    created_at: lead.created_at || null,
    updated_at: lead.updated_at || null,
    followups: (Array.isArray(followups) ? followups : [])
      .filter((item) => String(item.lead_id) === String(lead.id))
      .slice().sort((a, b) => toMs(b.created_at) - toMs(a.created_at))
  };
}

export function toFollowupDto(row) {
  return {
    id: row.id,
    lead_id: row.lead_id,
    kind: row.kind || 'followup',
    result: row.result || '',
    result_label: row.result ? (CRM_FOLLOWUP_RESULT_LABELS[row.result] || row.result) : '',
    intent_level: row.intent_level || '',
    intent_label: CRM_INTENT_LABELS[row.intent_level || ''] || '待判断',
    note: row.note || '',
    next_followup_at: row.next_followup_at || null,
    appointment_at: row.appointment_at || null,
    appointment_note: row.appointment_note || '',
    actor_id: row.actor_id || '',
    actor_name: row.actor_name || '',
    created_at: row.created_at || null
  };
}

/* ------------------------------ 跟进 / 预约 / 流转入参校验 ------------------------------ */

function optionalIso(value, field) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const ms = toMs(value);
  if (!Number.isFinite(ms)) throw crmPoolError('INVALID_FOLLOWUP', field);
  return isoFromMs(ms);
}

export function validateFollowupPayload(payload, { nowMs = Date.now() } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const kind = body.kind === 'appointment' ? 'appointment' : 'followup';
  const result = String(body.result ?? '').trim();
  const intentLevel = String(body.intentLevel ?? body.intent_level ?? '').trim();
  if (!CRM_INTENT_LEVELS.includes(intentLevel)) throw crmPoolError('INVALID_FOLLOWUP', 'intentLevel');
  const note = String(body.note ?? '').trim().slice(0, CRM_MAX_NOTE);
  const nextFollowupAt = optionalIso(body.nextFollowupAt ?? body.next_followup_at, 'nextFollowupAt');
  const appointmentAt = optionalIso(body.appointmentAt ?? body.appointment_at, 'appointmentAt');
  const appointmentNote = String(body.appointmentNote ?? body.appointment_note ?? '').trim().slice(0, 500);
  if (kind === 'appointment') {
    if (!appointmentAt) throw crmPoolError('INVALID_APPOINTMENT', 'appointmentAt');
    return { kind, result: '', intentLevel, note, nextFollowupAt, appointmentAt, appointmentNote };
  }
  if (!CRM_FOLLOWUP_RESULTS.includes(result)) throw crmPoolError('INVALID_FOLLOWUP', 'result');
  if (kind === 'followup' && nextFollowupAt && toMs(nextFollowupAt) < nowMs - 60000) throw crmPoolError('INVALID_FOLLOWUP', 'nextFollowupAt');
  return { kind, result, intentLevel, note, nextFollowupAt, appointmentAt, appointmentNote };
}

export function validateReturnReason(reason) {
  const text = String(reason ?? '').trim();
  if (!CRM_RETURN_REASONS.includes(text)) throw crmPoolError('INVALID_REASON', 'reason');
  return text;
}

export function validateStopReason(reason) {
  const text = String(reason ?? '').trim();
  if (!CRM_STOP_REASONS.includes(text)) throw crmPoolError('INVALID_REASON', 'reason');
  return text;
}

function cleanText(value, max = 80) {
  return String(value ?? '').trim().slice(0, max);
}

export function validateTransferPayload(payload, actor = null) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const targetId = cleanText(body.toOwnerId ?? body.to_owner_id ?? body.targetOwnerId, 80);
  const targetName = cleanText(body.toOwnerName ?? body.to_owner_name ?? body.targetOwnerName, 80);
  if (!targetId) throw crmPoolError('INVALID_TARGET_OWNER', 'toOwnerId');
  if (actor?.id && targetId === String(actor.id)) {
    // 允许主管转交给他人；转给操作者本人是合法的（主管接回跟进），但转给当前归属人非法在 store 判定
  }
  const name = targetName || targetId;
  return { targetOwnerId: targetId, targetOwnerName: name, toOwnerId: targetId, toOwnerName: name };
}

/* ------------------------------ 模拟批次导入流水线（100% 合成） ------------------------------ */

function pad(n, width) { return String(n).padStart(width, '0'); }

/**
 * 合成夹具（对应真实报表口径但不含任何真实客户信息）：
 * - 总行 689；来源「排卡课」544 行（已使用）+「其他表」145 行；
 * - 格式无效 171 行 → 有效格式 518 行；
 * - 有效行排除：已有会员 40、已有归属 35、禁联名单 18、授权未核实 25（合计 118）；
 * - 剩余有效可导入 400 行 → 按手机号合并为 325 位客户（其中 75 位客户各有 2 笔单次票订单）→ 400 笔订单。
 * 所有手机号均为 1390001xxxx / 1390002xxxx 虚构号段。
 */
export function buildSyntheticImportFixture() {
  const rows = [];
  const scheduleCount = 544;
  const total = 689;
  // 1) 先构造有效行索引与无效行索引
  const invalidIndices = new Set();
  for (let i = 0; i < 171; i += 1) invalidIndices.add(i); // 171 行排卡课格式无效
  const validIndices = [];
  for (let i = 0; i < total; i += 1) if (!invalidIndices.has(i)) validIndices.push(i);
  // 2) 有效行排除标记（按固定顺序分配，保证每次生成完全一致）
  const flagsByIndex = new Map();
  let cursor = 0;
  for (let i = 0; i < 40; i += 1) flagsByIndex.set(validIndices[cursor++], { existing_member: true });
  for (let i = 0; i < 35; i += 1) flagsByIndex.set(validIndices[cursor++], { has_owner: true });
  for (let i = 0; i < 18; i += 1) flagsByIndex.set(validIndices[cursor++], { do_not_contact: true });
  for (let i = 0; i < 25; i += 1) flagsByIndex.set(validIndices[cursor++], { authorization_verified: false });
  const eligibleIndices = validIndices.slice(cursor); // 400 行
  // 3) 合格行 → 325 个手机号（前 250 个 1 单，后 75 个 2 单）
  const phoneByEligibleOrder = [];
  for (let k = 0; k < 250; k += 1) phoneByEligibleOrder.push(`1390002${pad(k, 4)}`);
  for (let k = 250; k < 325; k += 1) { phoneByEligibleOrder.push(`1390002${pad(k, 4)}`); phoneByEligibleOrder.push(`1390002${pad(k, 4)}`); }
  const eligibleSet = new Map(eligibleIndices.map((rowIndex, position) => [rowIndex, position]));
  const ticketTypes = ['成人单次票', '亲子单次票', '儿童单次票'];
  let excludedSeq = 0;
  let validSeq = 0;
  for (let i = 0; i < total; i += 1) {
    const source = i < scheduleCount ? '排卡课' : '其他表';
    const base = { row_no: i + 1, source };
    if (invalidIndices.has(i)) {
      const badPhone = i % 3 === 0 ? '' : (i % 3 === 1 ? '12345' : '1390000');
      rows.push({ ...base, name: i % 5 === 0 ? '' : `合成家长${pad(i + 1, 3)}`, phone: badPhone, ticket_type: '', order_no: '', consumed_at: '', redeemed_at: '' });
      continue;
    }
    const flags = flagsByIndex.get(i);
    if (flags) {
      const seq = excludedSeq++;
      const phone = `1390001${pad(seq, 4)}`;
      rows.push({
        ...base, name: `合成排除客户${pad(seq + 1, 3)}`, phone,
        ticket_type: ticketTypes[seq % ticketTypes.length],
        order_no: `SYN-EXC-${pad(seq + 1, 4)}`,
        consumed_at: `2026-12-${pad(1 + (seq % 24), 2)}T10:00:00+08:00`,
        redeemed_at: `2026-12-${pad(1 + (seq % 24), 2)}T14:00:00+08:00`,
        existing_member: flags.existing_member === true,
        has_owner: flags.has_owner === true,
        do_not_contact: flags.do_not_contact === true,
        authorization_verified: flags.authorization_verified !== false
      });
      continue;
    }
    const position = eligibleSet.get(i);
    const seq = validSeq++;
    const phone = phoneByEligibleOrder[position];
    const day = 1 + (seq % 24);
    rows.push({
      ...base, name: `合成家长${pad(position + 1, 3)}`, phone,
      ticket_type: ticketTypes[seq % ticketTypes.length],
      order_no: `SYN-ORD-${pad(seq + 1, 4)}`,
      consumed_at: `2026-12-${pad(day, 2)}T10:00:00+08:00`,
      redeemed_at: `2026-12-${pad(day, 2)}T15:00:00+08:00`,
      existing_member: false, has_owner: false, do_not_contact: false, authorization_verified: true
    });
  }
  return { batchId: 'SYN-BATCH-20261226-01', sourceName: '合成报表（排卡课 544 行 + 其他表 145 行）', rows };
}

/**
 * 导入流水线（纯函数，不读写任何文件）：
 * 行格式校验 → 排除（已有会员/已有归属/禁联/授权未核实）→ 按手机号合并订单 → 与库内已有主档/订单去重 → 预检报告。
 */
export function processImportRows(rows, {
  batchId = '', sourceName = '', existingLeadPhones = null, existingOrderKeys = null
} = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const existingPhones = existingLeadPhones instanceof Set ? existingLeadPhones : new Set(existingLeadPhones || []);
  const existingOrders = existingOrderKeys instanceof Set ? existingOrderKeys : new Set(existingOrderKeys || []);
  const excluded = { existing_member: 0, has_owner: 0, do_not_contact: 0, authorization_unverified: 0 };
  let invalidFormat = 0;
  let validFormat = 0;
  let usedScheduleRows = 0;
  let existingPoolLeadsSkipped = 0;
  let existingOrdersSkipped = 0;
  const byPhone = new Map();
  const usedOrderKeys = new Set();
  let syntheticOrderSeq = 0;

  for (const raw of list) {
    const row = raw && typeof raw === 'object' ? raw : {};
    if (String(row.source || '').trim() === '排卡课') usedScheduleRows += 1;
    const phone = normalizeCrmPhone(row.phone);
    const name = String(row.name ?? '').trim();
    if (!phone || !name) { invalidFormat += 1; continue; }
    validFormat += 1;
    if (row.existing_member === true) { excluded.existing_member += 1; continue; }
    if (row.has_owner === true) { excluded.has_owner += 1; continue; }
    if (row.do_not_contact === true) { excluded.do_not_contact += 1; continue; }
    if (row.authorization_verified === false) { excluded.authorization_unverified += 1; continue; }
    if (existingPhones.has(phone)) { existingPoolLeadsSkipped += 1; continue; }
    const orderNo = String(row.order_no ?? row.orderNo ?? '').trim() || `SYN-AUTO-${pad(++syntheticOrderSeq, 5)}`;
    const dedupeKey = String(row.dedupe_key ?? `douyin:${orderNo}`).trim();
    const order = {
      order_no: orderNo,
      dedupe_key: dedupeKey,
      ticket_type: String(row.ticket_type ?? row.ticketType ?? '').trim().slice(0, 40),
      consumed_at: row.consumed_at ? isoFromMsSafe(row.consumed_at) : null,
      redeemed_at: row.redeemed_at ? isoFromMsSafe(row.redeemed_at) : null,
      source: String(row.source ?? '').trim().slice(0, 40)
    };
    let lead = byPhone.get(phone);
    if (!lead) {
      lead = {
        phone, phone_masked: maskCrmPhone(phone), name, name_masked: maskCrmName(name),
        source_channel: order.source || sourceName || '模拟导入', orders: []
      };
      byPhone.set(phone, lead);
    }
    if (!lead.orders.some((item) => item.dedupe_key === dedupeKey)) {
      lead.orders.push(order);
    }
  }

  const leads = [];
  let mergedOrderCount = 0;
  let eligibleRows = 0;
  for (const lead of byPhone.values()) {
    const orders = [];
    for (const order of lead.orders) {
      if (existingOrders.has(order.dedupe_key) || usedOrderKeys.has(order.dedupe_key)) { existingOrdersSkipped += 1; continue; }
      usedOrderKeys.add(order.dedupe_key);
      orders.push(order);
    }
    if (!orders.length) continue;
    eligibleRows += orders.length;
    const visitTimes = orders.map((item) => item.redeemed_at || item.consumed_at).filter(Boolean).sort();
    const ticketTypes = [...new Set(orders.map((item) => item.ticket_type).filter(Boolean))];
    leads.push({
      // 主档 id 使用手机号哈希，绝不含明文手机号（防止列表/日志/ID 旁路泄露）
      id: `lead_${createHash('sha256').update(`crm-pool-lead:${lead.phone}`).digest('hex').slice(0, 16)}`,
      phone: lead.phone,
      phone_masked: lead.phone_masked,
      name: lead.name,
      name_masked: lead.name_masked,
      source_channel: lead.source_channel,
      order_count: orders.length,
      last_visit_at: visitTimes.length ? visitTimes[visitTimes.length - 1] : null,
      ticket_types: ticketTypes,
      orders
    });
    mergedOrderCount += orders.length;
  }
  const excludedTotal = excluded.existing_member + excluded.has_owner + excluded.do_not_contact + excluded.authorization_unverified;
  const mergedLeadCount = leads.length;
  return {
    batchId, sourceName,
    totalRows: list.length,
    usedScheduleRows,
    validFormatRows: validFormat,
    invalidFormatRows: invalidFormat,
    excluded,
    excludedTotal,
    eligibleRows,
    mergedLeadCount,
    mergedOrderCount,
    duplicatePhoneRows: Math.max(0, eligibleRows - mergedLeadCount),
    existingPoolLeadsSkipped,
    existingOrdersSkipped,
    leads
  };
}

function isoFromMsSafe(value) {
  const ms = toMs(value);
  return Number.isFinite(ms) ? isoFromMs(ms) : null;
}

/** 管理看板统计（纯函数；仅基于服务端已加载数据，BFF 仅对 admin/manager 调用） */
export function buildCrmPoolOverview({ leads = [], followups = [], logs = [], staff = [], nowMs = Date.now(), actorId = '', canManage = false } = {}) {
  const leadById = new Map(leads.map((lead) => [String(lead.id), lead]));
  const staffMap = new Map();
  const putStaff = (id, name) => {
    const key = String(id || '').trim();
    if (!key) return;
    if (!staffMap.has(key)) staffMap.set(key, { id: key, name: String(name || key) });
    else if (name && (!staffMap.get(key).name || staffMap.get(key).name === key)) staffMap.get(key).name = String(name);
  };
  for (const item of staff) putStaff(item.id, item.name);
  for (const lead of leads) putStaff(lead.owner_id, lead.owner_name);
  for (const log of logs) {
    putStaff(log.before_owner_id, '');
    putStaff(log.after_owner_id, '');
    putStaff(log.actor_id, log.actor_name);
  }
  // 从日志补齐姓名
  for (const log of logs) { if (log.actor_id && log.actor_name) putStaff(log.actor_id, log.actor_name); }

  const perOwner = new Map();
  const ensureOwner = (id, name = '') => {
    const key = String(id || '').trim();
    if (!key) return null;
    putStaff(key, name);
    if (!perOwner.has(key)) {
      perOwner.set(key, {
        owner_id: key, owner_name: staffMap.get(key)?.name || name || key,
        claimed_total: 0, first_followup_24h: 0, intent_total: 0, appointment_total: 0,
        converted_total: 0, returned_total: 0, overdue_total: 0, holding: 0
      });
    }
    if (name && (!perOwner.get(key).owner_name || perOwner.get(key).owner_name === key)) perOwner.get(key).owner_name = name;
    return perOwner.get(key);
  };

  for (const log of logs) {
    const action = String(log.action || '');
    if (action === 'claim') {
      const row = ensureOwner(log.after_owner_id);
      if (row) row.claimed_total += 1;
    } else if (action === 'return' || action === 'recycle' || action === 'admin_return') {
      const row = ensureOwner(log.before_owner_id);
      if (row) row.returned_total += 1;
    } else if (action === 'invalid_stop' && log.before_owner_id) {
      ensureOwner(log.before_owner_id);
    } else if (action === 'transfer') {
      ensureOwner(log.before_owner_id); ensureOwner(log.after_owner_id);
    } else if (action === 'convert') {
      ensureOwner(log.before_owner_id);
    } else if (action === 'followup') {
      ensureOwner(log.actor_id, log.actor_name);
    }
  }

  for (const lead of leads) {
    const row = ensureOwner(lead.owner_id, lead.owner_name);
    if (row) {
      if (lead.pool_status === 'claimed') row.holding += 1;
      if (lead.pool_status === 'converted') row.converted_total += 1;
      if (lead.intent_level === 'high' || lead.intent_level === 'medium') row.intent_total += 1;
      if (lead.appointment_at && ['claimed', 'converted'].includes(lead.pool_status)) row.appointment_total += 1;
      if (isLeadOverdue(lead, nowMs)) row.overdue_total += 1;
    }
  }
  // 24h 首跟达标：按当前归属周期（claimed_at → first_followup_at）统计当前主档
  for (const lead of leads) {
    if (!lead.owner_id || !lead.claimed_at || !lead.first_followup_at) continue;
    const delta = toMs(lead.first_followup_at) - toMs(lead.claimed_at);
    if (Number.isFinite(delta) && delta >= 0 && delta <= CRM_FIRST_FOLLOWUP_HOURS * 3600000) {
      const row = ensureOwner(lead.owner_id, lead.owner_name);
      if (row) row.first_followup_24h += 1;
    }
  }
  const owners = [...perOwner.values()].sort((a, b) => b.claimed_total - a.claimed_total || a.owner_id.localeCompare(b.owner_id));
  const batchLogs = logs.filter((log) => ['import_batch', 'rollback_batch'].includes(log.action));
  const batches = batchLogs
    .slice().sort((a, b) => toMs(b.created_at) - toMs(a.created_at))
    .map((log) => ({
      batch_id: log.batch_id, action: log.action, actor_name: log.actor_name || '',
      detail: log.detail || {}, created_at: log.created_at
    }));
  const poolCount = leads.filter((lead) => lead.pool_status === 'pool').length;
  const holdingCount = leads.filter((lead) => lead.pool_status === 'claimed').length;
  const totals = {
    leads_total: leads.length,
    pool_remaining: poolCount,
    pool_cooldown: leads.filter((lead) => lead.pool_status === 'pool' && globalCooldownActive(lead, nowMs)).length,
    held: holdingCount,
    holding: holdingCount,
    converted: leads.filter((lead) => lead.pool_status === 'converted').length,
    invalid_stopped: leads.filter((lead) => lead.pool_status === 'invalid_stopped').length,
    overdue: leads.filter((lead) => isLeadOverdue(lead, nowMs)).length,
    appointment: leads.filter((lead) => lead.appointment_at && ['claimed', 'converted'].includes(lead.pool_status)).length,
    intent: leads.filter((lead) => ['high', 'medium'].includes(lead.intent_level) && ['claimed', 'converted'].includes(lead.pool_status)).length,
    claimed_total: logs.filter((log) => log.action === 'claim').length,
    returned_total: logs.filter((log) => ['return', 'recycle', 'admin_return'].includes(log.action)).length,
    first_followup_24h: owners.reduce((sum, row) => sum + row.first_followup_24h, 0),
    followups_total: followups.length
  };
  return {
    generated_at: isoFromMs(nowMs),
    totals,
    owners,
    staff: [...staffMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    batches,
    actor_can_manage: Boolean(canManage),
    actor_owner_id: actorId
  };
}
