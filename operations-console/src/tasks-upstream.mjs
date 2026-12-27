import { StoreError } from './store-utils.mjs';
import { mapTasksRpcError } from './tasks-core.mjs';

const RPC = Object.freeze({
  directorList: 'assessment_director_tasks_list',
  directorMutate: 'assessment_director_task_mutate',
  managerList: 'assessment_manager_tasks_list',
  managerSubmit: 'assessment_manager_task_submit',
  directorMeetingsList: 'assessment_director_meetings_list',
  directorMeetingDetail: 'assessment_director_meeting_detail',
  directorMeetingMutate: 'assessment_director_meeting_mutate',
  directorMeetingAsset: 'assessment_director_meeting_asset_get',
  managerMeetingsList: 'assessment_manager_meetings_list',
  managerMeetingDetail: 'assessment_manager_meeting_detail',
  managerMeetingAsset: 'assessment_manager_meeting_asset_get'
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

  function isDirectorActor(actor) {
    return Boolean(actor) && (actor.isAdmin || actor.role === 'admin');
  }

  function isManagerViewActor(actor) {
    return Boolean(actor) && (actor.role === 'manager' || actor.isManager === true || actor.tasksViewer === true);
  }

  function managerActorId(actor) {
    return String(actor?.taskActorId || actor?.id || '');
  }

  async function listForActor(actor) {
    if (isDirectorActor(actor)) {
      const data = await callRpc(RPC.directorList, 'director', {});
      return { role: 'admin', ...data };
    }
    if (isManagerViewActor(actor)) {
      const data = await callRpc(RPC.managerList, 'manager', { p_actor_id: managerActorId(actor) });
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
      p_actor_id: managerActorId(actor),
      p_submit_note: payload.submitNote,
      p_evidence: payload.evidence
    });
  }

  /* ------------------------- 会议纪要与白板配图（复用既有三把最小权限令牌） ------------------------- */

  async function directorMeetingsList(filter = 'all') {
    return callRpc(RPC.directorMeetingsList, 'director', { p_filter: String(filter || 'all') });
  }

  async function directorMeetingDetail(noteId) {
    return callRpc(RPC.directorMeetingDetail, 'director', { p_note_id: String(noteId) });
  }

  async function directorMeetingMutate(action, payload) {
    return callRpc(RPC.directorMeetingMutate, 'director', {
      p_action: action,
      p_payload: payload ?? {}
    });
  }

  async function directorMeetingAsset(noteId, assetId) {
    return callRpc(RPC.directorMeetingAsset, 'director', {
      p_note_id: String(noteId),
      p_asset_id: String(assetId)
    });
  }

  async function managerMeetingsList(actor, limit = 30) {
    return callRpc(RPC.managerMeetingsList, 'manager', {
      p_actor_id: managerActorId(actor),
      p_limit: Number(limit) || 30
    });
  }

  async function managerMeetingDetail(noteId, actor) {
    return callRpc(RPC.managerMeetingDetail, 'manager', {
      p_note_id: String(noteId),
      p_actor_id: managerActorId(actor)
    });
  }

  async function managerMeetingAsset(noteId, assetId) {
    return callRpc(RPC.managerMeetingAsset, 'manager', {
      p_note_id: String(noteId),
      p_asset_id: String(assetId)
    });
  }

  return {
    listForActor, mutateDirector, submitManager,
    directorMeetingsList, directorMeetingDetail, directorMeetingMutate, directorMeetingAsset,
    managerMeetingsList, managerMeetingDetail, managerMeetingAsset
  };
}
