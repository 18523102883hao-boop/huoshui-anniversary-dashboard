#!/usr/bin/env node
import { createRequire } from 'node:module';
import { provisionManagerAccounts, validateManagerManifest } from './manager-accounts.mjs';

const require = createRequire(import.meta.url);
const limit = 64 * 1024;

async function readManifest() {
  let size = 0;
  const input = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw new Error();
    input.push(chunk);
  }
  return validateManagerManifest(JSON.parse(Buffer.concat(input).toString('utf8')));
}

async function apply(manifest) {
  const env = process.env;
  if (!env.CLOUDBASE_ENV || !env.CLOUDBASE_SECRET_ID || !env.CLOUDBASE_SECRET_KEY) throw new Error();
  const db = require('@cloudbase/node-sdk').init({
    env: env.CLOUDBASE_ENV, secretId: env.CLOUDBASE_SECRET_ID, secretKey: env.CLOUDBASE_SECRET_KEY,
    ...(env.CLOUDBASE_SESSION_TOKEN ? { sessionToken: env.CLOUDBASE_SESSION_TOKEN } : {})
  }).database();
  const authCollection = 'web_console_auth';
  async function find(tx, collection, id, projection) {
    try {
      const { data } = await tx.collection(collection).doc(id).field(projection).get();
      return Array.isArray(data) ? data[0] ?? null : data ?? null;
    } catch (error) {
      if (['DATABASE_DOCUMENT_NOT_FOUND', -502007, '-502007'].includes(error?.code) ||
          /NOT_EXIST|not exist|ResourceNotFound/i.test(String(error?.code))) return null;
      throw error;
    }
  }
  const _ = db.command;
  const adapter = {
    async usersByPhone(phone) {
      // 仅匹配员工账号，避免同手机号存在 parent 家长文档时误报冲突或触碰家长文档
      const { data } = await db.collection('users')
        .where({ phone, role: _.in(['coach', 'manager', 'admin']) })
        .field({ _id: true, role: true, isAdmin: true, isTestData: true })
        .limit(20)
        .get();
      return (data || []).filter((user) => user && user.isTestData !== true).map((user) => ({
        id: user._id, role: user.role, isAdmin: user.isAdmin === true, isTestData: user.isTestData === true
      }));
    },
    transaction(run) {
      return db.runTransaction((tx) => run({
        getUser: (id) => find(tx, 'users', id, { phone: true, role: true, isAdmin: true, isTestData: true }),
        getAuthState: (id) => find(tx, authCollection, id, {
          phone: true, webRole: true, passwordSalt: true, passwordHash: true, hashAlgo: true,
          isDefaultPassword: true, disabled: true, tokenVersion: true, managerProvisioned: true,
          lastLoginAt: true, passwordUpdatedAt: true, createdAt: true
        }),
        putAuth: (id, row) => tx.collection(authCollection).doc(id).set(row),
        updateUser: (id, row) => tx.collection('users').doc(id).update(row),
        createUser: (id, row) => tx.collection('users').doc(id).set(row)
      }));
    }
  };
  return provisionManagerAccounts(manifest, adapter, (env.WEB_ADMIN_PHONES || '').split(','));
}

try {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['--check', '--apply'].includes(mode)) throw new Error();
  const manifest = await readManifest();
  const result = mode === '--check' ? { validated: manifest.length } : await apply(manifest);
  console.log(JSON.stringify(result));
} catch {
  console.error('账号清单校验或配置失败。检查输入及部署环境后可重试。');
  process.exitCode = 1;
}
