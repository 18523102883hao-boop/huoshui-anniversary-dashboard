import { randomUUID } from 'node:crypto';
import { StoreError } from './store-utils.mjs';
import {
  CRM_BATCH_ID_PATTERN, CRM_MAX_BATCH_ROWS, CRM_POOL_LIMIT,
  addHours, buildCrmPoolOverview, computeCrmImportFingerprint, countClaimedForOwner, compareCrmFollowups, crmFollowupSummary, crmPoolError, crmVersionDiffers,
  globalCooldownActive, isoFromMs, normalizeCrmPhone, originalClaimerBlocked, overdueKindOf,
  sanitizeSourceChannel, sanitizeTicketType, sanitizeTicketTypes, toMs, toPoolLeadDto, validateCrmExpectedUpdatedAt, validateReturnReason, validateStopReason
} from './crm-pool-core.mjs';

/**
 * 模块 4 · CRM 客户公海进程内存储（本地开发/隔离预览/E2E 合成数据；生产走 crm-pool-postgrest-store 最小权限 RPC）。
 * 语义与 SQL RPC 保持一致：原子领取（条件校验）、库容 20、双冷却（固定 UTC 小时）、24h/7d 回收、逾期禁领、
 * 状态流转、批次指纹/摘要幂等导入、锁内状态与历史日志复查的批次回滚、按人原子批量回池/转交。
 * 存储层不联系任何真实数据源；所有手机号均为合成号段。
 */
export function createCrmPoolMemoryStore({ seed = null } = {}) {
  const db = {
    leads: structuredClone(seed?.leads || []),
    orders: structuredClone(seed?.orders || []),
    followups: structuredClone(seed?.followups || []),
    logs: structuredClone(seed?.logs || [])
  };
  const clone = (value) => structuredClone(value);
  const newId = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`;
  const nowIso = (now) => isoFromMs(toMs(now));
  // N12：Unicode 码点截取，与 SQL left(text, n) 严格一致（emoji 等补充平面字符计 1 个码点）
  const clipCodePoints = (value, max) => Array.from(String(value ?? '')).slice(0, max).join('');
  function assertDepartmentAllowed(lead, allowedDepartments) {
    if (!Array.isArray(allowedDepartments)) return;
    const allowed = allowedDepartments.map(String);
    if (!allowed.includes(String(lead?.department || ''))) throw crmPoolError('FORBIDDEN_DEPARTMENT');
  }

  function findLead(id) {
    return db.leads.find((lead) => String(lead.id) === String(id)) || null;
  }
  function pushLog(entry, nowIsoText) {
    const log = {
      id: entry.id || newId('cplog'),
      lead_id: entry.lead_id || '',
      action: entry.action,
      before_owner_id: entry.before_owner_id || '',
      after_owner_id: entry.after_owner_id || '',
      actor_id: entry.actor_id || '',
      actor_name: entry.actor_name || '',
      reason: entry.reason || '',
      batch_id: entry.batch_id || '',
      detail: entry.detail && typeof entry.detail === 'object' ? entry.detail : {},
      created_at: nowIsoText
    };
    db.logs.push(log);
    return log;
  }
  function clearActiveFields(lead) {
    lead.owner_id = '';
    lead.owner_name = '';
    lead.claimed_at = null;
    lead.first_followup_at = null;
    lead.last_followup_at = null;
    lead.next_followup_at = null;
    lead.appointment_at = null;
    lead.appointment_note = '';
    lead.intent_level = '';
  }
  function assertOwner(lead, actorId) {
    if (!actorId || String(lead.owner_id || '') !== String(actorId)) throw crmPoolError('NOT_LEAD_OWNER');
  }
  function batchLogsFor(batchId) {
    return db.logs.filter((log) => log.batch_id === batchId && ['import_batch', 'rollback_batch'].includes(log.action));
  }
  function importSummaryOf(log) {
    const detail = log?.detail && typeof log.detail === 'object' ? log.detail : {};
    return {
      leads: Number(detail.leads) || 0, orders: Number(detail.orders) || 0,
      source: String(detail.source || ''), fixtureId: String(detail.fixtureId || '')
    };
  }
  function tableCounts() {
    return { leads: db.leads.length, orders: db.orders.length };
  }

  return {
    mode: 'memory',
    _db: db,
    newId,
    async list(resource) {
      const key = String(resource || '').trim().toLowerCase();
      if (!['leads', 'orders', 'followups', 'logs'].includes(key)) throw new StoreError('INVALID_INPUT', '不支持的客户公海资源', 400);
      return clone(db[key]);
    },
    async listPage(query = {}) {
      const q = query && typeof query === 'object' ? query : {};
      const status = String(q.status ?? 'pool').trim().toLowerCase() || 'pool';
      const validStatuses = ['pool', 'claimed', 'converted', 'invalid_stopped', 'history', 'active', 'all'];
      if (!validStatuses.includes(status)) throw new StoreError('INVALID_INPUT', '不支持的筛选状态', 400);
      const source = String(q.source ?? '').trim();
      const search = String(q.search ?? '').trim().toLowerCase();
      const ownerId = String(q.ownerId ?? '').trim();
      const department = String(q.department ?? '').trim();
      const actorId = String(q.actorId ?? '').trim();
      const nowMs = toMs(q.now ?? Date.now());
      let page = 1;
      if (q.page !== undefined && q.page !== null && q.page !== '') {
        const rawPage = Number(q.page);
        if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > 10000) throw crmPoolError('INVALID_PAGE');
        page = rawPage;
      }
      const pageSize = Math.min(100, Math.max(1, Math.floor(Number(q.pageSize) || 30)));
      const filtered = db.leads.filter((lead) => {
        if (status === 'active') {
          if (lead.pool_status === 'pool') return false;
        } else if (status === 'history') {
          if (!['converted', 'invalid_stopped'].includes(lead.pool_status)) return false;
        } else if (status !== 'all' && lead.pool_status !== status) return false;
        if (source && String(lead.source_channel || '') !== source) return false;
        if (ownerId && String(lead.owner_id || '') !== ownerId) return false;
        if (department && String(lead.department || '') !== department) return false;
        if (search) {
          const haystack = [
            lead.phone_masked, lead.name_masked, lead.id, lead.source_channel,
            ...(Array.isArray(lead.ticket_types) ? lead.ticket_types : [])
          ].map((v) => String(v || '').toLowerCase()).join(' ');
          if (!haystack.includes(search)) return false;
        }
        return true;
      });
      const rank = (lead) => (status === 'active' && lead.pool_status === 'claimed' ? 0 : 0);
      const sorted = filtered.slice().sort((a, b) => {
        if (status === 'active') {
          const ar = a.pool_status === 'claimed' ? 0 : 1;
          const br = b.pool_status === 'claimed' ? 0 : 1;
          if (ar !== br) return ar - br;
        }
        void rank;
        const av = a.last_visit_at ? toMs(a.last_visit_at) : -Infinity;
        const bv = b.last_visit_at ? toMs(b.last_visit_at) : -Infinity;
        if (av !== bv) return bv - av;
        return String(a.id).localeCompare(String(b.id));
      });
      const total = sorted.length;
      const paged = sorted.slice((page - 1) * pageSize, page * pageSize);
      const latest = new Map();
      if (status !== 'pool') {
        const ids = new Set(paged.filter((lead) => lead.pool_status !== 'pool').map((lead) => lead.id));
        for (const row of db.followups) {
          if (!ids.has(row.lead_id)) continue;
          const prior = latest.get(row.lead_id);
          if (!prior || compareCrmFollowups(row, prior) < 0) latest.set(row.lead_id, row);
        }
      }
      const items = paged.map((lead) => {
        if (lead.pool_status === 'pool') {
          const { reason, cooldown_active, ...masked } = toPoolLeadDto(lead, { nowMs, actorId, logs: db.logs });
          return { ...masked, last_pool_reason: reason };
        }
        return { ...clone(lead), ...crmFollowupSummary(latest.get(lead.id)), original_claimer_blocked: false };
      });
      return { items, total, page, pageSize, hasMore: page * pageSize < total };
    },
    async getLeadDetail({ leadId, actorId = '', now, followupLimit = 50, followupOffset = 0, logLimit = 50, logOffset = 0 } = {}) {
      const lead = findLead(leadId);
      if (!lead) {
        return {
          lead: null, followups: [], followups_total: 0, followups_has_more: false,
          logs: [], logs_total: 0, logs_has_more: false, original_claimer_blocked: false
        };
      }
      const nowMs = toMs(now ?? Date.now());
      const fuLimit = Math.min(100, Math.max(1, Number.isFinite(Number(followupLimit)) ? Math.floor(Number(followupLimit)) : 50));
      const fuOffset = Math.max(0, Number.isFinite(Number(followupOffset)) ? Math.floor(Number(followupOffset)) : 0);
      const allFollowups = db.followups
        .filter((row) => String(row.lead_id) === String(lead.id))
        .sort(compareCrmFollowups);
      const followups = allFollowups.slice(fuOffset, fuOffset + fuLimit).map(clone);
      const lgLimit = Math.min(100, Math.max(1, Number.isFinite(Number(logLimit)) ? Math.floor(Number(logLimit)) : 50));
      const lgOffset = Math.max(0, Number.isFinite(Number(logOffset)) ? Math.floor(Number(logOffset)) : 0);
      const allLogs = db.logs
        .filter((row) => String(row.lead_id) === String(lead.id))
        .slice().sort((a, b) => (toMs(b.created_at) - toMs(a.created_at)) || String(b.id).localeCompare(String(a.id)));
      const logs = allLogs.slice(lgOffset, lgOffset + lgLimit).map(clone);
      const blocked = lead.pool_status === 'pool' && actorId
        ? originalClaimerBlocked(db.logs, lead.id, actorId, nowMs) : false;
      return {
        lead: clone(lead), followups, followups_total: allFollowups.length,
        followups_has_more: (fuOffset + fuLimit) < allFollowups.length,
        logs, logs_total: allLogs.length, logs_has_more: (lgOffset + lgLimit) < allLogs.length,
        original_claimer_blocked: blocked
      };
    },
    async aggregate({ department = '', ownerIds = null, now, canImport = false } = {}) {
      const nowMs = toMs(now ?? Date.now());
      const overview = buildCrmPoolOverview({
        leads: db.leads, followups: db.followups, logs: db.logs, staff: [],
        nowMs, department, ownerIds: Array.isArray(ownerIds) ? ownerIds : null
      });
      return {
        generated_at: overview.generated_at,
        totals: overview.totals,
        funnel: overview.funnel,
        owners: overview.owners,
        batches: canImport === true ? overview.batches : [],
        active_total: overview.totals.leads_total - overview.totals.pool_remaining
      };
    },
    async claimLead({ leadId, actorId, actorName = '', department = '', now } = {}) {
      const lead = findLead(leadId);
      if (!lead) throw crmPoolError('LEAD_NOT_FOUND');
      const nowMs = toMs(now);
      const nowIsoText = nowIso(now);
      if (lead.pool_status !== 'pool') {
        throw crmPoolError(lead.pool_status === 'claimed' ? 'LEAD_ALREADY_CLAIMED' : 'LEAD_NOT_CLAIMABLE');
      }
      if (globalCooldownActive(lead, nowMs)) throw crmPoolError('COOLDOWN_ACTIVE');
      if (originalClaimerBlocked(db.logs, lead.id, actorId, nowMs)) throw crmPoolError('COOLDOWN_ACTIVE');
      if (countClaimedForOwner(db.leads, actorId) >= CRM_POOL_LIMIT) throw crmPoolError('CAPACITY_LIMIT_REACHED');
      if (db.leads.some((item) => item.owner_id === actorId && overdueKindOf(item, nowMs))) throw crmPoolError('OVERDUE_CLAIM_BLOCKED');
      Object.assign(lead, {
        pool_status: 'claimed', owner_id: String(actorId), owner_name: String(actorName || actorId),
        department: String(department || ''), is_synthetic: lead.is_synthetic !== false,
        claimed_at: nowIsoText, first_followup_at: null, last_followup_at: null, next_followup_at: null,
        appointment_at: null, appointment_note: '', intent_level: '', cooldown_until: null,
        frozen_reason: '', unfreeze_at: null, last_pool_reason: '', updated_at: nowIsoText
      });
      pushLog({ lead_id: lead.id, action: 'claim', before_owner_id: '', after_owner_id: actorId, actor_id: actorId, actor_name: actorName }, nowIsoText);
      return clone(lead);
    },
    async createFollowup({ id, leadId, actorId, actorName = '', kind = 'followup', result = '', intentLevel = '', note = '', nextFollowupAt = null, appointmentAt = null, appointmentNote = '', expectedUpdatedAt, now } = {}) {
      const expected = validateCrmExpectedUpdatedAt(expectedUpdatedAt);
      const lead = findLead(leadId);
      if (!lead) throw crmPoolError('LEAD_NOT_FOUND');
      if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
      assertOwner(lead, actorId);
      const priorVersion = toMs(lead.updated_at);
      if (expected && crmVersionDiffers(lead.updated_at, expected)) throw crmPoolError('LEAD_VERSION_CONFLICT');
      // Versions must advance past the 1 ms tolerance, even when writes share a clock tick.
      const nowMs = toMs(nowIso(now));
      const priorFollowup = toMs(lead.last_followup_at);
      const nowIsoText = isoFromMs(Number.isFinite(priorFollowup) ? Math.max(nowMs, priorFollowup + 1) : nowMs);
      const row = {
        id: id || newId('cpf'),
        lead_id: lead.id,
        kind: kind === 'appointment' ? 'appointment' : 'followup',
        // 预约与 SQL 统一：result 为空时存 NULL（HTTP DTO 再标准化为空串）
        result: kind === 'appointment' ? null : (result || ''),
        intent_level: intentLevel || '',
        note: clipCodePoints(note || '', 1000),
        next_followup_at: nextFollowupAt || null,
        appointment_at: appointmentAt || null,
        appointment_note: clipCodePoints(appointmentNote || '', 500),
        actor_id: String(actorId), actor_name: String(actorName || actorId), created_at: nowIsoText
      };
      lead.first_followup_at = lead.first_followup_at || nowIsoText;
      lead.last_followup_at = nowIsoText;
      lead.updated_at = isoFromMs(Number.isFinite(priorVersion) ? Math.max(toMs(nowIsoText), priorVersion + 2) : toMs(nowIsoText));
      if (row.kind === 'appointment') {
        lead.appointment_at = appointmentAt;
        lead.appointment_note = row.appointment_note;
        if (row.next_followup_at) lead.next_followup_at = row.next_followup_at;
        if (intentLevel) lead.intent_level = intentLevel;
      } else if (result === 'invalid_number' || result === 'refused') {
        lead.pool_status = 'invalid_stopped';
        lead.frozen_reason = result === 'invalid_number' ? '空号' : '明确拒联';
        lead.unfreeze_at = null;
        lead.next_followup_at = null;
        lead.appointment_at = null;
        lead.appointment_note = '';
        lead.intent_level = intentLevel || 'none';
        pushLog({
          lead_id: lead.id, action: 'invalid_stop', before_owner_id: lead.owner_id, after_owner_id: lead.owner_id,
          actor_id: actorId, actor_name: actorName, reason: lead.frozen_reason, detail: { followup_id: row.id }
        }, nowIsoText);
      } else {
        lead.next_followup_at = nextFollowupAt ?? lead.next_followup_at ?? null;
        if (intentLevel) lead.intent_level = intentLevel;
        if (appointmentAt) { lead.appointment_at = appointmentAt; lead.appointment_note = row.appointment_note; }
      }
      db.followups.push(row);
      return { lead: clone(lead), followup: clone(row) };
    },
    async leadAction({ action, leadId, actorId, actorName = '', payload = {}, now, allowedDepartments = null } = {}) {
      const lead = findLead(leadId);
      if (!lead) throw crmPoolError('LEAD_NOT_FOUND');
      // N1：与 SQL 一致，取得客户“行锁”后先复验调用方允许部门（防跨部门 TOCTOU）
      assertDepartmentAllowed(lead, allowedDepartments);
      const nowMs = toMs(now);
      const nowIsoText = nowIso(now);
      const body = payload && typeof payload === 'object' ? payload : {};
      const normalized = String(action || '').trim();
      if (normalized === 'return') {
        assertOwner(lead, actorId);
        if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
        const reason = validateReturnReason(body.reason);
        const previousOwner = lead.owner_id;
        clearActiveFields(lead);
        lead.pool_status = 'pool';
        lead.department = '';
        lead.cooldown_until = isoFromMs(addHours(nowMs, 72));
        lead.last_pool_reason = reason;
        lead.frozen_reason = '';
        lead.unfreeze_at = null;
        lead.updated_at = nowIsoText;
        pushLog({ lead_id: lead.id, action: 'return', before_owner_id: previousOwner, after_owner_id: '', actor_id: actorId, actor_name: actorName, reason }, nowIsoText);
        return clone(lead);
      }
      if (normalized === 'stop') {
        assertOwner(lead, actorId);
        if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
        const reason = validateStopReason(body.reason);
        lead.pool_status = 'invalid_stopped';
        lead.frozen_reason = reason;
        lead.unfreeze_at = null;
        lead.next_followup_at = null;
        lead.appointment_at = null;
        lead.appointment_note = '';
        lead.updated_at = nowIsoText;
        pushLog({ lead_id: lead.id, action: 'invalid_stop', before_owner_id: lead.owner_id, after_owner_id: lead.owner_id, actor_id: actorId, actor_name: actorName, reason }, nowIsoText);
        return clone(lead);
      }
      if (normalized === 'convert') {
        if (body.supervisor !== true) assertOwner(lead, actorId);
        if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
        const note = clipCodePoints(String(body.note ?? '').trim(), 500);
        lead.pool_status = 'converted';
        lead.next_followup_at = null;
        lead.updated_at = nowIsoText;
        pushLog({ lead_id: lead.id, action: 'convert', before_owner_id: lead.owner_id, after_owner_id: lead.owner_id, actor_id: actorId, actor_name: actorName, reason: clipCodePoints(note, 160), detail: { note } }, nowIsoText);
        return clone(lead);
      }
      if (normalized === 'transfer') {
        if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
        const targetId = String(body.toOwnerId ?? '').trim();
        const targetName = String(body.toOwnerName ?? '').trim() || targetId;
        if (!targetId) throw crmPoolError('INVALID_TARGET_OWNER', 'toOwnerId');
        if (targetId === String(lead.owner_id || '')) throw crmPoolError('TRANSFER_TO_SELF');
        if (countClaimedForOwner(db.leads, targetId) >= CRM_POOL_LIMIT) throw crmPoolError('CAPACITY_LIMIT_REACHED');
        const previousOwner = lead.owner_id;
        const targetDepartment = String(body.toOwnerDepartment ?? body.to_owner_department ?? lead.department ?? '').trim();
        if (Array.isArray(allowedDepartments) && !allowedDepartments.map(String).includes(targetDepartment)) {
          throw crmPoolError('FORBIDDEN_DEPARTMENT');
        }
        lead.owner_id = targetId;
        lead.owner_name = targetName;
        lead.department = targetDepartment;
        lead.claimed_at = nowIsoText;
        lead.first_followup_at = null;
        lead.last_followup_at = null;
        lead.next_followup_at = null;
        lead.intent_level = '';
        lead.updated_at = nowIsoText;
        const note = clipCodePoints(String(body.note ?? '').trim(), 500);
        pushLog({
          lead_id: lead.id, action: 'transfer', before_owner_id: previousOwner, after_owner_id: targetId,
          actor_id: actorId, actor_name: actorName, reason: clipCodePoints(note, 160), detail: { note }
        }, nowIsoText);
        return clone(lead);
      }
      if (normalized === 'admin_return') {
        if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
        const previousOwner = lead.owner_id;
        const note = clipCodePoints(String(body.note ?? '').trim(), 500);
        clearActiveFields(lead);
        lead.pool_status = 'pool';
        lead.department = '';
        lead.cooldown_until = null;
        lead.last_pool_reason = clipCodePoints(String(body.reason || '主管回池').trim(), 160) || '主管回池';
        lead.frozen_reason = '';
        lead.unfreeze_at = null;
        lead.updated_at = nowIsoText;
        pushLog({
          lead_id: lead.id, action: 'admin_return', before_owner_id: previousOwner, after_owner_id: '',
          actor_id: actorId, actor_name: actorName, reason: lead.last_pool_reason, detail: { note }
        }, nowIsoText);
        return clone(lead);
      }
      throw crmPoolError('INVALID_ACTION');
    },
    async recycleLeads({ now, department = '', allowedDepartments = null } = {}) {
      const nowMs = toMs(now);
      const nowIsoText = nowIso(now);
      const dept = String(department || '').trim();
      const targets = [];
      for (const lead of db.leads) {
        if (dept && String(lead.department || '') !== dept) continue;
        if (!overdueKindOf(lead, nowMs)) continue;
        assertDepartmentAllowed(lead, allowedDepartments);
        targets.push(lead);
      }
      const leadIds = [];
      for (const lead of targets) {
        const kind = overdueKindOf(lead, nowMs);
        const previousOwner = lead.owner_id;
        clearActiveFields(lead);
        lead.pool_status = 'pool';
        lead.department = '';
        lead.cooldown_until = isoFromMs(addHours(nowMs, 72));
        lead.last_pool_reason = kind;
        lead.frozen_reason = '';
        lead.unfreeze_at = null;
        lead.updated_at = nowIsoText;
        pushLog({ lead_id: lead.id, action: 'recycle', before_owner_id: previousOwner, after_owner_id: '', actor_id: 'system', actor_name: 'system', reason: kind }, nowIsoText);
        leadIds.push(lead.id);
      }
      return { recycled: leadIds.length, leadIds };
    },
    async ownerReturnAll({ ownerId, actorId, actorName = '', note = '', now, allowedDepartments = null, expectedLeadIds = null } = {}) {
      const owner = String(ownerId || '').trim();
      if (!owner) throw crmPoolError('INVALID_ACTOR');
      const active = db.leads.filter((lead) => String(lead.owner_id || '') === owner && lead.pool_status === 'claimed');
      for (const lead of active) assertDepartmentAllowed(lead, allowedDepartments);
      if (Array.isArray(expectedLeadIds)) {
        for (const id of expectedLeadIds) {
          const current = findLead(id);
          if (!current || String(current.owner_id || '') !== owner || current.pool_status !== 'claimed') {
            throw crmPoolError('FORBIDDEN_DEPARTMENT');
          }
          assertDepartmentAllowed(current, allowedDepartments);
        }
      }
      if (!active.length) return { owner_id: owner, affected: 0, leadIds: [], action: 'admin_return' };
      const nowIsoText = nowIso(now);
      const safeNote = clipCodePoints(String(note ?? '').trim(), 500);
      const leadIds = [];
      for (const lead of active) {
        const previousOwner = lead.owner_id;
        clearActiveFields(lead);
        lead.pool_status = 'pool';
        lead.department = '';
        lead.cooldown_until = null;
        lead.last_pool_reason = '主管回池';
        lead.frozen_reason = '';
        lead.unfreeze_at = null;
        lead.updated_at = nowIsoText;
        pushLog({
          lead_id: lead.id, action: 'admin_return', before_owner_id: previousOwner, after_owner_id: '',
          actor_id: actorId, actor_name: actorName, reason: '主管回池', detail: { note: safeNote }
        }, nowIsoText);
        leadIds.push(lead.id);
      }
      return { owner_id: owner, affected: leadIds.length, leadIds, action: 'admin_return' };
    },
    async ownerTransferAll({ ownerId, toOwnerId, toOwnerName = '', toOwnerDepartment = '', actorId, actorName = '', note = '主管批量转交', now, allowedDepartments = null, expectedLeadIds = null } = {}) {
      const owner = String(ownerId || '').trim();
      const targetId = String(toOwnerId || '').trim();
      const targetName = String(toOwnerName || '').trim() || targetId;
      if (!owner) throw crmPoolError('INVALID_ACTOR');
      const active = db.leads.filter((lead) => String(lead.owner_id || '') === owner && lead.pool_status === 'claimed');
      for (const lead of active) assertDepartmentAllowed(lead, allowedDepartments);
      if (Array.isArray(expectedLeadIds)) {
        for (const id of expectedLeadIds) {
          const current = findLead(id);
          if (!current || String(current.owner_id || '') !== owner || current.pool_status !== 'claimed') {
            throw crmPoolError('FORBIDDEN_DEPARTMENT');
          }
          assertDepartmentAllowed(current, allowedDepartments);
        }
      }
      if (!active.length) {
        if (!targetId) throw crmPoolError('INVALID_TARGET_OWNER', 'toOwnerId');
        return { from_owner_id: owner, to_owner_id: targetId, to_owner_name: targetName, affected: 0, leadIds: [], action: 'transfer' };
      }
      if (!targetId) throw crmPoolError('INVALID_TARGET_OWNER', 'toOwnerId');
      if (targetId === owner) throw crmPoolError('TRANSFER_TO_SELF');
      const targetDepartment = String(toOwnerDepartment || '').trim();
      if (Array.isArray(allowedDepartments) && !allowedDepartments.map(String).includes(targetDepartment)) {
        throw crmPoolError('FORBIDDEN_DEPARTMENT');
      }
      if (countClaimedForOwner(db.leads, targetId) + active.length > CRM_POOL_LIMIT) throw crmPoolError('CAPACITY_LIMIT_REACHED');
      const nowIsoText = nowIso(now);
      const safeNote = clipCodePoints(String(note ?? '').trim(), 500);
      const leadIds = [];
      for (const lead of active) {
        const previousOwner = lead.owner_id;
        lead.owner_id = targetId;
        lead.owner_name = targetName;
        lead.department = targetDepartment;
        lead.claimed_at = nowIsoText;
        lead.first_followup_at = null;
        lead.last_followup_at = null;
        lead.next_followup_at = null;
        lead.intent_level = '';
        lead.updated_at = nowIsoText;
        pushLog({
          lead_id: lead.id, action: 'transfer', before_owner_id: previousOwner, after_owner_id: targetId,
          actor_id: actorId, actor_name: actorName, reason: clipCodePoints(safeNote, 160), detail: { note: safeNote }
        }, nowIsoText);
        leadIds.push(lead.id);
      }
      return { from_owner_id: owner, to_owner_id: targetId, to_owner_name: targetName, affected: leadIds.length, leadIds, action: 'transfer' };
    },
    async importContext({ phones = [], orderKeys = [] } = {}) {
      const wantedPhones = new Set((Array.isArray(phones) ? phones : []).map((phone) => String(phone || '')).filter(Boolean));
      const wantedKeys = new Set((Array.isArray(orderKeys) ? orderKeys : []).map((key) => String(key || '')).filter(Boolean));
      return {
        phones: [...new Set(db.leads.map((lead) => String(lead.phone || '')).filter((phone) => wantedPhones.has(phone)))],
        orderKeys: [...new Set(db.orders.map((order) => String(order.dedupe_key || '')).filter((key) => wantedKeys.has(key)))],
        counts: tableCounts(),
        batches: db.logs
          .filter((log) => ['import_batch', 'rollback_batch'].includes(log.action))
          .slice().sort((a, b) => toMs(b.created_at) - toMs(a.created_at))
          .map((log) => ({ batch_id: log.batch_id, action: log.action, actor_name: log.actor_name || '', detail: clone(log.detail || {}), created_at: log.created_at }))
      };
    },
    async importBatch({ batchId, sourceName = '', fixtureId = '', fingerprint = '', leads = [], actorId = '', actorName = '', now } = {}) {
      const id = String(batchId || '').trim();
      if (!CRM_BATCH_ID_PATTERN.test(id)) throw crmPoolError('INVALID_BATCH', 'batchId');
      const nowIsoText = nowIso(now);
      const existingImport = db.logs.find((log) => log.action === 'import_batch' && log.batch_id === id);
      const existingRollback = db.logs.find((log) => log.action === 'rollback_batch' && log.batch_id === id);
      if (existingRollback) throw crmPoolError('BATCH_ROLLED_BACK');
      if (existingImport) {
        const storedFp = String(existingImport.detail?.fingerprint || '');
        const incomingFp = String(fingerprint || '').trim() || (Array.isArray(leads) && leads.length
          ? computeCrmImportFingerprint({ batchId: id, sourceName, leads }) : '');
        if (storedFp && incomingFp && storedFp !== incomingFp) throw crmPoolError('BATCH_CONFLICT', 'batchId');
        const batchLeads = db.leads.filter((lead) => lead.import_batch_id === id);
        const batchLeadIds = new Set(batchLeads.map((lead) => String(lead.id)));
        const batchOrders = db.orders.filter((order) => order.import_batch_id === id || batchLeadIds.has(String(order.lead_id)));
        return {
          idempotent: true, insertedLeads: 0, insertedOrders: 0, batchId: id,
          summary: importSummaryOf(existingImport), fingerprint: storedFp || incomingFp,
          batchCounts: { leads: batchLeads.length, orders: batchOrders.length }
        };
      }
      if (!Array.isArray(leads) || !leads.length) throw crmPoolError('EMPTY_IMPORT_BATCH');
      if (leads.length > CRM_MAX_BATCH_ROWS) throw crmPoolError('INVALID_BATCH', 'leads');
      // 预校验整批：手机号合法唯一、订单去重键不冲突、不与库内主档/订单冲突（整批原子，失败不写入）
      const seenPhones = new Set();
      const seenKeys = new Set(db.orders.map((order) => String(order.dedupe_key)));
      const existingPhones = new Set(db.leads.map((lead) => String(lead.phone)));
      const prepared = [];
      const safeSourceName = sanitizeSourceChannel(sourceName);
      for (const raw of leads) {
        const phone = normalizeCrmPhone(raw?.phone);
        if (!phone || seenPhones.has(phone) || existingPhones.has(phone)) throw crmPoolError('IMPORT_CONFLICT', 'phone');
        seenPhones.add(phone);
        const orders = Array.isArray(raw?.orders) ? raw.orders : [];
        if (!orders.length) throw crmPoolError('INVALID_BATCH', 'orders');
        const preparedOrders = [];
        for (const order of orders) {
          const key = String(order?.dedupe_key || '').trim();
          const orderNo = String(order?.order_no || '').trim();
          if (!key || !orderNo || seenKeys.has(key)) throw crmPoolError('IMPORT_CONFLICT', 'dedupe_key');
          seenKeys.add(key);
          preparedOrders.push({
            id: newId('cpo'),
            lead_id: raw.id,
            phone,
            order_no: orderNo.slice(0, 80),
            dedupe_key: key.slice(0, 120),
            ticket_type: sanitizeTicketType(order.ticket_type),
            consumed_at: order.consumed_at || null,
            redeemed_at: order.redeemed_at || null,
            source: sanitizeSourceChannel(order.source),
            import_batch_id: id,
            created_at: nowIsoText
          });
        }
        prepared.push({ lead: raw, orders: preparedOrders });
      }
      const incomingFp = String(fingerprint || '').trim() || computeCrmImportFingerprint({ batchId: id, sourceName, leads });
      let insertedOrders = 0;
      for (const { lead: raw, orders } of prepared) {
        const visitTimes = orders.map((order) => order.redeemed_at || order.consumed_at).filter(Boolean).sort();
        const ticketTypes = sanitizeTicketTypes(orders.map((order) => order.ticket_type));
        db.leads.push({
          id: String(raw.id || newId('lead')),
          phone: normalizeCrmPhone(raw.phone),
          phone_masked: String(raw.phone_masked || ''),
          name: String(raw.name || '').trim().slice(0, 80),
          name_masked: String(raw.name_masked || ''),
          source_channel: sanitizeSourceChannel(raw.source_channel) || safeSourceName || '其他',
          pool_status: 'pool',
          owner_id: '', owner_name: '', department: '',
          claimed_at: null, first_followup_at: null, last_followup_at: null, next_followup_at: null,
          appointment_at: null, appointment_note: '', intent_level: '',
          order_count: orders.length, last_visit_at: visitTimes.length ? visitTimes[visitTimes.length - 1] : null,
          ticket_types: ticketTypes,
          cooldown_until: null, frozen_reason: '', unfreeze_at: null, last_pool_reason: '',
          is_synthetic: true,
          import_batch_id: id, created_at: nowIsoText, updated_at: nowIsoText
        });
        for (const order of orders) {
          db.orders.push(order);
          insertedOrders += 1;
        }
      }
      const summary = { leads: prepared.length, orders: insertedOrders, source: String(sourceName || '').slice(0, 200), fixtureId: String(fixtureId || '') };
      pushLog({
        lead_id: '', action: 'import_batch', actor_id: actorId, actor_name: actorName, batch_id: id,
        detail: { ...summary, fingerprint: incomingFp }
      }, nowIsoText);
      // N3：批次级对账仅统计本批次归属记录（import_batch_id），不做跨快照全表差值
      const batchLeads = db.leads.filter((lead) => lead.import_batch_id === id);
      const batchLeadIds = new Set(batchLeads.map((lead) => String(lead.id)));
      const batchOrders = db.orders.filter((order) => order.import_batch_id === id || batchLeadIds.has(String(order.lead_id)));
      return {
        idempotent: false, insertedLeads: prepared.length, insertedOrders, batchId: id,
        summary, fingerprint: incomingFp,
        batchCounts: { leads: batchLeads.length, orders: batchOrders.length }
      };
    },
    async rollbackBatch({ batchId, actorId = '', actorName = '', now } = {}) {
      const id = String(batchId || '').trim();
      const importLog = db.logs.find((log) => log.action === 'import_batch' && log.batch_id === id);
      if (!importLog) throw crmPoolError('BATCH_NOT_FOUND');
      const nowIsoText = nowIso(now);
      const existingRollback = db.logs.find((log) => log.action === 'rollback_batch' && log.batch_id === id);
      const before = tableCounts();
      if (existingRollback) {
        return {
          idempotent: true, alreadyRolledBack: true, removedLeads: 0, removedOrders: 0, batchId: id,
          summary: importSummaryOf(importLog),
          tableCounts: { leadsBefore: before.leads, ordersBefore: before.orders, leadsAfter: before.leads, ordersAfter: before.orders }
        };
      }
      // 与 SQL 锁内复查同口径：先锁定同批客户（内存为单步同步），复查当前状态、跟进与所有非 import_batch 历史日志
      const batchLeads = db.leads.filter((lead) => lead.import_batch_id === id);
      const batchLeadIds = new Set(batchLeads.map((lead) => String(lead.id)));
      const blocked = batchLeads.some((lead) => lead.pool_status !== 'pool')
        || db.followups.some((row) => batchLeadIds.has(String(row.lead_id)))
        || db.logs.some((log) => batchLeadIds.has(String(log.lead_id)) && String(log.action || '') !== 'import_batch');
      if (blocked) throw crmPoolError('ROLLBACK_BLOCKED');
      const expectedLeads = Number(importLog.detail?.leads);
      const expectedOrders = Number(importLog.detail?.orders);
      const batchOrders = db.orders.filter((order) => order.import_batch_id === id || batchLeadIds.has(String(order.lead_id)));
      if (Number.isFinite(expectedLeads) && expectedLeads !== batchLeads.length) throw crmPoolError('ROLLBACK_MISMATCH', 'leads');
      if (Number.isFinite(expectedOrders) && expectedOrders !== batchOrders.length) throw crmPoolError('ROLLBACK_MISMATCH', 'orders');
      const batchOrderIds = new Set(batchOrders.map((order) => String(order.id)));
      db.orders = db.orders.filter((order) => !batchOrderIds.has(String(order.id)));
      db.leads = db.leads.filter((lead) => !batchLeadIds.has(String(lead.id)));
      pushLog({
        lead_id: '', action: 'rollback_batch', actor_id: actorId, actor_name: actorName, batch_id: id,
        detail: { leads: batchLeads.length, orders: batchOrders.length }
      }, nowIsoText);
      return {
        idempotent: false, alreadyRolledBack: false, removedLeads: batchLeads.length, removedOrders: batchOrders.length,
        batchId: id, summary: importSummaryOf(importLog),
        tableCounts: { leadsBefore: before.leads, ordersBefore: before.orders, leadsAfter: db.leads.length, ordersAfter: db.orders.length }
      };
    }
  };
}

/** 持久化未就绪/配置缺失时的失败关闭占位 store（仅客户公海接口 503，不影响其他模块） */
export function createUnavailableCrmPoolStore(cause = null) {
  const message = cause?.code === 'NOT_CONFIGURED'
    ? '客户公海数据持久化服务尚未配置，请联系运维'
    : '客户公海数据持久化服务暂不可用，请稍后再试';
  const deny = async () => { throw new StoreError(cause?.code === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'UPSTREAM_UNAVAILABLE', message, 503); };
  const methods = [
    'list', 'listPage', 'getLeadDetail', 'aggregate', 'claimLead', 'createFollowup', 'leadAction',
    'recycleLeads', 'ownerReturnAll', 'ownerTransferAll', 'importContext', 'importBatch', 'rollbackBatch'
  ];
  const store = { mode: 'unavailable', newId: (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}` };
  for (const name of methods) store[name] = deny;
  return store;
}
