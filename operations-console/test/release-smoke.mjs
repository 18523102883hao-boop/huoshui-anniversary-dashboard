import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed } from './support/demo-seed.mjs';

const [assessmentInput, operationsInput] = process.argv.slice(2);
if (!assessmentInput || !operationsInput) throw new Error('Pass extracted assessment and operations-console directories');
const assessment = resolve(assessmentInput);
const operations = resolve(operationsInput);
const work = await mkdtemp(join(tmpdir(), 'split-release-smoke-'));
const children = [];
const nodes = [];
const credentialStore = createMemoryStore(demoSeed());
const gateway = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { action, phone, userId, patch } = JSON.parse(Buffer.concat(chunks));
  const routes = {
    'auth.lookupByPhone': () => credentialStore.lookupByPhone(phone),
    'auth.upsertCredential': async () => ({ auth: await credentialStore.upsertCredential(userId, patch) }),
    'auth.getSessionState': () => credentialStore.getSessionState(userId)
  };
  const data = routes[action] && await routes[action]();
  res.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: Boolean(data), data }));
});
async function port(server = createServer()) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const number = server.address().port;
  if (server !== gateway) await new Promise((done) => server.close(done));
  return number;
}
function start(cwd, path, env) {
  const proc = spawn(process.execPath, [path], {
    cwd, stdio: ['ignore', 'inherit', 'inherit'], env: { PATH: process.env.PATH, HOME: work, ...env }
  });
  children.push(proc);
  return proc;
}
async function stop(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, 'exit');
  proc.kill();
  await exited;
}
async function ready(url) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const resp = await request(url);
      if (resp.ok) return resp.json();
    } catch {}
    await setTimeout(30);
  }
  throw new Error('Not ready: ' + url);
}
async function request(url, options = {}) {
  if (url.startsWith('https:')) {
    const { request: tls } = await import('node:https');
    const { readFile } = await import('node:fs/promises');
    const ca = await readFile(join(work, 'cert.pem'));
    return new Promise((done, reject) => {
      const req = tls(url, { ...options, ca }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const headers = new Headers();
          for (const [key, val] of Object.entries(res.headers)) {
            for (const value of Array.isArray(val) ? val : [val]) headers.append(key, value);
          }
          done(new Response(Buffer.concat(chunks), { status: res.statusCode, headers }));
        });
      });
      req.on('error', reject);
      req.end(options.body);
    });
  }
  return fetch(url, { redirect: 'manual', ...options });
}
try {
  const gatewayPort = await port(gateway);
  const assessmentPort = await port();
  const operationsPort = await port();
  const edgePort = await port();
  const env = { ASSESSMENT_CONSOLE_SECRET: 'only-for-release-smoke',
    SESSION_REVOCATION_DIR: work, ASSESSMENT_GATEWAY_SECRET: 'fixture-gateway-secret',
    ASSESSMENT_GATEWAY_BASE: 'http://127.0.0.1:' + gatewayPort };
  const mk = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', join(work, 'cert.pem'),
    '-keyout', join(work, 'key.pem')], { stdio: 'ignore' });
  assert.equal(mk.status, 0);
  nodes.push(start(assessment, 'server.mjs', { ...env, PORT: String(assessmentPort) }));
  nodes.push(start(operations, 'server.mjs', { ...env, PORT: String(operationsPort) }));
  start(operations, 'src/edge.mjs', {
    EDGE_PORT: String(edgePort), ASSESSMENT_PORT: String(assessmentPort), OPERATIONS_PORT: String(operationsPort),
    EDGE_TLS_CERT: join(work, 'cert.pem'), EDGE_TLS_KEY: join(work, 'key.pem')
  });
  const directA = 'http://127.0.0.1:' + assessmentPort;
  const directO = 'http://127.0.0.1:' + operationsPort;
  const edge = 'https://127.0.0.1:' + edgePort;
  for (const origin of [directA, directO, edge]) {
    const health = (await ready(origin + '/api/health')).data;
    assert.equal(health.configured, true);
    assert.match(health.release.revision, /^[a-f\d]{40}$/);
    assert.match(health.release.build, /^[a-f\d]{64}$/);
  }

  const get = (path, cookie) => request(edge + path, { headers: cookie ? { cookie } : {} });
  const post = (path, body, cookie, method = 'POST') => request(edge + path, {
    method, headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) }, body: JSON.stringify(body)
  });
  const signedIn = async (phone, password) => {
    const result = await post('/assessment/api/auth/login', { phone, password });
    assert.equal(result.status, 200);
    const cookie = result.headers.getSetCookie()[0];
    assert.match(cookie, /; Secure$/);
    return cookie.split(';')[0];
  };
  const admin = await signedIn('13800000000', '000000');
  let manager = await signedIn('13800000004', '000004');
  const dashboard = '/assessment/performance';
  const managerReportsPage = '/assessment/manager-reports';
  const managerReportsApi = '/assessment/api/manager-reports/overview';
  assert.equal((await get(managerReportsPage)).status, 401);
  assert.equal((await get(managerReportsApi)).status, 401);
  assert.equal((await get(dashboard, manager)).status, 403);
  assert.equal((await get(managerReportsPage, manager)).status, 403);
  assert.equal((await get(managerReportsApi, manager)).status, 403);
  const changed = await post('/assessment/api/auth/change-password',
    { currentPassword: '000004', newPassword: 'SyntheticManager42!' }, manager);
  assert.equal(changed.status, 200);
  assert.equal((await get(dashboard, manager)).status, 401);
  manager = changed.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await get(dashboard, manager)).status, 200);
  assert.equal((await get(managerReportsPage, manager)).status, 403);
  assert.equal((await get(managerReportsApi, manager)).status, 403);
  assert.equal((await get('/assessment/performance/boss.html', manager)).status, 403);
  assert.equal((await get('/assessment/performance/boss-mgr/index.html', manager)).status, 200);
  assert.equal((await get(managerReportsPage, admin)).status, 200);
  assert.equal((await get('/console/manager-reports')).headers.get('location'), '/assessment/manager-reports');
  assert.equal((await request(directA + managerReportsPage)).status, 404);
  assert.equal((await request(directA + managerReportsApi)).status, 404);

  for (const path of ['/assessment/', dashboard]) {
    const html = await (await get(path, admin)).text();
    const js = html.match(/src="(\/assessment\/ops-assets\/[^"]+\.js)"/)?.[1];
    assert(js, path);
    const response = await get(js);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
    assert.equal((await request(directO + js)).status, 200);
    assert.equal((await request(directA + js)).status, 404);
  }
  assert.equal((await request(directO + '/assessment/overview')).status, 404);
  assert.equal((await get('/console/performance?view=year')).headers.get('location'), '/assessment/performance?view=year');
  assert.equal((await get('/assessment/api/unknown')).status, 404);
  assert.equal((await request(directA + '/assessment/api/report')).status, 404);
  assert.equal((await request(directO + '/assessment/api/hub/overview')).status, 404);
  const loggedOut = await post('/assessment/api/auth/logout', {}, admin);
  assert.equal(loggedOut.status, 200);
  assert.equal(loggedOut.headers.getSetCookie().length, 2);
  assert.equal((await get(dashboard, admin)).status, 401);
  await stop(nodes[1]);
  nodes[1] = start(operations, 'server.mjs', { ...env, PORT: String(operationsPort) });
  await ready(directO + '/api/health');
  assert.equal((await get(dashboard, admin)).status, 401);

  const secondAdmin = await signedIn('13800000000', '000000');
  const toggleUrl = '/assessment/api/hub/admin/coaches/demo_manager/toggle-web-access';
  assert.equal((await post(toggleUrl, { disabled: true }, secondAdmin)).status, 200);
  assert.equal((await get(dashboard, manager)).status, 401);
  console.log('Extracted release health, real bundle requests, TLS cookies, routing, manager password change, roles, logout/restart and disable passed');
} finally {
  await Promise.all(children.map(stop));
  await new Promise((done) => gateway.close(done));
  await rm(work, { recursive: true, force: true });
}
