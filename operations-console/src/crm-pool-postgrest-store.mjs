import { StoreError } from './store-utils.mjs';
import { mapCrmPoolRpcError, validateCrmExpectedUpdatedAt } from './crm-pool-core.mjs';

/**
 * 模块 4 · CRM 客户公海真实持久化适配器（Supabase/PostgREST 最小权限 RPC，与营销增长中心同款安全模式）。
 * - 复用 PERFORMANCE_UPSTREAM_BASE / PERFORMANCE_UPSTREAM_API_KEY（可用 CRM_POOL_UPSTREAM_* 覆盖）；
 * - 仅持独立令牌 CRM_POOL_UPSTREAM_TOKEN（Supabase JWT role=crm_pool_bff），与 director/manager/advisor/marketing 令牌严格分离；
 * - 仅调用 public.crm_pool_* SECURITY DEFINER RPC；crm_pool_bff 无任何表直读/直写权限、无 crm_pool_private schema USAGE；
 * - 权限切片、硬脱敏、库容/冷却/回收/导入对账由 BFF 与数据库 RPC 双重校验；错误映射为受控中文 StoreError。
 */
const RPC = Object.freeze({
  listPage: 'crm_pool_list_page',
  detail: 'crm_pool_detail',
  aggregate: 'crm_pool_aggregate',
  claim: 'crm_pool_claim',
  followup: 'crm_pool_followup',
  action: 'crm_pool_action',
  recycle: 'crm_pool_recycle',
  importBatch: 'crm_pool_import_batch',
  importContext: 'crm_pool_import_context',
  rollbackBatch: 'crm_pool_rollback_batch',
  ownerReturnAll: 'crm_pool_owner_return_all',
  ownerTransferAll: 'crm_pool_owner_transfer_all'
});

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 32 * 1024;
function normalizeValue(value) {
  if (typeof value !== 'string' || !value) return value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return value;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

function normalizeValueDeep(value) {
  if (Array.isArray(value)) return value.map(normalizeValueDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = normalizeValueDeep(item);
    return out;
  }
  // 统一把 Postgres 输出的 +00:00 时间戳（含 cooldown_until、generated_at 等字段）还原为 BFF ISO-8601 Z 口径
  return normalizeValue(value);
}

function normalizeRow(row) {
  return normalizeValueDeep(row);
}

export function createCrmPoolPostgrestStore({
  baseUrl, apiKey, token, fetchImpl = globalThis.fetch, timeoutMs = 8000
} = {}) {
  const configError = () => new StoreError('NOT_CONFIGURED', '客户公海数据持久化服务尚未配置', 503);
  let base;
  try { base = new URL(baseUrl); } catch { throw configError(); }
  const key = String(apiKey || '').trim();
  const bearer = String(token || '').trim();
  if (
    base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
    !key || !bearer || key === bearer
  ) throw configError();

  async function readLimitedJson(response, maxBytes) {
    if (!response.body) return null;
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : null;
  }

  async function callRpc(rpcName, payload) {
    let response;
    try {
      response = await fetchImpl(new URL('/rest/v1/rpc/' + rpcName, base), {
        method: 'POST',
        headers: {
          Accept: 'application/json', 'Content-Type': 'application/json',
          apikey: key, Authorization: 'Bearer ' + bearer
        },
        body: JSON.stringify(payload ?? {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '客户公海数据服务暂不可用，请稍后再试', 502);
    }
    if (!response.ok) {
      let errorBody = null;
      try { errorBody = await readLimitedJson(response, MAX_ERROR_BYTES); } catch { errorBody = null; }
      throw mapCrmPoolRpcError(errorBody, response.status);
    }
    try {
      return await readLimitedJson(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof StoreError) throw error;
      throw new StoreError('UPSTREAM_UNAVAILABLE', '客户公海数据服务响应异常，请稍后再试', 502);
    }
  }

  return {
    mode: 'postgrest',
    async listPage(query = {}) {
      const q = query && typeof query === 'object' ? query : {};
      const result = await callRpc(RPC.listPage, {
        p_query: {
          status: q.status ?? 'pool', source: q.source ?? '', search: q.search ?? '',
          ownerId: q.ownerId ?? '', department: q.department ?? '', actorId: q.actorId ?? '',
          page: q.page ?? 1, pageSize: q.pageSize ?? 30, now: q.now ?? null
        }
      });
      return normalizeValueDeep(result) || { items: [], total: 0, page: 1, pageSize: 30, hasMore: false };
    },
    async getLeadDetail({ leadId, actorId = '', now, followupLimit = 50, followupOffset = 0, logLimit = 50, logOffset = 0 } = {}) {
      const result = await callRpc(RPC.detail, {
        p_lead_id: String(leadId ?? ''), p_actor_id: String(actorId ?? ''), p_now: now ?? null,
        p_followup_limit: Number.isFinite(Number(followupLimit)) ? Math.floor(Number(followupLimit)) : 50,
        p_followup_offset: Number.isFinite(Number(followupOffset)) ? Math.max(0, Math.floor(Number(followupOffset))) : 0,
        p_log_limit: Number.isFinite(Number(logLimit)) ? Math.floor(Number(logLimit)) : 50,
        p_log_offset: Number.isFinite(Number(logOffset)) ? Math.max(0, Math.floor(Number(logOffset))) : 0
      });
      return normalizeValueDeep(result) || {
        lead: null, followups: [], followups_total: 0, followups_has_more: false,
        logs: [], logs_total: 0, logs_has_more: false, original_claimer_blocked: false
      };
    },
    async aggregate({ department = '', ownerIds = null, now, canImport = false } = {}) {
      const args = { department: department || '', now: now ?? null, canImport: canImport === true };
      if (Array.isArray(ownerIds)) args.ownerIds = ownerIds.map(String);
      const result = await callRpc(RPC.aggregate, { p_args: args });
      return normalizeValueDeep(result) || {};
    },
    async claimLead({ leadId, actorId, actorName = '', department = '', now } = {}) {
      const result = await callRpc(RPC.claim, {
        p_lead_id: String(leadId ?? ''), p_actor_id: String(actorId ?? ''), p_actor_name: String(actorName ?? ''),
        p_department: String(department ?? ''), p_now: now
      });
      return normalizeRow(result);
    },
    async createFollowup(input = {}) {
      const result = await callRpc(RPC.followup, {
        p_payload: {
          id: input.id || '', leadId: input.leadId || '', actorId: input.actorId || '', actorName: input.actorName || '',
          kind: input.kind || 'followup', result: input.result || '', intentLevel: input.intentLevel || '',
          note: input.note || '', nextFollowupAt: input.nextFollowupAt || null,
          appointmentAt: input.appointmentAt || null, appointmentNote: input.appointmentNote || '',
          expectedUpdatedAt: validateCrmExpectedUpdatedAt(input.expectedUpdatedAt), now: input.now
        }
      });
      return normalizeValueDeep(result) || {};
    },
    async leadAction({ action, leadId, actorId, actorName = '', payload = {}, now, allowedDepartments = null } = {}) {
      const body = payload && typeof payload === 'object' ? payload : {};
      const result = await callRpc(RPC.action, {
        p_action: String(action ?? ''), p_payload: {
          leadId: leadId || '', actorId: actorId || '', actorName: actorName || '',
          reason: body.reason || '', note: body.note || '',
          toOwnerId: body.toOwnerId || body.to_owner_id || body.targetOwnerId || '',
          toOwnerName: body.toOwnerName || body.to_owner_name || body.targetOwnerName || '',
          toOwnerDepartment: body.toOwnerDepartment || body.to_owner_department || '',
          supervisor: body.supervisor === true, now
        },
        p_allowed_departments: Array.isArray(allowedDepartments) ? allowedDepartments.map(String) : null
      });
      return normalizeRow(result);
    },
    async recycleLeads({ now, department = '', allowedDepartments = null } = {}) {
      return normalizeValueDeep(await callRpc(RPC.recycle, {
        p_now: now, p_department: String(department || ''),
        p_allowed_departments: Array.isArray(allowedDepartments) ? allowedDepartments.map(String) : null
      })) || { recycled: 0, leadIds: [] };
    },
    async ownerReturnAll({ ownerId, actorId, actorName = '', note = '', now, allowedDepartments = null, expectedLeadIds = null } = {}) {
      const result = await callRpc(RPC.ownerReturnAll, {
        p_owner_id: String(ownerId ?? ''), p_actor_id: String(actorId ?? ''), p_actor_name: String(actorName ?? ''),
        p_note: String(note ?? ''), p_now: now,
        p_allowed_departments: Array.isArray(allowedDepartments) ? allowedDepartments.map(String) : null,
        p_expected_lead_ids: Array.isArray(expectedLeadIds) ? expectedLeadIds.map(String) : null
      });
      return normalizeValueDeep(result) || { owner_id: ownerId, affected: 0, leadIds: [], action: 'admin_return' };
    },
    async ownerTransferAll({ ownerId, toOwnerId, toOwnerName = '', toOwnerDepartment = '', actorId, actorName = '', note = '主管批量转交', now, allowedDepartments = null, expectedLeadIds = null } = {}) {
      const result = await callRpc(RPC.ownerTransferAll, {
        p_owner_id: String(ownerId ?? ''), p_to_owner_id: String(toOwnerId ?? ''), p_to_owner_name: String(toOwnerName ?? ''),
        p_to_owner_department: String(toOwnerDepartment ?? ''), p_actor_id: String(actorId ?? ''), p_actor_name: String(actorName ?? ''),
        p_note: String(note ?? ''), p_now: now,
        p_allowed_departments: Array.isArray(allowedDepartments) ? allowedDepartments.map(String) : null,
        p_expected_lead_ids: Array.isArray(expectedLeadIds) ? expectedLeadIds.map(String) : null
      });
      return normalizeValueDeep(result) || {};
    },
    async importContext({ phones = [], orderKeys = [] } = {}) {
      return normalizeValueDeep(await callRpc(RPC.importContext, {
        p_phones: Array.isArray(phones) ? phones.map(String) : [],
        p_order_keys: Array.isArray(orderKeys) ? orderKeys.map(String) : []
      })) || { phones: [], orderKeys: [], counts: { leads: 0, orders: 0 }, batches: [] };
    },
    async importBatch({ batchId, sourceName = '', fixtureId = '', fingerprint = '', leads = [], actorId = '', actorName = '', now } = {}) {
      const result = await callRpc(RPC.importBatch, {
        p_batch: { batchId, sourceName, fixtureId, fingerprint, leads },
        p_actor_id: String(actorId ?? ''), p_actor_name: String(actorName ?? ''), p_now: now
      });
      return normalizeValueDeep(result) || {};
    },
    async rollbackBatch({ batchId, actorId = '', actorName = '', now } = {}) {
      const result = await callRpc(RPC.rollbackBatch, {
        p_batch_id: String(batchId ?? ''), p_actor_id: String(actorId ?? ''), p_actor_name: String(actorName ?? ''), p_now: now
      });
      return normalizeValueDeep(result) || {};
    }
  };
}

export { RPC as CRM_POOL_RPC_NAMES };
