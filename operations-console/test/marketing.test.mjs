import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseFansCount, parseLikesCount, evaluateLowFan, screenSamples, computeScoreBreakdown,
  validateScoringConfig, validateTopicPayload, defaultScoringConfig, canActorViewMarketingItem,
  sliceMarketingItems, toCsv, WEIGHT_LABEL, LOW_FAN_LABELS,
  preserveHiddenTemplateReference, stripTemplateReferenceAnnotation, stripTemplateReference,
  normalizeReferenceTitle, decorateTemplateForActor
} from '../src/marketing-core.mjs';
import { TASK_SOURCE_TYPES } from '../src/tasks-core.mjs';
import {
  resolveWebRole, normalizeDepartment, parseManagerDepartments, resolveManagerDepartment,
  canUseMarketingCenter, canEditMarketingLibrary, canAccessSocialMediaConsole, canUsePerformanceBoard, canUseBusinessModules
} from '../src/rbac-core.mjs';
import { createMarketingStore } from '../src/marketing-store.mjs';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { hashPassword } from '../src/auth-core.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'MarketingTest2026';
const NOW_MS = Date.parse('2026-12-23T06:00:00.000Z');
const recentDate = (daysAgo) => new Date(Date.UTC(2026, 11, 23 - daysAgo)).toISOString().slice(0, 10);

function sample(overrides = {}) {
  return { platform: 'douyin', author_fans: 2000, likes: 900, publish_date: recentDate(3), likes_precise: true, ...overrides };
}

/* ============================== 单元测试：RBAC ============================== */

test('marketing 角色解析：白名单/webRole/user.role 均可识别；管理员与经理优先级更高', () => {
  assert.equal(resolveWebRole({ user: { phone: '13800000006' }, marketingPhones: ['13800000006'] }), 'marketing');
  assert.equal(resolveWebRole({ user: { phone: '13800000007' }, auth: { webRole: 'marketing' } }), 'marketing');
  assert.equal(resolveWebRole({ user: { phone: '13800000008', role: 'marketing' } }), 'marketing');
  assert.equal(resolveWebRole({ user: { phone: '13800000006' }, adminPhones: ['13800000006'], marketingPhones: ['13800000006'] }), 'admin');
  assert.equal(resolveWebRole({ user: { phone: '13800000006' }, managerPhones: ['13800000006'], marketingPhones: ['13800000006'] }), 'manager');
  assert.equal(resolveWebRole({ user: { phone: '13800000001', role: 'coach' } }), 'coach');

  const marketing = { id: 'm1', role: 'marketing' };
  const manager = { id: 'g1', role: 'manager', department: 'huiji' };
  const coach = { id: 'c1', role: 'coach' };
  const admin = { id: 'a1', role: 'admin', isAdmin: true };
  assert.equal(canUseMarketingCenter(marketing), true);
  assert.equal(canUseMarketingCenter(manager), true);
  assert.equal(canUseMarketingCenter(admin), true);
  assert.equal(canUseMarketingCenter(coach), false);
  assert.equal(canEditMarketingLibrary(marketing), true);
  assert.equal(canEditMarketingLibrary(manager), false);
  assert.equal(canEditMarketingLibrary(admin), true);
  assert.equal(canAccessSocialMediaConsole(marketing), true);
  assert.equal(canAccessSocialMediaConsole(coach), false);
  assert.equal(canUsePerformanceBoard(marketing), false);
  assert.equal(canUseBusinessModules(marketing), false);
});

test('经理部门映射来自配置，支持手机号与中文别名，未配置默认 general', () => {
  assert.equal(normalizeDepartment('会籍部'), 'huiji');
  assert.equal(normalizeDepartment('泳训'), 'yongxun');
  assert.equal(normalizeDepartment('huiji'), 'huiji');
  assert.equal(normalizeDepartment('unknown'), 'general');
  const map = parseManagerDepartments('13800000004=会籍,13800000005=yongxun');
  assert.equal(resolveManagerDepartment('13800000004', map), 'huiji');
  assert.equal(resolveManagerDepartment('138 0000 0005', map), 'yongxun');
  assert.equal(resolveManagerDepartment('13800000099', map), 'general');
  assert.equal(resolveManagerDepartment('13800000004', { '13800000004': 'huiji' }), 'huiji');
});

/* ============================== 单元测试：低粉高赞硬门禁 ============================== */

test('粉丝/点赞解析：精确数字 vs 约数/区间/缺失', () => {
  assert.deepEqual(parseFansCount(1200), { kind: 'precise', value: 1200 });
  assert.deepEqual(parseFansCount('1,200'), { kind: 'precise', value: 1200 });
  assert.equal(parseFansCount('').kind, 'missing');
  assert.equal(parseFansCount(null).kind, 'missing');
  assert.equal(parseFansCount('未知').kind, 'missing');
  assert.equal(parseFansCount('约1.2万').kind, 'approximate');
  assert.equal(parseFansCount('1.2w').kind, 'approximate');
  assert.equal(parseFansCount('3000-5000').kind, 'approximate');
  assert.equal(parseFansCount('1万+').kind, 'approximate');
  assert.equal(parseLikesCount('1.2万').kind, 'approximate');
  assert.deepEqual(parseLikesCount('860'), { kind: 'precise', value: 860 });
});

test('缺粉丝数永远不判低粉：fans_status=missing + pending_verify（优秀内容候选·粉丝待核）', () => {
  const config = defaultScoringConfig();
  for (const raw of [null, undefined, '', '未知', '待核']) {
    const gate = evaluateLowFan({ authorFans: raw, likes: 5000, publishDate: recentDate(1) }, config, NOW_MS);
    assert.equal(gate.fans_status, 'missing');
    assert.equal(gate.low_fan_status, 'pending_verify');
    assert.equal(gate.low_fan_verified, false);
    assert.equal(gate.low_fan_label, '优秀内容候选·粉丝待核');
    assert.equal(gate.low_fan_ratio, null);
  }
  // 点赞也缺失时仍然只是待核，不会判低粉
  const bothMissing = evaluateLowFan({ authorFans: null, likes: null, publishDate: recentDate(1) }, config, NOW_MS);
  assert.equal(bothMissing.low_fan_status, 'pending_verify');
  assert.equal(bothMissing.low_fan_verified, false);
});

test('约数粉丝跨门槛保留待核：永不判低粉高赞', () => {
  const config = defaultScoringConfig();
  for (const raw of ['约1.5万', '1.2w', '3000-5000', '1万+', '约 8000']) {
    const gate = evaluateLowFan({ authorFans: raw, likes: 8000, publishDate: recentDate(2) }, config, NOW_MS);
    assert.equal(gate.fans_status, 'pending_verify', raw);
    assert.equal(gate.low_fan_status, 'pending_verify', raw);
    assert.equal(gate.low_fan_verified, false, raw);
    assert.equal(gate.is_preferred, false, raw);
  }
  const approxLikes = evaluateLowFan({ authorFans: 2000, likes: '约800', publishDate: recentDate(2) }, config, NOW_MS);
  assert.equal(approxLikes.low_fan_status, 'pending_verify');
  assert.equal(approxLikes.low_fan_verified, false);
});

test('阈值边界、零粉处理、优先关注与近30天窗口', () => {
  const config = defaultScoringConfig();
  const verified = evaluateLowFan({ authorFans: 9999, likes: 500, publishDate: recentDate(30) }, config, NOW_MS);
  assert.equal(verified.low_fan_status, 'low_fan_verified');
  assert.equal(verified.low_fan_verified, true);
  assert.equal(verified.low_fan_label, '已核实低粉高赞');
  assert.equal(verified.is_preferred, false);
  assert.deepEqual(verified.low_fan_reasons, []);

  const preferred = evaluateLowFan({ authorFans: 2999, likes: 500, publishDate: recentDate(1) }, config, NOW_MS);
  assert.equal(preferred.low_fan_verified, true);
  assert.equal(preferred.is_preferred, true);

  const zeroFans = evaluateLowFan({ authorFans: 0, likes: 500, publishDate: recentDate(1) }, config, NOW_MS);
  assert.equal(zeroFans.low_fan_verified, true, '零粉按绝对门槛入选');
  assert.equal(zeroFans.is_zero_fans, true);
  assert.equal(zeroFans.low_fan_ratio, null, '零粉不做除法');

  const tooManyFans = evaluateLowFan({ authorFans: 10000, likes: 5000, publishDate: recentDate(1) }, config, NOW_MS);
  assert.equal(tooManyFans.fans_status, 'verified');
  assert.equal(tooManyFans.low_fan_status, 'not_qualified');
  assert.ok(tooManyFans.low_fan_reasons.includes('fans_above_max'));

  const tooFewLikes = evaluateLowFan({ authorFans: 1000, likes: 499, publishDate: recentDate(1) }, config, NOW_MS);
  assert.equal(tooFewLikes.low_fan_status, 'not_qualified');
  assert.ok(tooFewLikes.low_fan_reasons.includes('likes_below_min'));

  const old = evaluateLowFan({ authorFans: 1000, likes: 900, publishDate: recentDate(31) }, config, NOW_MS);
  assert.equal(old.low_fan_status, 'not_qualified');
  assert.ok(old.low_fan_reasons.includes('outside_window'));

  const noDate = evaluateLowFan({ authorFans: 1000, likes: 900, publishDate: '' }, config, NOW_MS);
  assert.equal(noDate.low_fan_status, 'pending_verify');
  assert.equal(noDate.low_fan_label, '优秀内容候选·日期待核');
});

test('9→8→3 模拟筛选：硬门槛 8 条、核实低粉高赞 3 条，缺粉丝/约数全部待核，同作品按平台 item id 去重', () => {
  const config = defaultScoringConfig();
  const samples = [
    sample({ platform_item_id: 'v1', author_fans: 1200, likes: 860 }),
    sample({ platform_item_id: 'v2', author_fans: 2400, likes: 1500 }),
    sample({ platform_item_id: 'v3', author_fans: 0, likes: 640 }),
    sample({ platform_item_id: 'v4', author_fans: 26000, likes: 1800 }),
    sample({ platform_item_id: 'v5', author_fans: 15000, likes: 990 }),
    sample({ platform_item_id: 'v6', author_fans: null, likes: 3200 }),
    sample({ platform_item_id: 'v7', author_fans: '', likes: 2100 }),
    sample({ platform_item_id: 'v8', author_fans: '约1.5万', likes: 5000 }),
    sample({ platform_item_id: 'v9', author_fans: 2000, likes: 120 })
  ];
  const result = screenSamples(samples, config, NOW_MS);
  assert.equal(result.total, 9);
  assert.equal(result.hardGatePassed, 8, '9 条原始 → 8 条通过点赞/时效硬门槛');
  assert.equal(result.lowFanVerified, 3, '8 条 → 3 条核实低粉高赞');
  assert.equal(result.pendingVerify, 3, '缺粉丝/约数粉丝进入待核');
  assert.equal(result.notQualified, 3);
  assert.equal(result.duplicates, 0);
  const v9 = result.items.find((item) => item.index === 8);
  assert.equal(v9.low_fan_status, 'not_qualified');
  const pending = result.items.filter((item) => item.low_fan_status === 'pending_verify');
  assert.equal(pending.every((item) => item.low_fan_verified === false), true);
  assert.equal(pending.some((item) => item.low_fan_label === LOW_FAN_LABELS.pending_verify), true);

  // 同平台同 item id 去重：重复作品不重复计数，仍保留在明细中
  const withDuplicate = screenSamples([...samples.slice(0, 8), sample({ platform_item_id: 'v1', author_fans: 1300, likes: 900 })], config, NOW_MS);
  assert.equal(withDuplicate.duplicates, 1);
  assert.equal(withDuplicate.lowFanVerified, 3);
  assert.equal(withDuplicate.hardGatePassed, 8);
  assert.equal(withDuplicate.items[8].duplicate, true);
});

test('六维评分默认 25/25/20/15/10/5 并标注圆桌权重待对齐，可配置且校验合计=100', () => {
  const config = defaultScoringConfig();
  assert.deepEqual(config.weights, { replicability: 25, businessRelevance: 25, leadValue: 20, contentPerformance: 15, productionEase: 10, timeliness: 5 });
  assert.equal(config.weightLabel, WEIGHT_LABEL);
  assert.match(config.weightLabel, /圆桌权重·待与原ICE口径对齐/);
  const { total, breakdown } = computeScoreBreakdown({ replicability: 100, businessRelevance: 80, leadValue: 60, contentPerformance: 40, productionEase: 20, timeliness: 0 }, config);
  assert.equal(breakdown.weightLabel, WEIGHT_LABEL);
  assert.equal(total, 25 + 20 + 12 + 6 + 2 + 0);
  assert.equal(breakdown.dimensions.length, 6);

  assert.throws(() => validateScoringConfig({ weights: { replicability: 50 } }, config), { status: 400, field: 'weights' });
  assert.throws(() => validateScoringConfig({ thresholds: { fansPreferredMax: 20000 } }, config), { status: 400 });
  assert.throws(() => validateScoringConfig({ thresholds: { likesMin: -1 } }, config), { status: 400 });
  assert.throws(() => computeScoreBreakdown({ replicability: 101 }, config), { status: 400, field: 'scores.replicability' });

  const next = validateScoringConfig({
    thresholds: { likesMin: 1000, fansMax: 8000 },
    weights: { replicability: 30, businessRelevance: 20, leadValue: 20, contentPerformance: 15, productionEase: 10, timeliness: 5 }
  }, config, { id: 'u_admin' }, NOW_MS);
  assert.equal(next.thresholds.likesMin, 1000);
  assert.equal(next.thresholds.fansMax, 8000);
  assert.equal(next.weights.replicability, 30);
  const boundary = evaluateLowFan({ authorFans: 7000, likes: 800, publishDate: recentDate(1) }, next, NOW_MS);
  assert.equal(boundary.low_fan_status, 'not_qualified', '修改阈值后点赞 800 < 1000 不达标');
});

test('选题校验：计数必须可追溯（source_url / captured_by / captured_at），任务来源白名单含 marketing', () => {
  assert.equal(TASK_SOURCE_TYPES.includes('marketing'), true);
  const config = defaultScoringConfig();
  assert.throws(() => validateTopicPayload({ title: '缺链接', likes: 800 }, { actor: { id: 'u1', name: '甲' }, scoringConfig: config, nowMs: NOW_MS }), { status: 400, field: 'source_url' });
  assert.throws(() => validateTopicPayload({ title: '采集缺链接', source_type: 'collection' }, { actor: { id: 'u1' }, scoringConfig: config, nowMs: NOW_MS }), { status: 400, field: 'source_url' });
  const topic = validateTopicPayload({
    title: '合法选题', source_type: 'collection', source_url: 'https://example.com/v/1', platform: 'douyin', platform_item_id: 'v1',
    author_fans: 1500, likes: 800, publish_date: recentDate(1), liked: 1, captured_by: 'spoofed', captured_at: '2026-12-22T10:00:00.000Z'
  }, { actor: { id: 'demo_marketing', name: '市场部' }, scoringConfig: config, nowMs: NOW_MS });
  assert.equal(topic.captured_by, 'demo_marketing', '采集人由服务端身份注入，忽略伪造字段');
  assert.equal(topic.captured_by_name, '市场部');
  assert.equal(topic.captured_at, '2026-12-22T10:00:00.000Z');
  assert.equal(topic.score_total, 0);
  assert.equal(sliceMarketingItems({ role: 'manager', department: 'huiji' }, [{ business_line: 'huiji' }, { business_line: 'yongxun' }, { business_line: 'general' }]).length, 2);
  assert.equal(canActorViewMarketingItem({ role: 'coach' }, { business_line: 'general' }), false);
  assert.equal(toCsv('topics', [{ title: 'a,b', likes: 1 }]).startsWith('\uFEFF'), true);
});

/* ============================== API / RBAC 集成测试 ============================== */

function buildSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

async function startServer({ withAuthSeed = true, configOverrides = {} } = {}) {
  const store = createMemoryStore(withAuthSeed ? buildSeed() : demoSeed());
  const handler = createHandler({
    store,
    config: {
      secret: 'test-marketing-secret',
      pepper: '',
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      marketingPhones: ['13800000006'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      ...configOverrides
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, store, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function loginClient(base, phone, password) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password })
  });
  const loginJson = await loginRes.json().catch(() => ({}));
  assert.equal(loginRes.status, 200, `login ${phone}: ${JSON.stringify(loginJson)}`);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    user: loginJson.data?.user,
    async request(path, { method = 'GET', body, raw = false } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text, raw };
    }
  };
}

test('营销中心权限：未登录 401；教练访问页面与全部营销接口 403；marketing 可访问营销页与麦田发布台但被业绩/学员/教练/体测接口拒绝', async () => {
  const srv = await startServer();
  try {
    for (const [method, path] of [
      ['GET', '/marketing'], ['GET', '/assessment/marketing'], ['GET', '/api/marketing/bootstrap'],
      ['POST', '/api/marketing/topics'], ['GET', '/api/marketing/export?resource=topics&format=csv'],
      ['GET', '/api/marketing/tasks'], ['GET', '/social-media']
    ]) {
      const res = await fetch(`${srv.base}${path}`, { method });
      assert.equal(res.status, 401, `${method} ${path} 未登录应 401`);
    }

    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);
    for (const [method, path, body] of [
      ['GET', '/marketing'], ['GET', '/assessment/marketing'],
      ['GET', '/api/marketing/bootstrap'], ['GET', '/api/marketing/overview'], ['GET', '/api/marketing/topics'],
      ['POST', '/api/marketing/topics', { title: '越权', source_url: 'https://example.com/x' }],
      ['GET', '/api/marketing/benchmarks'], ['GET', '/api/marketing/templates'], ['GET', '/api/marketing/knowledge'],
      ['GET', '/api/marketing/tasks'], ['POST', '/api/marketing/comments', { target_type: 'topic', target_id: 'mt_seed_1', body: '越权点评' }],
      ['GET', '/api/marketing/export?resource=all&format=json'], ['GET', '/api/marketing/export?resource=topics&format=csv'],
      ['GET', '/api/marketing/scoring-config'],
      ['GET', '/social-media'], ['GET', '/performance'], ['GET', '/tasks'], ['GET', '/api/tasks'], ['GET', '/api/performance/snapshot'],
      ['GET', '/api/manager-reports/overview'], ['GET', '/api/hub/admin/coaches'], ['GET', '/api/tv/devices'], ['GET', '/api/tv/snapshot']
    ]) {
      const res = await coach.request(path, { method, body });
      assert.equal(res.status, 403, `教练访问 ${method} ${path} 应 403`);
    }

    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    assert.equal(marketing.user.role, 'marketing');
    assert.equal(marketing.user.isMarketing, true);

    // 营销页与麦田发布台可访问；麦田保留 iframe CSP 与手机端引导卡逻辑
    const marketingShell = await marketing.request('/marketing');
    assert.equal(marketingShell.status, 200);
    assert.match(marketingShell.text, /<div id="root">/);
    const marketingShellAlias = await marketing.request('/assessment/marketing');
    assert.equal(marketingShellAlias.status, 200);
    const social = await marketing.request('/social-media');
    assert.equal(social.status, 200);
    assert.match(social.headers.get('content-security-policy') || '', /frame-src 'self' http:\/\/127\.0\.0\.1:8787/);
    assert.match(social.headers.get('content-security-policy') || '', /connect-src 'self' http:\/\/127\.0\.0\.1:8787/);

    // marketing 不可访问业绩/学员/教练/体测/原任务盯办/经理日报
    for (const path of [
      '/performance', '/tasks', '/tv-control', '/manager-reports', '/overview', '/students', '/coaches',
      '/api/performance/snapshot', '/api/tasks', '/api/manager-reports/overview', '/api/hub/overview', '/api/hub/students',
      '/api/hub/admin/coaches', '/api/assessment/bootstrap', '/api/tv/snapshot'
    ]) {
      const res = await marketing.request(path);
      assert.equal(res.status, 403, `marketing 访问 ${path} 应 403`);
    }

    const bootstrap = await marketing.request('/api/marketing/bootstrap');
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.body.data.actor.role, 'marketing');
    assert.equal(bootstrap.body.data.actor.canEdit, true);
    assert.equal(bootstrap.body.data.config.weightLabel, WEIGHT_LABEL);
    assert.ok(bootstrap.body.data.topics.length >= 3);
    assert.ok(bootstrap.body.data.templates.length >= 4);
    assert.ok(bootstrap.body.data.knowledge.length >= 8);
    assert.deepEqual(bootstrap.body.data.channels.map((item) => item.code).sort(), ['DT-01', 'DY-HJ01', 'GZH-01', 'PYQ-01', 'XHS-ET01', 'ZJS-01']);
    assert.equal(bootstrap.body.data.knowledge.some((item) => item.category === '四赛道'), true);
  } finally { await srv.close(); }
});

test('营销中心：market 可编辑全库、缺粉丝待核、证据字段服务端注入、同作品去重保留历史、统计/配置权限', async () => {
  const srv = await startServer();
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);

    // 缺粉丝 → 待核（永不判低粉），证据字段由服务端注入
    const pendingRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: {
        title: '缺粉丝样本：第一次去游泳馆', source_type: 'collection', platform: 'xhs', platform_item_id: 'xhs-9001',
        source_url: 'https://example.com/xhs/9001', author_name: '合成作者', likes: 3200, publish_date: recentDate(1),
        business_line: 'yongxun', captured_by: 'spoofed_admin', captured_at: '2026-12-22T08:00:00.000Z', evidence_note: '合成测试样本'
      }
    });
    assert.equal(pendingRes.status, 200);
    const pending = pendingRes.body.data.topic;
    assert.equal(pending.fans_status, 'missing');
    assert.equal(pending.low_fan_status, 'pending_verify');
    assert.equal(pending.low_fan_verified, false);
    assert.equal(pending.low_fan_label, '优秀内容候选·粉丝待核');
    assert.equal(pending.captured_by, 'demo_marketing');
    assert.equal(pending.captured_by_name, '市场部示例');
    assert.equal(pending.captured_at, '2026-12-22T08:00:00.000Z');
    assert.equal(pending.evidence_note, '合成测试样本');
    assert.equal(pending.source_url, 'https://example.com/xhs/9001');

    // 约数跨门槛 → 待核
    const approxRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '约数粉丝样本', source_type: 'collection', source_url: 'https://example.com/xhs/9002', platform: 'xhs', platform_item_id: 'xhs-9002', author_fans: '约1.5万', likes: 6000, publish_date: recentDate(2) }
    });
    assert.equal(approxRes.status, 200);
    assert.equal(approxRes.body.data.topic.low_fan_status, 'pending_verify');
    assert.equal(approxRes.body.data.topic.low_fan_verified, false);

    // 精确低粉高赞（优先后选）：
    const verifiedRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '已核实低粉高赞样本', source_type: 'collection', source_url: 'https://example.com/dy/9003', platform: 'douyin', platform_item_id: 'dy-9003', author_fans: 1800, likes: 900, publish_date: recentDate(3), business_line: 'huiji', scores: { replicability: 90, businessRelevance: 80, leadValue: 80, contentPerformance: 70, productionEase: 80, timeliness: 90 } }
    });
    assert.equal(verifiedRes.status, 200);
    const verified = verifiedRes.body.data.topic;
    assert.equal(verified.low_fan_status, 'low_fan_verified');
    assert.equal(verified.low_fan_verified, true);
    assert.equal(verified.is_preferred, true);
    assert.equal(verified.low_fan_ratio, 0.5);
    assert.equal(verified.score_breakdown.weightLabel, WEIGHT_LABEL);
    assert.ok(verified.score_total > 0);
    assert.equal(verifiedRes.body.data.deduped, false);

    // 计数缺来源链接 → 400
    const noUrl = await marketing.request('/api/marketing/topics', {
      method: 'POST', body: { title: '缺链接', likes: 800, author_fans: 1000 }
    });
    assert.equal(noUrl.status, 400);
    assert.equal(noUrl.body.field, 'source_url');

    // 同作品按平台 item id 去重：保留最新计数 + 历史
    const dupRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '低粉高赞样本（复采）', source_type: 'collection', source_url: 'https://example.com/dy/9003', platform: 'douyin', platform_item_id: 'dy-9003', author_fans: 2200, likes: 1500, publish_date: recentDate(3), evidence_note: '复采更新' }
    });
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.body.data.deduped, true);
    assert.equal(dupRes.body.data.topic.id, verified.id);
    assert.equal(dupRes.body.data.topic.likes, 1500);
    assert.equal(dupRes.body.data.topic.author_fans, 2200);
    assert.equal(dupRes.body.data.topic.count_history.length, 1);
    assert.equal(dupRes.body.data.topic.count_history[0].likes, 900);
    const listAfter = await marketing.request('/api/marketing/topics');
    assert.equal(listAfter.body.data.items.filter((item) => item.platform_item_id === 'dy-9003').length, 1);

    // 编辑选题：修改状态与评分；把计数改为缺失后立即回到待核
    const patched = await marketing.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}`, {
      method: 'PATCH', body: { status: 'selected', notes: '拆解要点' }
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.data.topic.status, 'selected');
    assert.equal(patched.body.data.topic.captured_by, 'demo_marketing');
    const clearedFans = await marketing.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}`, {
      method: 'PATCH', body: { author_fans: null }
    });
    assert.equal(clearedFans.status, 200);
    assert.equal(clearedFans.body.data.topic.low_fan_status, 'pending_verify');
    assert.equal(clearedFans.body.data.topic.low_fan_verified, false);

    // 对标账号：缺粉丝标待核；模板、业务知识可编辑
    const bench = await marketing.request('/api/marketing/benchmarks', {
      method: 'POST', body: { platform: 'douyin', account_name: '合成对标号', url: 'https://example.com/account/x', business_line: 'yongxun', category: '亲子泳训' }
    });
    assert.equal(bench.status, 200);
    assert.equal(bench.body.data.benchmark.followers_status, 'missing');
    assert.equal(bench.body.data.benchmark.followers_label, '粉丝待核');
    const benchVerified = await marketing.request('/api/marketing/benchmarks', {
      method: 'POST', body: { platform: 'xhs', account_name: '合成对标号2', url: 'https://example.com/account/y', followers: 4200, business_line: 'huiji' }
    });
    assert.equal(benchVerified.body.data.benchmark.followers_status, 'verified');

    const template = await marketing.request('/api/marketing/templates', {
      method: 'POST', body: { name: '测试模板', platform: 'douyin', format: '口播', business_line: 'general', structure: { gold3s: '开场' }, body_md: '正文' }
    });
    assert.equal(template.status, 200);
    const templatePatch = await marketing.request(`/api/marketing/templates/${encodeURIComponent(template.body.data.template.id)}`, {
      method: 'PATCH', body: { body_md: '更新正文', structure: { gold3s: '新开场', cta: '评论区留言' } }
    });
    assert.equal(templatePatch.status, 200);
    assert.equal(templatePatch.body.data.template.body_md, '更新正文');

    const knowledge = await marketing.request('/api/marketing/knowledge', {
      method: 'POST', body: { category: '常见问题', title: '孩子怕水怎么办', content: '先适应水性，不强迫下水。', business_line: 'yongxun', source: '手工脱敏录入' }
    });
    assert.equal(knowledge.status, 200);
    assert.equal(knowledge.body.data.knowledge.updated_by, '市场部示例');

    // 营销同事不可改评分/渠道配置（仅总监）
    assert.equal((await marketing.request('/api/marketing/scoring-config', { method: 'PATCH', body: { thresholds: { likesMin: 600 } } })).status, 403);
    assert.equal((await marketing.request('/api/marketing/channels', { method: 'POST', body: { code: 'NEW-01', campaign: '新增', department: 'general' } })).status, 403);
    // 营销同事不可代替经理提交或总监验收
    const seedTaskId = '9f1c3e2a-7b4d-4c5e-8a6f-000000000102';
    assert.equal((await marketing.request(`/api/marketing/tasks/${seedTaskId}/submit`, { method: 'POST', body: { submitNote: '已完成拍摄', evidence: '飞书链接' } })).status, 403);
    assert.equal((await marketing.request(`/api/marketing/tasks/${seedTaskId}/review`, { method: 'POST', body: { decision: 'approve', reviewNote: '' } })).status, 403);
  } finally { await srv.close(); }
});

test('经理按本部门切片与点评：只读本部门+通用，不可改公共库/跨部门点评，经理提交→总监验收沿用任务盯办规则', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const huiji = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const yongxun = await loginClient(srv.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);

    assert.equal(huiji.user.role, 'manager');
    assert.equal(huiji.user.department, 'huiji');
    assert.equal(huiji.user.departmentLabel, '会籍部');
    assert.equal(yongxun.user.department, 'yongxun');

    // 种子：mt_seed_1=yongxun, mt_seed_2=general, mt_seed_3=huiji
    const huijiBoot = await huiji.request('/api/marketing/bootstrap');
    assert.equal(huijiBoot.status, 200);
    const huijiTopicIds = huijiBoot.body.data.topics.map((item) => item.id);
    assert.equal(huijiTopicIds.includes('mt_seed_1'), false, '会籍经理看不到泳训选题');
    assert.equal(huijiTopicIds.includes('mt_seed_2'), true, '会籍经理可见通用选题');
    assert.equal(huijiTopicIds.includes('mt_seed_3'), true, '会籍经理可见会籍选题');
    assert.equal(huijiBoot.body.data.actor.canEdit, false);
    assert.equal(huijiBoot.body.data.tasks.every((task) => task.department === 'huiji' || task.department === 'general'), true);
    assert.equal(huijiBoot.body.data.comments.some((comment) => comment.target_id === 'mt_seed_1'), false, '会籍经理看不到泳训选题下的点评');
    assert.equal(huijiBoot.body.data.benchmarks.every((item) => item.business_line === 'huiji' || item.business_line === 'general'), true);
    assert.equal(huijiBoot.body.data.knowledge.every((item) => item.business_line === 'general' || item.business_line === 'huiji'), true);

    const yongxunBoot = await yongxun.request('/api/marketing/bootstrap');
    const yongxunTopicIds = yongxunBoot.body.data.topics.map((item) => item.id);
    assert.equal(yongxunTopicIds.includes('mt_seed_1'), true);
    assert.equal(yongxunTopicIds.includes('mt_seed_2'), true);
    assert.equal(yongxunTopicIds.includes('mt_seed_3'), false, '泳训经理看不到会籍选题');
    assert.equal(yongxunBoot.body.data.comments.some((comment) => comment.target_id === 'mt_seed_1'), true);
    assert.equal(yongxunBoot.body.data.tasks.length, 1);
    assert.equal(yongxunBoot.body.data.tasks[0].department, 'yongxun');

    // 跨部门与写公共库一律 403
    for (const [method, path, body] of [
      ['POST', '/api/marketing/topics', { title: '经理越权新建', source_url: 'https://example.com/x' }],
      ['PATCH', '/api/marketing/topics/mt_seed_1', { status: 'selected' }],
      ['POST', '/api/marketing/topics', { title: '跨部门改', source_url: 'https://example.com/x' }],
      ['PATCH', '/api/marketing/tasks/9f1c3e2a-7b4d-4c5e-8a6f-000000000102', { action: 'update', title: '越权' }],
      ['POST', '/api/marketing/tasks', { title: '经理越权建任务', status: 'open', department: 'huiji' }],
      ['POST', '/api/marketing/comments', { target_type: 'topic', target_id: 'mt_seed_1', body: '跨部门点评' }],
      ['POST', '/api/marketing/comments', { target_type: 'task', target_id: '9f1c3e2a-7b4d-4c5e-8a6f-000000000102', body: '跨部门任务点评' }],
      ['POST', '/api/marketing/tasks/9f1c3e2a-7b4d-4c5e-8a6f-000000000102/submit', { submitNote: '越权提交', evidence: '凭据' }],
      ['POST', '/api/marketing/benchmarks', { platform: 'douyin', account_name: '越权', url: 'https://example.com/x' }],
      ['POST', '/api/marketing/templates', { name: '越权模板' }],
      ['POST', '/api/marketing/knowledge', { category: '产品', title: '越权', content: '越权' }],
      ['PATCH', '/api/marketing/scoring-config', { thresholds: { likesMin: 600 } }],
      ['POST', '/api/marketing/channels', { code: 'X1', campaign: '越权' }],
      ['GET', '/api/marketing/comments?target_type=topic&target_id=mt_seed_1']
    ]) {
      const res = await huiji.request(path, { method, body });
      assert.equal(res.status, 403, `会籍经理 ${method} ${path} 应 403，实际 ${res.status}`);
    }

    // 经理可点评本部门与通用选题，department 由服务端注入，跨部门经理不可见
    const huijiComment = await huiji.request('/api/marketing/comments', {
      method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_3', body: '会籍角度：强调到店体验流程', department: 'yongxun', author_id: 'spoofed' }
    });
    assert.equal(huijiComment.status, 200);
    assert.equal(huijiComment.body.data.comment.department, 'huiji');
    assert.equal(huijiComment.body.data.comment.author_id, 'demo_manager');
    assert.equal(huijiComment.body.data.comment.author_role, 'manager');
    const generalComment = await huiji.request('/api/marketing/comments', {
      method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_2', body: '通用选题会籍也可参考' }
    });
    assert.equal(generalComment.status, 200);
    assert.equal(generalComment.body.data.comment.department, 'huiji');
    const yongxunComments = await yongxun.request('/api/marketing/comments');
    assert.equal(yongxunComments.body.data.items.some((item) => item.id === huijiComment.body.data.comment.id), false);
    const marketingComments = await marketing.request('/api/marketing/comments');
    assert.equal(marketingComments.body.data.items.some((item) => item.id === huijiComment.body.data.comment.id), true);

    // 经理提交本部门宣传任务 → 待验收；总监退回必填原因；再次提交并通过 → 完成
    const taskId = '9f1c3e2a-7b4d-4c5e-8a6f-000000000101';
    assert.equal((await huiji.request(`/api/marketing/tasks/${taskId}/submit`, { method: 'POST', body: { submitNote: '完成拍摄', evidence: '素材链接' } })).status, 200);
    const afterSubmit = await huiji.request('/api/marketing/tasks');
    const submittedTask = afterSubmit.body.data.items.find((item) => item.id === taskId);
    assert.equal(submittedTask.status, 'pending_review');
    assert.equal(submittedTask.submitted_by, 'demo_manager');
    assert.equal(submittedTask.submit_note, '完成拍摄');
    assert.equal((await marketing.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'approve', reviewNote: '' } })).status, 403);
    const rejectNoNote = await admin.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'reject', reviewNote: '' } });
    assert.equal(rejectNoNote.status, 400);
    const rejected = await admin.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'reject', reviewNote: '开头3秒不够聚焦，请补充水质公示镜头' } });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.data.task.status, 'open');
    assert.equal(rejected.body.data.task.review_note, '开头3秒不够聚焦，请补充水质公示镜头');
    assert.equal((await huiji.request(`/api/marketing/tasks/${taskId}/submit`, { method: 'POST', body: { submitNote: '已补拍水质公示', evidence: '新素材链接' } })).status, 200);
    const approved = await admin.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'approve', reviewNote: '通过' } });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.data.task.status, 'done');
    assert.ok(approved.body.data.task.closed_at);

    const crossDeptTask = await admin.request('/api/marketing/tasks', {
      method: 'POST', body: { title: '合成跨部门关联', status: 'open', department: 'huiji', topic_id: 'mt_seed_1' }
    });
    assert.equal(crossDeptTask.status, 400);

    // 总监可新建/派发/验收/关闭/配置；宣传任务来源类型为 marketing
    const created = await admin.request('/api/marketing/tasks', {
      method: 'POST', body: { title: '总监派发任务', detail: '验证状态机', status: 'open', department: 'yongxun', due_date: '2026-12-30', topic_id: 'mt_seed_1', template_id: 'ml_seed_douyin_oral', channel_code: 'XHS-ET01' }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.data.task.source_type, 'marketing');
    assert.equal(created.body.data.task.status, 'open');
    assert.equal(created.body.data.task.topic_title.includes('怕水'), true);
    const draft = await marketing.request('/api/marketing/tasks', {
      method: 'POST', body: { title: '市场部草稿任务', status: 'draft', department: 'huiji', due_date: '2026-12-31' }
    });
    assert.equal(draft.body.data.task.status, 'draft');
    const published = await marketing.request(`/api/marketing/tasks/${draft.body.data.task.id}`, { method: 'PATCH', body: { action: 'publish' } });
    assert.equal(published.body.data.task.status, 'open');
    const closed = await admin.request(`/api/marketing/tasks/${draft.body.data.task.id}`, { method: 'PATCH', body: { action: 'close' } });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.data.task.status, 'done');

    // 非法渠道码/不存在的关联对象被拒绝
    assert.equal((await marketing.request('/api/marketing/tasks', { method: 'POST', body: { title: '无效渠道', status: 'open', department: 'huiji', channel_code: 'NOPE-01' } })).status, 400);
  } finally { await srv.close(); }
});

test('导出：CSV/JSON 按角色切片，经理导出不含其他部门；全部导出仅 JSON；教练 403', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const huiji = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const yongxun = await loginClient(srv.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);

    const mCsv = await marketing.request('/api/marketing/export?resource=topics&format=csv');
    assert.equal(mCsv.status, 200);
    assert.match(mCsv.headers.get('content-type') || '', /text\/csv/);
    assert.match(mCsv.headers.get('content-disposition') || '', /attachment/);
    assert.match(mCsv.text, /^﻿?编号,标题/);
    assert.match(mCsv.text, /孩子第一次下水怕水/);
    assert.match(mCsv.text, /第一次去游泳馆/);
    assert.match(mCsv.text, /成人减脂游泳计划/);
    assert.match(mCsv.text, /已核实低粉高赞/);
    assert.match(mCsv.text, /优秀内容候选·粉丝待核/);

    const huijiCsv = await huiji.request('/api/marketing/export?resource=topics&format=csv');
    assert.equal(huijiCsv.status, 200);
    assert.equal(huijiCsv.text.includes('孩子第一次下水怕水'), false, '会籍经理导出不得含泳训部门选题');
    assert.equal(huijiCsv.text.includes('第一次去游泳馆'), true, '包含通用选题');
    assert.equal(huijiCsv.text.includes('成人减脂游泳计划'), true, '包含本部门选题');

    const yongxCsv = await yongxun.request('/api/marketing/export?resource=topics&format=csv');
    assert.equal(yongxCsv.text.includes('孩子第一次下水怕水'), true);
    assert.equal(yongxCsv.text.includes('成人减脂游泳计划'), false);

    const huijiTasksCsv = await huiji.request('/api/marketing/export?resource=tasks&format=csv');
    assert.equal(huijiTasksCsv.text.includes('会籍获客短视频'), true);
    assert.equal(huijiTasksCsv.text.includes('泳训部口播'), false);

    const adminAll = await admin.request('/api/marketing/export?resource=all&format=json');
    assert.equal(adminAll.status, 200);
    assert.match(adminAll.headers.get('content-type') || '', /application\/json/);
    const bundle = JSON.parse(adminAll.text);
    assert.equal(bundle.exported_by.role, 'admin');
    assert.equal(bundle.topics.some((item) => item.id === 'mt_seed_1'), true);
    assert.equal(bundle.topics.some((item) => item.id === 'mt_seed_3'), true);
    assert.equal(Array.isArray(bundle.channels), true);
    assert.equal(bundle.channels.length, 6);
    assert.ok(bundle.scoring_config.thresholds.fansMax === 10000);

    const huijiJson = await huiji.request('/api/marketing/export?resource=topics&format=json');
    const huijiBundle = JSON.parse(huijiJson.text);
    assert.equal(huijiBundle.items.some((item) => item.id === 'mt_seed_1'), false);
    assert.equal(huijiBundle.items.some((item) => item.id === 'mt_seed_2'), true);

    assert.equal((await admin.request('/api/marketing/export?resource=all&format=csv')).status, 400);
    assert.equal((await admin.request('/api/marketing/export?resource=unknown&format=csv')).status, 400);
    assert.equal((await admin.request('/api/marketing/export?resource=topics&format=xml')).status, 400);

    for (const resource of ['benchmarks', 'templates', 'tasks', 'knowledge', 'comments', 'channels']) {
      const res = await admin.request(`/api/marketing/export?resource=${resource}&format=csv`);
      assert.equal(res.status, 200, resource);
      assert.match(res.text, /\r\n/, resource);
    }
  } finally { await srv.close(); }
});

test('评分阈值/渠道码/权重管理员可配：修改后门禁即时生效；市场部同事首改密门禁与强制改密', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);

    const badConfig = await admin.request('/api/marketing/scoring-config', { method: 'PATCH', body: { weights: { replicability: 40 } } });
    assert.equal(badConfig.status, 400);
    assert.equal(badConfig.body.field, 'weights');

    const configRes = await admin.request('/api/marketing/scoring-config', {
      method: 'PATCH',
      body: { thresholds: { likesMin: 1000, fansMax: 8000, fansPreferredMax: 2000, withinDays: 14 }, weights: { replicability: 30, businessRelevance: 20, leadValue: 20, contentPerformance: 15, productionEase: 10, timeliness: 5 }, weightLabel: '圆桌权重·待与原ICE口径对齐（已调整）' }
    });
    assert.equal(configRes.status, 200);
    assert.equal(configRes.body.data.config.thresholds.likesMin, 1000);
    assert.equal(configRes.body.data.config.weights.replicability, 30);
    assert.equal(configRes.body.data.config.updatedBy, 'demo_admin');

    const below = await marketing.request('/api/marketing/topics', {
      method: 'POST', body: { title: '800赞未达新阈值', source_type: 'collection', source_url: 'https://example.com/dy/9100', platform: 'douyin', platform_item_id: 'dy-9100', author_fans: 1500, likes: 800, publish_date: recentDate(1) }
    });
    assert.equal(below.status, 200);
    assert.equal(below.body.data.topic.low_fan_status, 'not_qualified');
    assert.ok(below.body.data.topic.low_fan_reasons.includes('likes_below_min'));
    const above = await marketing.request('/api/marketing/topics', {
      method: 'POST', body: { title: '1200赞达到新阈值', source_type: 'collection', source_url: 'https://example.com/dy/9101', platform: 'douyin', platform_item_id: 'dy-9101', author_fans: 1500, likes: 1200, publish_date: recentDate(1) }
    });
    assert.equal(above.body.data.topic.low_fan_status, 'low_fan_verified');
    assert.equal(above.body.data.topic.is_preferred, true);
    const oldWindow = await marketing.request('/api/marketing/topics', {
      method: 'POST', body: { title: '超过14天窗口', source_type: 'collection', source_url: 'https://example.com/dy/9102', platform: 'douyin', platform_item_id: 'dy-9102', author_fans: 1500, likes: 1200, publish_date: recentDate(15) }
    });
    assert.equal(oldWindow.body.data.topic.low_fan_status, 'not_qualified');
    assert.equal(oldWindow.body.data.topic.low_fan_reasons.includes('outside_window'), true);

    // 管理员维护渠道码
    const ch = await admin.request('/api/marketing/channels', { method: 'POST', body: { code: 'DY-HJ02', campaign: '抖音 · 会籍二店', platform: 'douyin', department: 'huiji', notes: '合成测试渠道' } });
    assert.equal(ch.status, 200);
    assert.equal(ch.body.data.channel.code, 'DY-HJ02');
    assert.equal((await admin.request('/api/marketing/channels', { method: 'POST', body: { code: 'DY-HJ02', campaign: '重复' } })).status, 409);
    const chPatch = await admin.request('/api/marketing/channels/DY-HJ02', { method: 'PATCH', body: { active: false, campaign: '已停用活动' } });
    assert.equal(chPatch.status, 200);
    assert.equal(chPatch.body.data.channel.active, false);
    assert.equal((await marketing.request('/api/marketing/channels/DY-HJ02', { method: 'PATCH', body: { active: true } })).status, 403);
  } finally { await srv.close(); }

  // 市场部同事默认初始密码：首次登录必须先改密才能使用营销中心/麦田发布台
  const fresh = await startServer({ withAuthSeed: false });
  try {
    const res = await fetch(`${fresh.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: DEMO_ACCOUNTS.marketing.phone, password: DEMO_ACCOUNTS.marketing.password })
    });
    assert.equal(res.status, 200);
    const loginJson = await res.json();
    assert.equal(loginJson.data.user.role, 'marketing');
    assert.equal(loginJson.data.user.isDefaultPassword, true);
    let cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    const call = async (path, method = 'GET', body) => {
      const response = await fetch(`${fresh.base}${path}`, {
        method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    };
    const blocked = await call('/api/marketing/bootstrap');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');
    assert.equal((await call('/social-media')).status, 403);
    const changed = await fetch(`${fresh.base}/api/auth/change-password`, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: DEMO_ACCOUNTS.marketing.password, newPassword: 'MarketingNew2026' })
    });
    assert.equal(changed.status, 200);
    const nextCookie = changed.headers.get('set-cookie') || '';
    cookie = nextCookie.split(';')[0];
    assert.equal((await call('/api/marketing/bootstrap')).status, 200);
    assert.equal((await call('/social-media')).status, 200);
  } finally { await fresh.close(); }
});

test('存量跨部门任务的关联和派生标题在经理所有读取入口均裁剪', async () => {
  const marketingStore = createMarketingStore({ now: () => NOW_MS });
  const id = 'legacy-cross-department-task';
  const topic = await marketingStore.getTopic('mt_seed_1');
  const template = await marketingStore.getTemplate('ml_seed_douyin_storyboard');
  assert.equal(topic.business_line, 'yongxun');
  assert.equal(template.business_line, 'yongxun');
  await marketingStore.createTask({
    id, department: 'huiji', status: 'open', title: topic.title, detail: template.name,
    source_title: topic.title, topic_id: topic.id, template_id: template.id
  });
  const srv = await startServer({ configOverrides: { marketingStore } });
  try {
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    for (const path of ['/api/marketing/tasks', '/api/marketing/bootstrap', '/api/marketing/overview',
      '/api/marketing/export?resource=tasks&format=json', '/api/marketing/export?resource=tasks&format=csv']) {
      const response = await manager.request(path);
      assert.equal(response.status, 200, path);
      for (const value of [topic.id, topic.title, template.id, template.name]) {
        assert.equal(response.text.includes(value), false, path);
      }
    }
    const taskList = await manager.request('/api/marketing/tasks');
    const task = taskList.body.data.items.find((item) => item.id === id);
    assert.equal(task.topic_id, null);
    assert.equal(task.template_id, null);
    assert.equal(task.title, '宣传任务');
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const adminTasks = await admin.request('/api/marketing/tasks');
    assert.equal(adminTasks.body.data.items.find((item) => item.id === id).template_name, template.name);
  } finally {
    await srv.close();
  }
});

test('R6-02 preserveHiddenTemplateReference：隐藏参考元数据与未修改正文保留、实质改正文保存新正文、有查看权不干预', () => {
  const owner = { id: 'demo_marketing', role: 'marketing' };
  const peer = { id: 'demo_marketing_b', role: 'marketing' };
  const admin = { id: 'demo_admin', role: 'admin', isAdmin: true };
  const refId = 'ml_r6_unit_ref';
  const refTitle = 'R6 单元私有参考标题';
  const refTemplate = {
    id: refId, name: refTitle, visibility: 'private', owner_id: 'demo_marketing',
    structure: { hook: 'ref' }, body_md: 'R6 单元私有参考正文', source_asset: ''
  };
  const existing = {
    id: 'ml_r6_unit_target', name: 'AI拆解·原标题', visibility: 'team', owner_id: 'demo_marketing',
    structure: { hook3s: ['原钩子'], meta: { topicId: 'mt_r6_unit', referenceTemplateId: refId, referenceTemplateName: refTitle } },
    body_md: `# AI 拆解 · 原标题\n\n> 生成方式：AI 生成（old）\n> 参考模板：${refTitle}\n\n## 正文\n`
  };
  const context = { referenceTemplate: refTemplate, referenceTopic: null };
  const sanitizedStructure = { hook3s: ['原钩子'], meta: { topicId: 'mt_r6_unit' } };
  const sanitizedBody = stripTemplateReferenceAnnotation(existing.body_md).trim();
  const validatedRenameForm = {
    name: 'AI拆解·新标题', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: sanitizedStructure, body_md: sanitizedBody, source_asset: '', visibility: 'team', owner_id: 'demo_marketing',
    updated_by: '市场部同事B', updated_at: '2026-12-27T00:00:00.000Z'
  };
  // 无参考查看权的同事提交完整脱敏表单：恢复隐藏参考元数据并保留既有原始正文（含标注行）
  const mergedRename = preserveHiddenTemplateReference(validatedRenameForm, existing, peer, context);
  assert.notEqual(mergedRename, validatedRenameForm, '返回新合并载荷');
  assert.equal(validatedRenameForm.structure.meta.referenceTemplateId, undefined, '不修改入参 structure');
  assert.equal(mergedRename.structure.meta.referenceTemplateId, refId);
  assert.equal(mergedRename.structure.meta.referenceTemplateName, refTitle);
  assert.equal(mergedRename.structure.meta.topicId, 'mt_r6_unit');
  assert.equal(mergedRename.structure.hook3s[0], '原钩子');
  assert.equal(mergedRename.body_md, existing.body_md, '正文未实质修改时保留既有原始正文');
  assert.equal(mergedRename.name, 'AI拆解·新标题');

  // 仅传 {name}（body_md/structure 由校验器从既有行补齐）：同样保留既有原始正文
  const mergedNameOnly = preserveHiddenTemplateReference({
    ...validatedRenameForm, name: 'AI拆解·仅更名', structure: existing.structure, body_md: existing.body_md.trim()
  }, existing, peer, context);
  assert.equal(mergedNameOnly.body_md, existing.body_md);
  assert.equal(mergedNameOnly.structure.meta.referenceTemplateId, refId);

  // 实质修改正文：保存新正文，仍保留隐藏参考元数据
  const mergedBodyEdit = preserveHiddenTemplateReference({
    ...validatedRenameForm, body_md: `${sanitizedBody}\n\n## 同事改写正文`
  }, existing, peer, context);
  assert.equal(mergedBodyEdit.body_md.includes('## 同事改写正文'), true);
  assert.equal(mergedBodyEdit.body_md.includes('参考模板：'), false);
  assert.equal(mergedBodyEdit.structure.meta.referenceTemplateId, refId);
  assert.equal(mergedBodyEdit.structure.meta.referenceTemplateName, refTitle);
  assert.equal(mergedBodyEdit.structure.meta.topicId, 'mt_r6_unit');

  // 归属人/管理员有参考查看权，按提交值原样合并（允许编辑参考信息）
  const editable = { ...validatedRenameForm, structure: { ...sanitizedStructure, meta: { topicId: 'mt_r6_unit', referenceTemplateId: 'ml_new_ref' } } };
  assert.equal(preserveHiddenTemplateReference(editable, existing, owner, context), editable, '归属人不触发隐藏参考保护');
  assert.equal(preserveHiddenTemplateReference(editable, existing, admin, context), editable, '管理员不触发隐藏参考保护');
  // 无参考元数据的模板不受影响
  const plain = { ...existing, structure: { hook: 'plain' }, body_md: '普通正文' };
  assert.equal(preserveHiddenTemplateReference(editable, plain, peer, null), editable);
});

test('R7-01 stripTemplateReferenceAnnotation：多行/CRLF/正则元字符参考标题完整移除且保留边界之后正文', () => {
  const boundaries = '\n\n## 正文段落\n正文第一行\n正文第二行';
  const matrix = [
    ['单行标题回归', '单行参考标题', '单行参考标题'],
    ['2 行标题', '两行参考资料\n续行 TWO-B', '两行参考资料\n续行 TWO-B'],
    ['3 行标题', '三行参考资料\n续行 THREE-B\n续行 THREE-C', '三行参考资料\n续行 THREE-B\n续行 THREE-C'],
    ['CRLF 标题', 'CRLF 参考资料\r\n续行 CRLF-B', 'CRLF 参考资料\r\n续行 CRLF-B'],
    ['仅 CR 标题', 'CR 参考资料\r续行 CR-B', 'CR 参考资料\r续行 CR-B'],
    ['正则元字符标题', '元字符 .*+?()[]{}^$|\\B\n续行 REGEX-B', '元字符 .*+?()[]{}^$|\\B\n续行 REGEX-B']
  ];
  for (const [label, name, annotationTitle] of matrix) {
    const body = `# AI 拆解 · 目标\n\n> 生成方式：AI 生成（old）\n> 参考模板：${annotationTitle}${boundaries}`;
    const stripped = stripTemplateReferenceAnnotation(body, name);
    assert.equal(stripped.includes('参考模板：'), false, `${label} 应移除参考标注前缀`);
    assert.equal(stripped.includes(name.split(/\r\n|\r|\n/)[0]), false, `${label} 应移除参考标题首行`);
    for (const line of name.split(/\r\n|\r|\n/).slice(1)) {
      assert.equal(stripped.includes(line), false, `${label} 不应遗留续行 ${line}`);
    }
    assert.equal(stripped.includes(boundaries), true, `${label} 应完整保留标注后的空行、标题与正文`);
    assert.equal(stripped.includes('> 生成方式：AI 生成（old）'), true, `${label} 应保留相邻元数据行`);
    // 未知/已变更标题时兜底仍剥离首行与续行，且保留边界之后正文
    const fallbackStripped = stripTemplateReferenceAnnotation(body);
    assert.equal(fallbackStripped.includes('参考模板：'), false, `${label} 无标题兜底应移除标注`);
    // 未知标题兜底按边界停止：普通续行均被剥离
    assert.equal(fallbackStripped.includes(name.split(/\r\n|\r|\n/)[0]), false, `${label} 无标题兜底应移除首行`);
    assert.equal(fallbackStripped.includes(boundaries), true, `${label} 无标题兜底应完整保留边界之后正文`);
  }

  // 已知标题含 Markdown 标题/列表样式续行时按已知标题精确移除，不误判为边界
  const trickyName = ' tricky 标题\n# 续行看似标题\n- 续行看似列表';
  const trickyBody = `前文\n> 参考模板：${trickyName}\n\n后续正文段落`;
  assert.equal(stripTemplateReferenceAnnotation(trickyBody, trickyName), '前文\n\n后续正文段落');
  // 尾部标注后缀/分隔符一并移除
  const suffixBody = '前文\n> 参考模板：后缀标题 ｜ 来源：参考库\n\n后续正文段落';
  assert.equal(stripTemplateReferenceAnnotation(suffixBody, '后缀标题'), '前文\n\n后续正文段落');
  // 前缀形式（无引用符 / 列表项）兜底剥离，续行至空行为止
  for (const prefix of ['参考模板：', '- 参考模板：', '> 参考模板：']) {
    const body = `前文\n${prefix}未知标题\n续行 ONE\n续行 TWO\n\n## 后续标题\n后续正文`;
    assert.equal(stripTemplateReferenceAnnotation(body), '前文\n\n## 后续标题\n后续正文', `${prefix} 前缀兜底`);
  }
  // 列表/分节边界：续行后紧跟列表、标题、分隔线或文末均停止，不删除边界本身
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\n续行\n- 列表项\n正文'), '- 列表项\n正文');
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\n续行\n## 标题\n正文'), '## 标题\n正文');
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\n续行\n---\n正文'), '---\n正文');
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\n续行 ONE\n续行 TWO'), '');

  // R7-01/R6-02：非归属同事提交已脱敏多行表单时，既有原多行标注正文与隐藏元数据逐字保留
  const multiTitle = '多行参考标题\n续行敏感内容';
  const multiBody = `# AI 拆解 · 多行目标\n\n> 参考模板：${multiTitle}\n\n## 正文段落\n正文内容`;
  const existing = {
    id: 'ml_r7_unit_target', name: 'AI拆解·多行目标', visibility: 'team', owner_id: 'demo_marketing',
    structure: { meta: { topicId: 'mt_r7_unit', referenceTemplateId: 'ml_r7_unit_ref', referenceTemplateName: multiTitle } },
    body_md: multiBody
  };
  const refTemplate = { id: 'ml_r7_unit_ref', name: multiTitle, visibility: 'private', owner_id: 'demo_marketing', structure: {}, body_md: '私有正文', source_asset: '' };
  const context = { referenceTemplate: refTemplate, referenceTopic: null };
  const sanitizedView = stripTemplateReferenceAnnotation(multiBody, multiTitle);
  assert.equal(sanitizedView.includes('续行敏感内容'), false);
  assert.equal(sanitizedView.includes('## 正文段落\n正文内容'), true);
  const validatedForm = {
    name: 'AI拆解·多行目标改名', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { meta: { topicId: 'mt_r7_unit' } }, body_md: sanitizedView, source_asset: '', visibility: 'team', owner_id: 'demo_marketing',
    updated_by: '市场部同事B', updated_at: '2026-12-27T00:00:00.000Z'
  };
  const merged = preserveHiddenTemplateReference(validatedForm, existing, { id: 'demo_marketing_b', role: 'marketing' }, context);
  assert.equal(merged.body_md, multiBody, '脱敏表单与既有脱敏视图一致时保留原多行标注正文');
  assert.equal(merged.structure.meta.referenceTemplateName, multiTitle, '保留原多行参考标题元数据');
  assert.equal(merged.structure.meta.referenceTemplateId, 'ml_r7_unit_ref');
});

test('R8-01 stripTemplateReferenceAnnotation：LF/CRLF 空行边界一致且完整保留空行与后续正文', () => {
  // CRLF 已知标题 + CRLF 空行
  const crlfName = 'R8 CRLF 参考标题第一行\r\nR8 CRLF 第二行';
  const crlfBody = `# AI 拆解 · R8\r\n\r\n> 生成方式：旧版\r\n> 参考模板：${crlfName}\r\n\r\n普通正文第一段\r\n\r\n## 后续分节\r\n普通正文第二段`;
  const crlfExpected = '# AI 拆解 · R8\r\n\r\n> 生成方式：旧版\r\n\r\n普通正文第一段\r\n\r\n## 后续分节\r\n普通正文第二段';
  assert.equal(stripTemplateReferenceAnnotation(crlfBody, crlfName), crlfExpected);
  // LF 相同结构行为一致
  const lfName = crlfName.replace(/\r\n/g, '\n');
  const lfBody = crlfBody.replace(/\r\n/g, '\n');
  assert.equal(stripTemplateReferenceAnnotation(lfBody, lfName), crlfExpected.replace(/\r\n/g, '\n'));
  // 历史缺失标题/未知标题兜底：CRLF 空行同样立即结束跳过并逐字保留空行与后续正文
  const fallbackBody = '前文\r\n> 参考模板：历史旧标题\r\n历史续行\r\n\r\n普通正文段落\r\n\r\n## 后续标题\r\n后续正文';
  const fallbackExpected = '前文\r\n\r\n普通正文段落\r\n\r\n## 后续标题\r\n后续正文';
  assert.equal(stripTemplateReferenceAnnotation(fallbackBody), fallbackExpected);
  assert.equal(stripTemplateReferenceAnnotation(fallbackBody, ''), fallbackExpected);
  assert.equal(stripTemplateReferenceAnnotation(fallbackBody.replace(/\r\n/g, '\n'), ''), fallbackExpected.replace(/\r\n/g, '\n'));
  // CRLF 下标题/列表/分隔线/引用边界仍立即终止跳过且保留边界行
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\r\n续行\r\n## 标题\r\n正文'), '## 标题\r\n正文');
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\r\n续行\r\n- 列表项\r\n正文'), '- 列表项\r\n正文');
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\r\n续行\r\n---\r\n正文'), '---\r\n正文');
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\r\n续行\r\n> 引用\r\n正文'), '> 引用\r\n正文');
  // 空行本身逐字保留（含 \r\n）
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：未知\r\n续行\r\n\r\n下段'), '\r\n下段');
  // 已知标题位于文末时仅移除标注行及其行尾换行，保留前文换行
  assert.equal(stripTemplateReferenceAnnotation('前文\r\n> 参考模板：结尾标题', '结尾标题'), '前文\r\n');
});

test('R8-02 stripTemplateReferenceAnnotation：原始/归一化单行标题精确匹配且紧邻正文逐字保留', () => {
  // 共享归一化规则：同一 ASCII 空白符集折叠为单空格并 trim
  assert.equal(normalizeReferenceTitle('  R8  单行\t标题\r\n续行  '), 'R8 单行 标题 续行');
  assert.equal(normalizeReferenceTitle('R8 单行 标题'), 'R8 单行 标题');

  // 单行标题含连续内部空格：生成侧归一化单行标注与原始标注均精确命中
  const singleTitle = 'R8 单行  多空格   标题';
  const singleNormalized = normalizeReferenceTitle(singleTitle);
  assert.equal(singleNormalized, 'R8 单行 多空格 标题');
  const prose = '紧跟正文段落\n第二行\n## 后续分节\n分节正文';
  assert.equal(stripTemplateReferenceAnnotation(`> 参考模板：${singleNormalized}\n${prose}`, singleTitle), prose);
  assert.equal(stripTemplateReferenceAnnotation(`> 参考模板：${singleTitle}\n${prose}`, singleTitle), prose);
  const crlfProse = '紧跟正文段落\r\n第二行\r\n## 后续分节\r\n分节正文';
  assert.equal(stripTemplateReferenceAnnotation(`前文\r\n> 参考模板：${singleNormalized}\r\n${crlfProse}`, singleTitle), `前文\r\n${crlfProse}`);

  // 多行标题：原始多行标注（LF/CRLF 正文）与生成侧归一化单行标注均精确命中，紧邻普通正文不被兜底吞掉
  const multiTitle = 'R8 多行参考标题\n第二行   多空格\n第三行';
  const multiNormalized = normalizeReferenceTitle(multiTitle);
  assert.equal(multiNormalized, 'R8 多行参考标题 第二行 多空格 第三行');
  for (const nl of ['\n', '\r\n']) {
    const adjacent = ['紧跟正文段落', '第二段', '## 后续分节', '分节正文'].join(nl);
    const normalizedAnnotation = `> 参考模板：${multiNormalized}${nl}${adjacent}`;
    assert.equal(stripTemplateReferenceAnnotation(normalizedAnnotation, multiTitle), adjacent, `${JSON.stringify(nl)} 归一化单行标注`);
    const originalAnnotation = `> 参考模板：${multiTitle.split('\n').join(nl)}${nl}${adjacent}`;
    assert.equal(stripTemplateReferenceAnnotation(originalAnnotation, multiTitle), adjacent, `${JSON.stringify(nl)} 原始多行标注`);
    assert.equal(stripTemplateReferenceAnnotation(originalAnnotation, multiTitle.replace(/\n/g, '\r\n')), adjacent, `${JSON.stringify(nl)} 原始标题换行风格交叉兼容`);
  }
  // 尾部后缀一并删除且仅删除标注行
  assert.equal(
    stripTemplateReferenceAnnotation(`前文\n> 参考模板：${multiNormalized} ｜ 来源：参考库\n紧跟正文`, multiTitle),
    '前文\n紧跟正文'
  );

  // 候选数组（meta 记录标题与参考模板当前数据库标题不同/缺失）：均纳入精确匹配
  const dbTitle = 'R8 数据库  当前标题\r\n续行';
  const dbNormalized = normalizeReferenceTitle(dbTitle);
  const dbBody = `> 参考模板：${dbNormalized}\n紧跟正文\n## 后续分节\n分节正文`;
  const dbExpected = '紧跟正文\n## 后续分节\n分节正文';
  assert.equal(stripTemplateReferenceAnnotation(dbBody, ['旧标题\n旧续行', dbTitle]), dbExpected);
  assert.equal(stripTemplateReferenceAnnotation(dbBody, ['', dbTitle]), dbExpected);
  // 真正未知标题仍按兜底处理
  assert.equal(stripTemplateReferenceAnnotation('> 参考模板：完全未知标题\n普通续行\n## 后续分节\n分节正文', multiTitle), '## 后续分节\n分节正文');
});

test('R8-02 参考上下文补充：meta 标题与参考模板当前数据库标题不同或缺失时仍精确剥离并保留紧邻正文', () => {
  const refId = 'ml_r8_unit_ref';
  const dbTitle = 'R8 数据库  当前参考标题\n续行二';
  const dbNormalized = normalizeReferenceTitle(dbTitle);
  const adjacent = '紧跟正文段落\n## 后续分节\n分节正文';
  const body = `# AI 拆解\n\n> 生成方式：旧版\n> 参考模板：${dbNormalized}\n${adjacent}`;
  const expectedBody = `# AI 拆解\n\n> 生成方式：旧版\n${adjacent}`;
  const referenceTemplate = {
    id: refId, name: dbTitle, visibility: 'private', owner_id: 'demo_marketing', structure: {}, body_md: '私有参考正文'
  };
  const context = { referenceTemplate, referenceTopic: null };
  for (const metaName of ['旧参考标题\n旧续行', undefined]) {
    const template = {
      id: 'ml_r8_unit_target', name: 'AI拆解·R8', visibility: 'team', owner_id: 'demo_marketing',
      structure: { meta: { topicId: 'mt_r8_unit', referenceTemplateId: refId, ...(metaName ? { referenceTemplateName: metaName } : {}) } },
      body_md: body
    };
    const stripped = stripTemplateReference(template, context);
    assert.equal(stripped.body_md, expectedBody, `参考模板当前标题候选（meta=${metaName ?? '缺失'}）`);
    assert.equal('referenceTemplateId' in stripped.structure.meta, false);
    assert.equal('referenceTemplateName' in stripped.structure.meta, false);
    const strippedMap = stripTemplateReference(template, {
      templates: new Map([[refId, referenceTemplate]]),
      topics: new Map()
    });
    assert.equal(strippedMap.body_md, expectedBody);
    const view = decorateTemplateForActor({ id: 'demo_marketing_b', role: 'marketing' }, template, null, context);
    assert.equal(view.body_md, expectedBody);
  }
  // 历史记录缺失 referenceTemplateName 但保留 referenceTemplateId：同事脱敏表单提交保留既有原始标注正文
  const existing = {
    id: 'ml_r8_unit_legacy', name: 'AI拆解·R8 历史', visibility: 'team', owner_id: 'demo_marketing',
    structure: { meta: { referenceTemplateId: refId, topicId: 'mt_r8_legacy' } },
    body_md: body
  };
  const sanitized = stripTemplateReference(existing, context);
  assert.equal(sanitized.body_md, expectedBody);
  const validated = {
    name: existing.name + '-rename', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { meta: { topicId: 'mt_r8_legacy' } }, body_md: sanitized.body_md, source_asset: '', visibility: 'team',
    owner_id: 'demo_marketing', updated_by: '市场部同事B', updated_at: '2026-12-27T00:00:00.000Z'
  };
  const merged = preserveHiddenTemplateReference(validated, existing, { id: 'demo_marketing_b', role: 'marketing' }, context);
  assert.equal(merged.body_md, body, '脱敏表单与既有脱敏视图一致时保留既有原始标注正文');
  assert.equal(merged.structure.meta.referenceTemplateId, refId);
});

test('R9-01 参考标题归一化与候选集对齐完整 ECMAScript Unicode 空白（旧生成器折叠标注不误删紧邻正文）', () => {
  // 完整 ECMAScript \s 空白符集：ASCII 空白 + U+00A0/U+1680/U+2000–U+200A/U+2028/U+2029/U+202F/U+205F/U+3000/U+FEFF
  const unicodeSpaces = [
    '\t', '\n', '\v', '\f', '\r', ' ', '\u00A0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003',
    '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200A', '\u2028', '\u2029',
    '\u202F', '\u205F', '\u3000', '\uFEFF'
  ];
  for (const ws of unicodeSpaces) {
    const hex = ws.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
    assert.equal(normalizeReferenceTitle(` α${ws}β `), 'α β', `U+${hex} 应折叠为单空格`);
    assert.equal(normalizeReferenceTitle(`${ws}R9${ws}`), 'R9', `U+${hex} 首尾应 trim`);
  }
  // 非 ECMAScript 空白的零宽字符不折叠
  assert.equal(normalizeReferenceTitle('R9\u200B标题'), 'R9\u200B标题');

  const specimens = [
    { key: 'u3000-inner', title: 'R9甲\u3000乙', folded: 'R9甲 乙', nl: '\n' },
    { key: 'nbsp-inner', title: 'R9\u00A0NBSP\u00A0参考标题', folded: 'R9 NBSP 参考标题', nl: '\r\n' },
    { key: 'u3000-edges', title: '\u3000R9 首尾全角\u3000', folded: 'R9 首尾全角', nl: '\n' },
    { key: 'u2003-u2028', title: 'R9\u2003EM\u2028LS\u2029PS', folded: 'R9 EM LS PS', nl: '\r\n' },
    { key: 'raw-u3000', title: 'R9原样\u3000未折叠\u3000标题', folded: 'R9原样 未折叠 标题', nl: '\n' },
    { key: 'raw-nbsp-crlf', title: 'R9原样\u00A0NBSP\u00A0标题', folded: 'R9原样 NBSP 标题', nl: '\r\n' }
  ];
  for (const { key, title, folded, nl } of specimens) {
    const lineLabel = nl === '\n' ? 'LF' : 'CRLF';
    assert.equal(normalizeReferenceTitle(title), folded, `${key} 归一化等于旧生成器折叠结果`);
    const prose = ['标注后普通正文第一行', '标注后普通正文第二行', '', '## R9 后续分节', '分节正文'].join(nl);
    const prefix = `# AI 拆解 · ${key}${nl}${nl}> 生成方式：旧版${nl}`;
    const expectedBody = `${prefix}${prose}`;
    const rawBody = `${prefix}> 参考模板：${folded}${nl}${prose}`;
    for (const annotation of [folded, title]) {
      const body = `${prefix}> 参考模板：${annotation}${nl}${prose}`;
      const kind = annotation === folded ? '旧生成器折叠' : '原始未折叠';
      assert.equal(stripTemplateReferenceAnnotation(body, title), expectedBody, `${key} ${lineLabel} ${kind}标注`);
      assert.equal(stripTemplateReferenceAnnotation(body, [title]), expectedBody, `${key} ${lineLabel} ${kind}候选数组`);
      assert.equal(stripTemplateReferenceAnnotation(body, ['R9 旧 meta 标题', title]), expectedBody, `${key} ${lineLabel} ${kind}双候选`);
      assert.equal(body.includes('参考模板：'), true);
    }
    if (key === 'u3000-inner') {
      // b9421b5 规则（仅 ASCII 折叠）产物仍作为第三类候选兼容
      const mixed = 'R9甲\u3000乙  多空格';
      const b9421b5Style = 'R9甲\u3000乙 多空格';
      assert.equal(stripTemplateReferenceAnnotation(`> 参考模板：${b9421b5Style}${nl}${prose}`, mixed), prose);
      assert.equal(stripTemplateReferenceAnnotation(`> 参考模板：R9甲 乙 多空格${nl}${prose}`, mixed), prose);
    }
    // 读取脱敏路径：meta 与库内参考标题保留原 Unicode 空白，正文逐字保留紧邻两行普通正文与空行/分节
    const refId = `ml_r9_unit_ref_${key}`;
    const template = {
      id: `ml_r9_unit_${key}`, name: `AI拆解·${key}`, visibility: 'team', owner_id: 'demo_marketing',
      structure: { meta: { topicId: 'mt_r9_unit', referenceTemplateId: refId, referenceTemplateName: title } },
      body_md: rawBody
    };
    const referenceTemplate = { id: refId, name: title, visibility: 'private', owner_id: 'demo_marketing', structure: {}, body_md: '私有参考正文', source_asset: '' };
    const context = { referenceTemplate, referenceTopic: null };
    const stripped = stripTemplateReference(template, context);
    assert.equal(stripped.body_md, expectedBody, `${key} 读取脱敏正文逐字保留`);
    assert.equal('referenceTemplateId' in stripped.structure.meta, false);
    assert.equal('referenceTemplateName' in stripped.structure.meta, false);
    assert.equal(decorateTemplateForActor({ id: 'demo_marketing_b', role: 'marketing' }, template, null, context).body_md, expectedBody);
  }
  // 非归属同事提交脱敏表单（正文与剥离结果一致）时保留原始含 Unicode 折叠标注的正文与元数据
  const unicodeTitle = 'R9甲\u3000乙';
  const raw = '# AI 拆解\n\n> 生成方式：旧版\n> 参考模板：R9甲 乙\n紧邻正文一\n紧邻正文二\n\n## R9 分节\n分节正文';
  const expected = '# AI 拆解\n\n> 生成方式：旧版\n紧邻正文一\n紧邻正文二\n\n## R9 分节\n分节正文';
  const existing = {
    id: 'ml_r9_unit_legacy', name: 'AI拆解·R9 历史', visibility: 'team', owner_id: 'demo_marketing',
    structure: { meta: { topicId: 'mt_r9_legacy', referenceTemplateId: 'ml_r9_unit_ref', referenceTemplateName: unicodeTitle } },
    body_md: raw
  };
  const ref = { id: 'ml_r9_unit_ref', name: unicodeTitle, visibility: 'private', owner_id: 'demo_marketing', structure: {}, body_md: '私有参考正文', source_asset: '' };
  const ctx = { referenceTemplate: ref, referenceTopic: null };
  const sanitized = stripTemplateReference(existing, ctx);
  assert.equal(sanitized.body_md, expected);
  const validated = {
    name: 'AI拆解·R9 历史改名', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { meta: { topicId: 'mt_r9_legacy' } }, body_md: sanitized.body_md, source_asset: '', visibility: 'team',
    owner_id: 'demo_marketing', updated_by: '市场部同事B', updated_at: '2026-12-27T00:00:00.000Z'
  };
  const merged = preserveHiddenTemplateReference(validated, existing, { id: 'demo_marketing_b', role: 'marketing' }, ctx);
  assert.equal(merged.body_md, raw, '脱敏表单与既有脱敏视图一致时保留原正文');
  assert.equal(merged.structure.meta.referenceTemplateId, 'ml_r9_unit_ref');
  assert.equal(merged.structure.meta.referenceTemplateName, unicodeTitle);
});

test('R9-01 兜底路径：仅含 U+3000/NBSP 等 Unicode 空白的视觉空行与 JS 空行边界一致且逐字保留', () => {
  for (const nl of ['\n', '\r\n']) {
    const lineLabel = nl === '\n' ? 'LF' : 'CRLF';
    for (const visual of ['\u3000', '\u00A0', '\u3000\u00A0\u2003', '\u2028', '\uFEFF']) {
      const body = ['前文', '> 参考模板：R9 未知历史标题', '历史续行', visual, '普通正文第一行', '普通正文第二行', '', '## R9 后续分节', '分节正文'].join(nl);
      const expected = ['前文', visual, '普通正文第一行', '普通正文第二行', '', '## R9 后续分节', '分节正文'].join(nl);
      assert.equal(stripTemplateReferenceAnnotation(body), expected, `${JSON.stringify(visual)} ${lineLabel} 兜底视觉空行`);
      assert.equal(stripTemplateReferenceAnnotation(body, ''), expected, `${JSON.stringify(visual)} ${lineLabel} 空标题兜底视觉空行`);
    }
    // 仅含普通字符的视觉续行仍按未知标注续行剥离，直到空行/## 边界才保留后续分节
    assert.equal(
      stripTemplateReferenceAnnotation(['> 参考模板：R9 未知历史标题', '\u3000续行文字', '普通正文', '', '## 分节', '分节正文'].join(nl)),
      ['', '## 分节', '分节正文'].join(nl),
      `${lineLabel} 视觉空白开头的普通续行仍剥离`
    );
    assert.equal(
      stripTemplateReferenceAnnotation(['> 参考模板：R9 未知历史标题', '历史续行', '\u00A0', '普通正文'].join(nl)),
      ['\u00A0', '普通正文'].join(nl),
      `${lineLabel} 视觉空行终止跳过并保留空行`
    );
  }
});
