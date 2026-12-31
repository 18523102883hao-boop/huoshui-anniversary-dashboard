import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { hashPassword } from '../src/auth-core.mjs';
import { createCrmPoolMemoryStore } from '../src/crm-pool-store.mjs';
import {
  buildSyntheticImportFixture, processImportRows, computeCrmImportFingerprint, toPoolLeadDto,
  sanitizeSourceChannel, sanitizeTicketType, buildCrmPoolOverview, addHours, CRM_RECYCLE_REASONS
} from '../src/crm-pool-core.mjs';
import { canAccessCrmPool, canAccessAssessment, canAccessReport } from '../src/rbac-core.mjs';
import { resolveCrmPoolStoreConfig, resolveCrmPoolDialPolicy } from '../src/crm-pool-config.mjs';
import { runCrmPoolRecycleJob } from '../scripts/crm-pool-recycle-job.mjs';
import { resolveAppRoute, normalizeAppRoute } from '../web/src/lib/routes.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'CrmPoolR1Test2026';
const T0 = Date.parse('2026-12-26T02:00:00.000Z');
const STAFF_DEPARTMENTS = '13800000001=huiji,13800000002=yongxun,13800000003=huiji';
const STAFF_DIRECTORY = [
  { id: 'demo_admin', name: '杨馆长', phone: '13800000000', role: 'admin', department: 'admin', active: true },
  { id: 'demo_coach_a', name: '陈教练', phone: '13800000001', role: 'coach', department: 'huiji', active: true },
  { id: 'demo_coach_b', name: '林教练', phone: '13800000002', role: 'coach', department: 'yongxun', active: true },
  { id: 'demo_coach_c', name: '赵教练', phone: '13800000003', role: 'coach', department: 'huiji', active: true },
  { id: 'demo_manager', name: '周经理', phone: '13800000004', role: 'manager', department: 'huiji', active: true },
  { id: 'demo_manager_m', name: '钱经理', phone: '13800000005', role: 'manager', department: 'yongxun', active: true },
  { id: 'demo_left', name: '离职员工', phone: '13800000008', role: 'coach', department: 'huiji', active: false },
  { id: 'demo_marketing', name: '市场部示例', phone: '13800000006', role: 'marketing', department: 'general', active: true }
];

function buildSeed() {
  const seed = demoSeed();
  seed.users.push({ _id: 'demo_advisor', name: '会籍顾问', phone: '13800000011', role: 'coach' });
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_a: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_c: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_advisor: { ...hashed, webRole: 'advisor', isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

async function startServer({
  nowRef = { ms: T0 }, managerDepartments = '13800000004=huiji,13800000005=yongxun', storeOverride = null,
  staffDirectory = STAFF_DIRECTORY, mutateSeed = null, extraConfig = {}
} = {}) {
  const seed = buildSeed();
  if (mutateSeed) mutateSeed(seed);
  const store = createMemoryStore(seed);
  const crmPoolStore = storeOverride || createCrmPoolMemoryStore();
  const handler = createHandler({
    store,
    config: {
      secret: 'test-crm-pool-r1-secret', pepper: '', staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      adminPhones: ['13800000000'], managerPhones: ['13800000004', '13800000005'], marketingPhones: ['13800000006'],
      managerDepartments, crmStaffDepartments: STAFF_DEPARTMENTS, crmStaffDirectory: staffDirectory,
      crmPoolSyntheticOnly: true, crmPoolDialMode: 'simulated', crmPoolStore,
      now: () => nowRef.ms, localPublicMount: true, sessionCacheTtlMs: 0, sessionTtlMs: 365 * 86400 * 1000,
      ...extraConfig
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, store, crmPoolStore, close: () => new Promise((resolve) => server.close(resolve)) };
}
async function loginClient(base, phone, password = TEST_PASSWORD) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, password })
  });
  const loginJson = await loginRes.json().catch(() => ({}));
  assert.equal(loginRes.status, 200, `login ${phone}: ${JSON.stringify(loginJson).slice(0, 160)}`);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie, user: loginJson.data?.user,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method, headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text };
    }
  };
}
async function importFixture(admin) {
  const fixture = (await admin.request('/api/crm-pool/admin/import/synthetic-fixture')).body.data;
  const commit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: fixture.batchId } });
  assert.equal(commit.status, 200, JSON.stringify(commit.body).slice(0, 200));
  return fixture;
}
async function firstPoolId(client, index = 0) {
  const res = await client.request('/api/crm-pool/pool?page=1&pageSize=50');
  return res.body.data.items[index].id;
}

/* ============================== 纯逻辑：M6 / B2 / m5 / m6 ============================== */

test('M6 联络资格必须为严格 boolean true：缺失/null/字符串/数字一律按授权未核实排除', () => {
  const base = {
    name: '合成家长', source: '排卡课', ticket_type: '成人单次票', order_no: 'AUTH-1', consumed_at: '2026-12-01T10:00:00+08:00', redeemed_at: '2026-12-01T12:00:00+08:00'
  };
  const variants = [
    { ...base, phone: '13900040001' }, // missing
    { ...base, phone: '13900040002', authorization_verified: null },
    { ...base, phone: '13900040003', authorization_verified: 'true' },
    { ...base, phone: '13900040004', authorization_verified: 1 },
    { ...base, phone: '13900040005', authorization_verified: false }
  ];
  const report = processImportRows(variants, { batchId: 'AUTH-BATCH', sourceName: '授权测试' });
  assert.equal(report.validFormatRows, 5);
  assert.equal(report.excluded.authorization_unverified, 5);
  assert.equal(report.mergedLeadCount, 0);
  const ok = processImportRows([{ ...base, phone: '13900040006', authorization_verified: true }], { batchId: 'AUTH-BATCH', sourceName: '授权测试' });
  assert.equal(ok.excluded.authorization_unverified, 0);
  assert.equal(ok.mergedLeadCount, 1);
});

test('B2 来源渠道与票种走受控白名单，自由文本中的姓名/手机号不得进入公海 DTO', () => {
  assert.equal(sanitizeSourceChannel('排卡课'), '排卡课');
  assert.equal(sanitizeTicketType('亲子单次票'), '亲子单次票');
  assert.equal(sanitizeSourceChannel('张三13800001234'), '其他');
  assert.equal(sanitizeTicketType('李四13900005678'), '其他');
  const rows = [{
    name: '合成家长', phone: '13900040010', source: '张三13800001234', ticket_type: '李四13900005678',
    order_no: 'FREE-1', consumed_at: '2026-12-01T10:00:00+08:00', redeemed_at: '2026-12-01T12:00:00+08:00', authorization_verified: true
  }];
  const report = processImportRows(rows, { batchId: 'FREE-TEXT', sourceName: '王五13800009999' });
  assert.equal(report.leads.length, 1);
  assert.equal(report.leads[0].source_channel, '其他');
  assert.deepEqual(report.leads[0].ticket_types, ['其他']);
  const reportWithFreeSourceName = processImportRows([{ ...rows[0], source: '', order_no: 'FREE-2' }], { batchId: 'FREE-TEXT', sourceName: '王五13800009999' });
  assert.equal(reportWithFreeSourceName.leads[0].source_channel, '其他');
  // 即使库内已有脏数据，公海 DTO 也必须清洗后输出（不泄露自由文本）
  const dirtyLead = {
    id: 'lead_dirty', pool_status: 'pool', phone: '13900040011', phone_masked: '139****0011', name: '合成家长', name_masked: '合***长',
    source_channel: '张三13800001234', ticket_types: ['李四13900005678'], order_count: 1, is_synthetic: true
  };
  const dto = toPoolLeadDto(dirtyLead, { nowMs: T0 });
  assert.equal(dto.source_channel, '其他');
  assert.deepEqual(dto.ticket_types, ['其他']);
  assert.equal(JSON.stringify(dto).includes('13800001234'), false);
  assert.equal(JSON.stringify(dto).includes('李四'), false);
  assert.equal('phone' in dto, false);
  assert.equal('name' in dto, false);
});

test('m5 看板口径分离与 24h 精确边界：严格 <24h 计达标；累计流水与当前周期分别输出', () => {
  const nowMs = Date.parse('2026-12-27T02:00:00.000Z');
  const leads = [
    // 当前在库：恰好 24h 才首跟 → 不算达标（回收/逾期优先）
    { id: 'a', pool_status: 'claimed', owner_id: 'u1', owner_name: '甲', claimed_at: '2026-12-26T02:00:00.000Z', first_followup_at: '2026-12-27T02:00:00.000Z', last_followup_at: '2026-12-27T02:00:00.000Z' },
    // 当前在库：23h59m59s 首跟 → 达标
    { id: 'b', pool_status: 'claimed', owner_id: 'u1', owner_name: '甲', claimed_at: '2026-12-26T02:00:00.000Z', first_followup_at: '2026-12-27T01:59:59.000Z', last_followup_at: '2026-12-27T01:59:59.000Z' }
  ];
  const logs = [
    { action: 'claim', lead_id: 'a', after_owner_id: 'u1', actor_id: 'u1', actor_name: '甲', created_at: '2026-12-26T02:00:00.000Z' },
    { action: 'return', lead_id: 'a', before_owner_id: 'u1', actor_id: 'u1', created_at: '2026-12-26T03:00:00.000Z' },
    { action: 'recycle', lead_id: 'b', before_owner_id: 'u1', actor_id: 'system', created_at: '2026-12-26T04:00:00.000Z' }
  ];
  const overview = buildCrmPoolOverview({ leads, followups: [], logs, nowMs });
  assert.equal(overview.totals.first_followup_24h, 1, '恰好 24h 边界不计达标');
  assert.equal(overview.funnel.current_cycle.first_followup_24h, 1);
  assert.equal(overview.funnel.current_cycle.held, 2);
  assert.equal(overview.funnel.cumulative.claimed_total, 1);
  assert.equal(overview.funnel.cumulative.returned_total, 2);
  assert.equal(overview.funnel.cumulative.recycled_total, 1);
  assert.equal(overview.totals.claimed_total, 1);
  assert.equal(overview.totals.returned_total, 2);
  assert.equal(overview.owners.find((row) => row.owner_id === 'u1').first_followup_24h, 1);
});

test('m6 内存与 SQL 口径对齐：预约 result 为 null、convert 审计摘要 160 字、固定 72h 冷却不受时区影响', async () => {
  const store = createCrmPoolMemoryStore();
  const fixture = buildSyntheticImportFixture();
  const report = processImportRows(fixture.rows, { batchId: fixture.batchId, sourceName: fixture.sourceName });
  const fp = computeCrmImportFingerprint(report);
  const lead = report.leads[0];
  await store.importBatch({ batchId: fixture.batchId, sourceName: fixture.sourceName, fixtureId: fixture.batchId, fingerprint: fp, leads: [lead], now: new Date(T0).toISOString() });
  await store.claimLead({ leadId: lead.id, actorId: 'u1', actorName: '甲', department: 'huiji', now: new Date(T0).toISOString() });
  const appt = await store.createFollowup({ leadId: lead.id, actorId: 'u1', actorName: '甲', kind: 'appointment', appointmentAt: '2026-12-28T02:00:00.000Z', now: new Date(T0 + 60000).toISOString() });
  assert.equal(appt.followup.result, null);
  const longNote = '成交备注'.repeat(125);
  await store.leadAction({ action: 'convert', leadId: lead.id, actorId: 'u1', actorName: '甲', payload: { note: longNote }, now: new Date(T0 + 120000).toISOString() });
  const log = store._db.logs.find((row) => row.action === 'convert');
  assert.equal(log.reason.length, 160);
  assert.equal(log.detail.note.length, 500);
  // 3 天冷却固定 72 小时（美国夏令时切换期间也精确 +72h）
  const dstStart = Date.parse('2026-03-07T17:00:00.000Z');
  assert.equal(new Date(addHours(dstStart, 72)).toISOString(), '2026-03-10T17:00:00.000Z');
  const lead2 = report.leads[1];
  const lead2Raw = [fixture.rows.find((r) => r.phone === lead2.phone)];
  const lead2Report = processImportRows(lead2Raw, { batchId: 'DST-MEM-BATCH', sourceName: '时区' });
  await store.importBatch({ batchId: 'DST-MEM-BATCH', sourceName: '时区', fixtureId: 'SYN', fingerprint: computeCrmImportFingerprint(lead2Report), leads: [lead2], now: new Date(dstStart).toISOString() });
  await store.claimLead({ leadId: lead2.id, actorId: 'u2', actorName: '乙', department: 'huiji', now: new Date(dstStart).toISOString() });
  const returned = await store.leadAction({ action: 'return', leadId: lead2.id, actorId: 'u2', actorName: '乙', payload: { reason: '未接通' }, now: new Date(dstStart).toISOString() });
  assert.equal(returned.cooldown_until, '2026-03-10T17:00:00.000Z');
});

/* ============================== 配置与调度：B4 / M8 ============================== */

test('M8 启动配置失败关闭：非预览缺令牌不可用；预览/显式 memory 才启用内存；拨号策略默认模拟', () => {
  assert.equal(resolveCrmPoolStoreConfig({}).mode, 'unavailable');
  assert.equal(resolveCrmPoolStoreConfig({ CRM_POOL_STORE_MODE: 'auto' }).mode, 'unavailable');
  assert.equal(resolveCrmPoolStoreConfig({ CRM_POOL_STORE_MODE: 'memory' }).mode, 'memory');
  assert.equal(resolveCrmPoolStoreConfig({ CRM_POOL_PREVIEW: 'true' }).mode, 'memory');
  const incomplete = resolveCrmPoolStoreConfig({ CRM_POOL_UPSTREAM_TOKEN: 'token-only' });
  assert.equal(incomplete.mode, 'unavailable');
  const full = resolveCrmPoolStoreConfig({ CRM_POOL_UPSTREAM_BASE: 'https://example.supabase.co', CRM_POOL_UPSTREAM_API_KEY: 'key', CRM_POOL_UPSTREAM_TOKEN: 'token' });
  assert.equal(full.mode, 'postgrest');
  assert.equal(resolveCrmPoolDialPolicy({}).mode, 'simulated');
  assert.equal(resolveCrmPoolDialPolicy({}).syntheticOnly, true);
  assert.equal(resolveCrmPoolDialPolicy({ CRM_POOL_DIAL_MODE: 'tel' }).mode, 'simulated', '合成试点开启时即使请求 tel 仍强制模拟');
  assert.equal(resolveCrmPoolDialPolicy({ CRM_POOL_DIAL_MODE: 'tel', CRM_POOL_SYNTHETIC_ONLY: 'false' }).mode, 'tel');
});

test('M8 自动回收调度任务幂等、失败关闭且脚本可导入', async () => {
  const store = createCrmPoolMemoryStore();
  const fixture = buildSyntheticImportFixture();
  const report = processImportRows(fixture.rows, { batchId: fixture.batchId, sourceName: fixture.sourceName });
  const lead = report.leads[0];
  await store.importBatch({
    batchId: fixture.batchId, sourceName: fixture.sourceName, fixtureId: fixture.batchId,
    fingerprint: computeCrmImportFingerprint({ ...report, leads: [lead] }), leads: [lead], now: new Date(T0).toISOString()
  });
  await store.claimLead({ leadId: lead.id, actorId: 'u1', actorName: '甲', department: 'huiji', now: new Date(T0).toISOString() });
  const quiet = { log() {}, error() {} };
  const first = await runCrmPoolRecycleJob({ store, now: new Date(T0 + 24 * 3600000).toISOString(), logger: quiet });
  assert.equal(first.recycled, 1);
  assert.equal(first.leadIds[0], lead.id);
  const second = await runCrmPoolRecycleJob({ store, now: new Date(T0 + 25 * 3600000).toISOString(), logger: quiet });
  assert.equal(second.recycled, 0);
  const log = store._db.logs.find((row) => row.action === 'recycle');
  assert.equal(log.reason, CRM_RECYCLE_REASONS.no_first_followup_24h);
  await assert.rejects(() => runCrmPoolRecycleJob({ store: null, logger: quiet }), (error) => error.code === 'NOT_CONFIGURED');
  const script = await readFile(new URL('../scripts/crm-pool-recycle-job.mjs', import.meta.url), 'utf8');
  assert.match(script, /crm_pool_recycle/);
  assert.match(script, /CRM_POOL_UPSTREAM_TOKEN|resolveCrmPoolStoreConfig/);
  assert.doesNotMatch(script, /console\.log\([^)]*token/i);
});

/* ============================== B1 回滚反例 + M7 批次指纹/空批 + B2 HTTP ============================== */

test('B1 内存/HTTP 回滚反例：先退回、主管回池、自动回收、领取后回滚一律 409 且不删除客户', async () => {
  const nowRef = { ms: T0 };
  const srv = await startServer({ nowRef });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const fixture = await importFixture(admin);
    const ids = [];
    for (let i = 0; i < 6; i += 1) ids.push(await firstPoolId(coachA, i));

    // 1) 领取 → 无跟进退回 → 回滚拒绝
    await coachA.request(`/api/crm-pool/leads/${ids[0]}/claim`, { method: 'POST', body: {} });
    const ret = await coachA.request(`/api/crm-pool/leads/${ids[0]}/return`, { method: 'POST', body: { reason: '未接通' } });
    assert.equal(ret.status, 200);
    assert.equal(ret.body.data.ok, true);
    assert.equal(ret.body.data.action, 'return');
    assert.equal(JSON.stringify(ret.body).includes('1390002'), false, 'B2 退回响应不得含明文手机号');
    assert.equal(JSON.stringify(ret.body).includes('合成家长'), false, 'B2 退回响应不得含明文姓名');
    const rb1 = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    assert.equal(rb1.status, 409);
    assert.equal(rb1.body.code, 'ROLLBACK_BLOCKED');
    assert.equal(srv.crmPoolStore._db.leads.length, 325);

    // 2) 领取 → 主管回池 → 回滚拒绝
    await coachA.request(`/api/crm-pool/leads/${ids[1]}/claim`, { method: 'POST', body: {} });
    const ar = await admin.request(`/api/crm-pool/leads/${ids[1]}/admin-return`, { method: 'POST', body: { note: '回池' } });
    assert.equal(ar.status, 200);
    assert.equal(ar.body.data.ok, true);
    assert.equal(ar.body.data.action, 'admin_return');
    assert.equal(JSON.stringify(ar.body).includes('1390002'), false, 'B2 主管回池响应不得含明文手机号');
    const rb2 = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    assert.equal(rb2.status, 409);
    assert.equal(rb2.body.code, 'ROLLBACK_BLOCKED');
    assert.equal(srv.crmPoolStore._db.leads.length, 325);

    // 3) 领取 → 逾期自动回收 → 回滚拒绝
    await coachA.request(`/api/crm-pool/leads/${ids[2]}/claim`, { method: 'POST', body: {} });
    nowRef.ms = T0 + 24 * 3600000;
    const rec = await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    assert.ok(rec.body.data.leadIds.includes(ids[2]));
    const rb3 = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    assert.equal(rb3.status, 409);
    assert.equal(rb3.body.code, 'ROLLBACK_BLOCKED');
    assert.equal(srv.crmPoolStore._db.leads.length, 325);

    // 4) 领取（仍在库）→ 回滚拒绝且领取审计保留
    nowRef.ms = T0 + 3 * 86400000;
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[3]}/claim`, { method: 'POST', body: {} })).status, 200);
    const rb4 = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    assert.equal(rb4.status, 409);
    assert.equal(rb4.body.code, 'ROLLBACK_BLOCKED');
    assert.equal(srv.crmPoolStore._db.leads.length, 325);
    assert.ok(srv.crmPoolStore._db.logs.some((row) => row.lead_id === ids[3] && row.action === 'claim'));
  } finally { await srv.close(); }
});

test('M7 批次指纹与空批：同批不同指纹 409 BATCH_CONFLICT；空批 400 EMPTY_IMPORT_BATCH；幂等返回已存摘要与批次内计数', async () => {
  const store = createCrmPoolMemoryStore();
  const tiny = [{
    id: 'lead_meta_1', phone: '13900041001', phone_masked: '139****1001', name: '合成甲', name_masked: '合*甲',
    source_channel: '排卡课', ticket_types: ['成人单次票'],
    orders: [{ order_no: 'META-1', dedupe_key: 'douyin:META-1', ticket_type: '成人单次票', source: '排卡课', consumed_at: '2026-12-26T02:00:00.000Z', redeemed_at: '2026-12-26T02:00:00.000Z' }]
  }];
  const fp1 = computeCrmImportFingerprint({ batchId: 'META-BATCH', sourceName: '摘要测试', leads: tiny });
  const first = await store.importBatch({ batchId: 'META-BATCH', sourceName: '摘要测试', fixtureId: 'SYN', fingerprint: fp1, leads: tiny, actorId: 'admin', actorName: '总监', now: new Date(T0).toISOString() });
  assert.equal(first.insertedLeads, 1);
  assert.equal(first.batchCounts.leads, 1);
  const idem = await store.importBatch({ batchId: 'META-BATCH', sourceName: '摘要测试', fixtureId: 'SYN', fingerprint: fp1, leads: tiny, actorId: 'admin', actorName: '总监', now: new Date(T0).toISOString() });
  assert.equal(idem.idempotent, true);
  assert.equal(idem.summary.leads, 1);
  assert.equal(idem.batchCounts.leads, 1);
  assert.equal(idem.insertedLeads, 0);
  const conflict = await store.importBatch({ batchId: 'META-BATCH', sourceName: '不同内容', fingerprint: computeCrmImportFingerprint({ batchId: 'META-BATCH', sourceName: '不同内容', leads: tiny.map((l) => ({ ...l, name: '另一个人' })) }), leads: [{ ...tiny[0], name: '另一个人', phone: '13900041002' }], actorId: 'admin', actorName: '总监', now: new Date(T0).toISOString() }).catch((error) => error);
  assert.equal(conflict.code, 'BATCH_CONFLICT');
  const empty = await store.importBatch({ batchId: 'EMPTY-BATCH-1', sourceName: '空批', fingerprint: fp1, leads: [], actorId: 'admin', actorName: '总监', now: new Date(T0).toISOString() }).catch((error) => error);
  assert.equal(empty.code, 'EMPTY_IMPORT_BATCH');
  assert.equal(store._db.logs.some((row) => row.batch_id === 'EMPTY-BATCH-1'), false, '空批不得登记批次 ID');
  // HTTP 仅受理受控夹具 ID：错误夹具拒绝，携带任意 rows 也按夹具生成
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const fixture = (await admin.request('/api/crm-pool/admin/import/synthetic-fixture')).body.data;
    const bad = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: 'OTHER', batchId: 'OTHER', rows: [{ name: '外部明文', phone: '13800009999' }] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'INVALID_FIXTURE');
    const commit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: fixture.batchId, rows: [{ name: '外部明文', phone: '13800009999', source: '外部' }] } });
    assert.equal(commit.status, 200);
    assert.equal(commit.body.data.insertedLeads, 325);
    assert.equal(commit.body.data.report.fingerprint.length, 64);
    assert.equal(srv.crmPoolStore._db.leads.some((lead) => lead.phone === '13800009999'), false);
    const again = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: fixture.batchId } });
    assert.equal(again.status, 200);
    assert.equal(again.body.data.idempotent, true);
    assert.equal(again.body.data.summary.leads, 325);
    assert.equal(again.body.data.report.mergedLeadCount, 325);
    assert.equal(again.body.data.reconcile.ok, true);
  } finally { await srv.close(); }
});

/* ============================== B4 / M2 / M3 / M4 / M5 / M10 / M11 ============================== */

test('B4 服务器下发 dialPolicy 与 is_synthetic；合成客户在任何终端只允许模拟拨号', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    const boot = await coachA.request('/api/crm-pool/bootstrap');
    assert.deepEqual(boot.body.data.dialPolicy, { mode: 'simulated', syntheticOnly: true });
    assert.equal(boot.body.data.pool.every((item) => item.is_synthetic === true), true);
    const id = await firstPoolId(coachA, 0);
    const claimed = await coachA.request(`/api/crm-pool/leads/${id}/claim`, { method: 'POST', body: {} });
    assert.equal(claimed.status, 200);
    assert.equal(JSON.stringify(claimed.body).includes('1390002'), false, 'N4 领取写响应不得含明文手机号');
    const detail = await coachA.request(`/api/crm-pool/leads/${id}`);
    assert.equal(detail.body.data.lead.is_synthetic, true);
    assert.deepEqual(claimed.body.data.dialPolicy, undefined);
    assert.deepEqual(detail.body.data.dialPolicy, { mode: 'simulated', syntheticOnly: true });
    assert.deepEqual(boot.body.data.dialPolicy, { mode: 'simulated', syntheticOnly: true });
    // 静态核查：前端已移除 UA/webdriver 兜底和硬编码号段，只用服务端策略 + is_synthetic
    const page = await readFile(new URL('../web/src/pages/CrmPoolPage.tsx', import.meta.url), 'utf8');
    assert.equal(page.includes('navigator.webdriver'), false);
    assert.equal(/realDeviceMobile|iPhone\|Android\|Mobile/.test(page), false);
    assert.equal(page.includes('1380000xxxx'), false);
    assert.match(page, /dialPolicy\.mode === 'tel' && !synthetic/);
    assert.match(page, /is_synthetic/);
  } finally { await srv.close(); }
});

test('M2/M3 经理无部门映射失败关闭；跨部门 403；转交目标仅可信在职 CRM 目录内；批量原子不部分成功', async () => {
  // 无部门映射经理（未列入 managerDepartments → resolveManagerDepartment 返回 general）失败关闭
  const srvNoDept = await startServer({ managerDepartments: '13800000004=huiji' });
  try {
    const managerM = await loginClient(srvNoDept.base, '13800000005');
    const boot = await managerM.request('/api/crm-pool/bootstrap');
    assert.equal(boot.status, 403);
    assert.equal(boot.body.code, 'DEPARTMENT_UNMAPPED');
    assert.equal((await managerM.request('/api/crm-pool/admin/overview')).status, 403);
  } finally { await srvNoDept.close(); }

  const nowRef = { ms: T0 };
  const srv = await startServer({ nowRef });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const coachB = await loginClient(srv.base, DEMO_ACCOUNTS.coachB.phone);
    await importFixture(admin);
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.push(await firstPoolId(coachA, i));
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[0]}/claim`, { method: 'POST', body: {} })).status, 200);
    assert.equal((await coachB.request(`/api/crm-pool/leads/${ids[1]}/claim`, { method: 'POST', body: {} })).status, 200);
    // 会籍经理跨部门读明文/操作泳训客户一律 403；管理员可查看
    const cross = await manager.request(`/api/crm-pool/leads/${ids[1]}`);
    assert.equal(cross.status, 403);
    assert.equal(cross.body.code, 'CROSS_DEPARTMENT');
    assert.equal((await manager.request(`/api/crm-pool/leads/${ids[1]}/admin-return`, { method: 'POST', body: {} })).status, 403);
    assert.equal((await admin.request(`/api/crm-pool/leads/${ids[1]}`)).status, 200);
    // 转交目标校验：不存在/停用/无 CRM 权限/系统账号 → 400；经理转他部门 → 403
    for (const target of ['ghost', 'demo_left', 'demo_marketing', 'system_auto']) {
      const res = await admin.request(`/api/crm-pool/leads/${ids[0]}/transfer`, { method: 'POST', body: { toOwnerId: target } });
      assert.equal(res.status, 400, `目标 ${target} 应 400: ${res.text.slice(0, 120)}`);
      assert.equal(res.body.code, 'TARGET_NOT_ELIGIBLE');
    }
    const outDept = await manager.request(`/api/crm-pool/leads/${ids[0]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b' } });
    assert.equal(outDept.status, 403);
    assert.equal(outDept.body.code, 'TARGET_OUT_OF_DEPARTMENT');
    // 前端下拉来源：可信在职目录含 0 在库员工（coachC），排除停用/市场部/系统
    const overview = await admin.request('/api/crm-pool/admin/overview');
    const staffIds = overview.body.data.staff.map((item) => item.id);
    assert.ok(staffIds.includes('demo_coach_c'), '从未领过客户的在职员工也应出现在下拉');
    assert.equal(staffIds.includes('demo_left'), false);
    assert.equal(staffIds.includes('demo_marketing'), false);
    assert.equal(staffIds.some((id) => id === 'system' || id.startsWith('system_')), false);
    const managerOverview = await manager.request('/api/crm-pool/admin/overview');
    assert.equal(managerOverview.body.data.staff.every((item) => item.department === 'huiji'), true);
    assert.equal(managerOverview.body.data.owners.some((row) => row.owner_id === 'demo_coach_b'), false);
    // 批量回池/转交原子：目标容量不足时整批 409 且源归属人客户全部保留
    const extra = [];
    for (let i = 5; i < 25; i += 1) extra.push(await firstPoolId(coachA, i));
    // 让 coachB 持有 2 个，coachC 先持有 19 个（huiji 经理可操作 coachC）
    const coachC = await loginClient(srv.base, '13800000003');
    let cClaimed = 0;
    for (let page = 1; page <= 5 && cClaimed < 19; page += 1) {
      const pageRes = await coachA.request(`/api/crm-pool/pool?page=${page}&pageSize=50`);
      for (const item of pageRes.body.data.items) {
        if (cClaimed >= 19) break;
        if (!item.claimable) continue;
        if ([ids[0], ids[1]].includes(item.id)) continue;
        if ((await coachC.request(`/api/crm-pool/leads/${item.id}/claim`, { method: 'POST', body: {} })).status === 200) cClaimed += 1;
      }
    }
    assert.equal(cClaimed, 19);
    const extraB = [];
    for (let page = 1; page <= 5 && extraB.length < 1; page += 1) {
      const pageRes = await coachA.request(`/api/crm-pool/pool?page=${page}&pageSize=50`);
      for (const item of pageRes.body.data.items) {
        if (extraB.length >= 1) break;
        if (!item.claimable || [ids[0], ids[1]].includes(item.id)) continue;
        const res = await coachB.request(`/api/crm-pool/leads/${item.id}/claim`, { method: 'POST', body: {} });
        if (res.status === 200) extraB.push(item.id);
      }
    }
    assert.equal(extraB.length, 1);
    const fullTransfer = await admin.request('/api/crm-pool/admin/owners/demo_coach_b/transfer-all', { method: 'POST', body: { toOwnerId: 'demo_coach_c', note: '容量不足' } });
    assert.equal(fullTransfer.status, 409);
    assert.equal(fullTransfer.body.code, 'CAPACITY_LIMIT_REACHED');
    assert.equal(srv.crmPoolStore._db.leads.filter((lead) => lead.owner_id === 'demo_coach_b' && lead.pool_status === 'claimed').length, 2, '失败不得部分转交');
    assert.equal(srv.crmPoolStore._db.leads.filter((lead) => lead.owner_id === 'demo_coach_c' && lead.pool_status === 'claimed').length, 19);
    // 释放 coachC 一个名额后批量转交成功
    const ownedC = srv.crmPoolStore._db.leads.find((lead) => lead.owner_id === 'demo_coach_c' && lead.pool_status === 'claimed');
    assert.equal((await manager.request(`/api/crm-pool/leads/${ownedC.id}/convert`, { method: 'POST', body: { note: '释放名额' } })).status, 200);
    const okTransfer = await admin.request('/api/crm-pool/admin/owners/demo_coach_b/transfer-all', { method: 'POST', body: { toOwnerId: 'demo_coach_c', note: '交接' } });
    assert.equal(okTransfer.status, 200);
    assert.equal(okTransfer.body.data.affected, 2);
    assert.equal(srv.crmPoolStore._db.leads.filter((lead) => lead.owner_id === 'demo_coach_b' && lead.pool_status === 'claimed').length, 0);
  } finally { await srv.close(); }
});

test('M4/M5 管理看板：actor.canImport 仅总监；四个导入 API 经理全部 403；公海服务端分页筛选；无全表 list 拉取', async () => {
  const nowRef = { ms: T0 };
  const store = createCrmPoolMemoryStore();
  const srv = await startServer({ nowRef, storeOverride: store });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const adminBoot = await admin.request('/api/crm-pool/bootstrap');
    assert.equal(adminBoot.body.data.actor.canImport, true);
    const mgrBoot = await manager.request('/api/crm-pool/bootstrap');
    assert.equal(mgrBoot.body.data.actor.canImport, false);
    assert.equal(mgrBoot.body.data.actor.canManage, true);
    const coachBoot = await coachA.request('/api/crm-pool/bootstrap');
    assert.equal(coachBoot.body.data.actor.canImport, false);
    for (const [method, path, body] of [
      ['GET', '/api/crm-pool/admin/import/synthetic-fixture', undefined],
      ['POST', '/api/crm-pool/import/precheck', { fixtureId: 'SYN-BATCH-20261226-01' }],
      ['POST', '/api/crm-pool/import/commit', { fixtureId: 'SYN-BATCH-20261226-01' }],
      ['POST', '/api/crm-pool/import/rollback', { batchId: 'SYN-BATCH-20261226-01' }]
    ]) {
      const res = await manager.request(path, { method, ...(body ? { body } : {}) });
      assert.equal(res.status, 403, `经理调用 ${method} ${path} 应 403`);
    }
    await importFixture(admin);
    // M5：将全表 list 方法改为抛错，证明 bootstrap/pool/detail/overview/import 不再调用全表/全日志拉取
    store.list = async () => { throw new Error('FULL_TABLE_LIST_MUST_NOT_BE_CALLED'); };
    const boot = await coachA.request('/api/crm-pool/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.body.data.pool.length, 30);
    assert.equal(boot.body.data.poolPaging.total, 325);
    const p1 = await coachA.request('/api/crm-pool/pool');
    assert.equal(p1.status, 200);
    assert.equal(p1.body.data.items.length, 30);
    assert.equal(p1.body.data.total, 325);
    assert.equal(p1.body.data.pageSize, 30);
    const p3 = await coachA.request('/api/crm-pool/pool?page=3&pageSize=30');
    assert.equal(p3.body.data.items.length, 30);
    assert.equal(p3.body.data.page, 3);
    const max = await coachA.request('/api/crm-pool/pool?pageSize=500');
    assert.equal(max.body.data.pageSize, 50);
    assert.equal(max.body.data.items.length, 50);
    const filtered = await coachA.request('/api/crm-pool/pool?source=其他表&search=139****&pageSize=50');
    assert.equal(filtered.body.data.items.every((item) => item.source_channel === '其他表'), true);
    const none = await coachA.request('/api/crm-pool/pool?search=NOT-EXIST-999');
    assert.equal(none.body.data.total, 0);
    assert.equal((await coachA.request('/api/crm-pool/pool?status=bogus')).status, 400);
    // status=claimed 的公海接口仅可看本人名下客户，不泄露他人
    const id0 = p1.body.data.items[0].id;
    const id1 = p1.body.data.items[1].id;
    await coachA.request(`/api/crm-pool/leads/${id0}/claim`, { method: 'POST', body: {} });
    const coachBOwn = await (await loginClient(srv.base, DEMO_ACCOUNTS.coachB.phone)).request('/api/crm-pool/pool?status=claimed&pageSize=50');
    assert.equal(coachBOwn.body.data.items.some((item) => item.id === id0), false);
    const coachAOwn = await coachA.request('/api/crm-pool/pool?status=claimed&pageSize=50');
    assert.equal(coachAOwn.body.data.items.some((item) => item.id === id0), true);
    // 详情单记录 RPC
    const detail = await coachA.request(`/api/crm-pool/leads/${id0}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.lead.id, id0);
    const detailOther = await coachA.request(`/api/crm-pool/leads/${id1}`);
    assert.equal(detailOther.body.data.masked, true);
    const overview = await admin.request('/api/crm-pool/admin/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.body.data.totals.pool_remaining, 324);
    assert.ok(overview.body.data.activeLeads.length <= 50);
    assert.ok(overview.body.data.funnel.current_cycle && overview.body.data.funnel.cumulative);
  } finally { await srv.close(); }
});

test('M2/m4 详情领取限制与列表一致：容量/逾期阻止时详情也给出相同可领原因', async () => {
  const nowRef = { ms: T0 };
  const srv = await startServer({ nowRef });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    // 领取 20 个
    const claimed = [];
    for (let page = 1; page <= 10 && claimed.length < 20; page += 1) {
      const res = await coachA.request(`/api/crm-pool/pool?page=${page}&pageSize=50`);
      for (const item of res.body.data.items) {
        if (claimed.length >= 20) break;
        if (!item.claimable) continue;
        if ((await coachA.request(`/api/crm-pool/leads/${item.id}/claim`, { method: 'POST', body: {} })).status === 200) claimed.push(item.id);
      }
    }
    assert.equal(claimed.length, 20);
    const list = await coachA.request('/api/crm-pool/pool?page=1&pageSize=50');
    const candidate = list.body.data.items.find((item) => !claimed.includes(item.id));
    assert.equal(candidate.claimable, false);
    assert.equal(candidate.claim_block_reason, 'CAPACITY_LIMIT_REACHED');
    const detail = await coachA.request(`/api/crm-pool/leads/${candidate.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.lead.claimable, false);
    assert.equal(detail.body.data.lead.claim_block_reason, 'CAPACITY_LIMIT_REACHED');
    assert.equal(detail.body.data.permissions.can_claim, false);
    assert.equal(detail.body.data.permissions.claim_block_reason, 'CAPACITY_LIMIT_REACHED');
    const write = await coachA.request(`/api/crm-pool/leads/${candidate.id}/claim`, { method: 'POST', body: {} });
    assert.equal(write.status, 409);
    assert.equal(write.body.code, 'CAPACITY_LIMIT_REACHED');
  } finally { await srv.close(); }
});

test('M10 CRM 与体测能力解耦：顾问仅 CRM 可访问且无体测权限；普通教练两者皆有；actor 输出独立 capabilities', async () => {
  assert.equal(canAccessCrmPool({ role: 'coach', accountRole: 'advisor' }), true);
  assert.equal(canAccessAssessment({ role: 'coach', accountRole: 'advisor' }), false);
  assert.equal(canAccessCrmPool({ role: 'coach', accountRole: 'sales' }), true);
  assert.equal(canAccessAssessment({ role: 'coach', accountRole: 'sales' }), false);
  assert.equal(canAccessCrmPool({ role: 'coach', accountRole: 'coach' }), true);
  assert.equal(canAccessAssessment({ role: 'coach', accountRole: 'coach' }), true);
  assert.equal(canAccessCrmPool({ role: 'marketing' }), false);
  assert.equal(canAccessAssessment({ role: 'marketing' }), false);
  assert.equal(canAccessCrmPool({ role: 'admin', isAdmin: true }), true);
  assert.equal(canAccessAssessment({ role: 'admin', isAdmin: true }), true);
  assert.equal(canAccessCrmPool({ role: 'manager', isManager: true }), true);
  assert.equal(canAccessAssessment({ role: 'manager', isManager: true }), true);

  assert.equal(canAccessReport({ role: 'coach', accountRole: 'advisor' }), true);
  assert.equal(canAccessReport({ role: 'coach', accountRole: 'sales' }), true);
  assert.equal(canAccessReport({ role: 'coach', accountRole: 'staff' }), true);
  assert.equal(canAccessReport({ role: 'coach', accountRole: 'coach' }), true);
  assert.equal(canAccessReport({ role: 'admin', isAdmin: true }), true);
  assert.equal(canAccessReport({ role: 'marketing' }), false);
  assert.equal(canAccessReport(null), false);

  const srv = await startServer();
  try {
    const advisor = await loginClient(srv.base, '13800000011', TEST_PASSWORD);
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone, TEST_PASSWORD);
    assert.deepEqual(advisor.user.capabilities, { crmPool: true, assessment: false, report: true });
    assert.deepEqual(coach.user.capabilities, { crmPool: true, assessment: true, report: true });
    const advisorCrm = await advisor.request('/api/crm-pool/bootstrap');
    assert.equal(advisorCrm.status, 200);
    assert.equal(advisorCrm.body.data.actor.canManage, false);
    assert.equal((await advisor.request('/api/assessment/bootstrap')).status, 403, '顾问不应具备体测业务权限');
    assert.equal((await coach.request('/api/assessment/bootstrap')).status, 200);
    const advisorMe = await advisor.request('/api/auth/me');
    assert.deepEqual(advisorMe.body.data.user.capabilities, { crmPool: true, assessment: false, report: true });
  } finally { await srv.close(); }
});

test('M11 统一路由规范化：物理路径 / hash 深链 / 查询串 / 刷新 解析为同一逻辑路由', () => {
  assert.equal(resolveAppRoute({ pathname: '/assessment/crm-pool', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/', hash: '#/crm-pool' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment', hash: '#/crm-pool/' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/crm-pool/', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/', hash: '#/crm-pool?crmTab=pool' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/', hash: '' }), '/');
  assert.equal(resolveAppRoute({ pathname: '/assessment', hash: '#/' }), '/');
  assert.equal(resolveAppRoute({ pathname: '/assessment/overview', hash: '' }), '/overview');
  assert.equal(resolveAppRoute({ pathname: '/assessment/', hash: '#/overview' }), '/overview');
  assert.equal(normalizeAppRoute('/assessment//crm-pool///'), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/', hash: '' }), '/');
  // 注意：以上纯函数调用不涉及 browser；hash 由浏览器拆分到 location.hash
});

/* ============================== R3：N1 / N4 / N5 / N6 / N7 / N8 / N9 / N10 / N12 / N13 ============================== */

async function waitForGate(gate, timeoutMs = 3000) {
  const start = Date.now();
  while (!gate.hit) {
    if (Date.now() - start > timeoutMs) throw new Error('waitForGate timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('N1 经理跨部门写授权在行锁内复验：前置检查暂停期间总监跨部转交后 admin-return/transfer/convert/bulk 全部 403 且归属不变', async () => {
  const store = createCrmPoolMemoryStore();
  let gate = null;
  const originalGetDetail = store.getLeadDetail.bind(store);
  const originalListPage = store.listPage.bind(store);
  store.getLeadDetail = async (options = {}) => {
    const result = await originalGetDetail(options);
    if (gate && gate.kind === 'detail' && gate.actorId === options.actorId) {
      const active = gate;
      active.hit = true;
      await active.promise;
    }
    return result;
  };
  store.listPage = async (query = {}) => {
    const result = await originalListPage(query);
    if (gate && gate.kind === 'list' && query.ownerId === gate.ownerId && query.status === 'claimed') {
      const active = gate;
      active.hit = true;
      await active.promise;
    }
    return result;
  };
  const arm = (spec) => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    gate = { ...spec, hit: false, promise, release };
    return gate;
  };
  const srv = await startServer({ storeOverride: store });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const manager = await loginClient(srv.base, '13800000004');
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    const pool = (await coachA.request('/api/crm-pool/pool?page=1&pageSize=50')).body.data.items;
    const claimedIds = [];
    for (const item of pool) {
      if (claimedIds.length >= 14) break;
      if ((await coachA.request(`/api/crm-pool/leads/${item.id}/claim`, { method: 'POST', body: {} })).status === 200) claimedIds.push(item.id);
    }
    assert.ok(claimedIds.length >= 12, `prepared claims: ${claimedIds.length}`);

    async function raceSingle(path, body) {
      const leadId = claimedIds.shift();
      const activeGate = arm({ kind: 'detail', actorId: 'demo_manager' });
      const pending = manager.request(`/api/crm-pool/leads/${leadId}/${path}`, { method: 'POST', body });
      await waitForGate(activeGate);
      const moved = await admin.request(`/api/crm-pool/leads/${leadId}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b', toOwnerName: '林教练', note: 'R3 跨部竞态' } });
      assert.equal(moved.status, 200, JSON.stringify(moved.body).slice(0, 200));
      activeGate.release();
      const res = await pending;
      assert.equal(res.status, 403, `${path} 应 403: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'FORBIDDEN_DEPARTMENT');
      const current = store._db.leads.find((lead) => lead.id === leadId);
      assert.equal(current.owner_id, 'demo_coach_b', `${path} 不得改动归属`);
      assert.equal(current.department, 'yongxun');
      assert.equal(current.pool_status, 'claimed');
    }

    await raceSingle('admin-return', { note: '主管回池竞态' });
    await raceSingle('convert', { note: '主管成交竞态' });
    await raceSingle('transfer', { toOwnerId: 'demo_coach_c', note: '经理转交竞态' });

    // 人员批量：经理前置检查后暂停，总监跨部转交源归属人一客户 → 旧批量回池/批量转交均 403 且其余客户不被改动
    for (const action of ['return-all', 'transfer-all']) {
      const remainingBefore = store._db.leads.filter((lead) => lead.owner_id === 'demo_coach_a' && lead.pool_status === 'claimed');
      assert.ok(remainingBefore.length >= 2);
      const activeGate = arm({ kind: 'list', ownerId: 'demo_coach_a' });
      const pending = manager.request(`/api/crm-pool/admin/owners/demo_coach_a/${action}`, {
        method: 'POST', body: action === 'transfer-all' ? { toOwnerId: 'demo_coach_c', note: '批量竞态' } : { note: '批量回池竞态' }
      });
      await waitForGate(activeGate);
      const victim = remainingBefore[0];
      const moved = await admin.request(`/api/crm-pool/leads/${victim.id}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b', note: 'R3 批量前竞态' } });
      assert.equal(moved.status, 200);
      activeGate.release();
      const res = await pending;
      assert.equal(res.status, 403, `${action} 应 403: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'FORBIDDEN_DEPARTMENT');
      const after = store._db.leads.find((lead) => lead.id === victim.id);
      assert.equal(after.owner_id, 'demo_coach_b');
      assert.equal(after.department, 'yongxun');
      assert.equal(after.pool_status, 'claimed');
      for (const lead of remainingBefore.slice(1)) {
        const row = store._db.leads.find((item) => item.id === lead.id);
        assert.equal(row.owner_id, 'demo_coach_a', `${action} 失败不得部分改动其余客户`);
        assert.equal(row.pool_status, 'claimed');
      }
    }
  } finally { gate?.release?.(); await srv.close(); }
});

test('N4 全部写动作响应零明文 PII：仅返回最小确认载荷，完整资料经受控详情 GET 获取', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    const pool = (await coachA.request('/api/crm-pool/pool?page=1&pageSize=50')).body.data.items;
    const ids = pool.slice(0, 8).map((item) => item.id);
    const responses = [];
    const scan = (label, res) => {
      assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.body).slice(0, 200)}`);
      assert.equal(/1390002\d{4}/.test(res.text), false, `${label} 不得含明文手机号`);
      assert.equal(/合成家长/.test(res.text), false, `${label} 不得含明文姓名`);
      if (label === 'followup' || label === 'appointment') {
        assert.deepEqual(Object.keys(res.body.data.lead), ['updated_at']);
        assert.ok(Number.isFinite(Date.parse(res.body.data.lead.updated_at)));
      } else {
        assert.equal(res.body.data?.lead, undefined, `${label} 不得返回详情 lead`);
      }
      responses.push({ label, keys: Object.keys(res.body.data || {}) });
    };
    for (const id of ids.slice(0, 6)) scan('claim', await coachA.request(`/api/crm-pool/leads/${id}/claim`, { method: 'POST', body: {} }));
    scan('followup', await coachA.request(`/api/crm-pool/leads/${ids[0]}/followups`, { method: 'POST', body: { result: 'connected', note: 'R3 跟进' } }));
    scan('appointment', await coachA.request(`/api/crm-pool/leads/${ids[0]}/appointment`, { method: 'POST', body: { appointmentAt: '2026-12-28T02:00:00.000Z', appointmentNote: 'R3 预约' } }));
    scan('convert', await coachA.request(`/api/crm-pool/leads/${ids[0]}/convert`, { method: 'POST', body: { note: 'R3 成交' } }));
    scan('stop', await coachA.request(`/api/crm-pool/leads/${ids[1]}/stop`, { method: 'POST', body: { reason: '主动停联' } }));
    scan('transfer', await admin.request(`/api/crm-pool/leads/${ids[2]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b', note: 'R3 转交' } }));
    scan('admin-return', await admin.request(`/api/crm-pool/leads/${ids[3]}/admin-return`, { method: 'POST', body: { note: 'R3 回池' } }));
    scan('return', await coachA.request(`/api/crm-pool/leads/${ids[4]}/return`, { method: 'POST', body: { reason: '暂无意向' } }));
    // 写成功后受控详情 GET 仍返回完整信息（归属人/管理员），前端据此刷新展示
    const detail = await coachA.request(`/api/crm-pool/leads/${ids[5]}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.lead.phone.startsWith('1390002'), true);
    assert.ok(responses.length >= 12);
  } finally { await srv.close(); }
});

test('N5 转交目录二次核验权威账号库：目录内不存在/已停用/无 CRM 权限账号均拒绝', async () => {
  const staffDirectory = [
    ...STAFF_DIRECTORY,
    { id: 'ghost_in_directory', name: '幽灵账号', phone: '13800009999', role: 'coach', department: 'huiji', active: true },
    { id: 'demo_disabled_user', name: '已停用账号', phone: '13800000009', role: 'coach', department: 'huiji', active: true },
    { id: 'demo_marketing', name: '伪装为教练的市场账号', phone: '13800000006', role: 'coach', department: 'huiji', active: true }
  ];
  const srv = await startServer({
    staffDirectory,
    mutateSeed: (seed) => {
      seed.users.push({ _id: 'demo_disabled_user', name: '已停用账号', phone: '13800000009', role: 'coach' });
      seed.auth.demo_disabled_user = { ...seed.auth.demo_admin, disabled: true };
    }
  });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    const leadId = await firstPoolId(coachA, 0);
    for (const target of ['ghost_in_directory', 'demo_disabled_user', 'demo_marketing']) {
      const res = await admin.request(`/api/crm-pool/leads/${leadId}/transfer`, { method: 'POST', body: { toOwnerId: target } });
      assert.equal(res.status, 400, `${target} 应 400: ${res.text.slice(0, 160)}`);
      assert.equal(res.body.code, 'TARGET_NOT_ELIGIBLE');
    }
    const overview = await admin.request('/api/crm-pool/admin/overview');
    const staffIds = overview.body.data.staff.map((item) => item.id);
    assert.equal(staffIds.includes('ghost_in_directory'), false);
    assert.equal(staffIds.includes('demo_disabled_user'), false);
    assert.equal(staffIds.includes('demo_marketing'), false);
    assert.equal(staffIds.includes('demo_coach_b'), true);
  } finally { await srv.close(); }
});

test('N6 经理 overview 彻底剪裁 batches：经理 batches=[]，总监保留导入批次摘要', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const manager = await loginClient(srv.base, '13800000004');
    await importFixture(admin);
    const adminOverview = await admin.request('/api/crm-pool/admin/overview');
    const managerOverview = await manager.request('/api/crm-pool/admin/overview');
    assert.equal(adminOverview.status, 200);
    assert.ok(adminOverview.body.data.batches.length >= 1);
    assert.equal(managerOverview.status, 200);
    assert.deepEqual(managerOverview.body.data.batches, []);
    assert.equal(managerOverview.text.includes('SYN-BATCH-20261226-01'), false, '经理响应不得出现批次 ID 明细');
  } finally { await srv.close(); }
});

test('N7 工作列表在库不截断 + 历史独立分页 + 详情有界 + 导入上下文定向查询', async () => {
  const nowIso = new Date(T0).toISOString();
  const claimedLead = {
    id: 'lead_old_claimed', phone: '13900050001', phone_masked: '139****0001', name: '合成在库老客户', name_masked: '合****户',
    source_channel: '排卡课', pool_status: 'claimed', owner_id: 'demo_coach_a', owner_name: '陈教练', department: 'huiji',
    claimed_at: new Date(T0 - 20 * 86400000).toISOString(), first_followup_at: new Date(T0 - 19 * 86400000).toISOString(),
    last_followup_at: new Date(T0 - 1000).toISOString(), next_followup_at: null, appointment_at: null, appointment_note: '',
    intent_level: '', order_count: 1, last_visit_at: new Date(T0 - 100 * 86400000).toISOString(), ticket_types: ['成人单次票'],
    cooldown_until: null, frozen_reason: '', unfreeze_at: null, last_pool_reason: '', import_batch_id: '', is_synthetic: true,
    created_at: nowIso, updated_at: nowIso
  };
  const historyLeads = Array.from({ length: 101 }, (_, index) => ({
    ...claimedLead,
    id: `lead_history_${String(index + 1).padStart(3, '0')}`,
    phone: `1390006${String(index + 1).padStart(4, '0')}`,
    phone_masked: `139****${String(index + 1).padStart(4, '0')}`,
    name: `合成历史客户${index + 1}`,
    pool_status: index % 2 === 0 ? 'converted' : 'invalid_stopped',
    frozen_reason: index % 2 === 0 ? '' : '空号',
    last_visit_at: new Date(T0 - (index + 1) * 60000).toISOString(),
    updated_at: new Date(T0 - (index + 1) * 60000).toISOString()
  }));
  const followups = Array.from({ length: 70 }, (_, index) => ({
    id: `cpf_seed_${String(index + 1).padStart(3, '0')}`, lead_id: claimedLead.id, kind: 'followup', result: 'connected',
    intent_level: '', note: `历史跟进 ${index + 1}`, next_followup_at: null, appointment_at: null, appointment_note: '',
    actor_id: 'demo_coach_a', actor_name: '陈教练', created_at: new Date(T0 - (index + 1) * 60000).toISOString()
  }));
  const logs = Array.from({ length: 70 }, (_, index) => ({
    id: `cplog_seed_${String(index + 1).padStart(3, '0')}`, lead_id: claimedLead.id, action: 'claim', before_owner_id: '',
    after_owner_id: 'demo_coach_a', actor_id: 'demo_coach_a', actor_name: '陈教练', reason: '', batch_id: '',
    detail: {}, created_at: new Date(T0 - (index + 1) * 60000).toISOString()
  }));
  const store = createCrmPoolMemoryStore({ seed: { leads: [claimedLead, ...historyLeads], followups, logs, orders: [] } });
  const srv = await startServer({ storeOverride: store });
  try {
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const boot = await coachA.request('/api/crm-pool/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.body.data.myLeads.length, 1, '较旧在库客户不得被较新历史记录挤出');
    assert.equal(boot.body.data.myLeads[0].id, 'lead_old_claimed');
    assert.equal(boot.body.data.myHistory.length, 30);
    assert.equal(boot.body.data.myHistoryPaging.total, 101);
    assert.equal(boot.body.data.myHistoryPaging.hasMore, true);
    const page4 = await coachA.request('/api/crm-pool/pool?status=history&page=4&pageSize=30');
    assert.equal(page4.status, 200);
    assert.equal(page4.body.data.items.length, 11);
    assert.equal(page4.body.data.total, 101);
    assert.equal(page4.body.data.hasMore, false);
    const detail = await coachA.request(`/api/crm-pool/leads/${claimedLead.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.followups.length, 50);
    assert.equal(detail.body.data.followups_total, 70);
    assert.equal(detail.body.data.followups_has_more, true);
    assert.equal(detail.body.data.logs.length, 50);
    assert.equal(detail.body.data.logs_total, 70);
    assert.equal(detail.body.data.logs_has_more, true);
    const detailTail = await coachA.request(`/api/crm-pool/leads/${claimedLead.id}?followupOffset=50&followupLimit=50&logOffset=50&logLimit=50`);
    assert.equal(detailTail.body.data.followups.length, 20);
    assert.equal(detailTail.body.data.followups_has_more, false);
    assert.equal(detailTail.body.data.logs.length, 20);
    assert.equal(detailTail.body.data.logs_has_more, false);
  } finally { await srv.close(); }

  // 导入上下文仅按本批候选手机号/去重键返回命中的既有记录，不拉全表
  const tinyLead = {
    id: 'lead_ctx_1', phone: '13900051001', phone_masked: '139****1001', name: '合成上下文', name_masked: '合***文',
    source_channel: '排卡课', ticket_types: ['成人单次票'],
    orders: [{ order_no: 'CTX-1', dedupe_key: 'douyin:CTX-1', ticket_type: '成人单次票', source: '排卡课', consumed_at: nowIso, redeemed_at: nowIso }]
  };
  const ctxStore = createCrmPoolMemoryStore();
  await ctxStore.importBatch({
    batchId: 'CTX-BATCH-1', sourceName: '上下文', fixtureId: 'CTX', fingerprint: computeCrmImportFingerprint({ batchId: 'CTX-BATCH-1', sourceName: '上下文', leads: [tinyLead] }),
    leads: [tinyLead], actorId: 'demo_admin', actorName: '杨馆长', now: nowIso
  });
  const ctx = await ctxStore.importContext({ phones: ['13900051001', '13900059999'], orderKeys: ['douyin:CTX-1', 'douyin:OTHER'] });
  assert.deepEqual(ctx.phones, ['13900051001']);
  assert.deepEqual(ctx.orderKeys, ['douyin:CTX-1']);
});

test('N8 页码上界与稳定 400 INVALID_PAGE：超大页码不再溢出为 502', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    for (const query of ['page=10001', 'page=50000000', 'page=0', 'page=-1', 'page=1.5', 'page=abc']) {
      const res = await coachA.request(`/api/crm-pool/pool?${query}`);
      assert.equal(res.status, 400, `${query}: ${res.status} ${res.text.slice(0, 120)}`);
      assert.equal(res.body.code, 'INVALID_PAGE');
    }
    const boundary = await coachA.request('/api/crm-pool/pool?page=10000&pageSize=50');
    assert.equal(boundary.status, 200);
    assert.deepEqual(boundary.body.data.items, []);
    assert.equal(boundary.body.data.hasMore, false);
    const store = createCrmPoolMemoryStore();
    await assert.rejects(() => store.listPage({ page: 50000000 }), (error) => error.code === 'INVALID_PAGE' && error.status === 400);
  } finally { await srv.close(); }
});

test('N9 顾问/销售等非教练一线账号保留业绩上报能力（report=true），不被体测能力连带拦截', async () => {
  const reportUpstream = {
    async operate(action, actorId) { return { actorId, action, products: [], records: [] }; },
    async signProof() { return { id: 'proof' }; },
    async readProof() { return { id: 'proof' }; }
  };
  const srv = await startServer({
    extraConfig: { reportDir: join(ROOT, 'report'), reportUpstream }
  });
  try {
    const advisor = await loginClient(srv.base, '13800000011', TEST_PASSWORD);
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone, TEST_PASSWORD);
    const marketing = await loginClient(srv.base, '13800000006', TEST_PASSWORD);
    assert.deepEqual(advisor.user.capabilities, { crmPool: true, assessment: false, report: true });
    assert.deepEqual(coach.user.capabilities, { crmPool: true, assessment: true, report: true });
    assert.equal(marketing.user.capabilities.report, false);
    const advisorReport = await advisor.request('/api/report');
    assert.equal(advisorReport.status, 200, JSON.stringify(advisorReport.body).slice(0, 160));
    assert.equal(advisorReport.body.data.actorId, 'demo_advisor');
    const coachReport = await coach.request('/api/report');
    assert.equal(coachReport.status, 200);
    const advisorReportPage = await advisor.request('/assessment/report');
    assert.equal(advisorReportPage.status, 200);
    assert.match(advisorReportPage.text, /<html|report/i);
    assert.equal((await marketing.request('/api/report')).status, 403);
  } finally { await srv.close(); }
});

test('N10 回收脚本裸 --department（缺值或紧跟 --flag）立即退出 2，不回落全馆、不发起网络请求', async () => {
  let connections = 0;
  const listener = createHttpServer((_req, res) => { res.writeHead(500); res.end(); });
  listener.on('connection', () => { connections += 1; });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  try {
    const port = listener.address().port;
    const env = {
      PATH: process.env.PATH || '',
      CRM_POOL_UPSTREAM_BASE: `https://127.0.0.1:${port}`,
      CRM_POOL_UPSTREAM_API_KEY: 'synthetic-anon-key',
      CRM_POOL_UPSTREAM_TOKEN: 'synthetic-bff-token'
    };
    for (const args of [['--department'], ['--department', '--dry-run'], ['--department', 'bad-scope']]) {
      const child = spawnSync(process.execPath, [join(ROOT, 'scripts/crm-pool-recycle-job.mjs'), ...args], {
        env, encoding: 'utf8', timeout: 10000
      });
      assert.equal(child.status, 2, `${args.join(' ')} exit=${child.status} stderr=${child.stderr}`);
      assert.match(child.stderr, /INVALID_DEPARTMENT/);
    }
    assert.equal(connections, 0, '缺值/非法参数必须在发起任何网络请求前失败关闭');
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
});

test('N12 成交/转交审计摘要使用 Unicode 码点截取 160 与 SQL left(text,160) 一致', async () => {
  const store = createCrmPoolMemoryStore();
  const emoji = '😀';
  const longNote = emoji.repeat(180);
  const lead = {
    id: 'lead_unicode_1', phone: '13900052001', phone_masked: '139****2001', name: '合成Unicode', name_masked: '合******',
    source_channel: '排卡课', ticket_types: ['成人单次票'],
    orders: [{ order_no: 'UNI-1', dedupe_key: 'douyin:UNI-1', ticket_type: '成人单次票', source: '排卡课' }]
  };
  await store.importBatch({
    batchId: 'UNICODE-BATCH-1', sourceName: 'Unicode', fixtureId: 'UNI',
    fingerprint: computeCrmImportFingerprint({ batchId: 'UNICODE-BATCH-1', sourceName: 'Unicode', leads: [lead] }),
    leads: [lead], actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString()
  });
  await store.claimLead({ leadId: lead.id, actorId: 'demo_coach_a', actorName: '陈教练', department: 'huiji', now: new Date(T0).toISOString() });
  await store.leadAction({ action: 'convert', leadId: lead.id, actorId: 'demo_coach_a', actorName: '陈教练', payload: { note: longNote }, now: new Date(T0 + 1000).toISOString() });
  const log = store._db.logs.find((row) => row.lead_id === lead.id && row.action === 'convert');
  assert.equal(Array.from(log.reason).length, 160);
  assert.equal(log.reason, emoji.repeat(160));
  assert.equal(log.detail.note, longNote, '明细备注 500 码点内应完整保留 180 个补充平面字符');
});

test('N13 弹层打开自动清场旧 toast 且层级高于非关键 toast（错误在弹层内展示）', async () => {
  const page = await readFile(new URL('../web/src/pages/CrmPoolPage.tsx', import.meta.url), 'utf8');
  const toast = await readFile(new URL('../web/src/components/Toast.tsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../web/src/styles/crm-pool.css', import.meta.url), 'utf8');
  const globalCss = await readFile(new URL('../web/src/styles/global.css', import.meta.url), 'utf8');
  assert.match(page, /window\.dispatchEvent\(new Event\('crm-sheet-open'\)\)/);
  assert.match(toast, /addEventListener\('crm-sheet-open'/);
  const overlayZ = Number(/\.crm-sheet-overlay\s*\{[^}]*z-index:\s*(\d+)/.exec(css)?.[1] || 0);
  const toastZ = Number(/\.toast-host\s*\{[^}]*z-index:\s*(\d+)/.exec(globalCss)?.[1] || 0);
  assert.ok(overlayZ > toastZ, `弹层层级 ${overlayZ} 应高于 toast ${toastZ}`);
  assert.match(page, /data-testid="crm-sheet-error"/);
});

test('R3-03 转交目录与资格校验走与登录一致的角色归一化：原始 coach 命中市场名单覆盖为 marketing 后剔除且转交 400；webRole 覆盖生效', async () => {
  const staffDirectory = [
    ...STAFF_DIRECTORY,
    { id: 'demo_coach_mask_marketing', name: '名单覆盖教练', phone: '13800000021', role: 'coach', department: 'huiji', active: true },
    { id: 'demo_coach_mask_webrole', name: '网页角色经理', phone: '13800000022', role: 'coach', department: 'huiji', active: true }
  ];
  const srv = await startServer({
    staffDirectory,
    extraConfig: {
      marketingPhones: ['13800000006', '13800000021'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun,13800000022=yongxun'
    },
    mutateSeed: (seed) => {
      seed.users.push({ _id: 'demo_coach_mask_marketing', name: '名单覆盖教练', phone: '13800000021', role: 'coach' });
      seed.users.push({ _id: 'demo_coach_mask_webrole', name: '网页角色经理', phone: '13800000022', role: 'coach' });
      seed.auth.demo_coach_mask_marketing = { ...seed.auth.demo_admin, webRole: '', isDefaultPassword: false, tokenVersion: 1 };
      seed.auth.demo_coach_mask_webrole = { ...seed.auth.demo_admin, webRole: 'manager', isDefaultPassword: false, tokenVersion: 1 };
    }
  });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    const leadId = await firstPoolId(coachA, 0);
    assert.equal((await coachA.request(`/api/crm-pool/leads/${leadId}/claim`, { method: 'POST', body: {} })).status, 200);
    // 名单覆盖账号实际登录后 crmPool 能力为 false，与转交目录判定同口径
    const maskedLogin = await loginClient(srv.base, '13800000021', TEST_PASSWORD);
    assert.equal(maskedLogin.user.capabilities.crmPool, false);
    assert.equal(maskedLogin.user.role, 'marketing');
    assert.equal((await maskedLogin.request('/api/crm-pool/bootstrap')).status, 403);
    // 目录剔除市场名单覆盖账号；保留 webRole=manager + WEB_MANAGER_DEPARTMENTS 归一化后的经理
    const overview = await admin.request('/api/crm-pool/admin/overview');
    assert.equal(overview.status, 200);
    const staff = overview.body.data.staff;
    assert.equal(staff.some((item) => item.id === 'demo_coach_mask_marketing'), false, '命中市场名单覆盖为 marketing 的账号必须从转交目录剔除');
    const webManager = staff.find((item) => item.id === 'demo_coach_mask_webrole');
    assert.ok(webManager, 'webRole=manager 覆盖账号应作为经理进入目录');
    assert.equal(webManager.role, 'manager');
    assert.equal(webManager.department, 'yongxun');
    // 直调转交：市场名单覆盖账号 400 TARGET_NOT_ELIGIBLE
    const blocked = await admin.request(`/api/crm-pool/leads/${leadId}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_mask_marketing' } });
    assert.equal(blocked.status, 400, blocked.text.slice(0, 160));
    assert.equal(blocked.body.code, 'TARGET_NOT_ELIGIBLE');
    // 经理转交到本部门？会籍经理（huiji）转给归一化后的泳训经理应 403 跨部门；总监转交按归一化部门 200
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone);
    const cross = await manager.request(`/api/crm-pool/leads/${leadId}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_mask_webrole' } });
    assert.equal(cross.status, 403);
    assert.equal(cross.body.code, 'TARGET_OUT_OF_DEPARTMENT');
    const okTransfer = await admin.request(`/api/crm-pool/leads/${leadId}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_mask_webrole' } });
    assert.equal(okTransfer.status, 200, okTransfer.text.slice(0, 200));
  } finally { await srv.close(); }
});

test('R3-04 客户详情跟进历史分页：默认与 followupsPage=1 返回前 50 条及真实总数，第 2/3 页不重叠追加且 RPC 有界', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    await importFixture(admin);
    const leadId = await firstPoolId(coachA, 0);
    assert.equal((await coachA.request(`/api/crm-pool/leads/${leadId}/claim`, { method: 'POST', body: {} })).status, 200);
    const seeded = Array.from({ length: 120 }, (_, i) => ({
      id: `r304_fu_${String(i + 1).padStart(3, '0')}`, lead_id: leadId, kind: 'followup', result: 'connected',
      intent_level: 'high', note: `第 ${i + 1} 条合成跟进`, next_followup_at: null, appointment_at: null,
      appointment_note: '', actor_id: 'demo_coach_a', actor_name: '陈教练',
      created_at: new Date(T0 - (i + 1) * 60_000).toISOString()
    }));
    srv.crmPoolStore._db.followups.push(...seeded);
    const page1 = await coachA.request(`/api/crm-pool/leads/${leadId}?followupsPage=1`);
    assert.equal(page1.status, 200, page1.text.slice(0, 160));
    assert.equal(page1.body.data.followups_total, 120);
    assert.equal(page1.body.data.followups_has_more, true);
    assert.equal(page1.body.data.followups.length, 50);
    const page2 = await coachA.request(`/api/crm-pool/leads/${leadId}?followupsPage=2&followupLimit=500`);
    assert.equal(page2.status, 200);
    assert.equal(page2.body.data.followups_total, 120);
    assert.equal(page2.body.data.followups_has_more, true);
    assert.equal(page2.body.data.followups.length, 50, '每页固定 50 条，有界读取');
    const page3 = await coachA.request(`/api/crm-pool/leads/${leadId}?followupsPage=3`);
    assert.equal(page3.status, 200);
    assert.equal(page3.body.data.followups_total, 120);
    assert.equal(page3.body.data.followups_has_more, false);
    assert.equal(page3.body.data.followups.length, 20);
    const ids1 = page1.body.data.followups.map((item) => item.id);
    const ids2 = page2.body.data.followups.map((item) => item.id);
    const ids3 = page3.body.data.followups.map((item) => item.id);
    assert.equal(ids1[0], 'r304_fu_001');
    assert.equal(ids2[0], 'r304_fu_051');
    assert.equal(ids3[0], 'r304_fu_101');
    assert.equal(new Set([...ids1, ...ids2, ...ids3]).size, 120, '三页并集 120 条无重复');
    const legacyOffset = await coachA.request(`/api/crm-pool/leads/${leadId}?followupOffset=50&followupLimit=50`);
    assert.equal(legacyOffset.status, 200);
    assert.deepEqual(legacyOffset.body.data.followups.map((item) => item.id), ids2);
  } finally { await srv.close(); }
});

test('R4-04 回收 CLI 严格参数解析：--department <val> 与 --department=<val> 均限定部门；空值/裸参数/拼写错误/多余位置参数退出 2 且零 RPC', async () => {
  const stub = `globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(init?.body || '{}');
    process.stdout.write('R404_RPC ' + JSON.stringify({
      rpc: new URL(String(url)).pathname.split('/').filter(Boolean).at(-1),
      department: payload.p_department,
      allowed: payload.p_allowed_departments
    }) + '\\n');
    return new Response(JSON.stringify({ recycled: 0, leadIds: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };`;
  const preload = `--import=data:text/javascript,${encodeURIComponent(stub)}`;
  const env = {
    PATH: process.env.PATH || '',
    CRM_POOL_UPSTREAM_BASE: 'https://example.invalid',
    CRM_POOL_UPSTREAM_API_KEY: 'synthetic-anon-key',
    CRM_POOL_UPSTREAM_TOKEN: 'synthetic-bff-token'
  };
  const run = (args) => spawnSync(process.execPath, [preload, join(ROOT, 'scripts/crm-pool-recycle-job.mjs'), ...args], {
    env, encoding: 'utf8', timeout: 10000
  });
  const rpcCalls = (child) => child.stdout.split('\n')
    .filter((line) => line.startsWith('R404_RPC '))
    .map((line) => JSON.parse(line.slice('R404_RPC '.length)));
  for (const [args, expectedDepartment] of [
    [['--department', 'huiji'], 'huiji'],
    [['--department=huiji'], 'huiji'],
    [['--department=yongxun'], 'yongxun'],
    [[], '']
  ]) {
    const child = run(args);
    assert.equal(child.status, 0, `${args.join(' ') || '(no args)'} exit=${child.status} stderr=${child.stderr}`);
    const calls = rpcCalls(child);
    assert.equal(calls.length, 1, `${args.join(' ')} 应恰好发起 1 次回收 RPC`);
    assert.equal(calls[0].rpc, 'crm_pool_recycle');
    assert.equal(calls[0].department, expectedDepartment, `${args.join(' ')} 应限定回收部门`);
    assert.equal(calls[0].allowed, null);
  }
  for (const [args, code] of [
    [['--department='], 'INVALID_DEPARTMENT'],
    [['--department'], 'INVALID_DEPARTMENT'],
    [['--department', 'bad-scope'], 'INVALID_DEPARTMENT'],
    [['--departmnt', 'huiji'], 'INVALID_ARGUMENT'],
    [['--department', 'huiji', 'extra'], 'INVALID_ARGUMENT'],
    [['huiji'], 'INVALID_ARGUMENT'],
    [['--unknown'], 'INVALID_ARGUMENT']
  ]) {
    const child = run(args);
    assert.equal(child.status, 2, `${args.join(' ')} 应退出 2，实际 ${child.status} stdout=${child.stdout}`);
    assert.match(child.stderr, new RegExp(code), `${args.join(' ')} stderr=${child.stderr}`);
    assert.equal(rpcCalls(child).length, 0, `${args.join(' ')} 不得发起任何 RPC/网络请求`);
  }
});

test('R3-05 顾问企微 UA 快捷报单：签发与持久会话复验统一 canAccessReport，首次及后续 /api/report 200；市场部仍 403', async () => {
  const WECOM_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 wxwork/4.1.20';
  const calls = [];
  const srv = await startServer({ extraConfig: { reportUpstream: {
    async operate(action, actorId) { calls.push([action, actorId]); return { action, actorId, products: [], records: [] }; }
  } } });
  try {
    const loginRes = await fetch(`${srv.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': WECOM_UA },
      body: JSON.stringify({ phone: '13800000011', password: TEST_PASSWORD, report: true })
    });
    assert.equal(loginRes.status, 200, await loginRes.text());
    const setCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie') || ''];
    const persistentHeader = setCookies.find((item) => item.startsWith('ac_session=')) || '';
    assert.match(persistentHeader, /Max-Age=34560000/);
    assert.match(persistentHeader, /Path=\/assessment/i);
    const persistentCookie = persistentHeader.split(';')[0];
    const first = await fetch(`${srv.base}/api/report`, { headers: { cookie: persistentCookie } });
    assert.equal(first.status, 200, await first.text());
    const second = await fetch(`${srv.base}/api/report`, { headers: { cookie: persistentCookie } });
    assert.equal(second.status, 200, await second.text());
    assert.deepEqual(calls, [['context', 'demo_advisor'], ['context', 'demo_advisor']]);
    assert.equal((await fetch(`${srv.base}/api/crm-pool/bootstrap`, { headers: { cookie: persistentCookie } })).status, 403);
    // 市场部：不签发 report_only 持久会话，/api/report 仍 403
    const mkLogin = await fetch(`${srv.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': WECOM_UA },
      body: JSON.stringify({ phone: '13800000006', password: TEST_PASSWORD, report: true })
    });
    assert.equal(mkLogin.status, 200);
    const mkCookies = mkLogin.headers.getSetCookie ? mkLogin.headers.getSetCookie() : [mkLogin.headers.get('set-cookie') || ''];
    const mkHeader = mkCookies.find((item) => item.startsWith('ac_session=')) || '';
    assert.equal(/Max-Age=34560000/.test(mkHeader), false, '市场部不得获得 400 天报单会话');
    const mkReport = await fetch(`${srv.base}/api/report`, { headers: { cookie: mkHeader.split(';')[0] } });
    assert.equal(mkReport.status, 403);
  } finally { await srv.close(); }
});
