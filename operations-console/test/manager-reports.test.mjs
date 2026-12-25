import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeOwner } from '../src/route-owner.mjs';
import { createManagerReportsUpstream } from '../src/manager-reports-upstream.mjs';
import { createHandler } from '../src/http-app.mjs';
import { makeSessionV2 } from '../src/server-core.mjs';
import { WECOM_AUTH_SCOPE_REPORT_ONLY } from '../src/wecom-sso.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { buildSyntheticManagerReportsBundle, createManagerReportsMock, SYNTHETIC_DEFAULT_DATE } from './support/manager-reports-mock.mjs';

const SECRET = 'test-manager-reports-secret';

function buildSeed() {
  return {
    users: [
      { _id: 'u_admin', name: '杨馆长', phone: '13800000000', role: 'admin', isAdmin: true },
      { _id: 'u_coach', name: '陈教练', phone: '13800000001', role: 'coach' },
      { _id: 'u_mgr', name: '周经理', phone: '13800000004', role: 'manager' },
      { _id: 'u_mgr_webrole', name: '钱经理', phone: '13800000012', role: 'admin', isAdmin: true },
      { _id: 'u_mgr_env', name: '环境经理', phone: '13800000011', role: 'admin', isAdmin: true }
    ],
    students: [],
    batches: [],
    entries: [],
    auth: {
      u_mgr_webrole: { webRole: 'manager', isDefaultPassword: false, tokenVersion: 1 }
    }
  };
}

test('routeOwner: manager-reports 页面与 API 精准归属 operations', () => {
  for (const path of [
    '/manager-reports',
    '/assessment/manager-reports',
    '/assessment/manager-reports/',
    '/console/manager-reports',
    '/api/manager-reports/overview',
    '/assessment/api/manager-reports/overview'
  ]) {
    assert.equal(routeOwner(path), 'operations', path);
  }
  assert.equal(routeOwner('/assessment/overview'), 'assessment');
});

test('manager-reports-upstream: 仅持 directorToken、跨年切参数、单源降级 200、全失败 502、超 8MB 拒收', async () => {
  const bundle = buildSyntheticManagerReportsBundle();
  const calls = [];
  const makeFetch = (overrides = {}) => async (url, init) => {
    const rpc = url.pathname.split('/').pop();
    const payload = JSON.parse(init.body);
    calls.push({ rpc, auth: init.headers.Authorization, redirect: init.redirect, payload });
    if (overrides[rpc]) return overrides[rpc]();
    if (rpc === 'assessment_director_snapshot') return Response.json(bundle.snapshot);
    if (rpc === 'assessment_director_manager_reports') return Response.json({ rows: bundle.managerReports });
    if (rpc === 'assessment_sales28_report_deals') return Response.json(bundle.reportDeals);
    if (rpc === 'assessment_director_tasks_list') return Response.json(bundle.tasksPayload);
    return new Response('not found', { status: 404 });
  };

  // 非 HTTPS / 缺 directorToken / apiKey 与 token 相同 -> 503
  for (const bad of [
    { baseUrl: 'http://mr.invalid', apiKey: 'k', directorToken: 'd' },
    { baseUrl: 'https://mr.invalid/extra', apiKey: 'k', directorToken: 'd' },
    { baseUrl: 'https://mr.invalid', apiKey: 'k', directorToken: '' },
    { baseUrl: 'https://mr.invalid', apiKey: 'same', directorToken: 'same' }
  ]) {
    assert.throws(() => createManagerReportsUpstream(bad), { status: 503 });
  }

  // 2026-12 调 ('month', 'month')，且无 manager token 亦正常运行
  const upstream2026 = createManagerReportsUpstream({
    baseUrl: 'https://mr.invalid',
    apiKey: 'synthetic-api-key',
    directorToken: 'synthetic-director-only-jwt',
    fetchImpl: makeFetch(),
    now: () => Date.parse('2026-12-21T02:00:00Z')
  });
  const okData = await upstream2026.fetchOverview();
  assert.equal(okData.asOfDate, '2026-12-21');
  assert.equal(okData.freshness.overall, 'needs_review');
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.auth === 'Bearer synthetic-director-only-jwt' && c.redirect === 'error'));
  assert.deepEqual(calls.find((c) => c.rpc === 'assessment_director_snapshot').payload, { p_view: 'month', p_range: 'month' });

  // 2027 年自动切换 ('year', 'month')
  calls.length = 0;
  const upstream2027 = createManagerReportsUpstream({
    baseUrl: 'https://mr.invalid',
    apiKey: 'synthetic-api-key',
    directorToken: 'synthetic-director-only-jwt',
    fetchImpl: makeFetch(),
    now: () => Date.parse('2027-01-05T02:00:00Z')
  });
  const data2027 = await upstream2027.fetchOverview();
  assert.equal(data2027.asOfDate, '2027-01-05');
  assert.equal(data2027.referenceTargets, null);
  assert.deepEqual(calls.find((c) => c.rpc === 'assessment_director_snapshot').payload, { p_view: 'year', p_range: 'month' });

  // 非法日期在发上游前直接 400
  calls.length = 0;
  await assert.rejects(upstream2026.fetchOverview({ date: '2026-11-01' }), { status: 400, field: 'date' });
  assert.equal(calls.length, 0);

  // 单模块失败（tasks / report_deals）降级仍返回 200
  const degradedTasks = createManagerReportsUpstream({
    baseUrl: 'https://mr.invalid',
    apiKey: 'synthetic-api-key',
    directorToken: 'synthetic-director-only-jwt',
    fetchImpl: makeFetch({
      assessment_director_tasks_list: () => new Response('boom', { status: 500 }),
      assessment_sales28_report_deals: () => new Response('boom', { status: 500 })
    }),
    now: () => Date.parse('2026-12-21T02:00:00Z')
  });
  const degraded = await degradedTasks.fetchOverview();
  assert.equal(degraded.freshness.overall, 'degraded');
  assert.equal(degraded.freshness.sources.tasks.status, 'degraded');
  assert.equal(degraded.freshness.sources.reportDeals.status, 'degraded');
  assert.equal(degraded.tasks28deg.degraded, true);
  assert.ok(degraded.reconciliation.redBanners.length > 0);

  // 核心双源同时失败 -> 502
  const allDown = createManagerReportsUpstream({
    baseUrl: 'https://mr.invalid',
    apiKey: 'synthetic-api-key',
    directorToken: 'synthetic-director-only-jwt',
    fetchImpl: makeFetch({
      assessment_director_snapshot: () => new Response('boom', { status: 500 }),
      assessment_director_manager_reports: () => new Response('boom', { status: 500 })
    }),
    now: () => Date.parse('2026-12-21T02:00:00Z')
  });
  await assert.rejects(allDown.fetchOverview(), { status: 502 });

  // 响应体超 8MB 触发熔断降级
  const hugeTasks = createManagerReportsUpstream({
    baseUrl: 'https://mr.invalid',
    apiKey: 'synthetic-api-key',
    directorToken: 'synthetic-director-only-jwt',
    fetchImpl: makeFetch({
      assessment_director_tasks_list: () => new Response('x'.repeat(9 * 1024 * 1024), { status: 200 })
    }),
    now: () => Date.parse('2026-12-21T02:00:00Z')
  });
  const hugeRes = await hugeTasks.fetchOverview();
  assert.equal(hugeRes.freshness.sources.tasks.status, 'degraded');
});

test('HTTP 8 重硬隔离：401 / 403 / 200 / 参数校验 / 严禁透传敏感字段', async () => {
  const staticDir = await mkdtemp(join(tmpdir(), 'mr-shell-'));
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><html><head></head><body>spa</body></html>', 'utf8');
  const store = createMemoryStore(buildSeed());
  const revokedTokens = new Set();
  const server = createServer(createHandler({
    store,
    config: {
      secret: SECRET,
      pepper: '',
      managerPhones: ['13800000011'],
      staticDir,
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      managerReportsUpstream: createManagerReportsMock({ defaultDate: SYNTHETIC_DEFAULT_DATE }),
      revocations: {
        has: async (token) => revokedTokens.has(token),
        revoke: async (token) => { revokedTokens.add(token); }
      }
    }
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function loginAs(phone, password) {
    const res = await fetch(`${base}/assessment/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, password })
    });
    assert.equal(res.status, 200);
    return (res.headers.get('set-cookie') || '').split(';')[0];
  }

  try {
    // 1. 匿名访问页面壳与 API 一律 401
    assert.equal((await fetch(`${base}/assessment/manager-reports`)).status, 401);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview`)).status, 401);

    // 2. 初始密码经理 -> 403
    const initMgrCookie = await loginAs('13800000004', '000004');
    assert.equal((await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: initMgrCookie } })).status, 403);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview`, { headers: { cookie: initMgrCookie } })).status, 403);

    // 3. 已改密经理（携带伪造 role=admin&scope=director）-> 依然 403
    const chgRes = await fetch(`${base}/assessment/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: initMgrCookie },
      body: JSON.stringify({ currentPassword: '000004', newPassword: 'ManagerChanged2026!' })
    });
    assert.equal(chgRes.status, 200);
    const mgrCookie = (chgRes.headers.get('set-cookie') || '').split(';')[0];
    assert.equal((await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: mgrCookie } })).status, 403);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview?role=admin&scope=director`, { headers: { cookie: mgrCookie } })).status, 403);

    // 4. users.isAdmin=true 但 webRole='manager' -> 403
    const webRoleMgrCookie = await loginAs('13800000012', '000012');
    assert.equal((await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: webRoleMgrCookie } })).status, 403);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview`, { headers: { cookie: webRoleMgrCookie } })).status, 403);

    // 5. users.isAdmin=true 但命中 WEB_MANAGER_PHONES -> 403
    const envMgrCookie = await loginAs('13800000011', '000011');
    assert.equal((await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: envMgrCookie } })).status, 403);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview`, { headers: { cookie: envMgrCookie } })).status, 403);

    // 6. 教练 -> 403
    const coachCookie = await loginAs('13800000001', '000001');
    assert.equal((await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: coachCookie } })).status, 403);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview`, { headers: { cookie: coachCookie } })).status, 403);

    // 7. 企微 report_only 会话 -> 403
    const reportOnlyToken = makeSessionV2({
      user: { id: 'actor_report_01', name: '报单员', role: 'coach', isAdmin: false, isManager: false },
      tokenVersion: 0,
      wecomUserId: 'wecom_01',
      isDefaultPassword: false,
      authScope: WECOM_AUTH_SCOPE_REPORT_ONLY,
      secret: SECRET,
      ttlMs: 3600_000
    });
    const roCookie = `ac_session=${reportOnlyToken}`;
    assert.equal((await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: roCookie } })).status, 403);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview`, { headers: { cookie: roCookie } })).status, 403);

    // 8. 总监 -> 200（页面壳注入 <base href="/assessment/"> + 严格 CSP，API 零敏感字段）
    const adminCookie = await loginAs('13800000000', '000000');
    const shellRes = await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: adminCookie } });
    assert.equal(shellRes.status, 200);
    const shellHtml = await shellRes.text();
    assert.match(shellHtml, /<base href="\/assessment\/">/);
    const csp = shellRes.headers.get('content-security-policy') || '';
    assert.equal(csp.includes('127.0.0.1:8787'), false);
    assert.equal(shellRes.headers.get('cache-control'), 'no-store');
    assert.equal(shellRes.headers.get('x-frame-options'), 'DENY');

    const apiRes = await fetch(`${base}/assessment/api/manager-reports/overview`, { headers: { cookie: adminCookie } });
    assert.equal(apiRes.status, 200);
    const text = await apiRes.text();
    const json = JSON.parse(text);
    assert.equal(json.success, true);
    assert.equal(json.data.asOfDate, SYNTHETIC_DEFAULT_DATE);
    assert.equal(json.data.managers.length, 3);
    const marketCard = json.data.managers.find((m) => m.dept === '市场部');
    assert.ok(marketCard);
    assert.equal(marketCard.managerName, '示例市场经理');
    assert.equal(marketCard.salesReconciled, false);
    assert.equal(marketCard.selfReportSummary, null);
    assert.ok(marketCard.tdlFiveGrid.slots.length === 5);
    for (const forbidden of ['raw_record', 'actor_id', 'manager_wecom_id', '小吃铺', '海外独立站', 'SHOULD_NEVER_LEAK']) {
      assert.equal(text.includes(forbidden), false, forbidden);
    }
    assert.doesNotMatch(text, /\d{11}/);

    // 9. 日期参数校验（非法 / 重复 / 未来 / 超 31 天 -> 400）
    for (const query of ['?date=bad', '?date=2026-11-01', '?date=2026-12-25', '?date=2026-12-20&date=2026-12-21']) {
      const bad = await fetch(`${base}/assessment/api/manager-reports/overview${query}`, { headers: { cookie: adminCookie } });
      assert.equal(bad.status, 400, query);
    }

    // 10. 撤销会话 -> 401
    revokedTokens.add(adminCookie.slice('ac_session='.length));
    assert.equal((await fetch(`${base}/assessment/manager-reports`, { headers: { cookie: adminCookie } })).status, 401);
    assert.equal((await fetch(`${base}/assessment/api/manager-reports/overview`, { headers: { cookie: adminCookie } })).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(staticDir, { recursive: true, force: true });
  }
});
