/**
 * 本地演示 / E2E 专用后端：真实 server BFF + 内存合成数据，绝不连接任何线上环境。
 * 用法：node scripts/mock-server.mjs [port] [--allow-reset]
 * 演示账号（虚构号码）：13800000000 / 13800000001 / 13800000002，初始密码为各自后 6 位。
 */
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../src/http-app.mjs';
import { hashPassword } from '../src/auth-core.mjs';
import { createMemoryStore } from '../test/support/memory-store.mjs';
import { performanceSeed } from '../test/support/performance-seed.mjs';
import { createTasksMock, DEMO_TASK_ASSIGNEES } from '../test/support/tasks-mock.mjs';
import { buildMeetingScenarioTasks } from '../test/support/meeting-notes-mock.mjs';
import { TASKS_MARKETING_VIEWER_ID } from '../src/rbac-core.mjs';
import { createManagerReportsMock } from '../test/support/manager-reports-mock.mjs';
import { createReportMock } from '../test/support/report-mock.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { createAdvisorMock } from '../src/advisor-mock.mjs';
import { demoSeed } from '../test/support/demo-seed.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.argv[2] || process.env.MOCK_PORT || 4178);
// 会议纪要 E2E 专用隔离场景（合成数据）：预置已改密账号、全部任务存草稿（0 条下发）与白名单市场部负责人模拟号
const MEETING_SCENARIO = process.env.MOCK_TASKS_SCENARIO === 'meeting-notes';
const SCENARIO_PASSWORD = 'MeetingScenario2026';
// 仅 E2E 显式传入 --allow-reset（或 E2E_ALLOW_RESET=1）时，才暴露 CRM/任务本地测试用的合成夹具重置端点：
// 每个用例开始前重建内存合成数据，消除共享夹具的用例顺序依赖；隔离预览/常规演示不开启。
const allowSyntheticReset = process.argv.includes('--allow-reset') || process.env.E2E_ALLOW_RESET === '1';

function buildApp() {
  const seed = demoSeed();
  if (MEETING_SCENARIO) {
    const hashed = hashPassword(SCENARIO_PASSWORD, { pepper: '', salt: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
    seed.auth = {
      demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
      demo_coach_a: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
      demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
      demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
      demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
      demo_marketing_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
    };
  }
  const store = createMemoryStore(seed);
  const tasksMock = MEETING_SCENARIO
    ? createTasksMock({
      assignees: [
        ...DEMO_TASK_ASSIGNEES,
        { userId: TASKS_MARKETING_VIEWER_ID, name: '冉梦婷', role: 'marketing', active: true, sortOrder: 4 }
      ],
      tasks: buildMeetingScenarioTasks()
    })
    : createTasksMock();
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
      // 合成演示：市场部同事账号 13800000006 / 13800000007；两位演示经理默认按部门映射（可用环境变量覆盖）
      marketingPhones: String(process.env.WEB_MARKETING_PHONES || '13800000006,13800000007').split(',').map((item) => item.trim()).filter(Boolean),
      // 任务盯办白名单（合成号）：会议纪要场景仅放行 13800000006（冉梦婷模拟号），13800000007（湛娟模拟号）保持 403
      tasksViewerPhones: String(process.env.WEB_TASKS_VIEWER_PHONES || (MEETING_SCENARIO ? '13800000006' : '')).split(',').map((item) => item.trim()).filter(Boolean),
      // 合成 AI 拆解白名单：张浩(admin)+傅岩珂(huiji)+冯迪(yongxun)+冉梦婷/湛娟(marketing) 五类角色各一，仅本地隔离演示
      marketingAiPhones: String(process.env.MARKETING_AI_PHONES || '13800000000,13800000004,13800000005,13800000006,13800000007').split(',').map((item) => item.trim()).filter(Boolean),
      managerDepartments: String(process.env.WEB_MANAGER_DEPARTMENTS || '13800000004=huiji,13800000005=yongxun'),
      // 合成 CRM 可信员工部门映射与在职目录（仅本地演示：huiji 会籍=coachA/coachC，yongxun 泳训=coachB；市场部不具 CRM 权限）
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
  return { handler, tasksMock };
}

let activeApp = buildApp();

// 仅会议纪要隔离场景暴露的合成同步钩子（供双端 Playwright 版本并发模拟；默认 mock-server 不启用）
async function readMockJson(request) {
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 4096) break;
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

async function requestListener(incoming, response) {
  const url = new URL(incoming.url || '/', 'http://localhost');
  // CRM / 任务盯办通用合成夹具重置：仅 E2E 显式 --allow-reset（或 E2E_ALLOW_RESET=1）开启
  if (allowSyntheticReset && incoming.method === 'POST'
      && (url.pathname === '/api/__e2e/reset' || url.pathname === '/assessment/api/__e2e/reset')) {
    activeApp = buildApp();
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ success: true, data: { reset: true, syntheticOnly: true } }));
    return;
  }
  if (MEETING_SCENARIO && incoming.method === 'POST') {
    const mockPath = url.pathname.replace(/^\/assessment(?=\/|$)/, '') || '/';
    if (mockPath === '/__mock__/reset') {
      activeApp = buildApp();
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    const bumpMatch = /^\/__mock__\/meetings\/([^/]+)\/bump$/.exec(mockPath);
    if (bumpMatch) {
      try {
        const bumped = await activeApp.tasksMock.bumpMeetingContent(decodeURIComponent(bumpMatch[1]), await readMockJson(incoming));
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ ok: true, data: bumped }));
      } catch (error) {
        response.writeHead(Number(error?.status) || 400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ ok: false, code: error?.code || 'ERROR', message: error?.message || '模拟同步失败' }));
      }
      return;
    }
  }
  return activeApp.handler(incoming, response);
}

const bindHosts = String(process.env.S4_BIND_HOSTS || '127.0.0.1')
  .split(',').map((host) => host.trim()).filter(Boolean);
for (const host of bindHosts) {
  try {
    createServer(requestListener).listen(port, host, () => {
      console.log(JSON.stringify({ event: 'mock.started', port, host, mode: 'local-demo', data: 'synthetic', allowReset: allowSyntheticReset }));
    }).on('error', (error) => {
      console.error(JSON.stringify({ event: 'mock.bind_failed', port, host, code: error?.code || 'ERROR' }));
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'mock.bind_failed', port, host, code: error?.code || 'ERROR' }));
  }
}
