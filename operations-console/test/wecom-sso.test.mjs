import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createHandler } from '../src/http-app.mjs';
import { createReportBridgeUpstream } from '../src/report-upstream.mjs';
import {
  createWecomSso,
  isWecomUserAgent,
  normalizeTrustedOrigin,
  WECOM_STATE_COOKIE
} from '../src/wecom-sso.mjs';
import { handleBridgeRequest } from '../deploy/edge-functions/assessment-report-bridge/index.ts';
import { createMemoryStore } from './support/memory-store.mjs';
import { createTasksMock } from './support/tasks-mock.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { performanceSeed } from './support/performance-seed.mjs';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = 'fixturetestprojectxx';
const SUPABASE_BASE = `https://${PROJECT}.supabase.co`;
const BRIDGE_URL = `${SUPABASE_BASE}/functions/v1/assessment-report-bridge`;
const BRIDGE_KEY = 'b'.repeat(64);
const BRIDGE_KEY_HASH = createHash('sha256').update(BRIDGE_KEY).digest('hex');
const SERVICE_KEY = 'fixture-service-role-key-wecom-test';
const CONSOLE_SECRET = 'fixture-console-secret-wecom-sso';
const CORP_ID = 'ww024ee67164e5d1e1';
const AGENT_ID = '1000018';
const FAKE_WECOM_SECRET = 'fixture-wecom-secret-never-echo';
const WECOM_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 wxwork/4.1.20';
const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';

function extractCookieValue(setCookies, name) {
  for (let i = setCookies.length - 1; i >= 0; i -= 1) {
    const first = setCookies[i].split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) {
      return decodeURIComponent(first.slice(eq + 1));
    }
  }
  return '';
}

function buildSeed() {
  return {
    users: [
      { _id: 'u_admin', name: '杨馆长', phone: '13800000000', role: 'admin', isAdmin: true },
      { _id: 'u_mgr', name: '周经理', phone: '13800000004', role: 'manager', isAdmin: false },
      { _id: 'u_coach', name: '陈教练', phone: '13800000001', role: 'coach', isAdmin: false }
    ],
    students: [
      { _id: 's1', name: '小明', coachId: 'u_coach', level: 'dolphin', gender: '男', age: 8, enrollDate: '2026-03-01' }
    ],
    batches: [],
    entries: []
  };
}

test('wecom-sso: state 官方字母数字规范、5 分钟过期、防 CSRF 恒定比对与一次性防重放', () => {
  let now = 1_700_000_000_000;
  const sso = createWecomSso({
    corpId: CORP_ID,
    agentId: AGENT_ID,
    appSecret: FAKE_WECOM_SECRET,
    secret: CONSOLE_SECRET,
    publicOrigin: 'https://www.cqbuddy.com',
    now: () => now
  });
  assert.ok(sso);
  assert.equal(isWecomUserAgent(WECOM_UA), true);
  assert.equal(isWecomUserAgent('WXWORK/4.0'), true);
  assert.equal(isWecomUserAgent(CHROME_UA), false);

  const issued = sso.issueState();
  // 企微网页授权 state 规范：仅 [0-9a-zA-Z]、不超过 128 字节、不含点号/编码字符
  assert.match(issued.state, /^[0-9a-zA-Z]+$/);
  assert.match(issued.state, /^[0-9a-f]+$/);
  assert.ok(Buffer.byteLength(issued.state, 'utf8') <= 128);
  assert.equal(issued.state.length, 108);
  assert.equal(issued.state.includes('.'), false);
  assert.equal(issued.state, encodeURIComponent(issued.state));
  assert.equal(issued.iat, now);
  assert.equal(issued.exp, now + 5 * 60 * 1000);
  assert.equal(issued.state.startsWith(issued.nonce), true);
  assert.match(issued.nonce, /^[0-9a-f]{32}$/);
  // buildAuthorizeUrl 原样携带合法 state，无需转义
  assert.equal(new URL(sso.buildAuthorizeUrl(issued.state)).searchParams.get('state'), issued.state);

  // Cookie 与 query 不一致（含两个都是合法 state 但配对不同）-> CSRF 拒绝，且不消耗任何 state
  const other = sso.issueState();
  assert.deepEqual(sso.verifyState({ queryState: issued.state, cookieState: issued.state + 'x' }), { valid: false, reason: 'mismatch' });
  assert.deepEqual(sso.verifyState({ queryState: issued.state, cookieState: '' }), { valid: false, reason: 'missing' });
  assert.deepEqual(sso.verifyState({ queryState: '', cookieState: issued.state }), { valid: false, reason: 'missing' });
  assert.deepEqual(sso.verifyState({ queryState: issued.state, cookieState: other.state }), { valid: false, reason: 'mismatch' });

  // 篡改 nonce / 过期时间 / 签名 -> 签名校验拒绝；旧版含点号格式与非字母数字 -> malformed
  const flipAt = (index) => issued.state.slice(0, index) + (issued.state[index] === '0' ? '1' : '0') + issued.state.slice(index + 1);
  const tamperedSig = issued.state.slice(0, -2) + (issued.state.endsWith('aa') ? 'bb' : 'aa');
  assert.deepEqual(sso.verifyState({ queryState: tamperedSig, cookieState: tamperedSig }), { valid: false, reason: 'signature' });
  const tamperedNonce = flipAt(0);
  assert.deepEqual(sso.verifyState({ queryState: tamperedNonce, cookieState: tamperedNonce }), { valid: false, reason: 'signature' });
  const tamperedExp = flipAt(32);
  assert.deepEqual(sso.verifyState({ queryState: tamperedExp, cookieState: tamperedExp }), { valid: false, reason: 'signature' });
  // 未知 state（形状合法但从未签发）-> 拒绝
  const unknown = '0123456789abcdef'.repeat(6) + '0123456789ab';
  assert.equal(unknown.length, 108);
  assert.equal(unknown === issued.state || unknown === other.state, false);
  assert.deepEqual(sso.verifyState({ queryState: unknown, cookieState: unknown }), { valid: false, reason: 'signature' });
  // 旧版含点号 base64url.signature（>128 字节、非字母数字）-> malformed
  const legacy = `${Buffer.from(JSON.stringify({ v: 1, n: issued.nonce, iat: issued.iat, exp: issued.exp })).toString('base64url')}.${'A'.repeat(43)}`;
  assert.ok(Buffer.byteLength(legacy, 'utf8') > 128);
  assert.deepEqual(sso.verifyState({ queryState: legacy, cookieState: legacy }), { valid: false, reason: 'malformed' });
  assert.deepEqual(sso.verifyState({ queryState: `${'a'.repeat(107)}!`, cookieState: `${'a'.repeat(107)}!` }), { valid: false, reason: 'malformed' });
  assert.deepEqual(sso.verifyState({ queryState: 'a'.repeat(129), cookieState: 'a'.repeat(129) }), { valid: false, reason: 'malformed' });

  // 失败校验不消耗 state：使用正确 Cookie 首次校验仍通过
  const first = sso.verifyState({ queryState: issued.state, cookieState: issued.state });
  assert.equal(first.valid, true);
  assert.equal(first.nonce, issued.nonce);
  // 同 state 重放 -> 拒绝
  assert.deepEqual(sso.verifyState({ queryState: issued.state, cookieState: issued.state }), { valid: false, reason: 'replayed' });
  // 另一个 state 未受重放记录影响，仍可首次通过
  assert.equal(sso.verifyState({ queryState: other.state, cookieState: other.state }).valid, true);

  // 5 分钟内有效，到达过期时刻起拒绝
  const almostExpired = sso.issueState();
  now += 5 * 60 * 1000 - 1;
  assert.equal(sso.verifyState({ queryState: almostExpired.state, cookieState: almostExpired.state }).valid, true);
  const atBoundary = sso.issueState();
  now = atBoundary.exp;
  assert.deepEqual(sso.verifyState({ queryState: atBoundary.state, cookieState: atBoundary.state }), { valid: false, reason: 'expired' });
  const pastDue = sso.issueState();
  now = pastDue.exp + 1;
  assert.deepEqual(sso.verifyState({ queryState: pastDue.state, cookieState: pastDue.state }), { valid: false, reason: 'expired' });
});

test('wecom-sso: 连续/并发签发 state 互不冲突，各自只能使用一次', () => {
  const now = 1_700_000_000_000;
  const sso = createWecomSso({
    corpId: CORP_ID,
    agentId: AGENT_ID,
    appSecret: FAKE_WECOM_SECRET,
    secret: CONSOLE_SECRET,
    publicOrigin: 'https://www.cqbuddy.com',
    now: () => now
  });
  // 同一毫秒内连续签发（如并发请求同一时间片）state 与 nonce 均不重复
  const issued = Array.from({ length: 256 }, () => sso.issueState());
  assert.equal(new Set(issued.map((item) => item.state)).size, issued.length);
  assert.equal(new Set(issued.map((item) => item.nonce)).size, issued.length);
  for (const item of issued) {
    assert.match(item.state, /^[0-9a-zA-Z]{1,128}$/);
    assert.match(item.state, /^[0-9a-f]{108}$/);
    assert.equal(Buffer.byteLength(item.state, 'utf8') <= 128, true);
    assert.equal(item.iat, now);
    assert.equal(item.exp, now + 5 * 60 * 1000);
  }
  // 乱序首验全部通过，互不干扰
  const shuffled = issued.slice().reverse();
  for (const item of shuffled) {
    const checked = sso.verifyState({ queryState: item.state, cookieState: item.state });
    assert.equal(checked.valid, true);
    assert.equal(checked.nonce, item.nonce);
  }
  // 之后全部重放均被拒绝
  for (const item of issued) {
    assert.deepEqual(sso.verifyState({ queryState: item.state, cookieState: item.state }), { valid: false, reason: 'replayed' });
  }
});

test('wecom-sso: 受信任 Origin 严格校验防开放重定向，未配齐 env 返回 null', () => {
  assert.equal(normalizeTrustedOrigin('https://www.cqbuddy.com'), 'https://www.cqbuddy.com');
  assert.equal(normalizeTrustedOrigin('https://www.cqbuddy.com/extra'), null);
  assert.equal(normalizeTrustedOrigin('http://www.cqbuddy.com'), null);
  assert.equal(normalizeTrustedOrigin('https://user:pass@www.cqbuddy.com'), null);
  assert.equal(normalizeTrustedOrigin('http://127.0.0.1:4178', { allowHttpLocal: true }), 'http://127.0.0.1:4178');
  assert.equal(normalizeTrustedOrigin('http://evil.example', { allowHttpLocal: true }), null);

  assert.equal(createWecomSso({ corpId: CORP_ID, agentId: AGENT_ID, appSecret: '', secret: CONSOLE_SECRET }), null);
  assert.equal(createWecomSso({ corpId: CORP_ID, agentId: 'bad_id', appSecret: FAKE_WECOM_SECRET, secret: CONSOLE_SECRET }), null);
  assert.equal(createWecomSso({ corpId: CORP_ID, agentId: AGENT_ID, appSecret: FAKE_WECOM_SECRET, secret: CONSOLE_SECRET, publicOrigin: 'http://evil.example' }), null);

  const sso = createWecomSso({
    corpId: CORP_ID,
    agentId: AGENT_ID,
    appSecret: FAKE_WECOM_SECRET,
    secret: CONSOLE_SECRET,
    publicOrigin: 'https://www.cqbuddy.com'
  });
  const authUrl = new URL(sso.buildAuthorizeUrl('state_123'));
  assert.equal(authUrl.origin + authUrl.pathname, 'https://open.weixin.qq.com/connect/oauth2/authorize');
  assert.equal(authUrl.searchParams.get('appid'), CORP_ID);
  assert.equal(authUrl.searchParams.get('agentid'), AGENT_ID);
  assert.equal(authUrl.searchParams.get('scope'), 'snsapi_base');
  assert.equal(authUrl.searchParams.get('response_type'), 'code');
  assert.equal(authUrl.searchParams.get('state'), 'state_123');
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://www.cqbuddy.com/assessment/api/auth/wecom/callback');
  assert.equal(authUrl.hash, '#wechat_redirect');
});

test('wecom-sso: gettoken 内存缓存、单飞并发锁、提前 300s 刷新与 40014/42001 自动重试及各类错误分支', async () => {
  let now = 1_700_000_000_000;
  let tokenCount = 0;
  let forceExpiredCode = 0;
  let userInfoMode = 'ok';
  let userProfileMode = 'active';

  const fetchImpl = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/cgi-bin/gettoken') {
      assert.equal(parsed.searchParams.get('corpid'), CORP_ID);
      assert.equal(parsed.searchParams.get('corpsecret'), FAKE_WECOM_SECRET);
      tokenCount += 1;
      await new Promise((r) => setTimeout(r, 10));
      return Response.json({ errcode: 0, errmsg: 'ok', access_token: `tok_${tokenCount}`, expires_in: 7200 });
    }
    if (parsed.pathname === '/cgi-bin/auth/getuserinfo') {
      if (forceExpiredCode) {
        const code = forceExpiredCode;
        forceExpiredCode = 0;
        return Response.json({ errcode: code, errmsg: 'expired token' });
      }
      if (userInfoMode === 'openid_only') return Response.json({ errcode: 0, openid: 'ext_openid_1' });
      if (userInfoMode === 'bad_code') return Response.json({ errcode: 40029, errmsg: 'invalid code' });
      if (userInfoMode === 'network_fail') throw new Error('network down');
      return Response.json({ errcode: 0, userid: 'wc_chen', user_ticket: '' });
    }
    if (parsed.pathname === '/cgi-bin/user/get') {
      if (forceExpiredCode) {
        const code = forceExpiredCode;
        forceExpiredCode = 0;
        return Response.json({ errcode: code, errmsg: 'invalid token' });
      }
      if (userProfileMode === 'inactive') return Response.json({ errcode: 0, userid: 'wc_chen', name: '陈教练', status: 2 });
      if (userProfileMode === 'unactivated') return Response.json({ errcode: 0, userid: 'wc_chen', name: '陈教练', status: 4 });
      if (userProfileMode === 'err') return Response.json({ errcode: 60111, errmsg: 'userid not found' });
      return Response.json({ errcode: 0, userid: 'wc_chen', name: '陈教练', status: 1 });
    }
    throw new Error('Unexpected URL: ' + parsed.href);
  };

  const sso = createWecomSso({
    corpId: CORP_ID,
    agentId: AGENT_ID,
    appSecret: FAKE_WECOM_SECRET,
    secret: CONSOLE_SECRET,
    fetchImpl,
    now: () => now
  });

  // 并发单飞锁：5 并发仅触发 1 次 gettoken
  const tokens = await Promise.all([
    sso.getAccessToken(),
    sso.getAccessToken(),
    sso.getAccessToken(),
    sso.getAccessToken(),
    sso.getAccessToken()
  ]);
  assert.deepEqual(tokens, ['tok_1', 'tok_1', 'tok_1', 'tok_1', 'tok_1']);
  assert.equal(tokenCount, 1);

  // 未到提前 300s 刷新窗口 -> 继续命中缓存
  now += (7200 - 301) * 1000;
  assert.equal(await sso.getAccessToken(), 'tok_1');
  assert.equal(tokenCount, 1);

  // 进入提前 300s 窗口 -> 自动刷新
  now += 2000;
  assert.equal(await sso.getAccessToken(), 'tok_2');
  assert.equal(tokenCount, 2);

  // 遇到 42001 -> 自动清缓存刷新 token 并重试成功
  forceExpiredCode = 42001;
  const ok1 = await sso.exchangeCodeForUser('code_ok_1');
  assert.deepEqual(ok1, { ok: true, userid: 'wc_chen', name: '陈教练', status: 1 });
  assert.equal(tokenCount, 3);

  // 遇到 40014 -> 自动清缓存刷新 token 并重试成功
  forceExpiredCode = 40014;
  const ok2 = await sso.exchangeCodeForUser('code_ok_2');
  assert.deepEqual(ok2, { ok: true, userid: 'wc_chen', name: '陈教练', status: 1 });
  assert.equal(tokenCount, 4);

  // 仅返回 OpenId（非企业成员）-> not_member
  userInfoMode = 'openid_only';
  assert.deepEqual(await sso.exchangeCodeForUser('code_ext'), { ok: false, errorCode: 'not_member' });

  // code 无效 -> code_invalid
  userInfoMode = 'bad_code';
  assert.deepEqual(await sso.exchangeCodeForUser('code_bad'), { ok: false, errorCode: 'code_invalid' });

  // 网络异常 -> wecom_unavailable
  userInfoMode = 'network_fail';
  assert.deepEqual(await sso.exchangeCodeForUser('code_net'), { ok: false, errorCode: 'wecom_unavailable' });

  // user/get 状态非激活 -> member_inactive
  userInfoMode = 'ok';
  userProfileMode = 'inactive';
  assert.deepEqual(await sso.exchangeCodeForUser('code_disabled'), { ok: false, errorCode: 'member_inactive' });
  userProfileMode = 'unactivated';
  assert.deepEqual(await sso.exchangeCodeForUser('code_unact'), { ok: false, errorCode: 'member_inactive' });
  userProfileMode = 'err';
  assert.deepEqual(await sso.exchangeCodeForUser('code_nouser'), { ok: false, errorCode: 'not_member' });
});

test('Edge Function + Bridge Upstream: resolve_wecom_actor 首次唯一姓名绑定固化、二次 userid 命中与同名冲突拒绝', async () => {
  const staffRows = [
    { actorId: 'u_coach', staffId: 'st_coach', name: '陈教练', role: 'coach', enabled: true, active: true, isTest: false, wecomUserId: null },
    { actorId: 'u_dup1', staffId: 'st_dup1', name: '张伟', role: 'sales', enabled: true, active: true, isTest: false, wecomUserId: null },
    { actorId: 'u_dup2', staffId: 'st_dup2', name: '张伟', role: 'coach', enabled: true, active: true, isTest: false, wecomUserId: null }
  ];

  const fakeSupabaseFetch = async (url, options) => {
    const parsed = new URL(String(url));
    assert.equal(options.headers.apikey, SERVICE_KEY);
    if (parsed.pathname === '/rest/v1/rpc/assessment_report_bridge') {
      const rpc = JSON.parse(options.body);
      if (rpc.p_key_hash !== BRIDGE_KEY_HASH) {
        return Response.json({ code: '42501', message: 'Bridge key invalid' }, { status: 400 });
      }
      if (rpc.p_action === 'resolve_wecom_actor') {
        const uid = String(rpc.p_input?.wecomUserId || '').trim();
        const name = String(rpc.p_input?.wecomName || '').trim();
        const byUid = staffRows.find((r) => r.wecomUserId === uid);
        if (byUid) {
          if (byUid.enabled && byUid.active) {
            return Response.json({
              actorId: byUid.actorId, staffId: byUid.staffId, staffName: byUid.name,
              role: byUid.role, isTest: byUid.isTest, matchedBy: 'wecom_userid'
            });
          }
          return Response.json({ code: '42501', message: 'WeCom staff unmatched' }, { status: 400 });
        }
        const byName = staffRows.filter((r) => r.enabled && r.active && r.name === name);
        if (byName.length !== 1 || byName[0].wecomUserId !== null) {
          return Response.json({ code: '42501', message: 'WeCom staff unmatched' }, { status: 400 });
        }
        byName[0].wecomUserId = uid;
        return Response.json({
          actorId: byName[0].actorId, staffId: byName[0].staffId, staffName: byName[0].name,
          role: byName[0].role, isTest: byName[0].isTest, matchedBy: 'name_bound'
        });
      }
    }
    return Response.json({ code: '22023' }, { status: 400 });
  };

  const upstream = createReportBridgeUpstream({
    baseUrl: SUPABASE_BASE,
    bridgeUrl: BRIDGE_URL,
    bridgeKey: BRIDGE_KEY,
    fetchImpl: (url, opts) => handleBridgeRequest(
      new Request(url, opts),
      { supabaseUrl: SUPABASE_BASE, serviceRoleKey: SERVICE_KEY },
      fakeSupabaseFetch
    )
  });

  // 首次按唯一姓名命中并固化绑定
  const first = await upstream.resolveWecomActor({ wecomUserId: 'wc_chen', wecomName: '陈教练' });
  assert.deepEqual(first, {
    actorId: 'u_coach',
    staffId: 'st_coach',
    staffName: '陈教练',
    role: 'coach',
    isTest: false,
    matchedBy: 'name_bound'
  });
  assert.equal(staffRows[0].wecomUserId, 'wc_chen');

  // 二次登录即使改了企微昵称，仍按 wecom_userid 精准命中
  const second = await upstream.resolveWecomActor({ wecomUserId: 'wc_chen', wecomName: '陈老师（改名）' });
  assert.equal(second.matchedBy, 'wecom_userid');
  assert.equal(second.actorId, 'u_coach');

  // 同名冲突（2 个张伟）-> 403 REPORT_ACCESS，均不绑定
  await assert.rejects(
    upstream.resolveWecomActor({ wecomUserId: 'wc_zw', wecomName: '张伟' }),
    { status: 403, code: 'REPORT_ACCESS' }
  );
  assert.equal(staffRows[1].wecomUserId, null);
  assert.equal(staffRows[2].wecomUserId, null);

  // 未匹配姓名 -> 403 REPORT_ACCESS
  await assert.rejects(
    upstream.resolveWecomActor({ wecomUserId: 'wc_unknown', wecomName: '不存在' }),
    { status: 403, code: 'REPORT_ACCESS' }
  );
});

test('BFF 全链路：企微静默免登、防开放重定向、总监 report_only 严禁访问管理中枢(全部 403)、full 会话不受影响', async () => {
  const store = createMemoryStore(buildSeed());
  const tasksMock = createTasksMock();
  const tvMock = createTvMock();
  const reportDeals = new Map();
  const productId = '59711247-7d97-4efa-962c-d7a5376c4032';

  const wecomDirectory = {
    code_admin: { userid: 'wc_admin', name: '杨馆长', status: 1 },
    code_coach: { userid: 'wc_coach', name: '陈教练', status: 1 },
    code_unmatched: { userid: 'wc_outsider', name: '外部人员', status: 1 },
    code_inactive: { userid: 'wc_inactive', name: '离职员工', status: 2 },
    code_openid: { openid: 'ext_open_id' }
  };

  const reportStaffMap = new Map([
    ['wc_admin', { actorId: 'u_admin', staffId: 'st_admin', staffName: '杨馆长', role: 'sales', isTest: false, matchedBy: 'wecom_userid' }],
    ['wc_coach', { actorId: 'u_coach', staffId: 'st_coach', staffName: '陈教练', role: 'coach', isTest: false, matchedBy: 'name_bound' }]
  ]);

  const wecomSso = createWecomSso({
    corpId: CORP_ID,
    agentId: AGENT_ID,
    appSecret: FAKE_WECOM_SECRET,
    secret: CONSOLE_SECRET,
    publicOrigin: 'https://www.cqbuddy.com',
    publicBasePath: '/assessment',
    fetchImpl: async (url) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/cgi-bin/gettoken') {
        return Response.json({ errcode: 0, access_token: 'mock_wecom_token', expires_in: 7200 });
      }
      if (parsed.pathname === '/cgi-bin/auth/getuserinfo') {
        const entry = wecomDirectory[parsed.searchParams.get('code') || ''];
        if (!entry) return Response.json({ errcode: 40029 });
        if (entry.openid) return Response.json({ errcode: 0, openid: entry.openid });
        return Response.json({ errcode: 0, userid: entry.userid });
      }
      if (parsed.pathname === '/cgi-bin/user/get') {
        const uid = parsed.searchParams.get('userid');
        const entry = Object.values(wecomDirectory).find((item) => item.userid === uid);
        if (!entry) return Response.json({ errcode: 60111 });
        return Response.json({ errcode: 0, userid: entry.userid, name: entry.name, status: entry.status });
      }
      return Response.json({ errcode: 404 });
    }
  });

  const reportUpstream = {
    storageOrigin: SUPABASE_BASE,
    async resolveWecomActor({ wecomUserId }) {
      const hit = reportStaffMap.get(wecomUserId);
      if (!hit) throw Object.assign(new Error('账号未开通业绩上报'), { code: 'REPORT_ACCESS', status: 403 });
      return hit;
    },
    async operate(action, actorId, input = {}) {
      const staff = [...reportStaffMap.values()].find((item) => item.actorId === actorId);
      if (!staff) throw Object.assign(new Error('账号未开通业绩上报'), { code: 'REPORT_ACCESS', status: 403 });
      if (action === 'context') {
        return {
          name: staff.staffName,
          today: '2026-12-17',
          accepting: true,
          isTest: false,
          products: [{ id: productId, dept: '会籍部', group: '会籍卡', name: '年卡' }],
          records: [...reportDeals.values()].filter((d) => d.actorId === actorId)
        };
      }
      if (action === 'submit') {
        const rec = { id: '22222222-2222-4222-8222-222222222222', actorId, product: '年卡', amountCents: input.amountCents, status: 'active', canRevoke: true, createdAt: '2026-12-17T10:00:00+08:00', isTest: false, hasProof: false };
        reportDeals.set(rec.id, rec);
        return rec;
      }
      if (action === 'revoke') {
        const rec = reportDeals.get(input.id);
        if (!rec || rec.actorId !== actorId) throw Object.assign(new Error('仅可撤销本人当日上报'), { code: 'REPORT_NOT_FOUND', status: 404 });
        rec.status = 'revoked';
        rec.canRevoke = false;
        return rec;
      }
      throw new Error('unexpected action');
    }
  };

  const server = createServer(createHandler({
    store,
    config: {
      secret: CONSOLE_SECRET,
      pepper: '',
      adminPhones: ['13800000000'],
      managerPhones: ['13800000004'],
      staticDir: resolve(APP_ROOT, 'dist-web'),
      performanceDir: resolve(APP_ROOT, 'performance'),
      tvDir: resolve(APP_ROOT, 'tv'),
      reportDir: resolve(APP_ROOT, 'report'),
      performanceMock: (selection) => performanceSeed(selection),
      tasksUpstream: tasksMock,
      tvUpstream: tvMock,
      reportUpstream,
      wecomSso,
      localPublicMount: true,
      sessionCacheTtlMs: 0
    }
  }));

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. 普通浏览器访问 /assessment/report -> 200 返回原登录页，不重定向
    const normalRes = await fetch(`${base}/assessment/report`, {
      redirect: 'manual',
      headers: { 'User-Agent': CHROME_UA }
    });
    assert.equal(normalRes.status, 200);
    assert.match(await normalRes.text(), /id="loginForm"/);

    // 2. 企微 UA 带 ?manual=1 或 ?sso_error=... -> 不重定向
    const manualRes = await fetch(`${base}/assessment/report?manual=1`, {
      redirect: 'manual',
      headers: { 'User-Agent': WECOM_UA }
    });
    assert.equal(manualRes.status, 200);
    const errRes = await fetch(`${base}/assessment/report?sso_error=staff_unmatched`, {
      redirect: 'manual',
      headers: { 'User-Agent': WECOM_UA }
    });
    assert.equal(errRes.status, 200);

    // 3. 企微 UA 访问 /assessment/report（附带恶意 Host / X-Forwarded-Host）-> 302 且 redirect_uri 严格锁定受信任域名
    const ssoStartRes = await fetch(`${base}/assessment/report`, {
      redirect: 'manual',
      headers: {
        'User-Agent': WECOM_UA,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.attacker.example'
      }
    });
    assert.equal(ssoStartRes.status, 302);
    const loc = new URL(ssoStartRes.headers.get('location') || '');
    assert.equal(loc.origin + loc.pathname, 'https://open.weixin.qq.com/connect/oauth2/authorize');
    assert.equal(loc.searchParams.get('redirect_uri'), 'https://www.cqbuddy.com/assessment/api/auth/wecom/callback');
    assert.equal(loc.searchParams.get('appid'), CORP_ID);
    assert.equal(loc.searchParams.get('agentid'), AGENT_ID);
    assert.equal(loc.searchParams.get('scope'), 'snsapi_base');
    const state = loc.searchParams.get('state');
    assert.ok(state);
    // 企微官方 state 规范：仅 [0-9a-zA-Z]、≤128 字节、无点号，Cookie 与 query 原样一致
    assert.match(state, /^[0-9a-zA-Z]+$/);
    assert.match(state, /^[0-9a-f]{108}$/);
    assert.equal(Buffer.byteLength(state, 'utf8') <= 128, true);
    assert.equal(state.includes('.'), false);

    const startCookies = ssoStartRes.headers.getSetCookie();
    const stateCookieHeader = startCookies.find((c) => c.startsWith(`${WECOM_STATE_COOKIE}=`)) || '';
    assert.match(stateCookieHeader, /HttpOnly/i);
    assert.match(stateCookieHeader, /SameSite=Lax/i);
    assert.match(stateCookieHeader, /Secure/i);
    assert.match(stateCookieHeader, /Path=\/assessment(?:;|$)/i);
    assert.equal(stateCookieHeader.startsWith(`${WECOM_STATE_COOKIE}=${state};`), true);
    const stateCookieVal = extractCookieValue(startCookies, WECOM_STATE_COOKIE);
    assert.equal(stateCookieVal, state);

    // 4. 回调校验失败分支（CSRF / 错误成员 / 未激活 / 未匹配名册）全部清理 state cookie 并 302 到 ?sso_error=...
    const csrfCb = await fetch(`${base}/assessment/api/auth/wecom/callback?code=code_admin&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
      headers: { 'X-Forwarded-Proto': 'https' } // 缺少 ac_wecom_state Cookie
    });
    assert.equal(csrfCb.status, 302);
    assert.equal(csrfCb.headers.get('location'), '/assessment/report?sso_error=state_invalid');
    assert.match(csrfCb.headers.getSetCookie().join('\n'), /ac_wecom_state=;.*Max-Age=0/i);

    async function runCallbackWithFreshState(code) {
      const start = await fetch(`${base}/assessment/api/auth/wecom/start`, {
        redirect: 'manual',
        headers: { 'User-Agent': WECOM_UA, 'X-Forwarded-Proto': 'https' }
      });
      assert.equal(start.status, 302);
      const st = new URL(start.headers.get('location') || '').searchParams.get('state');
      const stVal = extractCookieValue(start.headers.getSetCookie(), WECOM_STATE_COOKIE);
      return fetch(`${base}/assessment/api/auth/wecom/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(st)}`, {
        redirect: 'manual',
        headers: {
          'X-Forwarded-Proto': 'https',
          cookie: `${WECOM_STATE_COOKIE}=${encodeURIComponent(stVal)}`
        }
      });
    }

    assert.equal((await runCallbackWithFreshState('code_openid')).headers.get('location'), '/assessment/report?sso_error=not_member');
    assert.equal((await runCallbackWithFreshState('code_inactive')).headers.get('location'), '/assessment/report?sso_error=member_inactive');
    assert.equal((await runCallbackWithFreshState('code_unmatched')).headers.get('location'), '/assessment/report?sso_error=staff_unmatched');

    // 5. 回调 query 与浏览器 Cookie 中的 state 不一致（另一个新签发 state）-> 拒绝且不消耗原 state
    const mismatchStart = await fetch(`${base}/assessment/api/auth/wecom/start`, {
      redirect: 'manual',
      headers: { 'User-Agent': WECOM_UA, 'X-Forwarded-Proto': 'https' }
    });
    assert.equal(mismatchStart.status, 302);
    const otherState = new URL(mismatchStart.headers.get('location') || '').searchParams.get('state');
    assert.notEqual(otherState, state);
    const mismatchCb = await fetch(`${base}/assessment/api/auth/wecom/callback?code=code_admin&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
      headers: {
        'X-Forwarded-Proto': 'https',
        cookie: `${WECOM_STATE_COOKIE}=${encodeURIComponent(otherState)}`
      }
    });
    assert.equal(mismatchCb.status, 302);
    assert.equal(mismatchCb.headers.get('location'), '/assessment/report?sso_error=state_invalid');
    assert.match(mismatchCb.headers.getSetCookie().join('\n'), /ac_wecom_state=;.*Max-Age=0/i);

    // 6. 总监本人（u_admin）通过企微免登 -> 拿到 report_only 会话
    const adminSsoCb = await fetch(`${base}/assessment/api/auth/wecom/callback?code=code_admin&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
      headers: {
        'X-Forwarded-Proto': 'https',
        cookie: `${WECOM_STATE_COOKIE}=${encodeURIComponent(stateCookieVal)}`
      }
    });
    assert.equal(adminSsoCb.status, 302);
    assert.equal(adminSsoCb.headers.get('location'), '/assessment/report');
    const cbCookies = adminSsoCb.headers.getSetCookie();
    assert.match(cbCookies.find((c) => c.startsWith(`${WECOM_STATE_COOKIE}=`)) || '', /Max-Age=0/i);
    const reportSessionSetCookie = cbCookies.find((c) => c.startsWith('ac_session=') && !c.includes('Max-Age=0')) || '';
    assert.match(reportSessionSetCookie, /HttpOnly/i);
    assert.match(reportSessionSetCookie, /SameSite=Lax/i);
    assert.match(reportSessionSetCookie, /Secure/i);
    assert.match(reportSessionSetCookie, /Path=\/assessment(?:;|$)/i);
    const reportSessionCookie = reportSessionSetCookie.split(';')[0];

    // 同一 state 重放必须拒绝
    const replayCb = await fetch(`${base}/assessment/api/auth/wecom/callback?code=code_admin&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
      headers: {
        'X-Forwarded-Proto': 'https',
        cookie: `${WECOM_STATE_COOKIE}=${encodeURIComponent(stateCookieVal)}`
      }
    });
    assert.equal(replayCb.headers.get('location'), '/assessment/report?sso_error=state_invalid');

    // 持有 report_only 会话再访问 /assessment/report（企微 UA）-> 直接 200，不再跳转 OAuth
    const alreadyLoggedIn = await fetch(`${base}/assessment/report`, {
      redirect: 'manual',
      headers: { 'User-Agent': WECOM_UA, cookie: reportSessionCookie }
    });
    assert.equal(alreadyLoggedIn.status, 200);

    // report_only 会话访问 /api/auth/me -> 200，标记 authScope=report_only，且 isAdmin=false
    const meRes = await fetch(`${base}/assessment/api/auth/me`, { headers: { cookie: reportSessionCookie } });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.data.authenticated, true);
    assert.equal(meJson.data.user.authScope, 'report_only');
    assert.equal(meJson.data.user.isAdmin, false);

    // report_only 会话可完整执行报单（context / submit / revoke）
    const ctxRes = await fetch(`${base}/assessment/api/report`, { headers: { cookie: reportSessionCookie } });
    assert.equal(ctxRes.status, 200);
    assert.equal((await ctxRes.json()).data.name, '杨馆长');

    const submitRes = await fetch(`${base}/assessment/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: reportSessionCookie },
      body: JSON.stringify({
        requestId: '11111111-1111-4111-8111-111111111111',
        productId,
        amountCents: 188000,
        quantity: 1,
        dealType: 'new',
        attribute: '新客',
        customer: '王女士',
        note: '企微免登报单'
      })
    });
    assert.equal(submitRes.status, 200);
    const submittedId = (await submitRes.json()).data.id;

    const revokeRes = await fetch(`${base}/assessment/api/report/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: reportSessionCookie },
      body: JSON.stringify({ id: submittedId })
    });
    assert.equal(revokeRes.status, 200);

    // 核心最小权限断言：即使本人是总监，report_only 会话访问任何管理中枢 API 全部 403！
    const forbiddenEndpoints = [
      ['GET', '/assessment/api/performance/snapshot'],
      ['GET', '/assessment/api/tasks'],
      ['GET', '/assessment/api/tv/devices'],
      ['GET', '/assessment/api/tv/snapshot'],
      ['GET', '/assessment/api/hub/overview'],
      ['GET', '/assessment/api/hub/students'],
      ['GET', '/assessment/api/hub/admin/coaches'],
      ['GET', '/assessment/api/assessment/bootstrap'],
      ['POST', '/assessment/api/auth/change-password'],
      ['GET', '/assessment/api/staff'],
      ['GET', '/assessment/api/assessments'],
      ['GET', '/assessment/performance'],
      ['GET', '/assessment/tasks'],
      ['GET', '/assessment/overview']
    ];
    for (const [method, path] of forbiddenEndpoints) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { cookie: reportSessionCookie, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        body: method === 'POST' ? '{}' : undefined
      });
      assert.equal(res.status, 403, `Expected 403 for report_only accessing ${method} ${path}, got ${res.status}`);
    }

    // 登出可正常清除 report_only Cookie
    const logoutRes = await fetch(`${base}/assessment/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: reportSessionCookie }
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.getSetCookie().join('\n'), /Path=\/assessment/i);

    // 7. 完整账号密码登录（full 会话）完全不受影响，所有管理中枢接口正常 200
    const fullLogin = await fetch(`${base}/assessment/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800000000', password: '000000' })
    });
    assert.equal(fullLogin.status, 200);
    const fullCookie = (fullLogin.headers.getSetCookie().find((c) => c.startsWith('ac_session=')) || '').split(';')[0];
    assert.equal((await fetch(`${base}/assessment/api/performance/snapshot`, { headers: { cookie: fullCookie } })).status, 200);
    assert.equal((await fetch(`${base}/assessment/api/tasks`, { headers: { cookie: fullCookie } })).status, 200);
    assert.equal((await fetch(`${base}/assessment/api/tv/devices`, { headers: { cookie: fullCookie } })).status, 200);
    assert.equal((await fetch(`${base}/assessment/api/report`, { headers: { cookie: fullCookie } })).status, 200);

    // 8. 初始密码（未改密）账号在企微 UA 下用账号密码登录报表页 -> 同样发 400 天报单会话（不是 12 小时普通会话）
    const reportLoginRes = await fetch(`${base}/assessment/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': WECOM_UA },
      body: JSON.stringify({ phone: '13800000000', password: '000000', report: true })
    });
    assert.equal(reportLoginRes.status, 200);
    assert.equal((await reportLoginRes.json()).data.user.isDefaultPassword, true);
    const persistentCookieHeader = reportLoginRes.headers.getSetCookie().find((c) => c.startsWith('ac_session=')) || '';
    assert.match(persistentCookieHeader, /Max-Age=34560000/);
    assert.match(persistentCookieHeader, /Path=\/assessment(?:;|$)/i);
    const persistentCookie = persistentCookieHeader.split(';')[0];
    assert.equal((await fetch(`${base}/assessment/api/report`, { headers: { cookie: persistentCookie } })).status, 200);
    assert.equal((await fetch(`${base}/assessment/api/performance/snapshot`, { headers: { cookie: persistentCookie } })).status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('未配置企微 env 时 100% 保持原行为，且 server.mjs 日志永不回显 Secret', async () => {
  const store = createMemoryStore(buildSeed());
  const server = createServer(createHandler({
    store,
    config: {
      secret: CONSOLE_SECRET,
      pepper: '',
      adminPhones: [],
      managerPhones: [],
      staticDir: resolve(APP_ROOT, 'dist-web'),
      reportDir: resolve(APP_ROOT, 'report'),
      localPublicMount: true
    }
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 企微 UA 访问 /assessment/report 直接 200 返回原登录页
    const res = await fetch(`${base}/assessment/report`, {
      redirect: 'manual',
      headers: { 'User-Agent': WECOM_UA }
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /id="loginForm"/);
    // 未启用时 start/callback 返回 404
    assert.equal((await fetch(`${base}/assessment/api/auth/wecom/start`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${base}/assessment/api/auth/wecom/callback`, { redirect: 'manual' })).status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }

  // server.mjs 启动日志：未配企微 -> wecomSso=false；配齐企微 + bridge -> wecomSso=true 且绝不回显 Secret
  async function bootServer(extraEnv) {
    return new Promise((resolveBoot, rejectBoot) => {
      const child = spawn(process.execPath, ['server.mjs'], {
        cwd: APP_ROOT,
        env: {
          ...process.env,
          PORT: '0',
          ASSESSMENT_CONSOLE_SECRET: CONSOLE_SECRET,
          ASSESSMENT_GATEWAY_BASE: 'https://gateway.example.invalid',
          ASSESSMENT_GATEWAY_SECRET: 'fixture-gateway-secret',
          PERFORMANCE_UPSTREAM_BASE: SUPABASE_BASE,
          PERFORMANCE_UPSTREAM_API_KEY: 'fixture-anon-key',
          PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN: 'fixture-dir-token',
          PERFORMANCE_UPSTREAM_MANAGER_TOKEN: 'fixture-mgr-token',
          ASSESSMENT_REPORT_BRIDGE_URL: BRIDGE_URL,
          ASSESSMENT_REPORT_BRIDGE_KEY: BRIDGE_KEY,
          ...extraEnv
        }
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); rejectBoot(new Error('boot timeout')); }, 5000);
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
        if (stdout.includes('"event":"console.started"')) {
          clearTimeout(timer);
          child.kill('SIGTERM');
        }
      });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('exit', () => { clearTimeout(timer); resolveBoot({ stdout, stderr }); });
    });
  }

  const offBoot = await bootServer({
    WECOM_CORP_ID: CORP_ID,
    WECOM_REPORT_AGENT_ID: AGENT_ID,
    WECOM_REPORT_APP_SECRET: FAKE_WECOM_SECRET
  });
  const offStarted = JSON.parse(offBoot.stdout.split('\n').find((l) => l.includes('"event":"console.started"')));
  assert.equal(offStarted.wecomSso, false);
  assert.equal(offBoot.stderr.includes('wecom.sso_not_ready'), false);

  const onBoot = await bootServer({
    WECOM_REPORT_SSO_ENABLED: '1',
    WECOM_CORP_ID: CORP_ID,
    WECOM_REPORT_AGENT_ID: AGENT_ID,
    WECOM_REPORT_APP_SECRET: FAKE_WECOM_SECRET
  });
  const onStarted = JSON.parse(onBoot.stdout.split('\n').find((l) => l.includes('"event":"console.started"')));
  assert.equal(onStarted.wecomSso, true);
  assert.equal(onBoot.stdout.includes(FAKE_WECOM_SECRET), false);
  assert.equal(onBoot.stderr.includes(FAKE_WECOM_SECRET), false);

  // 仅配部分企微 env -> 静默降级 wecomSso=false，日志不含任何 secret
  const partialBoot = await bootServer({
    WECOM_REPORT_SSO_ENABLED: '1',
    WECOM_CORP_ID: CORP_ID,
    WECOM_REPORT_APP_SECRET: FAKE_WECOM_SECRET
  });
  const partialStarted = JSON.parse(partialBoot.stdout.split('\n').find((l) => l.includes('"event":"console.started"')));
  assert.equal(partialStarted.wecomSso, false);
  assert.equal(partialBoot.stderr.includes('wecom.sso_not_ready'), true);
  assert.equal(partialBoot.stderr.includes(FAKE_WECOM_SECRET), false);
});
