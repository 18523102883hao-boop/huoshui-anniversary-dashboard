// Supabase Edge Function: assessment-report-bridge
// Deploy with verify_jwt = false (--no-verify-jwt); authentication uses x-report-bridge-key
// hashed via SHA-256 against assessment_private.report_bridge_keys. Zero external dependencies.

declare const Deno:
  | {
      env: { get(key: string): string | undefined };
      serve(handler: (request: Request) => Response | Promise<Response>): unknown;
    }
  | undefined;

export interface BridgeEnv {
  supabaseUrl?: string;
  serviceRoleKey?: string;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROOF_PATH_RE = /^reports\/([0-9a-f]{64})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|mp4)$/;
const OPERATE_ACTIONS = new Set(['context', 'submit', 'revoke']);
const PG_STATUS_MAP: Record<string, number> = {
  '42501': 403,
  '23505': 409,
  P0002: 404,
  '55000': 409,
  '22023': 400
};

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders || {})
    }
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function resolveStorageUrl(rawPath: unknown, baseOrigin: string, expectedPathname: string): string | null {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) return null;
  const normalized = rawPath.startsWith('/storage/v1/') ? rawPath : '/storage/v1' + rawPath;
  let parsed: URL;
  try {
    parsed = new URL(normalized, baseOrigin);
  } catch {
    return null;
  }
  if (parsed.origin !== baseOrigin || parsed.pathname !== expectedPathname || !parsed.searchParams.get('token')) {
    return null;
  }
  return parsed.href;
}

export async function handleBridgeRequest(
  request: Request,
  env?: BridgeEnv,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' }, { Allow: 'POST' });
  }

  const bridgeKey = request.headers.get('x-report-bridge-key') || '';
  if (!HEX_64.test(bridgeKey)) {
    return jsonResponse(401, { code: 'BRIDGE_UNAUTHORIZED', message: 'Bridge key invalid' });
  }

  const rawSupabaseUrl = (env?.supabaseUrl ?? (typeof Deno !== 'undefined' ? Deno.env.get('SUPABASE_URL') : '') ?? '').trim();
  const serviceRoleKey = (env?.serviceRoleKey ?? (typeof Deno !== 'undefined' ? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') : '') ?? '').trim();
  let baseOrigin = '';
  try {
    const parsedUrl = new URL(rawSupabaseUrl);
    if (parsedUrl.protocol === 'https:' && parsedUrl.pathname === '/' && !parsedUrl.search && !parsedUrl.hash) {
      baseOrigin = parsedUrl.origin;
    }
  } catch {
    baseOrigin = '';
  }
  if (!baseOrigin || !serviceRoleKey) {
    return jsonResponse(503, { code: 'BRIDGE_MISCONFIGURED', message: 'Bridge upstream not configured' });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse(400, { code: '22023' });
  }
  if (!isPlainObject(payload)) {
    return jsonResponse(400, { code: '22023' });
  }

  const keyHash = await sha256Hex(bridgeKey);
  const serviceHeaders = {
    apikey: serviceRoleKey,
    Authorization: 'Bearer ' + serviceRoleKey,
    'Content-Type': 'application/json'
  };

  async function callBridgeRpc(
    action: string,
    rpcActorId: string,
    input: Record<string, unknown>
  ): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
    let rpcRes: Response;
    try {
      rpcRes = await fetchImpl(`${baseOrigin}/rest/v1/rpc/assessment_report_bridge`, {
        method: 'POST',
        redirect: 'error',
        headers: serviceHeaders,
        body: JSON.stringify({
          p_key_hash: keyHash,
          p_action: action,
          p_actor_id: rpcActorId,
          p_input: input
        })
      });
    } catch {
      return { ok: false, response: jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' }) };
    }

    const rpcData: unknown = await rpcRes.json().catch(() => null);
    if (rpcRes.ok && rpcData !== null) {
      return { ok: true, data: rpcData };
    }
    const errCode = isPlainObject(rpcData) && typeof rpcData.code === 'string' ? rpcData.code : '';
    const errMessage = isPlainObject(rpcData) && typeof rpcData.message === 'string' ? rpcData.message : '';
    if (errCode === '42501' && errMessage === 'Bridge key invalid') {
      return { ok: false, response: jsonResponse(401, { code: 'BRIDGE_UNAUTHORIZED', message: 'Bridge key invalid' }) };
    }
    if (Object.hasOwn(PG_STATUS_MAP, errCode)) {
      return { ok: false, response: jsonResponse(PG_STATUS_MAP[errCode], { code: errCode }) };
    }
    return { ok: false, response: jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' }) };
  }

  const op = payload.op;
  if (op === 'resolve_wecom_actor') {
    const rawUserId = payload.wecomUserId;
    const rawName = payload.wecomName === undefined || payload.wecomName === null ? '' : payload.wecomName;
    if (
      typeof rawUserId !== 'string' ||
      !rawUserId ||
      rawUserId.length > 128 ||
      rawUserId.trim() !== rawUserId ||
      /[\x00-\x1f\x7f]/.test(rawUserId)
    ) {
      return jsonResponse(400, { code: '22023' });
    }
    if (typeof rawName !== 'string' || rawName.length > 128 || /[\x00-\x1f\x7f]/.test(rawName)) {
      return jsonResponse(400, { code: '22023' });
    }
    const rpc = await callBridgeRpc('resolve_wecom_actor', '', {
      wecomUserId: rawUserId,
      wecomName: rawName.trim()
    });
    if (!rpc.ok) return rpc.response;
    return jsonResponse(200, rpc.data);
  }

  const actorId = payload.actorId;
  if (typeof actorId !== 'string' || !actorId || actorId.length > 128 || actorId.trim() !== actorId) {
    return jsonResponse(400, { code: '22023' });
  }

  if (op === 'operate') {
    const action = payload.action;
    if (typeof action !== 'string' || !OPERATE_ACTIONS.has(action)) {
      return jsonResponse(400, { code: '22023' });
    }
    const input = payload.input === undefined ? {} : payload.input;
    if (!isPlainObject(input)) {
      return jsonResponse(400, { code: '22023' });
    }
    const rpc = await callBridgeRpc(action, actorId, input);
    if (!rpc.ok) return rpc.response;
    return jsonResponse(200, rpc.data);
  }

  if (op === 'sign_proof') {
    const path = payload.path;
    const match = typeof path === 'string' ? PROOF_PATH_RE.exec(path) : null;
    if (!match || match[1] !== (await sha256Hex(actorId))) {
      return jsonResponse(400, { code: '22023' });
    }
    const existsRpc = await callBridgeRpc('proof_exists', actorId, { path });
    if (!existsRpc.ok) return existsRpc.response;
    if (isPlainObject(existsRpc.data) && existsRpc.data.exists === true) {
      return jsonResponse(200, { uploaded: true });
    }

    const storagePath = `/storage/v1/object/upload/sign/assessment-report-proof/${path}`;
    let signRes: Response;
    try {
      signRes = await fetchImpl(`${baseOrigin}${storagePath}`, {
        method: 'POST',
        redirect: 'error',
        headers: serviceHeaders,
        body: '{}'
      });
    } catch {
      return jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' });
    }
    const signData: unknown = await signRes.json().catch(() => null);
    if (!signRes.ok || !isPlainObject(signData)) {
      return jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' });
    }
    const signedUrl = resolveStorageUrl(signData.url, baseOrigin, storagePath);
    if (!signedUrl) {
      return jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' });
    }
    return jsonResponse(200, { url: signedUrl });
  }

  if (op === 'read_proof') {
    const rawId = payload.id;
    if (typeof rawId !== 'string' || !UUID_RE.test(rawId)) {
      return jsonResponse(400, { code: '22023' });
    }
    const proofRpc = await callBridgeRpc('proof', actorId, { id: rawId.toLowerCase() });
    if (!proofRpc.ok) return proofRpc.response;
    const path = isPlainObject(proofRpc.data) ? proofRpc.data.path : null;
    if (typeof path !== 'string' || !PROOF_PATH_RE.test(path)) {
      return jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' });
    }

    const storagePath = `/storage/v1/object/sign/assessment-report-proof/${path}`;
    let signRes: Response;
    try {
      signRes = await fetchImpl(`${baseOrigin}${storagePath}`, {
        method: 'POST',
        redirect: 'error',
        headers: serviceHeaders,
        body: JSON.stringify({ expiresIn: 60 })
      });
    } catch {
      return jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' });
    }
    const signData: unknown = await signRes.json().catch(() => null);
    if (!signRes.ok || !isPlainObject(signData)) {
      return jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' });
    }
    const signedUrl = resolveStorageUrl(signData.signedURL, baseOrigin, storagePath);
    if (!signedUrl) {
      return jsonResponse(502, { code: 'BRIDGE_UPSTREAM_ERROR' });
    }
    return jsonResponse(200, { url: signedUrl });
  }

  return jsonResponse(400, { code: '22023' });
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((request: Request) => handleBridgeRequest(request));
}
