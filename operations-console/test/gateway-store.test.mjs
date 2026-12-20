import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { createGatewayStore } from '../src/gateway-store.mjs';

const require = createRequire(import.meta.url);
const pure = require('../gateway/lib/pure.js');

/** 统一的假网关：校验 HMAC 签名，记录每个动作的请求体，并按动作返回合成数据 */
function stubGateway({ secret = 'test-secret', failAction = null } = {}) {
  const calls = [];
  const responses = {
    'auth.lookupByPhone': { user: { id: 'u_admin', name: '馆长', role: 'admin', isAdmin: true, phone: '13800000000' }, auth: null },
    'auth.upsertCredential': { auth: { _id: 'u_admin', tokenVersion: 1 } },
    'auth.getSessionState': { exists: true, role: 'coach', isAdmin: false, name: '教练', tokenVersion: 3, disabled: false },
    'coaches.list': { coaches: [{ id: 'c1', name: '测试' }] },
    'coaches.summary': { coaches: [{ id: 'c1', name: '测试', phoneMask: '138****8000' }] },
    'students.list': { students: [{ id: 's1', name: '甲', coachId: 'c1' }] },
    'students.roster': { students: [{ id: 's1', name: '甲', coachId: 'c1' }] },
    'students.byIds': { students: [{ id: 's1', name: '甲', coachId: 'c1', level: 'dolphin' }] },
    'students.get': { student: { id: 's1', name: '甲' } },
    'batch.create': { batch: { id: 'b1' } },
    'batch.listForActor': { batches: [{ id: 'b1' }] },
    'batch.get': { batch: { id: 'b1', studentIds: ['s1'], projectIds: [] } },
    'batch.delete': { deleted: true },
    'entries.list': { entries: [{ id: 'e1' }] },
    'entries.saveBatch': { saved: 50, skipped: 2, failed: [] },
    'entry.get': { entry: { id: 'e1' } },
    'entry.save': { entry: { id: 'e1' } },
    'entry.delete': { deleted: true }
  };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = init.body;
    const timestamp = init.headers['X-Assessment-Gateway-Timestamp'];
    const expected = createHmac('sha256', secret).update(`${timestamp}\n${body}`).digest('hex');
    assert.equal(init.headers['X-Assessment-Gateway-Signature'], expected, '每个请求都必须使用精确请求体签名');
    const payload = JSON.parse(body);
    calls.push(payload);
    if (failAction && payload.action === failAction) {
      return { ok: false, status: 403, json: async () => ({ success: false, code: 'FORBIDDEN', message: '无权', field: 'batchId' }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: responses[payload.action] ?? {} }) };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const admin = { id: 'u_admin', role: 'admin', isAdmin: true, name: '馆长' };
const coach = { id: 'c1', role: 'coach', isAdmin: false, name: '林教练' };

test('网关客户端按请求体精确签名，并显式携带本次请求身份', async () => {
  const stub = stubGateway();
  try {
    const store = createGatewayStore({ baseUrl: 'https://gateway.example/assessment-web', secret: 'test-secret' });
    const result = await store.lookupByPhone('13800000000');
    assert.equal(result.user.id, 'u_admin');
    assert.equal(stub.calls[0].action, 'auth.lookupByPhone');
    assert.equal(stub.calls[0].actor, undefined, '登录查询不需要携带业务身份');

    const coaches = await store.listCoaches(admin);
    assert.equal(coaches.length, 1);
    assert.deepEqual(stub.calls[1].actor, admin);
  } finally { stub.restore(); }
});

test('多教练并发时每个请求各自携带自己的身份，不存在全局登录人', async () => {
  const stub = stubGateway();
  try {
    const store = createGatewayStore({ baseUrl: 'https://gateway.example/assessment-web', secret: 'test-secret' });
    await Promise.all([
      store.listStudents(admin, {}),
      store.listStudents(coach, { coachId: 'c2' })
    ]);
    const actors = stub.calls.filter((call) => call.action === 'students.list').map((call) => call.actor.id);
    assert.deepEqual(actors.sort(), ['c1', 'u_admin']);
    // 教练传入的 coachId 原样上送，由服务端/网关强制覆盖为本人，避免前端伪造
    assert.equal(stub.calls.find((call) => call.actor.id === 'c1').coachId, 'c2');
  } finally { stub.restore(); }
});

test('认证与教练团队动作的路由与参数契约', async () => {
  const stub = stubGateway();
  try {
    const store = createGatewayStore({ baseUrl: 'https://gateway.example/assessment-web', secret: 'test-secret' });
    await store.upsertCredential('u_admin', { tokenVersion: 2, isDefaultPassword: true });
    await store.getSessionState('u_admin');
    await store.coachSummary(admin);
    await store.listRoster(admin, { coachIds: ['c1', 'c2'] });
    await store.getStudentsByIds(admin, ['s1']);
    await store.deleteBatch(admin, 'b1');
    const actions = stub.calls.map((call) => call.action);
    assert.deepEqual(actions, ['auth.upsertCredential', 'auth.getSessionState', 'coaches.summary', 'students.roster', 'students.byIds', 'batch.delete']);
    assert.deepEqual(stub.calls[0].patch, { tokenVersion: 2, isDefaultPassword: true });
    assert.deepEqual(stub.calls[3].coachIds, ['c1', 'c2']);
  } finally { stub.restore(); }
});

test('批量上传按 ≤50 条分块调用 entries.saveBatch 并回传幂等结果', async () => {
  const stub = stubGateway();
  try {
    const store = createGatewayStore({ baseUrl: 'https://gateway.example/assessment-web', secret: 'test-secret' });
    const entries = Array.from({ length: 50 }, (_, index) => ({ studentId: `s${index}`, projectId: 'fitness.height' }));
    const result = await store.saveEntriesBatch(coach, 'b1', entries, { onlyIfEmpty: true });
    assert.equal(result.saved, 50);
    assert.equal(result.skipped, 2);
    assert.deepEqual(stub.calls[0].entries.length, 50);
    assert.equal(stub.calls[0].onlyIfEmpty, true);
    assert.equal(stub.calls[0].batchId, 'b1');
    assert.equal(stub.calls[0].actor.id, 'c1');
  } finally { stub.restore(); }
});

test('网关错误状态与字段透传为 StoreError', async () => {
  const stub = stubGateway({ failAction: 'batch.get' });
  try {
    const store = createGatewayStore({ baseUrl: 'https://gateway.example/assessment-web', secret: 'test-secret' });
    await assert.rejects(() => store.getBatch(coach, 'batch'), (error) => error.code === 'FORBIDDEN' && error.status === 403 && error.field === 'batchId');
  } finally { stub.restore(); }
});

/* ---------------- 网关内部纯逻辑（与 server 端同一口径） ---------------- */

test('学员归属判定兼容 coachId 与 coachIds 多教练归属', () => {
  assert.equal(pure.isStudentOwnedByCoach({ coachId: 'c1' }, 'c1'), true);
  assert.equal(pure.isStudentOwnedByCoach({ coachIds: ['c0', 'c1'] }, 'c1'), true);
  assert.equal(pure.isStudentOwnedByCoach({ coachId: 'c2', coachIds: ['c2'] }, 'c1'), false);
  assert.equal(pure.isStudentOwnedByCoach(null, 'c1'), false);
});

test('批次可见性：全馆批次只对涵盖本人学员的教练开放', () => {
  const owned = new Set(['s1']);
  const allBatch = { scope: { type: 'all' }, studentIds: ['s1', 's9'], ownerCoachId: 'admin' };
  assert.equal(pure.canActorViewBatch(coach, allBatch, owned), true);
  assert.equal(pure.canActorViewBatch(coach, { ...allBatch, studentIds: ['s9'] }, owned), false);
  assert.equal(pure.canActorViewBatch(admin, { ...allBatch, studentIds: ['s9'] }, new Set()), true);
  assert.equal(pure.canActorViewBatch(coach, { scope: { type: 'coaches', coachIds: ['c1'] }, studentIds: [] }, owned), true);
});

test('暂停项目（50米跑等）在网关侧同样拒绝写入', () => {
  for (const code of ['fitness.run_50m', 'fitness.vertical_jump_reach', 'fitness.shoulder_rotation_gap', 'fitness.bmi']) {
    assert.equal(pure.isProjectHidden(code), true, code);
  }
  assert.equal(pure.isProjectHidden('fitness.height'), false);
});

test('录入主键幂等且与直连模式完全一致', () => {
  const a = pure.entryId('b1', 's1', 'fitness.height', 1);
  const b = pure.entryId('b1', 's1', 'fitness.height', 1);
  const c = pure.entryId('b1', 's1', 'fitness.height', 2);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^awe_[0-9a-f]{32}$/);
});

test('学员摘要绝不包含手机号，教练手机号脱敏', () => {
  const summary = pure.sanitizeStudent({ _id: 's1', name: '甲', phone: '13800000000', parentPhone: '13900000000', coachId: 'c1' });
  assert.equal('phone' in summary, false);
  assert.equal('parentPhone' in summary, false);
  assert.equal(pure.maskPhone('13800138000'), '138****8000');
  assert.equal(pure.maskPhone('+86 138-0013-8000'), '138****8000');
  assert.equal(pure.maskPhone(''), '');
});

test('教练网页账号状态判定', () => {
  assert.equal(pure.webStatusOf(null), 'never_logged_in');
  assert.equal(pure.webStatusOf({ disabled: true }), 'disabled');
  assert.equal(pure.webStatusOf({ isDefaultPassword: true }), 'default_password');
  assert.equal(pure.webStatusOf({ lastLoginAt: '2026-11-01T00:00:00.000Z' }), 'active');
});
