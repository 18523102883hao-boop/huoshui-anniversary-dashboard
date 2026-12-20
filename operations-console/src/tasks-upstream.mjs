import { StoreError } from './store-utils.mjs';
import { mapTasksRpcError } from './tasks-core.mjs';

const RPC = Object.freeze({
  directorList: 'assessment_director_tasks_list',
  directorMutate: 'assessment_director_task_mutate',
  managerList: 'assessment_manager_tasks_list',
  managerSubmit: 'assessment_manager_task_submit'
});

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

/**
 * 任务盯办 Supabase RPC 客户端：
 * 复用与业绩看板相同的 PERFORMANCE_UPSTREAM_* 环境变量与双角色 Token（director / manager），零新增 CVM 环境变量。
 */
export function createTasksUpstream({ baseUrl, apiKey, tokens, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const configError = () => new StoreError('NOT_CONFIGURED', '任务数据服务尚未配置', 503);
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
    if (!token) throw new StoreError('FORBIDDEN', '无权访问任务数据', 403);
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
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '任务数据服务暂不可用，请稍后再试', 502);
    }

    if (!response.ok) {
      let errorBody = null;
      try { errorBody = await readLimitedJson(response, MAX_ERROR_BYTES); }
      catch { errorBody = null; }
      throw mapTasksRpcError(errorBody, response.status);
    }

    try {
      return await readLimitedJson(response, MAX_RESPONSE_BYTES);
    } catch {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '任务数据服务暂不可用，请稍后再试', 502);
    }
  }

  async function listForActor(actor) {
    if (actor?.isAdmin || actor?.role === 'admin') {
      const data = await callRpc(RPC.directorList, 'director', {});
      return { role: 'admin', ...data };
    }
    if (actor?.role === 'manager' || actor?.isManager === true) {
      const data = await callRpc(RPC.managerList, 'manager', { p_actor_id: String(actor.id) });
      return { role: 'manager', ...data };
    }
    throw new StoreError('FORBIDDEN', '当前账号无权访问任务盯办', 403);
  }

  async function mutateDirector(action, payload) {
    return callRpc(RPC.directorMutate, 'director', {
      p_action: action,
      p_payload: payload ?? {}
    });
  }

  async function submitManager(taskId, actor, payload) {
    return callRpc(RPC.managerSubmit, 'manager', {
      p_task_id: taskId,
      p_actor_id: String(actor.id),
      p_submit_note: payload.submitNote,
      p_evidence: payload.evidence
    });
  }

  return { listForActor, mutateDirector, submitManager };
}
