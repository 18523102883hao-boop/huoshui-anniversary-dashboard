import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 企业微信 H5 静默免登（snsapi_base）核心模块。
 * 零外部依赖，仅使用 Node 20+ 内置 node:crypto 与全局 fetch。
 * 安全红线：
 * 1. 严禁盲信请求头 Host / X-Forwarded-Host，redirect_uri 必须基于受信任的 publicOrigin 构造；
 * 2. state 严格遵循企微网页授权规范：只含 [0-9a-zA-Z]、总长不超过 128 字节（108 位小写十六进制：32 位随机 nonce + 12 位过期时间 + 64 位 HMAC-SHA256 签名），
 *    使用独立 HMAC 域签名 + 5 分钟有效期 + 一次性 Cookie 恒定时间比对防 CSRF、篡改与重放；
 * 3. access_token 仅驻留内存、提前 300s 刷新、单飞并发锁、40014/42001 自动清缓存重试一次，绝不写入日志。
 */

export const WECOM_STATE_COOKIE = 'ac_wecom_state';
export const WECOM_STATE_TTL_MS = 5 * 60 * 1000;
export const WECOM_REPORT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const WECOM_AUTH_SCOPE_REPORT_ONLY = 'report_only';
export const DEFAULT_WECOM_PUBLIC_ORIGIN = 'https://www.cqbuddy.com';
export const DEFAULT_WECOM_API_BASE = 'https://qyapi.weixin.qq.com';
export const DEFAULT_WECOM_AUTHORIZE_URL = 'https://open.weixin.qq.com/connect/oauth2/authorize';
const TOKEN_REFRESH_LEAD_MS = 300 * 1000;
const TOKEN_EXPIRED_CODES = new Set([40014, 42001]);
/** 企微网页授权 state 官方上限：仅 [0-9a-zA-Z]，不超过 128 字节 */
const STATE_MAX_BYTES = 128;
const STATE_NONCE_HEX_LENGTH = 32;
const STATE_EXP_HEX_LENGTH = 12;
const STATE_SIG_HEX_LENGTH = 64;
const STATE_HEX_LENGTH = STATE_NONCE_HEX_LENGTH + STATE_EXP_HEX_LENGTH + STATE_SIG_HEX_LENGTH;
const STATE_HMAC_DOMAIN = 'wecom_state:v2:';

export function isWecomUserAgent(userAgent = '') {
  return /wxwork/i.test(String(userAgent || ''));
}

export function normalizeTrustedOrigin(raw, { allowHttpLocal = false } = {}) {
  const text = String(raw || '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  if (
    allowHttpLocal &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return parsed.origin;
  }
  return null;
}

export function normalizePublicBasePath(raw = '/assessment') {
  const text = String(raw ?? '').trim();
  if (!text || text === '/') return '';
  if (!text.startsWith('/') || text.includes('..') || text.includes('//')) return '/assessment';
  return text.replace(/\/+$/, '');
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''));
  const b = Buffer.from(String(right ?? ''));
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function signState(nonce, expHex, secret) {
  return createHmac('sha256', secret).update(`${STATE_HMAC_DOMAIN}${nonce}:${expHex}`).digest('hex');
}

function encodeStateExpiry(exp) {
  if (!Number.isInteger(exp) || exp < 0 || exp > 0xffffffffffff) {
    throw new RangeError('wecom state expiry out of range');
  }
  return exp.toString(16).padStart(STATE_EXP_HEX_LENGTH, '0');
}

export function wecomStateCookie(state, { secure = true, path = '/assessment', maxAgeSeconds = WECOM_STATE_TTL_MS / 1000 } = {}) {
  const cookiePath = path || '/';
  return `${WECOM_STATE_COOKIE}=${encodeURIComponent(state)}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

export function clearedWecomStateCookie({ secure = true, path = '/assessment' } = {}) {
  const cookiePath = path || '/';
  return `${WECOM_STATE_COOKIE}=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

function normalizeUrlBase(raw, fallback, { allowHttpLocal = false } = {}) {
  const text = String(raw || fallback).trim();
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.protocol === 'https:') return parsed.href.replace(/\/+$/, '');
  if (allowHttpLocal && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.href.replace(/\/+$/, '');
  }
  return null;
}

/**
 * 创建企业微信静默免登服务实例；若关键配置缺失或非法，返回 null（静默降级为原密码登录）。
 */
export function createWecomSso({
  corpId = '',
  agentId = '',
  appSecret = '',
  secret = '',
  publicOrigin = DEFAULT_WECOM_PUBLIC_ORIGIN,
  publicBasePath = '/assessment',
  apiBase = DEFAULT_WECOM_API_BASE,
  authorizeUrl = DEFAULT_WECOM_AUTHORIZE_URL,
  allowHttpLocal = false,
  timeoutMs = 8000,
  fetchImpl = fetch,
  now = () => Date.now()
} = {}) {
  const cleanCorpId = String(corpId || '').trim();
  const cleanAgentId = String(agentId || '').trim();
  const cleanAppSecret = String(appSecret || '').trim();
  const cleanSecret = String(secret || '').trim();
  if (!cleanCorpId || !cleanAgentId || !cleanAppSecret || !cleanSecret) return null;
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(cleanCorpId)) return null;
  if (!/^\d{1,16}$/.test(cleanAgentId)) return null;

  const trustedOrigin = normalizeTrustedOrigin(publicOrigin, { allowHttpLocal });
  const normalizedApiBase = normalizeUrlBase(apiBase, DEFAULT_WECOM_API_BASE, { allowHttpLocal });
  const normalizedAuthorizeUrl = normalizeUrlBase(authorizeUrl, DEFAULT_WECOM_AUTHORIZE_URL, { allowHttpLocal });
  if (!trustedOrigin || !normalizedApiBase || !normalizedAuthorizeUrl) return null;

  const mountPath = normalizePublicBasePath(publicBasePath);
  const cookiePath = mountPath || '/';
  const usedNonces = new Map();
  let cachedToken = null;
  let inFlightToken = null;

  function sweepNonces(current) {
    for (const [nonce, exp] of usedNonces) {
      if (exp <= current) usedNonces.delete(nonce);
    }
    if (usedNonces.size > 10000) {
      const oldest = usedNonces.keys().next().value;
      if (oldest) usedNonces.delete(oldest);
    }
  }

  function issueState() {
    const iat = now();
    const exp = iat + WECOM_STATE_TTL_MS;
    const nonce = randomBytes(STATE_NONCE_HEX_LENGTH / 2).toString('hex');
    const expHex = encodeStateExpiry(exp);
    const state = `${nonce}${expHex}${signState(nonce, expHex, cleanSecret)}`;
    return { state, nonce, iat, exp };
  }

  function verifyState({ queryState, cookieState } = {}) {
    if (typeof queryState !== 'string' || typeof cookieState !== 'string' || !queryState || !cookieState) {
      return { valid: false, reason: 'missing' };
    }
    if (!safeEqual(queryState, cookieState)) {
      return { valid: false, reason: 'mismatch' };
    }
    if (
      Buffer.byteLength(queryState, 'utf8') > STATE_MAX_BYTES ||
      queryState.length !== STATE_HEX_LENGTH ||
      !/^[0-9a-f]+$/.test(queryState)
    ) {
      return { valid: false, reason: 'malformed' };
    }
    const expEnd = STATE_NONCE_HEX_LENGTH + STATE_EXP_HEX_LENGTH;
    const nonce = queryState.slice(0, STATE_NONCE_HEX_LENGTH);
    const expHex = queryState.slice(STATE_NONCE_HEX_LENGTH, expEnd);
    const signature = queryState.slice(expEnd);
    const expectedSig = signState(nonce, expHex, cleanSecret);
    if (!safeEqual(signature, expectedSig)) {
      return { valid: false, reason: 'signature' };
    }
    const exp = Number.parseInt(expHex, 16);
    const current = now();
    if (!Number.isFinite(exp) || exp <= current) {
      return { valid: false, reason: 'expired' };
    }
    sweepNonces(current);
    if (usedNonces.has(nonce)) {
      return { valid: false, reason: 'replayed' };
    }
    usedNonces.set(nonce, exp);
    return { valid: true, nonce };
  }

  function buildAuthorizeUrl(state) {
    const redirectUri = `${trustedOrigin}${mountPath}/api/auth/wecom/callback`;
    const params = [
      `appid=${encodeURIComponent(cleanCorpId)}`,
      `redirect_uri=${encodeURIComponent(redirectUri)}`,
      'response_type=code',
      'scope=snsapi_base',
      `agentid=${encodeURIComponent(cleanAgentId)}`,
      `state=${encodeURIComponent(state)}`
    ].join('&');
    return `${normalizedAuthorizeUrl}?${params}#wechat_redirect`;
  }

  async function fetchJson(url) {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      throw Object.assign(new Error('WeCom HTTP error'), { code: 'WECOM_HTTP_ERROR' });
    }
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      throw Object.assign(new Error('WeCom invalid JSON'), { code: 'WECOM_INVALID_JSON' });
    }
    return data;
  }

  async function getAccessToken({ forceRefresh = false } = {}) {
    const current = now();
    if (!forceRefresh && cachedToken && cachedToken.expiresAt - TOKEN_REFRESH_LEAD_MS > current) {
      return cachedToken.token;
    }
    if (forceRefresh) {
      cachedToken = null;
    }
    if (inFlightToken) {
      return inFlightToken;
    }
    const task = (async () => {
      try {
        const url = `${normalizedApiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(cleanCorpId)}&corpsecret=${encodeURIComponent(cleanAppSecret)}`;
        const data = await fetchJson(url);
        if (Number(data.errcode) !== 0 || typeof data.access_token !== 'string' || !data.access_token) {
          throw Object.assign(new Error('WeCom gettoken failed'), { code: 'WECOM_TOKEN_FAILED' });
        }
        const expiresInSec = Math.max(60, Number(data.expires_in) || 7200);
        cachedToken = {
          token: data.access_token,
          expiresAt: now() + expiresInSec * 1000
        };
        return cachedToken.token;
      } catch {
        throw Object.assign(new Error('WeCom gettoken unavailable'), { code: 'WECOM_TOKEN_FAILED' });
      } finally {
        if (inFlightToken === task) inFlightToken = null;
      }
    })();
    inFlightToken = task;
    return task;
  }

  async function callWithToken(buildUrl) {
    let token = await getAccessToken();
    let data = await fetchJson(buildUrl(token));
    if (TOKEN_EXPIRED_CODES.has(Number(data.errcode))) {
      cachedToken = null;
      token = await getAccessToken({ forceRefresh: true });
      data = await fetchJson(buildUrl(token));
    }
    return data;
  }

  async function exchangeCodeForUser(code) {
    const cleanCode = typeof code === 'string' ? code.trim() : '';
    if (!cleanCode || cleanCode.length > 256 || /[\x00-\x1f\x7f\s]/.test(cleanCode)) {
      return { ok: false, errorCode: 'code_invalid' };
    }

    let userInfo;
    try {
      userInfo = await callWithToken(
        (token) => `${normalizedApiBase}/cgi-bin/auth/getuserinfo?access_token=${encodeURIComponent(token)}&code=${encodeURIComponent(cleanCode)}`
      );
    } catch {
      return { ok: false, errorCode: 'wecom_unavailable' };
    }

    if (Number(userInfo.errcode) !== 0) {
      return { ok: false, errorCode: 'code_invalid' };
    }
    const rawUserId = typeof userInfo.userid === 'string'
      ? userInfo.userid
      : (typeof userInfo.UserId === 'string' ? userInfo.UserId : '');
    const userid = rawUserId.trim();
    if (!userid) {
      return { ok: false, errorCode: 'not_member' };
    }

    let profile;
    try {
      profile = await callWithToken(
        (token) => `${normalizedApiBase}/cgi-bin/user/get?access_token=${encodeURIComponent(token)}&userid=${encodeURIComponent(userid)}`
      );
    } catch {
      return { ok: false, errorCode: 'wecom_unavailable' };
    }

    if (Number(profile.errcode) !== 0) {
      return { ok: false, errorCode: 'not_member' };
    }
    if (Number(profile.status) !== 1) {
      return { ok: false, errorCode: 'member_inactive' };
    }

    return {
      ok: true,
      userid,
      name: typeof profile.name === 'string' ? profile.name.trim() : '',
      status: 1
    };
  }

  return {
    corpId: cleanCorpId,
    agentId: cleanAgentId,
    trustedOrigin,
    mountPath,
    cookiePath,
    issueState,
    verifyState,
    buildAuthorizeUrl,
    getAccessToken,
    exchangeCodeForUser,
    clearTokenCache() {
      cachedToken = null;
    }
  };
}
