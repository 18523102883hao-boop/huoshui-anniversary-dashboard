/**
 * 本地演示 / E2E 专用后端：真实 server BFF + 内存合成数据，绝不连接任何线上环境。
 * 用法：node scripts/mock-server.mjs [port]
 * 演示账号（虚构号码）：13800000000 / 13800000001 / 13800000002，初始密码为各自后 6 位。
 */
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from '../test/support/memory-store.mjs';
import { performanceSeed } from '../test/support/performance-seed.mjs';
import { createTasksMock } from '../test/support/tasks-mock.mjs';
import { createManagerReportsMock } from '../test/support/manager-reports-mock.mjs';
import { createReportMock } from '../test/support/report-mock.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { createAdvisorMock } from '../src/advisor-mock.mjs';
import { demoSeed } from '../test/support/demo-seed.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.argv[2] || process.env.MOCK_PORT || 4178);
const store = createMemoryStore(demoSeed());
const tasksMock = createTasksMock();
const managerReportsMock = createManagerReportsMock();
const tvMock = createTvMock({ overlay: (snapshot) => reports.overlay(snapshot) });
const reports = createReportMock(tvMock);
const advisorMock = createAdvisorMock({
  snapshotFor: async (selection) => reports.overlay(performanceSeed(selection), selection)
});
const handler = createHandler({
  store,
  config: {
    secret: 'local-mock-session-secret',
    pepper: '',
    adminPhones: String(process.env.WEB_ADMIN_PHONES || '').split(',').map((item) => item.trim()).filter(Boolean),
    managerPhones: String(process.env.WEB_MANAGER_PHONES || '').split(',').map((item) => item.trim()).filter(Boolean),
    // 合成演示：市场部同事账号 13800000006；两位演示经理默认按部门映射（可用环境变量覆盖）
    marketingPhones: String(process.env.WEB_MARKETING_PHONES || '13800000006').split(',').map((item) => item.trim()).filter(Boolean),
    managerDepartments: String(process.env.WEB_MANAGER_DEPARTMENTS || '13800000004=huiji,13800000005=yongxun'),
    // 合成抖音映射（仅本地隔离冒烟；真实手机号只写入生产 root-only env）；DOUYIN_BRIDGE_URL 可指向本地 mock 桥
    douyinBridgeUrl: String(process.env.DOUYIN_BRIDGE_URL || ''),
    douyinAccountMap: String(process.env.DOUYIN_ACCOUNT_MAP || '13800000000=primary,13800000006=sample_market,13800000004=sample_sales,13800000005=sample_coach'),
    // 营销 AI 拆解：本地隔离冒烟时指向 Mock AI 桥（如 http://127.0.0.1:18883），绝不连接线上或真实模型
    marketingAiDisabled: process.env.MARKETING_AI_DISABLED === 'true',
    marketingAiBridgeToken: String(process.env.MARKETING_AI_BRIDGE_TOKEN || ''),
    marketingAiBridgeUrl: String(process.env.MARKETING_AI_BRIDGE_URL || ''),
    staticDir: join(root, 'dist-web'),
    performanceMock: (selection) => reports.overlay(performanceSeed(selection), selection),
    reportDir: join(root, 'report'),
    reportUpstream: reports,
    tasksUpstream: tasksMock,
    managerReportsUpstream: managerReportsMock,
    advisorMock,
    advisorBridgeSecret: 'local-mock-advisor-bridge-hmac-v1',
    tvUpstream: tvMock,
    localPublicMount: true,
    performanceDir: join(root, 'performance'),
    tvDir: join(root, 'tv'),
    sessionCacheTtlMs: 0,
    tvDeviceCacheTtlMs: 0
  }
});

const bindHosts = String(process.env.S4_BIND_HOSTS || '127.0.0.1')
  .split(',').map((host) => host.trim()).filter(Boolean);
// 与生产统一入口 src/edge.mjs 保持一致：根路径 308 跳转到 /assessment/ 经营首页
const withRootRedirect = (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/') {
    res.writeHead(308, { Location: `/assessment/${url.search}`, 'Cache-Control': 'no-store' }).end();
    return;
  }
  return handler(req, res);
};
for (const host of bindHosts) {
  try {
    createServer(withRootRedirect).listen(port, host, () => {
      console.log(JSON.stringify({ event: 'mock.started', port, host, mode: 'local-demo', data: 'synthetic' }));
    }).on('error', (error) => {
      console.error(JSON.stringify({ event: 'mock.bind_failed', port, host, code: error?.code || 'ERROR' }));
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'mock.bind_failed', port, host, code: error?.code || 'ERROR' }));
  }
}
