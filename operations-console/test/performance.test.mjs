import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readdir, readFile } from 'node:fs/promises';
import { performanceSeed } from './support/performance-seed.mjs';
import { readPerformanceSelection, sanitizePerformanceSnapshot } from '../src/performance-core.mjs';
import { createPerformanceUpstream } from '../src/performance-upstream.mjs';
import { parsePerformanceRelative, canRoleAccessPerformanceAsset } from '../src/performance-static.mjs';
import { provisionManagerAccounts, validateManagerManifest } from '../deploy/manager-accounts.mjs';

test('upstream RPC is scope-specific, HTTPS only and rejects mismatches', async () => {
  const calls = [];
  const config = {
    baseUrl: 'https://upstream.invalid', apiKey: 'synthetic-gateway',
    tokens: { director: 'synthetic-director', manager: 'synthetic-manager' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const scope = url.pathname.includes('director') ? 'director' : 'manager';
      return Response.json(performanceSeed({ scope, ...JSON.parse(init.body) }));
    }
  };
  for (const override of [
    { baseUrl: 'http://upstream.invalid' }, { baseUrl: 'https://upstream.invalid/?other=x' },
    { tokens: { director: 'equal', manager: 'equal' } }
  ]) assert.throws(() => createPerformanceUpstream({ ...config, ...override }), { status: 503 });
  const upstream = createPerformanceUpstream(config);
  const manager = await upstream.fetchSnapshot({ scope: 'manager', view: 'month', range: 'week' });
  const director = await upstream.fetchSnapshot({ scope: 'director', view: 'year', range: 'month' });
  assert.equal(manager.policy.december.amount, '160030');
  assert.equal(manager.policy.december.tier, 130);
  assert.equal(director.policy.december.amount, '160020');
  assert.equal(director.policy.december.tier, 140);
  assert.deepEqual(calls.map(({ url, init }) => [url.pathname, init.redirect, init.headers.Authorization, JSON.parse(init.body)]), [
    ['/rest/v1/rpc/assessment_manager_snapshot', 'error', 'Bearer synthetic-manager', { p_view: 'month', p_range: 'week' }],
    ['/rest/v1/rpc/assessment_director_snapshot', 'error', 'Bearer synthetic-director', { p_view: 'year', p_range: 'month' }]
  ]);
  await assert.rejects(upstream.fetchSnapshot({ scope: 'coach' }), { status: 403 });
  const wrong = createPerformanceUpstream({ ...config, fetchImpl: async () => Response.json(director) });
  await assert.rejects(wrong.fetchSnapshot({ scope: 'manager', view: 'month', range: 'month' }), { status: 502 });
  const oversized = createPerformanceUpstream({ ...config, fetchImpl: async () => new Response('x'.repeat(9 * 1024 * 1024)) });
  await assert.rejects(oversized.fetchSnapshot({ scope: 'manager', view: 'month', range: 'month' }), { status: 502 });
});

test('snapshot validates filters and only returns the data fields the original interaction needs', () => {
  assert.deepEqual(readPerformanceSelection(new URLSearchParams('view=month&range=week&scope=director')), { view: 'month', range: 'week' });
  for (const query of ['view=year&range=week', 'range=month&range=week', 'view=day']) {
    assert.throws(() => readPerformanceSelection(new URLSearchParams(query)), { status: 400 });
  }
  const payload = performanceSeed({ scope: 'manager', view: 'month', range: 'month' });
  payload.extra = { shouldNeverPass: true };
  payload.staff[0].extra = { shouldNeverPass: true };
  payload.deals[0].extra = { shouldNeverPass: true };
  const clean = sanitizePerformanceSnapshot(payload, 'manager');
  assert.equal(JSON.stringify(clean).includes('shouldNeverPass'), false);
  payload.deals[0].staff_name = 'synthetic-outside-scope';
  assert.throws(() => sanitizePerformanceSnapshot(payload, 'manager'), { status: 502 });
});

test('every imported asset has one owning role and references are same-origin', async () => {
  const directory = new URL('../performance/', import.meta.url);
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  let pages = 0;
  for (const entry of entries.filter((item) => item.isFile())) {
    const relative = entry.parentPath.slice(decodeURIComponent(directory.pathname).length - 1).replace(/^\//, '');
    const file = relative ? relative + '/' + entry.name : entry.name;
    assert.equal(parsePerformanceRelative('/performance/' + file), file);
    assert.equal(canRoleAccessPerformanceAsset(file, 'coach'), false);
    assert.equal(canRoleAccessPerformanceAsset(file, file.startsWith('boss-mgr/') ? 'manager' : 'admin'), true);
    assert.equal(canRoleAccessPerformanceAsset(file, file.startsWith('boss-mgr/') ? 'admin' : 'manager'), false);
    if (entry.name.endsWith('.html')) {
      const page = await readFile(new URL(file, directory), 'utf8');
      assert.doesNotMatch(page, /\b(?:src|href)="(?:https?:|\/\/)|\bcloud\.js\b|<script\s*>/i);
      pages++;
    }
  }
  assert.equal(pages, 4);
  for (const path of ['../boss.html', '%62oss.html', 'boss-mgr/%2e%2e/boss.html', '.gitignore', 'cloud.js']) {
    assert.equal(parsePerformanceRelative('/performance/' + path), null);
  }
});

test('account migration protects admins and repeats without resetting amended passwords', async () => {
  const phone = (suffix) => '1380000' + suffix.padStart(4, '0');
  const users = new Map([
    ['a', { role: 'admin', isAdmin: true, phone: phone('1') }],
    ['b', { role: 'coach', phone: phone('2') }],
    ['m_miniprogram_admin', { role: 'admin', isAdmin: true, phone: phone('4') }],
    ['p_only', { role: 'parent', phone: phone('5') }]
  ]);
  const auth = new Map([
    ['b', { tokenVersion: 3 }],
    ['m_miniprogram_admin', { tokenVersion: 2, passwordHash: 'existing-hash', passwordSalt: 'existing-salt', isDefaultPassword: false }]
  ]);
  const adapter = {
    usersByPhone: (value) => [...users]
      .filter(([, row]) => row.phone === value)
      .map(([id, row]) => ({ id, role: row.role, isAdmin: row.isAdmin === true, isTestData: row.isTestData === true })),
    transaction: (run) => run({
      getUser: (id) => users.get(id), getAuthState: (id) => auth.get(id),
      putAuth: (id, row) => auth.set(id, row), createUser: (id, row) => users.set(id, row),
      updateUser: (id, row) => users.set(id, { ...users.get(id), ...row })
    })
  };
  const manifest = [
    { operation: 'preserve-admin', id: 'a', phone: phone('1') },
    { operation: 'convert', id: 'b', phone: phone('2') },
    { operation: 'create', id: 'c', phone: phone('3'), name: '合成账号' },
    // 解耦模式：小程序原 isAdmin: true 文档原封不动，仅在 web_console_auth 写入 webRole='manager' 并保留已改密码
    { operation: 'set-web-role', id: 'm_miniprogram_admin', phone: phone('4') },
    // 同手机号仅有 parent 家长文档时，允许独立新建 manager 员工文档且不触碰家长文档
    { operation: 'create', id: 'm_with_parent', phone: phone('5'), name: '同号家长新建经理' }
  ];
  assert.deepEqual(
    await provisionManagerAccounts(manifest, adapter, [phone('1')]),
    { preserved: 1, converted: 1, created: 2, webRoleBound: 1, unchanged: 0 }
  );
  assert.equal(auth.get('b').tokenVersion, 4);
  assert.equal(auth.get('b').webRole, 'manager');
  assert.equal(auth.get('c').isDefaultPassword, true);
  assert.equal(users.get('a').role, 'admin');
  assert.equal(users.get('b').role, 'manager');
  // 验证解耦模式未修改小程序 users 文档且保留自改密码
  assert.equal(users.get('m_miniprogram_admin').role, 'admin');
  assert.equal(users.get('m_miniprogram_admin').isAdmin, true);
  assert.equal(auth.get('m_miniprogram_admin').webRole, 'manager');
  assert.equal(auth.get('m_miniprogram_admin').isDefaultPassword, false);
  assert.equal(auth.get('m_miniprogram_admin').passwordHash, 'existing-hash');
  // 验证同手机号家长文档完全不受影响，且独立新建了 manager 文档
  assert.equal(users.get('p_only').role, 'parent');
  assert.equal(users.get('m_with_parent').role, 'manager');
  assert.equal(auth.get('m_with_parent').webRole, 'manager');

  auth.get('b').isDefaultPassword = false;
  assert.deepEqual(
    await provisionManagerAccounts(manifest, adapter, [phone('1')]),
    { preserved: 1, converted: 0, created: 0, webRoleBound: 0, unchanged: 4 }
  );
  assert.equal(auth.get('b').isDefaultPassword, false);
  // 白名单总监禁止被 convert 或 set-web-role 降级
  await assert.rejects(provisionManagerAccounts([{ ...manifest[0], operation: 'convert' }], adapter, [phone('1')]));
  await assert.rejects(provisionManagerAccounts([{ ...manifest[0], operation: 'set-web-role' }], adapter, [phone('1')]));
  await assert.rejects(provisionManagerAccounts([{ ...manifest[2], id: 'd' }], adapter, [phone('1')]));
  assert.throws(() => validateManagerManifest([{ ...manifest[2], password: 'synthetic' }]));
});

test('upstream performance SQL restores real staff names instead of forcing anonymous code labels', async () => {
  const sql = await readFile(new URL('../deploy/performance-upstream.sql', import.meta.url), 'utf8');
  assert.match(sql, /DROP CONSTRAINT IF EXISTS staff_scope_display_label_check/);
  assert.match(sql, /coalesce\(nullif\(btrim\(s\.name\), ''\),/);
  assert.doesNotMatch(sql, /CHECK \(display_label ~ '\^员工/);
  // deal_rows 必须过滤非正金额占位行
  assert.match(sql, /deal_rows\s+AS\s*\([\s\S]*?d\.amount\s+IS\s+NOT\s+NULL\s+AND\s+d\.amount\s*>\s*0/);
});

test('four-end performance scripts enforce amount > 0 guard, refactored staff modal, tier totals and clean product modal', async () => {
  const desktopFiles = [
    'assets/boss-inline-1.js',
    'boss-mgr/assets/boss-inline-1.js'
  ];
  const mobileFiles = [
    'assets/boss-m.js',
    'boss-mgr/assets/boss-mgr.js'
  ];
  for (const file of [...desktopFiles, ...mobileFiles]) {
    const code = await readFile(new URL(`../performance/${file}`, import.meta.url), 'utf8');
    assert.match(code, /eligibleDeals\s*=\s*deals\.filter\([^\n]*decimal\.parse\(deal\.amount\)\s*>\s*0n/, `${file} 必须校验 eligibleDeals amount > 0n`);
    assert.equal(code.includes('工作量：'), false, `${file} 不得残留 '工作量：' 拼接`);
    assert.match(code, /openTierDetail[\s\S]*?合计目标\s*'/, `${file} openTierDetail 必须处理双部门合计/合计目标`);
    assert.match(code, /class="modal-kpi-grid"/, `${file} openStaffDetail 必须渲染 .modal-kpi-grid`);
    assert.match(code, /class="modal-work-table"/, `${file} openStaffDetail 必须渲染工作量表`);
    assert.match(code, /class="audit-variance-table"/, `${file} renderAudit 必须渲染核验差额轻表`);
  }
  for (const file of desktopFiles) {
    const code = await readFile(new URL(`../performance/${file}`, import.meta.url), 'utf8');
    assert.equal(code.includes('点击按日期倒序'), false, `${file} 不得残留 '点击按日期倒序' 误导文案`);
    assert.match(code, /class="modal-table-scroll"/, `${file} 桌面工作量表应外包 .modal-table-scroll`);
  }
});

test('countdown assets obey strict role whitelist and stay byte-identical between director and manager', async () => {
  for (const name of ['countdown.css', 'countdown.js']) {
    const directorFile = `assets/${name}`;
    const managerFile = `boss-mgr/assets/${name}`;
    assert.equal(parsePerformanceRelative('/performance/' + directorFile), directorFile);
    assert.equal(parsePerformanceRelative('/performance/' + managerFile), managerFile);
    assert.equal(canRoleAccessPerformanceAsset(directorFile, 'admin'), true);
    assert.equal(canRoleAccessPerformanceAsset(directorFile, 'manager'), false);
    assert.equal(canRoleAccessPerformanceAsset(directorFile, 'coach'), false);
    assert.equal(canRoleAccessPerformanceAsset(managerFile, 'manager'), true);
    assert.equal(canRoleAccessPerformanceAsset(managerFile, 'admin'), false);
    assert.equal(canRoleAccessPerformanceAsset(managerFile, 'coach'), false);

    const [directorBuf, managerBuf] = await Promise.all([
      readFile(new URL(`../performance/${directorFile}`, import.meta.url)),
      readFile(new URL(`../performance/${managerFile}`, import.meta.url))
    ]);
    assert.equal(Buffer.compare(directorBuf, managerBuf), 0, `${name} 在总监与经理目录必须字节完全一致`);
  }
});

test('four-end performance stylesheets never use cursor:help', async () => {
  const cssFiles = [
    'assets/boss-style-0.css',
    'assets/boss-m.css',
    'assets/countdown.css',
    'boss-mgr/assets/boss-style-0.css',
    'boss-mgr/assets/boss-m.css',
    'boss-mgr/assets/countdown.css'
  ];
  for (const file of cssFiles) {
    const css = await readFile(new URL(`../performance/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(css, /cursor\s*:\s*help/i, `${file} 不得包含 cursor:help`);
  }
});

test('countdown pure computation is fixed to Asia/Shanghai (UTC+8) across all views, ranges, expiry and urgency tiers', async () => {
  const code = await readFile(new URL('../performance/assets/countdown.js', import.meta.url), 'utf8');
  const sandbox = { module: { exports: {} } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const { computeCountdownState } = sandbox.performanceCountdown;
  assert.equal(typeof computeCountdownState, 'function');

  const monthPeriod = { start: '2026-12-01', end: '2027-01-01' };
  const yearPeriod = { start: '2027-01-01', end: '2028-01-01' };

  // 1. month / month（>7 天 -> u-normal）
  const mMonth = computeCountdownState(Date.parse('2026-12-17T09:20:40+08:00'), {
    view: 'month', range: 'month', period: monthPeriod
  });
  assert.equal(mMonth.label, '距本月收官');
  assert.equal(mMonth.targetMs, Date.parse('2027-01-01T00:00:00+08:00'));
  assert.equal(mMonth.days, 14);
  assert.equal(mMonth.hoursText, '14');
  assert.equal(mMonth.minutesText, '39');
  assert.equal(mMonth.secondsText, '20');
  assert.equal(mMonth.urgency, 'u-normal');
  assert.equal(mMonth.expired, false);

  // 2. month / yesterday 与 month 口径一致
  const mYesterday = computeCountdownState(Date.parse('2026-12-17T09:20:40+08:00'), {
    view: 'month', range: 'yesterday', period: monthPeriod
  });
  assert.equal(mYesterday.label, '距本月收官');
  assert.equal(mYesterday.targetMs, mMonth.targetMs);
  assert.equal(mYesterday.daysText, '14');

  // 3. month / week（2026-12-17 周四 -> 本周日 24:00 = 2026-12-21T00:00:00+08:00，剩余 3 天 -> u-critical）
  const mWeek = computeCountdownState(Date.parse('2026-12-17T09:20:40+08:00'), {
    view: 'month', range: 'week', period: monthPeriod
  });
  assert.equal(mWeek.label, '距本周收官');
  assert.equal(mWeek.targetMs, Date.parse('2026-12-21T00:00:00+08:00'));
  assert.equal(mWeek.days, 3);
  assert.equal(mWeek.hoursText, '14');
  assert.equal(mWeek.minutesText, '39');
  assert.equal(mWeek.secondsText, '20');
  assert.equal(mWeek.urgency, 'u-critical');

  // 3b. week 跨出月末时截断至 period.end（2026-12-29 周二，下周一 2027-01-04 截断到 2027-01-01）
  const mWeekClamped = computeCountdownState(Date.parse('2026-12-29T12:00:00+08:00'), {
    view: 'month', range: 'week', period: monthPeriod
  });
  assert.equal(mWeekClamped.label, '距本周收官');
  assert.equal(mWeekClamped.targetMs, Date.parse('2027-01-01T00:00:00+08:00'));
  assert.equal(mWeekClamped.days, 2);
  assert.equal(mWeekClamped.hoursText, '12');

  // 3c. UTC 与北京时间跨日验证：2026-12-20T16:30:00Z = 北京时间 2026-12-21 00:30（周一）
  const bjRollover = computeCountdownState(Date.parse('2026-12-20T16:30:00Z'), {
    view: 'month', range: 'week', period: monthPeriod
  });
  assert.equal(bjRollover.targetMs, Date.parse('2026-12-28T00:00:00+08:00'));
  assert.equal(bjRollover.days, 6);
  assert.equal(bjRollover.urgency, 'u-urgent');

  // 4. year（开局前与年中）
  const yBefore = computeCountdownState(Date.parse('2026-12-17T09:20:40+08:00'), {
    view: 'year', range: 'month', period: yearPeriod
  });
  assert.equal(yBefore.label, '距 2027 开局');
  assert.equal(yBefore.targetMs, Date.parse('2027-01-01T00:00:00+08:00'));
  assert.equal(yBefore.days, 14);
  assert.equal(yBefore.urgency, 'u-normal');

  const yDuring = computeCountdownState(Date.parse('2027-06-15T12:00:00+08:00'), {
    view: 'year', range: 'month', period: yearPeriod
  });
  assert.equal(yDuring.label, '距全年收官');
  assert.equal(yDuring.targetMs, Date.parse('2028-01-01T00:00:00+08:00'));
  assert.equal(yDuring.days, 199);
  assert.equal(yDuring.hoursText, '12');
  assert.equal(yDuring.urgency, 'u-normal');

  // 5. 超时归零（month / week / year）
  const mExpired = computeCountdownState(Date.parse('2027-01-01T00:00:00+08:00'), {
    view: 'month', range: 'month', period: monthPeriod
  });
  assert.equal(mExpired.label, '本月已收官');
  assert.equal(mExpired.expired, true);
  assert.equal(mExpired.daysText, '0');
  assert.equal(mExpired.hoursText, '00');
  assert.equal(mExpired.minutesText, '00');
  assert.equal(mExpired.secondsText, '00');
  assert.equal(mExpired.urgency, 'u-critical');

  const wExpired = computeCountdownState(Date.parse('2027-01-02T00:00:00+08:00'), {
    view: 'month', range: 'week', period: monthPeriod
  });
  assert.equal(wExpired.label, '本周已收官');
  assert.equal(wExpired.expired, true);
  assert.equal(wExpired.daysText, '0');

  const yExpired = computeCountdownState(Date.parse('2028-01-01T00:00:00+08:00'), {
    view: 'year', range: 'month', period: yearPeriod
  });
  assert.equal(yExpired.label, '本年已收官');
  assert.equal(yExpired.expired, true);
  assert.equal(yExpired.daysText, '0');

  // 6. 三档紧迫感边界（>7 天 u-normal、4-7 天 u-urgent、<=3 天 u-critical）
  assert.equal(
    computeCountdownState(Date.parse('2026-12-23T23:59:59+08:00'), { view: 'month', range: 'month', period: monthPeriod }).urgency,
    'u-normal'
  );
  assert.equal(
    computeCountdownState(Date.parse('2026-12-24T00:00:01+08:00'), { view: 'month', range: 'month', period: monthPeriod }).urgency,
    'u-urgent'
  );
  assert.equal(
    computeCountdownState(Date.parse('2026-12-27T12:00:00+08:00'), { view: 'month', range: 'month', period: monthPeriod }).urgency,
    'u-urgent'
  );
  assert.equal(
    computeCountdownState(Date.parse('2026-12-28T12:00:00+08:00'), { view: 'month', range: 'month', period: monthPeriod }).urgency,
    'u-critical'
  );
});
