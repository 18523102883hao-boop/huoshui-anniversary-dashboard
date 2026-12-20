import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createReportBridgeUpstream, reportProofPath } from '../src/report-upstream.mjs';
import { handleBridgeRequest } from '../deploy/edge-functions/assessment-report-bridge/index.ts';
import { buildActorMap } from '../deploy/export-actor-map.mjs';

const project = 'fixturetestprojectxx';
const baseUrl = `https://${project}.supabase.co`;
const bridgeUrl = `${baseUrl}/functions/v1/assessment-report-bridge`;
const bridgeKey = 'a'.repeat(64);
const bridgeKeyHash = createHash('sha256').update(bridgeKey).digest('hex');
const serviceRoleKey = 'fixture-service-role-secret-never-leak';
const id = 'ee316ec1-2d8b-4357-b314-36b3da4adb79';
const actor = 'reporter-bridge-actor';
const proofPath = reportProofPath(actor, id, 'image/jpeg');
const appRoot = fileURLToPath(new URL('..', import.meta.url));

test('createReportBridgeUpstream enforces same-project URL, 64-hex key, proof signing and error mapping', async () => {
  assert.throws(() => createReportBridgeUpstream({
    baseUrl: 'https://example.invalid', bridgeUrl: 'https://example.invalid/functions/v1/assessment-report-bridge', bridgeKey
  }), { status: 503 });
  assert.throws(() => createReportBridgeUpstream({
    baseUrl, bridgeUrl: 'https://otherproject12345678.supabase.co/functions/v1/assessment-report-bridge', bridgeKey
  }), { status: 503 });
  assert.throws(() => createReportBridgeUpstream({
    baseUrl, bridgeUrl: `${baseUrl}/functions/v1/other`, bridgeKey
  }), { status: 503 });
  assert.throws(() => createReportBridgeUpstream({
    baseUrl, bridgeUrl, bridgeKey: 'not-64-hex'
  }), { status: 503 });

  const calls = [];
  let uploaded = false;
  const client = createReportBridgeUpstream({
    baseUrl,
    bridgeUrl,
    bridgeKey,
    fetchImpl: async (url, options) => {
      assert.equal(url.href, bridgeUrl);
      assert.equal(options.headers['x-report-bridge-key'], bridgeKey);
      const body = JSON.parse(options.body);
      calls.push(body);
      if (body.op === 'operate') {
        if (body.action === 'context') return Response.json({ name: '员工甲', accepting: true, products: [], records: [] });
        if (body.action === 'submit') return Response.json({ code: '23505' }, { status: 409 });
        if (body.action === 'revoke') return Response.json({ code: 'P0002' }, { status: 404 });
      }
      if (body.op === 'sign_proof') {
        if (uploaded) return Response.json({ uploaded: true });
        return Response.json({ url: `${baseUrl}/storage/v1/object/upload/sign/assessment-report-proof/${proofPath}?token=up1` });
      }
      if (body.op === 'read_proof') {
        if (body.actorId !== actor) return Response.json({ code: 'P0002' }, { status: 404 });
        return Response.json({ url: `${baseUrl}/storage/v1/object/sign/assessment-report-proof/${proofPath}?token=dl1` });
      }
      return Response.json({ code: 'BRIDGE_UNAUTHORIZED' }, { status: 401 });
    }
  });

  assert.equal(client.storageOrigin, baseUrl);
  assert.equal((await client.operate('context', actor)).name, '员工甲');
  await assert.rejects(client.operate('proof', actor, {}), { status: 503 });
  await assert.rejects(client.operate('submit', actor, {}), { status: 409, code: 'REPORT_CONFLICT' });
  await assert.rejects(client.operate('revoke', actor, { id }), { status: 404, code: 'REPORT_NOT_FOUND' });

  assert.deepEqual(await client.signProof(actor, { requestId: id, mime: 'image/jpeg' }), {
    url: `${baseUrl}/storage/v1/object/upload/sign/assessment-report-proof/${proofPath}?token=up1`
  });
  uploaded = true;
  assert.deepEqual(await client.signProof(actor, { requestId: id, mime: 'image/jpeg' }), { uploaded: true });
  assert.deepEqual(await client.readProof(actor, id), {
    url: `${baseUrl}/storage/v1/object/sign/assessment-report-proof/${proofPath}?token=dl1`
  });
  await assert.rejects(client.readProof('other-actor', id), { status: 404 });

  // 桥接密钥被拒（401）必须转成 503 服务不可用，不暴露给员工为未开通
  const badClient = createReportBridgeUpstream({
    baseUrl, bridgeUrl, bridgeKey,
    fetchImpl: async () => Response.json({ code: 'BRIDGE_UNAUTHORIZED', message: 'Bridge key invalid' }, { status: 401 })
  });
  await assert.rejects(badClient.operate('context', actor), { status: 503, code: 'REPORT_UNAVAILABLE' });
  assert.equal(calls.length, 7);
});

test('Edge Function handleBridgeRequest enforces POST, zero CORS, SHA-256 bridge auth, PG codes and storage signing', async () => {
  const env = { supabaseUrl: baseUrl, serviceRoleKey };
  const getRes = await handleBridgeRequest(new Request(bridgeUrl, { method: 'GET' }), env);
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('access-control-allow-origin'), null);

  const missingKeyRes = await handleBridgeRequest(
    new Request(bridgeUrl, { method: 'POST', body: JSON.stringify({ op: 'operate', action: 'context', actorId: actor }) }),
    env
  );
  assert.equal(missingKeyRes.status, 401);
  assert.equal(missingKeyRes.headers.get('access-control-allow-origin'), null);

  let storageExists = false;
  const upstreamCalls = [];
  const fakeFetch = async (url, options) => {
    const parsed = new URL(String(url));
    assert.equal(options.headers.apikey, serviceRoleKey);
    assert.equal(options.headers.Authorization, 'Bearer ' + serviceRoleKey);
    upstreamCalls.push({ pathname: parsed.pathname, body: JSON.parse(options.body) });

    if (parsed.pathname === '/rest/v1/rpc/assessment_report_bridge') {
      const rpc = JSON.parse(options.body);
      if (rpc.p_key_hash !== bridgeKeyHash) {
        return Response.json({ code: '42501', message: 'Bridge key invalid' }, { status: 400 });
      }
      if (rpc.p_actor_id === 'unmapped') {
        return Response.json({ code: '42501', message: 'Reporting account not mapped' }, { status: 400 });
      }
      if (rpc.p_action === 'submit' && rpc.p_input?.conflict) {
        return Response.json({ code: '23505', message: 'Request key already used for different data' }, { status: 400 });
      }
      if (rpc.p_action === 'context') {
        return Response.json({ name: '验收员', accepting: true, products: [], records: [] });
      }
      if (rpc.p_action === 'proof_exists') {
        return Response.json({ exists: storageExists });
      }
      if (rpc.p_action === 'proof') {
        if (rpc.p_actor_id !== actor) return Response.json({ code: 'P0002', message: 'Proof unavailable' }, { status: 400 });
        return Response.json({ path: proofPath });
      }
      if (rpc.p_action === 'submit') {
        return Response.json({ id, status: 'active' });
      }
      return Response.json({ code: '55000', message: 'Reporting intake paused' }, { status: 400 });
    }
    if (parsed.pathname === `/storage/v1/object/upload/sign/assessment-report-proof/${proofPath}`) {
      return Response.json({ url: `/object/upload/sign/assessment-report-proof/${proofPath}?token=edgeUp` });
    }
    if (parsed.pathname === `/storage/v1/object/sign/assessment-report-proof/${proofPath}`) {
      return Response.json({ signedURL: `/object/sign/assessment-report-proof/${proofPath}?token=edgeDown` });
    }
    throw new Error('Unexpected path: ' + parsed.pathname);
  };

  // 端到端把 createReportBridgeUpstream 连到真实 handleBridgeRequest
  const bridged = createReportBridgeUpstream({
    baseUrl,
    bridgeUrl,
    bridgeKey,
    fetchImpl: (url, opts) => handleBridgeRequest(new Request(url, opts), env, fakeFetch)
  });

  const ctx = await bridged.operate('context', actor);
  assert.equal(ctx.name, '验收员');
  assert.equal(upstreamCalls[0].body.p_key_hash, bridgeKeyHash);

  // 未映射员工透传 42501 -> 403，而不是误报 401
  await assert.rejects(bridged.operate('context', 'unmapped'), { status: 403, code: 'REPORT_ACCESS' });
  await assert.rejects(bridged.operate('submit', actor, { conflict: true }), { status: 409, code: 'REPORT_CONFLICT' });
  await assert.rejects(bridged.operate('revoke', actor, { id }), { status: 409, code: 'REPORT_PAUSED' });

  // 防跨人越权上传路径校验
  const forgedUpload = await handleBridgeRequest(new Request(bridgeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-report-bridge-key': bridgeKey },
    body: JSON.stringify({ op: 'sign_proof', actorId: 'other-actor', path: proofPath })
  }), env, fakeFetch);
  assert.equal(forgedUpload.status, 400);

  // sign_proof 首次签名 & 二次已存在短路
  assert.deepEqual(await bridged.signProof(actor, { requestId: id, mime: 'image/jpeg' }), {
    url: `${baseUrl}/storage/v1/object/upload/sign/assessment-report-proof/${proofPath}?token=edgeUp`
  });
  storageExists = true;
  assert.deepEqual(await bridged.signProof(actor, { requestId: id, mime: 'image/jpeg' }), { uploaded: true });

  // read_proof 归属校验与 60s 签名
  assert.deepEqual(await bridged.readProof(actor, id), {
    url: `${baseUrl}/storage/v1/object/sign/assessment-report-proof/${proofPath}?token=edgeDown`
  });
  await assert.rejects(bridged.readProof('other-actor', id), { status: 404, code: 'REPORT_NOT_FOUND' });

  // 数据库判定桥接密钥无效 -> Edge 返回 401，BFF 映射为 503，响应不含任何密钥
  const badKeyRes = await handleBridgeRequest(new Request(bridgeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-report-bridge-key': 'f'.repeat(64) },
    body: JSON.stringify({ op: 'operate', action: 'context', actorId: actor })
  }), env, fakeFetch);
  assert.equal(badKeyRes.status, 401);
  const badText = await badKeyRes.text();
  assert(!badText.includes('f'.repeat(64)) && !badText.includes(serviceRoleKey));
});

test('buildActorMap filters disabled/test/parent accounts and strips sensitive fields', async () => {
  const store = {
    async coachSummary(actor) {
      assert.equal(actor.isAdmin, true);
      return [
        { id: 'u_admin', name: '杨馆长', phoneMask: '138****0000', role: 'admin', isAdmin: true, disabled: false },
        { id: 'u_coach_ok', name: '陈教练', phoneMask: '138****0001', role: 'coach', isAdmin: false, disabled: false },
        { id: 'u_disabled', name: '已停用教练', phoneMask: '138****0002', role: 'coach', isAdmin: false, disabled: true },
        { id: 'u_test_dirty', name: '测试脏数据', phoneMask: '138****0003', role: 'coach', isTestData: true, disabled: false },
        { id: 'u_parent', name: '家长误入', phoneMask: '139****0000', role: 'parent', disabled: false }
      ];
    },
    async lookupByPhone(phone) {
      if (phone === '13800000000') {
        return { user: { id: 'u_admin', name: '杨馆长', role: 'admin', isAdmin: true, phone: '13800000000' }, auth: { disabled: false } };
      }
      if (phone === '13800000004') {
        return { user: { id: 'u_manager', name: '周经理', role: 'manager', isAdmin: false, phone: '13800000004' }, auth: { webRole: 'manager', disabled: false } };
      }
      if (phone === '13800000005') {
        return { user: { id: 'u_mgr_disabled', name: '离职经理', role: 'manager', phone: '13800000005' }, auth: { disabled: true } };
      }
      return { user: null, auth: null };
    }
  };

  const map = await buildActorMap({
    store,
    adminPhones: ['13800000000'],
    managerPhones: ['13800000004', '13800000005']
  });
  assert.deepEqual(map, [
    { id: 'u_admin', name: '杨馆长', role: 'admin' },
    { id: 'u_manager', name: '周经理', role: 'manager' },
    { id: 'u_coach_ok', name: '陈教练', role: 'coach' }
  ]);
  const serialized = JSON.stringify(map);
  assert(!serialized.includes('138') && !serialized.includes('phone') && !serialized.includes('password'));
});

test('server.mjs logs reportMode=bridge and fails closed on transport conflict', async () => {
  async function bootWithEnv(extraEnv) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['server.mjs'], {
        cwd: appRoot,
        env: {
          ...process.env,
          PORT: '0',
          ASSESSMENT_CONSOLE_SECRET: 'fixture-console-secret',
          ASSESSMENT_GATEWAY_BASE: 'https://gateway.example.invalid',
          ASSESSMENT_GATEWAY_SECRET: 'fixture-gateway-secret',
          PERFORMANCE_UPSTREAM_BASE: baseUrl,
          PERFORMANCE_UPSTREAM_API_KEY: 'fixture-anon-key',
          PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN: 'fixture-dir-token',
          PERFORMANCE_UPSTREAM_MANAGER_TOKEN: 'fixture-mgr-token',
          ...extraEnv
        }
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('server boot timeout')); }, 5000);
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
        if (stdout.includes('"event":"console.started"')) {
          clearTimeout(timer);
          child.kill('SIGTERM');
        }
      });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('exit', () => {
        clearTimeout(timer);
        resolve({ stdout, stderr });
      });
    });
  }

  const okBoot = await bootWithEnv({
    ASSESSMENT_REPORT_BRIDGE_URL: bridgeUrl,
    ASSESSMENT_REPORT_BRIDGE_KEY: bridgeKey
  });
  const startedLine = okBoot.stdout.split('\n').find((l) => l.includes('"event":"console.started"'));
  assert(startedLine);
  const started = JSON.parse(startedLine);
  assert.equal(started.reportUpstream, true);
  assert.equal(started.reportMode, 'bridge');

  const conflictBoot = await bootWithEnv({
    ASSESSMENT_REPORT_BRIDGE_URL: bridgeUrl,
    ASSESSMENT_REPORT_BRIDGE_KEY: bridgeKey,
    ASSESSMENT_REPORT_TOKEN: 'legacy-token'
  });
  assert(conflictBoot.stderr.includes('"event":"report.transport_conflict"'));
  const conflictStarted = JSON.parse(conflictBoot.stdout.split('\n').find((l) => l.includes('"event":"console.started"')));
  assert.equal(conflictStarted.reportUpstream, false);
  assert.equal(conflictStarted.reportMode, 'disabled');
});
