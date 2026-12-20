import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import { createHandler } from '../src/http-app.mjs';
import { createReportBridgeUpstream } from '../src/report-upstream.mjs';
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
const BRIDGE_KEY = 'a'.repeat(64);
const BRIDGE_KEY_HASH = createHash('sha256').update(BRIDGE_KEY).digest('hex');
const SERVICE_KEY = 'fixture-service-role-secret';
const TODAY = '2026-12-16';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function startBridgedServer() {
  const store = createMemoryStore(demoSeed());
  const tasksMock = createTasksMock();
  const products = [
    { id: '59711247-7d97-4efa-962c-d7a5376c4032', dept: '会籍部', group: '会籍卡', name: '验收年卡' },
    { id: '1bca611b-83a1-4765-8c56-b376d38c9cb5', dept: '定金', group: '定金', name: '验收定金' }
  ];
  const users = {
    demo_coach_a: { name: '陈教练', isTest: false },
    demo_coach_b: { name: '林测试员工', isTest: true }
  };
  const records = new Map();
  const storageObjects = new Map();

  let tvMock;
  const overlay = (snapshot, selection = {}) => {
    if (selection.range === 'yesterday' || selection.view === 'year') return snapshot;
    const relevant = [...records.values()].filter((r) => !r.actor.isTest && !r.revoked);
    const extraStaff = [...new Map(relevant.map((r) => [r.actorId, {
      id: r.actorId, name: r.actor.name, role: 'sales', active: true
    }])).values()];
    return {
      ...snapshot,
      staff: [...snapshot.staff, ...extraStaff],
      policy: { ...snapshot.policy, reportLive: true },
      deals: [
        ...snapshot.deals,
        ...relevant.map((r) => ({
          dept: r.product.dept,
          staff_name: r.actor.name,
          deal_date: TODAY,
          product: r.product.name,
          card_type: r.product.dept === '定金' ? '定金' : '会籍卡',
          attribute: r.input.attribute,
          amount: (r.input.amountCents / 100).toFixed(2)
        }))
      ]
    };
  };
  tvMock = createTvMock({ overlay: (snapshot) => overlay(snapshot) });

  const receipt = (r) => ({
    id: r.id,
    product: r.product.name,
    amountCents: r.input.amountCents,
    status: r.revoked ? 'revoked' : 'active',
    canRevoke: !r.revoked,
    createdAt: TODAY + 'T12:00:00+08:00',
    isTest: r.actor.isTest,
    hasProof: Boolean(r.input.proofPath)
  });

  // 模拟 Supabase REST RPC + Storage 签名服务，由真实 Edge Function handleBridgeRequest 调用
  const fakeSupabaseFetch = async (url, options) => {
    const parsed = new URL(String(url));
    if (options.headers.apikey !== SERVICE_KEY || options.headers.Authorization !== 'Bearer ' + SERVICE_KEY) {
      return Response.json({ message: 'Invalid service key' }, { status: 401 });
    }
    if (parsed.pathname === '/rest/v1/rpc/assessment_report_bridge') {
      const { p_key_hash, p_action, p_actor_id, p_input } = JSON.parse(options.body);
      if (p_key_hash !== BRIDGE_KEY_HASH) {
        return Response.json({ code: '42501', message: 'Bridge key invalid' }, { status: 400 });
      }
      const actor = users[p_actor_id];
      if (!actor) return Response.json({ code: '42501', message: 'Reporting account not mapped' }, { status: 400 });
      const own = [...records.values()].filter((r) => r.actorId === p_actor_id);
      if (p_action === 'context') {
        return Response.json({ ...actor, accepting: true, testOnly: false, today: TODAY, products, records: own.map(receipt) });
      }
      if (p_action === 'proof_exists') {
        return Response.json({ exists: storageObjects.has(p_input.path) });
      }
      if (p_action === 'proof') {
        const found = own.find((r) => r.id === p_input.id && r.input.proofPath);
        if (!found) return Response.json({ code: 'P0002', message: 'Proof unavailable' }, { status: 400 });
        return Response.json({ path: found.input.proofPath });
      }
      if (p_action === 'revoke') {
        const found = own.find((r) => r.id === p_input.id);
        if (!found) return Response.json({ code: 'P0002', message: 'Not found' }, { status: 400 });
        found.revoked = true;
        tvMock.revokeReport(found.seq);
        return Response.json(receipt(found));
      }
      if (p_action === 'submit') {
        const key = `${p_actor_id}:${p_input.requestId}`;
        if (records.has(key)) {
          const prev = records.get(key);
          if (JSON.stringify(prev.input) !== JSON.stringify(p_input)) {
            return Response.json({ code: '23505', message: 'Conflict' }, { status: 400 });
          }
          return Response.json(receipt(prev));
        }
        const product = products.find((p) => p.id === p_input.productId);
        if (!product) return Response.json({ code: '22023', message: 'Invalid product' }, { status: 400 });
        if (p_input.proofPath && !storageObjects.has(p_input.proofPath)) {
          return Response.json({ code: '22023', message: 'Proof upload not recorded' }, { status: 400 });
        }
        const ev = tvMock.emitReport({
          dept: product.dept,
          staff_name: actor.name,
          product_name: product.name,
          category: product.dept === '定金' ? '定金' : '会籍卡',
          deal_type: p_input.dealType,
          attribute: actor.isTest ? '测试单' : p_input.attribute,
          amount: p_input.amountCents / 100
        }, actor.isTest);
        const row = { id: randomUUID(), input: p_input, actor, actorId: p_actor_id, product, seq: ev.seq, revoked: false };
        records.set(key, row);
        return Response.json(receipt(row));
      }
      return Response.json({ code: '22023' }, { status: 400 });
    }
    if (parsed.pathname.startsWith('/storage/v1/object/upload/sign/assessment-report-proof/')) {
      const path = parsed.pathname.slice('/storage/v1/object/upload/sign/assessment-report-proof/'.length);
      return Response.json({ url: `/object/upload/sign/assessment-report-proof/${path}?token=upTok` });
    }
    if (parsed.pathname.startsWith('/storage/v1/object/sign/assessment-report-proof/')) {
      const path = parsed.pathname.slice('/storage/v1/object/sign/assessment-report-proof/'.length);
      return Response.json({ signedURL: `/object/sign/assessment-report-proof/${path}?token=dlTok` });
    }
    return Response.json({ message: 'Unknown path' }, { status: 404 });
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

  const handler = createHandler({
    store,
    config: {
      secret: 'bridge-e2e-secret',
      pepper: '',
      adminPhones: [],
      managerPhones: [],
      staticDir: resolve(ROOT, 'dist-web'),
      performanceMock: (selection) => overlay(performanceSeed(selection), selection),
      reportDir: resolve(ROOT, 'report'),
      reportUpstream,
      tasksUpstream: tasksMock,
      tvUpstream: tvMock,
      localPublicMount: true,
      performanceDir: resolve(ROOT, 'performance'),
      tvDir: resolve(ROOT, 'tv'),
      sessionCacheTtlMs: 0,
      tvDeviceCacheTtlMs: 0
    }
  });

  const server = createServer(handler);
  return { server, storageObjects };
}

test('Bridge 全链路 E2E：凭证上传、提交喜报、幂等重放、查看凭证、当日撤销与测试单隔离', async ({}, info) => {
  const { server, storageObjects } = startBridgedServer();
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const baseURL = `http://127.0.0.1:${address.port}`;
  const launch = () => chromium.launch(info.project.use.launchOptions);
  const tvBrowser = await launch();
  let h5Browser;
  let testBrowser;

  try {
    const tvCtx = await tvBrowser.newContext({ baseURL, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const tvPage = await tvCtx.newPage();
    await tvPage.goto('/');
    await tvPage.getByLabel('手机号').fill('13800000000');
    await tvPage.getByLabel('密码', { exact: true }).fill('000000');
    await tvPage.getByRole('button', { name: '登录', exact: true }).click();
    await expect(tvPage.locator('.app-main')).toBeVisible();
    await tvPage.goto('/assessment/tv?shader=0');
    await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');

    const totals = async (route: string) => {
      const res = await tvPage.request.get('/assessment/api/' + route);
      expect(res.ok()).toBeTruthy();
      const { data } = await res.json();
      return data.deals.reduce((sum: number, deal: { amount: string }) => sum + Math.round(Number(deal.amount) * 100), 0);
    };
    const tvBefore = await totals('tv/snapshot');

    h5Browser = await launch();
    const h5Ctx = await h5Browser.newContext({
      baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block'
    });
    const uploadedPaths: string[] = [];
    const readUrls: string[] = [];
    await h5Ctx.route(`${SUPABASE_BASE}/storage/v1/**`, async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (req.method() === 'PUT' && u.pathname.startsWith('/storage/v1/object/upload/sign/assessment-report-proof/')) {
        expect(u.searchParams.get('token')).toBe('upTok');
        const path = u.pathname.slice('/storage/v1/object/upload/sign/assessment-report-proof/'.length);
        storageObjects.set(path, req.postDataBuffer() || Buffer.from('img'));
        uploadedPaths.push(path);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ Key: path }) });
      }
      if (req.method() === 'GET' && u.pathname.startsWith('/storage/v1/object/sign/assessment-report-proof/')) {
        expect(u.searchParams.get('token')).toBe('dlTok');
        readUrls.push(u.href);
        return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
      }
      return route.abort();
    });

    const h5 = await h5Ctx.newPage();
    await h5.goto('/assessment/report');
    await h5.getByLabel('员工手机号').fill('13800000001');
    await h5.getByLabel('密码', { exact: true }).fill('000001');
    await h5.getByRole('button', { name: '登录管理中枢' }).click();
    await expect(h5.locator('#staff')).toHaveText('陈教练');

    await h5.getByRole('button', { name: '定金', exact: true }).click();
    await h5.getByRole('button', { name: '验收定金' }).click();
    await h5.locator('#amt').fill('1500.50');
    await h5.getByLabel('客户属性').selectOption('新客');
    await h5.locator('#photo').setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: PNG_1X1 });
    await expect(h5.locator('#photoSide')).toBeVisible();

    const submitted = h5.waitForResponse((r) => r.url().endsWith('/api/report') && r.request().method() === 'POST');
    await h5.locator('#submit').click();
    const res = await submitted;
    expect(res.ok()).toBeTruthy();
    expect(uploadedPaths.length).toBe(1);

    await expect(tvPage.locator('#pop.show')).toBeVisible({ timeout: 8000 });
    await expect(tvPage.locator('#totalSales')).toHaveText('30,781.4');
    await expect(tvPage.locator('#popTest.on')).toHaveCount(0);

    // 同 requestId 幂等重放不重复记账
    const retry = await h5.request.post('/assessment/api/report', { data: res.request().postDataJSON() });
    expect(await retry.json()).toEqual(await res.json());
    expect(await totals('tv/snapshot')).toBe(tvBefore + 150050);

    // 我的上报查看凭证（通过 Bridge 签名读取 URL）
    await h5.getByRole('button', { name: '我的上报' }).click();
    await expect(h5.locator('#recList')).toContainText('已附凭证');
    await h5.getByRole('button', { name: '查看凭证' }).click();
    await expect.poll(() => readUrls.length, { timeout: 5000 }).toBe(1);

    // 返回 H5 页面当日撤销并确认电视金额与喜报回落
    await h5.goto('/assessment/report');
    await h5.getByRole('button', { name: '我的上报' }).click();
    h5.once('dialog', (dialog) => dialog.accept());
    await h5.getByRole('button', { name: '撤销误报' }).click();
    await expect(h5.locator('#recList')).toContainText('已撤销');
    await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9', { timeout: 8000 });
    await expect(tvPage.locator('#pop.show')).toHaveCount(0);
    await h5Browser.close();
    h5Browser = undefined;

    // 隔离测试员工（is_test=true）走同一 Bridge 链路播放测试喜报，正式总额不变
    testBrowser = await launch();
    const testCtx = await testBrowser.newContext({
      baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block'
    });
    const testPage = await testCtx.newPage();
    await testPage.goto('/assessment/report');
    await testPage.getByLabel('员工手机号').fill('13800000002');
    await testPage.getByLabel('密码', { exact: true }).fill('000002');
    await testPage.getByRole('button', { name: '登录管理中枢' }).click();
    await expect(testPage.locator('#staff')).toHaveText('林测试员工');
    await testPage.getByRole('button', { name: '验收年卡' }).click();
    await testPage.locator('#amt').fill('88.88');
    await testPage.getByLabel('客户属性').selectOption('新客');
    await testPage.locator('#submit').click();
    await expect(tvPage.locator('#popTest.on')).toBeVisible({ timeout: 8000 });
    await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
    await testPage.getByRole('button', { name: '我的上报' }).click();
    testPage.once('dialog', (dialog) => dialog.accept());
    await testPage.getByRole('button', { name: '撤销误报' }).click();
    await expect(tvPage.locator('#pop.show')).toHaveCount(0, { timeout: 8000 });
    await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
  } finally {
    await testBrowser?.close();
    await h5Browser?.close();
    await tvBrowser.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});
