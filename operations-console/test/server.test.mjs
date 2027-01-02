import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from './support/memory-store.mjs';

/**
 * 服务端 RBAC 越权集成测试。
 * 数据层故意不做行级过滤，因此这里任何“看不到他人数据”的断言都只能由 server.mjs 自己保证。
 */
const CONFIG = { secret: 'test-session-secret', pepper: 'test-pepper', adminPhones: [], staticDir: '', sessionCacheTtlMs: 0 };

function seed() {
  return {
    users: [
      { _id: 'u_admin', name: '馆长', phone: '13800000000', role: 'admin', isAdmin: true },
      { _id: 'u_c1', name: '陈教练', phone: '13800000001', role: 'coach' },
      { _id: 'u_c2', name: '林教练', phone: '13800000002', role: 'coach' },
      { _id: 'u_parent', name: '家长', phone: '13900000000', role: 'parent' }
    ],
    students: [
      { _id: 's1', name: '小明', coachId: 'u_c1', level: 'dolphin', gender: '男', age: 8, phone: '13700000001', enrollDate: '2026-03-01' },
      { _id: 's2', name: '小红', coachId: 'u_c1', level: 'seal', gender: '女', age: 9, enrollDate: '2026-03-02' },
      { _id: 's3', name: '小刚', coachId: 'u_c2', level: 'L2', gender: '男', age: 7, enrollDate: '2026-03-03' },
      { _id: 's4', name: '小美', coachIds: ['u_c2', 'u_c1'], level: 'flying_fish', gender: '女', age: 10, enrollDate: '2026-03-04' },
      { _id: 's5', name: '已归档', coachId: 'u_c1', archived: true }
    ],
    batches: [
      { _id: 'b_all', id: 'b_all', name: '全馆十一月体测', businessDate: '2026-11-20', projectIds: ['fitness.height', 'fitness.weight'], studentIds: ['s1', 's2', 's3', 's4'], scope: { type: 'all', coachIds: [] }, ownerCoachId: 'u_admin', ownerCoachName: '馆长', status: 'active', createdAt: '2026-11-20T00:00:00.000Z' },
      { _id: 'b_c2', id: 'b_c2', name: '林教练班', businessDate: '2026-11-21', projectIds: ['fitness.height'], studentIds: ['s3'], scope: { type: 'coaches', coachIds: ['u_c2'] }, ownerCoachId: 'u_c2', ownerCoachName: '林教练', status: 'active', createdAt: '2026-11-21T00:00:00.000Z' },
      { _id: 'b_empty', id: 'b_empty', name: '空批次', businessDate: '2026-11-22', projectIds: ['fitness.height'], studentIds: ['s1', 's3'], scope: { type: 'all', coachIds: [] }, ownerCoachId: 'u_admin', ownerCoachName: '馆长', status: 'active', createdAt: '2026-11-19T00:00:00.000Z' }
    ],
    entries: [
      { _id: 'e_s1', id: 'e_s1', batchId: 'b_all', studentId: 's1', projectId: 'fitness.height', attemptNo: 1, status: 'measured', rawInput: '130', value: 130, displayValue: '130', unit: 'cm', measuredBy: 'u_c1', updatedAt: '2026-11-20T01:00:00.000Z' },
      { _id: 'e_s3', id: 'e_s3', batchId: 'b_all', studentId: 's3', projectId: 'fitness.height', attemptNo: 1, status: 'measured', rawInput: '120', value: 120, displayValue: '120', unit: 'cm', measuredBy: 'u_c2', updatedAt: '2026-11-20T02:00:00.000Z' }
    ]
  };
}

async function start() {
  const store = createMemoryStore(seed());
  const server = createServer(createHandler({ store, config: CONFIG }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { store, server, base, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** 极简 Cookie 客户端：自动保存 / 覆盖 ac_session */
function client(base) {
  let cookie = '';
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined
    });
    const setCookies = response.headers.getSetCookie?.() || [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const [name, value] = pair.split('=');
      if (name === 'ac_session') cookie = value ? `ac_session=${value}` : '';
    }
    const payload = await response.json().catch(() => ({}));
    return { status: response.status, body: payload, setCookies };
  }
  return { request, get cookie() { return cookie; }, set cookie(value) { cookie = value; } };
}

async function login(base, phone, password) {
  const api = client(base);
  const result = await api.request('/api/auth/login', { method: 'POST', body: { phone, password } });
  return { api, result };
}

const ADMIN = { phone: '13800000000', password: '000000' };
const COACH1 = { phone: '13800000001', password: '000001' };
const COACH2 = { phone: '13800000002', password: '000002' };

/* ------------------------------ 未登录 ------------------------------ */

test('未登录：/api/auth/me 返回未认证', async () => {
  const env = await start();
  try {
    const api = client(env.base);
    const me = await api.request('/api/auth/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.data, { authenticated: false, user: null });
  } finally { await env.close(); }
});

test('未登录：中枢与体测接口一律 401', async () => {
  const env = await start();
  try {
    const api = client(env.base);
    for (const path of ['/api/hub/overview', '/api/hub/admin/coaches', '/api/assessment/bootstrap', '/api/hub/students']) {
      const response = await api.request(path);
      assert.equal(response.status, 401, path);
      assert.equal(response.body.success, false);
      assert.match(response.body.message, /请先登录/);
    }
    const reset = await api.request('/api/hub/admin/coaches/u_c1/reset-password', { method: 'POST', body: {} });
    assert.equal(reset.status, 401);
  } finally { await env.close(); }
});

test('未登录网页导航显示登录壳，API 与非导航仍返回 401', async () => {
  const store = createMemoryStore(seed());
  const server = createServer(createHandler({ store, config: { ...CONFIG, staticDir: resolve('dist-static'), localPublicMount: true } }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ['/assessment/performance?tab=x', '/assessment/tasks', '/assessment/manager-reports', '/assessment/social-media', '/assessment/marketing', '/assessment/crm-pool', '/assessment/tv-control', '/assessment/students']) {
      const response = await fetch(base + path, { headers: { accept: 'text/html' } });
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type'), /text\/html/);
    }
    const api = await fetch(base + '/assessment/api/performance/snapshot', { headers: { accept: 'text/html' } });
    assert.equal(api.status, 401);
    assert.equal((await api.json()).code, 'AUTH_REQUIRED');
    const nonNavigation = await fetch(base + '/assessment/performance');
    assert.equal(nonNavigation.status, 401);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('会话 Cookie 与服务端期限一致，重启后有效，到期后网页回登录壳且 API 返回 401', async () => {
  const store = createMemoryStore(seed());
  let now = Date.now();
  const config = { ...CONFIG, staticDir: resolve('dist-static'), localPublicMount: true, now: () => now, sessionTtlMs: 120000 };
  async function open() {
    const server = createServer(createHandler({ store, config }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  }
  let env = await open();
  try {
    const response = await fetch(env.base + '/assessment/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ phone: '13800000000', password: '000000' })
    });
    assert.equal(response.status, 200);
    const setCookie = response.headers.getSetCookie().find((value) => value.startsWith('ac_session='));
    assert.match(setCookie, /Max-Age=120(?:;|$)/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
    const cookie = setCookie.split(';')[0];
    await new Promise((resolve) => env.server.close(resolve));
    env = await open();
    now += 119999;
    let page = await fetch(env.base + '/assessment/performance?x=1', { headers: { cookie, accept: 'text/html' } });
    assert.equal(page.status, 200);
    let me = await fetch(env.base + '/assessment/api/auth/me', { headers: { cookie } });
    assert.equal((await me.json()).data.authenticated, true);
    now += 1;
    page = await fetch(env.base + '/assessment/performance?x=1', { headers: { cookie, accept: 'text/html' } });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const api = await fetch(env.base + '/assessment/api/performance/snapshot', { headers: { cookie, accept: 'text/html' } });
    assert.equal(api.status, 401);
    assert.equal((await api.json()).code, 'AUTH_REQUIRED');
  } finally { await new Promise((resolve) => env.server.close(resolve)); }
});

/* ------------------------------ 登录 ------------------------------ */

test('登录：格式错误与防枚举提示', async () => {
  const env = await start();
  try {
    const api = client(env.base);
    const badFormat = await api.request('/api/auth/login', { method: 'POST', body: { phone: '138', password: 'x' } });
    assert.equal(badFormat.status, 400);

    const parent = await api.request('/api/auth/login', { method: 'POST', body: { phone: '13900000000', password: '000000' } });
    assert.equal(parent.status, 401);
    assert.equal(parent.body.message, '手机号或密码错误');

    const ghost = await api.request('/api/auth/login', { method: 'POST', body: { phone: '13812345678', password: '000000' } });
    assert.equal(ghost.status, 401);
    assert.equal(ghost.body.message, '手机号或密码错误', '不存在的手机号与错误密码必须同一文案');
  } finally { await env.close(); }
});

test('登录：首次用手机号后 6 位登录成功并落库 scrypt 哈希（users 不被写入）', async () => {
  const env = await start();
  try {
    const { api, result } = await login(env.base, COACH1.phone, COACH1.password);
    assert.equal(result.status, 200);
    assert.equal(result.body.data.user.role, 'coach');
    assert.equal(result.body.data.user.isDefaultPassword, true);
    const cookieHeader = result.setCookies.find((item) => item.startsWith('ac_session='));
    assert.match(cookieHeader, /HttpOnly/);
    assert.match(cookieHeader, /SameSite=Lax/);
    assert.match(cookieHeader, /Max-Age=2592000/);

    const record = env.store._auth.get('u_c1');
    assert.match(record.passwordHash, /^[0-9a-f]{128}$/);
    assert.equal(record.isDefaultPassword, true);
    assert.equal(record.tokenVersion, 1);
    const user = env.store._db.users.find((item) => item._id === 'u_c1');
    assert.equal('passwordHash' in user, false);
    assert.equal('passwordSalt' in user, false);

    const me = await api.request('/api/auth/me');
    assert.equal(me.body.data.authenticated, true);
    assert.equal(me.body.data.user.phoneMask, '138****0001');
    assert.equal(JSON.stringify(me.body).includes('13800000001'), false, '接口不得回传手机号原文');
  } finally { await env.close(); }
});

test('登录：伪造 / 过期 Cookie 一律拒绝', async () => {
  const env = await start();
  try {
    const api = client(env.base);
    api.cookie = 'ac_session=forged.signature';
    const response = await api.request('/api/hub/overview');
    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'AUTH_REQUIRED');
  } finally { await env.close(); }
});

test('登录：手机号维度连续失败 5 次后锁定', async () => {
  const env = await start();
  try {
    const api = client(env.base);
    let last;
    for (let i = 0; i < 5; i += 1) {
      last = await api.request('/api/auth/login', { method: 'POST', body: { phone: COACH1.phone, password: '999999' } });
    }
    assert.equal(last.status, 429);
    assert.match(last.body.message, /暂时锁定/);
    const blocked = await api.request('/api/auth/login', { method: 'POST', body: { phone: COACH1.phone, password: COACH1.password } });
    assert.equal(blocked.status, 429, '锁定期间即使密码正确也不放行');
  } finally { await env.close(); }
});

/* --------------------------- 教练越权拦截 --------------------------- */

test('越权：普通教练访问教练团队接口一律 403', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    assert.equal((await api.request('/api/hub/admin/coaches')).status, 403);
    assert.equal((await api.request('/api/hub/admin/coaches/u_c2/reset-password', { method: 'POST', body: {} })).status, 403);
    assert.equal((await api.request('/api/hub/admin/coaches/u_c2/toggle-web-access', { method: 'POST', body: { disabled: true } })).status, 403);
    assert.equal(env.store._auth.get('u_c2'), undefined, '越权调用不得产生任何副作用');
  } finally { await env.close(); }
});

test('越权：教练查询学员名册时前端传入的 coachId 被服务端忽略', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    const scoped = await api.request('/api/hub/students?coachId=u_c2&pageSize=50');
    assert.equal(scoped.status, 200);
    assert.deepEqual(scoped.body.data.items.map((item) => item.id).sort(), ['s1', 's2', 's4']);
    assert.equal(scoped.body.data.coaches, undefined, '教练不得获得教练下拉数据');
    for (const item of scoped.body.data.items) {
      assert.equal('phone' in item, false);
      assert.ok(item.levelText, '必须下发中文泳级');
    }
    const all = await api.request('/api/hub/students?pageSize=50');
    assert.deepEqual(all.body.data.items.map((item) => item.id).sort(), ['s1', 's2', 's4']);
  } finally { await env.close(); }
});

test('越权：教练查看他人学员详情返回 403', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    assert.equal((await api.request('/api/hub/students/s3')).status, 403);
    const own = await api.request('/api/hub/students/s1');
    assert.equal(own.status, 200);
    assert.equal(own.body.data.student.levelText, '海豚级');
    assert.equal(JSON.stringify(own.body).includes('13700000001'), false, '家长手机号绝不下发');
  } finally { await env.close(); }
});

test('行级切片：教练打开全馆批次只看到本人学员且没有教练分工', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    const detail = await api.request('/api/assessment/batches/b_all');
    assert.equal(detail.status, 200);
    const data = detail.body.data;
    assert.deepEqual(data.batch.studentIds.sort(), ['s1', 's2', 's4']);
    assert.equal(data.batch.studentCount, 3);
    assert.equal(data.includeCoachBreakdown, false);
    assert.deepEqual(data.stats.byCoach, []);
    assert.equal(data.stats.overview.totalStudents, 3);
    assert.deepEqual([...new Set(data.stats.students.map((row) => row.studentId))].sort(), ['s1', 's2', 's4']);
    assert.equal(JSON.stringify(data).includes('13700000001'), false, '家长手机号绝不下发');

    const forbidden = await api.request('/api/assessment/batches/b_c2');
    assert.equal(forbidden.status, 403, '不含本人学员的他人批次必须拒绝');
  } finally { await env.close(); }
});

test('行级切片：教练总览只统计本人学员，不暴露全馆与教练数', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    const overview = await api.request('/api/hub/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.body.data.scope, 'coach');
    assert.equal(overview.body.data.totalStudents, 3);
    assert.equal('totalCoaches' in overview.body.data, false);
    assert.equal(overview.body.data.latestBatch.totalStudents, 3);
  } finally { await env.close(); }
});

test('越权：教练录入 / 删除他人学员成绩被拒绝', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    const write = await api.request('/api/assessment/batches/b_all/entries', { method: 'POST', body: { studentId: 's3', projectId: 'fitness.height', status: 'measured', score: '125' } });
    assert.equal(write.status, 403);
    assert.equal(write.body.code, 'FORBIDDEN');

    const remove = await api.request('/api/assessment/batches/b_all/entries/e_s3', { method: 'DELETE' });
    assert.equal(remove.status, 403);

    const ownWrite = await api.request('/api/assessment/batches/b_all/entries', { method: 'POST', body: { studentId: 's1', projectId: 'fitness.weight', status: 'measured', score: '28.5' } });
    assert.equal(ownWrite.status, 200);
    assert.equal(ownWrite.body.data.entry.displayValue, '28.5');
  } finally { await env.close(); }
});

test('越权：教练不能删除管理员创建的批次，也不能删非空批次', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    assert.equal((await api.request('/api/assessment/batches/b_all', { method: 'DELETE' })).status, 409);

    const { api: adminApi } = await login(env.base, ADMIN.phone, ADMIN.password);
    assert.equal((await adminApi.request('/api/assessment/batches/b_all', { method: 'DELETE' })).status, 409, '非空批次不可删除');
    assert.equal((await adminApi.request('/api/assessment/batches/b_empty', { method: 'DELETE' })).status, 200);
    assert.equal(env.store._db.batches.some((batch) => batch.id === 'b_empty'), false);
  } finally { await env.close(); }
});

test('越权：教练伪造 scope=all 新建批次被强制降级为本人范围', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    const created = await api.request('/api/assessment/batches', {
      method: 'POST',
      body: { name: '我要录全馆', businessDate: '2026-11-25', projectIds: ['fitness.height'], scope: { type: 'all' } }
    });
    assert.equal(created.status, 200);
    const stored = env.store._db.batches.find((batch) => batch.id === created.body.data.batch.id);
    assert.deepEqual(stored.scope, { type: 'coaches', coachIds: ['u_c1'] });
    assert.deepEqual(stored.studentIds.sort(), ['s1', 's2', 's4']);
    assert.equal(stored.ownerCoachId, 'u_c1');
  } finally { await env.close(); }
});

test('越权：批量上传 / 预检拒绝他人学员与暂停项目', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, COACH1.phone, COACH1.password);
    const preview = await api.request('/api/assessment/batches/b_all/preview-sheet', { method: 'POST', body: { entries: [{ row: 2, studentId: 's3', projectId: 'fitness.height', score: '120' }] } });
    assert.equal(preview.status, 400);
    assert.match(preview.body.message, /只能上传本人名下学员/);

    const upload = await api.request('/api/assessment/batches/b_all/entries-batch', { method: 'POST', body: { entries: [{ studentId: 's3', projectId: 'fitness.height', score: '120' }] } });
    assert.equal(upload.status, 400);

    const hidden = await api.request('/api/assessment/batches/b_all/entries-batch', { method: 'POST', body: { entries: [{ studentId: 's1', projectId: 'fitness.run_50m', score: '9.8' }] } });
    assert.equal(hidden.status, 400);

    const ok = await api.request('/api/assessment/batches/b_all/preview-sheet', { method: 'POST', body: { entries: [
      { row: 2, studentId: 's1', projectId: 'fitness.height', score: '131' },
      { row: 3, studentId: 's2', projectId: 'fitness.height', score: '129' }
    ] } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.entries.length, 1, 's1 身高已录入，预检应自动跳过');
    assert.equal(ok.body.data.skipped, 1);

    const tooMany = await api.request('/api/assessment/batches/b_all/entries-batch', { method: 'POST', body: { entries: Array.from({ length: 51 }, () => ({ studentId: 's1', projectId: 'fitness.height', score: '130' })) } });
    assert.equal(tooMany.status, 400);
  } finally { await env.close(); }
});

test('越权：管理员创建批次可选全馆，教练创建批次只含本人名单', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, ADMIN.phone, ADMIN.password);
    const created = await api.request('/api/assessment/batches', {
      method: 'POST',
      body: { name: '全馆体测', businessDate: '2026-12-01', projectIds: ['fitness.height', 'fitness.height'], scope: { type: 'all' } }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.data.batch.studentCount, 4, '归档学员被排除');

    const invalidDate = await api.request('/api/assessment/batches', { method: 'POST', body: { name: 'x', businessDate: '2026-13-01', projectIds: ['fitness.height'] } });
    assert.equal(invalidDate.status, 400);

    const hiddenProject = await api.request('/api/assessment/batches', { method: 'POST', body: { name: 'x', businessDate: '2026-12-01', projectIds: ['fitness.run_50m'] } });
    assert.equal(hiddenProject.status, 400, '50米跑等暂停项目禁止新建');
  } finally { await env.close(); }
});

test('管理员：教练团队列表脱敏手机号并带账号状态', async () => {
  const env = await start();
  try {
    const { api } = await login(env.base, ADMIN.phone, ADMIN.password);
    const coaches = await api.request('/api/hub/admin/coaches');
    assert.equal(coaches.status, 200);
    const rows = coaches.body.data.coaches;
    assert.deepEqual(rows.map((row) => row.id).sort(), ['u_admin', 'u_c1', 'u_c2']);
    const c1 = rows.find((row) => row.id === 'u_c1');
    assert.equal(c1.phoneMask, '138****0001');
    assert.equal(c1.studentCount, 3, 's1/s2/多教练归属的 s4，归档学员不计');
    assert.equal(c1.webStatus, 'never_logged_in');
    assert.equal(JSON.stringify(rows).includes('13800000001'), false);
  } finally { await env.close(); }
});

test('管理员：重置教练密码立即踢下线并强制初始密码', async () => {
  const env = await start();
  try {
    const coach = await login(env.base, COACH1.phone, COACH1.password);
    const admin = await login(env.base, ADMIN.phone, ADMIN.password);

    const before = env.store._auth.get('u_c1').tokenVersion;
    const reset = await admin.api.request('/api/hub/admin/coaches/u_c1/reset-password', { method: 'POST', body: {} });
    assert.equal(reset.status, 200);
    assert.match(reset.body.data.message, /手机号后 6 位/);
    assert.equal(env.store._auth.get('u_c1').tokenVersion, before + 1);
    assert.equal(env.store._auth.get('u_c1').isDefaultPassword, true);

    const kicked = await coach.api.request('/api/hub/overview');
    assert.equal(kicked.status, 401, '重置后旧会话必须立即失效');

    const relogin = await login(env.base, COACH1.phone, COACH1.password);
    assert.equal(relogin.result.status, 200);
    assert.equal(relogin.result.body.data.user.isDefaultPassword, true);
  } finally { await env.close(); }
});

test('管理员：停用教练网页访问后旧会话立即失效，且不能停用自己', async () => {
  const env = await start();
  try {
    const coach = await login(env.base, COACH2.phone, COACH2.password);
    const admin = await login(env.base, ADMIN.phone, ADMIN.password);

    const self = await admin.api.request('/api/hub/admin/coaches/u_admin/toggle-web-access', { method: 'POST', body: { disabled: true } });
    assert.equal(self.status, 400);

    const disable = await admin.api.request('/api/hub/admin/coaches/u_c2/toggle-web-access', { method: 'POST', body: { disabled: true } });
    assert.equal(disable.status, 200);
    assert.equal((await coach.api.request('/api/hub/overview')).status, 401);

    const blockedLogin = await login(env.base, COACH2.phone, COACH2.password);
    assert.equal(blockedLogin.result.status, 403);
    assert.match(blockedLogin.result.body.message, /停用/);

    const enable = await admin.api.request('/api/hub/admin/coaches/u_c2/toggle-web-access', { method: 'POST', body: { disabled: false } });
    assert.equal(enable.status, 200);
    assert.equal((await login(env.base, COACH2.phone, COACH2.password)).result.status, 200);
  } finally { await env.close(); }
});

test('改密：校验当前密码、强度规则，成功后旧会话下线新密码生效', async () => {
  const env = await start();
  try {
    const { api, result } = await login(env.base, ADMIN.phone, ADMIN.password);
    const oldCookie = api.cookie;

    const wrong = await api.request('/api/auth/change-password', { method: 'POST', body: { currentPassword: '999999', newPassword: 'swim2026aa' } });
    assert.equal(wrong.status, 401);
    const weak = await api.request('/api/auth/change-password', { method: 'POST', body: { currentPassword: ADMIN.password, newPassword: 'abcdefgh' } });
    assert.equal(weak.status, 400);
    const same = await api.request('/api/auth/change-password', { method: 'POST', body: { currentPassword: ADMIN.password, newPassword: ADMIN.password } });
    assert.equal(same.status, 400);

    const changed = await api.request('/api/auth/change-password', { method: 'POST', body: { currentPassword: ADMIN.password, newPassword: 'swim2026aa' } });
    assert.equal(changed.status, 200);
    assert.equal(env.store._auth.get('u_admin').isDefaultPassword, false);
    assert.equal(env.store._auth.get('u_admin').tokenVersion, 2);

    const me = await api.request('/api/auth/me');
    assert.equal(me.body.data.user.isDefaultPassword, false, '当前浏览器必须保持在线并拿到新状态');

    const stale = client(env.base);
    stale.cookie = oldCookie;
    assert.equal((await stale.request('/api/auth/me')).body.data.authenticated, false, '改密前的旧 Cookie 必须失效');

    assert.equal((await login(env.base, ADMIN.phone, ADMIN.password)).result.status, 401, '旧密码失效');
    assert.equal((await login(env.base, ADMIN.phone, 'swim2026aa')).result.status, 200, '新密码生效');
    assert.equal(result.status, 200);
  } finally { await env.close(); }
});

test('体测中心：bootstrap 不含暂停项目，教练看不到教练下拉', async () => {
  const env = await start();
  try {
    const coach = await login(env.base, COACH1.phone, COACH1.password);
    const data = (await coach.api.request('/api/assessment/bootstrap')).body.data;
    assert.equal(data.projects.some((project) => project.code === 'fitness.run_50m'), false);
    assert.equal(data.projects.some((project) => project.code === 'fitness.bmi'), false);
    assert.deepEqual(data.coaches, []);
    assert.equal(data.batches.find((batch) => batch.id === 'b_all').studentCount, 3, '批次切换器里的学员数也要按教练口径');

    const admin = await login(env.base, ADMIN.phone, ADMIN.password);
    const adminData = (await admin.api.request('/api/assessment/bootstrap')).body.data;
    assert.equal(adminData.coaches.length, 3);
    assert.equal(adminData.batches.find((batch) => batch.id === 'b_all').studentCount, 4);
  } finally { await env.close(); }
});

test('泳级：8 级中文映射与未知值兜底', async () => {
  const env = await start();
  try {
    const admin = await login(env.base, ADMIN.phone, ADMIN.password);
    const rows = (await admin.api.request('/api/hub/students?pageSize=50')).body.data.items;
    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.equal(byId.get('s1').levelText, '海豚级');
    assert.equal(byId.get('s2').levelText, '海豹级');
    assert.equal(byId.get('s3').levelText, '海狮级', '历史 L2 也要翻译为海狮级');
    assert.equal(byId.get('s4').levelText, '飞鱼级');
    const filtered = (await admin.api.request('/api/hub/students?level=dolphin&pageSize=50')).body.data.items;
    assert.deepEqual(filtered.map((row) => row.id), ['s1']);
  } finally { await env.close(); }
});

test('批量补全资料：预检与 profile-batch 安全写入 birthDate/age，不清空已有值，拒绝他人学员', async () => {
  const env = await start();
  try {
    const coach = await login(env.base, COACH1.phone, COACH1.password);
    // 1) 预检本人学员的出生日期 + 年龄补全（无成绩也能通过）
    const preview = await coach.api.request('/api/assessment/batches/b_all/preview-sheet', {
      method: 'POST',
      body: {
        entries: [],
        profileUpdates: [
          { row: 2, studentId: 's1', birthDate: '2018-05-01' },
          { row: 3, studentId: 's2', age: 10 }
        ]
      }
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.data.profileUpdates.length, 2);

    // 2) 批量写入补全
    const saved = await coach.api.request('/api/assessment/batches/b_all/profile-batch', {
      method: 'POST',
      body: { profileUpdates: preview.body.data.profileUpdates }
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.data.updated, 2);
    assert.equal(saved.body.data.failed.length, 0);

    const detail = await coach.api.request('/api/assessment/batches/b_all');
    const byId = new Map(detail.body.data.stats.students.map((row) => [row.studentId, row]));
    assert.equal(byId.get('s1').birthDate, '2018-05-01');
    assert.equal(byId.get('s2').age, 10);

    // 3) 已有 birthDate 的学员不会被粗略 age 覆盖，也不会因空白被清空
    const noop = await coach.api.request('/api/assessment/batches/b_all/profile-batch', {
      method: 'POST',
      body: { profileUpdates: [{ row: 2, studentId: 's1', age: 6 }] }
    });
    assert.equal(noop.status, 200);
    assert.equal(noop.body.data.updated, 0);
    assert.equal(noop.body.data.skipped, 1);

    // 4) 教练不能补全他人学员（s3 属于林教练）
    const forbidden = await coach.api.request('/api/assessment/batches/b_all/profile-batch', {
      method: 'POST',
      body: { profileUpdates: [{ row: 4, studentId: 's3', birthDate: '2019-01-01' }] }
    });
    assert.equal(forbidden.status, 400);
    assert.match(forbidden.body.message, /只能补全本人名下学员/);
  } finally { await env.close(); }
});

test('学员名册批量补全：profile-roster 按角色隔离且不下发手机号，batch-profile 安全写入并拦截越权', async () => {
  const env = await start();
  try {
    const coach = await login(env.base, COACH1.phone, COACH1.password);
    const roster = await coach.api.request('/api/hub/students/profile-roster?missingOnly=1');
    assert.equal(roster.status, 200);
    assert.equal(roster.body.data.items.some((item) => item.id === 's3'), false, '教练不应看到他人学员');
    assert.equal(roster.body.data.items.every((item) => !('phone' in item)), true, '严禁下发手机号');

    const okRes = await coach.api.request('/api/hub/students/batch-profile', {
      method: 'POST',
      body: {
        updates: [
          { row: 2, studentId: 's1', birthDate: '2018-06-15' },
          { row: 3, studentId: 's2', age: 10 }
        ]
      }
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.data.updated, 2);

    const denyRes = await coach.api.request('/api/hub/students/batch-profile', {
      method: 'POST',
      body: { updates: [{ row: 2, studentId: 's3', birthDate: '2019-01-01' }] }
    });
    assert.equal(denyRes.status, 403);
  } finally { await env.close(); }
});

/* ------------------- 经理业务权限放开、口径隔离与角色解耦 ------------------- */

test('经理业务权限放开 + 总监业绩403 + 禁止操作总监账号 + 总监/教练业绩隔离', async () => {
  const { performanceSeed } = await import('./support/performance-seed.mjs');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const data = seed();
  data.users.push({ _id: 'u_mgr', name: '周经理', phone: '13800000004', role: 'manager' });
  const store = createMemoryStore(data);
  const server = createServer(createHandler({
    store,
    config: {
      ...CONFIG,
      adminPhones: ['13800000000'],
      managerPhones: [],
      performanceDir: join(root, 'performance'),
      performanceMock: performanceSeed
    }
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. 经理首登未改密：业务与业绩接口均先拦截要求改密
    const mgr = await login(base, '13800000004', '000004');
    assert.equal(mgr.result.status, 200);
    assert.equal(mgr.result.body.data.user.role, 'manager');
    assert.equal((await mgr.api.request('/api/hub/overview')).status, 403);
    assert.equal((await mgr.api.request('/api/performance/snapshot')).status, 403);

    // 2. 经理改密后：全馆体测/学员/教练团队全部 200
    const chg = await mgr.api.request('/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: '000004', newPassword: 'ManagerPass2026' }
    });
    assert.equal(chg.status, 200);
    const overview = await mgr.api.request('/api/hub/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.body.data.scope, 'venue');
    assert.equal(overview.body.data.totalStudents, 4);
    assert.equal((await mgr.api.request('/api/assessment/bootstrap')).status, 200);
    assert.equal((await mgr.api.request('/api/hub/students')).status, 200);
    assert.equal((await mgr.api.request('/api/hub/admin/coaches')).status, 200);

    // 3. 经理可管理普通教练，但严禁重置或停用总监账号（403）
    assert.equal((await mgr.api.request('/api/hub/admin/coaches/u_c1/reset-password', { method: 'POST', body: {} })).status, 200);
    assert.equal((await mgr.api.request('/api/hub/admin/coaches/u_admin/reset-password', { method: 'POST', body: {} })).status, 403);
    assert.equal((await mgr.api.request('/api/hub/admin/coaches/u_admin/toggle-web-access', { method: 'POST', body: { disabled: true } })).status, 403);

    // 4. 经理业绩口径严格锁定 manager，直链总监静态页返回 403
    const mgrSnap = await mgr.api.request('/api/performance/snapshot?scope=director');
    assert.equal(mgrSnap.status, 200);
    assert.equal(mgrSnap.body.data.scope, 'manager');
    assert.equal(mgrSnap.body.data.policy.december.amount, '160030');
    assert.equal((await fetch(base + '/performance/boss-mgr/boss.html', { headers: { cookie: mgr.api.cookie } })).status, 200);
    assert.equal((await fetch(base + '/performance/boss.html', { headers: { cookie: mgr.api.cookie } })).status, 403);
    assert.equal((await fetch(base + '/performance/boss-m.html', { headers: { cookie: mgr.api.cookie } })).status, 403);

    // 5. 总监直链经理业绩返回 403
    const adm = await login(base, ADMIN.phone, ADMIN.password);
    const admSnap = await adm.api.request('/api/performance/snapshot?scope=manager');
    assert.equal(admSnap.status, 200);
    assert.equal(admSnap.body.data.scope, 'director');
    assert.equal(admSnap.body.data.policy.december.amount, '160020');
    assert.equal((await fetch(base + '/performance/boss.html', { headers: { cookie: adm.api.cookie } })).status, 200);
    assert.equal((await fetch(base + '/performance/boss-mgr/boss.html', { headers: { cookie: adm.api.cookie } })).status, 403);
    assert.equal((await fetch(base + '/performance/boss-mgr/index.html', { headers: { cookie: adm.api.cookie } })).status, 403);

    // 6. 教练访问业绩与社媒均 403
    const coach = await login(base, COACH1.phone, COACH1.password);
    assert.equal((await coach.api.request('/api/performance/snapshot')).status, 403);
    assert.equal((await fetch(base + '/performance/boss.html', { headers: { cookie: coach.api.cookie } })).status, 403);
    assert.equal((await fetch(base + '/performance/boss-mgr/boss.html', { headers: { cookie: coach.api.cookie } })).status, 403);
    assert.equal((await fetch(base + '/performance', { headers: { cookie: coach.api.cookie } })).status, 403);
    assert.equal((await fetch(base + '/social-media', { headers: { cookie: coach.api.cookie } })).status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('角色解耦：users.isAdmin=true 经 WEB_MANAGER_PHONES / webRole=manager 判定为经理，且同手机号 parent+manager 精准命中 manager', async () => {
  const { performanceSeed } = await import('./support/performance-seed.mjs');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const data = seed();
  data.users.push(
    // 场景 A：小程序 users.isAdmin=true，通过 WEB_MANAGER_PHONES 判定为经理（不提升为 admin）
    { _id: 'u_mgr_env', name: '环境经理', phone: '13800000011', role: 'admin', isAdmin: true },
    // 场景 B：小程序 users.isAdmin=true，通过 web_console_auth.webRole='manager' 判定为经理
    { _id: 'u_mgr_auth', name: '认证经理', phone: '13800000012', role: 'admin', isAdmin: true },
    // 场景 C：同时命中 WEB_ADMIN_PHONES 与 webRole='manager'，WEB_ADMIN_PHONES 优先判为 admin
    { _id: 'u_admin_override', name: '白名单总监', phone: '13800000013', role: 'coach', isAdmin: false },
    // 场景 D：同一手机号同时存在 parent 家长文档与 manager 员工文档
    { _id: 'u_parent_dup', name: '家长同号', phone: '13800000014', role: 'parent' },
    { _id: 'u_mgr_dup', name: '经理同号', phone: '13800000014', role: 'manager' }
  );
  data.auth = {
    u_mgr_auth: { webRole: 'manager', isDefaultPassword: false, tokenVersion: 1 },
    u_admin_override: { webRole: 'manager', isDefaultPassword: false, tokenVersion: 1 }
  };
  const store = createMemoryStore(data);
  const server = createServer(createHandler({
    store,
    config: {
      ...CONFIG,
      adminPhones: ['13800000000', '13800000013'],
      managerPhones: ['13800000011'],
      performanceDir: join(root, 'performance'),
      performanceMock: performanceSeed
    }
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 场景 A：WEB_MANAGER_PHONES 覆盖 users.isAdmin=true
    const envMgr = await login(base, '13800000011', '000011');
    assert.equal(envMgr.result.status, 200);
    assert.equal(envMgr.result.body.data.user.role, 'manager');
    assert.equal(envMgr.result.body.data.user.isAdmin, false);
    await envMgr.api.request('/api/auth/change-password', { method: 'POST', body: { currentPassword: '000011', newPassword: 'EnvManager2026' } });
    const envSnap = await envMgr.api.request('/api/performance/snapshot');
    assert.equal(envSnap.status, 200);
    assert.equal(envSnap.body.data.scope, 'manager');
    assert.equal((await fetch(base + '/performance/boss.html', { headers: { cookie: envMgr.api.cookie } })).status, 403);
    // 不能重置白名单总监
    assert.equal((await envMgr.api.request('/api/hub/admin/coaches/u_admin_override/reset-password', { method: 'POST', body: {} })).status, 403);

    // 场景 B：web_console_auth.webRole='manager' 覆盖 users.isAdmin=true
    const authMgr = await login(base, '13800000012', '000012');
    assert.equal(authMgr.result.status, 200);
    assert.equal(authMgr.result.body.data.user.role, 'manager');
    assert.equal(authMgr.result.body.data.user.isAdmin, false);
    await authMgr.api.request('/api/auth/change-password', { method: 'POST', body: { currentPassword: '000012', newPassword: 'AuthManager2026' } });
    const authMe = await authMgr.api.request('/api/auth/me');
    assert.equal(authMe.body.data.user.role, 'manager');
    assert.equal((await authMgr.api.request('/api/performance/snapshot')).body.data.scope, 'manager');

    // 场景 C：WEB_ADMIN_PHONES 优先级最高
    const overrideAdmin = await login(base, '13800000013', '000013');
    assert.equal(overrideAdmin.result.status, 200);
    assert.equal(overrideAdmin.result.body.data.user.role, 'admin');
    assert.equal(overrideAdmin.result.body.data.user.isAdmin, true);
    assert.equal((await overrideAdmin.api.request('/api/performance/snapshot')).body.data.scope, 'director');

    // 场景 D：同手机号并存 parent 与 manager，精准命中 manager，不报 409 且不修改 parent
    const dupMgr = await login(base, '13800000014', '000014');
    assert.equal(dupMgr.result.status, 200);
    assert.equal(dupMgr.result.body.data.user.id, 'u_mgr_dup');
    assert.equal(dupMgr.result.body.data.user.role, 'manager');
    assert.equal(store._db.users.find((u) => u._id === 'u_parent_dup')?.role, 'parent');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('安全响应头：仅 /social-media 放宽 127.0.0.1:8787 的 connect-src/frame-src 与 Permissions-Policy，其余路由严格保持 frame-src self', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const staticDir = await mkdtemp(join(tmpdir(), 'console-social-csp-'));
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>', 'utf8');
  const data = seed();
  data.users.push({ _id: 'u_mgr', name: '周经理', phone: '13800000004', role: 'manager' });
  const store = createMemoryStore(data);
  const server = createServer(createHandler({
    store,
    config: { ...CONFIG, staticDir }
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const adm = await login(base, ADMIN.phone, ADMIN.password);
    const mgr = await login(base, '13800000004', '000004');
    await mgr.api.request('/api/auth/change-password', {
      method: 'POST',
      body: { currentPassword: '000004', newPassword: 'ManagerPass2026' }
    });
    const coach = await login(base, COACH1.phone, COACH1.password);

    for (const cookie of [adm.api.cookie, mgr.api.cookie]) {
      const socialRes = await fetch(base + '/social-media', { headers: { cookie } });
      assert.equal(socialRes.status, 200);
      const socialCsp = socialRes.headers.get('content-security-policy') || '';
      const socialPerm = socialRes.headers.get('permissions-policy') || '';
      assert.ok(socialCsp.includes("connect-src 'self' http://127.0.0.1:8787"), socialCsp);
      assert.ok(socialCsp.includes("frame-src 'self' http://127.0.0.1:8787"), socialCsp);
      assert.ok(socialPerm.includes('loopback-network=(self "http://127.0.0.1:8787")'), socialPerm);
      assert.ok(socialPerm.includes('local-network-access=(self "http://127.0.0.1:8787")'), socialPerm);
    }

    // 教练访问 /social-media 仍返回 403
    assert.equal((await fetch(base + '/social-media', { headers: { cookie: coach.api.cookie } })).status, 403);

    // 其余页面路由严格保持 frame-src 'self' 与 connect-src 'self'，绝不全局放宽
    for (const path of ['/', '/overview', '/performance', '/assessment', '/students', '/coaches']) {
      const res = await fetch(base + path, { headers: { cookie: adm.api.cookie } });
      assert.equal(res.status, 200, path);
      const csp = res.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("frame-src 'self';"), `${path} frame-src 不得放宽: ${csp}`);
      assert.ok(csp.includes("connect-src 'self';"), `${path} connect-src 不得放宽: ${csp}`);
      assert.equal(csp.includes('127.0.0.1:8787'), false, `${path} 不得出现 127.0.0.1:8787`);
      assert.equal(res.headers.get('permissions-policy'), null, `${path} 不得放宽 Permissions-Policy`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(staticDir, { recursive: true, force: true });
  }
});
