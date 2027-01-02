import { createServer, request } from 'node:http';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { routeOwner } from '../src/route-owner.mjs';
import { createSessionRevocations } from '../src/session-revocations.mjs';
import { createHandler as operationsHandler } from '../src/http-app.mjs';
import { createMemoryStore } from '../test/support/memory-store.mjs';
import { performanceSeed } from '../test/support/performance-seed.mjs';
import { createTasksMock } from '../test/support/tasks-mock.mjs';
import { createManagerReportsMock } from '../test/support/manager-reports-mock.mjs';
import { createReportMock } from '../test/support/report-mock.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { createAdvisorMock } from '../src/advisor-mock.mjs';
import { demoSeed } from '../test/support/demo-seed.mjs';

const operationsDir = fileURLToPath(new URL('..', import.meta.url));
const [coachmateArg, portArg] = process.argv.slice(2);
if (!coachmateArg) throw new Error('Pass the isolated CoachMate apps/assessment-console directory');
const coachmateDir = resolve(coachmateArg);
const port = Number(portArg || 45882);
const host = '127.0.0.1';
// 仅 E2E 显式传入 --allow-reset（或 E2E_ALLOW_RESET=1）时，才在本地拆分联调入口暴露合成夹具重置端点：
// 每个用例前重建两个内存后端（共享合成种子 store），保持拆分模式用例顺序独立；常规预览、test:split 与正式 server.mjs 均不开启。
const allowReset = process.argv.includes('--allow-reset') || process.env.E2E_ALLOW_RESET === '1';
const { createHandler: assessmentHandler } = await import(pathToFileURL(join(coachmateDir, 'src/http-app.mjs')));
const sharedConfig = {
  secret: 'local-mock-session-secret', pepper: '', localPublicMount: true,
  sessionCacheTtlMs: 0, tvDeviceCacheTtlMs: 0,
  ...(process.env.SPLIT_SESSION_REVOCATION_DIR ? { revocations: createSessionRevocations(process.env.SPLIT_SESSION_REVOCATION_DIR) } : {})
};

// 分环境隔离合成夹具（拆分模式）：每次构建均新建 CoachMate/经营端共享的内存 store 与各自 mock 上游，互不串状态
function buildSurfaces() {
  const store = createMemoryStore(demoSeed());
  const tv = createTvMock({ overlay: (snapshot) => reports.overlay(snapshot) });
  const reports = createReportMock(tv);
  const advisorMock = createAdvisorMock({
    snapshotFor: async (selection) => reports.overlay(performanceSeed(selection), selection)
  });
  return {
    assessment: assessmentHandler({
      store, config: { ...sharedConfig, staticDir: join(coachmateDir, 'dist-split') }
    }),
    operations: operationsHandler({
      store,
      config: {
        ...sharedConfig, staticDir: join(operationsDir, 'dist-web'),
        reportDir: join(operationsDir, 'report'), reportUpstream: reports,
        performanceDir: join(operationsDir, 'performance'),
        performanceMock: (selection) => reports.overlay(performanceSeed(selection), selection),
        tasksUpstream: createTasksMock(),
        managerReportsUpstream: createManagerReportsMock(),
        advisorMock,
        advisorBridgeSecret: 'local-mock-advisor-bridge-hmac-v1',
        tvUpstream: tv, tvDir: join(operationsDir, 'tv'),
        // 合成演示：市场部同事账号与两位演示经理的部门映射（仅本地隔离预览）
        marketingPhones: ['13800000006', '13800000007'],
        marketingAiPhones: ['13800000000', '13800000004', '13800000005', '13800000006', '13800000007'],
        managerDepartments: '13800000004=huiji,13800000005=yongxun',
        // 合成 CRM 可信员工部门映射与在职目录（与 mock-server 同源的本地合成演示数据；真实人员配置只走生产 root-only env）
        crmStaffDepartments: String(process.env.CRM_POOL_STAFF_DEPARTMENTS || '13800000001=huiji,13800000002=yongxun,13800000003=huiji'),
        crmStaffDirectory: [
          { id: 'demo_admin', name: '杨馆长', phone: '13800000000', role: 'admin', department: 'admin', active: true },
          { id: 'demo_coach_a', name: '陈教练', phone: '13800000001', role: 'coach', department: 'huiji', active: true },
          { id: 'demo_coach_b', name: '林教练', phone: '13800000002', role: 'coach', department: 'yongxun', active: true },
          { id: 'demo_coach_c', name: '赵教练', phone: '13800000003', role: 'coach', department: 'huiji', active: true },
          { id: 'demo_manager', name: '周经理', phone: '13800000004', role: 'manager', department: 'huiji', active: true },
          { id: 'demo_manager_m', name: '钱经理', phone: '13800000005', role: 'manager', department: 'yongxun', active: true }
        ],
        crmPoolSyntheticOnly: true,
        crmPoolDialMode: 'simulated',
        douyinBridgeUrl: String(process.env.DOUYIN_BRIDGE_URL || ''),
        douyinAccountMap: String(process.env.DOUYIN_ACCOUNT_MAP || '13800000000=primary,13800000006=sample_market,13800000004=sample_sales,13800000005=sample_coach')
      }
    })
  };
}

let surfaces = buildSurfaces();

function listen(server, targetPort = 0) {
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(targetPort, host, () => done(server.address().port));
  });
}
const backends = Object.fromEntries(await Promise.all(Object.entries(surfaces).map(async ([key]) => {
  const server = createServer((incoming, response) => {
    const url = new URL(incoming.url, 'http://' + host);
    if (routeOwner(url.pathname) !== key) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      return response.end('Route belongs to the other local backend');
    }
    return surfaces[key](incoming, response);
  });
  return [key, await listen(server)];
})));
const edge = createServer((incoming, response) => {
  const url = new URL(incoming.url, 'http://' + host);
  if (allowReset && incoming.method === 'POST' && (url.pathname === '/api/__e2e/reset' || url.pathname === '/assessment/api/__e2e/reset')) {
    surfaces = buildSurfaces();
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ success: true, data: { reset: true, syntheticOnly: true } }));
    return;
  }
  const owner = routeOwner(url.pathname);
  if (!owner) return response.writeHead(404).end();
  const upstream = request({
    host, port: backends[owner], path: incoming.url, method: incoming.method,
    headers: { ...incoming.headers, 'x-forwarded-proto': 'http' }
  }, (result) => {
    response.writeHead(result.statusCode, { ...result.headers, 'x-local-surface': owner });
    result.pipe(response);
  });
  upstream.on('error', () => {
    response.writeHead(502);
    response.end('Local split backend unavailable');
  });
  incoming.on('aborted', () => upstream.destroy());
  incoming.pipe(upstream);
});
await listen(edge, port);
console.log(JSON.stringify({ port, backends, mode: 'synthetic-only', allowReset }));
