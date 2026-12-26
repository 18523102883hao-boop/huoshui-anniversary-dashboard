import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../../operations-console/src/http-app.mjs';
import { createMemoryStore } from '../../operations-console/test/support/memory-store.mjs';
import { demoSeed } from '../../operations-console/test/support/demo-seed.mjs';
import { hashPassword } from '../../operations-console/src/auth-core.mjs';

/** 仓库根目录（tests/p1/ 向上两级） */
export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const OC = join(ROOT, 'operations-console');
export const TEST_PASSWORD = 'P1Guardrail2026';

/** 合成测试账号：经理/市场部为已改密的非默认密码，管理员/教练沿用演示初始密码 */
export const ACCOUNTS = Object.freeze({
  admin: { phone: '13800000000', password: '000000' },
  coach: { phone: '13800000001', password: '000001' },
  manager: { phone: '13800000004', password: TEST_PASSWORD },
  marketing: { phone: '13800000006', password: TEST_PASSWORD }
});

export function buildSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    ...(seed.auth || {}),
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

export function makeStaticDir(marker = 'p1-ops-shell') {
  const dir = mkdtempSync(join(tmpdir(), 'p1-ops-static-'));
  writeFileSync(join(dir, 'index.html'), `<!doctype html><html><head></head><body><div id="${marker}"></div></body></html>`);
  return dir;
}

export async function startAppServer({ config = {}, store = null, initError = null } = {}) {
  const actualStore = store || createMemoryStore(buildSeed());
  const server = createServer(createHandler({
    store: actualStore,
    initError,
    config: {
      secret: 'p1-guardrail-test-secret',
      pepper: '',
      adminPhones: ['13800000000'],
      managerPhones: ['13800000004', '13800000005'],
      marketingPhones: ['13800000006'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      staticDir: makeStaticDir(),
      performanceDir: '',
      tvDir: join(OC, 'tv'),
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      tvDeviceCacheTtlMs: 0,
      ...config
    }
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, store: actualStore, server, close: () => new Promise((resolve) => server.close(resolve)) };
}

export async function loginClient(base, phone, password) {
  let cookie = '';
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual'
    });
    const setCookies = response.headers.getSetCookie?.() || [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const [name, value] = pair.split('=');
      if (name === 'ac_session') cookie = value ? `ac_session=${value}` : '';
    }
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, headers: response.headers, body: json, text };
  }
  const result = await request('/api/auth/login', { method: 'POST', body: { phone, password } });
  return { request, result, get cookie() { return cookie; } };
}
