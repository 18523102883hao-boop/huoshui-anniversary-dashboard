import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMarketingPostgrestStore, MARKETING_RPC_NAMES } from '../src/marketing-postgrest-store.mjs';
import { createMarketingStore, createUnavailableMarketingStore } from '../src/marketing-store.mjs';
import { defaultScoringConfig } from '../src/marketing-core.mjs';
import { StoreError } from '../src/store-utils.mjs';
import { createHandler } from '../src/http-app.mjs';
import { hashPassword } from '../src/auth-core.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { createMarketingRpcDouble } from './support/marketing-rpc-double.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'MarketingStoreTest2026';
const NOW_MS = Date.UTC(2026, 11, 23, 6, 0, 0);
const recentDate = (daysAgo) => new Date(Date.UTC(2026, 11, 23 - daysAgo)).toISOString().slice(0, 10);
const API_KEY = 'test-anon-key';
const BFF_TOKEN = 'test-marketing-bff-token';

function makeAdapter(double, overrides = {}) {
  return createMarketingPostgrestStore({
    baseUrl: 'https://example.supabase.co', apiKey: API_KEY, token: BFF_TOKEN,
    fetchImpl: double.fetchImpl, now: () => NOW_MS, ...overrides
  });
}

function topicDoc(overrides = {}) {
  return {
    title: '适配器样本', source_url: 'https://example.com/a', platform: 'douyin', platform_item_id: 'a-1',
    author_fans: 1200, likes: 700, publish_date: '2026-12-20', captured_by: 'u1', captured_by_name: '甲',
    captured_at: '2026-12-23T01:00:00.000Z', evidence_note: '证据', notes: '',
    fans_status: 'verified', low_fan_status: 'low_fan_verified', low_fan_verified: true, low_fan_label: '已核实低粉高赞',
    low_fan_reasons: [], low_fan_ratio: 0.5833, is_preferred: true, is_zero_fans: false,
    business_line: 'huiji', status: 'idea', scores: null, score_total: 0, score_breakdown: null,
    weight_label: '圆桌权重·待与原ICE口径对齐', count_history: [],
    created_by: 'u1', created_by_name: '甲', created_at: '2026-12-23T01:00:00.000Z', updated_at: '2026-12-23T01:00:00.000Z',
    ...overrides
  };
}

/* ============================== 适配器配置与契约 ============================== */

test('PostgREST 适配器配置校验：必须 https 根地址、独立 apikey 与 marketing_bff 令牌（缺一即 NOT_CONFIGURED 503）', () => {
  const invalid = [
    {},
    { baseUrl: 'http://example.supabase.co', apiKey: 'k', token: 't' },
    { baseUrl: 'https://user:pass@example.supabase.co', apiKey: 'k', token: 't' },
    { baseUrl: 'https://example.supabase.co/rest', apiKey: 'k', token: 't' },
    { baseUrl: 'https://example.supabase.co/?x=1', apiKey: 'k', token: 't' },
    { baseUrl: 'https://example.supabase.co', token: 't' },
    { baseUrl: 'https://example.supabase.co', apiKey: 'k' },
    { baseUrl: 'https://example.supabase.co', apiKey: 'same', token: 'same' }
  ];
  for (const options of invalid) {
    assert.throws(() => createMarketingPostgrestStore(options), { code: 'NOT_CONFIGURED', status: 503 });
  }
  const double = createMarketingRpcDouble();
  const adapter = makeAdapter(double);
  assert.equal(adapter.mode, 'postgrest');
  assert.equal(typeof adapter.listTopics, 'function');
  assert.equal(MARKETING_RPC_NAMES.seedIfEmpty, 'marketing_seed_if_empty');
  assert.deepEqual(Object.values(MARKETING_RPC_NAMES).every((name) => name.startsWith('marketing_')), true);
});

test('适配器全资源读写：首灌种子幂等、新建/更新/去重查询/点评/渠道/评分配置/导出，双实例共享持久层且不重复灌种子', async () => {
  const double = createMarketingRpcDouble();
  const adapter = makeAdapter(double);

  const seededTopics = await adapter.listTopics();
  assert.equal(seededTopics.length, 3);
  assert.equal(seededTopics[0].id, 'mt_seed_1');
  assert.equal(seededTopics[0].captured_by, 'seed');
  assert.equal(double.seedState().seeded, true);
  assert.equal(double.calls.every((call) => call.name.startsWith('marketing_') && call.apikey === API_KEY && call.authorization === 'Bearer ' + BFF_TOKEN), true);
  const seedCalls = double.calls.filter((call) => call.name === 'marketing_seed_if_empty').length;
  assert.equal(seedCalls, 1, '同一适配器实例只首灌一次');

  // 选题 CRUD + 去重查询 + 显式清空字段
  const created = await adapter.createTopic(topicDoc());
  assert.match(created.id, /^mt_[0-9a-f]{32}$/);
  assert.equal((await adapter.getTopic(created.id)).title, '适配器样本');
  assert.equal((await adapter.findTopicByPlatformItem('DOUYIN', 'a-1')).id, created.id);
  assert.equal(await adapter.findTopicByPlatformItem('douyin', ''), null);
  const updated = await adapter.updateTopic(created.id, { status: 'selected', author_fans: null, notes: '已拆解' });
  assert.equal(updated.status, 'selected');
  assert.equal(updated.author_fans, null);
  assert.equal(updated.id, created.id, 'update 不可改 id');
  assert.equal(await adapter.updateTopic('mt_not_exist', { status: 'selected' }), null);
  assert.equal(await adapter.getTopic('mt_not_exist'), null);

  // 渠道码：大小写归一 + 部分更新
  const channel = await adapter.createChannel({ code: 'NEW-01', campaign: '活动', department: 'huiji', active: true, task_id: '', notes: '' });
  assert.equal(channel.code, 'NEW-01');
  assert.equal(channel.platform, 'douyin');
  assert.equal(channel.created_at, new Date(NOW_MS).toISOString());
  assert.equal((await adapter.getChannel('new-01')).campaign, '活动');
  const channelUpdated = await adapter.updateChannel('new-01', { active: false, campaign: '停用' });
  assert.equal(channelUpdated.code, 'NEW-01');
  assert.equal(channelUpdated.active, false);
  assert.equal((await adapter.listChannels()).length, 7);

  // 点评
  const comment = await adapter.addComment({ target_type: 'topic', target_id: created.id, author_id: 'u1', author_name: '甲', author_role: 'marketing', department: 'huiji', body: '先做口播' });
  assert.match(comment.id, /^mc_[0-9a-f]{32}$/);
  assert.equal(comment.created_at, new Date(NOW_MS).toISOString());
  await adapter.addComment({ target_type: 'task', target_id: '9f1c3e2a-7b4d-4c5e-8a6f-000000000101', author_id: 'u2', author_role: 'manager', department: 'yongxun', body: '任务点评' });
  assert.equal((await adapter.listComments()).length, 3, '1 条种子点评 + 2 条新增');
  assert.equal((await adapter.listComments({ targetType: 'topic', targetId: created.id })).length, 1);

  // 宣传任务：uuid 主键、局部更新
  const taskId = '9f1c3e2a-7b4d-4c5e-8a6f-00000000bb01';
  const task = await adapter.createTask({ id: taskId, title: '适配器任务', status: 'open', department: 'huiji', created_by: 'u1', created_at: '2026-12-23T01:00:00.000Z', updated_at: '2026-12-23T01:00:00.000Z' });
  assert.equal(task.id, taskId);
  assert.equal(task.source_type, 'marketing');
  const taskUpdated = await adapter.updateTask(taskId, { status: 'canceled', updated_at: '2026-12-23T02:00:00.000Z' });
  assert.equal(taskUpdated.status, 'canceled');
  assert.equal(taskUpdated.visibility, 'team');

  // 对标 / 模板 / 知识 / 热点
  const bench = await adapter.createBenchmark({ account_name: '对标号', url: 'https://example.com/b', platform: 'douyin', business_line: 'general' });
  assert.match(bench.id, /^mb_/);
  assert.equal((await adapter.updateBenchmark(bench.id, { notes: '备注' })).notes, '备注');
  const template = await adapter.createTemplate({ name: '模板', platform: 'douyin', format: '口播', business_line: 'general' });
  assert.match(template.id, /^ml_/);
  assert.equal((await adapter.updateTemplate(template.id, { body_md: '正文' })).body_md, '正文');
  const knowledge = await adapter.createKnowledge({ category: '产品', title: '知识', content: '内容', business_line: 'general' });
  assert.match(knowledge.id, /^mk_/);
  assert.equal((await adapter.updateKnowledge(knowledge.id, { content: '新内容' })).content, '新内容');
  const hotspot = await adapter.createHotspot({ title: '热点', platform: 'douyin' });
  assert.match(hotspot.id, /^mh_/);
  assert.equal((await adapter.listHotspots()).length, 1);

  // 评分配置
  const config = await adapter.getScoringConfig();
  assert.equal(config.weightLabel, '圆桌权重·待与原ICE口径对齐');
  assert.equal(config.dimensions.length, 6);
  const nextConfig = { ...defaultScoringConfig('2026-12-23T03:00:00.000Z'), thresholds: { ...config.thresholds, likesMin: 1000 }, updatedBy: 'u_admin', updatedAt: '2026-12-23T03:00:00.000Z' };
  const saved = await adapter.setScoringConfig(nextConfig);
  assert.equal(saved.thresholds.likesMin, 1000);
  assert.equal(saved.updatedBy, 'u_admin');
  assert.equal((await adapter.getScoringConfig()).thresholds.likesMin, 1000);

  // 导出全量 + 删除
  const raw = await adapter.exportRaw();
  assert.deepEqual(Object.keys(raw).sort(), ['benchmarks', 'channels', 'comments', 'knowledge', 'tasks', 'templates', 'topics']);
  assert.equal(raw.topics.some((item) => item.id === created.id), true);
  assert.equal(await adapter.remove('hotspots', hotspot.id), true);
  assert.equal(await adapter.remove('hotspots', hotspot.id), false);

  // “重启”：新适配器实例共享同一持久层，不重复灌种子、数据保留
  const callsBeforeRestart = double.calls.length;
  const adapter2 = makeAdapter(double);
  const topicsAfter = await adapter2.listTopics();
  assert.equal(topicsAfter.length, 4, '重启后不重复灌种子');
  assert.equal(double.calls.slice(callsBeforeRestart).filter((call) => call.name === 'marketing_seed_if_empty').length, 1);
  assert.equal(double.seedState().seeded, true);
  assert.equal((await adapter2.getTopic(created.id)).title, '适配器样本');
  assert.equal((await adapter2.getTask(taskId)).status, 'canceled');
  assert.equal((await adapter2.getScoringConfig()).thresholds.likesMin, 1000);
});

test('适配器错误映射：唯一键/CHECK/参数/权限/网络异常映射为 StoreError，令牌错误不泄露内部细节', async () => {
  const double = createMarketingRpcDouble();
  const adapter = makeAdapter(double);
  await adapter.listTopics(); // 触发首灌

  double.failNext({ code: '23505', message: 'duplicate key value violates unique constraint "marketing_channels_pkey"' });
  await assert.rejects(adapter.createChannel({ code: 'X-1', campaign: 'x' }), (error) => error.code === 'CONFLICT' && error.status === 409);

  double.failNext({ code: '23514', message: 'new row violates check constraint' });
  await assert.rejects(adapter.updateTopic('mt_seed_1', { status: 'selected' }), (error) => error.code === 'CONSTRAINT_VIOLATION' && error.status === 400);

  double.failNext({ code: '22023', message: '不支持的营销资源' });
  await assert.rejects(adapter.listTopics(), (error) => error.code === 'INVALID_INPUT' && error.status === 400 && error.message === '不支持的营销资源');

  double.failNext({ code: '42501', message: 'permission denied for function marketing_list' });
  await assert.rejects(adapter.listTopics(), (error) => error.code === 'FORBIDDEN' && error.status === 403);

  double.failNext({ code: 'XX000', message: 'internal boom' });
  await assert.rejects(adapter.listTopics(), (error) => error.code === 'UPSTREAM_UNAVAILABLE' && error.status === 502 && !error.message.includes('boom'));

  double.setOffline(true);
  await assert.rejects(adapter.listTopics(), (error) => error.code === 'UPSTREAM_UNAVAILABLE' && error.status === 502);
  double.setOffline(false);

  // 令牌/密钥不匹配：替身返回 401+42501，映射为 FORBIDDEN；响应体与错误信息不回显令牌
  const wrongToken = makeAdapter(double, { token: 'wrong-token-should-not-leak' });
  await assert.rejects(wrongToken.listTopics(), (error) => error.code === 'FORBIDDEN' && error.status === 403 && !error.message.includes('wrong-token'));
  const wrongKey = makeAdapter(double, { apiKey: 'wrong-key' });
  await assert.rejects(wrongKey.listTopics(), (error) => error.code === 'FORBIDDEN' && error.status === 403);
});

test('失败关闭占位 store：营销接口统一 503，绝不静默回退内存；其余模块不受影响', async () => {
  const notConfigured = createUnavailableMarketingStore(new StoreError('NOT_CONFIGURED', '缺少配置', 503));
  const upstreamDown = createUnavailableMarketingStore(new StoreError('UPSTREAM_UNAVAILABLE', '上游不可用', 502));
  assert.equal(notConfigured.mode, 'unavailable');
  await assert.rejects(notConfigured.listTopics(), { code: 'NOT_CONFIGURED', status: 503 });
  await assert.rejects(notConfigured.getScoringConfig(), { code: 'NOT_CONFIGURED', status: 503 });
  await assert.rejects(upstreamDown.createTopic({}), { code: 'UPSTREAM_UNAVAILABLE', status: 503 });

  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  const seed = demoSeed();
  seed.auth = { demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false } };
  const server = createServer(createHandler({
    store: createMemoryStore(seed),
    config: {
      secret: 'test-unavailable-secret', pepper: '', staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      localPublicMount: true, sessionCacheTtlMs: 0, marketingStore: notConfigured
    }
  }));
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: DEMO_ACCOUNTS.admin.phone, password: TEST_PASSWORD })
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const call = (path, options = {}) => fetch(`${base}${path}`, { ...options, headers: { cookie, ...(options.headers || {}) } });
    const boot = await call('/api/marketing/bootstrap');
    assert.equal(boot.status, 503);
    assert.equal((await boot.json()).code, 'NOT_CONFIGURED');
    assert.equal((await call('/api/marketing/topics')).status, 503);
    assert.equal((await call('/api/marketing/scoring-config')).status, 503);
    assert.equal((await call('/api/marketing/export?resource=topics&format=csv')).status, 503);
    assert.equal((await call('/api/health')).status, 200, '其他模块健康检查不受营销存储失败影响');
    assert.equal((await call('/api/auth/me')).status, 200, '登录态接口不受影响');
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

/* ============================== BFF + 真实适配器（RPC 契约替身） ============================== */

function buildAuthSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

async function startPersistentServer(double) {
  const store = createMemoryStore(buildAuthSeed());
  const marketingStore = makeAdapter(double, { timeoutMs: 5000 });
  const handler = createHandler({
    store,
    config: {
      secret: 'test-marketing-store-secret', pepper: '', staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      marketingPhones: ['13800000006', '13800000007'], marketingAiPhones: ['13800000000', '13800000004', '13800000005', '13800000006', '13800000007'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      localPublicMount: true, sessionCacheTtlMs: 0, marketingStore, now: () => NOW_MS
    }
  });
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolveClose) => server.close(resolveClose)) };
}

async function loginClient(base, phone, password) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password })
  });
  assert.equal(loginRes.status, 200, `login ${phone}`);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text };
    }
  };
}

test('BFF + PostgREST 适配器：异步持久化全链路、重启恢复、种子不重复、权限/门禁/导出不回归', async () => {
  const double = createMarketingRpcDouble();
  let createdTopicId;
  let createdTaskId;
  const srv1 = await startPersistentServer(double);
  try {
    const marketing = await loginClient(srv1.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const admin = await loginClient(srv1.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const huiji = await loginClient(srv1.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const yongxun = await loginClient(srv1.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);
    const coach = await loginClient(srv1.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);

    const boot = await marketing.request('/api/marketing/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.body.data.topics.length, 3);
    assert.equal(boot.body.data.templates.length, 4);
    assert.equal(boot.body.data.knowledge.length, 10);
    assert.equal(boot.body.data.channels.length, 6);
    assert.equal(boot.body.data.config.dimensions.length, 6);
    assert.equal((await coach.request('/api/marketing/bootstrap')).status, 403);

    // 缺粉丝 → 待核 + 证据字段服务端注入
    const pendingRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '缺粉丝持久化样本', source_type: 'collection', platform: 'xhs', platform_item_id: 'xhs-s-1', source_url: 'https://example.com/xhs/s1', likes: 3200, publish_date: recentDate(1), business_line: 'yongxun', captured_by: 'spoofed', captured_at: '2026-12-22T08:00:00.000Z' }
    });
    assert.equal(pendingRes.status, 200);
    assert.equal(pendingRes.body.data.topic.low_fan_status, 'pending_verify');
    assert.equal(pendingRes.body.data.topic.captured_by, 'demo_marketing');
    assert.equal(pendingRes.body.data.topic.captured_at, '2026-12-22T08:00:00.000Z');
    createdTopicId = pendingRes.body.data.topic.id;

    // 核实低粉 + 同作品去重保留历史
    const verifiedRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '低粉持久化样本', source_type: 'collection', platform: 'douyin', platform_item_id: 'dy-s-1', source_url: 'https://example.com/dy/s1', author_fans: 1800, likes: 900, publish_date: recentDate(2), business_line: 'huiji', scores: { replicability: 90, businessRelevance: 80, leadValue: 80, contentPerformance: 70, productionEase: 80, timeliness: 90 } }
    });
    assert.equal(verifiedRes.body.data.topic.low_fan_status, 'low_fan_verified');
    assert.equal(verifiedRes.body.data.deduped, false);
    const dupRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '复采', source_type: 'collection', platform: 'douyin', platform_item_id: 'dy-s-1', source_url: 'https://example.com/dy/s1', author_fans: 2200, likes: 1500, publish_date: recentDate(2) }
    });
    assert.equal(dupRes.body.data.deduped, true);
    assert.equal(dupRes.body.data.topic.id, verifiedRes.body.data.topic.id);
    assert.equal(dupRes.body.data.topic.count_history.length, 1);
    assert.equal(dupRes.body.data.topic.count_history[0].likes, 900);

    // 经理切片 + 点评部门注入 + 跨部门拒绝
    const huijiBoot = await huiji.request('/api/marketing/bootstrap');
    const huijiIds = huijiBoot.body.data.topics.map((item) => item.id);
    assert.equal(huijiIds.includes('mt_seed_1'), false);
    assert.equal(huijiIds.includes(createdTopicId), false);
    assert.equal(huijiIds.includes('mt_seed_2'), true);
    assert.equal((await huiji.request('/api/marketing/topics', { method: 'POST', body: { title: '越权', source_url: 'https://example.com/x' } })).status, 403);
    assert.equal((await huiji.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_1', body: '越权' } })).status, 403);
    const comment = await huiji.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_3', body: '本部门点评', department: 'yongxun' } });
    assert.equal(comment.status, 200);
    assert.equal(comment.body.data.comment.department, 'huiji');
    assert.equal((await yongxun.request('/api/marketing/comments')).body.data.items.some((item) => item.id === comment.body.data.comment.id), false);

    // 宣传任务：市场部草稿 → 下发 → 经理提交 → 总监退回 → 再提交 → 通过
    const draft = await marketing.request('/api/marketing/tasks', { method: 'POST', body: { title: '持久化宣传任务', status: 'draft', department: 'huiji', due_date: '2026-12-30', topic_id: 'mt_seed_3', channel_code: 'DY-HJ01' } });
    assert.equal(draft.status, 200);
    createdTaskId = draft.body.data.task.id;
    const published = await marketing.request(`/api/marketing/tasks/${createdTaskId}`, { method: 'PATCH', body: { action: 'publish' } });
    assert.equal(published.body.data.task.status, 'open');
    assert.equal((await huiji.request(`/api/marketing/tasks/${createdTaskId}/submit`, { method: 'POST', body: { submitNote: '完成拍摄', evidence: '素材链接' } })).status, 200);
    assert.equal((await admin.request(`/api/marketing/tasks/${createdTaskId}/review`, { method: 'POST', body: { decision: 'reject', reviewNote: '' } })).status, 400);
    const rejected = await admin.request(`/api/marketing/tasks/${createdTaskId}/review`, { method: 'POST', body: { decision: 'reject', reviewNote: '请补充水质公示镜头' } });
    assert.equal(rejected.body.data.task.status, 'open');
    assert.equal((await huiji.request(`/api/marketing/tasks/${createdTaskId}/submit`, { method: 'POST', body: { submitNote: '已补拍', evidence: '新素材' } })).status, 200);
    const approved = await admin.request(`/api/marketing/tasks/${createdTaskId}/review`, { method: 'POST', body: { decision: 'approve', reviewNote: '通过' } });
    assert.equal(approved.body.data.task.status, 'done');

    // 渠道码/对标/模板/知识/配置 + 导出
    assert.equal((await admin.request('/api/marketing/channels', { method: 'POST', body: { code: 'DY-HJ02', campaign: '会籍二店', department: 'huiji' } })).status, 200);
    assert.equal((await admin.request('/api/marketing/channels', { method: 'POST', body: { code: 'DY-HJ02', campaign: '重复' } })).status, 409);
    assert.equal((await admin.request('/api/marketing/benchmarks', { method: 'POST', body: { platform: 'douyin', account_name: '对标', url: 'https://example.com/b', followers: 4200, business_line: 'huiji' } })).status, 200);
    assert.equal((await admin.request('/api/marketing/templates', { method: 'POST', body: { name: '模板', structure: { gold3s: 'x' }, body_md: '正文' } })).status, 200);
    assert.equal((await admin.request('/api/marketing/knowledge', { method: 'POST', body: { category: '常见问题', title: '问题', content: '回答' } })).status, 200);
    assert.equal((await marketing.request('/api/marketing/scoring-config', { method: 'PATCH', body: { thresholds: { likesMin: 600 } } })).status, 403);
    const cfg = await admin.request('/api/marketing/scoring-config', { method: 'PATCH', body: { thresholds: { likesMin: 1000 }, weights: { replicability: 30, businessRelevance: 20, leadValue: 20, contentPerformance: 15, productionEase: 10, timeliness: 5 } } });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.data.config.thresholds.likesMin, 1000);

    const huijiCsv = await huiji.request('/api/marketing/export?resource=topics&format=csv');
    assert.equal(huijiCsv.status, 200);
    assert.equal(huijiCsv.text.includes('孩子第一次下水怕水'), false);
    assert.equal(huijiCsv.text.includes('缺粉丝持久化样本'), false, '泳训部门选题不得出现在会籍经理导出');
    assert.equal(huijiCsv.text.includes('复采'), false, '市场部同事的私有收藏（未主动分享）不得出现在经理导出');
    const adminAll = await admin.request('/api/marketing/export?resource=all&format=json');
    const bundle = JSON.parse(adminAll.text);
    assert.equal(bundle.channels.length, 7);
    assert.equal(bundle.topics.some((item) => item.id === createdTopicId), true);
    assert.equal(bundle.scoring_config.thresholds.likesMin, 1000);
  } finally {
    await srv1.close();
  }

  // “重启”：新 BFF + 新适配器实例共享同一持久层
  const srv2 = await startPersistentServer(double);
  try {
    const marketing = await loginClient(srv2.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const huiji = await loginClient(srv2.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const coach = await loginClient(srv2.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);
    const boot = await marketing.request('/api/marketing/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.body.data.topics.length, 5, '重启后不重复灌种子');
    assert.equal(boot.body.data.knowledge.length, 11);
    assert.equal(boot.body.data.templates.length, 5);
    assert.equal(boot.body.data.channels.length, 7);
    const pending = boot.body.data.topics.find((item) => item.id === createdTopicId);
    assert.equal(pending.low_fan_status, 'pending_verify');
    assert.equal(pending.captured_by, 'demo_marketing');
    const task = boot.body.data.tasks.find((item) => item.id === createdTaskId);
    assert.equal(task.status, 'done');
    assert.equal(task.review_note, '通过');
    assert.equal(boot.body.data.config.thresholds.likesMin, 1000);
    const huijiBoot = await huiji.request('/api/marketing/bootstrap');
    assert.equal(huijiBoot.body.data.topics.some((item) => item.id === 'mt_seed_1'), false);
    assert.equal((await huiji.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_1', body: '越权' } })).status, 403);
    assert.equal((await coach.request('/api/marketing/bootstrap')).status, 403);
    assert.equal((await marketing.request('/marketing')).status, 200);
  } finally {
    await srv2.close();
  }
  assert.equal(double.seedState().seeded, true);
});

test('内存 store 与 PostgREST 适配器接口对齐：同方法集合（除内部字段/模式标记）', () => {
  const memory = createMarketingStore({ now: () => NOW_MS });
  const adapter = makeAdapter(createMarketingRpcDouble());
  const memoryMethods = Object.keys(memory).filter((key) => typeof memory[key] === 'function' && key !== 'newId').sort();
  const adapterMethods = Object.keys(adapter).filter((key) => typeof adapter[key] === 'function' && !['newId', 'close'].includes(key)).sort();
  assert.deepEqual(adapterMethods.filter((name) => name !== 'exportRaw'), memoryMethods.filter((name) => name !== 'exportRaw'));
  assert.equal(typeof adapter.exportRaw, 'function');
  assert.equal(typeof memory.exportRaw, 'function');
});

/* ============================== server.mjs 环境变量装配与不泄露 ============================== */

async function bootServer(extraEnv) {
  return new Promise((resolveBoot, rejectBoot) => {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: '0',
        ASSESSMENT_CONSOLE_SECRET: 'fixture-console-secret',
        ASSESSMENT_GATEWAY_BASE: 'https://gateway.example.invalid',
        ASSESSMENT_GATEWAY_SECRET: 'fixture-gateway-secret',
        MARKETING_STORE_MODE: '',
        MARKETING_UPSTREAM_BASE: '',
        MARKETING_UPSTREAM_API_KEY: '',
        MARKETING_UPSTREAM_TOKEN: '',
        PERFORMANCE_UPSTREAM_BASE: '',
        PERFORMANCE_UPSTREAM_API_KEY: '',
        WEB_MARKETING_PHONES: '',
        WEB_MANAGER_DEPARTMENTS: '',
        ...extraEnv
      }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); rejectBoot(new Error('boot timeout')); }, 8000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('"event":"console.started"')) {
        clearTimeout(timer);
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('exit', () => { clearTimeout(timer); resolveBoot({ stdout, stderr }); });
  });
}
function startedLog(stdout) {
  return JSON.parse(stdout.split('\n').find((line) => line.includes('"event":"console.started"')));
}

test('server.mjs 营销存储装配：默认 memory；配齐令牌走 postgrest 且日志不回显密钥；postgrest 缺配置失败关闭', async () => {
  const secretToken = 'fixture-marketing-bff-token-super-secret-xyz';

  const autoBoot = await bootServer({});
  const autoLog = startedLog(autoBoot.stdout);
  assert.equal(autoLog.marketingStore, 'memory');
  assert.equal(autoLog.marketingWhitelist, 0);
  assert.equal(autoLog.managerDepartments, 0);

  const tokenOnly = await bootServer({ MARKETING_UPSTREAM_TOKEN: secretToken });
  assert.equal(startedLog(tokenOnly.stdout).marketingStore, 'unavailable', '仅配置令牌但缺上游地址/密钥时失败关闭，不静默退回内存');
  assert.equal(tokenOnly.stderr.includes('marketing.store_not_ready'), true);

  const pgBoot = await bootServer({
    MARKETING_STORE_MODE: 'postgrest',
    MARKETING_UPSTREAM_BASE: 'https://example.supabase.co',
    MARKETING_UPSTREAM_API_KEY: 'fixture-marketing-anon-key',
    MARKETING_UPSTREAM_TOKEN: secretToken,
    WEB_MARKETING_PHONES: '13800000006',
    WEB_MANAGER_DEPARTMENTS: '13800000004=huiji,13800000005=yongxun'
  });
  const pgLog = startedLog(pgBoot.stdout);
  assert.equal(pgLog.marketingStore, 'postgrest');
  assert.equal(pgLog.marketingWhitelist, 1);
  assert.equal(pgLog.managerDepartments, 2);
  assert.equal(pgBoot.stdout.includes(secretToken), false, '启动日志不得回显令牌');
  assert.equal(pgBoot.stderr.includes(secretToken), false, '错误日志不得回显令牌');
  assert.equal(pgBoot.stdout.includes('fixture-marketing-anon-key'), false, '启动日志不得回显 apikey');

  const missingBoot = await bootServer({ MARKETING_STORE_MODE: 'postgrest', MARKETING_UPSTREAM_BASE: 'https://example.supabase.co', MARKETING_UPSTREAM_API_KEY: 'k' });
  assert.equal(startedLog(missingBoot.stdout).marketingStore, 'unavailable');
  assert.equal(missingBoot.stderr.includes('marketing.store_not_ready'), true);

  const memoryBoot = await bootServer({ MARKETING_STORE_MODE: 'memory' });
  assert.equal(startedLog(memoryBoot.stdout).marketingStore, 'memory');
});

test('营销 BFF 令牌签发脚本：输出 0600 凭据文件、role=marketing_bff、不回显令牌与 JWT Secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mkt-token-'));
  try {
    const secretFile = join(dir, 'jwt-secret.txt');
    const envOut = join(dir, 'marketing.env');
    const jwtSecret = 'test-jwt-secret-value-32-chars-long!!';
    writeFileSync(secretFile, jwtSecret, { mode: 0o600 });
    const result = spawnSync(process.execPath, [join(ROOT, 'deploy/marketing/mint-marketing-rpc-token.mjs'), '--env-out', envOut, '--days', '30'], {
      cwd: ROOT, encoding: 'utf8',
      env: { ...process.env, SUPABASE_JWT_SECRET_FILE: secretFile, SUPABASE_PROJECT_REF: 'testref', SUPABASE_JWT_SECRET: '' }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(statSync(envOut).mode & 0o777, 0o600);
    const content = readFileSync(envOut, 'utf8');
    assert.match(content, /^MARKETING_STORE_MODE=postgrest$/m);
    const token = (/^MARKETING_UPSTREAM_TOKEN=(.+)$/m.exec(content) || [])[1];
    assert.ok(token && token.split('.').length === 3);
    assert.equal(result.stdout.includes(token), false, 'stdout 不得回显令牌');
    assert.equal(result.stderr.includes(token), false, 'stderr 不得回显令牌');
    assert.equal(result.stdout.includes(jwtSecret), false, 'stdout 不得回显 JWT Secret');
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(payload.role, 'marketing_bff');
    assert.equal(payload.ref, 'testref');
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.role, 'marketing_bff');
    assert.equal(summary.tokenLength, token.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-06 内存 store saveBreakdownTemplate 仅匹配同选题 AI 拆解模板，同选题手写模板逐字段不变', () => {
  const store = createMarketingStore();
  const topic = store.createTopic({
    id: 'mt_r306_unit', title: 'R3-06 手写保护', source_type: 'manual', platform: 'douyin',
    business_line: 'general', status: 'idea', visibility: 'team', owner_id: 'u_owner'
  });
  const manual = store.createTemplate({
    id: 'ml_manual_r306', name: '手写模板（非AI）', platform: 'douyin', format: '口播', business_line: 'general',
    status: 'active', structure: { hook: '手写结构' }, body_md: '手写正文不得覆盖',
    source_asset: 'topic:mt_r306_unit', visibility: 'team', owner_id: 'u_owner', updated_by: 'u_owner'
  });
  const before = structuredClone(store.getTemplate(manual.id));
  const saved = store.saveBreakdownTemplate({
    topicId: topic.id,
    templateId: 'ml_ai_r306_a',
    template: { name: 'AI拆解·R3-06 新模板', source_asset: 'topic:mt_r306_unit', body_md: 'AI 生成正文', structure: { generated: true }, updated_by: 'u_owner' },
    actor: { id: 'u_owner', role: 'marketing' }
  });
  assert.equal(saved.created, true);
  assert.notEqual(saved.template.id, manual.id);
  assert.equal(saved.template.id, 'ml_ai_r306_a');
  assert.equal(saved.template.visibility, 'team');
  assert.deepEqual(store.getTemplate(manual.id), before, '手写模板逐字段不变');
  const updated = store.saveBreakdownTemplate({
    topicId: topic.id,
    templateId: saved.template.id,
    template: { name: 'AI拆解·R3-06 重做', source_asset: 'topic:mt_r306_unit', body_md: 'AI 重做正文', structure: { generated: true } },
    actor: { id: 'u_owner', role: 'marketing' }
  });
  assert.equal(updated.created, false);
  assert.equal(updated.template.id, saved.template.id);
  assert.equal(updated.template.body_md, 'AI 重做正文');
  assert.deepEqual(store.getTemplate(manual.id), before, '重做 AI 拆解仍不触碰手写模板');
  // 手写模板占用了目标主键时也不覆盖：新建独立 AI 模板主键
  const collisionTopic = store.createTopic({
    id: 'mt_r306_collision', title: 'R3-06 主键冲突', source_type: 'manual', platform: 'douyin',
    business_line: 'general', status: 'idea', visibility: 'team', owner_id: 'u_owner'
  });
  const collidingManual = store.createTemplate({
    id: 'ml_ai_r306_b', name: '手写模板占用主键', platform: 'douyin', format: '口播', business_line: 'general',
    status: 'active', structure: {}, body_md: '占用主键的手写正文', source_asset: 'topic:mt_r306_collision',
    visibility: 'team', owner_id: 'u_owner'
  });
  const collidingBefore = structuredClone(store.getTemplate(collidingManual.id));
  const created = store.saveBreakdownTemplate({
    topicId: collisionTopic.id,
    templateId: 'ml_ai_r306_b',
    template: { name: 'AI拆解·另一版本', source_asset: 'topic:mt_r306_collision', body_md: '第二份 AI 正文', structure: {} },
    actor: { id: 'u_owner', role: 'marketing' }
  });
  assert.equal(created.created, true);
  assert.notEqual(created.template.id, collidingManual.id);
  assert.match(created.template.id, /^ml_ai_/);
  assert.deepEqual(store.getTemplate(collidingManual.id), collidingBefore, '占用主键的手写模板逐字段不变');
});

test('R5-03 内存 store saveBreakdownTemplate 团队写入边界剥离已撤回私有参考元数据与正文标题标注', () => {
  const store = createMarketingStore();
  store.createTopic({
    id: 'mt_r503_ref_topic', title: 'R5-03 参考选题', source_type: 'manual', platform: 'douyin',
    business_line: 'general', status: 'idea', visibility: 'team', owner_id: 'u_owner'
  });
  store.createTemplate({
    id: 'ml_r503_ref', name: 'R5-03 私有参考标题', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { hook: '参考结构' }, body_md: 'R5-03 私有参考正文', source_asset: 'topic:mt_r503_ref_topic',
    visibility: 'team', owner_id: 'u_owner'
  });
  store.createTopic({
    id: 'mt_r503_target', title: 'R5-03 目标团队选题', source_type: 'manual', platform: 'douyin',
    business_line: 'general', status: 'idea', visibility: 'team', owner_id: 'u_owner'
  });
  const buildDoc = () => ({
    name: 'AI拆解·R5-03 目标', source_asset: 'topic:mt_r503_target',
    structure: {
      breakdown: { hook3s: ['R5-03 目标钩子'] },
      meta: { topicId: 'mt_r503_target', referenceTemplateId: 'ml_r503_ref', referenceTemplateName: 'R5-03 私有参考标题', generatedAt: '2026-12-27T00:00:00.000Z' }
    },
    body_md: '# AI 拆解 · R5-03 目标团队选题\n\n> 生成方式：AI 生成（x） ｜ 生成人：u_owner ｜ 时间：t\n> 参考模板：R5-03 私有参考标题\n\n## 抖音口播与分镜脚本\n'
  });
  const assertStripped = (tpl, label) => {
    assert.equal('referenceTemplateId' in tpl.structure.meta, false, `${label} 应移除 referenceTemplateId`);
    assert.equal('referenceTemplateName' in tpl.structure.meta, false, `${label} 应移除 referenceTemplateName`);
    assert.equal(tpl.structure.meta.topicId, 'mt_r503_target', `${label} 其他元数据保留`);
    assert.equal(tpl.body_md.includes('R5-03 私有参考标题'), false, `${label} 正文不得含私有参考标题`);
    assert.equal(tpl.body_md.includes('参考模板：'), false, `${label} 正文不得含参考模板标注行`);
    assert.equal(tpl.body_md.includes('# AI 拆解 · R5-03 目标团队选题'), true, `${label} 正文其余内容保留`);
    assert.equal(tpl.body_md.includes('## 抖音口播与分镜脚本'), true, `${label} 正文分节保留`);
  };

  // 参考模板及关联选题均为 team：保留参考元数据
  const kept = store.saveBreakdownTemplate({
    topicId: 'mt_r503_target', templateId: 'ml_ai_r503_a', template: buildDoc(), actor: { id: 'u_owner', role: 'marketing' }
  });
  assert.equal(kept.template.structure.meta.referenceTemplateId, 'ml_r503_ref');
  assert.equal(kept.template.structure.meta.referenceTemplateName, 'R5-03 私有参考标题');
  assert.equal(kept.template.body_md.includes('> 参考模板：R5-03 私有参考标题'), true);
  // 参考模板被撤回私有：写入前剥离并返回清洗结果
  store.updateTemplate('ml_r503_ref', { visibility: 'private' });
  const strippedByTemplate = store.saveBreakdownTemplate({
    topicId: 'mt_r503_target', templateId: 'ml_ai_r503_a', template: buildDoc(), actor: { id: 'u_owner', role: 'marketing' }
  });
  assertStripped(strippedByTemplate.template, '参考模板私有');
  assertStripped(store.getTemplate(strippedByTemplate.template.id), '参考模板私有落库');
  // 参考模板仍为 team 但其关联选题已私有：同样剥离
  store.updateTemplate('ml_r503_ref', { visibility: 'team' });
  store.updateTopic('mt_r503_ref_topic', { visibility: 'private' });
  const strippedByTopic = store.saveBreakdownTemplate({
    topicId: 'mt_r503_target', templateId: 'ml_ai_r503_a', template: buildDoc(), actor: { id: 'u_owner', role: 'marketing' }
  });
  assertStripped(strippedByTopic.template, '关联选题私有');
  assertStripped(store.getTemplate(strippedByTopic.template.id), '关联选题私有落库');
});

test('R5-01 内存 store setTopicShare 分享到 team 时持久化剥离仍私有参考元数据与标题标注', () => {
  const store = createMarketingStore();
  store.createTopic({
    id: 'mt_r501_ref', title: 'R5-01 私有参考选题', source_type: 'manual', platform: 'douyin',
    business_line: 'general', status: 'idea', visibility: 'private', owner_id: 'u_owner'
  });
  store.createTemplate({
    id: 'ml_r501_ref', name: 'R5-01 私有参考标题', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { hook: 'R5-01 私有参考结构' }, body_md: 'R5-01 私有参考正文', source_asset: 'topic:mt_r501_ref',
    visibility: 'private', owner_id: 'u_owner'
  });
  store.createTopic({
    id: 'mt_r501_collection', title: 'R5-01 旧私有收藏', source_type: 'collection', platform: 'douyin',
    platform_item_id: 'r5-01-store-item', business_line: 'general', status: 'idea', visibility: 'private', owner_id: 'u_owner'
  });
  store.createTemplate({
    id: 'ml_r501_old_tpl', name: 'AI拆解·R5-01 旧私有记录', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: {
      breakdown: { hook3s: ['旧私有钩子'] },
      meta: { topicId: 'mt_r501_collection', referenceTemplateId: 'ml_r501_ref', referenceTemplateName: 'R5-01 私有参考标题' }
    },
    body_md: '# AI 拆解 · R5-01 旧私有收藏\n\n> 生成方式：AI 生成（x） ｜ 生成人：u_owner ｜ 时间：t\n> 参考模板：R5-01 私有参考标题\n\n## 正文\n',
    source_asset: 'topic:mt_r501_collection', visibility: 'private', owner_id: 'u_owner'
  });
  const shared = store.setTopicShare({
    topicId: 'mt_r501_collection',
    topicPatch: { visibility: 'team', owner_id: 'u_owner', shared_by: 'u_owner', shared_at: '2026-12-27T00:00:00.000Z' },
    templateOwnerId: 'u_owner', templateVisibility: 'team', nowIso: '2026-12-27T00:00:00.000Z'
  });
  assert.equal(shared.topic.visibility, 'team');
  assert.equal(shared.templates.length, 1);
  for (const tpl of [shared.templates[0], store.getTemplate('ml_r501_old_tpl')]) {
    assert.equal(tpl.visibility, 'team');
    assert.equal('referenceTemplateId' in tpl.structure.meta, false);
    assert.equal('referenceTemplateName' in tpl.structure.meta, false);
    assert.equal(tpl.structure.meta.topicId, 'mt_r501_collection');
    assert.equal(tpl.body_md.includes('R5-01 私有参考标题'), false);
    assert.equal(tpl.body_md.includes('参考模板：'), false);
    assert.equal(tpl.body_md.includes('## 正文'), true);
  }

  // 参考模板及其关联选题同为 team（同批分享）时保留参考元数据
  store.createTopic({
    id: 'mt_r501_team_ref', title: 'R5-01 团队参考选题', source_type: 'manual', platform: 'douyin',
    business_line: 'general', status: 'idea', visibility: 'team', owner_id: 'u_owner'
  });
  store.createTemplate({
    id: 'ml_r501_team_ref', name: 'R5-01 团队参考标题', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: {}, body_md: 'R5-01 团队参考正文', source_asset: 'topic:mt_r501_team_ref',
    visibility: 'team', owner_id: 'u_owner'
  });
  store.createTopic({
    id: 'mt_r501_collection2', title: 'R5-01 旧私有收藏二', source_type: 'collection', platform: 'douyin',
    platform_item_id: 'r5-01-store-item-2', business_line: 'general', status: 'idea', visibility: 'private', owner_id: 'u_owner'
  });
  store.createTemplate({
    id: 'ml_r501_old_tpl2', name: 'AI拆解·R5-01 旧私有记录二', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { meta: { topicId: 'mt_r501_collection2', referenceTemplateId: 'ml_r501_team_ref', referenceTemplateName: 'R5-01 团队参考标题' } },
    body_md: '# AI 拆解 · R5-01 旧私有收藏二\n\n> 参考模板：R5-01 团队参考标题\n',
    source_asset: 'topic:mt_r501_collection2', visibility: 'private', owner_id: 'u_owner'
  });
  const shared2 = store.setTopicShare({
    topicId: 'mt_r501_collection2',
    topicPatch: { visibility: 'team', owner_id: 'u_owner', shared_by: 'u_owner', shared_at: '2026-12-27T00:00:00.000Z' },
    templateOwnerId: 'u_owner', templateVisibility: 'team', nowIso: '2026-12-27T00:00:00.000Z'
  });
  assert.equal(shared2.templates[0].structure.meta.referenceTemplateId, 'ml_r501_team_ref');
  assert.equal(shared2.templates[0].body_md.includes('> 参考模板：R5-01 团队参考标题'), true);
});
