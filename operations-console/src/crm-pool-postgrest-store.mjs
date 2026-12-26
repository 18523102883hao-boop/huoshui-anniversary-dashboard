import { StoreError } from './store-utils.mjs';
import { mapCrmPoolRpcError } from './crm-pool-core.mjs';

/**
 * 模块 4 · CRM 客户公海真实持久化适配器（Supabase/PostgREST 最小权限 RPC，与营销增长中心同款安全模式）。
 * - 复用 PERFORMANCE_UPSTREAM_BASE / PERFORMANCE_UPSTREAM_API_KEY（可用 CRM_POOL_UPSTREAM_* 覆盖）；
 * - 仅持独立令牌 CRM_POOL_UPSTREAM_TOKEN（Supabase JWT role=crm_pool_bff），与 director/manager/advisor/marketing 令牌严格分离；
 * - 仅调用 public.crm_pool_* SECURITY DEFINER RPC；crm_pool_bff 无任何表直读/直写权限、无 crm_pool_private schema USAGE；
 * - 权限切片、硬脱敏、库容/冷却/回收/导入对账由 BFF 与数据库 RPC 双重校验；错误映射为受控中文 StoreError。
 */
const RPC = Object.freeze({
  list: 'crm_pool_list',
  claim: 'crm_pool_claim',
  followup: 'crm_pool_followup',
  action: 'crm_pool_action',
  recycle: 'crm_pool_recycle',
  importBatch: 'crm_pool_import_batch',
  rollbackBatch: 'crm_pool_rollback_batch'
});

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 32 * 1024;
const RESOURCES = Object.freeze(['leads', 'orders', 'followups', 'logs']);

function normalizeValue(value) {
  if (typeof value !== 'string' || !value) return value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return value;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

function normalizeRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = { ...row };
  for (const key of Object.keys(out)) {
    // 统一把 Postgres 输出的 +00:00 时间戳（含 cooldown_until 等非 _at 后缀字段）还原为 BFF ISO-8601 Z 口径
    if (typeof out[key] === 'string') out[key] = normalizeValue(out[key]);
  }
  return out;
}

function normalizeValueDeep(value) {
  if (Array.isArray(value)) return value.map(normalizeRow);
  if (value && typeof value === 'object') {
    const out = normalizeRow(value);
    for (const key of ['lead', 'followup']) {
      if (out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) out[key] = normalizeRow(out[key]);
    }
    if (Array.isArray(out.followups)) out.followups = out.followups.map(normalizeRow);
    return out;
  }
  return value;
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
    async list(resource) {
      const keyText = String(resource || '').trim().toLowerCase();
      if (!RESOURCES.includes(keyText)) throw new StoreError('INVALID_INPUT', '不支持的客户公海资源', 400);
      const result = await callRpc(RPC.list, { p_resource: keyText });
      return Array.isArray(result) ? result.map(normalizeRow) : [];
    },
    async claimLead({ leadId, actorId, actorName = '', now } = {}) {
      const result = await callRpc(RPC.claim, { p_lead_id: String(leadId ?? ''), p_actor_id: String(actorId ?? ''), p_actor_name: String(actorName ?? ''), p_now: now });
      return normalizeRow(result);
    },
    async createFollowup(input = {}) {
      const result = await callRpc(RPC.followup, {
        p_payload: {
          id: input.id || '', leadId: input.leadId || '', actorId: input.actorId || '', actorName: input.actorName || '',
          kind: input.kind || 'followup', result: input.result || '', intentLevel: input.intentLevel || '',
          note: input.note || '', nextFollowupAt: input.nextFollowupAt || null,
          appointmentAt: input.appointmentAt || null, appointmentNote: input.appointmentNote || '',
          now: input.now
        }
      });
      return normalizeValueDeep(result) || {};
    },
    async leadAction({ action, leadId, actorId, actorName = '', payload = {}, now } = {}) {
      const body = payload && typeof payload === 'object' ? payload : {};
      const result = await callRpc(RPC.action, {
        p_action: String(action ?? ''), p_payload: {
          leadId: leadId || '', actorId: actorId || '', actorName: actorName || '',
          reason: body.reason || '', note: body.note || '',
          toOwnerId: body.toOwnerId || body.to_owner_id || body.targetOwnerId || '',
          toOwnerName: body.toOwnerName || body.to_owner_name || body.targetOwnerName || '',
          supervisor: body.supervisor === true, now
        }
      });
      return normalizeRow(result);
    },
    async recycleLeads({ now } = {}) {
      return normalizeValueDeep(await callRpc(RPC.recycle, { p_now: now })) || { recycled: 0, leadIds: [] };
    },
    async importBatch({ batchId, sourceName = '', leads = [], actorId = '', actorName = '', now } = {}) {
      const result = await callRpc(RPC.importBatch, {
        p_batch: { batchId, sourceName, leads },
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
