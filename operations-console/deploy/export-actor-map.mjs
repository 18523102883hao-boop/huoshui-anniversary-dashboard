#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGatewayStore } from '../src/gateway-store.mjs';
import { createCloudbaseStore } from '../src/cloudbase-store.mjs';
import { normalizePhone } from '../src/auth-core.mjs';
import { resolveWebRole } from '../src/rbac-core.mjs';

const VALID_ROLES = new Set(['admin', 'manager', 'coach']);
const ROLE_ORDER = { admin: 0, manager: 1, coach: 2 };

function parseEnvFile(filePath) {
  const result = {};
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

/**
 * 只读构造管理中枢活跃员工非敏感映射：[{ id, name, role }]。
 * 严格剔除手机号、密码、家长账号、停用账号与测试脏数据。
 */
export async function buildActorMap({ store, adminPhones = [], managerPhones = [] }) {
  const adminSet = new Set(adminPhones.map(normalizePhone).filter(Boolean));
  const managerSet = new Set(managerPhones.map(normalizePhone).filter(Boolean));
  const byId = new Map();

  function addCandidate(raw, auth = null) {
    if (!raw || raw.isTestData === true || raw.disabled === true || auth?.disabled === true) return;
    const id = String(raw.id || raw._id || '').trim();
    if (!id) return;
    const rawRole = String(raw.role || '').trim().toLowerCase();
    if (rawRole && !VALID_ROLES.has(rawRole)) return;
    const effectiveRole = resolveWebRole({ user: raw, auth, adminPhones: adminSet, managerPhones: managerSet });
    if (!VALID_ROLES.has(effectiveRole)) return;
    const name = String(raw.name || '').trim() || '未命名员工';
    byId.set(id, { id, name, role: effectiveRole });
  }

  const coaches = await store.coachSummary({
    id: '__actor_map_readonly__',
    role: 'admin',
    isAdmin: true,
    name: 'readonly'
  });
  for (const row of Array.isArray(coaches) ? coaches : []) {
    addCandidate(row);
  }

  const whitelistPhones = new Set([...adminSet, ...managerSet]);
  for (const phone of whitelistPhones) {
    try {
      const found = await store.lookupByPhone(phone);
      if (found?.user) addCandidate(found.user, found.auth || null);
    } catch {
      // 跳过单个歧义或异常号码，保证导出其余合法映射
    }
  }

  return [...byId.values()].sort((a, b) => {
    const orderDiff = (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9);
    if (orderDiff !== 0) return orderDiff;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

function createReadonlyStore(env) {
  const gatewayBase = String(env.ASSESSMENT_GATEWAY_BASE || '').trim();
  const gatewaySecret = String(env.ASSESSMENT_GATEWAY_SECRET || '').trim();
  const cloudEnv = String(env.CLOUDBASE_ENV || '').trim();
  const cloudSecretId = String(env.CLOUDBASE_SECRET_ID || '').trim();
  const cloudSecretKey = String(env.CLOUDBASE_SECRET_KEY || '').trim();
  const cloudToken = String(env.CLOUDBASE_SESSION_TOKEN || '').trim();

  if (gatewayBase && gatewaySecret) return createGatewayStore({ baseUrl: gatewayBase, secret: gatewaySecret });
  if (cloudEnv && cloudSecretId && cloudSecretKey) {
    return createCloudbaseStore({
      env: cloudEnv,
      secretId: cloudSecretId,
      secretKey: cloudSecretKey,
      sessionToken: cloudToken,
      includeTestData: false
    });
  }
  throw new Error('STORE_NOT_CONFIGURED');
}

async function main() {
  const envArg = process.argv[2];
  const env = envArg ? { ...process.env, ...parseEnvFile(envArg) } : process.env;
  const adminPhones = String(env.WEB_ADMIN_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const managerPhones = String(env.WEB_MANAGER_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const store = createReadonlyStore(env);
  try {
    const actors = await buildActorMap({ store, adminPhones, managerPhones });
    console.log('ACTOR_MAP_JSON=' + JSON.stringify(actors));
  } finally {
    await store.close();
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error('导出员工映射失败：' + (err?.message === 'STORE_NOT_CONFIGURED' ? '未配置数据网关或 CloudBase' : '存储查询异常'));
    process.exitCode = 1;
  });
}
