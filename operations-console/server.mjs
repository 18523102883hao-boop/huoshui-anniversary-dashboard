import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownedHandler } from './src/route-owner.mjs';
import { createSessionRevocations } from './src/session-revocations.mjs';
import { createHandler } from './src/http-app.mjs';
import { createGatewayStore } from './src/gateway-store.mjs';
import { createCloudbaseStore } from './src/cloudbase-store.mjs';
import { createPerformanceUpstream } from './src/performance-upstream.mjs';
import { createTasksUpstream } from './src/tasks-upstream.mjs';
import { createManagerReportsUpstream } from './src/manager-reports-upstream.mjs';
import { createAdvisorUpstream } from './src/advisor-upstream.mjs';
import { createReportBridgeUpstream, createReportUpstream } from './src/report-upstream.mjs';
import { createTvUpstream } from './src/tv-upstream.mjs';
import { createWecomSso, DEFAULT_WECOM_PUBLIC_ORIGIN } from './src/wecom-sso.mjs';
import { createMarketingStore, createUnavailableMarketingStore } from './src/marketing-store.mjs';
import { createMarketingPostgrestStore } from './src/marketing-postgrest-store.mjs';
import { buildMarketingSeed } from './src/marketing-seed.mjs';
import { StoreError } from './src/store-utils.mjs';
import { createDouyinBridgeClient, parseDouyinAccountMap, DOUYIN_BRIDGE_TIMEOUT_MS } from './src/douyin-core.mjs';
import { createCrmPoolMemoryStore, createUnavailableCrmPoolStore } from './src/crm-pool-store.mjs';
import { createCrmPoolPostgrestStore } from './src/crm-pool-postgrest-store.mjs';
import { resolveCrmPoolStoreConfig, resolveCrmPoolDialPolicy, resolveCrmPoolStaffConfig } from './src/crm-pool-config.mjs';

/**
 * 28° 活水泳训 · 网页端管理中枢 v2.0 —— Node 20+ 原生 HTTP BFF。
 * 职责：会话鉴权、行级数据切片、静态托管 dist-web（零额外进程、零外部 CDN）。
 *
 * 红线：这里不存在任何进程级“当前登录人”变量，所有身份均由每个请求的签名 Cookie 独立解析。
 */
const root = fileURLToPath(new URL('.', import.meta.url));
const env = process.env;
const port = Number(env.PORT || 4179);
const gatewayBase = String(env.ASSESSMENT_GATEWAY_BASE || '').trim();
const gatewaySecret = String(env.ASSESSMENT_GATEWAY_SECRET || '').trim();
const cloudEnv = String(env.CLOUDBASE_ENV || '').trim();
const cloudSecretId = String(env.CLOUDBASE_SECRET_ID || '').trim();
const cloudSecretKey = String(env.CLOUDBASE_SECRET_KEY || '').trim();
const cloudToken = String(env.CLOUDBASE_SESSION_TOKEN || '').trim();
const includeTestData = String(env.ASSESSMENT_CONSOLE_INCLUDE_TEST_DATA || '') === 'true';

let performanceUpstream = null;
let tasksUpstream = null;
let managerReportsUpstream = null;
let advisorUpstream = null;
let tvUpstream = null;
let reportUpstream = null;
let reportMode = 'disabled';
if (String(env.PERFORMANCE_UPSTREAM_BASE || '').trim()) {
  const upstreamOptions = {
    baseUrl: String(env.PERFORMANCE_UPSTREAM_BASE || '').trim(),
    apiKey: String(env.PERFORMANCE_UPSTREAM_API_KEY || '').trim(),
    tokens: {
      director: String(env.PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN || '').trim(),
      manager: String(env.PERFORMANCE_UPSTREAM_MANAGER_TOKEN || '').trim()
    },
    timeoutMs: Number(env.PERFORMANCE_UPSTREAM_TIMEOUT_MS) || 8000
  };
  try {
    performanceUpstream = createPerformanceUpstream(upstreamOptions);
  } catch (error) {
    console.error(JSON.stringify({ event: 'performance.upstream_not_ready', code: error?.code || 'NOT_CONFIGURED' }));
  }
  try {
    tasksUpstream = createTasksUpstream(upstreamOptions);
  } catch (error) {
    console.error(JSON.stringify({ event: 'tasks.upstream_not_ready', code: error?.code || 'NOT_CONFIGURED' }));
  }
  try {
    // 经理日报上游只接收 directorToken，严禁传入 manager token，零新增 CVM 环境变量
    managerReportsUpstream = createManagerReportsUpstream({
      baseUrl: upstreamOptions.baseUrl,
      apiKey: upstreamOptions.apiKey,
      directorToken: upstreamOptions.tokens.director,
      timeoutMs: upstreamOptions.timeoutMs
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'manager_reports.upstream_not_ready', code: error?.code || 'NOT_CONFIGURED' }));
  }
  try {
    // 经营参谋：总监读取与追问只持 directorToken；本机桥领取/回写只持独立 ADVISOR_BRIDGE_TOKEN
    advisorUpstream = createAdvisorUpstream({
      baseUrl: upstreamOptions.baseUrl,
      apiKey: upstreamOptions.apiKey,
      directorToken: upstreamOptions.tokens.director,
      bridgeToken: String(env.ADVISOR_BRIDGE_TOKEN || '').trim(),
      timeoutMs: upstreamOptions.timeoutMs
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'advisor.upstream_not_ready', code: error?.code || 'NOT_CONFIGURED' }));
  }
  const bridgeUrl = String(env.ASSESSMENT_REPORT_BRIDGE_URL || '').trim();
  const bridgeKey = String(env.ASSESSMENT_REPORT_BRIDGE_KEY || '').trim();
  const testDbUrl = String(env.ASSESSMENT_REPORT_TEST_DB_URL || '').trim();
  const legacyToken = String(env.ASSESSMENT_REPORT_TOKEN || '').trim();
  const hasBridge = Boolean(bridgeUrl || bridgeKey);
  const hasTestDb = Boolean(testDbUrl);
  const hasLegacyToken = Boolean(legacyToken);
  if (Number(hasBridge) + Number(hasTestDb) + Number(hasLegacyToken) > 1) {
    console.error(JSON.stringify({ event: 'report.transport_conflict' }));
  } else if (hasBridge) {
    try {
      reportUpstream = createReportBridgeUpstream({
        baseUrl: upstreamOptions.baseUrl,
        bridgeUrl,
        bridgeKey,
        timeoutMs: upstreamOptions.timeoutMs
      });
      reportMode = 'bridge';
    } catch {
      console.error(JSON.stringify({ event: 'report.bridge_not_ready' }));
    }
  } else if (hasTestDb) {
    try {
      const { createReportTestDb } = await import('./src/report-test-db.mjs');
      reportUpstream = createReportTestDb({
        connectionUrl: testDbUrl,
        caFile: env.ASSESSMENT_REPORT_TEST_DB_CA_FILE,
        upstreamBase: upstreamOptions.baseUrl,
        onIdleError: () => console.error(JSON.stringify({ event: 'report.test_db_idle_error' }))
      });
      reportMode = 'test_db';
    } catch {
      console.error(JSON.stringify({ event: 'report.test_db_not_ready' }));
    }
  } else if (hasLegacyToken) {
    try {
      reportUpstream = createReportUpstream({ ...upstreamOptions, reportToken: legacyToken });
      reportMode = 'jwt';
    } catch (error) {
      console.error(JSON.stringify({ event: 'report.upstream_not_ready', code: error?.code || 'NOT_CONFIGURED' }));
    }
  }
  try {
    tvUpstream = createTvUpstream(upstreamOptions);
  } catch (error) {
    console.error(JSON.stringify({ event: 'tv.upstream_not_ready', code: error?.code || 'NOT_CONFIGURED' }));
  }
}

const wecomCorpId = String(env.WECOM_CORP_ID || '').trim();
const wecomAgentId = String(env.WECOM_REPORT_AGENT_ID || '').trim();
const wecomAppSecret = String(env.WECOM_REPORT_APP_SECRET || '').trim();
const wecomPublicOrigin = String(env.WECOM_PUBLIC_ORIGIN || DEFAULT_WECOM_PUBLIC_ORIGIN).trim();
const hasAnyWecomEnv = Boolean(wecomCorpId || wecomAgentId || wecomAppSecret);
let wecomSso = null;
if (hasAnyWecomEnv && env.WECOM_REPORT_SSO_ENABLED === '1') {
  const candidate = createWecomSso({
    corpId: wecomCorpId,
    agentId: wecomAgentId,
    appSecret: wecomAppSecret,
    secret: String(env.ASSESSMENT_CONSOLE_SECRET || ''),
    publicOrigin: wecomPublicOrigin,
    publicBasePath: '/assessment',
    timeoutMs: Number(env.WECOM_API_TIMEOUT_MS) || 8000
  });
  if (candidate && typeof reportUpstream?.resolveWecomActor === 'function') {
    wecomSso = candidate;
  } else {
    console.error(JSON.stringify({ event: 'wecom.sso_not_ready' }));
  }
}

/*
 * 营销增长中心数据持久化（S7）：
 * - MARKETING_STORE_MODE=auto（默认）：配置了 MARKETING_UPSTREAM_TOKEN 时走 Supabase/PostgREST 最小权限 RPC，
 *   否则使用进程内 store（仅隔离预览/本地开发；重启回种子）；
 * - MARKETING_STORE_MODE=postgrest：强制真实持久化，配置缺失/不合法时失败关闭（营销接口 503，其他模块不受影响）；
 * - MARKETING_STORE_MODE=memory：显式进程内模式（仅隔离预览）。
 * 令牌只经环境变量注入，绝不打印、不入库、不写入前端。
 */
const marketingMode = String(env.MARKETING_STORE_MODE || 'auto').trim().toLowerCase() || 'auto';
const marketingBase = String(env.MARKETING_UPSTREAM_BASE || env.PERFORMANCE_UPSTREAM_BASE || '').trim();
const marketingApiKey = String(env.MARKETING_UPSTREAM_API_KEY || env.PERFORMANCE_UPSTREAM_API_KEY || '').trim();
const marketingToken = String(env.MARKETING_UPSTREAM_TOKEN || '').trim();
let marketingStore = null;
let marketingStoreMode = 'unavailable';
try {
  if (marketingMode === 'memory') {
    marketingStore = createMarketingStore({ now: () => Date.now() });
    marketingStoreMode = 'memory';
  } else if (marketingMode === 'postgrest' || (marketingMode === 'auto' && marketingToken)) {
    if (!marketingBase || !marketingApiKey || !marketingToken) {
      throw new StoreError('NOT_CONFIGURED', '营销数据持久化上游未配置', 503);
    }
    marketingStore = createMarketingPostgrestStore({
      baseUrl: marketingBase,
      apiKey: marketingApiKey,
      token: marketingToken,
      timeoutMs: Number(env.MARKETING_UPSTREAM_TIMEOUT_MS) || 8000,
      // 生产首灌默认不包含合成演示选题/对标/任务/点评（仅保留知识、模板、渠道码、评分配置）；如需演示设 MARKETING_SEED_DEMO=1
      seed: buildMarketingSeed(Date.now(), { includeDemo: env.MARKETING_SEED_DEMO === '1' })
    });
    marketingStoreMode = 'postgrest';
  } else if (marketingMode === 'auto') {
    marketingStore = createMarketingStore({ now: () => Date.now() });
    marketingStoreMode = 'memory';
  } else {
    throw new StoreError('NOT_CONFIGURED', 'MARKETING_STORE_MODE 配置无效', 503);
  }
} catch (error) {
  marketingStore = createUnavailableMarketingStore(error);
  marketingStoreMode = 'unavailable';
  console.error(JSON.stringify({ event: 'marketing.store_not_ready', code: error?.code || 'NOT_CONFIGURED' }));
}

/*
 * 模块 4 · CRM 客户公海数据持久化（M8 失败关闭）：
 * - 默认/auto/postgrest：非预览环境必须显式配齐 CRM_POOL_UPSTREAM_BASE/API_KEY/TOKEN 才启用 PostgREST 最小权限 RPC；
 *   缺任一配置直接不可用（仅客户公海接口 503），绝不静默回落易失内存 store；
 * - memory：仅隔离预览/mock/测试显式设置 CRM_POOL_STORE_MODE=memory（或 CRM_POOL_PREVIEW=true 且未指定 mode）时启用；
 * - CRM_POOL_SYNTHETIC_ONLY 默认开启；CRM_POOL_DIAL_MODE 仅在显式关闭合成试点且设为 tel 时才允许真实拨号策略；
 * - 令牌独立（JWT role=crm_pool_bff），绝不复用营销/总监/经理/参谋令牌；不打印令牌。
 */
const crmPoolConfig = resolveCrmPoolStoreConfig(env);
const crmPoolDialPolicy = resolveCrmPoolDialPolicy(env);
const crmPoolStaffConfig = resolveCrmPoolStaffConfig(env);
let crmPoolStore = null;
let crmPoolStoreMode = 'unavailable';
try {
  if (crmPoolConfig.mode === 'memory') {
    crmPoolStore = createCrmPoolMemoryStore();
    crmPoolStoreMode = 'memory';
    if (!crmPoolConfig.preview || !crmPoolConfig.explicit) {
      console.error(JSON.stringify({ event: 'crm_pool.memory_store_enabled', preview: crmPoolConfig.preview, explicit: crmPoolConfig.explicit }));
    }
  } else if (crmPoolConfig.mode === 'postgrest') {
    crmPoolStore = createCrmPoolPostgrestStore({
      baseUrl: crmPoolConfig.baseUrl,
      apiKey: crmPoolConfig.apiKey,
      token: crmPoolConfig.token,
      timeoutMs: crmPoolConfig.timeoutMs
    });
    crmPoolStoreMode = 'postgrest';
  } else {
    throw new StoreError('NOT_CONFIGURED', '客户公海数据持久化上游未配置', 503);
  }
} catch (error) {
  crmPoolStore = createUnavailableCrmPoolStore(error);
  crmPoolStoreMode = 'unavailable';
  console.error(JSON.stringify({ event: 'crm_pool.store_not_ready', code: error?.code || 'NOT_CONFIGURED', reason: crmPoolConfig.error || '' }));
}

// 抖音收藏同步（手动触发）：桥仅监听腾讯云回环 127.0.0.1:18881（SSH 反向隧道到 Mac mini）；映射按手机号→slot 注入，不打印手机号
const douyinBridgeUrl = String(env.DOUYIN_BRIDGE_URL || '').trim();
const douyinAccountMap = String(env.DOUYIN_ACCOUNT_MAP || '').trim();
const douyinBridge = douyinBridgeUrl
  ? createDouyinBridgeClient({ baseUrl: douyinBridgeUrl, timeoutMs: Number(env.DOUYIN_BRIDGE_TIMEOUT_MS) || DOUYIN_BRIDGE_TIMEOUT_MS })
  : null;
const douyinAccountMapped = parseDouyinAccountMap(douyinAccountMap).size;
// 营销 AI 拆解：经本机 Mac mini AI 桥（默认 127.0.0.1:18883，SSH 反向隧道到 Mac mini）调用既有模型通道；不打印任何密钥
const marketingAiBridgeUrl = String(env.MARKETING_AI_BRIDGE_URL || '').trim();
const marketingAiDisabled = env.MARKETING_AI_DISABLED === 'true';
const marketingAiBridgeToken = String(env.MARKETING_AI_BRIDGE_TOKEN || '').trim();
const marketingAiBridgeTimeoutMs = Math.max(90000, Number(env.MARKETING_AI_BRIDGE_TIMEOUT_MS) || 120000);
// AI 拆解白名单（仅手机号，不入库代码/日志）：张浩/傅岩珂/冯迪/冉梦婷/湛娟等由运维写入 root-only env；未配置时失败关闭
const marketingAiPhones = String(env.MARKETING_AI_PHONES || '').split(',').map((item) => item.trim()).filter(Boolean);
const config = {
  secret: String(env.ASSESSMENT_CONSOLE_SECRET || ''),
  pepper: String(env.WEB_AUTH_PEPPER || ''),
  // 仅保存在服务器环境变量的管理员/经理手机号白名单，绝不入库、绝不写进代码
  adminPhones: String(env.WEB_ADMIN_PHONES || '').split(',').map((item) => item.trim()).filter(Boolean),
  managerPhones: String(env.WEB_MANAGER_PHONES || '').split(',').map((item) => item.trim()).filter(Boolean),
  // 市场部同事白名单与经理部门映射（如 "<经理手机号>=huiji,<经理手机号>=yongxun"，支持 会籍/泳训/通用 别名）
  marketingPhones: String(env.WEB_MARKETING_PHONES || '').split(',').map((item) => item.trim()).filter(Boolean),
  // 任务盯办与团队会议纪要白名单（WEB_TASKS_VIEWER_PHONES）：仅在既有 marketing 角色中额外放行指定市场部负责人，绝不对全部 marketing 放开；仅记录数量，不打印手机号
  tasksViewerPhones: String(env.WEB_TASKS_VIEWER_PHONES || '').split(',').map((item) => item.trim()).filter(Boolean),
  managerDepartments: String(env.WEB_MANAGER_DEPARTMENTS || '').trim(),
  // 客户公海：可信员工部门映射（phone=huiji|yongxun）与可信在职员工目录（JSON 数组）；不填时对应员工/经理按失败关闭处理
  crmStaffDepartments: crmPoolStaffConfig.staffDepartments,
  crmStaffDirectory: crmPoolStaffConfig.staffDirectory,
  crmPoolDialMode: crmPoolDialPolicy.mode,
  crmPoolSyntheticOnly: crmPoolDialPolicy.syntheticOnly,
  staticDir: join(root, 'dist-web'),
  performanceDir: join(root, 'performance'),
  tvDir: join(root, 'tv'),
  reportDir: join(root, 'report'),
  reportUpstream,
  performanceUpstream,
  tasksUpstream,
  managerReportsUpstream,
  advisorUpstream,
  advisorBridgeSecret: String(env.ADVISOR_BRIDGE_HMAC_SECRET || '').trim(),
  tvUpstream,
  wecomSso,
  marketingStore,
  crmPoolStore,
  douyinBridge,
  douyinBridgeUrl,
  douyinAccountMap,
  marketingAiBridgeUrl,
  marketingAiDisabled,
  marketingAiBridgeToken,
  marketingAiBridgeTimeoutMs,
  marketingAiPhones,
  sessionTtlMs: 12 * 60 * 60 * 1000,
  sessionCacheTtlMs: 0,
  tvDeviceCacheTtlMs: 0,
  localPublicMount: true
};

function createStore() {
  if (!config.secret) throw new StoreError('NOT_CONFIGURED', '网页后台未配置会话密钥，请联系运维', 503);
  config.revocations = createSessionRevocations(env.SESSION_REVOCATION_DIR);
  if (gatewayBase && gatewaySecret) return createGatewayStore({ baseUrl: gatewayBase, secret: gatewaySecret });
  if (cloudEnv && cloudSecretId && cloudSecretKey) {
    return createCloudbaseStore({ env: cloudEnv, secretId: cloudSecretId, secretKey: cloudSecretKey, sessionToken: cloudToken, includeTestData });
  }
  throw new StoreError('NOT_CONFIGURED', '网页后台尚未配置数据网关，请联系运维', 503);
}

let store = null;
let initError = null;
try { store = createStore(); }
catch (error) { initError = error; }

try { config.release = JSON.parse(readFileSync(join(config.staticDir, 'release.json'), 'utf8')); }
catch { config.release = null; }

const server = createServer(ownedHandler('operations', createHandler({ store, initError, config })));
server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'console.started', port, store: store ? (gatewayBase ? 'gateway' : 'cloudbase') : 'unavailable', marketingStore: marketingStoreMode, crmPoolStore: crmPoolStoreMode, crmPoolDialMode: crmPoolDialPolicy.mode, crmPoolSyntheticOnly: crmPoolDialPolicy.syntheticOnly, adminWhitelist: config.adminPhones.length, managerWhitelist: config.managerPhones.length, marketingWhitelist: config.marketingPhones.length, tasksViewerWhitelist: config.tasksViewerPhones.length, managerDepartments: String(config.managerDepartments || '').split(',').filter((item) => item.trim()).length, performanceUpstream: Boolean(performanceUpstream), tasksUpstream: Boolean(tasksUpstream), managerReportsUpstream: Boolean(managerReportsUpstream), advisorUpstream: Boolean(advisorUpstream), advisorBridge: Boolean(advisorUpstream && env.ADVISOR_BRIDGE_TOKEN && env.ADVISOR_BRIDGE_HMAC_SECRET), tvUpstream: Boolean(tvUpstream), reportUpstream: Boolean(reportUpstream), reportMode: reportUpstream ? reportMode : 'disabled', wecomSso: Boolean(wecomSso), douyinBridge: Boolean(douyinBridgeUrl), douyinAccounts: douyinAccountMapped, marketingAiBridge: Boolean(!marketingAiDisabled && marketingAiBridgeUrl), marketingAiWhitelist: marketingAiPhones.length }));
});
if (initError) console.error(JSON.stringify({ event: 'console.not_ready', code: initError.code, message: initError.message }));
