import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { hashPassword } from '../src/auth-core.mjs';
import { createCrmPoolMemoryStore } from '../src/crm-pool-store.mjs';
import {
  normalizeCrmPhone, maskCrmPhone, maskCrmName, overdueKindOf, ownerOverdueStats, originalClaimerBlocked,
  buildSyntheticImportFixture, processImportRows, buildCrmPoolOverview, CRM_POOL_LIMIT, CRM_POOL_ERRORS
} from '../src/crm-pool-core.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'CrmPoolTest2026';
const T0 = Date.parse('2026-12-26T02:00:00.000Z'); // 2026-12-26 10:00 北京时间
const CRM_TEST_STAFF_DEPARTMENTS = '13800000001=huiji,13800000002=yongxun,13800000003=huiji';
const CRM_TEST_STAFF_DIRECTORY = [
  { id: 'demo_admin', name: '杨馆长', phone: '13800000000', role: 'admin', department: 'admin', active: true },
  { id: 'demo_coach_a', name: '陈教练', phone: '13800000001', role: 'coach', department: 'huiji', active: true },
  { id: 'demo_coach_b', name: '林教练', phone: '13800000002', role: 'coach', department: 'yongxun', active: true },
  { id: 'demo_coach_c', name: '赵教练', phone: '13800000003', role: 'coach', department: 'huiji', active: true },
  { id: 'demo_manager', name: '周经理', phone: '13800000004', role: 'manager', department: 'huiji', active: true },
  { id: 'demo_manager_m', name: '钱经理', phone: '13800000005', role: 'manager', department: 'yongxun', active: true }
];

function buildSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_a: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_c: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

async function startServer({ nowRef = { ms: T0 } } = {}) {
  const store = createMemoryStore(buildSeed());
  const crmPoolStore = createCrmPoolMemoryStore();
  const handler = createHandler({
    store,
    config: {
      secret: 'test-crm-pool-secret', pepper: '', staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      adminPhones: ['13800000000'], managerPhones: ['13800000004', '13800000005'], marketingPhones: ['13800000006'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      crmStaffDepartments: CRM_TEST_STAFF_DEPARTMENTS,
      crmStaffDirectory: CRM_TEST_STAFF_DIRECTORY,
      crmPoolStore, now: () => nowRef.ms, localPublicMount: true, sessionCacheTtlMs: 0, sessionTtlMs: 365 * 86400 * 1000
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
  assert.equal(loginRes.status, 200, `login ${phone}: ${JSON.stringify(loginJson).slice(0, 200)}`);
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

/* ============================== 1. 纯逻辑单元测试 ============================== */

test('手机号标准化与硬脱敏 / 姓名脱敏：多种输入兼容，非法拒绝', () => {
  assert.equal(normalizeCrmPhone('138 0000 6821'), '13800006821');
  assert.equal(normalizeCrmPhone('+86 138-0000-6821'), '13800006821');
  assert.equal(normalizeCrmPhone('8613800006821'), '13800006821');
  assert.equal(normalizeCrmPhone('008613800006821'), '13800006821');
  assert.equal(normalizeCrmPhone('12345'), '');
  assert.equal(normalizeCrmPhone('12800006821'), '');
  assert.equal(normalizeCrmPhone('138000068219'), '');
  assert.equal(normalizeCrmPhone(null), '');
  assert.equal(maskCrmPhone('13800006821'), '138****6821');
  assert.equal(maskCrmPhone('bad'), '');
  assert.equal(maskCrmName('周航'), '周*');
  assert.equal(maskCrmName('王小明'), '王*明');
  assert.equal(maskCrmName('欧阳娜娜'), '欧**娜');
  assert.equal(maskCrmName(''), '');
});

test('合成夹具口径：689 行 / 排卡课 544 / 518 有效 / 排除 118 / 325 去重候选 / 400 合并订单（100% 虚构号段）', () => {
  const fixture = buildSyntheticImportFixture();
  assert.equal(fixture.rows.length, 689);
  const report = processImportRows(fixture.rows, { batchId: fixture.batchId, sourceName: fixture.sourceName });
  assert.equal(report.totalRows, 689);
  assert.equal(report.usedScheduleRows, 544);
  assert.equal(report.validFormatRows, 518);
  assert.equal(report.invalidFormatRows, 171);
  assert.deepEqual(report.excluded, { existing_member: 40, has_owner: 35, do_not_contact: 18, authorization_unverified: 25 });
  assert.equal(report.excludedTotal, 118);
  assert.equal(report.eligibleRows, 400);
  assert.equal(report.mergedLeadCount, 325);
  assert.equal(report.mergedOrderCount, 400);
  assert.equal(report.duplicatePhoneRows, 75);
  assert.equal(report.existingPoolLeadsSkipped, 0);
  assert.equal(report.existingOrdersSkipped, 0);
  // 所有手机号均为合成号段，且不含真实号段/真实客户数据
  const allPhones = new Set(fixture.rows.map((row) => normalizeCrmPhone(row.phone)).filter(Boolean));
  assert.ok([...allPhones].every((phone) => /^139000[12]\d{4}$/.test(phone)), '合成夹具手机号须落在 1390001/1390002 虚构号段');
  const orderCounts = new Map();
  for (const lead of report.leads) orderCounts.set(lead.order_count, (orderCounts.get(lead.order_count) || 0) + 1);
  assert.equal(orderCounts.get(1), 250);
  assert.equal(orderCounts.get(2), 75);
  assert.equal(report.leads.every((lead) => lead.orders.every((order) => order.dedupe_key.startsWith('douyin:SYN-ORD-'))), true);
  // 已存在主档/订单时预检报告：全部转为已存在跳过
  const existingPhones = new Set(report.leads.map((lead) => lead.phone));
  const existingOrderKeys = new Set(report.leads.flatMap((lead) => lead.orders.map((order) => order.dedupe_key)));
  const again = processImportRows(fixture.rows, { batchId: fixture.batchId, sourceName: fixture.sourceName, existingLeadPhones: existingPhones, existingOrderKeys });
  assert.equal(again.mergedLeadCount, 0);
  assert.equal(again.mergedOrderCount, 0);
  assert.equal(again.existingPoolLeadsSkipped, 400);
});

test('时间边界：24h 未首跟与连续 7 天未跟进（含边界）、全局冷却、原领取人 7 天限制', () => {
  const claimedAt = '2026-12-26T02:00:00.000Z';
  const lead = { id: 'l1', pool_status: 'claimed', owner_id: 'u1', claimed_at: claimedAt, first_followup_at: null, last_followup_at: null, cooldown_until: null };
  assert.equal(overdueKindOf(lead, Date.parse(claimedAt) + 24 * 3600000 - 1), '');
  assert.equal(overdueKindOf(lead, Date.parse(claimedAt) + 24 * 3600000), 'system_no_first_followup_24h');
  const followed = { ...lead, first_followup_at: '2026-12-26T03:00:00.000Z', last_followup_at: '2026-12-26T03:00:00.000Z' };
  assert.equal(overdueKindOf(followed, Date.parse(followed.last_followup_at) + 7 * 86400000 - 1), '');
  assert.equal(overdueKindOf(followed, Date.parse(followed.last_followup_at) + 7 * 86400000), 'system_no_followup_7d');
  assert.equal(overdueKindOf({ ...followed, pool_status: 'converted' }, Date.parse(followed.last_followup_at) + 30 * 86400000), '');
  assert.equal(overdueKindOf({ ...followed, pool_status: 'invalid_stopped' }, Date.parse(followed.last_followup_at) + 30 * 86400000), '');
  assert.deepEqual(ownerOverdueStats([lead], 'u1', Date.parse(claimedAt) + 24 * 3600000), { noFirst: 1, noFollowup: 0, total: 1, blocked: true });
  const logs = [{ lead_id: 'l1', action: 'return', before_owner_id: 'u1', created_at: '2026-12-26T02:00:00.000Z' }];
  assert.equal(originalClaimerBlocked(logs, 'l1', 'u1', Date.parse('2027-01-01T02:00:00.000Z')), true);
  assert.equal(originalClaimerBlocked(logs, 'l1', 'u1', Date.parse('2027-01-02T02:00:00.000Z')), false, '恰好 7 天解除');
  assert.equal(originalClaimerBlocked(logs, 'l1', 'u2', Date.parse('2026-12-26T03:00:00.000Z')), false);
  assert.equal(originalClaimerBlocked([{ lead_id: 'l1', action: 'admin_return', before_owner_id: 'u1', created_at: '2026-12-26T02:00:00.000Z' }], 'l1', 'u1', Date.parse('2026-12-27T00:00:00.000Z')), false, '主管回池不锁原领取人');
});

/* ============================== 2. BFF + 内存 store 全规则验证 ============================== */

test('公海隔离：营销角色 403；公海列表硬脱敏；未领取仅脱敏详情；领取后他人 403 / 归属人解锁明文；并发抢单唯一', async () => {
  const nowRef = { ms: T0 };
  const srv = await startServer({ nowRef });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const coachB = await loginClient(srv.base, DEMO_ACCOUNTS.coachB.phone);
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone);

    // 未登录 401；营销 403；教练不可访问管理接口/导入
    assert.equal((await fetch(`${srv.base}/api/crm-pool/bootstrap`)).status, 401);
    for (const [method, path] of [
      ['GET', '/api/crm-pool/bootstrap'], ['GET', '/api/crm-pool/pool'], ['GET', '/api/crm-pool/leads/x'],
      ['GET', '/api/crm-pool/admin/overview'], ['POST', '/api/crm-pool/admin/recycle'],
      ['GET', '/api/crm-pool/admin/import/synthetic-fixture'], ['POST', '/api/crm-pool/import/precheck']
    ]) {
      const res = await marketing.request(path, { method, ...(method === 'POST' ? { body: {} } : {}) });
      assert.equal(res.status, 403, `营销角色 ${method} ${path} 应 403`);
    }
    const coachFixture = await coachA.request('/api/crm-pool/admin/import/synthetic-fixture');
    assert.equal(coachFixture.status, 403);
    assert.equal((await coachA.request('/api/crm-pool/admin/overview')).status, 403);
    assert.equal((await coachA.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} })).status, 403);
    const managerFixture = await (await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone)).request('/api/crm-pool/admin/import/synthetic-fixture');
    assert.equal(managerFixture.status, 403, '经理可看看板但不可导入');

    // 合成夹具 + 预检 + 导入
    const fixtureRes = await admin.request('/api/crm-pool/admin/import/synthetic-fixture');
    assert.equal(fixtureRes.status, 200);
    const fixture = fixtureRes.body.data;
    assert.equal(fixture.rows.length, 689);
    const precheck = await admin.request('/api/crm-pool/import/precheck', { method: 'POST', body: { batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows } });
    assert.equal(precheck.status, 200, JSON.stringify(precheck.body).slice(0, 200));
    assert.equal(precheck.body.data.totalRows, 689);
    assert.equal(precheck.body.data.usedScheduleRows, 544);
    assert.equal(precheck.body.data.validFormatRows, 518);
    assert.equal(precheck.body.data.invalidFormatRows, 171);
    assert.deepEqual(precheck.body.data.excluded, { existing_member: 40, has_owner: 35, do_not_contact: 18, authorization_unverified: 25 });
    assert.equal(precheck.body.data.excludedTotal, 118);
    assert.equal(precheck.body.data.eligibleRows, 400);
    assert.equal(precheck.body.data.mergedLeadCount, 325);
    assert.equal(precheck.body.data.mergedOrderCount, 400);
    assert.equal(precheck.body.data.duplicatePhoneRows, 75);
    assert.equal(precheck.body.data.batchStatus, 'new');
    const commit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows } });
    assert.equal(commit.status, 200, JSON.stringify(commit.body).slice(0, 200));
    assert.equal(commit.body.data.insertedLeads, 325);
    assert.equal(commit.body.data.insertedOrders, 400);
    assert.equal(commit.body.data.idempotent, false);
    assert.deepEqual(commit.body.data.before, { leads: 0, orders: 0 });
    assert.deepEqual(commit.body.data.after, { leads: 325, orders: 400 });
    assert.equal(commit.body.data.reconcile.ok, true);
    // 幂等：重复提交 0 新增
    const recommit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows } });
    assert.equal(recommit.status, 200);
    assert.equal(recommit.body.data.idempotent, true);
    assert.equal(recommit.body.data.insertedLeads, 0);
    assert.equal(recommit.body.data.insertedOrders, 0);
    assert.deepEqual(recommit.body.data.before, commit.body.data.after);
    assert.deepEqual(recommit.body.data.after, commit.body.data.after);

    // 公海列表（教练视角）：硬脱敏，绝无明文手机号/姓名；在库 0/20
    const bootA = await coachA.request('/api/crm-pool/bootstrap');
    assert.equal(bootA.status, 200);
    assert.equal(bootA.body.data.pool.length, 30);
    assert.equal(bootA.body.data.poolPaging.total, 325);
    assert.equal(bootA.body.data.poolPaging.pageSize, 30);
    assert.deepEqual(bootA.body.data.capacity, { held: 0, limit: 20, remaining: 20 });
    assert.equal(/1390002\d{4}/.test(bootA.text), false, '公海 bootstrap/列表响应全文不得出现明文手机号');
    assert.equal(/1[3-9]\d{9}/.test(JSON.stringify(bootA.body.data.pool)), false, '公海列表不得出现任何 11 位明文手机号');
    assert.equal(JSON.stringify(bootA.body.data.pool).includes('合成家长'), false, '公海列表不得出现明文姓名');
    const poolSearch = await coachA.request('/api/crm-pool/pool?search=139****0001&pageSize=10');
    assert.equal(poolSearch.status, 200);
    const poolItem = poolSearch.body.data.items.find((item) => item.phone_masked === '139****0001');
    assert.ok(poolItem);
    assert.equal(poolItem.phone, undefined);
    assert.equal(poolItem.name, undefined);
    assert.equal(poolItem.name_masked.includes('*'), true);
    assert.equal(poolItem.claimable, true);
    // 未领取详情：任何人可看但仅脱敏
    const poolDetail = await coachB.request(`/api/crm-pool/leads/${poolItem.id}`);
    assert.equal(poolDetail.status, 200);
    assert.equal(poolDetail.body.data.masked, true);
    assert.equal(poolDetail.body.data.lead.phone, undefined);
    assert.equal(poolDetail.body.data.lead.phone_masked, '139****0001');
    assert.equal(poolDetail.body.data.permissions.can_view_phone, false);

    // 并发抢单：两位教练同时领取同一客户 → 仅 1 成功，另 1 409 LEAD_ALREADY_CLAIMED
    const [claimA, claimB] = await Promise.all([
      coachA.request(`/api/crm-pool/leads/${poolItem.id}/claim`, { method: 'POST', body: {} }),
      coachB.request(`/api/crm-pool/leads/${poolItem.id}/claim`, { method: 'POST', body: {} })
    ]);
    const statuses = [claimA.status, claimB.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const winner = claimA.status === 200 ? coachA : coachB;
    const loser = claimA.status === 200 ? coachB : coachA;
    const winnerClaim = claimA.status === 200 ? claimA : claimB;
    const loserClaim = claimA.status === 200 ? claimB : claimA;
    assert.equal(loserClaim.body.code, 'LEAD_ALREADY_CLAIMED');
    assert.equal(JSON.stringify(loserClaim.body).includes('13900020001'), false, '抢单失败不得泄露明文手机号');
    assert.equal(JSON.stringify(winnerClaim.body).includes('13900020001'), false, 'N4 领取写响应不得含明文手机号');
    assert.equal(winnerClaim.body.data.ok, true);
    assert.equal(winnerClaim.body.data.lead, undefined);
    // 归属人解锁明文；他人（含同组教练）403；管理员可查看
    const ownerDetail = await winner.request(`/api/crm-pool/leads/${poolItem.id}`);
    assert.equal(ownerDetail.status, 200);
    assert.equal(ownerDetail.body.data.masked, false);
    assert.equal(ownerDetail.body.data.lead.phone, '13900020001');
    assert.equal(ownerDetail.body.data.permissions.can_followup, true);
    const otherDetail = await loser.request(`/api/crm-pool/leads/${poolItem.id}`);
    assert.equal(otherDetail.status, 403);
    assert.equal(otherDetail.body.code, 'NOT_LEAD_OWNER');
    assert.equal(JSON.stringify(otherDetail.body).includes('13900020001'), false);
    const adminDetail = await admin.request(`/api/crm-pool/leads/${poolItem.id}`);
    assert.equal(adminDetail.status, 200);
    assert.equal(adminDetail.body.data.lead.phone, '13900020001');
    assert.equal(adminDetail.body.data.permissions.can_followup, false, '管理员只读解锁明文，不代替员工跟进');
    assert.equal((await admin.request(`/api/crm-pool/leads/${poolItem.id}/followups`, { method: 'POST', body: { result: 'connected' } })).status, 403);
    // 公海列表不再包含该客户；在库 1/20
    const bootAfter = await winner.request('/api/crm-pool/bootstrap');
    assert.equal(bootAfter.body.data.pool.some((item) => item.id === poolItem.id), false);
    assert.equal(bootAfter.body.data.capacity.held, 1);
    // 领取接口返回的数据不含完整手机号时（仅归属人响应）——他人/列表均无泄露
  } finally { await srv.close(); }
});

test('状态流转与风控：跟进/预约、空号拒联停联、成交释放库容、退回双冷却、库容 20、逾期禁领、自动回收、主管回池/转交', async () => {
  const nowRef = { ms: T0 };
  const srv = await startServer({ nowRef });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const coachB = await loginClient(srv.base, DEMO_ACCOUNTS.coachB.phone);
    const fixture = (await admin.request('/api/crm-pool/admin/import/synthetic-fixture')).body.data;
    const commit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows } });
    assert.equal(commit.status, 200);
    const pool = (await coachA.request('/api/crm-pool/pool')).body.data.items;
    const ids = pool.map((item) => item.id);
    const claim = async (client, leadId) => client.request(`/api/crm-pool/leads/${leadId}/claim`, { method: 'POST', body: {} });

    // --- 跟进与预约 ---
    assert.equal((await claim(coachA, ids[0])).status, 200);
    const detail0 = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    assert.equal(detail0.body.data.lead.first_followup_at, null);
    const badFollow = await coachA.request(`/api/crm-pool/leads/${ids[0]}/followups`, { method: 'POST', body: { result: 'unknown' } });
    assert.equal(badFollow.status, 400);
    const follow = await coachA.request(`/api/crm-pool/leads/${ids[0]}/followups`, {
      method: 'POST', body: { result: 'connected', intentLevel: 'high', note: '合成跟进：客户想约周六体验课', nextFollowupAt: '2026-12-27T02:30:00.000Z' }
    });
    assert.equal(follow.status, 200, JSON.stringify(follow.body).slice(0, 200));
    assert.equal(JSON.stringify(follow.body).includes('1390002'), false, 'N4 跟进写响应不得含明文手机号/姓名');
    const afterFollow = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    assert.equal(afterFollow.status, 200);
    assert.equal(afterFollow.body.data.lead.intent_level, 'high');
    assert.equal(afterFollow.body.data.lead.first_followup_at, new Date(T0).toISOString());
    assert.equal(afterFollow.body.data.lead.next_followup_at, '2026-12-27T02:30:00.000Z');
    assert.equal(afterFollow.body.data.followups[0].result, 'connected');
    assert.equal((await coachB.request(`/api/crm-pool/leads/${ids[0]}/followups`, { method: 'POST', body: { result: 'no_answer' } })).status, 403);
    const appt = await coachA.request(`/api/crm-pool/leads/${ids[0]}/appointment`, { method: 'POST', body: { appointmentAt: '2026-12-28T07:00:00.000Z', appointmentNote: '亲子体验课，提前 10 分钟到前台' } });
    assert.equal(appt.status, 200, JSON.stringify(appt.body).slice(0, 200));
    assert.equal(JSON.stringify(appt.body).includes('1390002'), false, 'N4 预约写响应不得含明文手机号/姓名');
    const afterAppt = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    assert.equal(afterAppt.body.data.lead.appointment_at, '2026-12-28T07:00:00.000Z');
    assert.equal(afterAppt.body.data.followups.some((item) => item.kind === 'appointment'), true);
    const detail1 = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    assert.equal(detail1.body.data.followups.length, 2, '跟进+预约两条留痕');
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[0]}/appointment`, { method: 'POST', body: {} })).status, 400);
    // 收尾：把 ids[0] 主动停联，释放库容（后续冷却/逾期场景从干净的在库状态开始）
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[0]}/stop`, { method: 'POST', body: { reason: '主动停联' } })).status, 200);
    assert.equal((await coachA.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 0);

    // --- 空号/拒联停联：释放库容、永不再分配、不可再操作 ---
    assert.equal((await claim(coachA, ids[1])).status, 200);
    const invalidFollow = await coachA.request(`/api/crm-pool/leads/${ids[1]}/followups`, { method: 'POST', body: { result: 'invalid_number', note: '空号' } });
    assert.equal(invalidFollow.status, 200);
    const invalidDetail = await coachA.request(`/api/crm-pool/leads/${ids[1]}`);
    assert.equal(invalidDetail.body.data.lead.pool_status, 'invalid_stopped');
    assert.equal(invalidDetail.body.data.lead.frozen_reason, '空号');
    assert.equal((await coachA.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 0, '停联后释放库容');
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[1]}/followups`, { method: 'POST', body: { result: 'connected' } })).status, 409);
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[1]}/return`, { method: 'POST', body: { reason: '未接通' } })).status, 409);
    assert.equal((await coachB.request(`/api/crm-pool/leads/${ids[1]}`)).status, 403, '停联客户仅归属人/主管/管理员可看');
    const stopDirect = await claim(coachA, ids[2]);
    assert.equal(stopDirect.status, 200);
    const stopRes = await coachA.request(`/api/crm-pool/leads/${ids[2]}/stop`, { method: 'POST', body: { reason: '主动停联' } });
    assert.equal(stopRes.status, 200);
    assert.equal(JSON.stringify(stopRes.body).includes('1390002'), false, 'N4 停联写响应不得含明文手机号/姓名');
    const stopDetail = await coachA.request(`/api/crm-pool/leads/${ids[2]}`);
    assert.equal(stopDetail.body.data.lead.pool_status, 'invalid_stopped');
    assert.equal(stopDetail.body.data.lead.frozen_reason, '主动停联');
    // 主动停联的客户不会重新出现在任何公海列表
    assert.equal((await coachA.request('/api/crm-pool/bootstrap')).body.data.pool.some((item) => item.id === ids[1] || item.id === ids[2]), false);

    // --- 标记成交：释放库容、不再自动回收 ---
    assert.equal((await claim(coachA, ids[3])).status, 200);
    const convert = await coachA.request(`/api/crm-pool/leads/${ids[3]}/convert`, { method: 'POST', body: { note: '合成成交：亲子年卡' } });
    assert.equal(convert.status, 200);
    assert.equal(JSON.stringify(convert.body).includes('1390002'), false, 'N4 成交写响应不得含明文手机号/姓名');
    const convertDetail = await coachA.request(`/api/crm-pool/leads/${ids[3]}`);
    assert.equal(convertDetail.body.data.lead.pool_status, 'converted');
    assert.equal((await coachA.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 0, '成交后释放库容');
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[3]}/convert`, { method: 'POST', body: {} })).status, 409);
    assert.equal((await coachB.request(`/api/crm-pool/leads/${ids[3]}`)).status, 403);

    // --- 退回双冷却：必选原因；全局 3 天 + 原领取人 7 天 ---
    assert.equal((await claim(coachA, ids[4])).status, 200);
    const badReturn = await coachA.request(`/api/crm-pool/leads/${ids[4]}/return`, { method: 'POST', body: { reason: '乱写' } });
    assert.equal(badReturn.status, 400);
    assert.equal(badReturn.body.code, 'INVALID_REASON');
    const returned = await coachA.request(`/api/crm-pool/leads/${ids[4]}/return`, { method: 'POST', body: { reason: '暂无意向' } });
    assert.equal(returned.status, 200);
    assert.equal(JSON.stringify(returned.body).includes('1390002'), false, '退回响应不得泄露明文手机号');
    assert.equal(JSON.stringify(returned.body).includes('合成家长'), false, 'N4 退回写响应不得含明文姓名');
    const returnedDetail = await coachA.request(`/api/crm-pool/leads/${ids[4]}`);
    assert.equal(returnedDetail.body.data.lead.pool_status, 'pool');
    assert.equal(returnedDetail.body.data.masked, true);
    assert.equal(returnedDetail.body.data.lead.phone, undefined);
    assert.equal(returnedDetail.body.data.lead.name, undefined);
    assert.equal(returnedDetail.body.data.lead.cooldown_until, new Date(T0 + 3 * 86400000).toISOString());
    // 全局冷却：任何人立即领取都 409 COOLDOWN_ACTIVE
    assert.equal((await claim(coachB, ids[4])).body.code, 'COOLDOWN_ACTIVE');
    assert.equal((await claim(coachA, ids[4])).body.code, 'COOLDOWN_ACTIVE');
    nowRef.ms = T0 + 3 * 86400000 - 1;
    assert.equal((await claim(coachB, ids[4])).body.code, 'COOLDOWN_ACTIVE');
    nowRef.ms = T0 + 3 * 86400000;
    // 全局冷却结束后：原领取人仍被 7 天规则拦截；其他同事可领取（这里先不领，留给原领取人 7 天边界测试）
    const originalBlocked = await claim(coachA, ids[4]);
    assert.equal(originalBlocked.status, 409);
    assert.equal(originalBlocked.body.code, 'COOLDOWN_ACTIVE');
    const poolViewAfterCooldown = (await coachA.request('/api/crm-pool/pool')).body.data.items.find((item) => item.id === ids[4]);
    assert.equal(poolViewAfterCooldown.original_claimer_blocked, true, '原领取人视角可见 7 天限制提示');
    const otherView = (await coachB.request('/api/crm-pool/pool')).body.data.items.find((item) => item.id === ids[4]);
    assert.equal(otherView.original_claimer_blocked, false);
    nowRef.ms = T0 + 7 * 86400000;
    assert.equal((await claim(coachA, ids[4])).status, 200, '满 7 天后原领取人可重领');
    // 清理：把该客户停联，释放 coachA 库容（保留 ids[0] 在库）
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[4]}/stop`, { method: 'POST', body: { reason: '主动停联' } })).status, 200);

    // --- 逾期禁领 + 24h/7d 自动回收 ---
    const tBase = nowRef.ms; // T0 + 7d，此时 coachA 在库 0、coachB 在库 0
    assert.equal((await claim(coachB, ids[5])).status, 200);
    assert.equal((await claim(coachA, ids[6])).status, 200);
    // coachA 先在 1 小时后给 ids[6] 完成首次跟进，避免它被 24h 规则回收
    nowRef.ms = tBase + 3600000;
    assert.equal((await coachA.request(`/api/crm-pool/leads/${ids[6]}/followups`, { method: 'POST', body: { result: 'connected', note: '首次跟进已完成' } })).status, 200);
    // tBase + 24h - 1ms：coachB 的 ids[5] 尚未满 24h，不回收
    nowRef.ms = tBase + 24 * 3600000 - 1;
    assert.equal((await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} })).body.data.recycled, 0);
    // 恰好 24h：coachB 名下 ids[5] 未首跟 → 逾期禁领；管理回收仅回收该客户；coachA 的 ids[6] 已首跟未逾期
    nowRef.ms = tBase + 24 * 3600000;
    const blockedB = await claim(coachB, ids[7]);
    assert.equal(blockedB.status, 409);
    assert.equal(blockedB.body.code, 'OVERDUE_CLAIM_BLOCKED');
    const bootBOverdue = await coachB.request('/api/crm-pool/bootstrap');
    assert.equal(bootBOverdue.body.data.overdue.blocked, true);
    assert.equal(bootBOverdue.body.data.overdue.noFirst, 1);
    assert.deepEqual(bootBOverdue.body.data.overdueLeadIds, [ids[5]]);
    assert.equal((await coachA.request('/api/crm-pool/bootstrap')).body.data.overdue.blocked, false);
    const recycle1 = await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    assert.equal(recycle1.status, 200);
    assert.equal(recycle1.body.data.recycled, 1);
    assert.deepEqual(recycle1.body.data.leadIds, [ids[5]]);
    const recycleAgain = await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    assert.equal(recycleAgain.body.data.recycled, 0, '自动回收幂等');
    const recycledDetail = await coachB.request(`/api/crm-pool/leads/${ids[5]}`);
    assert.equal(recycledDetail.body.data.masked, true, '回收后回到公海仅脱敏');
    const recycledLead = srv.crmPoolStore._db.leads.find((item) => item.id === ids[5]);
    assert.equal(recycledLead.pool_status, 'pool');
    assert.equal(recycledLead.last_pool_reason, 'system_no_first_followup_24h');
    assert.equal(recycledLead.cooldown_until, new Date(nowRef.ms + 3 * 86400000).toISOString());
    const recycleLog = srv.crmPoolStore._db.logs.filter((log) => log.lead_id === ids[5] && log.action === 'recycle').at(-1);
    assert.equal(recycleLog.actor_id, 'system');
    assert.equal(recycleLog.reason, 'system_no_first_followup_24h');
    assert.equal(recycleLog.before_owner_id, 'demo_coach_b');
    // 原领取人（coachB）在回收后 7 天内不可重领（此时全局冷却 3 天也尚未结束 → COOLDOWN_ACTIVE）
    assert.equal((await claim(coachB, ids[5])).body.code, 'COOLDOWN_ACTIVE');
    // 连续 7 天未跟进：coachA 的 ids[6] 在 tBase+1h 跟进；推进到满 7 天 -1ms 不回收，恰好满 7 天回收
    const tFollow = tBase + 3600000;
    nowRef.ms = tFollow + 7 * 86400000 - 1;
    assert.equal((await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} })).body.data.recycled, 0);
    nowRef.ms = tFollow + 7 * 86400000;
    const recycle7 = await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    assert.ok(recycle7.body.data.leadIds.includes(ids[6]), '连续 7 天未跟进自动回收');
    const recycle7Log = srv.crmPoolStore._db.logs.filter((log) => log.lead_id === ids[6] && log.action === 'recycle').at(-1);
    assert.equal(recycle7Log.actor_id, 'system');
    assert.equal(recycle7Log.reason, 'system_no_followup_7d');
    assert.equal(recycle7Log.before_owner_id, 'demo_coach_a');

    // --- 库容上限 20：仅 claimed 计入；成交/停联/退回释放 ---
    const nowRef2 = { ms: T0 };
    const srv2 = await startServer({ nowRef: nowRef2 });
    try {
      const admin2 = await loginClient(srv2.base, DEMO_ACCOUNTS.admin.phone);
      const coachA2 = await loginClient(srv2.base, DEMO_ACCOUNTS.coachA.phone);
      const coachB2 = await loginClient(srv2.base, DEMO_ACCOUNTS.coachB.phone);
      const manager2 = await loginClient(srv2.base, DEMO_ACCOUNTS.manager.phone);
      const fx = (await admin2.request('/api/crm-pool/admin/import/synthetic-fixture')).body.data;
      assert.equal((await admin2.request('/api/crm-pool/import/commit', { method: 'POST', body: { batchId: fx.batchId, sourceName: fx.sourceName, rows: fx.rows } })).status, 200);
      const poolIds = (await coachA2.request('/api/crm-pool/pool')).body.data.items.map((item) => item.id);
      for (let i = 0; i < CRM_POOL_LIMIT; i += 1) {
        const res = await coachA2.request(`/api/crm-pool/leads/${poolIds[i]}/claim`, { method: 'POST', body: {} });
        assert.equal(res.status, 200, `第 ${i + 1} 个领取应成功`);
      }
      const capBlocked = await coachA2.request(`/api/crm-pool/leads/${poolIds[CRM_POOL_LIMIT]}/claim`, { method: 'POST', body: {} });
      assert.equal(capBlocked.status, 409);
      assert.equal(capBlocked.body.code, 'CAPACITY_LIMIT_REACHED');
      assert.equal((await coachA2.request('/api/crm-pool/bootstrap')).body.data.pool.find((item) => item.id === poolIds[CRM_POOL_LIMIT]).claim_block_reason, 'CAPACITY_LIMIT_REACHED');
      // 成交一个 → 释放 1 个库容 → 可再领
      assert.equal((await coachA2.request(`/api/crm-pool/leads/${poolIds[0]}/convert`, { method: 'POST', body: { note: '成交释放' } })).status, 200);
      assert.equal((await coachA2.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 19);
      assert.equal((await coachA2.request(`/api/crm-pool/leads/${poolIds[CRM_POOL_LIMIT]}/claim`, { method: 'POST', body: {} })).status, 200);
      assert.equal((await coachA2.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 20);
      // 停联一个 → 释放 1 个库容 → 可再领
      assert.equal((await coachA2.request(`/api/crm-pool/leads/${poolIds[1]}/stop`, { method: 'POST', body: { reason: '空号' } })).status, 200);
      assert.equal((await coachA2.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 19);
      assert.equal((await coachA2.request(`/api/crm-pool/leads/${poolIds[CRM_POOL_LIMIT + 1]}/claim`, { method: 'POST', body: {} })).status, 200);

      // --- 主管/管理员：转交、按人员回池/转交、看板与权限 ---
      assert.equal((await manager2.request('/api/crm-pool/admin/overview')).status, 200);
      assert.equal((await coachA2.request('/api/crm-pool/admin/overview')).status, 403);
      assert.equal((await coachA2.request(`/api/crm-pool/leads/${poolIds[0]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b', toOwnerName: '林教练' } })).status, 403);
      // 单客户转交（admin 执行）：coachA2 → coachB2
      const transferOne = await admin2.request(`/api/crm-pool/leads/${poolIds[2]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b', toOwnerName: '林教练', note: '区域调整' } });
      assert.equal(transferOne.status, 200, JSON.stringify(transferOne.body).slice(0, 200));
      assert.equal(JSON.stringify(transferOne.body).includes('1390002'), false, 'N4 转交写响应不得含明文手机号/姓名');
      assert.equal(transferOne.body.data.toOwnerId, 'demo_coach_b');
      assert.equal((await coachA2.request(`/api/crm-pool/leads/${poolIds[2]}`)).status, 403, '转交后旧人立即撤权');
      const newOwnerDetail = await coachB2.request(`/api/crm-pool/leads/${poolIds[2]}`);
      assert.equal(newOwnerDetail.status, 200);
      assert.equal(newOwnerDetail.body.data.lead.owner_id, 'demo_coach_b');
      assert.equal(newOwnerDetail.body.data.lead.owner_name, '林教练');
      assert.equal(newOwnerDetail.body.data.lead.phone.startsWith('1390002'), true);
      assert.equal(newOwnerDetail.body.data.permissions.can_followup, true);
      // M2：会籍经理不可读取/操作泳训经理部门客户；转交目标仅可本部门在职员工
      assert.equal((await manager2.request(`/api/crm-pool/leads/${poolIds[2]}`)).status, 403);
      assert.equal((await manager2.request(`/api/crm-pool/leads/${poolIds[2]}`)).body.code, 'CROSS_DEPARTMENT');
      const crossDeptReturn = await manager2.request(`/api/crm-pool/leads/${poolIds[2]}/admin-return`, { method: 'POST', body: { note: '越权回池' } });
      assert.equal(crossDeptReturn.status, 403);
      assert.equal(crossDeptReturn.body.code, 'CROSS_DEPARTMENT');
      const crossDeptTransfer = await manager2.request(`/api/crm-pool/leads/${poolIds[3]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b' } });
      assert.equal(crossDeptTransfer.status, 403);
      assert.equal(crossDeptTransfer.body.code, 'TARGET_OUT_OF_DEPARTMENT');
      // 转交给当前归属人 → 400（管理员视角 / 本部门经理视角均可）
      const transferSelf = await manager2.request(`/api/crm-pool/leads/${poolIds[3]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_a' } });
      assert.equal(transferSelf.status, 400, JSON.stringify(transferSelf.body));
      assert.equal(transferSelf.body.code, 'TRANSFER_TO_SELF');
      // 主管单客户回池（管理员对泳训部门客户操作；无冷却，立即回公海）
      const adminReturn = await admin2.request(`/api/crm-pool/leads/${poolIds[2]}/admin-return`, { method: 'POST', body: { note: '客户异议' } });
      assert.equal(adminReturn.status, 200);
      assert.equal(JSON.stringify(adminReturn.body).includes('1390002'), false, 'N4 主管回池写响应不得含明文手机号/姓名');
      const adminReturnDetail = await admin2.request(`/api/crm-pool/leads/${poolIds[2]}`);
      assert.equal(adminReturnDetail.body.data.lead.pool_status, 'pool');
      assert.equal(adminReturnDetail.body.data.lead.phone, undefined);
      assert.equal(adminReturnDetail.body.data.masked, true);
      const adminReturnedLead = srv2.crmPoolStore._db.leads.find((item) => item.id === poolIds[2]);
      assert.equal(adminReturnedLead.cooldown_until, null);
      // 按人员批量回池（离职）：coachB2 名下当前 0 个（刚被回池）；把 ids[3..] 转给 coachB2 再转交全部给 coachC 或回池
      const batchReturn = await admin2.request('/api/crm-pool/admin/owners/demo_coach_a/return-all', { method: 'POST', body: { note: '模拟离职回池' } });
      assert.equal(batchReturn.status, 200);
      assert.equal(batchReturn.body.data.affected, 19, 'coachA2 在库 19 个（20 - 成交1 - 停联1 - 转交1）全部回池');
      assert.equal((await coachA2.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 0);
      // 按人员批量转交：coachB2 无在库 → 先领 2 个，再从 coachA2? coachA2 已空；让 coachB2 领 2 个后转到 demo_coach_c
      assert.equal((await coachB2.request(`/api/crm-pool/leads/${poolIds[10]}/claim`, { method: 'POST', body: {} })).status, 200);
      assert.equal((await coachB2.request(`/api/crm-pool/leads/${poolIds[11]}/claim`, { method: 'POST', body: {} })).status, 200);
      // M2：会籍经理跨部门批量转交泳训员工被拒 403；由管理员执行
      const crossBulk = await manager2.request('/api/crm-pool/admin/owners/demo_coach_b/transfer-all', { method: 'POST', body: { toOwnerId: 'demo_coach_c', note: '越权批量转交' } });
      assert.equal(crossBulk.status, 403);
      assert.equal(crossBulk.body.code, 'CROSS_DEPARTMENT');
      const transferAll = await admin2.request('/api/crm-pool/admin/owners/demo_coach_b/transfer-all', { method: 'POST', body: { toOwnerId: 'demo_coach_c', toOwnerName: '赵教练', note: '组内交接' } });
      assert.equal(transferAll.status, 200, JSON.stringify(transferAll.body).slice(0, 200));
      assert.equal(transferAll.body.data.affected, 2);
      assert.equal((await coachB2.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 0);
      const coachC = await loginClient(srv2.base, '13800000003');
      assert.equal((await coachC.request('/api/crm-pool/bootstrap')).body.data.capacity.held, 2);
      // 管理看板：统计漏斗字段齐全且数字自洽
      const overview = (await admin2.request('/api/crm-pool/admin/overview')).body.data;
      assert.equal(overview.totals.leads_total, 325);
      assert.equal(overview.totals.converted, 1);
      assert.equal(overview.totals.invalid_stopped, 1);
      assert.equal(overview.totals.held, 2);
      assert.equal(overview.totals.pool_remaining, 321);
      assert.ok(overview.totals.claimed_total >= 20);
      assert.ok(overview.owners.some((row) => row.owner_id === 'demo_coach_a' && row.returned_total >= 18));
      assert.ok(overview.owners.some((row) => row.owner_id === 'demo_coach_c' && row.holding === 2));
      assert.ok(Array.isArray(overview.staff) && overview.staff.length >= 3);
      assert.ok(Array.isArray(overview.batches) && overview.batches.some((b) => b.batch_id === fx.batchId && b.action === 'import_batch'));
      // 一键转交容量校验：目标已达 20 时拒绝
      // （此处目标 coachC 在库 2，不触发；已在 store 层单测容量上限）
      const managerOverview = await manager2.request('/api/crm-pool/admin/overview');
      assert.equal(managerOverview.status, 200);
      assert.equal(managerOverview.body.data.staff.every((item) => item.department === 'huiji'), true, '经理转交下拉仅本部门可信员工');
      assert.equal(managerOverview.body.data.owners.some((row) => row.owner_id === 'demo_coach_b'), false, '会籍经理看板不包含泳训员工');
    } finally { await srv2.close(); }
  } finally { await srv.close(); }
});

test('批次回滚：未领取可一键回滚并对账、重复回滚幂等、回滚后禁止复用批次；已领取批次回滚被拒', async () => {
  const nowRef = { ms: T0 };
  const srv = await startServer({ nowRef });
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const fixture = (await admin.request('/api/crm-pool/admin/import/synthetic-fixture')).body.data;
    const commit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows } });
    assert.equal(commit.status, 200);
    const pool = (await coach.request('/api/crm-pool/pool')).body.data.items;
    // 先领取一个 → 回滚应被拒 409 ROLLBACK_BLOCKED
    assert.equal((await coach.request(`/api/crm-pool/leads/${pool[0].id}/claim`, { method: 'POST', body: {} })).status, 200);
    const blockedRollback = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    assert.equal(blockedRollback.status, 409);
    assert.equal(blockedRollback.body.code, 'ROLLBACK_BLOCKED');
    // 新服务器：导入后立即回滚
    const srv2 = await startServer({ nowRef: { ms: T0 } });
    try {
      const admin2 = await loginClient(srv2.base, DEMO_ACCOUNTS.admin.phone);
      const commit2 = await admin2.request('/api/crm-pool/import/commit', { method: 'POST', body: { batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows } });
      assert.equal(commit2.status, 200);
      const rb = await admin2.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
      assert.equal(rb.status, 200, JSON.stringify(rb.body).slice(0, 200));
      assert.equal(rb.body.data.removedLeads, 325);
      assert.equal(rb.body.data.removedOrders, 400);
      assert.deepEqual(rb.body.data.before, { leads: 325, orders: 400 });
      assert.deepEqual(rb.body.data.after, { leads: 0, orders: 0 });
      assert.equal(rb.body.data.reconcile.ok, true);
      const rb2 = await admin2.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
      assert.equal(rb2.status, 200);
      assert.equal(rb2.body.data.alreadyRolledBack, true);
      assert.equal(rb2.body.data.removedLeads, 0);
      const reuse = await admin2.request('/api/crm-pool/import/commit', { method: 'POST', body: { batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows } });
      assert.equal(reuse.status, 409);
      assert.equal(reuse.body.code, 'BATCH_ROLLED_BACK');
      const boot = await admin2.request('/api/crm-pool/bootstrap');
      assert.equal(boot.body.data.pool.length, 0);
      // 审计日志保留：import_batch + rollback_batch
      const logs = (await admin2.request('/api/crm-pool/admin/overview')).body.data.batches;
      assert.ok(logs.some((b) => b.batch_id === fixture.batchId && b.action === 'rollback_batch'));
      // 未知批次 404
      const missing = await admin2.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: 'NO-SUCH-BATCH' } });
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'BATCH_NOT_FOUND');
    } finally { await srv2.close(); }
  } finally { await srv.close(); }
});

test('管理看板统计纯函数：公海剩余/每人领取/24h首跟/意向/预约/成交/退回/逾期漏斗', () => {
  const nowMs = Date.parse('2026-12-26T10:00:00.000Z');
  const leads = [
    { id: 'a', pool_status: 'claimed', owner_id: 'u1', owner_name: '甲', claimed_at: '2026-12-26T01:00:00.000Z', first_followup_at: '2026-12-26T05:00:00.000Z', last_followup_at: '2026-12-26T05:00:00.000Z', intent_level: 'high', appointment_at: '2026-12-27T02:00:00.000Z' },
    { id: 'b', pool_status: 'claimed', owner_id: 'u1', owner_name: '甲', claimed_at: '2026-12-24T00:00:00.000Z', first_followup_at: null, last_followup_at: null, intent_level: '' },
    { id: 'c', pool_status: 'converted', owner_id: 'u2', owner_name: '乙', claimed_at: '2026-12-20T00:00:00.000Z', first_followup_at: '2026-12-20T01:00:00.000Z', last_followup_at: '2026-12-20T01:00:00.000Z', intent_level: 'medium', appointment_at: '2026-12-21T00:00:00.000Z' },
    { id: 'd', pool_status: 'pool', owner_id: '', cooldown_until: '2026-12-27T00:00:00.000Z' }
  ];
  const logs = [
    { action: 'claim', after_owner_id: 'u1', actor_id: 'u1', actor_name: '甲', lead_id: 'a' },
    { action: 'claim', after_owner_id: 'u1', actor_id: 'u1', actor_name: '甲', lead_id: 'b' },
    { action: 'claim', after_owner_id: 'u2', actor_id: 'u2', actor_name: '乙', lead_id: 'c' },
    { action: 'return', before_owner_id: 'u2', after_owner_id: '', actor_id: 'u2', actor_name: '乙', lead_id: 'd' }
  ];
  const overview = buildCrmPoolOverview({ leads, followups: [{ id: 'f1' }], logs, nowMs });
  assert.equal(overview.totals.leads_total, 4);
  assert.equal(overview.totals.pool_remaining, 1);
  assert.equal(overview.totals.pool_cooldown, 1);
  assert.equal(overview.totals.holding, 2);
  assert.equal(overview.totals.converted, 1);
  assert.equal(overview.totals.overdue, 1);
  assert.equal(overview.totals.intent, 2);
  assert.equal(overview.totals.appointment, 2);
  assert.equal(overview.totals.claimed_total, 3);
  assert.equal(overview.totals.returned_total, 1);
  assert.equal(overview.totals.first_followup_24h, 2);
  const u1 = overview.owners.find((row) => row.owner_id === 'u1');
  assert.equal(u1.claimed_total, 2);
  assert.equal(u1.first_followup_24h, 1);
  assert.equal(u1.intent_total, 1);
  assert.equal(u1.appointment_total, 1);
  assert.equal(u1.overdue_total, 1);
  const u2 = overview.owners.find((row) => row.owner_id === 'u2');
  assert.equal(u2.converted_total, 1);
  assert.equal(u2.returned_total, 1);
});

test('P0 企微入口与壳保护：未登录 HTML 导航返回 SPA 登录壳（含 /crm-pool/ 与旧深链查询串），非 HTML/API 仍 401，市场部仍 403，登录角色 200', async () => {
  const srv = await startServer();
  try {
    // 浏览器/企微 WebView 未登录直开企微应用主页候选地址：返回 SPA 壳（前端登录页），不返回 401 JSON，且壳内不含任何客户数据
    for (const path of ['/crm-pool', '/crm-pool/', '/assessment/crm-pool', '/assessment/crm-pool/', '/assessment/crm-pool/?crmTab=pool']) {
      const res = await fetch(`${srv.base}${path}`, { headers: { accept: 'text/html,application/xhtml+xml', 'sec-fetch-mode': 'navigate' } });
      assert.equal(res.status, 200, `未登录 HTML 导航应返回 SPA 壳: ${path}`);
      assert.match(res.headers.get('content-type') || '', /text\/html/i);
      const html = await res.text();
      assert.match(html, /<div id="root">/);
      assert.match(html, /<base href="\/assessment\/">/);
      assert.equal(/1390001\d{4}|1390002\d{4}/.test(html), false, '壳文件不得包含任何客户手机号');
    }
    // 非 HTML（curl/脚本）未登录仍 401；API 未登录仍 401
    for (const path of ['/crm-pool', '/crm-pool/', '/assessment/crm-pool/', '/api/crm-pool/bootstrap', '/assessment/api/crm-pool/bootstrap']) {
      const res = await fetch(`${srv.base}${path}`);
      assert.equal(res.status, 401, `非 HTML/API 未登录必须 401: ${path}`);
      assert.equal((res.headers.get('content-type') || '').includes('text/html'), false);
    }
    // 正式 BFF（createHandler，server.mjs 同源）不得开放合成夹具重置端点：仅本地 mock-server / split-local 显式 --allow-reset 才提供
    for (const resetPath of ['/api/__e2e/reset', '/assessment/api/__e2e/reset']) {
      const reset = await fetch(`${srv.base}${resetPath}`, { method: 'POST', headers: { accept: 'text/html' } });
      assert.equal(reset.status, 404, `正式服务重置端点必须 404: ${resetPath}`);
    }
    // 已登录营销角色（无 CRM 权限）：页面壳与 API 均保持 403
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone);
    const marketingShell = await fetch(`${srv.base}/crm-pool/`, { headers: { cookie: marketing.cookie, accept: 'text/html' } });
    assert.equal(marketingShell.status, 403, '营销角色直接访问 CRM 壳仍 403');
    assert.equal((await marketing.request('/api/crm-pool/bootstrap')).status, 403);
    // 已登录教练/总监：可获取 CRM 壳（200 HTML）
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const coachShell = await fetch(`${srv.base}/crm-pool/`, { headers: { cookie: coach.cookie, accept: 'text/html' } });
    assert.equal(coachShell.status, 200);
    assert.match(coachShell.headers.get('content-type') || '', /text\/html/i);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    assert.equal((await fetch(`${srv.base}/crm-pool/`, { headers: { cookie: admin.cookie, accept: 'text/html' } })).status, 200);
  } finally { await srv.close(); }
});
