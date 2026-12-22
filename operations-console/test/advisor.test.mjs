import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  buildAdvisorFactPack, buildDeterministicAdvisorReply, buildEffectTracking, buildJobView,
  containsFalseGreenClaim, containsPhone, evaluateJobTimeout, normalizeSnapshotMeta, redactPhones,
  signBridgeRequest, bridgeBodyHash, validateAskPayload, validateBriefPut, validateBridgeSignature,
  validateEffectObservation, validateJobResult, validatePreviewAction
} from '../src/advisor-core.mjs';
import { createAdvisorMock } from '../src/advisor-mock.mjs';
import { createHandler } from '../src/http-app.mjs';
import { routeOwner } from '../src/route-owner.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed } from './support/demo-seed.mjs';
import { performanceSeed } from './support/performance-seed.mjs';
import { createReportMock } from './support/report-mock.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { createTasksMock } from './support/tasks-mock.mjs';
import { runBridgeOnce, signedBridgePost, briefFromFacts } from '../scripts/advisor-bridge.mjs';
import { createOrcaResponder, parseOrcaResponderOutput, buildOrcaResponderPrompt } from '../scripts/advisor-orca-responder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BRIDGE_SECRET = 'synthetic-local-bridge-hmac-secret';
const DIRECTOR = { phone: '13800000000', password: '000000' };
const MANAGER = { phone: '13800000004', password: '000004' };
const COACH = { phone: '13800000001', password: '000001' };
const SNAP_GREEN = {
  asOfDate: '2026-12-16', generatedAt: '2026-12-16T01:00:00Z', schemaVersion: 'sales28.daily_facts.v2',
  overallStatus: '正常', isGreen: true, managerSyncStatus: 'ok', sourceErrors: []
};
const SNAP_NOT_GREEN = {
  asOfDate: '2026-12-16', generatedAt: '2026-12-16T01:00:00Z', schemaVersion: 'sales28.daily_facts.v2',
  overallStatus: '需核对', isGreen: false, managerSyncStatus: 'failed', sourceErrors: ['经理日报同步失败：手机 13900001234 待核']
};

function contextFor(snapshot, overrides = {}) {
  return { view: 'month', range: 'month', deptFilter: 'all', periodLabel: '2026-12 月度', deptLabel: '全部部门', snapshot, ...overrides };
}

function askBody(snapshot, overrides = {}) {
  return {
    question: '核账差额现在应该优先查哪一天？',
    idempotencyKey: 'ask-test-0001',
    context: contextFor(snapshot),
    ...overrides
  };
}

function buildMock({ jobTtlMs, leaseTtlMs, snapshotFor } = {}) {
  const tv = createTvMock();
  const reports = createReportMock(tv);
  const defaultSnapshotFor = async (selection) => reports.overlay(performanceSeed(selection), selection);
  return createAdvisorMock({
    ...(jobTtlMs ? { jobTtlMs } : {}),
    ...(leaseTtlMs ? { leaseTtlMs } : {}),
    snapshotFor: snapshotFor || defaultSnapshotFor
  });
}

async function startServer({ advisorMock = buildMock() } = {}) {
  const store = createMemoryStore(demoSeed());
  const tasksMock = createTasksMock();
  const tv = createTvMock();
  const reports = createReportMock(tv);
  const performanceMock = (selection) => reports.overlay(performanceSeed(selection), selection);
  const handler = createHandler({
    store,
    config: {
      secret: 'test-advisor-secret',
      pepper: '',
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      performanceMock,
      tasksUpstream: tasksMock,
      advisorMock,
      advisorBridgeSecret: BRIDGE_SECRET,
      localPublicMount: true,
      sessionCacheTtlMs: 0
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return { base, advisorMock, tasksMock, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function login(base, account) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(account)
  });
  assert.equal(res.status, 200, `login failed for ${account.phone}`);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    async request(path, { method = 'GET', body } = {}) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: response.status, body: json, text };
    }
  };
}

test('advisor-core: 快照绑定一致性、简报/追问校验、脱敏与全绿门禁', () => {
  // 快照：is_green 与总体状态必须一致
  assert.equal(normalizeSnapshotMeta(SNAP_GREEN).needsVerification, false);
  assert.equal(normalizeSnapshotMeta(SNAP_NOT_GREEN).needsVerification, true);
  assert.throws(() => normalizeSnapshotMeta({ ...SNAP_NOT_GREEN, isGreen: true }), { status: 400 });
  assert.throws(() => normalizeSnapshotMeta({ ...SNAP_GREEN, overallStatus: '需核对' }), { status: 400 });
  assert.throws(() => normalizeSnapshotMeta({ ...SNAP_GREEN, asOfDate: '2026-13-40' }), { status: 400 });

  // 简报写入：手机号脱敏 + 证据白名单 + 禁止字段拦截
  const brief = validateBriefPut({
    briefKind: 'morning',
    runKey: 'sales28:morning:2026-12-16',
    automationId: '29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94',
    headline: '先核对差额 13900001234',
    snapshot: SNAP_NOT_GREEN,
    bullets: [{ tag: '核账', tone: 'warn', text: '联系 13900001234 核对差额', evidence: { kind: 'audit', label: '差额明细' } }],
    generatedAt: '2026-12-16T01:00:00Z'
  });
  assert.equal(brief.headline, '先核对差额 [手机号]');
  assert.equal(brief.bullets[0].text, '联系 [手机号] 核对差额');
  assert.equal(brief.snapshot.needsVerification, true);
  assert.throws(() => validateBriefPut({
    briefKind: 'weekly', runKey: 'sales28:weekly:2026-12-16', automationId: 'abc12345', headline: '测试',
    snapshot: SNAP_GREEN, bullets: [{ tag: 'x', tone: 'ok', text: '合法内容', evidence: { kind: 'audit', label: '证据' } }],
    generatedAt: '2026-12-16T01:00:00Z', raw_record: { secret: true }
  }), { status: 400 });
  assert.throws(() => validateBriefPut({
    briefKind: 'monthly', runKey: 'sales28:weekly:2026-12-16', automationId: 'abc12345', headline: '测试',
    snapshot: SNAP_GREEN, bullets: [{ tag: 'x', tone: 'ok', text: '合法内容', evidence: { kind: 'audit', label: '证据' } }],
    generatedAt: '2026-12-16T01:00:00Z'
  }), { status: 400 });
  assert.throws(() => validateBriefPut({
    briefKind: 'morning', runKey: 'sales28:morning:2026-12-16', automationId: 'abc12345', headline: '测试',
    snapshot: SNAP_NOT_GREEN, bullets: [{ tag: 'x', tone: 'ok', text: 'Bearer abcdef1234567890 泄露', evidence: { kind: 'audit', label: '证据' } }],
    generatedAt: '2026-12-16T01:00:00Z'
  }), { status: 400 });

  // 追问：幂等键/长度/凭据拦截/手机号脱敏/上下文哈希稳定
  const actor = { id: 'demo_admin', role: 'admin', isAdmin: true };
  const ask = validateAskPayload(askBody(SNAP_NOT_GREEN, { question: '联系 13900001234 核对 12-16 差额' }), actor);
  assert.equal(ask.question, '联系 [手机号] 核对 12-16 差额');
  assert.equal(ask.context.snapshot.needsVerification, true);
  assert.match(ask.contextHash, /^[0-9a-f]{64}$/);
  const askAgain = validateAskPayload(askBody(SNAP_NOT_GREEN, { question: '联系 13900001234 核对 12-16 差额' }), actor);
  assert.equal(ask.contextHash, askAgain.contextHash);
  assert.throws(() => validateAskPayload(askBody(SNAP_NOT_GREEN, { idempotencyKey: 'short' }), actor), { status: 400, field: 'idempotencyKey' });
  assert.throws(() => validateAskPayload(askBody(SNAP_NOT_GREEN, { question: 'x' }), actor), { status: 400, field: 'question' });
  assert.throws(() => validateAskPayload(askBody(SNAP_NOT_GREEN, { question: 'api_key=secretvalue123' }), actor), { status: 400, field: 'question' });
  assert.throws(() => validateAskPayload(askBody(SNAP_NOT_GREEN, { context: contextFor({ ...SNAP_NOT_GREEN, isGreen: true }) }), actor), { status: 400 });
  assert.throws(() => validateAskPayload(askBody(SNAP_NOT_GREEN, { context: contextFor(SNAP_NOT_GREEN, { deptFilter: '全部' }) }), actor), { status: 400 });

  // 预览建议：禁止把模拟数据带进正式路径；手机号脱敏
  const action = validatePreviewAction({ suggestedDraftKey: 'advisor:ask:abc123', title: '联系 13900001234', detail: '详情', department: '会籍部', visibility: 'team' });
  assert.equal(action.title, '联系 [手机号]');
  assert.throws(() => validatePreviewAction({ suggestedDraftKey: 'x', title: '标题', detail: '详情' }), { status: 400 });

  assert.equal(redactPhones('13800000000/13900001234'), '[手机号]/[手机号]');
  assert.equal(containsPhone('13800000000'), true);
  assert.equal(containsPhone('1380000000'), false);
});

test('advisor-core: 事实包 BigInt 精确聚合、零原始行/PII、确定性答复与全绿误导拦截', () => {
  const raw = performanceSeed({ scope: 'director', view: 'month', range: 'month' });
  // 增加可区分双线差距的第三位员工，验证欠额最大与完成率最低可分离
  const snapshot = {
    ...raw,
    staff: [
      ...raw.staff,
      { id: 'director-coach-2', name: '总监合成C', role: 'coach', active: true },
      { id: 'director-test', name: '测试教练X', role: 'coach', active: false, is_test: true }
    ],
    deals: [
      ...raw.deals,
      { dept: '泳训部', staff_name: '总监合成C', deal_date: '2026-12-16', product: '合成产品', card_type: '', attribute: '新客', amount: '9999.00' },
      { dept: '泳训部', staff_name: '测试教练X', deal_date: '2026-12-16', product: '测试单', card_type: '', attribute: '新客', amount: '88888.00' }
    ],
    targets: [
      ...raw.targets,
      { scope: 'person', staff_id: 'director-coach-2', target_value: '12000.00' }
    ],
    logs: [
      ...raw.logs,
      { staff_name: '总监合成A', log_date: '2026-12-16', metrics: { 资源: 1, 体验课: 1, 培训班出勤: 1, 私教课: 1, 电话: 1, 场地开发: 1, 明日预约: 1 } }
    ]
  };
  const snapshotRef = normalizeSnapshotMeta(SNAP_NOT_GREEN);
  const pack = buildAdvisorFactPack(snapshot, { view: 'month', range: 'month', deptFilter: 'all', periodLabel: '2026-12 月度', deptLabel: '全部部门', snapshotRef });
  // 测试账号与零元单被剔除：11600.25 + 8300.70 + 9999.00 = 29900.95；双部门目标 114300*2 = 228600
  assert.equal(pack.totals.allActual, '29,899.95');
  assert.equal(pack.totals.allActualCurrency, '¥29,899.95');
  assert.equal(pack.totals.depositTotal, '0');
  assert.equal(pack.totals.completionPct, 13.1);
  assert.equal(pack.totals.varianceCount, 1);
  assert.equal(pack.highlights.maxDeficit.name, '总监合成C');
  assert.equal(pack.highlights.maxDeficit.deficit, '2,001');
  assert.equal(pack.highlights.minRate.name, '总监合成B');
  assert.equal(pack.highlights.maxDeficit.name !== pack.highlights.minRate.name, true);
  assert.equal(pack.yesterdaySummary.count, 0);
  assert.equal(containsPhone(JSON.stringify(pack)), false, '事实包不得包含 11 位手机号');
  assert.equal('deals' in pack, false, '事实包不得透传原始成交流水');
  assert.ok(pack.evidence.some((e) => e.kind === 'audit'));
  assert.ok(pack.evidence.some((e) => e.kind === 'staff' && e.name === '总监合成C'));

  const reply = buildDeterministicAdvisorReply({
    question: '为什么最大欠额和最低完成率不是同一个人？',
    context: { periodLabel: '2026-12 月度', deptLabel: '全部部门', deptFilter: 'all' },
    factPack: pack,
    snapshotRef: { ...snapshotRef, needsVerification: true }
  });
  assert.match(reply.answer, /^【需核对 · 数据未全绿/);
  assert.match(reply.answer, /总监合成C/);
  assert.match(reply.answer, /总监合成B/);
  assert.ok(reply.previewActions.length === 1);
  assert.match(reply.previewActions[0].suggestedDraftKey, /^advisor:ask:/);
  assert.equal(reply.snapshot.needsVerification, true);
  // 未确认前不产生任务写入：答复本身只有预览建议
  assert.equal('task' in reply, false);

  // 全绿误导拦截：is_green=false 时宣称数据全绿/已核平必须判为违规
  assert.equal(containsFalseGreenClaim('当前快照数据全绿，可以直接汇报', false), true);
  assert.equal(containsFalseGreenClaim('is_green = true', false), true);
  assert.equal(containsFalseGreenClaim('当前数据需核对，is_green=false', false), false);
  assert.equal(containsFalseGreenClaim('数据全绿', true), false);
  assert.equal(containsFalseGreenClaim('当前快照已核平', false), true);

  // 回访对照：BigInt 精确差值 + 固定非因果说明
  const effects = buildEffectTracking([{
    taskId: 'eff_1', title: '回访', department: '会籍部', issuedDate: '2026-12-09', windowDays: 7,
    beforeAmount: 2480, beforeCount: 1, afterAmount: 9640, afterCount: 3
  }]);
  assert.equal(effects[0].delta.amount, '¥+7,160');
  assert.equal(effects[0].delta.count, 2);
  assert.equal(effects[0].caveat, '对照观察，非因果归因');
  const cents = buildEffectTracking([{
    taskId: 'eff_2', title: '小数对照', department: '泳训部', issuedDate: '2026-12-09', windowDays: 3,
    beforeAmount: 1800.5, beforeCount: 1, afterAmount: 7400.25, afterCount: 2
  }]);
  assert.equal(cents[0].delta.amount, '¥+5,599.75');
});

test('advisor-core: 本机桥 HMAC 签名短时效与状态机/超时判定', () => {
  const nowMs = 1_795_000_000_000;
  const timestamp = String(nowMs);
  const nonce = 'nonce-abcdef123';
  const body = JSON.stringify({ workerId: 'w1' });
  const path = '/assessment/api/advisor/bridge/claim';
  const signature = signBridgeRequest({ secret: BRIDGE_SECRET, timestamp, nonce, method: 'POST', path, bodyHash: bridgeBodyHash(body) });
  const headers = { 'x-advisor-timestamp': timestamp, 'x-advisor-nonce': nonce, 'x-advisor-signature': signature };
  assert.equal(validateBridgeSignature({ secret: BRIDGE_SECRET, headers, method: 'POST', path, bodyText: body, nowMs }).nonce, nonce);
  assert.throws(() => validateBridgeSignature({ secret: 'wrong-secret', headers, method: 'POST', path, bodyText: body, nowMs }), { status: 403 });
  assert.throws(() => validateBridgeSignature({ secret: BRIDGE_SECRET, headers, method: 'POST', path, bodyText: body + ' ', nowMs }), { status: 403 });
  assert.throws(() => validateBridgeSignature({ secret: BRIDGE_SECRET, headers, method: 'POST', path, bodyText: body, nowMs: nowMs + 61_000 }), { status: 403 });
  assert.throws(() => validateBridgeSignature({ secret: BRIDGE_SECRET, headers: { ...headers, 'x-advisor-signature': 'deadbeef' }, method: 'POST', path, bodyText: body, nowMs }), { status: 403 });
  assert.throws(() => validateBridgeSignature({ secret: BRIDGE_SECRET, headers: {}, method: 'POST', path, bodyText: body, nowMs }), { status: 403 });

  assert.equal(evaluateJobTimeout({ status: 'queued', expiresAt: new Date(nowMs - 1).toISOString() }, nowMs), true);
  assert.equal(evaluateJobTimeout({ status: 'leased', expiresAt: new Date(nowMs + 10_000).toISOString(), leaseUntil: new Date(nowMs - 1).toISOString() }, nowMs), true);
  assert.equal(evaluateJobTimeout({ status: 'succeeded', expiresAt: new Date(nowMs - 1).toISOString() }, nowMs), false);
  const view = buildJobView({ id: 'j1', status: 'queued', question: 'q', context: {}, snapshotRef: { isGreen: false, asOfDate: '2026-12-16' }, createdAt: 't', updatedAt: 't', expiresAt: 't', factPack: { secret: 'x' }, actorId: 'a' });
  assert.equal(view.needsVerification, true);
  assert.equal('factPack' in view, false);
  assert.equal('actorId' in view, false);
  assert.throws(() => validateEffectObservation({ title: 'x', issuedDate: 'bad' }), { status: 400 });
});

test('advisor HTTP: 权限隔离、简报只读、追问异步闭环、快照绑定与全绿拦截、超时保留原问题重试', async () => {
  const env = await startServer();
  try {
    const anon = await fetch(`${env.base}/api/advisor/briefs/latest`);
    assert.equal(anon.status, 401);
    assert.equal((await fetch(`${env.base}/api/advisor/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);

    const manager = await login(env.base, MANAGER);
    assert.equal((await manager.request('/api/advisor/briefs/latest?kind=morning')).status, 403);
    assert.equal((await manager.request('/api/advisor/ask', { method: 'POST', body: askBody(SNAP_NOT_GREEN) })).status, 403);
    assert.equal((await manager.request('/api/advisor/jobs/00000000-0000-4000-8000-000000000000')).status, 403);

    const coach = await login(env.base, COACH);
    assert.equal((await coach.request('/api/advisor/briefs/latest')).status, 403);

    const director = await login(env.base, DIRECTOR);
    const morning = await director.request('/api/advisor/briefs/latest?kind=morning');
    assert.equal(morning.status, 200);
    assert.equal(morning.body.data.configured, true);
    assert.equal(morning.body.data.brief.needsVerification, true);
    assert.equal(morning.body.data.brief.isGreen, false);
    assert.equal(morning.body.data.brief.overallStatus, '需核对');
    assert.equal(morning.body.data.brief.previewMode, 'read_only');
    assert.ok(morning.body.data.effectTracking.length >= 2);
    assert.equal(morning.body.data.effectTracking[0].caveat, '对照观察，非因果归因');
    assert.equal((await director.request('/api/advisor/briefs/latest?kind=weekly')).body.data.brief.isGreen, true);
    assert.equal((await director.request('/api/advisor/briefs/latest?kind=bad')).status, 400);
    assert.equal((await director.request('/api/advisor/briefs/latest?kind=morning&kind=weekly')).status, 400);

    // 提交追问 → 202 Accepted + jobId；幂等重放同一 jobId
    const askPayload = askBody(SNAP_NOT_GREEN);
    const ask1 = await director.request('/api/advisor/ask', { method: 'POST', body: askPayload });
    assert.equal(ask1.status, 202);
    assert.equal(ask1.body.data.status, 'queued');
    assert.equal(ask1.body.data.needsVerification, true);
    assert.equal(ask1.body.data.idempotentReplay, false);
    const jobId = ask1.body.data.jobId;
    const replay = await director.request('/api/advisor/ask', { method: 'POST', body: askPayload });
    assert.equal(replay.status, 202);
    assert.equal(replay.body.data.jobId, jobId);
    assert.equal(replay.body.data.idempotentReplay, true);
    const conflict = await director.request('/api/advisor/ask', { method: 'POST', body: askBody(SNAP_NOT_GREEN, { question: '换一个问题呢？' }) });
    assert.equal(conflict.status, 409);

    const queuedView = await director.request(`/api/advisor/jobs/${jobId}`);
    assert.equal(queuedView.status, 200);
    assert.equal(queuedView.body.data.status, 'queued');
    assert.equal(queuedView.body.data.needsVerification, true);
    assert.equal('factPack' in queuedView.body.data, false);

    // 本机桥：无签名 403；签名领取成功；回写快照不一致 400/409；全绿误导 400；合法回写成功
    assert.equal((await fetch(`${env.base}/api/advisor/bridge/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"workerId":"w"}' })).status, 403);
    const bridgeBase = `${env.base}/assessment`;
    const claimed = await signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/claim', body: { workerId: 'worker-test' } });
    assert.equal(claimed.jobId, jobId);
    assert.equal(claimed.snapshotRef.isGreen, false);
    assert.equal(containsPhone(JSON.stringify(claimed.factPack)), false, '下发给本机桥的事实包不得含手机号');
    assert.equal('deals' in claimed.factPack, false);

    const validReply = buildDeterministicAdvisorReply({
      question: claimed.question, context: claimed.context, factPack: claimed.factPack, snapshotRef: claimed.snapshotRef
    });
    // 快照绑定不一致：拒绝
    await assert.rejects(
      signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/complete', body: { jobId, workerId: 'worker-test', result: { ...validReply, snapshot: { ...claimed.snapshotRef, overallStatus: '正常', isGreen: true } } } }),
      (error) => error.status === 400 || error.status === 409
    );
    // is_green=false 却宣称数据全绿：拒绝
    await assert.rejects(
      signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/complete', body: { jobId, workerId: 'worker-test', result: { ...validReply, answer: '当前快照数据全绿，可直接汇报。' } } }),
      (error) => error.status === 400
    );
    // 正常回写（含快照引用绑定）
    const done = await signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/complete', body: { jobId, workerId: 'worker-test', result: { ...validReply, snapshot: claimed.snapshotRef } } });
    assert.equal(done.status, 'succeeded');
    const finalView = await director.request(`/api/advisor/jobs/${jobId}`);
    assert.equal(finalView.status, 200);
    assert.equal(finalView.body.data.status, 'succeeded');
    assert.equal(finalView.body.data.needsVerification, true);
    assert.match(finalView.body.data.answer, /需核对 · 数据未全绿/);
    assert.ok(finalView.body.data.evidenceRefs.length >= 1);
    assert.equal(finalView.body.data.previewActions.length, 1);
    assert.equal('factPack' in finalView.body.data, false);

    // 本机桥写入简报与回访对照（幂等）
    const newBrief = {
      briefKind: 'weekly', runKey: 'sales28:weekly:2026-12-20',
      automationId: '943aac4e-128c-4639-8ae7-c82fb82eaa72',
      headline: '周复盘：快照核验通过，聚焦未开单与五档缺口。',
      snapshot: SNAP_GREEN,
      bullets: [{ tag: '五档缺口', tone: 'info', text: '按剩余天数线型折算日需。', evidence: { kind: 'tier', pct: 100, label: '五档缺口' } }],
      generatedAt: '2026-12-20T02:00:00Z'
    };
    const put1 = await signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/briefs', body: { brief: newBrief } });
    assert.equal(put1.inserted, true);
    const put2 = await signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/briefs', body: { brief: newBrief } });
    assert.equal(put2.inserted, false);
    assert.equal(put2.duplicate, true);
    const weeklyAfter = await director.request('/api/advisor/briefs/latest?kind=weekly');
    assert.equal(weeklyAfter.body.data.brief.runKey, 'sales28:weekly:2026-12-20');
    const effect = {
      taskId: 'draft-test-001', title: '回访对照任务', department: '会籍部', issuedDate: '2026-12-18',
      windowDays: 7, beforeAmount: 1000, beforeCount: 1, afterAmount: 3500.5, afterCount: 3,
      evidenceRef: { kind: 'staff', name: '顾宁', label: '员工明细' }
    };
    const eff1 = await signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/effects', body: { effect } });
    assert.equal(eff1.inserted, true);
    const eff2 = await signedBridgePost({ base: bridgeBase, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/effects', body: { effect } });
    assert.equal(eff2.inserted, false);
    const morningAfter = await director.request('/api/advisor/briefs/latest?kind=morning');
    const tracked = morningAfter.body.data.effectTracking.find((e) => e.taskId === 'draft-test-001');
    assert.ok(tracked, '新写入的回访对照应出现在简报读取结果中');
    assert.equal(tracked.delta.amount, '¥+2,500.5');
    assert.equal(tracked.delta.count, 2);
    assert.equal(tracked.caveat, '对照观察，非因果归因');
  } finally {
    await env.close();
  }
});

test('advisor HTTP: 无 Worker 响应时超时保留原问题，可一键重试成功；三段式草稿确认幂等防重与另行下发', async () => {
  const env = await startServer({ advisorMock: buildMock({ jobTtlMs: 220, leaseTtlMs: 150 }) });
  try {
    const director = await login(env.base, DIRECTOR);
    const askPayload = askBody(SNAP_NOT_GREEN, { idempotencyKey: 'ask-timeout-0001', question: '超时后保留原问题的追问' });
    const ask = await director.request('/api/advisor/ask', { method: 'POST', body: askPayload });
    assert.equal(ask.status, 202);
    const jobId = ask.body.data.jobId;
    await new Promise((resolve) => setTimeout(resolve, 280));
    const timedOut = await director.request(`/api/advisor/jobs/${jobId}`);
    assert.equal(timedOut.status, 200);
    assert.equal(timedOut.body.data.status, 'timed_out');
    assert.equal(timedOut.body.data.retryable, true);
    assert.equal(timedOut.body.data.question, '超时后保留原问题的追问');
    assert.equal(timedOut.body.data.snapshotRef.isGreen, false);
    assert.equal(timedOut.body.data.needsVerification, true);

    // 使用新幂等键重试（保留原问题与上下文），本次由本机桥领取并回写成功
    const retryPayload = askBody(SNAP_NOT_GREEN, { idempotencyKey: 'ask-timeout-0002', question: '超时后保留原问题的追问' });
    const retry = await director.request('/api/advisor/ask', { method: 'POST', body: retryPayload });
    assert.equal(retry.status, 202);
    assert.notEqual(retry.body.data.jobId, jobId);
    const bridgeResult = await runBridgeOnce({ base: `${env.base}/assessment`, secret: BRIDGE_SECRET, workerId: 'worker-retry' });
    assert.equal(bridgeResult.claimed, true);
    assert.equal(bridgeResult.completed, true);
    const succeeded = await director.request(`/api/advisor/jobs/${retry.body.data.jobId}`);
    assert.equal(succeeded.body.data.status, 'succeeded');
    assert.equal(succeeded.body.data.question, '超时后保留原问题的追问');

    // 三段式门禁：确认前零写入；预览建议确认入草稿使用幂等键防重；下发需另行 PATCH publish
    const action = succeeded.body.data.previewActions[0];
    const dedupeKey = action.suggestedDraftKey.startsWith('advisor:') ? action.suggestedDraftKey : `advisor:${action.suggestedDraftKey}`;
    const beforeList = await director.request('/api/tasks');
    const draftCountBefore = beforeList.body.data.tasks.filter((t) => t.status === 'draft').length;

    const createDraft = (key) => director.request('/api/tasks', {
      method: 'POST',
      body: {
        title: action.title, detail: action.detail, status: 'draft', sourceType: 'chat',
        sourceTitle: 'Sales 28 经营参谋', visibility: action.visibility || 'team', dueDate: action.dueDate || null,
        sourceDedupeKey: key
      }
    });
    // 仅传 deliverable 校验：非草稿带幂等键 400
    const invalid = await director.request('/api/tasks', {
      method: 'POST',
      body: { title: '直接下发', status: 'open', assigneeUserIds: ['demo_manager'], sourceDedupeKey: dedupeKey }
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.field, 'sourceDedupeKey');

    // 并发两次确认（模拟双击）：最终只存在 1 条草稿
    const [c1, c2] = await Promise.all([createDraft(dedupeKey), createDraft(dedupeKey)]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    const ids = new Set([...c1.body.data.affectedIds, ...c2.body.data.affectedIds]);
    assert.equal(ids.size, 1, '双击确认必须命中同一条草稿');
    assert.equal(c1.body.data.affectedIds[0], c2.body.data.affectedIds[0]);
    assert.equal([c1.body.data.deduped, c2.body.data.deduped].filter(Boolean).length >= 1, true);

    const afterList = await director.request('/api/tasks');
    const drafts = afterList.body.data.tasks.filter((t) => t.status === 'draft');
    assert.equal(drafts.length, draftCountBefore + 1);
    const created = drafts.find((t) => t.id === c1.body.data.affectedIds[0]);
    assert.equal(created.status, 'draft');
    assert.equal(created.title, action.title);
    assert.equal(created.createdBy, 'demo_admin');

    // 确认后仍未自动下发（仍为 draft），需显式另行 publish
    const publish = await director.request(`/api/tasks/${created.id}`, {
      method: 'PATCH', body: { action: 'publish', assigneeUserIds: ['demo_manager'] }
    });
    assert.equal(publish.status, 200);
    assert.equal(publish.body.data.count, 1);
    const finalList = await director.request('/api/tasks');
    const published = finalList.body.data.tasks.find((t) => t.id === created.id);
    assert.equal(published.status, 'open');
    assert.equal(published.assigneeUserId, 'demo_manager');
  } finally {
    await env.close();
  }
});

test('advisor: 路由归属与桥脚本 briefFromFacts 快照绑定', () => {
  for (const path of ['/api/advisor/briefs/latest', '/api/advisor/ask', '/api/advisor/jobs/x', '/api/advisor/bridge/claim', '/assessment/api/advisor/ask']) {
    assert.equal(routeOwner(path), 'operations', path);
  }
  const facts = {
    schema_version: 'sales28.daily_facts.v2',
    generated_at: '2026-12-21T00:30:00+08:00',
    as_of_date: '2026-12-21',
    manager_sync_status: 'failed',
    overall_status: '需核对',
    is_green: false,
    source_errors: ['经理日报同步失败：token=secret-should-redact'],
    sections: {
      data_freshness: {
        sources: [
          { name: 'performance', status: 'fresh', note: '逐单已同步' },
          { name: 'manager_daily_reports', status: 'needs_review', note: '同步失败降级，联系 13900001234' }
        ]
      }
    }
  };
  const payload = briefFromFacts(facts, { kind: 'morning' });
  assert.equal(payload.snapshot.asOfDate, '2026-12-21');
  assert.equal(payload.snapshot.isGreen, false);
  assert.equal(payload.snapshot.overallStatus, '需核对');
  assert.equal(payload.snapshot.managerSyncStatus, 'failed');
  assert.equal(containsPhone(JSON.stringify(payload)), false);
  assert.match(payload.bullets[0].text, /需核对|待补数|未全绿/);
  assert.equal(payload.previewActions[0].suggestedDraftKey, 'advisor:brief:morning:2026-12-21');
  assert.throws(() => briefFromFacts({ ...facts, overall_status: '正常', is_green: false }, { kind: 'morning' }), { status: 400 });
  assert.throws(() => briefFromFacts({ ...facts, overall_status: '正常', is_green: true, source_errors: [] }, { kind: 'weekly' }), /不一致/);
});


test('advisor-orca-responder: 真实 responder 输出解析、证据白名单、禁全绿与提示词脱敏', () => {
  const factPack = {
    kind: 'sales28.advisor_fact_pack.v1',
    totals: { allActualCurrency: '¥19,900.95' },
    evidence: [{ kind: 'audit', label: '核账与差额明细（只读）' }, { kind: 'tier', pct: 100, label: '查看五档目标缺口' }]
  };
  const snapshotRef = { ...SNAP_NOT_GREEN, sourceErrors: ['经理日报同步失败（无手机号）'] };
  const envelope = {
    type: 'result',
    structured_output: {
      answer: '【需核对 · 数据未全绿（需核对）】基于当前快照：实绩 ¥19,900.95，建议先核对差额。',
      evidenceRefs: [
        { kind: 'audit', label: '核账与差额明细（只读）' },
        { kind: 'staff', name: '伪造员工' },
        { kind: 'tier', pct: 100, label: '查看五档目标缺口' }
      ],
      previewActions: [{
        suggestedDraftKey: 'advisor:ask:abc12345', title: '核对差额', detail: '仅预览，确认后才入草稿箱',
        department: '跨部门', assignee: '待指派主管', visibility: 'team', dueDate: null
      }]
    }
  };
  const parsed = parseOrcaResponderOutput(JSON.stringify(envelope), { factPack, snapshotRef });
  assert.match(parsed.answer, /需核对/);
  assert.equal(parsed.evidenceRefs.length, 2, '不在事实包白名单的证据必须被过滤');
  assert.equal(parsed.evidenceRefs.some((e) => e.kind === 'staff'), false);
  assert.equal(parsed.previewActions.length, 1);
  assert.equal(parsed.previewActions[0].suggestedDraftKey, 'advisor:ask:abc12345');

  const fenced = parseOrcaResponderOutput(JSON.stringify({
    result: '```json\n' + JSON.stringify({ answer: '【需核对 · 数据未全绿（需核对）】基于快照。', evidenceRefs: [], previewActions: [] }) + '\n```'
  }), { factPack, snapshotRef });
  assert.match(fenced.answer, /需核对/);

  assert.throws(
    () => parseOrcaResponderOutput(JSON.stringify({ answer: '当前快照数据全绿，可直接汇报。', evidenceRefs: [], previewActions: [] }), { factPack, snapshotRef }),
    { code: 'FALSE_GREEN_CLAIM' }
  );
  assert.throws(() => parseOrcaResponderOutput('not json', { factPack, snapshotRef }), { code: 'RESPONDER_BAD_JSON' });
  assert.throws(
    () => parseOrcaResponderOutput(JSON.stringify({ answer: 'x', evidenceRefs: [], previewActions: [{ suggestedDraftKey: 'bad key', title: 't', detail: 'd' }] }), { factPack, snapshotRef }),
    { status: 400 }
  );
  assert.throws(
    () => buildOrcaResponderPrompt({ question: '测试', context: {}, snapshotRef, factPack: { ...factPack, evidence: [{ kind: 'staff', name: '13800001234' }] } }),
    { code: 'FACT_PACK_PII' }
  );
});

test('advisor-orca-responder: 子进程调用（成功/超时/非零退出）与桥接回写校验', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'advisor-resp-'));
  try {
    const okScript = join(dir, 'ok.sh');
    await writeFile(okScript, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify({ structured_output: {
      answer: '【需核对 · 数据未全绿（需核对）】基于当前快照：实绩 ¥19,900.95，需先核对差额。',
      evidenceRefs: [{ kind: 'audit', label: '核账与差额明细（只读）' }],
      previewActions: [{ suggestedDraftKey: 'advisor:ask:ok123456', title: '核对差额', detail: '仅预览', department: '跨部门', assignee: '待指派主管', visibility: 'team', dueDate: null }]
    } })}'\n`);
    await chmod(okScript, 0o755);
    const fast = createOrcaResponder({ command: okScript, timeoutMs: 5000 });
    const reply = await fast({ question: '差额怎么核对？', context: { view: 'month', range: 'month', deptFilter: 'all' }, factPack: { kind: 'sales28.advisor_fact_pack.v1', evidence: [{ kind: 'audit', label: '核账与差额明细（只读）' }] }, snapshotRef: { ...SNAP_NOT_GREEN, sourceErrors: ['经理日报同步失败（无手机号）'] } });
    assert.match(reply.answer, /需核对/);
    assert.equal(reply.evidenceRefs.length, 1);
    assert.equal(reply.previewActions[0].suggestedDraftKey, 'advisor:ask:ok123456');

    const slowScript = join(dir, 'slow.sh');
    await writeFile(slowScript, '#!/bin/sh\nsleep 5\n');
    await chmod(slowScript, 0o755);
    const slow = createOrcaResponder({ command: slowScript, timeoutMs: 1000 });
    await assert.rejects(slow({ question: '测试', context: {}, factPack: { evidence: [] }, snapshotRef: { ...SNAP_NOT_GREEN, sourceErrors: ['经理日报同步失败（无手机号）'] } }), { code: 'RESPONDER_TIMEOUT' });

    const badScript = join(dir, 'bad.sh');
    await writeFile(badScript, '#!/bin/sh\ncat >/dev/null\nexit 3\n');
    await chmod(badScript, 0o755);
    const bad = createOrcaResponder({ command: badScript, timeoutMs: 3000 });
    await assert.rejects(bad({ question: '测试', context: {}, factPack: { evidence: [] }, snapshotRef: { ...SNAP_NOT_GREEN, sourceErrors: ['经理日报同步失败（无手机号）'] } }), { code: 'RESPONDER_EXIT_NONZERO' });

    // runBridgeOnce 必须 await async responder，并在本机拦截全绿误导（走 fail，不发 complete）
    const calls = [];
    const job = {
      jobId: '11111111-1111-4111-8111-111111111111', attempt: 1, question: '当前是否全绿？',
      context: { view: 'month', range: 'month', deptFilter: 'all' },
      snapshotRef: { ...SNAP_NOT_GREEN, sourceErrors: ['经理日报同步失败（无手机号）'] }, factPack: { kind: 'sales28.advisor_fact_pack.v1', evidence: [] }
    };
    const makeFetch = (reply) => async (url, init) => {
      const pathname = new URL(url).pathname;
      calls.push({ pathname, body: init?.body });
      if (pathname.endsWith('/bridge/claim')) return Response.json({ success: true, data: job });
      if (pathname.endsWith('/bridge/complete')) return Response.json({ success: true, data: { status: 'succeeded' } });
      if (pathname.endsWith('/bridge/fail')) return Response.json({ success: true, data: { status: 'failed' } });
      return Response.json({ success: false }, { status: 404 });
    };
    const falseGreen = await runBridgeOnce({
      base: 'http://127.0.0.1:9/assessment', secret: BRIDGE_SECRET, workerId: 'w-false-green',
      fetchImpl: makeFetch(), responder: async () => ({ answer: '当前快照数据全绿，可直接汇报。', evidenceRefs: [], previewActions: [] })
    });
    assert.equal(falseGreen.failed, true);
    assert.equal(calls.some((c) => c.pathname.endsWith('/bridge/complete')), false);
    assert.equal(calls.some((c) => c.pathname.endsWith('/bridge/fail')), true);

    calls.length = 0;
    const good = await runBridgeOnce({
      base: 'http://127.0.0.1:9/assessment', secret: BRIDGE_SECRET, workerId: 'w-good',
      fetchImpl: makeFetch(), responder: async () => ({ answer: '【需核对 · 数据未全绿（需核对）】基于快照：需先核对差额。', evidenceRefs: [], previewActions: [] })
    });
    assert.equal(good.completed, true);
    const completeCall = calls.find((c) => c.pathname.endsWith('/bridge/complete'));
    assert.ok(completeCall);
    const completeBody = JSON.parse(completeCall.body);
    assert.equal(completeBody.result.snapshot.asOfDate, job.snapshotRef.asOfDate);
    assert.equal(completeBody.result.snapshot.isGreen, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
