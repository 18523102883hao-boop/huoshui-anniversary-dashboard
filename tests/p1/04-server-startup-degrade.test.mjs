import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bridgeBodyHash, signBridgeRequest } from '../../operations-console/src/advisor-core.mjs';
import { createUnavailableMarketingStore } from '../../operations-console/src/marketing-store.mjs';
import { ACCOUNTS, OC, ROOT, loginClient, startAppServer } from './helpers.mjs';

/**
 * 历史事故回归 4：后台服务启动入口与降级可观测性。
 * 事故背景：缺配置/缺桥接时服务静默假成功或无法观测；同步脚本隐式依赖本地代理导致线上同步失败。
 */

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function waitForLine(getBuffer, pattern, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const text = getBuffer();
      if (pattern.test(text)) {
        clearInterval(timer);
        resolve(text);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`等待启动日志超时（${pattern}）：${text.slice(-400)}`));
      }
    }, 40);
  });
}

test('server.mjs 启动契约：缺配置时健康检查如实降级、结构化报错，不静默假成功', async () => {
  const port = await freePort();
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: OC,
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      PORT: String(port),
      // 显式要求真实持久化：缺配置必须失败关闭（503），绝不静默回退内存假成功
      MARKETING_STORE_MODE: 'postgrest'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    await waitForLine(() => stdout, /"event":"console\.started"/);
    const startedLine = stdout.split('\n').find((line) => line.includes('"event":"console.started"'));
    const started = JSON.parse(startedLine);
    assert.equal(started.port, port);
    assert.equal(started.store, 'unavailable', '缺会话密钥/数据网关时必须标记 store=unavailable');
    assert.equal(started.marketingStore, 'unavailable', 'postgrest 模式缺配置必须失败关闭为 unavailable');
    assert.equal(started.advisorUpstream, false);
    assert.equal(started.advisorBridge, false);

    await waitForLine(() => stderr, /"event":"console\.not_ready"/);
    const notReady = JSON.parse(stderr.split('\n').find((line) => line.includes('"event":"console.not_ready"')));
    assert.equal(notReady.code, 'NOT_CONFIGURED', '未就绪原因必须带结构化错误码');
    await waitForLine(() => stderr, /"event":"marketing\.store_not_ready"/);
    const marketingNotReady = JSON.parse(stderr.split('\n').find((line) => line.includes('"event":"marketing.store_not_ready"')));
    assert.equal(marketingNotReady.code, 'NOT_CONFIGURED');

    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.success, true);
    assert.equal(healthBody.data.ok, true);
    assert.equal(healthBody.data.configured, false, 'health 必须如实返回 configured=false，不得假成功');

    const advisor = await fetch(`http://127.0.0.1:${port}/api/advisor/briefs/latest`);
    assert.equal(advisor.status, 401);
    const advisorBody = await advisor.json();
    assert.equal(advisorBody.success, false);
    assert.equal(advisorBody.code, 'AUTH_REQUIRED');

    const bridge = await fetch(`http://127.0.0.1:${port}/api/advisor/bridge/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(bridge.status, 503, '缺参谋桥密钥必须返回 503 而不是 200 假成功');
    const bridgeBody = await bridge.json();
    assert.equal(bridgeBody.success, false);
    assert.equal(bridgeBody.code, 'NOT_CONFIGURED');

    const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: ACCOUNTS.admin.phone, password: ACCOUNTS.admin.password })
    });
    assert.equal(login.status, 503, '数据网关未配置时登录必须明确 503');
    const loginBody = await login.json();
    assert.equal(loginBody.success, false);
    assert.equal(loginBody.code, 'NOT_CONFIGURED');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
});

test('营销存储失败关闭：登录可用但营销持久化不可用时返回结构化 503，不回退内存假数据', async () => {
  const srv = await startAppServer({
    config: {
      marketingStore: createUnavailableMarketingStore(Object.assign(new Error('缺配置'), { code: 'NOT_CONFIGURED' }))
    }
  });
  try {
    const admin = await loginClient(srv.base, ACCOUNTS.admin.phone, ACCOUNTS.admin.password);
    assert.equal(admin.result.status, 200);
    const boot = await admin.request('/api/marketing/bootstrap');
    assert.equal(boot.status, 503);
    assert.equal(boot.body.success, false);
    assert.equal(boot.body.code, 'NOT_CONFIGURED');
    assert.match(boot.body.message, /营销数据持久化服务尚未配置|不可用/);
  } finally {
    await srv.close();
  }
});

test('Sales 28 参谋桥启动入口：缺参数明确报错，缺上游/缺签名密钥返回结构化 503/403', async () => {
  // 1) CLI 缺 --base/--secret：打印用法并以非零码退出，不静默空转
  const cli = spawnSync(process.execPath, ['scripts/advisor-bridge.mjs'], {
    cwd: OC,
    env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    encoding: 'utf8',
    timeout: 8000
  });
  assert.equal(cli.status, 2, '缺桥接参数必须以退出码 2 明确失败');
  assert.match(cli.stderr, /Usage: node scripts\/advisor-bridge\.mjs --base/, '必须打印明确用法');
  assert.equal(cli.stdout.trim(), '', '缺参数时不得输出伪成功日志');

  // 2) 本机启动脚本缺 env / 缺密钥：输出结构化 not_configured 日志，不启动 Worker
  const runtimeDir = mkdtempSync(join(tmpdir(), 'p1-advisor-runtime-'));
  const missing = spawnSync('bash', [join(OC, 'deploy/s4-prod/run-local-advisor-bridge.sh')], {
    env: {
      PATH: process.env.PATH || '',
      HOME: tmpdir(),
      SALES28_ADVISOR_RUNTIME: runtimeDir,
      SALES28_ADVISOR_ENV: join(runtimeDir, 'nope.env')
    },
    encoding: 'utf8',
    timeout: 8000
  });
  assert.equal(missing.status, 0, 'launchd 启动器缺配置时按约定安全退出 0');
  const missingLog = JSON.parse(missing.stdout.trim().split('\n').pop());
  assert.equal(missingLog.event, 'advisor.local_bridge');
  assert.match(missingLog.message, /^not_configured: missing /, '必须输出结构化 not_configured 降级日志');

  const envFile = join(runtimeDir, 'partial.env');
  writeFileSync(envFile, 'ADVISOR_BRIDGE_BASE=http://127.0.0.1:1/assessment\n');
  const partial = spawnSync('bash', [join(OC, 'deploy/s4-prod/run-local-advisor-bridge.sh')], {
    env: {
      PATH: process.env.PATH || '',
      HOME: tmpdir(),
      SALES28_ADVISOR_RUNTIME: runtimeDir,
      SALES28_ADVISOR_ENV: envFile
    },
    encoding: 'utf8',
    timeout: 8000
  });
  assert.equal(partial.status, 0);
  const partialLog = JSON.parse(partial.stdout.trim().split('\n').pop());
  assert.match(partialLog.message, /^not_configured: ADVISOR_BRIDGE_BASE\/ADVISOR_BRIDGE_HMAC_SECRET required/);

  // 3) BFF 侧桥接口：缺签名密钥 503；签名正确但缺参谋上游 503；签名缺失 403
  const srvWithSecret = await startAppServer({ config: { advisorBridgeSecret: 'p1-bridge-hmac-secret-0123456789abcdef' } });
  try {
    const noSig = await fetch(srvWithSecret.base + '/api/advisor/bridge/claim', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(noSig.status, 403, '无签名访问参谋桥必须 403');
    const noSigBody = await noSig.json();
    assert.equal(noSigBody.success, false);

    const secret = 'p1-bridge-hmac-secret-0123456789abcdef';
    const bodyText = JSON.stringify({ workerId: 'p1-test-worker' });
    const timestamp = String(Date.now());
    const nonce = 'p1testnonce001';
    const signature = signBridgeRequest({
      secret, timestamp, nonce, method: 'POST', path: '/api/advisor/bridge/claim', bodyHash: bridgeBodyHash(bodyText)
    });
    const signed = await fetch(srvWithSecret.base + '/api/advisor/bridge/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-advisor-timestamp': timestamp,
        'x-advisor-nonce': nonce,
        'x-advisor-signature': signature
      },
      body: bodyText
    });
    assert.equal(signed.status, 503, '签名通过但参谋上游缺失必须返回结构化 503');
    const signedBody = await signed.json();
    assert.equal(signedBody.success, false);
    assert.equal(signedBody.code, 'NOT_CONFIGURED');
  } finally {
    await srvWithSecret.close();
  }
});

test('同步逻辑不隐式依赖本地代理：根同步脚本使用直连 opener，同步脚本不配置/要求本地代理', () => {
  const syncRoot = readFileSync(join(ROOT, 'sync_workload.py'), 'utf8');
  assert.match(syncRoot, /from urllib\.request import ProxyHandler, Request, build_opener/, '必须显式使用无代理 opener');
  assert.match(syncRoot, /_DIRECT_OPENER = build_opener\(ProxyHandler\(\{\}\)\)/, '必须构造空代理直连 opener');
  const postgrestFn = syncRoot.match(/def postgrest_request\([\s\S]*?\n(?=def |\nclass )/)?.[0] || '';
  assert.match(postgrestFn, /_DIRECT_OPENER\.open\(req, timeout=60\)/, 'PostgREST 同步请求必须走直连 opener');
  assert.doesNotMatch(postgrestFn, /(^|[^_A-Za-z])urlopen\(/, 'PostgREST 同步不得回退到受环境代理影响的 urlopen');

  const syncFiles = [
    'sync_workload.py',
    'operations-sync/sync_workload.py',
    'operations-sync/sync_deals.py',
    'operations-sync/meeting_drafts.py',
    'scripts/sync_manager_reports.py',
    'scripts/build_sales28_daily_facts.py',
    'scripts/run_sales28_refresh.py'
  ];
  for (const file of syncFiles) {
    const full = join(ROOT, file);
    if (!existsSync(full)) continue;
    const source = readFileSync(full, 'utf8');
    assert.doesNotMatch(source, /(?:127\.0\.0\.1|localhost):(?:7890|7891|1087|8080|8888)/, `${file} 不得硬编码本地代理地址`);
    assert.doesNotMatch(source, /proxies\s*=\s*\{[^}]*https?:\/\//, `${file} 不得显式配置代理服务器`);
    assert.doesNotMatch(source, /os\.environ\[['"](?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)['"]\]\s*=/, `${file} 不得强制写入代理环境变量`);
  }

  // 运行时验证：即使环境里设置了 HTTP(S)_PROXY，根 sync_workload 的直连 opener 依然不带任何代理
  const probe = [
    'import importlib.util, os, sys, urllib.request',
    'spec = importlib.util.spec_from_file_location("p1_sync_workload", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'proxies = [h.proxies for h in mod._DIRECT_OPENER.handlers if isinstance(h, urllib.request.ProxyHandler)]',
    'assert all(not p for p in proxies), proxies',
    'control = [h.proxies for h in urllib.request.build_opener().handlers if isinstance(h, urllib.request.ProxyHandler)]',
    'assert any(control), control',
    'print("DIRECT_OPENER_OK")'
  ].join('\n');
  const result = spawnSync('python3', ['-c', probe, join(ROOT, 'sync_workload.py')], {
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9'
    },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(result.status, 0, `直连 opener 运行时校验失败: ${result.stderr}`);
  assert.match(result.stdout, /DIRECT_OPENER_OK/);
});
