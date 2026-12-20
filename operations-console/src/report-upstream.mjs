import { createHash } from 'node:crypto';
import { StoreError } from './store-utils.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_64 = /^[0-9a-f]{64}$/;
const SUPABASE_HOST = /^([a-z0-9]{20})\.supabase\.co$/;
const BRIDGE_PATH = '/functions/v1/assessment-report-bridge';
const BRIDGE_ACTIONS = new Set(['context', 'submit', 'revoke']);
const EXTENSION = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4' };
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const unavailable = () => new StoreError('REPORT_UNAVAILABLE', '业绩上报服务暂不可用', 503);
const invalid = () => new StoreError('INVALID_REPORT', '请检查上报字段', 400);

export function reportId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw invalid();
  return value.toLowerCase();
}

function plainText(value, limit) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > limit) throw invalid();
  return value.trim();
}

export function reportProofPath(actorId, requestId, mime) {
  const extension = typeof mime === 'string' && Object.hasOwn(EXTENSION, mime) && EXTENSION[mime];
  if (!extension) throw invalid();
  const owner = createHash('sha256').update(actorId).digest('hex');
  return `reports/${owner}/${reportId(requestId)}.${extension}`;
}

export function reportInput(input, actorId) {
  const requestId = reportId(input?.requestId);
  const amountCents = input.amountCents;
  const quantity = input.quantity;
  if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > 999999999 ||
      !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999 ||
      !['new', 'renewal'].includes(input.dealType) || !['新客', '老客'].includes(input.attribute)) throw invalid();
  const result = {
    requestId, productId: reportId(input.productId), amountCents, quantity,
    dealType: input.dealType, attribute: input.attribute,
    customer: plainText(input.customer, 100), note: plainText(input.note, 300),
    proofPath: input.proofMime ? reportProofPath(actorId, requestId, input.proofMime) : null
  };
  if (input.customProductName != null && input.customProductName !== '') {
    if (typeof input.customProductName !== 'string') throw invalid();
    const customProductName = input.customProductName.trim();
    if (!customProductName || customProductName.length > 120 || CONTROL_CHARS.test(customProductName) || !customProductName.replace(/[\s\u200b-\u200f]/g, '')) throw invalid();
    result.customProductName = customProductName;
  }
  return result;
}

export function reportUpstreamError(code) {
  switch (code) {
    case '42501': return new StoreError('REPORT_ACCESS', '账号未开通业绩上报', 403);
    case '23505': return new StoreError('REPORT_CONFLICT', '该上报编号已保存不同内容', 409);
    case 'P0002': return new StoreError('REPORT_NOT_FOUND', '仅可撤销本人当日上报', 404);
    case '55000': return new StoreError('REPORT_PAUSED', '当前暂停接收新上报', 409);
    case '22023': return invalid();
    default: return unavailable();
  }
}

export function createReportUpstream({ baseUrl, apiKey, reportToken, tokens, fetchImpl = fetch, timeoutMs = 8000 }) {
  let base;
  try { base = new URL(baseUrl); } catch { throw unavailable(); }
  if (base.protocol !== 'https:' || base.href !== base.origin + '/' || !apiKey || !reportToken ||
      [apiKey, tokens?.manager, tokens?.director].includes(reportToken)) throw unavailable();

  async function post(path, body) {
    let response;
    try {
      response = await fetchImpl(new URL(path, base), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { apikey: apiKey, Authorization: 'Bearer ' + reportToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch { throw unavailable(); }
    const data = await response.json().catch(() => null);
    if (response.ok && data) return data;
    throw reportUpstreamError(data?.code);
  }

  async function operate(action, actorId, input = {}) {
    return post('/rest/v1/rpc/assessment_report', { p_action: action, p_actor_id: actorId, p_input: input });
  }

  async function signProof(actorId, input) {
    const path = reportProofPath(actorId, input?.requestId, input?.mime);
    const { exists } = await operate('proof_exists', actorId, { path });
    if (exists) return { uploaded: true };
    const signPath = '/storage/v1/object/upload/sign/assessment-report-proof/' + path;
    const result = await post(signPath, {});
    const url = new URL('/storage/v1' + result.url, base);
    if (url.origin !== base.origin || url.pathname !== signPath || !url.searchParams.get('token')) throw unavailable();
    return { url: url.href };
  }

  async function readProof(actorId, id) {
    const { path } = await operate('proof', actorId, { id });
    if (typeof path !== 'string' || !/^reports\/[0-9a-f]{64}\/[0-9a-f-]{36}\.(jpg|png|mp4)$/.test(path)) throw unavailable();
    const result = await post('/storage/v1/object/sign/assessment-report-proof/' + path, { expiresIn: 60 });
    const signed = new URL('/storage/v1' + result.signedURL, base);
    if (signed.origin !== base.origin || signed.pathname !== '/storage/v1/object/sign/assessment-report-proof/' + path ||
        !signed.searchParams.has('token')) throw unavailable();
    return { url: signed.href };
  }

  return { operate, signProof, readProof, storageOrigin: base.origin };
}

export function createReportBridgeUpstream({ baseUrl, bridgeUrl, bridgeKey, fetchImpl = fetch, timeoutMs = 8000 }) {
  let base;
  let target;
  try {
    base = new URL(baseUrl);
    target = new URL(bridgeUrl);
  } catch { throw unavailable(); }
  const project = SUPABASE_HOST.exec(base.hostname)?.[1];
  if (!project || base.protocol !== 'https:' || base.href !== base.origin + '/' ||
      target.protocol !== 'https:' || target.origin !== base.origin || target.pathname !== BRIDGE_PATH ||
      target.search || target.hash || typeof bridgeKey !== 'string' || !HEX_64.test(bridgeKey)) {
    throw unavailable();
  }

  async function postBridge(payload) {
    let response;
    try {
      response = await fetchImpl(target, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'Content-Type': 'application/json',
          'x-report-bridge-key': bridgeKey
        },
        body: JSON.stringify(payload)
      });
    } catch { throw unavailable(); }
    const data = await response.json().catch(() => null);
    if (response.ok && data) return data;
    if (response.status === 401 || data?.code === 'BRIDGE_UNAUTHORIZED') throw unavailable();
    throw reportUpstreamError(data?.code);
  }

  async function operate(action, actorId, input = {}) {
    if (!BRIDGE_ACTIONS.has(action)) throw unavailable();
    return postBridge({ op: 'operate', action, actorId, input });
  }

  async function signProof(actorId, input) {
    const path = reportProofPath(actorId, input?.requestId, input?.mime);
    const result = await postBridge({ op: 'sign_proof', actorId, path });
    if (result?.uploaded === true) return { uploaded: true };
    if (typeof result?.url !== 'string') throw unavailable();
    let url;
    try { url = new URL(result.url); } catch { throw unavailable(); }
    const expectedPath = '/storage/v1/object/upload/sign/assessment-report-proof/' + path;
    if (url.origin !== base.origin || url.pathname !== expectedPath || !url.searchParams.get('token')) throw unavailable();
    return { url: url.href };
  }

  async function readProof(actorId, id) {
    const cleanId = reportId(id);
    const result = await postBridge({ op: 'read_proof', actorId, id: cleanId });
    if (typeof result?.url !== 'string') throw unavailable();
    let signed;
    try { signed = new URL(result.url); } catch { throw unavailable(); }
    if (signed.origin !== base.origin ||
        !/^\/storage\/v1\/object\/sign\/assessment-report-proof\/reports\/[0-9a-f]{64}\/[0-9a-f-]{36}\.(jpg|png|mp4)$/.test(signed.pathname) ||
        !signed.searchParams.has('token')) {
      throw unavailable();
    }
    return { url: signed.href };
  }

  async function resolveWecomActor({ wecomUserId, wecomName = '' } = {}) {
    const cleanUserId = typeof wecomUserId === 'string' ? wecomUserId.trim() : '';
    const cleanName = typeof wecomName === 'string' ? wecomName.trim() : '';
    if (!cleanUserId || cleanUserId.length > 128 || /[\x00-\x1f\x7f]/.test(cleanUserId)) throw invalid();
    if (cleanName.length > 128 || /[\x00-\x1f\x7f]/.test(cleanName)) throw invalid();
    const result = await postBridge({
      op: 'resolve_wecom_actor',
      wecomUserId: cleanUserId,
      wecomName: cleanName
    });
    if (
      typeof result?.actorId !== 'string' || !result.actorId ||
      typeof result?.staffId !== 'string' || !result.staffId ||
      typeof result?.staffName !== 'string' || !result.staffName ||
      !['wecom_userid', 'name_bound'].includes(result?.matchedBy)
    ) {
      throw unavailable();
    }
    return {
      actorId: result.actorId,
      staffId: result.staffId,
      staffName: result.staffName,
      role: typeof result.role === 'string' ? result.role : '',
      isTest: result.isTest === true,
      matchedBy: result.matchedBy
    };
  }

  return { operate, signProof, readProof, resolveWecomActor, storageOrigin: base.origin };
}
