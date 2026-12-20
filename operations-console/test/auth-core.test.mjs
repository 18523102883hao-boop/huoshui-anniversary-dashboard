import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePhone, isValidPhone, maskPhone, initialPasswordFor, validateNewPassword,
  hashPassword, verifyPassword, verifyInitialPassword, safeEqualText,
  createLoginLimiter, createSessionStateCache
} from '../src/auth-core.mjs';

test('手机号归一化兼容空格、横线与 +86 前缀', () => {
  assert.equal(normalizePhone('138 0013 8000'), '13800138000');
  assert.equal(normalizePhone('+86 138-0013-8000'), '13800138000');
  assert.equal(normalizePhone('8613800138000'), '13800138000');
  assert.equal(normalizePhone(''), '');
  assert.equal(isValidPhone('13800138000'), true);
  assert.equal(isValidPhone('1380013800'), false);
  assert.equal(isValidPhone('23800138000'), false);
});

test('手机号脱敏只保留前 3 后 4', () => {
  assert.equal(maskPhone('13800138000'), '138****8000');
  assert.equal(maskPhone('123'), '');
  assert.equal(initialPasswordFor('13800138000'), '138000');
});

test('scrypt 哈希含随机盐，可校验且拒绝错误口令', () => {
  const first = hashPassword('abc12345', { pepper: 'p' });
  const second = hashPassword('abc12345', { pepper: 'p' });
  assert.match(first.passwordHash, /^[0-9a-f]{128}$/);
  assert.match(first.passwordSalt, /^[0-9a-f]{32}$/);
  assert.notEqual(first.passwordSalt, second.passwordSalt, '每次都必须使用新的随机盐');
  assert.equal(verifyPassword('abc12345', first, { pepper: 'p' }), true);
  assert.equal(verifyPassword('abc12345', first, { pepper: 'other' }), false);
  assert.equal(verifyPassword('abc12346', first, { pepper: 'p' }), false);
  assert.equal(verifyPassword('', first, { pepper: 'p' }), false);
  assert.equal(verifyPassword('abc12345', { passwordSalt: 'x', passwordHash: 'y' }, { pepper: 'p' }), false);
});

test('初始密码为手机号后 6 位且时间恒定比对', () => {
  assert.equal(verifyInitialPassword('138000', '13800138000'), true);
  assert.equal(verifyInitialPassword('138000', '13900139000'), false);
  assert.equal(verifyInitialPassword('', ''), false);
  assert.equal(safeEqualText('abc', 'abc'), true);
  assert.equal(safeEqualText('abc', 'abcd'), false, '长度不同不得抛异常');
  assert.equal(safeEqualText('', ''), false);
});

test('新密码规则：8~32 位、字母+数字、不得等于手机号后 6 位', () => {
  assert.equal(validateNewPassword('abc12345', { phone: '13800138000' }), 'abc12345');
  assert.throws(() => validateNewPassword('abc1234', { phone: '13800138000' }), /8~32/);
  assert.throws(() => validateNewPassword('a1'.repeat(20), { phone: '13800138000' }), /8~32/);
  assert.throws(() => validateNewPassword('abcdefgh', { phone: '13800138000' }), /英文字母与数字/);
  assert.throws(() => validateNewPassword('12345678', { phone: '13800138000' }), /英文字母与数字/);
  assert.throws(() => validateNewPassword('138000', {}), /8~32/);
});

test('IP 维度 10 分钟 15 次失败后限流，时间窗过后自动恢复', () => {
  let now = 1_700_000_000_000;
  const limiter = createLoginLimiter({ now: () => now });
  for (let i = 0; i < 15; i += 1) limiter.failIp('1.2.3.4');
  assert.equal(limiter.checkIp('1.2.3.4').code, 'RATE_LIMITED');
  assert.equal(limiter.checkIp('5.6.7.8'), null, '不同 IP 互不影响');
  now += 10 * 60 * 1000 + 1;
  assert.equal(limiter.checkIp('1.2.3.4'), null);
});

test('手机号维度 15 分钟 5 次失败锁 15 分钟，登录成功清零', () => {
  let now = 1_700_000_000_000;
  const limiter = createLoginLimiter({ now: () => now });
  for (let i = 0; i < 5; i += 1) limiter.failPhone('13800138000');
  const blocked = limiter.checkPhone('13800138000');
  assert.equal(blocked.code, 'PHONE_LOCKED');
  assert.match(blocked.message, /15 分钟后再试/);
  now += 15 * 60 * 1000 + 1;
  assert.equal(limiter.checkPhone('13800138000'), null, '锁定到期自动解除');

  limiter.failPhone('13900139000');
  limiter.reset('13900139000');
  assert.equal(limiter.checkPhone('13900139000'), null);
});

test('会话状态缓存 30 秒过期并可主动清除', () => {
  let now = 1_000;
  const cache = createSessionStateCache({ ttlMs: 30_000, now: () => now });
  cache.set('u1', { tokenVersion: 1 });
  assert.deepEqual(cache.get('u1'), { tokenVersion: 1 });
  now += 30_001;
  assert.equal(cache.get('u1'), null);
  cache.set('u1', { tokenVersion: 2 });
  cache.clear('u1');
  assert.equal(cache.get('u1'), null);
});
