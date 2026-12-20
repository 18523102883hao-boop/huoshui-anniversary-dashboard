import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * 认证纯逻辑（不碰网络、不碰数据库）：
 * 手机号归一化、scrypt 口令哈希、初始密码规则、双维度登录限流。
 * 所有口令相关计算只使用 Node 20 内置 node:crypto，不引入第三方依赖。
 */

/** 归一化为 11 位大陆手机号；无法归一化时返回纯数字串（长度校验交给 isValidPhone） */
export function normalizePhone(value) {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  if (digits.length === 13 && digits.startsWith('86')) return digits.slice(2);
  return digits;
}

export function isValidPhone(value) {
  return /^1[3-9]\d{9}$/.test(normalizePhone(value));
}

/** 138****8000：列表接口只能下发脱敏手机号 */
export function maskPhone(value) {
  const phone = normalizePhone(value);
  if (phone.length < 7) return '';
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

/** 初始密码 = 手机号后 6 位（仅首次登录使用，登录成功后立即落库为随机盐哈希） */
export function initialPasswordFor(phone) {
  const value = normalizePhone(phone);
  return value.length >= 6 ? value.slice(-6) : '';
}

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 32;

/** 新密码规则：8~32 位，必须同时包含英文字母与数字，且不得等于手机号后 6 位 */
export function validateNewPassword(newPassword, { phone = '' } = {}) {
  const value = String(newPassword ?? '');
  if (!value) throw Object.assign(new Error('请填写新密码'), { code: 'INVALID_INPUT', status: 400, field: 'newPassword' });
  if (value.length < PASSWORD_MIN_LENGTH || value.length > PASSWORD_MAX_LENGTH) {
    throw Object.assign(new Error(`新密码长度需为 ${PASSWORD_MIN_LENGTH}~${PASSWORD_MAX_LENGTH} 位`), { code: 'INVALID_INPUT', status: 400, field: 'newPassword' });
  }
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) {
    throw Object.assign(new Error('新密码需同时包含英文字母与数字'), { code: 'INVALID_INPUT', status: 400, field: 'newPassword' });
  }
  if (phone && value === initialPasswordFor(phone)) {
    throw Object.assign(new Error('新密码不能与手机号后 6 位相同'), { code: 'INVALID_INPUT', status: 400, field: 'newPassword' });
  }
  return value;
}

const SCRYPT_OPTIONS = Object.freeze({ N: 16384, r: 8, p: 1 });
const HASH_ALGO = 'scrypt-v1';

/** scrypt 加盐哈希：返回可持久化到 web_console_auth 的字段（绝不写入 users 集合） */
export function hashPassword(password, { salt = randomBytes(16).toString('hex'), pepper = '' } = {}) {
  const passwordSalt = salt;
  const passwordHash = scryptSync(`${String(password)}${pepper}`, passwordSalt, 64, SCRYPT_OPTIONS).toString('hex');
  return { passwordSalt, passwordHash, hashAlgo: HASH_ALGO };
}

/** 时间恒定比对：长度不同直接判否，避免抛错泄露信息 */
export function safeEqualText(left, right) {
  const a = Buffer.from(String(left ?? ''));
  const b = Buffer.from(String(right ?? ''));
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/** 校验口令；auth 记录无哈希时（首次登录）由调用方走初始密码分支 */
export function verifyPassword(password, auth, { pepper = '' } = {}) {
  if (!auth || !auth.passwordSalt || !auth.passwordHash) return false;
  const candidate = scryptSync(`${String(password)}${pepper}`, String(auth.passwordSalt), 64, SCRYPT_OPTIONS).toString('hex');
  return safeEqualText(candidate, auth.passwordHash);
}

export function verifyInitialPassword(password, phone) {
  const initial = initialPasswordFor(phone);
  return Boolean(initial) && safeEqualText(String(password ?? ''), initial);
}

export const LOGIN_LIMITS = Object.freeze({
  ipWindowMs: 10 * 60 * 1000,
  ipMaxFailures: 15,
  phoneWindowMs: 15 * 60 * 1000,
  phoneMaxFailures: 5,
  phoneLockMs: 15 * 60 * 1000
});

/**
 * 双维度登录限流（IP 10 分钟 15 次 / 手机号 15 分钟 5 次锁 15 分钟）。
 * 纯内存实现，进程重启即清零，符合单实例 BFF 的部署形态。
 */
export function createLoginLimiter({ limits = LOGIN_LIMITS, now = () => Date.now() } = {}) {
  const ips = new Map();
  const phones = new Map();

  function sweep(store, windowMs) {
    const current = now();
    if (store.size < 5000) return;
    for (const [key, item] of store) if (current - item.firstAt > windowMs * 2) store.delete(key);
  }

  function checkIp(key) {
    const id = String(key || 'unknown');
    const state = ips.get(id);
    if (!state) return null;
    const current = now();
    if (current - state.firstAt > limits.ipWindowMs) { ips.delete(id); return null; }
    if (state.failures >= limits.ipMaxFailures) {
      return { code: 'RATE_LIMITED', status: 429, message: '登录尝试过于频繁，请 10 分钟后再试', retryAfterMs: state.firstAt + limits.ipWindowMs - current };
    }
    return null;
  }

  function checkPhone(key) {
    const id = normalizePhone(key);
    if (!id) return null;
    const state = phones.get(id);
    if (!state) return null;
    const current = now();
    if (current - state.firstAt > limits.phoneWindowMs) { phones.delete(id); return null; }
    if (state.lockedUntil && state.lockedUntil > current) {
      const minutes = Math.max(1, Math.ceil((state.lockedUntil - current) / 60000));
      return { code: 'PHONE_LOCKED', status: 429, message: `密码错误次数过多，该账号已暂时锁定，请 ${minutes} 分钟后再试`, retryAfterMs: state.lockedUntil - current };
    }
    return null;
  }

  function failIp(key) {
    const id = String(key || 'unknown');
    const current = now();
    sweep(ips, limits.ipWindowMs);
    const state = ips.get(id);
    if (!state || current - state.firstAt > limits.ipWindowMs) { ips.set(id, { failures: 1, firstAt: current }); return; }
    state.failures += 1;
  }

  function failPhone(key) {
    const id = normalizePhone(key);
    if (!id) return;
    const current = now();
    sweep(phones, limits.phoneWindowMs);
    const state = phones.get(id);
    if (!state || current - state.firstAt > limits.phoneWindowMs) {
      phones.set(id, { failures: 1, firstAt: current, lockedUntil: 0 });
      return;
    }
    state.failures += 1;
    if (state.failures >= limits.phoneMaxFailures) state.lockedUntil = current + limits.phoneLockMs;
  }

  function reset(key) {
    const id = normalizePhone(key);
    if (id) phones.delete(id);
  }

  return { checkIp, checkPhone, failIp, failPhone, reset };
}

/** 服务端会话状态短缓存（30 秒），写操作由调用方跳过缓存实时校验 */
export function createSessionStateCache({ ttlMs = 30000, now = () => Date.now(), max = 2000 } = {}) {
  const store = new Map();
  return {
    get(userId) {
      const key = String(userId || '');
      const hit = store.get(key);
      if (!hit) return null;
      if (now() - hit.at > ttlMs) { store.delete(key); return null; }
      return hit.value;
    },
    set(userId, value) {
      const key = String(userId || '');
      if (!key) return;
      if (store.size >= max) store.delete(store.keys().next().value);
      store.set(key, { at: now(), value });
    },
    clear(userId) {
      if (userId == null) store.clear();
      else store.delete(String(userId));
    }
  };
}
