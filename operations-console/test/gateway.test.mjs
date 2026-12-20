import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { createFakeCloud } from './support/fake-cloudbase.cjs';

const require = createRequire(import.meta.url);
const SECRET = 'unit-test-gateway-secret';

/** 用内存数据库加载真实的 CloudBase 云函数（stub 掉 wx-server-sdk） */
function loadGateway(data) {
  const fake = createFakeCloud({ data });
  const originalLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (request === 'wx-server-sdk') {
      return { init() {}, DYNAMIC_CURRENT_ENV: 'test-env', database: () => fake.db };
    }
    return originalLoad.call(this, request, ...rest);
  };
  const gatewayPath = require.resolve('../gateway/index.js');
  delete require.cache[gatewayPath];
  process.env.ASSESSMENT_GATEWAY_SECRET = SECRET;
  try {
    return { gateway: require(gatewayPath), fake, restore: () => { Module._load = originalLoad; delete require.cache[gatewayPath]; } };
  } finally {
    Module._load = originalLoad;
  }
}

function eventOf(body, { secret = SECRET, timestamp = Date.now() } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(timestamp);
  const signature = createHmac('sha256', secret).update(`${ts}\n${raw}`).digest('hex');
  return { body: raw, headers: { 'x-assessment-gateway-timestamp': ts, 'x-assessment-gateway-signature': signature } };
}

async function call(env, body) {
  const result = await env.gateway.main(eventOf(body));
  return { status: result.statusCode, payload: JSON.parse(result.body) };
}

const admin = { id: 'u_admin', role: 'admin', isAdmin: true, name: '馆长' };
const coach1 = { id: 'u_c1', role: 'coach', name: '陈教练' };
const coach2 = { id: 'u_c2', role: 'coach', name: '林教练' };

function seed() {
  return {
    users: [
      { _id: 'u_admin', name: '馆长', phone: '13800000000', role: 'admin', isAdmin: true },
      { _id: 'u_c1', name: '陈教练', phone: '13800000001', role: 'coach' },
      { _id: 'u_c2', name: '林教练', phone: '+8613800000002', role: 'coach' },
      { _id: 'u_parent', name: '家长', phone: '13900000000', role: 'parent' },
      { _id: 'u_test', name: '测试教练', phone: '13800000009', role: 'coach', isTestData: true }
    ],
    students: [
      { _id: 's1', name: '小明', coachId: 'u_c1', level: 'dolphin', gender: '男', age: 8, phone: '13700000001' },
      { _id: 's2', name: '小红', coachIds: ['u_c2', 'u_c1'], level: 'seal', gender: '女', age: 9 },
      { _id: 's3', name: '小刚', coachId: 'u_c2', level: 'L2', gender: '男', age: 7 },
      { _id: 's4', name: '已归档', coachId: 'u_c1', archived: true },
      { _id: 's5', name: '测试学员', coachId: 'u_c1', isTestData: true }
    ],
    assessment_web_batches: [
      { _id: 'b_all', id: 'b_all', name: '全馆十一月体测', businessDate: '2026-11-20', projectIds: ['fitness.height', 'fitness.weight'], studentIds: ['s1', 's2', 's3'], scope: { type: 'all', coachIds: [] }, ownerCoachId: 'u_admin', ownerCoachName: '馆长', createdAt: '2026-11-20T00:00:00.000Z' },
      { _id: 'b_c1', id: 'b_c1', name: '陈教练班体测', businessDate: '2026-11-21', projectIds: ['fitness.height'], studentIds: ['s1'], scope: { type: 'coaches', coachIds: ['u_c1'] }, ownerCoachId: 'u_c1', ownerCoachName: '陈教练', createdAt: '2026-11-21T00:00:00.000Z' },
      { _id: 'b_c2', id: 'b_c2', name: '林教练班体测', businessDate: '2026-11-22', projectIds: ['fitness.height'], studentIds: ['s3'], scope: { type: 'coaches', coachIds: ['u_c2'] }, ownerCoachId: 'u_c2', ownerCoachName: '林教练', createdAt: '2026-11-22T00:00:00.000Z' }
    ],
    assessment_web_entries: [
      { _id: 'e1', id: 'e1', batchId: 'b_all', studentId: 's1', projectId: 'fitness.height', status: 'measured', value: 130, measuredBy: 'u_c1' },
      { _id: 'e2', id: 'e2', batchId: 'b_all', studentId: 's3', projectId: 'fitness.height', status: 'measured', value: 120, measuredBy: 'u_c2' }
    ]
  };
}

test('网关拒绝无效 HMAC 签名', async () => {
  const env = loadGateway(seed());
  try {
    const bad = await env.gateway.main(eventOf({ action: 'coaches.list', actor: admin }, { secret: 'wrong' }));
    assert.equal(bad.statusCode, 401);
    assert.equal(JSON.parse(bad.body).code, 'AUTH_FAILED');
    const stale = await env.gateway.main(eventOf({ action: 'coaches.list', actor: admin }, { timestamp: Date.now() - 6 * 60 * 1000 }));
    assert.equal(stale.statusCode, 401, '超过 5 分钟时间窗必须拒绝');
  } finally { env.restore(); }
});

test('auth.lookupByPhone 只认员工身份，家长与未知手机号一律视为不存在', async () => {
  const env = loadGateway(seed());
  try {
    const adminLookup = await call(env, { action: 'auth.lookupByPhone', phone: '138 0000 0000' });
    assert.equal(adminLookup.payload.data.user.id, 'u_admin');
    assert.equal(adminLookup.payload.data.user.role, 'admin');

    const coachLookup = await call(env, { action: 'auth.lookupByPhone', phone: '13800000002' });
    assert.equal(coachLookup.payload.data.user.id, 'u_c2', '带 +86 的历史手机号也要能匹配');

    const parent = await call(env, { action: 'auth.lookupByPhone', phone: '13900000000' });
    assert.equal(parent.payload.data.user, null);

    const ghost = await call(env, { action: 'auth.lookupByPhone', phone: '13812345678' });
    assert.equal(ghost.payload.data.user, null);
  } finally { env.restore(); }
});

test('auth.upsertCredential 只写 web_console_auth，绝不污染 users 集合', async () => {
  const env = loadGateway(seed());
  try {
    const result = await call(env, {
      action: 'auth.upsertCredential',
      userId: 'u_c1',
      patch: { passwordSalt: 'salt', passwordHash: 'hash', hashAlgo: 'scrypt-v1', tokenVersion: 1, isDefaultPassword: true, phone: '13800000001', role: 'admin' }
    });
    assert.equal(result.status, 200);
    const auth = env.fake.dump('web_console_auth');
    assert.equal(auth.length, 1);
    assert.equal(auth[0]._id, 'u_c1');
    assert.equal(auth[0].tokenVersion, 1);
    assert.equal(auth[0].role, undefined, '认证表不接受角色等越权字段');
    const users = env.fake.dump('users');
    const coach = users.find((item) => item._id === 'u_c1');
    assert.equal('passwordHash' in coach, false);
    assert.equal('passwordSalt' in coach, false);
    assert.equal('tokenVersion' in coach, false);
  } finally { env.restore(); }
});

test('auth.getSessionState 返回踢下线所需的实时状态', async () => {
  const env = loadGateway({
    ...seed(),
    web_console_auth: [{ _id: 'u_c1', userId: 'u_c1', disabled: true, tokenVersion: 4, isDefaultPassword: false }]
  });
  try {
    const state = await call(env, { action: 'auth.getSessionState', userId: 'u_c1' });
    assert.equal(state.payload.data.exists, true);
    assert.equal(state.payload.data.role, 'coach');
    assert.equal(state.payload.data.disabled, true);
    assert.equal(state.payload.data.tokenVersion, 4);
    const missing = await call(env, { action: 'auth.getSessionState', userId: 'nobody' });
    assert.equal(missing.payload.data.exists, false);
  } finally { env.restore(); }
});

test('coaches.list 覆盖历史管理员且排除测试数据', async () => {
  const env = loadGateway(seed());
  try {
    const result = await call(env, { action: 'coaches.list', actor: admin });
    const ids = result.payload.data.coaches.map((item) => item.id).sort();
    assert.deepEqual(ids, ['u_admin', 'u_c1', 'u_c2']);
  } finally { env.restore(); }
});

test('coaches.summary 仅管理员可用，手机号脱敏且统计只含在读学员', async () => {
  const env = loadGateway({ ...seed(), web_console_auth: [{ _id: 'u_c1', userId: 'u_c1', isDefaultPassword: true }] });
  try {
    const forbidden = await call(env, { action: 'coaches.summary', actor: coach1 });
    assert.equal(forbidden.status, 403);

    const result = await call(env, { action: 'coaches.summary', actor: admin });
    const coach = result.payload.data.coaches.find((item) => item.id === 'u_c1');
    assert.equal(coach.phoneMask, '138****0001');
    assert.equal(coach.studentCount, 2, 's1 + 多教练归属的 s2，不含归档/测试学员');
    assert.equal(coach.webStatus, 'default_password');
  } finally { env.restore(); }
});

test('students.list 普通教练被强制锁定本人名下学员且不下发手机号', async () => {
  const env = loadGateway(seed());
  try {
    const adminResult = await call(env, { action: 'students.list', actor: admin });
    assert.deepEqual(adminResult.payload.data.students.map((item) => item.id).sort(), ['s1', 's2', 's3']);

    const coachResult = await call(env, { action: 'students.list', actor: coach1, coachId: 'u_c2' });
    const ids = coachResult.payload.data.students.map((item) => item.id).sort();
    assert.deepEqual(ids, ['s1', 's2'], '前端传入的 coachId 必须被网关忽略');
    for (const student of coachResult.payload.data.students) {
      assert.equal('phone' in student, false);
      assert.equal('parentPhone' in student, false);
    }
  } finally { env.restore(); }
});

test('batch.listForActor：全馆批次只下发给涵盖本人学员的教练', async () => {
  const env = loadGateway(seed());
  try {
    const c1 = await call(env, { action: 'batch.listForActor', actor: coach1 });
    const c1Ids = c1.payload.data.batches.map((item) => item.id).sort();
    assert.deepEqual(c1Ids, ['b_all', 'b_c1']);
    const c2 = await call(env, { action: 'batch.listForActor', actor: coach2 });
    assert.deepEqual(c2.payload.data.batches.map((item) => item.id).sort(), ['b_all', 'b_c2']);
  } finally { env.restore(); }
});

test('batch.create：教练范围被强制收敛为本人，且拒绝混入他人学员', async () => {
  const env = loadGateway(seed());
  try {
    const result = await call(env, {
      action: 'batch.create',
      actor: coach1,
      batch: {
        id: 'b_new', name: '伪造全馆批次', businessDate: '2026-11-25',
        projectIds: ['fitness.height'], studentIds: ['s1'], scope: { type: 'all', coachIds: [] },
        ownerCoachId: 'u_c1', ownerCoachName: '陈教练', createdAt: '2026-11-25T00:00:00.000Z'
      }
    });
    assert.equal(result.status, 200);
    const stored = env.fake.dump('assessment_web_batches').find((item) => item.id === 'b_new');
    assert.deepEqual(stored.scope, { type: 'coaches', coachIds: ['u_c1'] }, '教练传入的 scope=all 必须被覆盖');

    const foreign = await call(env, {
      action: 'batch.create',
      actor: coach1,
      batch: { id: 'b_bad', name: '越权批次', businessDate: '2026-11-25', projectIds: ['fitness.height'], studentIds: ['s3'], ownerCoachId: 'u_c1' }
    });
    assert.equal(foreign.status, 403);
  } finally { env.restore(); }
});

test('entry.save：只能写入本人名下学员，暂停项目一律拒绝', async () => {
  const env = loadGateway(seed());
  try {
    const own = await call(env, { action: 'entry.save', actor: coach1, entry: { batchId: 'b_all', studentId: 's2', projectId: 'fitness.height', status: 'measured', rawInput: '128', schemaVersion: 1 } });
    assert.equal(own.status, 200);

    const foreign = await call(env, { action: 'entry.save', actor: coach1, entry: { batchId: 'b_all', studentId: 's3', projectId: 'fitness.height', status: 'measured', rawInput: '120' } });
    assert.equal(foreign.status, 403);

    const hidden = await call(env, { action: 'entry.save', actor: admin, entry: { batchId: 'b_all', studentId: 's3', projectId: 'fitness.run_50m', status: 'measured', rawInput: '9.8' } });
    assert.equal(hidden.status, 400);
  } finally { env.restore(); }
});

test('entries.list 对教练只返回本人名下学员记录', async () => {
  const env = loadGateway(seed());
  try {
    const coach = await call(env, { action: 'entries.list', actor: coach1, batchId: 'b_all' });
    assert.deepEqual(coach.payload.data.entries.map((entry) => entry.studentId), ['s1']);
    const adminEntries = await call(env, { action: 'entries.list', actor: admin, batchId: 'b_all' });
    assert.equal(adminEntries.payload.data.entries.length, 2);
  } finally { env.restore(); }
});

test('entries.saveBatch：单次上限 50 条、onlyIfEmpty 幂等跳过', async () => {
  const env = loadGateway(seed());
  try {
    const tooMany = await call(env, { action: 'entries.saveBatch', actor: admin, batchId: 'b_all', entries: Array.from({ length: 51 }, () => ({ studentId: 's1', projectId: 'fitness.height' })) });
    assert.equal(tooMany.status, 400);

    const first = await call(env, { action: 'entries.saveBatch', actor: coach1, batchId: 'b_all', entries: [
      { batchId: 'b_all', studentId: 's1', projectId: 'fitness.weight', status: 'measured', rawInput: '28', schemaVersion: 1 },
      { batchId: 'b_all', studentId: 's2', projectId: 'fitness.weight', status: 'measured', rawInput: '30', schemaVersion: 1 },
      { batchId: 'b_all', studentId: 's3', projectId: 'fitness.weight', status: 'measured', rawInput: '31', schemaVersion: 1 }
    ], onlyIfEmpty: true });
    assert.equal(first.payload.data.saved, 2);
    assert.equal(first.payload.data.failed.length, 1, '他人学员那一行必须失败');

    const second = await call(env, { action: 'entries.saveBatch', actor: coach1, batchId: 'b_all', entries: [
      { batchId: 'b_all', studentId: 's1', projectId: 'fitness.weight', status: 'measured', rawInput: '28', schemaVersion: 1 }
    ], onlyIfEmpty: true });
    assert.equal(second.payload.data.saved, 0);
    assert.equal(second.payload.data.skipped, 1);
  } finally { env.restore(); }
});

test('students.get：教练只能读取本人名下学员档案', async () => {
  const env = loadGateway(seed());
  try {
    const own = await call(env, { action: 'students.get', actor: coach1, studentId: 's1' });
    assert.equal(own.status, 200);
    assert.equal(own.payload.data.student.id, 's1');
    const other = await call(env, { action: 'students.get', actor: coach1, studentId: 's3' });
    assert.equal(other.status, 403);
    const adminView = await call(env, { action: 'students.get', actor: admin, studentId: 's3' });
    assert.equal(adminView.status, 200);
  } finally { env.restore(); }
});

test('batch.delete：非空批次拒删，教练不可删管理员批次', async () => {
  const env = loadGateway(seed());
  try {
    const nonEmpty = await call(env, { action: 'batch.delete', actor: admin, batchId: 'b_all' });
    assert.equal(nonEmpty.status, 409);

    const coachOnAdminBatch = await call(env, { action: 'batch.delete', actor: coach1, batchId: 'b_all' });
    assert.equal(coachOnAdminBatch.status, 403);

    const empty = await call(env, { action: 'batch.delete', actor: admin, batchId: 'b_c2' });
    assert.equal(empty.status, 200);
    assert.equal(env.fake.dump('assessment_web_batches').some((item) => item.id === 'b_c2'), false);
  } finally { env.restore(); }
});

test('students.updateProfile：支持补全 birthDate/age 且仅限本人学员', async () => {
  const env = loadGateway(seed());
  try {
    const byBirth = await call(env, {
      action: 'students.updateProfile',
      actor: coach1,
      studentId: 's1',
      patch: { birthDate: '2018-05-01' }
    });
    assert.equal(byBirth.status, 200);
    assert.equal(byBirth.payload.data.student.birthDate, '2018-05-01');
    assert.equal(typeof byBirth.payload.data.student.age, 'number');

    const byAge = await call(env, {
      action: 'students.updateProfile',
      actor: coach1,
      studentId: 's2',
      patch: { age: 10 }
    });
    assert.equal(byAge.status, 200);
    assert.equal(byAge.payload.data.student.age, 10);

    const forbidden = await call(env, {
      action: 'students.updateProfile',
      actor: coach1,
      studentId: 's3',
      patch: { age: 9 }
    });
    assert.equal(forbidden.status, 403);
  } finally { env.restore(); }
});

test('经理网关双重 RBAC：放开全馆体测/学员/教练团队，透传 webRole，同号 parent+manager 精准命中 manager', async () => {
  const data = seed();
  data.users.push(
    { _id: 'u_mgr', name: '周经理', phone: '13800000004', role: 'manager' },
    { _id: 'u_parent_same', name: '同号家长', phone: '13800000004', role: 'parent' },
    { _id: 'u_miniprogram_admin', name: '小程序管理经理', phone: '13800000006', role: 'admin', isAdmin: true }
  );
  data.web_console_auth = [...(data.web_console_auth || []), { _id: 'u_miniprogram_admin', userId: 'u_miniprogram_admin', webRole: 'manager', tokenVersion: 2 }];
  const env = loadGateway(data);
  const manager = { id: 'u_mgr', role: 'manager', isAdmin: false, isManager: true, name: '周经理' };
  try {
    const lookup = await call(env, { action: 'auth.lookupByPhone', phone: '13800000004' });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.payload.data.user.id, 'u_mgr');
    assert.equal(lookup.payload.data.user.role, 'manager');

    const sessionState = await call(env, { action: 'auth.getSessionState', userId: 'u_miniprogram_admin' });
    assert.equal(sessionState.status, 200);
    assert.equal(sessionState.payload.data.webRole, 'manager');

    assert.equal((await call(env, { action: 'coaches.summary', actor: manager })).status, 200);
    const students = await call(env, { action: 'students.list', actor: manager });
    assert.equal(students.status, 200);
    assert.equal(students.payload.data.students.length, 3);
    assert.equal((await call(env, { action: 'students.get', actor: manager, studentId: 's3' })).status, 200);
    const batches = await call(env, { action: 'batch.listForActor', actor: manager });
    assert.equal(batches.status, 200);
    assert.equal(batches.payload.data.batches.length, 3);
  } finally { env.restore(); }
});
