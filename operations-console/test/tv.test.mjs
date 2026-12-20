import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseSync } from 'rolldown/experimental';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed } from './support/demo-seed.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { StoreError } from '../src/store-utils.mjs';
import { createTvUpstream } from '../src/tv-upstream.mjs';
import { parseTvPublicAsset } from '../src/tv-static.mjs';
import { readInitialSnapshot, readSnapshotSince, sanitizeTvSnapshot } from '../src/tv-core.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TV_DIR = join(ROOT, 'tv');
const SECRET = 'test-tv-secret-key-2026';

async function startTvServer({ now = () => Date.now(), tvPairTtlMs = 10 * 60 * 1000, tvDeviceCacheTtlMs = 30_000, tvPairLimits } = {}) {
  const seed = demoSeed();
  // 增加一名已改密经理账号，便于验证 manager 权限边界
  seed.users.push({ id: 'mgr_001', name: '傅岩珂', phone: '13800000009', role: 'manager', isAdmin: false });
  const store = createMemoryStore(seed);
  const tvMock = createTvMock({ now });
  const server = createServer(createHandler({
    store,
    config: {
      secret: SECRET,
      pepper: '',
      adminPhones: ['13800000000'],
      managerPhones: ['13800000009'],
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      tvDir: TV_DIR,
      tvUpstream: tvMock,
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      now,
      tvDeviceCacheTtlMs,
      tvPairTtlMs,
      tvPairLimits
    }
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    tvMock,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function loginAs(baseUrl, phone, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password })
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie')?.split(';')[0] || '';
  assert.ok(cookie.startsWith('ac_session='));
  return cookie;
}

async function loginManagerWithChangedPwd(baseUrl) {
  const firstCookie = await loginAs(baseUrl, '13800000009', '000009');
  const change = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: firstCookie },
    body: JSON.stringify({ currentPassword: '000009', newPassword: 'Manager2026!' })
  });
  assert.equal(change.status, 200);
  return change.headers.get('set-cookie')?.split(';')[0] || firstCookie;
}

test('tv-upstream.sql enforces REVOKE ALL, search_path = pg_catalog, and manager snapshot scope', async () => {
  const sql = await readFile(join(ROOT, 'deploy/tv-upstream.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS assessment_private\.tv_devices/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS assessment_private\.tv_celebration_events/i);
  assert.match(sql, /REVOKE ALL ON TABLE assessment_private\.tv_devices,\s*assessment_private\.tv_celebration_events\s+FROM PUBLIC, anon, authenticated, assessment_director_reader, assessment_manager_reader/i);
  assert.match(sql, /assessment_private\.snapshot\('manager',\s*'month',\s*'month'\)/i);

  const rpcs = [
    'assessment_tv_manage_devices',
    'assessment_tv_redeem_pair',
    'assessment_tv_verify_device',
    'assessment_tv_emit_test_event',
    'assessment_tv_snapshot',
    'assessment_tv_snapshot_recent'
  ];
  for (const rpc of rpcs) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${rpc}\\b`, 'i'));
  }
  const searchPathMatches = sql.match(/SET search_path = pg_catalog/gi) || [];
  assert.ok(searchPathMatches.length >= 5, '5 个 RPC 均须固定 SET search_path = pg_catalog');
  assert.match(sql, /REVOKE ALL ON FUNCTION[\s\S]+FROM PUBLIC, anon, authenticated, service_role, assessment_director_reader, assessment_manager_reader/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_tv_manage_devices\(text, jsonb\) TO assessment_director_reader;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_tv_snapshot\(bigint\) TO assessment_manager_reader;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_tv_snapshot_recent\(bigint, timestamptz\) TO assessment_manager_reader;/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION assessment_private\.tv_snapshot\(/i);
  assert.match(sql, /p_since IS NULL OR created_at >= p_since/i);
  assert.match(sql, /interval '5 minutes'/i);
});

test('TV snapshot query flags validate initial and since parameters', () => {
  const params = (query) => new URLSearchParams(query);
  assert.equal(readInitialSnapshot(params('')), false);
  assert.equal(readInitialSnapshot(params('initial=0')), false);
  assert.equal(readInitialSnapshot(params('initial=1')), true);
  assert.equal(readInitialSnapshot(params('initial=true')), true);
  assert.throws(() => readInitialSnapshot(params('initial=2')), { status: 400 });
  const ms = Date.UTC(2026, 11, 16, 10, 0, 0);
  assert.equal(readSnapshotSince(params('')), null);
  assert.equal(readSnapshotSince(params('since=' + ms)), new Date(ms).toISOString());
  assert.throws(() => readSnapshotSince(params('since=abc')), { status: 400 });
  assert.throws(() => readSnapshotSince(params('since=123')), { status: 400 });
});

test('tv/ directory has zero inline scripts, zero forbidden legacy/supabase files, and strict asset allowlist', async () => {
  const entries = await readdir(TV_DIR, { recursive: true, withFileTypes: true });
  let htmlCount = 0;
  for (const entry of entries.filter((item) => item.isFile())) {
    const parent = entry.parentPath.slice(TV_DIR.length).replace(/^\/+/, '');
    const rel = parent ? `${parent}/${entry.name}` : entry.name;
    assert.doesNotMatch(rel, /(?:supabase|cloud\.js|sw\.js|deal-bgm\.mp3|\.bak)/i, `禁止文件混入 tv/: ${rel}`);
    if (entry.name.endsWith('.html')) {
      htmlCount += 1;
      const html = await readFile(join(TV_DIR, rel), 'utf8');
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `禁止内联 <script>: ${rel}`);
      assert.doesNotMatch(html, /supabase|cloud\.js|sw\.js|publishableKey/i, `禁止旧版直连/密钥引用: ${rel}`);
    } else {
      assert.equal(parseTvPublicAsset('/tv/' + rel), rel, `资产须登记在白名单: ${rel}`);
    }
  }
  assert.equal(htmlCount, 2, 'tv/ 下应包含 index.html 与 pair.html 两份页面');
  for (const bad of ['../server.mjs', 'assets/vendor/supabase.min.js', 'cloud.js', 'sw.js', 'assets/deal-bgm.mp3', '.env']) {
    assert.equal(parseTvPublicAsset('/tv/' + bad), null);
  }
});

test('tv/ runtime scripts and stylesheets comply with strict ES5 and Chrome 55+ Android TV WebView compatibility', async () => {
  const htmlFiles = ['index.html', 'pair.html'];
  const loadedScripts = new Set();

  for (const htmlFile of htmlFiles) {
    const html = await readFile(join(TV_DIR, htmlFile), 'utf8');
    assert.doesNotMatch(html, /<script[^>]*\btype\s*=\s*["']module["']/i, `禁止在电视页面使用 <script type="module">: ${htmlFile}`);
    const matches = html.matchAll(/<script[^>]*\bsrc="([^"]+)"/gi);
    for (const m of matches) {
      loadedScripts.add(m[1].split('?')[0]);
    }
  }

  assert.ok(loadedScripts.has('assets/tv-app.js'));
  assert.ok(loadedScripts.has('assets/tv-pair.js'));
  assert.ok(loadedScripts.has('assets/dual-skin.js'));
  assert.ok(loadedScripts.has('assets/countdown-motion.js'));
  assert.ok(loadedScripts.has('assets/dashboard-shaders.js'));

  const firstPartyScripts = new Set([
    'assets/tv-app.js',
    'assets/tv-pair.js',
    'assets/dual-skin.js',
    'assets/countdown-motion.js',
    'assets/dashboard-shaders.js'
  ]);

  const forbiddenNodeTypes = new Set([
    'ChainExpression',
    'ArrowFunctionExpression',
    'AwaitExpression',
    'TemplateLiteral',
    'TaggedTemplateExpression',
    'SpreadElement',
    'RestElement',
    'ClassDeclaration',
    'ClassExpression',
    'ForOfStatement',
    'ImportDeclaration',
    'ExportNamedDeclaration',
    'ExportDefaultDeclaration',
    'ExportAllDeclaration',
    'ImportExpression',
    'ObjectPattern',
    'ArrayPattern'
  ]);

  for (const relScript of loadedScripts) {
    const src = await readFile(join(TV_DIR, relScript), 'utf8');
    const parsed = parseSync(relScript, src, { sourceType: 'script' });
    assert.deepEqual(parsed.errors, [], `经典脚本 ES5 解析失败 (${relScript}): ${parsed.errors.map((e) => e.message).join('; ')}`);

    const violations = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'ChainExpression') {
        violations.push(`${relScript}: forbidden optional chaining (?.)`);
      }
      if (node.type === 'LogicalExpression' && node.operator === '??') {
        violations.push(`${relScript}: forbidden nullish coalescing (??)`);
      }
      if (node.type === 'AssignmentExpression' && (node.operator === '||=' || node.operator === '&&=' || node.operator === '??=')) {
        violations.push(`${relScript}: forbidden logical assignment (${node.operator})`);
      }
      if (firstPartyScripts.has(relScript)) {
        if (forbiddenNodeTypes.has(node.type)) {
          violations.push(`${relScript}: forbidden ES6+ node ${node.type}`);
        }
        if (node.async === true) {
          violations.push(`${relScript}: forbidden async function`);
        }
        if (node.type === 'VariableDeclaration' && (node.kind === 'let' || node.kind === 'const')) {
          violations.push(`${relScript}: forbidden ${node.kind} in strict ES5 TV script`);
        }
        if (node.type === 'CatchClause' && !node.param) {
          violations.push(`${relScript}: forbidden optional catch binding`);
        }
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const item of value) walk(item);
        } else if (value && typeof value === 'object' && value.type) {
          walk(value);
        }
      }
    };
    walk(parsed.program);
    assert.deepEqual(violations, [], violations.join('\n'));

    if (firstPartyScripts.has(relScript)) {
      for (const [label, re] of [
        ['AbortSignal.timeout', /AbortSignal\.timeout/],
        ['replaceAll', /\.replaceAll\s*\(/],
        ['Object.hasOwn', /Object\.hasOwn\s*\(/],
        ['Array.prototype.at', /\.at\s*\(/],
        ['structuredClone', /\bstructuredClone\b/],
        ['replaceChildren', /\.replaceChildren\s*\(/],
        ['formatToParts', /\.formatToParts\s*\(/],
        ['globalThis', /\bglobalThis\b/]
      ]) {
        assert.doesNotMatch(src, re, `${relScript} 禁止使用低版本 Android TV 不兼容 API: ${label}`);
      }
    }
  }

  const cssFiles = [
    'assets/tv-base.css',
    'assets/modern-theme.css',
    'assets/reference-layout.css',
    'assets/countdown-motion.css',
    'assets/shader-effects.css',
    'assets/tv-pair.css'
  ];
  for (const relCss of cssFiles) {
    const rawCss = await readFile(join(TV_DIR, relCss), 'utf8');
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /\binset\s*:/, `${relCss} 禁止使用 Chrome 87+ inset 简写`);
    assert.doesNotMatch(css, /\baspect-ratio\s*:/, `${relCss} 禁止使用 Chrome 88+ aspect-ratio`);
    assert.doesNotMatch(css, /\b(?:min|max|clamp)\s*\(/, `${relCss} 禁止使用 Chrome 79+ CSS 数学函数`);
    assert.doesNotMatch(css, /\d+(?:dvh|svh|lvh)\b/, `${relCss} 禁止使用 Chrome 108+ 动态视口单位`);
    assert.doesNotMatch(css, /#[0-9a-fA-F]{8}\b|#[0-9a-fA-F]{4}(?![0-9a-fA-F])/, `${relCss} 禁止使用 4/8 位十六进制透明色`);
  }
});

test('tv-upstream routes manage_devices to director token and snapshot RPCs to manager token', async () => {
  const calls = [];
  const upstream = createTvUpstream({
    baseUrl: 'https://tv-upstream.invalid',
    apiKey: 'api-key-1',
    tokens: { director: 'dir-token', manager: 'mgr-token' },
    fetchImpl: async (url, init) => {
      calls.push({ path: url.pathname, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      if (url.pathname.includes('assessment_tv_snapshot')) {
        return Response.json({
          scope: 'manager', today: '2026-12-16',
          staff: [{ id: 's1', name: '傅岩珂', role: 'sales', active: true, is_test: false, exclude_ranking: false }],
          deals: [{ dept: '会籍部', staff_name: '傅岩珂', deal_date: '2026-12-16', product: '年卡', card_type: '会籍卡', attribute: '新客', amount: '5000', customer_name: '绝密姓名' }],
          targets: [], logs: [], yesterdayLogs: [],
          meta: { synced_at: '2026-12-16T01:00:00Z', range_start: '2026-12-01', range_end: '2026-12-16', anomalies: { secret: true } },
          policy: { workloadMetrics: { sales: ['资源', '电话', '到访'], coach: ['资源'] } },
          tv: { latest_seq: 0, events: [] }
        });
      }
      return Response.json({ ok: true });
    }
  });

  await upstream.manageDevices('list', {});
  await upstream.redeemPair({ pairCodeHash: 'a'.repeat(64), newTokenHash: 'b'.repeat(64) });
  await upstream.verifyDevice({ tokenHash: 'b'.repeat(64) });
  await upstream.emitTestEvent({ dept: '会籍部', staff_name: '傅岩珂', product_name: '年卡', category: '会籍卡', deal_type: 'new', amount: 3000, created_by: 'admin' });
  const snap = await upstream.fetchSnapshot({ afterSeq: 0 });
  await upstream.fetchSnapshot({ afterSeq: 4, initial: true });
  await upstream.fetchSnapshot({ afterSeq: 0, initial: true, since: '2026-12-16T09:58:00.000Z' });

  assert.deepEqual(calls.map((c) => [c.path, c.auth]), [
    ['/rest/v1/rpc/assessment_tv_manage_devices', 'Bearer dir-token'],
    ['/rest/v1/rpc/assessment_tv_redeem_pair', 'Bearer mgr-token'],
    ['/rest/v1/rpc/assessment_tv_verify_device', 'Bearer mgr-token'],
    ['/rest/v1/rpc/assessment_tv_emit_test_event', 'Bearer mgr-token'],
    ['/rest/v1/rpc/assessment_tv_snapshot', 'Bearer mgr-token'],
    ['/rest/v1/rpc/assessment_tv_snapshot_recent', 'Bearer mgr-token'],
    ['/rest/v1/rpc/assessment_tv_snapshot_recent', 'Bearer mgr-token']
  ]);
  assert.deepEqual(calls[5].body, { p_after_seq: 4 });
  assert.deepEqual(calls[6].body, { p_after_seq: 0, p_since: '2026-12-16T09:58:00.000Z' });
  assert.equal(JSON.stringify(snap).includes('绝密姓名'), false);
  assert.equal(JSON.stringify(snap).includes('anomalies'), false);
  assert.deepEqual(snap.ranking, [{ name: '傅岩珂', role: 'sales', goal: 0, actual: 5000 }]);
  assert.equal(snap.policy.tvTarget.totalBaseline, '246200');
  assert.equal(snap.policy.tvTarget.deptBaseline, '123100');
  assert.equal(snap.policy.tvTarget.sprintTotalTarget, '344680');
  assert.equal(snap.policy.tvTarget.sprintDeptTarget, '172340');
  assert.throws(() => sanitizeTvSnapshot({ ...snap, scope: 'director' }), { status: 502 });
});

test('tv-mock first snapshot returns only recent visible events while incremental calls keep backlog order', async () => {
  let clock = Date.parse('2026-12-16T10:00:00Z');
  const tv = createTvMock({ now: () => clock });
  const payload = (product) => ({
    dept: '会籍部', staff_name: '傅岩珂', product_name: product,
    category: '会籍卡', deal_type: 'new', amount: 1000, created_by: 'test'
  });
  tv.emitTestEvent(payload('旧单'));
  clock = Date.parse('2026-12-16T10:10:00Z');
  tv.emitTestEvent(payload('最近单'));

  const recent = await tv.fetchSnapshot({ afterSeq: 0, initial: true });
  assert.deepEqual(recent.tv.events.map((item) => item.product_name), ['最近单']);
  assert.equal(recent.tv.latest_seq, 2);

  const narrow = await tv.fetchSnapshot({ afterSeq: 0, initial: true, since: new Date(Date.parse('2026-12-16T10:09:00Z')).toISOString() });
  assert.deepEqual(narrow.tv.events.map((item) => item.product_name), ['最近单']);

  const all = await tv.fetchSnapshot({ afterSeq: 0 });
  assert.deepEqual(all.tv.events.map((item) => item.product_name), ['旧单', '最近单']);

  for (let i = 1; i <= 22; i += 1) tv.emitTestEvent(payload('批量' + i));
  const firstPage = await tv.fetchSnapshot({ afterSeq: 2 });
  assert.equal(firstPage.tv.events.length, 20);
  assert.equal(firstPage.tv.events[0].product_name, '批量1');
  const secondPage = await tv.fetchSnapshot({ afterSeq: firstPage.tv.events.at(-1).seq });
  assert.deepEqual(secondPage.tv.events.map((item) => item.product_name), ['批量21', '批量22']);
});

test('TV end-to-end BFF lifecycle: unpaired pair page, Range 206 mp3, pair/expire/revoke, RBAC, isolated test event', async () => {
  let clock = Date.parse('2026-12-16T10:00:00Z');
  const srv = await startTvServer({
    now: () => clock,
    tvPairTtlMs: 60_000,
    tvDeviceCacheTtlMs: 30_000,
    tvPairLimits: { ipWindowMs: 60_000, ipMaxFailures: 3, phoneWindowMs: 60_000, phoneMaxFailures: 5, phoneLockMs: 60_000 }
  });

  try {
    // 1. 未配对访问 /tv 直接落到配对页（含 CSP、no-store、零大屏业务 DOM）
    const unauthTv = await fetch(`${srv.baseUrl}/tv`);
    assert.equal(unauthTv.status, 200);
    assert.equal(unauthTv.headers.get('cache-control'), 'no-store');
    assert.match(unauthTv.headers.get('content-security-policy') || '', /script-src 'self'/);
    const pairHtml = await unauthTv.text();
    assert.match(pairHtml, /id="pairForm"/);
    assert.doesNotMatch(pairHtml, /id="totalSales"/);

    // 2. MP3 200 全量与 Range 206 分片响应
    const mp3Full = await fetch(`${srv.baseUrl}/tv/assets/bgm-0.mp3`);
    assert.equal(mp3Full.status, 200);
    assert.equal(mp3Full.headers.get('content-type'), 'audio/mpeg');
    assert.equal(mp3Full.headers.get('accept-ranges'), 'bytes');
    const mp3Range = await fetch(`${srv.baseUrl}/tv/assets/bgm-0.mp3`, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(mp3Range.status, 206);
    assert.match(mp3Range.headers.get('content-range') || '', /^bytes 0-1023\/\d+$/);
    const chunk = new Uint8Array(await mp3Range.arrayBuffer());
    assert.equal(chunk.byteLength, 1024);

    // 3. 登录三个角色：总监 / 经理 / 教练
    const adminCookie = await loginAs(srv.baseUrl, '13800000000', '000000');
    const coachCookie = await loginAs(srv.baseUrl, '13800000001', '000001');
    const managerCookie = await loginManagerWithChangedPwd(srv.baseUrl);

    // RBAC: 设备管理仅 admin；snapshot 禁止 coach
    assert.equal((await fetch(`${srv.baseUrl}/api/tv/devices`, { headers: { Cookie: managerCookie } })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/tv/devices`, { headers: { Cookie: coachCookie } })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/tv/snapshot`, { headers: { Cookie: coachCookie } })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/tv/snapshot`)).status, 401);

    const mgrSnapRes = await fetch(`${srv.baseUrl}/api/tv/snapshot`, { headers: { Cookie: managerCookie } });
    assert.equal(mgrSnapRes.status, 200);
    const mgrSnap = (await mgrSnapRes.json()).data;
    assert.equal(mgrSnap.policy.tvTarget.deptBaseline, '123100');
    assert.equal(mgrSnap.policy.tvTarget.totalBaseline, '246200');
    assert.equal(mgrSnap.policy.tvTarget.sprintDeptTarget, '172340');
    assert.equal(mgrSnap.policy.tvTarget.sprintTotalTarget, '344680');

    // 4. 过期配对码无法核销
    const expCreate = await (await fetch(`${srv.baseUrl}/api/tv/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ label: '测试过期电视' })
    })).json();
    assert.equal(expCreate.success, true);
    clock += 120_000;
    const expRedeem = await fetch(`${srv.baseUrl}/api/tv/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.11' },
      body: JSON.stringify({ code: expCreate.data.pairCode })
    });
    assert.equal(expRedeem.status, 401);

    // 5. 正常生成配对码 → 一次性核销 → 写入 ac_tv_device Cookie → 二次核销失败
    const createRes = await (await fetch(`${srv.baseUrl}/api/tv/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ label: '办公室主电视' })
    })).json();
    assert.equal(createRes.success, true);
    assert.match(createRes.data.pairCode, /^\d{6}$/);

    const pairRes = await fetch(`${srv.baseUrl}/api/tv/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.12' },
      body: JSON.stringify({ code: createRes.data.pairCode })
    });
    assert.equal(pairRes.status, 200);
    const tvCookieHeader = pairRes.headers.get('set-cookie') || '';
    assert.match(tvCookieHeader, /^ac_tv_device=/);
    assert.match(tvCookieHeader, /HttpOnly/i);
    const tvCookie = tvCookieHeader.split(';')[0];

    // 重复使用同一配对码被拒
    const replayRes = await fetch(`${srv.baseUrl}/api/tv/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.13' },
      body: JSON.stringify({ code: createRes.data.pairCode })
    });
    assert.equal(replayRes.status, 401);

    // 6. 已配对设备拿到电视大屏 HTML 与经理口径快照
    const authTvHtml = await (await fetch(`${srv.baseUrl}/tv`, { headers: { Cookie: tvCookie } })).text();
    assert.match(authTvHtml, /id="totalSales"/);

    clock += 31000;
    const verify = srv.tvMock.verifyDevice;
    srv.tvMock.verifyDevice = async () => null;
    const failed = await fetch(srv.baseUrl + '/api/tv/snapshot', { headers: { Cookie: tvCookie } });
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get('set-cookie'), null);
    srv.tvMock.verifyDevice = async () => { throw new StoreError('UPSTREAM_TIMEOUT', '模拟校验超时', 504); };
    const timedOut = await fetch(srv.baseUrl + '/api/tv/snapshot', { headers: { Cookie: tvCookie } });
    assert.equal(timedOut.status, 504);
    assert.equal(timedOut.headers.get('set-cookie'), null);
    assert.equal((await timedOut.json()).success, false);
    srv.tvMock.verifyDevice = verify;
    const beforeSnap = (await (await fetch(`${srv.baseUrl}/api/tv/snapshot?afterSeq=0`, { headers: { Cookie: tvCookie } })).json()).data;
    const dealsSumBefore = beforeSnap.deals.reduce((s, d) => s + Number(d.amount), 0);
    const dealsCountBefore = beforeSnap.deals.length;
    const initialBefore = (await (await fetch(`${srv.baseUrl}/api/tv/snapshot?afterSeq=0&initial=1`, { headers: { Cookie: tvCookie } })).json()).data;
    assert.equal(initialBefore.tv.events.length, 0);
    assert.equal((await fetch(`${srv.baseUrl}/api/tv/snapshot?initial=2`, { headers: { Cookie: tvCookie } })).status, 400);
    assert.equal((await fetch(`${srv.baseUrl}/api/tv/snapshot?since=${clock}`, { headers: { Cookie: tvCookie } })).status, 400);
    assert.equal((await fetch(`${srv.baseUrl}/api/tv/snapshot?initial=1&since=abc`, { headers: { Cookie: tvCookie } })).status, 400);

    // 仅持设备 Cookie 的电视无权发射测试喜报
    const tvEmitForbidden = await fetch(`${srv.baseUrl}/api/tv/test-celebration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: tvCookie },
      body: JSON.stringify({ dept: '会籍部', staffName: '傅岩珂', productName: '年卡', dealType: 'new', amount: 3000 })
    });
    assert.equal(tvEmitForbidden.status, 401);

    // 7. 总监发射测试喜报：事件进 tv.events 且 is_test=true，绝不改变业绩金额与成交单数
    const emitRes = await (await fetch(`${srv.baseUrl}/api/tv/test-celebration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ dept: '会籍部', staffName: '傅岩珂', productName: '家庭年卡测试', dealType: 'new', amount: 8888 })
    })).json();
    assert.equal(emitRes.success, true);
    assert.equal(emitRes.data.seq, 1);

    const afterSnap = (await (await fetch(`${srv.baseUrl}/api/tv/snapshot?afterSeq=0`, { headers: { Cookie: tvCookie } })).json()).data;
    assert.equal(afterSnap.tv.latest_seq, 1);
    assert.equal(afterSnap.tv.events.length, 1);
    assert.equal(afterSnap.tv.events[0].is_test, true);
    assert.equal(afterSnap.tv.events[0].attribute, '测试单');
    assert.equal(afterSnap.deals.length, dealsCountBefore);
    assert.equal(afterSnap.deals.reduce((s, d) => s + Number(d.amount), 0), dealsSumBefore);
    const initialAfter = (await (await fetch(`${srv.baseUrl}/api/tv/snapshot?afterSeq=0&initial=1&since=${clock - 60000}`, { headers: { Cookie: tvCookie } })).json()).data;
    assert.equal(initialAfter.tv.events.length, 1);
    assert.equal(initialAfter.tv.events[0].product_name, '家庭年卡测试');

    // 8. 撤销设备后立即清除缓存并实时踢出（401 + 清 Cookie + /tv 回落配对页）
    const revokeRes = await fetch(`${srv.baseUrl}/api/tv/devices/${encodeURIComponent(createRes.data.device.id)}/revoke`, {
      method: 'POST',
      headers: { Cookie: adminCookie }
    });
    assert.equal(revokeRes.status, 200);

    const kickedSnap = await fetch(`${srv.baseUrl}/api/tv/snapshot`, { headers: { Cookie: tvCookie } });
    assert.equal(kickedSnap.status, 401);
    assert.match(kickedSnap.headers.get('set-cookie') || '', /ac_tv_device=;.*Max-Age=0/i);

    const kickedPage = await (await fetch(`${srv.baseUrl}/tv`, { headers: { Cookie: tvCookie } })).text();
    assert.match(kickedPage, /id="pairForm"/);
    assert.doesNotMatch(kickedPage, /id="totalSales"/);

    // 9. 配对接口独立 IP 防爆破限频
    for (let i = 0; i < 3; i++) {
      const fail = await fetch(`${srv.baseUrl}/api/tv/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.99' },
        body: JSON.stringify({ code: '999999' })
      });
      assert.equal(fail.status, 401);
    }
    const blocked = await fetch(`${srv.baseUrl}/api/tv/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.99' },
      body: JSON.stringify({ code: '999999' })
    });
    assert.equal(blocked.status, 429);
  } finally {
    await srv.close();
  }
});
