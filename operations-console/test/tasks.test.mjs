import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateCreateTaskPayload, validateDirectorPatchPayload, validateManagerSubmitPayload,
  validateReviewTaskPayload, validateTaskId, mapTasksRpcError
} from '../src/tasks-core.mjs';
import { createTasksUpstream } from '../src/tasks-upstream.mjs';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { createTasksMock } from './support/tasks-mock.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VALID_UUID = '11111111-1111-4111-8111-111111111101';

async function startServer(configOverrides = {}) {
  const store = createMemoryStore(demoSeed());
  const tasksMock = createTasksMock();
  const handler = createHandler({
    store,
    config: {
      secret: 'test-tasks-secret',
      pepper: '',
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      tasksUpstream: tasksMock,
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      ...configOverrides
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    tasksMock,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function createClient(base, phone, password) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password })
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          cookie,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text };
    }
  };
}

test('tasks-core: 输入校验边界与 Supabase RPC 错误映射', () => {
  const admin = { id: 'demo_admin', role: 'admin' };

  // 正常建单 + 责任人去重 + 强制注入 createdBy
  const created = validateCreateTaskPayload({
    title: '  核对冬季恒温标准  ',
    detail: '说明内容',
    assigneeUserIds: ['demo_manager', 'demo_manager', 'demo_manager_m'],
    visibility: 'team',
    status: 'open',
    dueDate: '2026-12-25',
    createdBy: 'spoofed_user'
  }, admin);
  assert.equal(created.title, '核对冬季恒温标准');
  assert.deepEqual(created.assigneeUserIds, ['demo_manager', 'demo_manager_m']);
  assert.equal(created.createdBy, 'demo_admin');

  // 异常输入拦截
  assert.throws(() => validateCreateTaskPayload({ title: '   ', assigneeUserIds: ['demo_manager'] }, admin), { status: 400, field: 'title' });
  assert.throws(() => validateCreateTaskPayload({ title: 'a'.repeat(161), assigneeUserIds: ['demo_manager'] }, admin), { status: 400, field: 'title' });
  assert.throws(() => validateCreateTaskPayload({ title: '合法标题', detail: 'x'.repeat(1001), assigneeUserIds: ['demo_manager'] }, admin), { status: 400, field: 'detail' });
  assert.throws(() => validateCreateTaskPayload({ title: '合法标题', assigneeUserIds: ['demo_manager'], dueDate: '2026-02-31' }, admin), { status: 400, field: 'dueDate' });
  assert.throws(() => validateCreateTaskPayload({ title: '合法标题', assigneeUserIds: [], status: 'open' }, admin), { status: 400, field: 'assigneeUserIds' });
  assert.throws(() => validateCreateTaskPayload({ title: '合法标题', visibility: 'public', assigneeUserIds: ['demo_manager'] }, admin), { status: 400, field: 'visibility' });

  // 草稿允许无责任人且允许无截止日期
  const draft = validateCreateTaskPayload({ title: '待定草稿', status: 'draft', dueDate: '' }, admin);
  assert.equal(draft.dueDate, null);
  assert.deepEqual(draft.assigneeUserIds, []);

  // PATCH 校验（含 batch 与单条）
  assert.throws(() => validateTaskId('not-a-uuid'), { status: 400 });
  assert.deepEqual(validateDirectorPatchPayload('batch', { action: 'publish', ids: [VALID_UUID, VALID_UUID] }), {
    action: 'publish',
    payload: { ids: [VALID_UUID] }
  });
  assert.deepEqual(validateDirectorPatchPayload('batch', { action: 'discard_meeting', sourceNoteId: 'gn_1' }), {
    action: 'discard_meeting',
    payload: { sourceNoteId: 'gn_1' }
  });
  assert.throws(() => validateDirectorPatchPayload('batch', { action: 'discard_meeting' }), { status: 400 });
  assert.throws(() => validateDirectorPatchPayload('batch', { action: 'close', ids: [VALID_UUID] }), { status: 400 });
  assert.throws(() => validateDirectorPatchPayload(VALID_UUID, { action: 'update' }), { status: 400 });

  // 经理提交与总监验收校验
  assert.throws(() => validateManagerSubmitPayload({ submitNote: '好', evidence: '飞书链接' }), { status: 400, field: 'submitNote' });
  assert.throws(() => validateManagerSubmitPayload({ submitNote: '已完成核对', evidence: '1' }), { status: 400, field: 'evidence' });
  assert.deepEqual(validateManagerSubmitPayload({ submitNote: '  已完成核对  ', evidence: '  飞书表 #01  ' }), {
    submitNote: '已完成核对',
    evidence: '飞书表 #01'
  });
  assert.throws(() => validateReviewTaskPayload({ decision: 'reject', reviewNote: '缺' }), { status: 400, field: 'reviewNote' });
  assert.deepEqual(validateReviewTaskPayload({ decision: 'approve', reviewNote: '' }), { decision: 'approve', reviewNote: '' });

  // SQLSTATE 映射
  assert.equal(mapTasksRpcError({ code: '23514', message: 'violates check constraint "tasks_no_private_for_manager"' }, 400).status, 400);
  assert.match(mapTasksRpcError({ code: '23514', message: 'tasks_no_private_for_manager' }, 400).message, /仅总监可见/);
  assert.equal(mapTasksRpcError({ code: '22023', message: '下发草稿必须指定至少一位责任人' }, 400).status, 400);
  assert.equal(mapTasksRpcError({ code: 'P0002', message: '任务不存在' }, 404).status, 404);
  assert.equal(mapTasksRpcError({ code: '42501', message: '仅可提交指派给自己的进行中公开任务' }, 403).status, 403);
  const unknownErr = mapTasksRpcError({ code: 'XX000', message: 'SELECT * FROM secret_table;' }, 500);
  assert.equal(unknownErr.status, 502);
  assert.equal(unknownErr.message.includes('SELECT'), false);
});

test('tasks-upstream: 角色令牌隔离、HTTPS 校验、RPC 错误转换与响应体积保护', async () => {
  const calls = [];
  const baseConfig = {
    baseUrl: 'https://tasks-upstream.invalid',
    apiKey: 'synthetic-api-key',
    tokens: { director: 'synthetic-director-jwt', manager: 'synthetic-manager-jwt' },
    fetchImpl: async (url, init) => {
      calls.push({ path: url.pathname, auth: init.headers.Authorization, redirect: init.redirect, body: JSON.parse(init.body) });
      if (url.pathname.endsWith('assessment_director_tasks_list')) {
        return Response.json({ today: '2026-12-16', assignees: [], counts: {}, tasks: [] });
      }
      if (url.pathname.endsWith('assessment_manager_tasks_list')) {
        return Response.json({ today: '2026-12-16', actorId: 'pilot_coach_003', counts: {}, tasks: [] });
      }
      if (url.pathname.endsWith('assessment_director_task_mutate')) {
        return Response.json({ ok: true, affectedIds: [VALID_UUID], count: 1 });
      }
      return Response.json({ ok: true, id: VALID_UUID, status: 'pending_review' });
    }
  };

  for (const bad of [
    { baseUrl: 'http://tasks-upstream.invalid' },
    { baseUrl: 'https://tasks-upstream.invalid/sub' },
    { tokens: { director: 'same', manager: 'same' } },
    { apiKey: 'synthetic-director-jwt' }
  ]) {
    assert.throws(() => createTasksUpstream({ ...baseConfig, ...bad }), { status: 503 });
  }

  const upstream = createTasksUpstream(baseConfig);
  const dirList = await upstream.listForActor({ id: 'director_zhanghao', role: 'admin', isAdmin: true });
  assert.equal(dirList.role, 'admin');
  const mgrList = await upstream.listForActor({ id: 'pilot_coach_003', role: 'manager', isManager: true });
  assert.equal(mgrList.role, 'manager');
  await upstream.mutateDirector('close', { id: VALID_UUID });
  await upstream.submitManager(VALID_UUID, { id: 'pilot_coach_003', role: 'manager' }, { submitNote: '已完成', evidence: '飞书链接' });
  await assert.rejects(upstream.listForActor({ id: 'coach_1', role: 'coach' }), { status: 403 });

  assert.deepEqual(calls, [
    { path: '/rest/v1/rpc/assessment_director_tasks_list', auth: 'Bearer synthetic-director-jwt', redirect: 'error', body: {} },
    { path: '/rest/v1/rpc/assessment_manager_tasks_list', auth: 'Bearer synthetic-manager-jwt', redirect: 'error', body: { p_actor_id: 'pilot_coach_003' } },
    { path: '/rest/v1/rpc/assessment_director_task_mutate', auth: 'Bearer synthetic-director-jwt', redirect: 'error', body: { p_action: 'close', p_payload: { id: VALID_UUID } } },
    {
      path: '/rest/v1/rpc/assessment_manager_task_submit',
      auth: 'Bearer synthetic-manager-jwt',
      redirect: 'error',
      body: { p_task_id: VALID_UUID, p_actor_id: 'pilot_coach_003', p_submit_note: '已完成', p_evidence: '飞书链接' }
    }
  ]);

  // 透传业务 RPC 错误
  const errorUpstream = createTasksUpstream({
    ...baseConfig,
    fetchImpl: async () => new Response(JSON.stringify({ code: '23514', message: 'tasks_no_private_for_manager' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    })
  });
  await assert.rejects(errorUpstream.mutateDirector('create', {}), { status: 400, code: 'CONSTRAINT_VIOLATION' });

  // 体积超限保护
  const hugeUpstream = createTasksUpstream({
    ...baseConfig,
    fetchImpl: async () => new Response('x'.repeat(9 * 1024 * 1024), { status: 200 })
  });
  await assert.rejects(hugeUpstream.listForActor({ id: 'director_zhanghao', role: 'admin', isAdmin: true }), { status: 502 });
});

test('tasks-mock: 三条数据库硬约束、防误消拆单、退回保留截止日、跨经理硬脱敏与整场丢弃', async () => {
  const mock = createTasksMock();
  const admin = { id: 'demo_admin', role: 'admin', isAdmin: true };
  const mgr1 = { id: 'demo_manager', role: 'manager', isManager: true };
  const mgr2 = { id: 'demo_manager_m', role: 'manager', isManager: true };

  // 约束 1：仅总监可见禁止指派给经理（create / update / publish）
  await assert.rejects(
    mock.mutateDirector('create', { title: '私密任务', assigneeUserIds: ['demo_manager'], visibility: 'director_only', status: 'open' }),
    { status: 400, code: 'CONSTRAINT_VIOLATION' }
  );
  await assert.rejects(
    mock.mutateDirector('publish', { id: '11111111-1111-4111-8111-111111111101', assigneeUserIds: ['demo_manager'], visibility: 'director_only' }),
    { status: 400, code: 'CONSTRAINT_VIOLATION' }
  );

  // 约束 2：下发必须指定责任人（批量下发含未指派草稿整体失败）
  await assert.rejects(
    mock.mutateDirector('publish', { ids: ['11111111-1111-4111-8111-111111111103'] }),
    { status: 400 }
  );

  // 整场丢弃外部会议草稿（2 条同时丢弃，不影响周一例会草稿）
  const discarded = await mock.mutateDirector('discard_meeting', { sourceNoteId: 'lw_demo_vendor_02' });
  assert.equal(discarded.count, 2);

  // 单条草稿拆分两位经理下发，生成 2 条独立行且共享 batchKey
  const splitRes = await mock.mutateDirector('publish', {
    id: '11111111-1111-4111-8111-111111111101',
    assigneeUserIds: ['demo_manager', 'demo_manager_m'],
    dueDate: '2026-12-25'
  });
  assert.equal(splitRes.count, 2);
  const [taskM1Id, taskM2Id] = splitRes.affectedIds;

  const afterSplit = await mock.listForActor(admin);
  const rowM1 = afterSplit.tasks.find((t) => t.id === taskM1Id);
  const rowM2 = afterSplit.tasks.find((t) => t.id === taskM2Id);
  assert.ok(rowM1.batchKey && rowM1.batchKey === rowM2.batchKey);
  assert.equal(rowM1.assigneeUserId, 'demo_manager');
  assert.equal(rowM2.assigneeUserId, 'demo_manager_m');

  // 约束 3：经理 1 空凭据提交被拒
  await assert.rejects(
    mock.submitManager(taskM1Id, mgr1, { submitNote: '已完成', evidence: ' ' }),
    { status: 400 }
  );

  // 经理 1 提交本人任务后，经理 2 的独立任务仍为 open（防误消）
  await mock.submitManager(taskM1Id, mgr1, { submitNote: '已完成周经理负责部分', evidence: '飞书台账 #A1' });
  const m2View = await mock.listForActor(mgr2);
  const m2OwnSplit = m2View.tasks.find((t) => t.id === taskM2Id);
  assert.equal(m2OwnSplit.status, 'open');
  assert.equal(m2OwnSplit.isMine, true);

  // 经理互看硬脱敏：经理 2 看不到草稿、看不到私密项、看不到经理 1 逾期红标/退回原因/成果凭据
  assert.equal(m2View.tasks.some((t) => t.status === 'draft'), false);
  assert.equal(m2View.tasks.some((t) => t.visibility === 'director_only'), false);
  const peerOverdue = m2View.tasks.find((t) => t.id === '11111111-1111-4111-8111-111111111106');
  assert.ok(peerOverdue);
  assert.equal(peerOverdue.isMine, false);
  assert.equal(peerOverdue.isOverdue, false);
  assert.equal(peerOverdue.reviewNote, '');
  assert.equal(peerOverdue.submitNote, '');
  assert.equal(peerOverdue.evidence, '');
  const peerPending = m2View.tasks.find((t) => t.id === taskM1Id);
  assert.equal(peerPending.submitNote, '');
  assert.equal(peerPending.evidence, '');

  // 总监退回重做：空原因被拒，填写原因后回到 open 且原 dueDate 严格不变
  await assert.rejects(mock.mutateDirector('review', { id: taskM1Id, decision: 'reject', reviewNote: '差' }), { status: 400 });
  await mock.mutateDirector('review', { id: taskM1Id, decision: 'reject', reviewNote: '请补充续费家长明细表' });
  const afterReject = await mock.listForActor(admin);
  const rejectedRow = afterReject.tasks.find((t) => t.id === taskM1Id);
  assert.equal(rejectedRow.status, 'open');
  assert.equal(rejectedRow.dueDate, '2026-12-25');
  assert.equal(rejectedRow.reviewNote, '请补充续费家长明细表');
});

test('HTTP 路由鉴权与全链路：未登录 401、教练 403、经理首改密门禁与隔离、总监全流程', async () => {
  const srv = await startServer();
  try {
    // 1. 未登录一律 401
    for (const [method, path] of [
      ['GET', '/tasks'],
      ['GET', '/assessment/tasks'],
      ['GET', '/api/tasks'],
      ['POST', '/api/tasks'],
      ['PATCH', `/api/tasks/${VALID_UUID}`],
      ['POST', `/api/tasks/${VALID_UUID}/submit`],
      ['POST', `/api/tasks/${VALID_UUID}/review`]
    ]) {
      const res = await fetch(`${srv.base}${path}`, { method });
      assert.equal(res.status, 401, `${method} ${path} 应返回 401`);
    }

    const admin = await createClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const coach = await createClient(srv.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);
    const mgr1 = await createClient(srv.base, DEMO_ACCOUNTS.manager.phone, DEMO_ACCOUNTS.manager.password);
    const mgr2 = await createClient(srv.base, DEMO_ACCOUNTS.managerMobile.phone, DEMO_ACCOUNTS.managerMobile.password);

    // 2. 教练访问页面与全部 5 个任务 API 一律 403
    for (const [method, path, body] of [
      ['GET', '/tasks'],
      ['GET', '/assessment/tasks'],
      ['GET', '/api/tasks'],
      ['POST', '/api/tasks', { title: 'x', assigneeUserIds: ['demo_manager'] }],
      ['PATCH', `/api/tasks/${VALID_UUID}`, { action: 'close' }],
      ['POST', `/api/tasks/${VALID_UUID}/submit`, { submitNote: '已完成', evidence: '飞书' }],
      ['POST', `/api/tasks/${VALID_UUID}/review`, { decision: 'approve', reviewNote: '' }]
    ]) {
      const res = await coach.request(path, { method, body });
      assert.equal(res.status, 403, `教练访问 ${method} ${path} 应返回 403`);
    }

    // 3. 经理首次登录未改密：访问 /tasks 与 /api/tasks 返回 403 PASSWORD_CHANGE_REQUIRED
    assert.equal((await mgr1.request('/tasks')).status, 403);
    const blocked = await mgr1.request('/api/tasks');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');

    // 两位经理改密
    for (const [client, acc] of [[mgr1, DEMO_ACCOUNTS.manager], [mgr2, DEMO_ACCOUNTS.managerMobile]]) {
      const ch = await client.request('/api/auth/change-password', {
        method: 'POST',
        body: { currentPassword: acc.password, newPassword: 'TasksManager2026' }
      });
      assert.equal(ch.status, 200);
      // 刷新最新 cookie
      const relogin = await createClient(srv.base, acc.phone, 'TasksManager2026');
      client.cookie = relogin.cookie;
      client.request = relogin.request;
    }

    // 4. /tasks 与 /assessment/tasks 正常响应且保持严格 CSP（绝不放宽 127.0.0.1:8787）
    const tasksHtml = await mgr1.request('/assessment/tasks');
    assert.equal(tasksHtml.status, 200);
    assert.doesNotMatch(tasksHtml.headers.get('content-security-policy') || '', /127\.0\.0\.1:8787/);

    // 5. 经理禁止新建/编辑/批量/验收，禁止替他人提交
    assert.equal((await mgr1.request('/api/tasks', { method: 'POST', body: { title: '越权新建', assigneeUserIds: ['demo_manager'] } })).status, 403);
    assert.equal((await mgr1.request(`/api/tasks/${VALID_UUID}`, { method: 'PATCH', body: { action: 'close' } })).status, 403);
    assert.equal((await mgr1.request('/api/tasks/batch', { method: 'PATCH', body: { action: 'discard_meeting', sourceNoteId: 'lw_demo_vendor_02' } })).status, 403);
    assert.equal((await mgr1.request('/api/tasks/11111111-1111-4111-8111-111111111105/review', { method: 'POST', body: { decision: 'approve', reviewNote: '' } })).status, 403);
    // 尝试代提交经理 2 的任务（即使请求体伪造 actorId 也被忽略并 403）
    assert.equal((await mgr1.request('/api/tasks/11111111-1111-4111-8111-111111111107/submit', {
      method: 'POST',
      body: { actorId: 'demo_manager_m', submitNote: '代提成果', evidence: '代提凭据' }
    })).status, 403);

    // 6. 总监禁止误调 /submit（引导使用关闭/验收）
    assert.equal((await admin.request('/api/tasks/11111111-1111-4111-8111-111111111108/submit', {
      method: 'POST',
      body: { submitNote: '总监提交', evidence: '凭据' }
    })).status, 403);

    // 7. 总监新建双经理拆单 → 经理 1 提交 → 总监退回 → 经理 1 重提 → 总监确认关闭
    const created = await admin.request('/api/tasks', {
      method: 'POST',
      body: {
        title: '双经理联合演练任务',
        detail: '验证 HTTP 全链路闭环',
        assigneeUserIds: ['demo_manager', 'demo_manager_m'],
        visibility: 'team',
        status: 'open',
        dueDate: '2026-12-28'
      }
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.data.count, 2);
    const [m1TaskId, m2TaskId] = created.body.data.affectedIds;

    // 空凭据拒收 400
    assert.equal((await mgr1.request(`/api/tasks/${m1TaskId}/submit`, {
      method: 'POST',
      body: { submitNote: '只填了说明', evidence: '' }
    })).status, 400);

    // 经理 1 正常提交
    const sub1 = await mgr1.request(`/api/tasks/${m1TaskId}/submit`, {
      method: 'POST',
      body: { submitNote: '第一轮交付成果', evidence: '飞书链接 #v1' }
    });
    assert.equal(sub1.status, 200);
    assert.equal(sub1.body.data.status, 'pending_review');

    // 经理 2 查看列表：本人独立任务仍为 open，且经理 1 的成果与凭据已脱敏
    const m2List = await mgr2.request('/api/tasks');
    assert.equal(m2List.status, 200);
    assert.equal(m2List.body.data.tasks.find((t) => t.id === m2TaskId).status, 'open');
    const peerCard = m2List.body.data.tasks.find((t) => t.id === m1TaskId);
    assert.equal(peerCard.isMine, false);
    assert.equal(peerCard.submitNote, '');
    assert.equal(peerCard.evidence, '');

    // 总监退回保留原截止日 2026-12-28
    assert.equal((await admin.request(`/api/tasks/${m1TaskId}/review`, {
      method: 'POST',
      body: { decision: 'reject', reviewNote: '' }
    })).status, 400);
    const rej = await admin.request(`/api/tasks/${m1TaskId}/review`, {
      method: 'POST',
      body: { decision: 'reject', reviewNote: '请补充现场验收照片编号' }
    });
    assert.equal(rej.status, 200);

    const m1List = await mgr1.request('/api/tasks');
    const reopened = m1List.body.data.tasks.find((t) => t.id === m1TaskId);
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.dueDate, '2026-12-28');
    assert.equal(reopened.reviewNote, '请补充现场验收照片编号');

    // 经理 1 重提 → 总监验收关闭
    assert.equal((await mgr1.request(`/api/tasks/${m1TaskId}/submit`, {
      method: 'POST',
      body: { submitNote: '已补齐现场照片编号', evidence: '相册编号 #IMG-20261228' }
    })).status, 200);
    assert.equal((await admin.request(`/api/tasks/${m1TaskId}/review`, {
      method: 'POST',
      body: { decision: 'approve', reviewNote: '核验通过' }
    })).status, 200);
    const finalDir = await admin.request('/api/tasks');
    assert.equal(finalDir.body.data.tasks.find((t) => t.id === m1TaskId).status, 'done');
  } finally {
    await srv.close();
  }
});

test('deploy/tasks-upstream.sql 归档完整，包含全部 6 个 RPC 与 3 条硬约束', async () => {
  const sql = await readFile(join(ROOT, 'deploy/tasks-upstream.sql'), 'utf8');
  for (const symbol of [
    'tasks_no_private_for_manager',
    'tasks_open_requires_assignee',
    'tasks_pending_review_requires_proof',
    'assessment_director_tasks_list',
    'assessment_director_task_mutate',
    'assessment_manager_tasks_list',
    'assessment_manager_task_submit',
    'assessment_ingest_task_draft',
    'assessment_task_reminder_summary'
  ]) {
    assert.ok(sql.includes(symbol), `tasks-upstream.sql 应包含 ${symbol}`);
  }
});
