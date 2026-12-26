import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, chmodSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDouyinAccountMap, resolveActorDouyinSlot, createDouyinBridgeClient,
  DOUYIN_EVIDENCE_NOTE, DOUYIN_SLOTS, toDouyinStoreError
} from '../src/douyin-core.mjs';
import {
  createDouyinBridge, createCliRunner, createHttpServer, parseCliJson, quoteBigInts,
  normalizeFavoritesPayload, shanghaiDateFrom, DEFAULT_SLOTS
} from '../deploy/douyin-bridge/douyin-bridge.mjs';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { hashPassword } from '../src/auth-core.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'DouyinTest2026';
const NOW_MS = Date.parse('2026-12-23T06:00:00.000Z');
const SYNTH_PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

/* ============================== 单元测试：映射与桥客户端 ============================== */

test('DOUYIN_ACCOUNT_MAP 解析：手机号→slot，非法项忽略，不硬编码真实手机号', () => {
  const map = parseDouyinAccountMap('13800000006=sample_market, 138-0000-0004 : sample_sales ,bad,13800000001=../evil,13800000002=PRIMARY');
  assert.equal(map.get('13800000006'), 'sample_market');
  assert.equal(map.get('13800000004'), 'sample_sales');
  assert.equal(map.get('13800000002'), 'primary');
  assert.equal(map.has('13800000001'), false, '路径穿越 slot 被拒绝');
  assert.equal(resolveActorDouyinSlot('138 0000 0006', map), 'sample_market');
  assert.equal(resolveActorDouyinSlot('13900000000', map), '');
  assert.deepEqual(parseDouyinAccountMap({ '13800000000': 'primary' }).get('13800000000'), 'primary');
  assert.equal(DEFAULT_SLOTS.join(','), DOUYIN_SLOTS.join(','));
  assert.equal(new Set(DOUYIN_SLOTS).size, 5);
});

test('桥客户端超时不低于 45s，错误码映射为受控中文提示', async () => {
  const client = createDouyinBridgeClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 1 });
  assert.ok(client.timeoutMs >= 45000);
  const err = toDouyinStoreError('DOUYIN_NOT_BOUND');
  assert.equal(err.status, 409);
  assert.equal(err.code, 'DOUYIN_NOT_BOUND');
  assert.equal(toDouyinStoreError('DOUYIN_AUTH_EXPIRED').code, 'DOUYIN_AUTH_EXPIRED');
  assert.equal(toDouyinStoreError('DOUYIN_BRIDGE_TIMEOUT').status, 503);
});

test('CLI JSON 大整数保留精度（抖音作品 ID 不被舍入）', () => {
  const raw = '{"ok":true,"data":{"data":{"Items":[{"ItemInfo":{"BaseInfo":{"Id":7638250261572487842}}}],"ItemIds":[7638250261572487842]}}}';
  const parsed = parseCliJson(raw);
  assert.equal(parsed.data.data.Items[0].ItemInfo.BaseInfo.Id, '7638250261572487842');
  assert.equal(parsed.data.data.ItemIds[0], '7638250261572487842');
  assert.match(quoteBigInts('{"a":7638250261572487842,"b":"id=7638250261572487842","c":206}'), /"a":"7638250261572487842"/);
  assert.match(quoteBigInts('{"a":7638250261572487842,"b":"id=7638250261572487842","c":206}'), /"c":206/);
});

test('收藏标准化：作者按 OpenUserId 匹配、无匹配取首个 BaseInfo、缺链接回退视频页、上海时区日期、字段映射', () => {
  const raw = {
    data: {
      err_no: 0,
      data: {
        HasMore: true,
        Items: [
          {
            ItemInfo: {
              BaseInfo: {
                Id: '7638250261572487842', CreateTime: 1778418725, OpenUserId: 'uid-match',
                ItemTitle: '', Desc: '第一行标题\n第二行正文', Caption: ''
              },
              ShareInfo: { Url: 'https://www.iesdouyin.com/share/video/7638250261572487842/?a=1' },
              StatisticsInfo: { DiggCountI64: 6333, CommentCountI64: 206, CollectCount: 3270, ShareCountI64: 1946 },
              VideoInfo: { Cover: { UrlList: ['https://p.example.com/cover.jpeg'] } }
            },
            RelatedUserInfo: {
              'a.1': { BaseInfo: { OpenId: 'uid-other', Nickname: '非作者' } },
              'b.2': { BaseInfo: { OpenId: 'uid-match', Nickname: '一枝' } }
            }
          },
          {
            ItemInfo: {
              BaseInfo: { Id: '6939070661495246117', CreateTime: 1704067199, OpenUserId: 'uid-missing', Desc: '跨年夜视频文案' },
              StatisticsInfo: { DiggCount: 900 }
            },
            RelatedUserInfo: {
              'x.1': { BaseInfo: { OpenId: 'uid-fallback', Nickname: '首个作者' } },
              'y.2': { BaseInfo: { OpenId: 'uid-second', Nickname: '第二作者' } }
            }
          }
        ]
      }
    }
  };
  const { items } = normalizeFavoritesPayload(raw, { nowMs: NOW_MS });
  assert.equal(items.length, 2);
  const first = items[0];
  assert.equal(first.itemId, '7638250261572487842');
  assert.equal(first.title, '第一行标题');
  assert.equal(first.desc, '第一行标题\n第二行正文');
  assert.equal(first.publishDate, shanghaiDateFrom(1778418725));
  assert.equal(first.sourceUrl, 'https://www.iesdouyin.com/share/video/7638250261572487842/?a=1');
  assert.equal(first.authorName, '一枝');
  assert.equal(first.likes, 6333);
  assert.equal(first.comments, 206);
  assert.equal(first.collects, 3270);
  assert.equal(first.shares, 1946);
  assert.equal(first.coverUrl, 'https://p.example.com/cover.jpeg');
  const second = items[1];
  assert.equal(second.sourceUrl, 'https://www.douyin.com/video/6939070661495246117');
  assert.equal(second.authorName, '首个作者');
  assert.equal(second.publishDate, '2024-01-01', '1704067199 秒 = UTC 2023-12-31 23:59:59 → 上海 2024-01-01');
  assert.equal(second.likes, 900);
  assert.equal(second.collects, null);
  assert.equal(second.coverUrl, '');
  assert.equal(JSON.stringify(items).includes('token'), false);
});

/* ============================== 桥服务测试（注入 CLI 执行器） ============================== */

function makeFakeRunner(state, { qrPath } = {}) {
  const calls = [];
  return {
    calls,
    async run(slot, args) {
      calls.push({ slot, args });
      const joined = args.join(' ');
      if (joined.startsWith('auth status')) {
        const entry = state.statusBySlot?.[slot] ?? state.status ?? { status: 'unbound' };
        return { code: 0, stdout: JSON.stringify({ ok: true, data: entry }) };
      }
      if (joined.startsWith('auth login --begin')) {
        return {
          code: 0,
          stdout: `${JSON.stringify({ ok: true, data: { status: 'pending', qr_image_path: qrPath, verification_url: 'https://example.com/scan/secret-verify-url', expires_at: '2026-12-23T15:00:00.000Z', retry_after_seconds: 1 } })}\nQR image: ${qrPath}\n`
        };
      }
      if (joined.startsWith('auth login --complete')) {
        const entry = state.complete ?? { status: 'pending' };
        if (entry.error) return { code: 1, stdout: JSON.stringify(entry.error) };
        return { code: 0, stdout: JSON.stringify({ ok: true, data: entry }) };
      }
      if (joined.startsWith('user favorites')) {
        const entry = state.favorites ?? { ok: true, data: { data: { Items: [] } } };
        if (entry.rawError) return { code: 1, stdout: JSON.stringify(entry.rawError) };
        return { code: 0, stdout: JSON.stringify(entry) };
      }
      return { code: 1, stdout: '' };
    }
  };
}

test('桥：healthz / status / 非法 slot / 未绑定与过期明确错误码', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'douyin-bridge-test-'));
  const qrPath = join(tmp, 'qr.png');
  writeFileSync(qrPath, SYNTH_PNG);
  try {
    const state = { statusBySlot: {} };
    const runner = makeFakeRunner(state, { qrPath });
    const logs = [];
    const bridge = createDouyinBridge({ runner, now: () => NOW_MS, logger: (line) => logs.push(line), readFileImpl: (p) => Promise.resolve(Buffer.from(SYNTH_PNG)) });
    const health = await bridge.route({ method: 'GET', pathname: '/healthz', searchParams: new URLSearchParams() });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const bad = await bridge.route({ method: 'GET', pathname: '/accounts/status', searchParams: new URLSearchParams('slot=../etc') });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'INVALID_SLOT');
    const unknown = await bridge.route({ method: 'GET', pathname: '/accounts/status', searchParams: new URLSearchParams('slot=someoneelse') });
    assert.equal(unknown.status, 400);

    state.statusBySlot.primary = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:00:00+08:00', reauthorization_required: false };
    const bound = await bridge.route({ method: 'GET', pathname: '/accounts/status', searchParams: new URLSearchParams('slot=primary') });
    assert.equal(bound.status, 200);
    assert.equal(bound.body.data.bound, true);
    assert.equal(bound.body.data.status, 'bound');

    state.statusBySlot.primary = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T10:00:00+08:00', reauthorization_required: false };
    const expired = await bridge.route({ method: 'GET', pathname: '/accounts/status', searchParams: new URLSearchParams('slot=primary') });
    assert.equal(expired.body.data.status, 'bound');
    assert.equal(expired.body.data.autoRenewable, true);

    state.statusBySlot.sample_market = { logged_in: false, credential_status: 'missing', reauthorization_required: true };
    const unbound = await bridge.route({ method: 'GET', pathname: '/accounts/status', searchParams: new URLSearchParams('slot=sample_market') });
    assert.equal(unbound.body.data.status, 'unbound');

    // 未绑定/过期同步返回明确错误码
    const r1 = await bridge.route({ method: 'POST', pathname: '/favorites/sync', body: { slot: 'sample_market' } });
    assert.equal(r1.status, 409);
    assert.equal(r1.body.code, 'DOUYIN_NOT_BOUND');
    state.statusBySlot.sample_market = { logged_in: true, credential_status: 'expired', expires_at: '2026-12-23T10:00:00+08:00', missing_scopes: ['user.video.engagement.records'] };
    const r2 = await bridge.route({ method: 'POST', pathname: '/favorites/sync', body: { slot: 'sample_market' } });
    assert.equal(r2.status, 409);
    assert.equal(r2.body.code, 'DOUYIN_SCOPE_REQUIRED');

    // begin 返回 PNG data URL / verificationUrl / expiresAt，且日志不含二维码或 verification_url
    const begin = await bridge.route({ method: 'POST', pathname: '/accounts/login/begin', body: { slot: 'sample_market' } });
    assert.equal(begin.status, 200);
    assert.equal(begin.body.data.qrImageDataUrl, `data:image/png;base64,${SYNTH_PNG.toString('base64')}`);
    assert.equal(begin.body.data.verificationUrl, 'https://example.com/scan/secret-verify-url');
    assert.equal(begin.body.data.expiresAt, '2026-12-23T15:00:00.000Z');
    assert.equal(begin.body.data.status, 'pending');

    // complete 轮询：pending → success；expired 透传
    state.complete = { status: 'pending', expires_at: '2026-12-23T15:00:00.000Z' };
    const c1 = await bridge.route({ method: 'POST', pathname: '/accounts/login/complete', body: { slot: 'sample_market' } });
    assert.equal(c1.body.data.status, 'pending');
    state.complete = { status: 'success', expires_at: '2026-12-23T18:00:00.000Z' };
    const c2 = await bridge.route({ method: 'POST', pathname: '/accounts/login/complete', body: { slot: 'sample_market' } });
    assert.equal(c2.body.data.status, 'success');
    state.complete = { status: 'expired' };
    const c3 = await bridge.route({ method: 'POST', pathname: '/accounts/login/complete', body: { slot: 'sample_market' } });
    assert.equal(c3.body.data.status, 'expired');

    const logText = logs.join('\n');
    assert.equal(logText.includes('secret-verify-url'), false, '日志不得包含 verification_url');
    assert.equal(logText.includes('data:image/png'), false, '日志不得包含二维码数据');
    assert.equal(logText.includes('qr.png'), false, '日志不得包含二维码路径');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('桥：favorites 同步成功时标准化输出，且不输出 token/凭据字段；CLI AUTH_REQUIRED 映射明确错误码', async () => {
  const state = {
    status: { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:00:00+08:00', reauthorization_required: false },
    favorites: {
      ok: true,
      data: {
        data: {
          Items: [{
            ItemInfo: {
              BaseInfo: { Id: '7638250261572487842', CreateTime: 1778418725, OpenUserId: 'u1', Desc: '测试文案', ItemTitle: '' },
              ShareInfo: { Url: 'https://www.douyin.com/video/7638250261572487842' },
              StatisticsInfo: { DiggCountI64: 10, CommentCountI64: 2, CollectCount: 3, ShareCountI64: 1 }
            },
            RelatedUserInfo: { k: { BaseInfo: { OpenId: 'u1', Nickname: '作者' } } }
          }]
        }
      }
    }
  };
  const runner = makeFakeRunner(state);
  const bridge = createDouyinBridge({ runner, now: () => NOW_MS, logger: () => {} });
  const res = await bridge.route({ method: 'POST', pathname: '/favorites/sync', body: { slot: 'primary' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.data.count, 1);
  const item = res.body.data.items[0];
  assert.deepEqual(Object.keys(item).sort(), ['authorName', 'collects', 'comments', 'coverUrl', 'desc', 'itemId', 'likes', 'publishDate', 'shares', 'sourceUrl', 'title']);
  assert.equal(item.itemId, '7638250261572487842');
  assert.equal(item.authorName, '作者');
  const favCall = runner.calls.find((call) => call.args[0] === 'user' && call.args[1] === 'favorites');
  assert.deepEqual(favCall.args, ['user', 'favorites', '--count', '30', '--output', 'json']);
  assert.equal(favCall.slot, 'primary');
  assert.equal(runner.calls.some((call) => call.args[0] === 'auth' && call.args[1] === 'status'), true, '同步前先检查 auth status');

  // CLI 确认 AUTH_REQUIRED → 重新绑定
  state.favorites = { rawError: { ok: false, error: { code: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED: no local login credentials' } } };
  const denied = await bridge.route({ method: 'POST', pathname: '/favorites/sync', body: { slot: 'primary' } });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.code, 'DOUYIN_AUTH_EXPIRED');
  // CLI 返回 token expired → 授权过期
  state.favorites = { rawError: { ok: false, error: { code: 'AUTH_REQUIRED', message: 'token expired' } } };
  const expired = await bridge.route({ method: 'POST', pathname: '/favorites/sync', body: { slot: 'primary' } });
  assert.equal(expired.status, 409);
  assert.equal(expired.body.code, 'DOUYIN_AUTH_EXPIRED');
});

test('过期短令牌仍可同步，成功后读取新有效期，续期暂时失败可重试', async () => {
  const expiresAt = '2026-12-24T02:00:00+08:00';
  const state = { status: { logged_in: false, credential_status: 'expired', token_expired: true,
    reauthorization_required: true, missing_scopes: [] } };
  const fake = makeFakeRunner(state);
  const bridge = createDouyinBridge({ now: () => NOW_MS, runner: {
    run(slot, args) {
      if (args[0] === 'user' && !state.favorites) {
        state.status = { logged_in: true, credential_status: 'valid', expires_at: expiresAt };
      }
      return fake.run(slot, args);
    }
  } });
  const sync = () => bridge.route({ method: 'POST', pathname: '/favorites/sync', body: { slot: 'primary' } });
  assert.equal((await sync()).body.data.expiresAt, expiresAt);
  assert.deepEqual(fake.calls.map(call => call.args[0]), ['auth', 'user', 'auth']);
  state.favorites = { rawError: { ok: false, error: { code: 'AUTH_REFRESH_FAILED' } } };
  const retry = await sync();
  assert.equal(retry.status, 503);
  assert.equal(retry.body.code, 'DOUYIN_AUTH_REFRESH_FAILED');
});

test('CLI 执行器：primary 不设置 AUTH_DIR；其余 slot 使用 700 私有目录且登录成功后文件收紧为 600', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'douyin-cli-runner-'));
  const script = join(tmp, 'fake-cli.sh');
  const outFile = join(tmp, 'out.json');
  const authRoot = join(tmp, 'accounts');
  writeFileSync(script, `#!/bin/sh
printf '%s|%s' "$DOUYIN_OPEN_CLI_AUTH_DIR" "$*" > "${outFile}"
if [ "$1" = "auth" ] && [ "$2" = "login" ] && [ "$3" = "--complete" ]; then
  if [ -n "$DOUYIN_OPEN_CLI_AUTH_DIR" ]; then echo secret > "$DOUYIN_OPEN_CLI_AUTH_DIR/credential.json"; chmod 644 "$DOUYIN_OPEN_CLI_AUTH_DIR/credential.json"; fi
  echo '{"ok":true,"data":{"status":"success"}}'
  exit 0
fi
echo '{"ok":true,"data":{}}'
`);
  chmodSync(script, 0o700);
  try {
    const runner = createCliRunner({ cliPath: script, accountsRoot: authRoot, defaultSlot: 'primary', cliTimeoutMs: 10000 });
    // primary：默认 Keychain，不传 AUTH_DIR
    const primary = await runner.run('primary', ['auth', 'status', '--output', 'json']);
    assert.equal(primary.code, 0);
    const { readFileSync } = await import('node:fs');
    assert.equal(readFileSync(outFile, 'utf8'), '|auth status --output json');

    // sample_market：独立 AUTH_DIR（目录 700）
    const res = await runner.run('sample_market', ['auth', 'login', '--complete', '--output', 'json']);
    assert.equal(res.code, 0);
    const authDir = join(authRoot, 'sample_market', 'auth');
    assert.equal(readFileSync(outFile, 'utf8'), `${authDir}|auth login --complete --output json`);
    assert.equal(statSync(authDir).mode & 0o777, 0o700);
    assert.equal(statSync(join(authDir, 'credential.json')).mode & 0o777, 0o644);
    await runner.tightenDir(res.authDir);
    assert.equal(statSync(join(authDir, 'credential.json')).mode & 0o777, 0o600);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/* ============================== 后端 API 集成测试（真实桥服务 + 合成数据） ============================== */

function buildSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

const FAVORITES_PAYLOAD = {
  ok: true,
  data: {
    data: {
      Items: [
        {
          ItemInfo: {
            BaseInfo: {
              Id: '7638250261572487842', CreateTime: 1798008431, OpenUserId: 'uid-author-1',
              ItemTitle: '', Desc: (('第一行超长标题'.repeat(30)) + '\n第二行很长的文案').padEnd(1200, '补')
            },
            ShareInfo: { Url: 'https://www.iesdouyin.com/share/video/7638250261572487842/?a=1' },
            StatisticsInfo: { DiggCountI64: 6333, CommentCountI64: 206, CollectCount: 3270, ShareCountI64: 1946 },
            VideoInfo: { Cover: { UrlList: ['https://p.example.com/cover1.jpeg'] } }
          },
          RelatedUserInfo: {
            'a.1': { BaseInfo: { OpenId: 'uid-other', Nickname: '不是作者' } },
            'b.2': { BaseInfo: { OpenId: 'uid-author-1', Nickname: '泳训一枝' } }
          }
        },
        {
          ItemInfo: {
            BaseInfo: { Id: '6939070661495246117', CreateTime: 1797900000, OpenUserId: 'uid-none', Desc: '没有分享链接的收藏视频' },
            StatisticsInfo: { DiggCount: 520 }
          },
          RelatedUserInfo: {
            'x.1': { BaseInfo: { OpenId: 'uid-x', Nickname: '兜底作者' } }
          }
        }
      ]
    }
  }
};

function makeCliState() {
  return {
    runnerCalls: null,
    statusBySlot: {
      sample_market: { logged_in: false, credential_status: 'missing', reauthorization_required: true },
      sample_sales: { logged_in: false, credential_status: 'missing', reauthorization_required: true },
      sample_coach: { logged_in: false, credential_status: 'missing', reauthorization_required: true }
    },
    complete: { status: 'pending' },
    favorites: FAVORITES_PAYLOAD,
    calls: []
  };
}

async function startFullStack(state, { bffOverrides = {} } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'douyin-stack-'));
  const qrPath = join(tmp, 'qr.png');
  writeFileSync(qrPath, SYNTH_PNG);
  const runner = makeFakeRunner(state, { qrPath });
  state.runnerCalls = runner.calls;
  const bridge = createDouyinBridge({ runner, now: () => NOW_MS, logger: () => {}, readFileImpl: () => Promise.resolve(SYNTH_PNG) });
  const bridgeServer = createHttpServer(bridge, {});
  await new Promise((resolve) => bridgeServer.listen(0, '127.0.0.1', resolve));
  const bridgeUrl = `http://127.0.0.1:${bridgeServer.address().port}`;
  const store = createMemoryStore(buildSeed());
  const handler = createHandler({
    store,
    config: {
      secret: 'test-douyin-secret',
      pepper: '',
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      marketingPhones: ['13800000006', '13800000007'],
      marketingAiPhones: ['13800000000', '13800000004', '13800000005', '13800000006', '13800000007'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      // 合成测试映射（真实手机号只写入生产 root-only env）
      douyinAccountMap: '13800000006=sample_market,13800000004=sample_sales,13800000005=sample_coach',
      douyinBridgeUrl: bridgeUrl,
      douyinBridgeTimeoutMs: 45000,
      now: () => NOW_MS,
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      ...bffOverrides
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, bridgeUrl, runner, state,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => bridgeServer.close(resolve));
      rmSync(tmp, { recursive: true, force: true });
    }
  };
}

async function loginClient(base, phone, password) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, password })
  });
  const loginJson = await loginRes.json().catch(() => ({}));
  assert.equal(loginRes.status, 200, `login ${phone}: ${JSON.stringify(loginJson)}`);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    user: loginJson.data?.user,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text };
    }
  };
}

test('抖音同步权限：未登录 401；教练 403；仅本人 slot（不能传别人 slot）；未配置映射 403；未绑定/过期明确错误码', async () => {
  const state = makeCliState();
  const srv = await startFullStack(state);
  try {
    // 未登录 401
    for (const [method, path] of [
      ['GET', '/api/marketing/douyin/status'],
      ['POST', '/api/marketing/douyin/bind/begin'],
      ['POST', '/api/marketing/douyin/bind/complete'],
      ['POST', '/api/marketing/douyin/favorites/sync']
    ]) {
      const res = await fetch(`${srv.base}${path}`, { method });
      assert.equal(res.status, 401, `${method} ${path} 未登录应 401`);
    }

    // 教练 403
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);
    for (const [method, path, body] of [
      ['GET', '/api/marketing/douyin/status'],
      ['POST', '/api/marketing/douyin/bind/begin', {}],
      ['POST', '/api/marketing/douyin/bind/complete', {}],
      ['POST', '/api/marketing/douyin/favorites/sync', {}]
    ]) {
      const res = await coach.request(path, { method, body });
      assert.equal(res.status, 403, `教练 ${method} ${path} 应 403`);
    }

    // 市场部同事：映射到 sample_market，未绑定
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const status = await marketing.request('/api/marketing/douyin/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.data.mapped, true);
    assert.equal(status.body.data.slot, 'sample_market');
    assert.equal(status.body.data.bound, false);
    assert.equal(status.body.data.status, 'unbound');

    // 未绑定同步 → 409 DOUYIN_NOT_BOUND
    const unbound = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(unbound.status, 409);
    assert.equal(unbound.body.code, 'DOUYIN_NOT_BOUND');
    assert.match(unbound.body.message, /绑定/);

    // 缺收藏权限：返回明确的重新授权提示
    state.statusBySlot.sample_market = { logged_in: true, credential_status: 'expired', expires_at: '2026-12-23T10:00:00+08:00', missing_scopes: ['user.video.engagement.records'] };
    const expiredStatus = await marketing.request('/api/marketing/douyin/status');
    assert.equal(expiredStatus.body.data.status, 'expired');
    const expiredSync = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(expiredSync.status, 409);
    assert.equal(expiredSync.body.code, 'DOUYIN_SCOPE_REQUIRED');

    // 不能传别人 slot（即使传了也不调用桥）
    const otherSlot = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: { slot: 'primary' } });
    assert.equal(otherSlot.status, 403);
    assert.equal(otherSlot.body.code, 'FORBIDDEN');
    const otherBegin = await marketing.request('/api/marketing/douyin/bind/begin', { method: 'POST', body: { slot: 'sample_coach' } });
    assert.equal(otherBegin.status, 403);
    assert.equal(state.runnerCalls.some((call) => call.slot === 'primary' || call.slot === 'sample_coach'), false, '不得调用他人 slot');
    assert.ok(state.runnerCalls.some((call) => call.slot === 'sample_market'), '应调用本人 slot');

    // 未映射账号（demo_admin 不在合成映射）：状态 unmapped；写操作 403 DOUYIN_SLOT_NOT_MAPPED
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, TEST_PASSWORD);
    const adminStatus = await admin.request('/api/marketing/douyin/status');
    assert.equal(adminStatus.status, 200);
    assert.equal(adminStatus.body.data.mapped, false);
    assert.equal(adminStatus.body.data.status, 'unmapped');
    const adminSync = await admin.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(adminSync.status, 403);
    assert.equal(adminSync.body.code, 'DOUYIN_SLOT_NOT_MAPPED');
  } finally { await srv.close(); }
});

test('抖音绑定流程：begin 返回二维码 data URL 与有效期，complete 轮询 pending→success，成功后状态已绑定', async () => {
  const state = makeCliState();
  const srv = await startFullStack(state);
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const begin = await marketing.request('/api/marketing/douyin/bind/begin', { method: 'POST', body: {} });
    assert.equal(begin.status, 200);
    assert.equal(begin.body.data.slot, 'sample_market');
    assert.equal(begin.body.data.status, 'pending');
    assert.equal(begin.body.data.qrImageDataUrl, `data:image/png;base64,${SYNTH_PNG.toString('base64')}`);
    assert.equal(begin.body.data.verificationUrl, 'https://example.com/scan/secret-verify-url');
    assert.equal(begin.body.data.expiresAt, '2026-12-23T15:00:00.000Z');

    const pending = await marketing.request('/api/marketing/douyin/bind/complete', { method: 'POST', body: {} });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.data.status, 'pending');

    state.complete = { status: 'expired' };
    const expired = await marketing.request('/api/marketing/douyin/bind/complete', { method: 'POST', body: {} });
    assert.equal(expired.body.data.status, 'expired');

    state.complete = { status: 'success', expires_at: '2026-12-23T18:30:00+08:00' };
    const success = await marketing.request('/api/marketing/douyin/bind/complete', { method: 'POST', body: {} });
    assert.equal(success.body.data.status, 'success');
    assert.equal(success.body.data.expiresAt, '2026-12-23T18:30:00+08:00');

    state.statusBySlot.sample_market = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:30:00+08:00', reauthorization_required: false };
    const status = await marketing.request('/api/marketing/douyin/status');
    assert.equal(status.body.data.status, 'bound');
    assert.equal(status.body.data.bound, true);
    assert.equal(status.body.data.expiresAt, '2026-12-23T18:30:00+08:00');
    // 绑定接口使用当前 actor 对应 slot，而非客户端传入值
    assert.equal(state.runnerCalls.some((call) => call.slot === 'primary'), false);
    assert.ok(state.runnerCalls.some((call) => call.slot === 'sample_market'));
  } finally { await srv.close(); }
});

test('抖音收藏同步入库：缺粉丝硬门禁 pending_verify、字段截断与映射、服务端注入采集人、去重更新计数保留历史、经理可见', async () => {
  const state = makeCliState();
  state.statusBySlot.sample_market = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:00:00+08:00' };
  const srv = await startFullStack(state);
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const sync1 = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(sync1.status, 200, JSON.stringify(sync1.body));
    assert.deepEqual(
      { imported: sync1.body.data.imported, existing: sync1.body.data.existing, pendingVerify: sync1.body.data.pendingVerify },
      { imported: 2, existing: 0, pendingVerify: 2 }
    );
    assert.equal(sync1.body.data.items.length, 2);
    assert.equal(sync1.body.data.items[0].action, 'imported');
    assert.equal(sync1.body.data.items[0].lowFanStatus, 'pending_verify');
    assert.equal(sync1.text.includes('secret-verify'), false, '同步响应不得包含二维码/验证链接');
    assert.equal(sync1.text.includes('token'), false);

    const topicsRes = await marketing.request('/api/marketing/topics');
    assert.equal(topicsRes.status, 200);
    const topics = topicsRes.body.data.items;
    const first = topics.find((topic) => topic.platform_item_id === '7638250261572487842');
    assert.ok(first, '应导入第一条收藏');
    assert.equal(first.platform, 'douyin');
    assert.equal(first.source_type, 'collection');
    assert.equal(first.source_url, 'https://www.iesdouyin.com/share/video/7638250261572487842/?a=1');
    assert.equal(first.author_name, '泳训一枝');
    assert.equal(first.author_fans, null);
    assert.equal(first.likes, 6333);
    assert.equal(first.collects, 3270);
    assert.equal(first.comments_count, 206);
    assert.equal(first.publish_date, shanghaiDateFrom(1798008431));
    assert.equal(first.business_line, 'general');
    assert.equal(first.status, 'idea');
    assert.equal(first.title.length, 160);
    assert.equal(first.notes.length, 1000);
    assert.equal(first.evidence_note, DOUYIN_EVIDENCE_NOTE);
    assert.equal(first.captured_by, 'demo_marketing');
    assert.equal(first.captured_by_name, '市场部示例');
    assert.equal(first.captured_at, new Date(NOW_MS).toISOString());
    assert.equal(first.fans_status, 'missing');
    assert.equal(first.low_fan_status, 'pending_verify');
    assert.equal(first.low_fan_verified, false);
    assert.equal(first.low_fan_label, '优秀内容候选·粉丝待核');
    assert.equal(first.low_fan_ratio, null);

    const second = topics.find((topic) => topic.platform_item_id === '6939070661495246117');
    assert.ok(second, '应导入第二条收藏');
    assert.equal(second.source_url, 'https://www.douyin.com/video/6939070661495246117');
    assert.equal(second.author_name, '兜底作者');
    assert.equal(second.likes, 520);
    assert.equal(second.low_fan_status, 'pending_verify');

    // 第二次同步：已存在不重复建，更新计数并写入 count_history
    state.favorites = structuredClone(FAVORITES_PAYLOAD);
    state.favorites.data.data.Items[0].ItemInfo.StatisticsInfo.DiggCountI64 = 7000;
    const sync2 = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(sync2.status, 200);
    assert.deepEqual(
      { imported: sync2.body.data.imported, existing: sync2.body.data.existing, pendingVerify: sync2.body.data.pendingVerify },
      { imported: 0, existing: 2, pendingVerify: 2 }
    );
    assert.equal(sync2.body.data.items.every((item) => item.action === 'existing'), true);
    const topicsAfter = (await marketing.request('/api/marketing/topics')).body.data.items;
    assert.equal(topicsAfter.filter((topic) => topic.platform_item_id === '7638250261572487842').length, 1, '同 platform_item_id 不重复建');
    const updated = topicsAfter.find((topic) => topic.platform_item_id === '7638250261572487842');
    assert.equal(updated.likes, 7000);
    assert.equal(updated.author_fans, null, '已有记录粉丝数保持待核，不被同步覆盖');
    assert.equal(updated.evidence_note, DOUYIN_EVIDENCE_NOTE);
    assert.equal(updated.captured_by, 'demo_marketing');
    assert.equal(updated.count_history.length, 1);
    assert.equal(updated.count_history[0].likes, 6333);
    assert.equal(updated.low_fan_status, 'pending_verify');
    assert.equal(updated.low_fan_verified, false);

    // 经理同步：默认 business_line=general，可见；且只操作自己的 slot
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    state.statusBySlot.sample_sales = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:00:00+08:00' };
    state.favorites = {
      ok: true,
      data: { data: { Items: [{
        ItemInfo: { BaseInfo: { Id: '7000000000000000001', CreateTime: 1798000000, OpenUserId: 'u2', Desc: '经理收藏的视频' }, StatisticsInfo: { DiggCountI64: 888 } },
        RelatedUserInfo: { 'm.1': { BaseInfo: { OpenId: 'u2', Nickname: '经理作者' } } }
      }] } }
    };
    const initialSyncs = await Promise.all([manager, manager].map(client =>
      client.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} })));
    assert.ok(initialSyncs.every((result) => result.status === 200));
    assert.equal(initialSyncs.reduce((count, result) => count + result.body.data.imported, 0), 1);
    const managerSync = initialSyncs.find((result) => result.body.data.imported === 1);
    assert.equal(managerSync.body.data.imported, 1);
    assert.equal(managerSync.body.data.pendingVerify, 1);
    assert.equal(managerSync.body.data.items[0].topicId ? true : false, true);
    const managerTopics = (await manager.request('/api/marketing/topics')).body.data.items;
    const managerTopic = managerTopics.find((topic) => topic.platform_item_id === '7000000000000000001');
    assert.ok(managerTopic, '经理应能看到自己同步的选题');
    assert.equal(managerTopic.business_line, 'general');
    assert.equal(managerTopic.captured_by, 'demo_manager');
    assert.equal(managerTopic.low_fan_status, 'pending_verify');
    assert.equal(managerTopic.visibility, 'private', '新同步收藏默认私有');
    assert.equal(managerTopic.owner_id, 'demo_manager');
    assert.equal(managerTopic.is_owner, true);
    assert.equal(managerTopic.can_share, true);
    const concurrent = await Promise.all([manager, manager].map(client =>
      client.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} })));
    assert.ok(concurrent.every((result) => result.status === 200 && result.body.data.pendingVerify === 1));

    // 私有收藏：他人（含市场部同事）不可见、不可改、不可分享
    const marketingTopicsBefore = (await marketing.request('/api/marketing/topics')).body.data.items;
    assert.equal(marketingTopicsBefore.some((topic) => topic.id === managerTopic.id), false, '市场部同事看不到经理的私有收藏');
    const otherPatch = await marketing.request(`/api/marketing/topics/${managerTopic.id}`, {
      method: 'PATCH', body: { business_line: 'yongxun', author_fans: 300, likes: 3500, evidence_note: '人工精确核验' }
    });
    assert.equal(otherPatch.status, 403, '不能编辑他人私有收藏');
    const otherShare = await marketing.request(`/api/marketing/topics/${managerTopic.id}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(otherShare.status, 403, '非归属人不能分享他人私有收藏');

    // 归属人主动分享 → 进入团队选题（团队可见；AI 拆解模板随分享联动）
    const shared = await manager.request(`/api/marketing/topics/${managerTopic.id}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.equal(shared.body.data.topic.visibility, 'team');
    assert.ok(shared.body.data.topic.shared_at);
    const manual = await marketing.request(`/api/marketing/topics/${managerTopic.id}`, {
      method: 'PATCH', body: { business_line: 'yongxun', author_fans: 300, likes: 3500, evidence_note: '人工精确核验' }
    });
    assert.equal(manual.status, 200);
    const hidden = await manager.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(hidden.status, 200);
    assert.equal(hidden.body.data.items.length, 0);
    const visibleResync = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(visibleResync.status, 200);
    // 按归属人隔离去重：市场部同事同步到同一条收藏时，只新建自己的私有收藏，不覆盖经理名下已人工核验的记录
    assert.equal(visibleResync.body.data.imported, 1);
    assert.equal(visibleResync.body.data.pendingVerify, 1);
    const preserved = (await marketing.request('/api/marketing/topics')).body.data.items.find((topic) => topic.id === managerTopic.id);
    assert.equal(preserved.author_fans, manual.body.data.topic.author_fans);
    assert.equal(preserved.likes, manual.body.data.topic.likes);
    assert.equal(preserved.evidence_note, manual.body.data.topic.evidence_note);
    assert.equal(preserved.low_fan_status, manual.body.data.topic.low_fan_status);
    assert.equal(preserved.owner_id, 'demo_manager');

    const managerOtherSlot = await manager.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: { slot: 'sample_market' } });
    assert.equal(managerOtherSlot.status, 403);

    // 分享后：泳训经理可以查看已归到本部门的团队选题
    const managerM = await loginClient(srv.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);
    const otherTopics = (await managerM.request('/api/marketing/topics')).body.data.items;
    assert.equal(otherTopics.some((topic) => topic.platform_item_id === '7000000000000000001'), true);

    // 归属人收回为私有 → 团队其他成员立即不可见，仅归属人与张浩可见
    const unshared = await manager.request(`/api/marketing/topics/${managerTopic.id}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(unshared.status, 200, JSON.stringify(unshared.body));
    assert.equal(unshared.body.data.topic.visibility, 'private');
    const otherTopicsAfter = (await managerM.request('/api/marketing/topics')).body.data.items;
    assert.equal(otherTopicsAfter.some((topic) => topic.id === managerTopic.id), false, '收回私有后团队其他经理不可见');
    const marketingTopicsAfter = (await marketing.request('/api/marketing/topics')).body.data.items;
    assert.equal(marketingTopicsAfter.some((topic) => topic.id === managerTopic.id), false, '收回私有后市场部同事不可见');
    const adminCheck = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, TEST_PASSWORD);
    const adminTopics = (await adminCheck.request('/api/marketing/topics')).body.data.items;
    assert.equal(adminTopics.some((topic) => topic.id === managerTopic.id), true, '张浩（admin）可看全部私有收藏');
  } finally { await srv.close(); }
});

test('抖音桥不可用：状态返回 unavailable，同步返回 503 DOUYIN_BRIDGE_UNAVAILABLE；未配置桥时 503', async () => {
  const state = makeCliState();
  state.statusBySlot.sample_market = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:00:00+08:00' };
  const srv = await startFullStack(state, { bffOverrides: { douyinBridgeUrl: 'http://127.0.0.1:1' } });
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const status = await marketing.request('/api/marketing/douyin/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.data.bridgeAvailable, false);
    assert.equal(status.body.data.status, 'unavailable');
    assert.equal(status.body.data.bound, false);
    const sync = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(sync.status, 503);
    assert.equal(sync.body.code, 'DOUYIN_BRIDGE_UNAVAILABLE');
    const begin = await marketing.request('/api/marketing/douyin/bind/begin', { method: 'POST', body: {} });
    assert.equal(begin.status, 503);
    assert.equal(begin.body.code, 'DOUYIN_BRIDGE_UNAVAILABLE');
  } finally { await srv.close(); }

  const srvNoBridge = await startFullStack(makeCliState(), { bffOverrides: { douyinBridgeUrl: '' } });
  try {
    const marketing = await loginClient(srvNoBridge.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const status = await marketing.request('/api/marketing/douyin/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.data.status, 'unavailable');
    const sync = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(sync.status, 503);
    assert.equal(sync.body.code, 'DOUYIN_BRIDGE_UNAVAILABLE');
  } finally { await srvNoBridge.close(); }
});

test('模块3 私有隔离与主动分享：新旧收藏/拆解默认私有、张浩可看可拆全部、分享联动进团队选题、评论/导出/重复收藏隔离', async () => {
  const state = makeCliState();
  state.statusBySlot.sample_market = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:00:00+08:00' };
  state.statusBySlot.sample_coach = { logged_in: true, credential_status: 'valid', expires_at: '2026-12-23T18:00:00+08:00' };
  const srv = await startFullStack(state);
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const marketingB = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, TEST_PASSWORD);
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const managerM = await loginClient(srv.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);

    // 1) 同步：仅同步自己；新收藏默认 private + 归属人
    const sync = await marketing.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(sync.status, 200, JSON.stringify(sync.body));
    assert.equal(sync.body.data.imported, 2);
    assert.equal(sync.body.data.items.every((item) => item.visibility === 'private'), true);
    const ownTopics = (await marketing.request('/api/marketing/topics')).body.data.items;
    const privateTopic = ownTopics.find((topic) => topic.platform_item_id === '7638250261572487842');
    assert.ok(privateTopic);
    assert.equal(privateTopic.visibility, 'private');
    assert.equal(privateTopic.owner_id, 'demo_marketing');
    assert.equal(privateTopic.is_owner, true);
    assert.equal(privateTopic.visibility_label.includes('私有'), true);

    // 2) 同角色其他市场部同事/经理/经理B：看不到、不能拆、不能点评、不能分享、不能改
    for (const outsider of [marketingB, manager, managerM]) {
      const boot = await outsider.request('/api/marketing/bootstrap');
      assert.equal(boot.status, 200);
      assert.equal(boot.body.data.topics.some((topic) => topic.id === privateTopic.id), false, `${outsider.user.name} 不应看到他人私有收藏`);
      assert.equal(boot.body.data.templates.some((tpl) => tpl.source_asset === `topic:${privateTopic.id}`), false);
      const ai = await outsider.request(`/api/marketing/topics/${privateTopic.id}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
      assert.equal(ai.status, 403, `${outsider.user.name} 不可拆解他人私有收藏`);
      const comment = await outsider.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: privateTopic.id, body: '越权点评' } });
      assert.equal(comment.status, 403, `${outsider.user.name} 不可点评他人私有收藏`);
      const share = await outsider.request(`/api/marketing/topics/${privateTopic.id}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(share.status, 403, `${outsider.user.name} 不可分享他人私有收藏`);
      const patch = await outsider.request(`/api/marketing/topics/${privateTopic.id}`, { method: 'PATCH', body: { title: '越权修改' } });
      assert.equal(patch.status, 403, `${outsider.user.name} 不可修改他人私有收藏`);
      const list = await outsider.request('/api/marketing/topics');
      assert.equal(list.body.data.items.some((topic) => topic.id === privateTopic.id), false);
      const exportTopics = await outsider.request('/api/marketing/export?resource=topics&format=csv');
      assert.equal(exportTopics.status, 200);
      assert.equal(exportTopics.text.includes(privateTopic.title), false, `${outsider.user.name} 导出不得包含他人私有收藏`);
      const exportTemplates = await outsider.request('/api/marketing/export?resource=templates&format=json');
      assert.equal(exportTemplates.text.includes(`topic:${privateTopic.id}`), false);
    }

    // 3) 张浩（admin）可看全部私有收藏；可拆全部（含他人私有收藏），拆解归属仍为收藏人且保持私有
    const adminBoot = await admin.request('/api/marketing/bootstrap');
    assert.equal(adminBoot.body.data.topics.some((topic) => topic.id === privateTopic.id), true, '张浩可看全部私有收藏');
    assert.equal(adminBoot.body.data.actor.canAiBreakdown, true);
    const ownerBreakdown = await marketing.request(`/api/marketing/topics/${privateTopic.id}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
    assert.equal(ownerBreakdown.status, 200, JSON.stringify(ownerBreakdown.body));
    const privateTpl = ownerBreakdown.body.data.template;
    assert.equal(privateTpl.visibility, 'private');
    assert.equal(privateTpl.owner_id, 'demo_marketing');
    assert.equal(ownerBreakdown.body.data.degraded, true);
    // 拆解成功后：本人 + 张浩可见；同角色其他同事/经理仍不可见不可点评
    assert.equal((await marketingB.request('/api/marketing/templates')).body.data.items.some((tpl) => tpl.id === privateTpl.id), false);
    assert.equal((await manager.request('/api/marketing/templates')).body.data.items.some((tpl) => tpl.id === privateTpl.id), false);
    assert.equal((await admin.request('/api/marketing/templates')).body.data.items.some((tpl) => tpl.id === privateTpl.id), true);
    const commentOnPrivateTpl = await marketingB.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'template', target_id: privateTpl.id, body: '越权点评' } });
    assert.equal(commentOnPrivateTpl.status, 403);
    const patchPrivateTpl = await marketingB.request(`/api/marketing/templates/${privateTpl.id}`, { method: 'PATCH', body: { name: '越权改模板' } });
    assert.equal(patchPrivateTpl.status, 403);
    // 张浩替归属人重拆：仍保持私有、归属人不变
    const adminBreakdown = await admin.request(`/api/marketing/topics/${privateTopic.id}/ai-breakdown`, { method: 'POST', body: { fallback: true, regenerate: true } });
    assert.equal(adminBreakdown.status, 200, JSON.stringify(adminBreakdown.body));
    assert.equal(adminBreakdown.body.data.updated, true);
    assert.equal(adminBreakdown.body.data.template.id, privateTpl.id);
    assert.equal(adminBreakdown.body.data.template.visibility, 'private');
    assert.equal(adminBreakdown.body.data.template.owner_id, 'demo_marketing');
    // 私有收藏不允许直接生成宣传任务草稿（须先主动分享）
    const draftBlocked = await marketing.request(`/api/marketing/topics/${privateTopic.id}/generate-task-draft`, { method: 'POST', body: { department: 'yongxun', channel_code: 'XHS-ET01' } });
    assert.equal(draftBlocked.status, 409);
    assert.equal(draftBlocked.body.code, 'TOPIC_NOT_SHARED');

    // 4) 归属人主动分享 → 选题与拆解同时进入团队可见；经理/其他市场部同事可见；保留分配接收（可生成草稿→部门经理提交验收）
    const shared = await marketing.request(`/api/marketing/topics/${privateTopic.id}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
    assert.equal(shared.body.data.topic.visibility, 'team');
    assert.equal(shared.body.data.templatesUpdated, 1);
    const managerBootAfterShare = await manager.request('/api/marketing/bootstrap');
    assert.equal(managerBootAfterShare.body.data.topics.some((topic) => topic.id === privateTopic.id), true, '分享后进入团队选题，经理可见');
    const sharedTplForManager = managerBootAfterShare.body.data.templates.find((tpl) => tpl.id === privateTpl.id);
    assert.ok(sharedTplForManager, '分享后拆解模板随选题对经理可见');
    assert.equal(sharedTplForManager.visibility, 'team');
    const commentAfterShare = await marketingB.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: privateTopic.id, body: '团队选题点评' } });
    assert.equal(commentAfterShare.status, 200);
    // 保留分配接收：生成宣传任务草稿（draft）→ 下发 open → 部门经理提交验收（接收）
    const draft = await marketing.request(`/api/marketing/topics/${privateTopic.id}/generate-task-draft`, { method: 'POST', body: { department: 'huiji', channel_code: 'DY-HJ01', request_id: '11111111-2222-4333-8444-555555555555' } });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const draftTask = draft.body.data.task;
    assert.equal(draftTask.status, 'draft');
    assert.equal(draftTask.topic_id, privateTopic.id);
    assert.equal(draftTask.template_id, privateTpl.id);
    const published = await marketing.request(`/api/marketing/tasks/${draftTask.id}`, { method: 'PATCH', body: { action: 'publish' } });
    assert.equal(published.status, 200);
    const managerTasks = await manager.request('/api/marketing/tasks');
    assert.equal(managerTasks.body.data.items.some((task) => task.id === draftTask.id && task.status === 'open'), true, '分配后部门经理可见并接收');
    const received = await manager.request(`/api/marketing/tasks/${draftTask.id}/submit`, { method: 'POST', body: { submitNote: '已按脚本完成拍摄与发布', evidence: 'https://example.com/proof/1' } });
    assert.equal(received.status, 200, JSON.stringify(received.body));
    assert.equal(received.body.data.status, 'pending_review');

    // 5) 收回私有：选题与拆解重新仅归属人+张浩可见；已关联任务对经理隐藏标题与说明（不泄露私有内容）
    const unshared = await marketing.request(`/api/marketing/topics/${privateTopic.id}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(unshared.status, 200);
    assert.equal(unshared.body.data.topic.visibility, 'private');
    const managerBootAfterUnshare = await manager.request('/api/marketing/bootstrap');
    assert.equal(managerBootAfterUnshare.body.data.topics.some((topic) => topic.id === privateTopic.id), false);
    assert.equal(managerBootAfterUnshare.body.data.templates.some((tpl) => tpl.id === privateTpl.id), false);
    const hiddenTask = managerBootAfterUnshare.body.data.tasks.find((task) => task.id === draftTask.id);
    assert.ok(hiddenTask);
    assert.equal(hiddenTask.title, '宣传任务');
    assert.equal(hiddenTask.detail, '');
    assert.equal(hiddenTask.topic_title, '');
    const ownerBootAfterUnshare = await marketing.request('/api/marketing/bootstrap');
    assert.equal(ownerBootAfterUnshare.body.data.topics.some((topic) => topic.id === privateTopic.id), true);

    // 6) 不同同事收藏同一视频互不覆盖：泳训经理同步同一条视频 → 得到自己名下的私有收藏；张浩可见两条
    state.favorites = {
      ok: true,
      data: { data: { Items: [{
        ItemInfo: { BaseInfo: { Id: '7638250261572487842', CreateTime: 1798008431, OpenUserId: 'u1', Desc: '同一视频被另一位同事收藏' }, StatisticsInfo: { DiggCountI64: 7777 } },
        RelatedUserInfo: { 'a.1': { BaseInfo: { OpenId: 'u1', Nickname: '泳训一枝' } } }
      }] } }
    };
    const managerMSync = await managerM.request('/api/marketing/douyin/favorites/sync', { method: 'POST', body: {} });
    assert.equal(managerMSync.status, 200, JSON.stringify(managerMSync.body));
    assert.equal(managerMSync.body.data.imported, 1, '另一位同事同步同一视频应新建自己的私有收藏而不是被他人私有记录吞掉');
    const allForAdmin = (await admin.request('/api/marketing/topics')).body.data.items.filter((topic) => topic.platform_item_id === '7638250261572487842');
    assert.equal(allForAdmin.length, 2, '张浩可见两位同事各自的私有收藏');
    assert.deepEqual(allForAdmin.map((topic) => topic.owner_id).sort(), ['demo_manager_m', 'demo_marketing']);
    const managerMOwn = (await managerM.request('/api/marketing/topics')).body.data.items.find((topic) => topic.platform_item_id === '7638250261572487842');
    assert.equal(managerMOwn.owner_id, 'demo_manager_m');
    assert.equal(managerMOwn.visibility, 'private');
    const marketingStillOwn = (await marketing.request('/api/marketing/topics')).body.data.items.filter((topic) => topic.platform_item_id === '7638250261572487842');
    assert.equal(marketingStillOwn.length, 1);
    assert.equal(marketingStillOwn[0].owner_id, 'demo_marketing');
  } finally { await srv.close(); }
});
