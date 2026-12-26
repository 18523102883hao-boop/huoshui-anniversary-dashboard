import { randomUUID } from 'node:crypto';
import { StoreError } from './store-utils.mjs';
import {
  CRM_BATCH_ID_PATTERN, CRM_GLOBAL_COOLDOWN_DAYS, CRM_POOL_LIMIT, CRM_RECYCLE_REASONS,
  addHours, crmPoolError, countClaimedForOwner, isoFromMs, normalizeCrmPhone, overdueKindOf,
  originalClaimerBlocked, globalCooldownActive, toMs, validateReturnReason, validateStopReason
} from './crm-pool-core.mjs';

/**
 * 模块 4 · CRM 客户公海进程内存储（本地开发/隔离预览/E2E 合成数据；生产走 crm-pool-postgrest-store 最小权限 RPC）。
 * 语义与 SQL RPC 保持一致：原子领取（条件校验）、库容 20、双冷却、24h/7d 回收、逾期禁领、状态流转、批次导入/回滚。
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

  return {
    mode: 'memory',
    _db: db,
    newId,
    async list(resource) {
      const key = String(resource || '').trim().toLowerCase();
      if (!['leads', 'orders', 'followups', 'logs'].includes(key)) throw new StoreError('INVALID_INPUT', '不支持的客户公海资源', 400);
      return clone(db[key]);
    },
    async claimLead({ leadId, actorId, actorName = '', now } = {}) {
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
        claimed_at: nowIsoText, first_followup_at: null, last_followup_at: null, next_followup_at: null,
        appointment_at: null, appointment_note: '', intent_level: '', cooldown_until: null,
        frozen_reason: '', unfreeze_at: null, last_pool_reason: '', updated_at: nowIsoText
      });
      pushLog({ lead_id: lead.id, action: 'claim', before_owner_id: '', after_owner_id: actorId, actor_id: actorId, actor_name: actorName }, nowIsoText);
      return clone(lead);
    },
    async createFollowup({ id, leadId, actorId, actorName = '', kind = 'followup', result = '', intentLevel = '', note = '', nextFollowupAt = null, appointmentAt = null, appointmentNote = '', now } = {}) {
      const lead = findLead(leadId);
      if (!lead) throw crmPoolError('LEAD_NOT_FOUND');
      if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
      assertOwner(lead, actorId);
      const nowIsoText = nowIso(now);
      const row = {
        id: id || newId('cpf'),
        lead_id: lead.id,
        kind: kind === 'appointment' ? 'appointment' : 'followup',
        result: result || '',
        intent_level: intentLevel || '',
        note: String(note || '').slice(0, 1000),
        next_followup_at: nextFollowupAt || null,
        appointment_at: appointmentAt || null,
        appointment_note: String(appointmentNote || '').slice(0, 500),
        actor_id: String(actorId), actor_name: String(actorName || actorId), created_at: nowIsoText
      };
      lead.first_followup_at = lead.first_followup_at || nowIsoText;
      lead.last_followup_at = nowIsoText;
      lead.updated_at = nowIsoText;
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
    async leadAction({ action, leadId, actorId, actorName = '', payload = {}, now } = {}) {
      const lead = findLead(leadId);
      if (!lead) throw crmPoolError('LEAD_NOT_FOUND');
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
        lead.cooldown_until = isoFromMs(addHours(nowMs, CRM_GLOBAL_COOLDOWN_DAYS * 24));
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
        const note = String(body.note ?? '').trim().slice(0, 500);
        lead.pool_status = 'converted';
        lead.next_followup_at = null;
        lead.updated_at = nowIsoText;
        pushLog({ lead_id: lead.id, action: 'convert', before_owner_id: lead.owner_id, after_owner_id: lead.owner_id, actor_id: actorId, actor_name: actorName, reason: note, detail: { note } }, nowIsoText);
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
        lead.owner_id = targetId;
        lead.owner_name = targetName;
        lead.claimed_at = nowIsoText;
        lead.first_followup_at = null;
        lead.last_followup_at = null;
        lead.next_followup_at = null;
        lead.intent_level = '';
        lead.updated_at = nowIsoText;
        pushLog({
          lead_id: lead.id, action: 'transfer', before_owner_id: previousOwner, after_owner_id: targetId,
          actor_id: actorId, actor_name: actorName, reason: String(body.note ?? '').trim().slice(0, 200), detail: { note: String(body.note ?? '').trim().slice(0, 500) }
        }, nowIsoText);
        return clone(lead);
      }
      if (normalized === 'admin_return') {
        if (lead.pool_status !== 'claimed') throw crmPoolError('LEAD_NOT_ACTIVE');
        const previousOwner = lead.owner_id;
        clearActiveFields(lead);
        lead.pool_status = 'pool';
        lead.cooldown_until = null;
        lead.last_pool_reason = String(body.reason || '主管回池').trim().slice(0, 80) || '主管回池';
        lead.frozen_reason = '';
        lead.unfreeze_at = null;
        lead.updated_at = nowIsoText;
        pushLog({
          lead_id: lead.id, action: 'admin_return', before_owner_id: previousOwner, after_owner_id: '',
          actor_id: actorId, actor_name: actorName, reason: lead.last_pool_reason, detail: { note: String(body.note ?? '').trim().slice(0, 500) }
        }, nowIsoText);
        return clone(lead);
      }
      throw crmPoolError('INVALID_ACTION');
    },
    async recycleLeads({ now } = {}) {
      const nowMs = toMs(now);
      const nowIsoText = nowIso(now);
      const leadIds = [];
      for (const lead of db.leads) {
        const kind = overdueKindOf(lead, nowMs);
        if (!kind) continue;
        const previousOwner = lead.owner_id;
        clearActiveFields(lead);
        lead.pool_status = 'pool';
        lead.cooldown_until = isoFromMs(addHours(nowMs, CRM_GLOBAL_COOLDOWN_DAYS * 24));
        lead.last_pool_reason = kind;
        lead.frozen_reason = '';
        lead.unfreeze_at = null;
        lead.updated_at = nowIsoText;
        pushLog({ lead_id: lead.id, action: 'recycle', before_owner_id: previousOwner, after_owner_id: '', actor_id: 'system', actor_name: 'system', reason: kind }, nowIsoText);
        leadIds.push(lead.id);
      }
      return { recycled: leadIds.length, leadIds };
    },
    async importBatch({ batchId, sourceName = '', leads = [], actorId = '', actorName = '', now } = {}) {
      const id = String(batchId || '').trim();
      if (!CRM_BATCH_ID_PATTERN.test(id)) throw crmPoolError('INVALID_BATCH', 'batchId');
      if (!Array.isArray(leads) || !leads.length) throw crmPoolError('INVALID_BATCH', 'leads');
      const nowIsoText = nowIso(now);
      const existingImport = db.logs.find((log) => log.action === 'import_batch' && log.batch_id === id);
      const existingRollback = db.logs.find((log) => log.action === 'rollback_batch' && log.batch_id === id);
      if (existingRollback) throw crmPoolError('BATCH_ROLLED_BACK');
      if (existingImport) {
        return { idempotent: true, insertedLeads: 0, insertedOrders: 0, batchId: id, summary: clone(existingImport.detail || {}) };
      }
      // 预校验整批：手机号合法唯一、订单去重键不冲突、不与库内主档/订单冲突
      const seenPhones = new Set();
      const seenKeys = new Set(db.orders.map((order) => String(order.dedupe_key)));
      const existingPhones = new Set(db.leads.map((lead) => String(lead.phone)));
      const prepared = [];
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
            ticket_type: String(order.ticket_type ?? '').slice(0, 40),
            consumed_at: order.consumed_at || null,
            redeemed_at: order.redeemed_at || null,
            source: String(order.source ?? '').slice(0, 40),
            import_batch_id: id,
            created_at: nowIsoText
          });
        }
        prepared.push({ lead: raw, orders: preparedOrders });
      }
      let insertedOrders = 0;
      for (const { lead: raw, orders } of prepared) {
        const visitTimes = orders.map((order) => order.redeemed_at || order.consumed_at).filter(Boolean).sort();
        const ticketTypes = [...new Set(orders.map((order) => order.ticket_type).filter(Boolean))];
        db.leads.push({
          id: String(raw.id || newId('lead')),
          phone: normalizeCrmPhone(raw.phone),
          phone_masked: String(raw.phone_masked || ''),
          name: String(raw.name || '').trim().slice(0, 80),
          name_masked: String(raw.name_masked || ''),
          source_channel: String(raw.source_channel || sourceName || '模拟导入').slice(0, 80),
          pool_status: 'pool',
          owner_id: '', owner_name: '',
          claimed_at: null, first_followup_at: null, last_followup_at: null, next_followup_at: null,
          appointment_at: null, appointment_note: '', intent_level: '',
          order_count: orders.length, last_visit_at: visitTimes.length ? visitTimes[visitTimes.length - 1] : null,
          ticket_types: ticketTypes,
          cooldown_until: null, frozen_reason: '', unfreeze_at: null, last_pool_reason: '',
          import_batch_id: id, created_at: nowIsoText, updated_at: nowIsoText
        });
        for (const order of orders) {
          db.orders.push(order);
          insertedOrders += 1;
        }
      }
      const summary = { leads: prepared.length, orders: insertedOrders, source: sourceName || '' };
      pushLog({ lead_id: '', action: 'import_batch', actor_id: actorId, actor_name: actorName, batch_id: id, detail: summary }, nowIsoText);
      return { idempotent: false, insertedLeads: prepared.length, insertedOrders, batchId: id, summary };
    },
    async rollbackBatch({ batchId, actorId = '', actorName = '', now } = {}) {
      const id = String(batchId || '').trim();
      const importLog = db.logs.find((log) => log.action === 'import_batch' && log.batch_id === id);
      if (!importLog) throw crmPoolError('BATCH_NOT_FOUND');
      const nowIsoText = nowIso(now);
      const existingRollback = db.logs.find((log) => log.action === 'rollback_batch' && log.batch_id === id);
      if (existingRollback) {
        return { idempotent: true, alreadyRolledBack: true, removedLeads: 0, removedOrders: 0, batchId: id };
      }
      const batchLeads = db.leads.filter((lead) => lead.import_batch_id === id);
      const batchLeadIds = new Set(batchLeads.map((lead) => String(lead.id)));
      const blocked = batchLeads.some((lead) => lead.pool_status !== 'pool' || db.followups.some((row) => String(row.lead_id) === String(lead.id)))
        || db.followups.some((row) => batchLeadIds.has(String(row.lead_id)));
      if (blocked) throw crmPoolError('ROLLBACK_BLOCKED');
      const expectedLeads = Number(importLog.detail?.leads);
      const expectedOrders = Number(importLog.detail?.orders);
      const batchOrders = db.orders.filter((order) => order.import_batch_id === id || batchLeadIds.has(String(order.lead_id)));
      if (Number.isFinite(expectedLeads) && expectedLeads !== batchLeads.length) throw crmPoolError('ROLLBACK_MISMATCH', 'leads');
      if (Number.isFinite(expectedOrders) && expectedOrders !== batchOrders.length) throw crmPoolError('ROLLBACK_MISMATCH', 'orders');
      const batchOrderIds = new Set(batchOrders.map((order) => String(order.id)));
      db.orders = db.orders.filter((order) => !batchOrderIds.has(String(order.id)));
      db.leads = db.leads.filter((lead) => !batchLeadIds.has(String(lead.id)));
      pushLog({ lead_id: '', action: 'rollback_batch', actor_id: actorId, actor_name: actorName, batch_id: id, detail: { leads: batchLeads.length, orders: batchOrders.length } }, nowIsoText);
      return { idempotent: false, alreadyRolledBack: false, removedLeads: batchLeads.length, removedOrders: batchOrders.length, batchId: id };
    }
  };
}

/** 持久化未就绪/配置缺失时的失败关闭占位 store（仅客户公海接口 503，不影响其他模块） */
export function createUnavailableCrmPoolStore(cause = null) {
  const message = cause?.code === 'NOT_CONFIGURED'
    ? '客户公海数据持久化服务尚未配置，请联系运维'
    : '客户公海数据持久化服务暂不可用，请稍后再试';
  const deny = async () => { throw new StoreError(cause?.code === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'UPSTREAM_UNAVAILABLE', message, 503); };
  const methods = ['list', 'claimLead', 'createFollowup', 'leadAction', 'recycleLeads', 'importBatch', 'rollbackBatch'];
  const store = { mode: 'unavailable', newId: (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}` };
  for (const name of methods) store[name] = deny;
  return store;
}
