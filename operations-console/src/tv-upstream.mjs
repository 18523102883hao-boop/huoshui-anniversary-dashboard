import { StoreError } from './store-utils.mjs';
import { mapTvRpcError, sanitizeTvSnapshot } from './tv-core.mjs';

const RPC = Object.freeze({
  manageDevices: 'assessment_tv_manage_devices',
  redeemPair: 'assessment_tv_redeem_pair',
  verifyDevice: 'assessment_tv_verify_device',
  emitTestEvent: 'assessment_tv_emit_test_event',
  snapshot: 'assessment_tv_snapshot',
  snapshotRecent: 'assessment_tv_snapshot_recent'
});

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

/**
 * 电视大屏 Supabase RPC 客户端：
 * 复用既有 PERFORMANCE_UPSTREAM_* 环境变量（零新增 CVM 环境变量），
 * manage_devices 走 director token，其余 4 个 RPC 全部走 manager token。
 */
export function createTvUpstream({ baseUrl, apiKey, tokens, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const configError = () => new StoreError('NOT_CONFIGURED', '电视大屏数据服务尚未配置', 503);
  let base;
  try { base = new URL(baseUrl); } catch { throw configError(); }
  if (
    base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' ||
    base.search || base.hash || !apiKey || !tokens?.director || !tokens?.manager ||
    tokens.director === tokens.manager || apiKey === tokens.director || apiKey === tokens.manager
  ) {
    throw configError();
  }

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
    if (!text) return null;
    return JSON.parse(text);
  }

  async function callRpc(rpcName, scope, payload) {
    const token = scope === 'director' ? tokens.director : scope === 'manager' ? tokens.manager : '';
    if (!token) throw new StoreError('FORBIDDEN', '无权访问电视大屏服务', 403);
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl(new URL('/rest/v1/rpc/' + rpcName, base), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          apikey: apiKey,
          Authorization: 'Bearer ' + token
        },
        body: JSON.stringify(payload ?? {}),
        redirect: 'error',
        signal
      });
    } catch {
      if (signal.aborted) throw new StoreError('UPSTREAM_TIMEOUT', '电视数据服务超时', 504);
      throw new StoreError('UPSTREAM_UNAVAILABLE', '电视大屏数据服务暂不可用，请稍后再试', 502);
    }

    if (!response.ok) {
      let errorBody = null;
      try { errorBody = await readLimitedJson(response, MAX_ERROR_BYTES); }
      catch { errorBody = null; }
      if (signal.aborted) throw new StoreError('UPSTREAM_TIMEOUT', '电视数据服务超时', 504);
      if ([RPC.verifyDevice, RPC.snapshot, RPC.snapshotRecent].includes(rpcName)) {
        throw new StoreError('UPSTREAM_UNAVAILABLE', '电视数据服务异常', response.status === 504 ? 504 : 502);
      }
      throw mapTvRpcError(errorBody, response.status);
    }

    try {
      return await readLimitedJson(response, MAX_RESPONSE_BYTES);
    } catch {
      if (signal.aborted) throw new StoreError('UPSTREAM_TIMEOUT', '电视数据服务超时', 504);
      throw new StoreError('UPSTREAM_UNAVAILABLE', '电视大屏数据服务暂不可用，请稍后再试', 502);
    }
  }

  async function manageDevices(action, payload = {}) {
    return callRpc(RPC.manageDevices, 'director', {
      p_action: action,
      p_payload: payload
    });
  }

  async function redeemPair({ pairCodeHash, newTokenHash }) {
    return callRpc(RPC.redeemPair, 'manager', {
      p_pair_code_hash: pairCodeHash,
      p_new_token_hash: newTokenHash
    });
  }

  async function verifyDevice({ tokenHash }) {
    return callRpc(RPC.verifyDevice, 'manager', {
      p_token_hash: tokenHash
    });
  }

  async function emitTestEvent(payload) {
    return callRpc(RPC.emitTestEvent, 'manager', {
      p_payload: payload
    });
  }

  async function fetchSnapshot({ afterSeq = 0, initial = false, since = null } = {}) {
    const after = Math.max(0, Number(afterSeq) || 0);
    let raw;
    if (initial) {
      const payload = { p_after_seq: after };
      if (since) payload.p_since = since;
      raw = await callRpc(RPC.snapshotRecent, 'manager', payload);
    } else {
      raw = await callRpc(RPC.snapshot, 'manager', { p_after_seq: after });
    }
    return sanitizeTvSnapshot(raw);
  }

  return { manageDevices, redeemPair, verifyDevice, emitTestEvent, fetchSnapshot };
}
