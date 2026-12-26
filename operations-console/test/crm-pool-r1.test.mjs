import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
import { canAccessCrmPool, canAccessAssessment } from '../src/rbac-core.mjs';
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

async function startServer({ nowRef = { ms: T0 }, managerDepartments = '13800000004=huiji,13800000005=yongxun', storeOverride = null } = {}) {
  const store = createMemoryStore(buildSeed());
  const crmPoolStore = storeOverride || createCrmPoolMemoryStore();
  const handler = createHandler({
    store,
    config: {
      secret: 'test-crm-pool-r1-secret', pepper: '', staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      adminPhones: ['13800000000'], managerPhones: ['13800000004', '13800000005'], marketingPhones: ['13800000006'],
      managerDepartments, crmStaffDepartments: STAFF_DEPARTMENTS, crmStaffDirectory: STAFF_DIRECTORY,
      crmPoolSyntheticOnly: true, crmPoolDialMode: 'simulated', crmPoolStore,
      now: () => nowRef.ms, localPublicMount: true, sessionCacheTtlMs: 0, sessionTtlMs: 365 * 86400 * 1000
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
    assert.equal(ret.body.data.masked, true);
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
    assert.equal(ar.body.data.masked, true);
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
    assert.equal(claimed.body.data.lead.is_synthetic, true);
    assert.deepEqual(claimed.body.data.dialPolicy, { mode: 'simulated', syntheticOnly: true });
    const detail = await coachA.request(`/api/crm-pool/leads/${id}`);
    assert.equal(detail.body.data.lead.is_synthetic, true);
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

  const srv = await startServer();
  try {
    const advisor = await loginClient(srv.base, '13800000011', TEST_PASSWORD);
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone, TEST_PASSWORD);
    assert.deepEqual(advisor.user.capabilities, { crmPool: true, assessment: false });
    assert.deepEqual(coach.user.capabilities, { crmPool: true, assessment: true });
    const advisorCrm = await advisor.request('/api/crm-pool/bootstrap');
    assert.equal(advisorCrm.status, 200);
    assert.equal(advisorCrm.body.data.actor.canManage, false);
    assert.equal((await advisor.request('/api/assessment/bootstrap')).status, 403, '顾问不应具备体测业务权限');
    assert.equal((await coach.request('/api/assessment/bootstrap')).status, 200);
    const advisorMe = await advisor.request('/api/auth/me');
    assert.deepEqual(advisorMe.body.data.user.capabilities, { crmPool: true, assessment: false });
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
