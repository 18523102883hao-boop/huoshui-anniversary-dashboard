import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeSessionV2, verifySessionV2, signSession, parseCookies, sessionCookie, clearedSessionCookie,
  isSecureRequest, requestIp, safeApiPath, SESSION_TTL_MS
} from '../src/server-core.mjs';

const secret = 'unit-test-session-secret';
const user = { id: 'u1', name: '张教练', role: 'coach', isAdmin: false, phoneMask: '138****8000' };

test('v2 会话签名可验证，篡改载荷与错误密钥均拒绝', () => {
  const token = makeSessionV2({ user, tokenVersion: 3, secret });
  const ok = verifySessionV2(token, secret);
  assert.equal(ok.valid, true);
  assert.equal(ok.payload.uid, 'u1');
  assert.equal(ok.payload.tv, 3);
  assert.equal(SESSION_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  assert.equal(ok.payload.exp - ok.payload.iat, SESSION_TTL_MS);
  assert.equal(verifySessionV2(token, secret, ok.payload.exp - 1).valid, true);
  assert.equal(verifySessionV2(token, secret, ok.payload.exp).reason, 'expired');

  const [payload, signature] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), isAdmin: true })).toString('base64url');
  assert.equal(verifySessionV2(`${forged}.${signature}`, secret).reason, 'signature');
  assert.equal(verifySessionV2(token, 'other-secret').reason, 'signature');
});

test('v1 遗留缺陷修复：必须校验过期时间', () => {
  const token = makeSessionV2({ user, tokenVersion: 1, secret, now: Date.now() - SESSION_TTL_MS - 1000 });
  assert.equal(verifySessionV2(token, secret).reason, 'expired');

  // 攻击者可以构造“无 exp”的合法签名载荷（例如旧版本 token），必须拒绝
  const legacy = Buffer.from(JSON.stringify({ uid: 'u1', actorLabel: '负责人' })).toString('base64url');
  const legacyResult = verifySessionV2(`${legacy}.${signSession(legacy, secret)}`, secret);
  assert.equal(legacyResult.valid, false, '无 exp / 无 tv 的旧令牌必须拒绝');
  assert.equal(legacyResult.reason, 'expired');
});

test('令牌格式异常一律判否', () => {
  assert.equal(verifySessionV2('', secret).valid, false);
  assert.equal(verifySessionV2('a.b.c', secret).valid, false);
  assert.equal(verifySessionV2('nonjson.sig', secret).valid, false);
  assert.equal(verifySessionV2(null, secret).valid, false);
});

test('会话 Cookie 属性：HttpOnly + SameSite=Lax + 30 天 + HTTPS Secure', () => {
  const plain = sessionCookie('token');
  assert.match(plain, /HttpOnly/);
  assert.match(plain, /SameSite=Lax/);
  assert.match(plain, /Max-Age=2592000/);
  assert.doesNotMatch(plain, /Secure/);
  assert.match(sessionCookie('token', { secure: true }), /Secure/);
  assert.match(clearedSessionCookie(), /Max-Age=0/);
});

test('cookie 解析与请求上下文', () => {
  assert.deepEqual(parseCookies('a=1; ac_session=x%2Ey'), { a: '1', ac_session: 'x.y' });
  assert.equal(requestIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }, socket: {} }), '1.1.1.1');
  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'https' }, socket: {} }), true);
  assert.equal(isSecureRequest({ headers: {}, socket: { encrypted: true } }), true);
  assert.equal(isSecureRequest({ headers: {}, socket: {} }), false);
});

test('代理只允许测评导入/目录/场次/报告接口', () => {
  assert.equal(safeApiPath('/v1/assessment-import-jobs'), '/v1/assessment-import-jobs');
  assert.equal(safeApiPath('/v1/assessment-import-jobs/abc?limit=10'), '/v1/assessment-import-jobs/abc?limit=10');
  assert.equal(safeApiPath('/v1/attendance'), null);
  assert.equal(safeApiPath('/v1/assessment-import-jobs/../users'), null);
});
