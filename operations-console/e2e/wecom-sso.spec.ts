import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import { createHandler } from '../src/http-app.mjs';
import { createReportBridgeUpstream } from '../src/report-upstream.mjs';
import { createWecomSso } from '../src/wecom-sso.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { createMemoryStore } from '../test/support/memory-store.mjs';
import { demoSeed } from '../test/support/demo-seed.mjs';
import { performanceSeed } from '../test/support/performance-seed.mjs';
import { createTasksMock } from '../test/support/tasks-mock.mjs';
import { handleBridgeRequest } from '../deploy/edge-functions/assessment-report-bridge/index.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = 'fixturetestprojectxx';
const SUPABASE_BASE = `https://${PROJECT}.supabase.co`;
const BRIDGE_URL = `${SUPABASE_BASE}/functions/v1/assessment-report-bridge`;
const BRIDGE_KEY = 'c'.repeat(64);
const BRIDGE_KEY_HASH = createHash('sha256').update(BRIDGE_KEY).digest('hex');
const SERVICE_KEY = 'fixture-service-role-secret-e2e';
const CORP_ID = 'ww024ee67164e5d1e1';
const AGENT_ID = '1000018';
const WECOM_SECRET = 'fixture-wecom-e2e-secret';
const TODAY = '2026-12-17';
const WECOM_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 wxwork/4.1.20';

async function startWecomSsoEnv() {
  let nextWecomCode = 'code_coach';
  const wecomMembers: Record<string, { userid: string; name: string; status: number }> = {
    code_coach: { userid: 'wc_coach_e2e', name: '陈教练', status: 1 },
    code_admin: { userid: 'wc_admin_e2e', name: '杨馆长', status: 1 },
    code_unmatched: { userid: 'wc_outsider_e2e', name: '外部未登记人员', status: 1 }
  };

  // 本地 Mock 企微 OAuth2 授权与服务端 API
  const oauthHits: string[] = [];
  const wecomMockServer = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/connect/oauth2/authorize') {
      oauthHits.push(u.href);
      const redirectUri = u.searchParams.get('redirect_uri') || '';
      const state = u.searchParams.get('state') || '';
      const target = new URL(redirectUri);
      target.searchParams.set('code', nextWecomCode);
      target.searchParams.set('state', state);
      res.writeHead(302, { Location: target.href, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (u.pathname === '/cgi-bin/gettoken') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'e2e_mock_access_token', expires_in: 7200 }));
      return;
    }
    if (u.pathname === '/cgi-bin/auth/getuserinfo') {
      const member = wecomMembers[u.searchParams.get('code') || ''];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(member ? { errcode: 0, userid: member.userid } : { errcode: 40029 }));
      return;
    }
    if (u.pathname === '/cgi-bin/user/get') {
      const uid = u.searchParams.get('userid');
      const member = Object.values(wecomMembers).find((m) => m.userid === uid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(member ? { errcode: 0, ...member } : { errcode: 60111 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => wecomMockServer.listen(0, '127.0.0.1', () => r()));
  const wecomAddr = wecomMockServer.address() as { port: number };
  const wecomBase = `http://127.0.0.1:${wecomAddr.port}`;

  const store = createMemoryStore(demoSeed());
  const tasksMock = createTasksMock();
  const tvMock = createTvMock();
  const products = [
    { id: '59711247-7d97-4efa-962c-d7a5376c4032', dept: '会籍部', group: '会籍卡', name: '企微免登年卡' },
    { id: '1bca611b-83a1-4765-8c56-b376d38c9cb5', dept: '定金', group: '定金', name: '企微免登定金' }
  ];
  const staffTable: Array<{
    actorId: string;
    staffId: string;
    name: string;
    role: string;
    isTest: boolean;
    enabled: boolean;
    active: boolean;
    wecomUserId: string | null;
  }> = [
    { actorId: 'demo_admin', staffId: 'st_admin', name: '杨馆长', role: 'sales', isTest: false, enabled: true, active: true, wecomUserId: 'wc_admin_e2e' },
    { actorId: 'demo_coach_a', staffId: 'st_coach_a', name: '陈教练', role: 'coach', isTest: false, enabled: true, active: true, wecomUserId: null }
  ];
  const records = new Map<string, any>();

  const receipt = (r: any) => ({
    id: r.id,
    product: r.product.name,
    amountCents: r.input.amountCents,
    status: r.revoked ? 'revoked' : 'active',
    canRevoke: !r.revoked,
    createdAt: TODAY + 'T11:30:00+08:00',
    isTest: r.staff.isTest,
    hasProof: false
  });

  const fakeSupabaseFetch = async (url: string | URL, options?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/rest/v1/rpc/assessment_report_bridge') {
      const { p_key_hash, p_action, p_actor_id, p_input } = JSON.parse(String(options?.body || '{}'));
      if (p_key_hash !== BRIDGE_KEY_HASH) {
        return Response.json({ code: '42501', message: 'Bridge key invalid' }, { status: 400 });
      }
      if (p_action === 'resolve_wecom_actor') {
        const uid = String(p_input?.wecomUserId || '').trim();
        const name = String(p_input?.wecomName || '').trim();
        const byUid = staffTable.find((s) => s.wecomUserId === uid);
        if (byUid) {
          if (!byUid.enabled || !byUid.active) return Response.json({ code: '42501', message: 'WeCom staff unmatched' }, { status: 400 });
          return Response.json({
            actorId: byUid.actorId, staffId: byUid.staffId, staffName: byUid.name,
            role: byUid.role, isTest: byUid.isTest, matchedBy: 'wecom_userid'
          });
        }
        const byName = staffTable.filter((s) => s.enabled && s.active && s.name === name);
        if (byName.length !== 1 || byName[0].wecomUserId !== null) {
          return Response.json({ code: '42501', message: 'WeCom staff unmatched' }, { status: 400 });
        }
        byName[0].wecomUserId = uid;
        return Response.json({
          actorId: byName[0].actorId, staffId: byName[0].staffId, staffName: byName[0].name,
          role: byName[0].role, isTest: byName[0].isTest, matchedBy: 'name_bound'
        });
      }
      const staff = staffTable.find((s) => s.actorId === p_actor_id && s.enabled && s.active);
      if (!staff) return Response.json({ code: '42501', message: 'Reporting account not mapped' }, { status: 400 });
      const own = [...records.values()].filter((r) => r.actorId === p_actor_id);
      if (p_action === 'context') {
        return Response.json({ name: staff.name, isTest: staff.isTest, accepting: true, testOnly: false, today: TODAY, products, records: own.map(receipt) });
      }
      if (p_action === 'submit') {
        const key = `${p_actor_id}:${p_input.requestId}`;
        if (records.has(key)) return Response.json(receipt(records.get(key)));
        const product = products.find((p) => p.id === p_input.productId);
        if (!product) return Response.json({ code: '22023' }, { status: 400 });
        const row = { id: randomUUID(), actorId: p_actor_id, staff, product, input: p_input, revoked: false };
        records.set(key, row);
        return Response.json(receipt(row));
      }
      if (p_action === 'revoke') {
        const found = own.find((r) => r.id === p_input.id);
        if (!found) return Response.json({ code: 'P0002' }, { status: 400 });
        found.revoked = true;
        return Response.json(receipt(found));
      }
    }
    return Response.json({ code: '22023' }, { status: 400 });
  };

  const reportUpstream = createReportBridgeUpstream({
    baseUrl: SUPABASE_BASE,
    bridgeUrl: BRIDGE_URL,
    bridgeKey: BRIDGE_KEY,
    fetchImpl: (url, opts) => handleBridgeRequest(
      new Request(url, opts),
      { supabaseUrl: SUPABASE_BASE, serviceRoleKey: SERVICE_KEY },
      fakeSupabaseFetch
    )
  });

  // 先监听应用端口以便把受信任 publicOrigin 锁定到本地测试地址
  let appHandler: ReturnType<typeof createHandler>;
  const appServer = createServer((req, res) => appHandler(req, res));
  await new Promise<void>((r) => appServer.listen(0, '127.0.0.1', () => r()));
  const appAddr = appServer.address() as { port: number };
  const appBase = `http://127.0.0.1:${appAddr.port}`;

  const wecomSso = createWecomSso({
    corpId: CORP_ID,
    agentId: AGENT_ID,
    appSecret: WECOM_SECRET,
    secret: 'wecom-e2e-console-secret',
    publicOrigin: appBase,
    publicBasePath: '/assessment',
    apiBase: wecomBase,
    authorizeUrl: `${wecomBase}/connect/oauth2/authorize`,
    allowHttpLocal: true
  });

  appHandler = createHandler({
    store,
    config: {
      secret: 'wecom-e2e-console-secret',
      pepper: '',
      adminPhones: ['13800000000'],
      managerPhones: [],
      staticDir: resolve(ROOT, 'dist-web'),
      performanceDir: resolve(ROOT, 'performance'),
      tvDir: resolve(ROOT, 'tv'),
      reportDir: resolve(ROOT, 'report'),
      performanceMock: (selection: any) => performanceSeed(selection),
      tasksUpstream: tasksMock,
      tvUpstream: tvMock,
      reportUpstream,
      wecomSso,
      localPublicMount: true,
      sessionCacheTtlMs: 0
    }
  });

  return {
    appBase,
    oauthHits,
    staffTable,
    setNextWecomCode(code: string) { nextWecomCode = code; },
    async close() {
      await new Promise((r) => appServer.close(r));
      await new Promise((r) => wecomMockServer.close(r));
    }
  };
}

test('企业微信 H5 静默免登 E2E：企微直达报单与撤销、普通浏览器保留登录、总监免登严禁访问管理中枢(403)、未匹配友好提示兜底', async ({}, info) => {
  const env = await startWecomSsoEnv();
  const runInBrowser = async (
    contextOptions: Parameters<Awaited<ReturnType<typeof chromium.launch>>['newContext']>[0],
    fn: (page: any) => Promise<void>
  ) => {
    const browser = await chromium.launch(info.project.use.launchOptions);
    try {
      const ctx = await browser.newContext(contextOptions);
      const page = await ctx.newPage();
      await fn(page);
    } finally {
      await browser.close();
    }
  };

  try {
    // 场景 1：企微 UA 访问 /assessment/report -> 自动 OAuth 回调免登直达报单页并提交 + 撤销
    env.setNextWecomCode('code_coach');
    await runInBrowser({
      baseURL: env.appBase,
      userAgent: WECOM_UA,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    }, async (page) => {
      await page.goto('/assessment/report');

      // 无需输手机号密码、无需额外点击，直接进入报单页并显示已识别的本人姓名
      await expect(page.locator('#reportForm')).toBeVisible();
      await expect(page.locator('#loginCard')).toBeHidden();
      await expect(page.locator('#staff')).toHaveText('陈教练');
      expect(env.oauthHits.length).toBe(1);
      expect(env.staffTable.find((s) => s.actorId === 'demo_coach_a')?.wecomUserId).toBe('wc_coach_e2e');

      // 提交一笔捷报并确认统计更新
      await page.getByRole('button', { name: '定金', exact: true }).click();
      await page.getByRole('button', { name: '企微免登定金' }).click();
      await page.locator('#amt').fill('1200');
      await page.getByLabel('客户属性').selectOption('新客');
      await page.locator('#submit').click();
      await expect(page.locator('#statCount')).toHaveText('1');
      await expect(page.locator('#statAmt')).toHaveText('1200.00');

      // 撤销该笔捷报
      await page.getByRole('button', { name: '我的上报' }).click();
      await expect(page.locator('#recList')).toContainText('企微免登定金');
      page.once('dialog', (dialog: any) => dialog.accept());
      await page.getByRole('button', { name: '撤销误报' }).click();
      await expect(page.locator('#recList')).toContainText('已撤销');
      await expect(page.locator('#statCount')).toHaveText('0');
    });

    // 场景 2：普通浏览器 UA 访问 /assessment/report -> 不触发 OAuth，正常展示手机号+密码登录页
    const oauthBeforeNormal = env.oauthHits.length;
    await runInBrowser({
      baseURL: env.appBase,
      viewport: { width: 390, height: 844 },
      serviceWorkers: 'block'
    }, async (normalPage) => {
      await normalPage.goto('/assessment/report');
      await expect(normalPage.locator('#loginForm')).toBeVisible();
      await expect(normalPage.locator('#reportForm')).toBeHidden();
      await expect(normalPage.locator('#ssoBanner')).toBeHidden();
      expect(env.oauthHits.length).toBe(oauthBeforeNormal);
    });

    // 场景 3：总监账号走企微免登 -> 可报单，但访问管理中枢 API 全部返回 403
    env.setNextWecomCode('code_admin');
    await runInBrowser({
      baseURL: env.appBase,
      userAgent: WECOM_UA,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    }, async (adminPage) => {
      await adminPage.goto('/assessment/report');
      await expect(adminPage.locator('#reportForm')).toBeVisible();
      await expect(adminPage.locator('#staff')).toHaveText('杨馆长');

      const reportApiRes = await adminPage.request.get('/assessment/api/report');
      expect(reportApiRes.status()).toBe(200);
      const meRes = await adminPage.request.get('/assessment/api/auth/me');
      expect((await meRes.json()).data.user.authScope).toBe('report_only');

      for (const forbiddenPath of [
        '/assessment/api/performance/snapshot',
        '/assessment/api/tasks',
        '/assessment/api/tv/devices',
        '/assessment/api/hub/overview',
        '/assessment/api/staff',
        '/assessment/api/assessments'
      ]) {
        const blocked = await adminPage.request.get(forbiddenPath);
        expect(blocked.status(), `Expected 403 on ${forbiddenPath}`).toBe(403);
      }
    });

    // 场景 4：未匹配名册的企微员工 -> 展示友好中文提示 + 重试按钮，且可用手机号+密码兜底登录
    env.setNextWecomCode('code_unmatched');
    await runInBrowser({
      baseURL: env.appBase,
      userAgent: WECOM_UA,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    }, async (unmatchedPage) => {
      await unmatchedPage.goto('/assessment/report');
      await expect(unmatchedPage.locator('#ssoBanner')).toBeVisible();
      await expect(unmatchedPage.locator('#ssoMessage')).toContainText('未在报单名册中匹配到');
      await expect(unmatchedPage.locator('#ssoRetry')).toBeVisible();
      await expect(unmatchedPage.locator('#loginForm')).toBeVisible();

      // 使用手机号+密码兜底登录成功，友好提示自动消失
      await unmatchedPage.getByLabel('员工手机号').fill('13800000001');
      await unmatchedPage.getByLabel('密码', { exact: true }).fill('000001');
      await unmatchedPage.getByRole('button', { name: '登录管理中枢' }).click();
      await expect(unmatchedPage.locator('#reportForm')).toBeVisible();
      await expect(unmatchedPage.locator('#ssoBanner')).toBeHidden();
      await expect(unmatchedPage.locator('#staff')).toHaveText('陈教练');
    });
  } finally {
    await env.close();
  }
});
