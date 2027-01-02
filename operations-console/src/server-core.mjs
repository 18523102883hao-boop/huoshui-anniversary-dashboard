import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * 网页会话 v2：HMAC-SHA256 签名 + 过期校验 + tokenVersion。
 * 红线：只做“令牌本身是否可信”的密码学校验；角色、停用状态、tokenVersion
 * 是否仍然有效由 server 端实时查库（auth.getSessionState）二次确认。
 */
export const SESSION_COOKIE = 'ac_session';
export const PERSISTENT_REPORT_COOKIE_SECONDS = 400 * 24 * 60 * 60;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function signSession(payload, secret) {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/** 签发 v2 会话令牌（payload 只放最小必要信息，绝不放手机号原文或口令） */
export function makeSessionV2({ user, tokenVersion = 1, isDefaultPassword = false, authScope = 'full', secret, now = Date.now(), ttlMs = SESSION_TTL_MS, persistentReport = false, wecomUserId = null }) {
  if (!user?.id) throw new Error('签发会话缺少用户编号');
  const scope = authScope === 'report_only' ? 'report_only' : 'full';
  const persistent = persistentReport && scope === 'report_only';
  const role = scope === 'report_only'
    ? 'coach'
    : (user.isAdmin === true || user.role === 'admin'
      ? 'admin'
      : (user.role === 'manager' || user.isManager === true
        ? 'manager'
        : (user.role === 'marketing' ? 'marketing' : 'coach')));
  const payload = {
    uid: String(user.id),
    role,
    isAdmin: scope === 'report_only' ? false : role === 'admin',
    name: String(user.name || ''),
    phoneMask: String(user.phoneMask || ''),
    tv: scope === 'report_only' && !persistent ? 0 : (Number(tokenVersion) || 1),
    isDefaultPwd: scope === 'report_only' ? false : isDefaultPassword === true,
    ...(scope === 'report_only' ? { authScope: 'report_only' } : {}),
    ...(scope === 'report_only' && !persistent && wecomUserId ? { wecomUserId } : {}),
    jti: randomUUID(),
    iat: now,
    exp: persistent ? null : now + ttlMs
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${signSession(encoded, secret)}`;
}

/**
 * 校验 v2 令牌：格式 → 签名（时间恒定比对）→ 过期时间。
 * 返回 { valid, payload } 或 { valid:false, reason }，reason 仅用于日志，不返回给浏览器。
 */
export function verifySessionV2(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || !token) return { valid: false, reason: 'missing' };
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { valid: false, reason: 'malformed' };
  const [payload, signature] = parts;
  const expected = signSession(payload, secret);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return { valid: false, reason: 'signature' };
  let decoded;
  try { decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { return { valid: false, reason: 'payload' }; }
  if (!decoded || typeof decoded.uid !== 'string' || !decoded.uid) return { valid: false, reason: 'payload' };
  // 只有可通过账号令牌版本撤销的报单会话允许无固定到期时间。
  const persistent = decoded.exp === null && decoded.authScope === 'report_only' && Number.isSafeInteger(decoded.tv) && decoded.tv > 0;
  if (!persistent && (typeof decoded.exp !== 'number' || !Number.isFinite(decoded.exp) || decoded.exp <= now)) return { valid: false, reason: 'expired' };
  if (typeof decoded.tv !== 'number') return { valid: false, reason: 'payload' };
  return { valid: true, payload: decoded };
}

export function parseCookies(header = '') {
  return Object.fromEntries(String(header).split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const index = part.indexOf('=');
    return index < 0 ? [part, ''] : [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
  }));
}

export function isSecureRequest(request) {
  return request.socket?.encrypted === true
    || String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

/** 会话 Cookie：HttpOnly + SameSite=Lax（默认 30 天），HTTPS 自动附加 Secure */
export function sessionCookie(token, { maxAgeSeconds = SESSION_TTL_MS / 1000, secure = false, path = '/' } = {}) {
  const cookiePath = path || '/';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}
export function clearedSessionCookie({ secure = false, path = '/' } = {}) {
  const cookiePath = path || '/';
  return `${SESSION_COOKIE}=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function requestIp(request) {
  return String(request.headers['x-forwarded-for'] || '').split(',')[0].trim() || request.socket?.remoteAddress || 'unknown';
}

const ALLOWED_PREFIXES = [
  '/v1/assessment-catalog',
  '/v1/assessment-import/template',
  '/v1/assessment-import-jobs',
  '/v1/assessment-sessions',
  '/v1/assessment-reports'
];
export function isAllowedApiPath(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/v1/')) return false;
  return ALLOWED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}
export function safeApiPath(pathname) {
  if (!isAllowedApiPath(pathname) || pathname.includes('..') || pathname.includes('//')) return null;
  return pathname;
}
