import { createServer, request } from 'node:http';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { routeOwner } from '../src/route-owner.mjs';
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
const { createHandler: assessmentHandler } = await import(pathToFileURL(join(coachmateDir, 'src/http-app.mjs')));
const store = createMemoryStore(demoSeed());
const tv = createTvMock({ overlay: (snapshot) => reports.overlay(snapshot) });
const reports = createReportMock(tv);
const advisorMock = createAdvisorMock({
  snapshotFor: async (selection) => reports.overlay(performanceSeed(selection), selection)
});
const sharedConfig = {
  secret: 'local-mock-session-secret', pepper: '', localPublicMount: true,
  sessionCacheTtlMs: 0, tvDeviceCacheTtlMs: 0
};
const surfaces = {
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
      douyinBridgeUrl: String(process.env.DOUYIN_BRIDGE_URL || ''),
      douyinAccountMap: String(process.env.DOUYIN_ACCOUNT_MAP || '13800000000=primary,13800000006=sample_market,13800000004=sample_sales,13800000005=sample_coach')
    }
  })
};

function listen(server, targetPort = 0) {
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(targetPort, host, () => done(server.address().port));
  });
}
const backends = Object.fromEntries(await Promise.all(Object.entries(surfaces).map(async ([key, handler]) => {
  const server = createServer((incoming, response) => {
    const url = new URL(incoming.url, 'http://' + host);
    if (routeOwner(url.pathname) !== key) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      return response.end('Route belongs to the other local backend');
    }
    return handler(incoming, response);
  });
  return [key, await listen(server)];
})));
const edge = createServer((incoming, response) => {
  const url = new URL(incoming.url, 'http://' + host);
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
console.log(JSON.stringify({ port, backends, mode: 'synthetic-only' }));
