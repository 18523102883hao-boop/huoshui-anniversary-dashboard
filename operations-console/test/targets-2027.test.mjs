import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { sanitizePerformanceSnapshot } from '../src/performance-core.mjs';
import { buildAdvisorFactPack, normalizeSnapshotMeta } from '../src/advisor-core.mjs';
import { buildManagerReportsOverview } from '../src/manager-reports-core.mjs';
import { buildS4Model, buildS4Selection } from '../web/src/lib/s4-model.ts';

// 2027-01 与 2027-02 唯一执行表显式五档（单位：元，绝不使用反算）
const JAN_DIR = Object.freeze({
  sales: ['64000', '71000', '77000', '84000', '90000'],
  coach: ['72000', '78000', '86000', '93000', '100000'],
  market: ['7000', '8000', '9000', '9000', '10000'],
  fitness: ['7000', '8000', '9000', '9000', '10000']
});
const JAN_MGR = Object.freeze({
  sales: ['70000', '76000', '83000', '90000', '97000'],
  coach: ['77000', '85000', '93000', '100000', '108000'],
  market: ['7000', '8000', '9000', '9000', '10000'],
  fitness: ['7000', '8000', '9000', '10000', '10000']
});
const FEB_DIR = Object.freeze({
  sales: ['50000', '55000', '60000', '65000', '70000'],
  coach: ['57000', '63000', '69000', '74000', '80000'],
  market: ['7000', '8000', '9000', '9000', '10000'],
  fitness: ['3000', '4000', '4000', '5000', '5000']
});
const FEB_MGR = Object.freeze({
  sales: ['54000', '59000', '65000', '70000', '76000'],
  coach: ['62000', '68000', '74000', '80000', '86000'],
  market: ['7000', '8000', '9000', '9000', '10000'],
  fitness: ['7000', '8000', '9000', '10000', '10000']
});
const ANNUAL_DIR = Object.freeze({
  sales: ['2571000', '2829000', '3086000', '3343000', '3600000'],
  coach: ['3229000', '3551000', '3874000', '4197000', '4520000'],
  market: ['1000000', '1100000', '1200000', '1300000', '1400000'],
  fitness: ['214000', '236000', '257000', '279000', '300000']
});
const ANNUAL_MGR = Object.freeze({
  sales: ['2770000', '3047000', '3324000', '3600000', '3880000'],
  coach: ['3480000', '3828000', '4176000', '4520000', '4870000'],
  market: ['1000000', '1100000', '1200000', '1300000', '1400000'],
  fitness: ['220000', '242000', '264000', '286000', '300000']
});

function makeSnapshot({ scope = 'director', today = '2027-01-02', monthly = JAN_DIR, managerMonthly = JAN_MGR, annual = ANNUAL_DIR, onlyRoles = null, targetPeriod = today.slice(0, 7) } = {}) {
  const allStaff = [
    { id: 'c1', name: '教练甲', role: 'coach', active: true, is_test: false, exclude_ranking: false },
    { id: 's1', name: '顾问甲', role: 'sales', active: true, is_test: false, exclude_ranking: false }
  ];
  const staff = onlyRoles ? allStaff.filter((s) => onlyRoles.includes(s.role)) : allStaff;
  const pickRoleMap = (map) => (onlyRoles ? Object.fromEntries(onlyRoles.map((r) => [r, map[r]])) : map);
  return {
    scope,
    today,
    staff,
    deals: [
      ...(staff.some((s) => s.role === 'coach') ? [{ dept: '泳训部', staff_name: '教练甲', deal_date: today, product: '私教课', card_type: '', attribute: '新客', amount: '12000.00' }] : []),
      ...(staff.some((s) => s.role === 'sales') ? [{ dept: '会籍部', staff_name: '顾问甲', deal_date: today, product: '年卡', card_type: '年卡', attribute: '新客', amount: '8000.00' }] : [])
    ],
    targets: staff.map((s) => ({ scope: 'person', staff_id: s.id, target_value: '30000.00' })),
    logs: staff.map((s) => ({ staff_name: s.name, log_date: today, metrics: { 电话: 5 } })),
    yesterdayLogs: [],
    meta: { synced_at: `${today}T01:00:00Z`, range_start: `${today.slice(0, 7)}-01`, range_end: today, anomalies: { blank_rows: 0, unknown_staff: [], merged_accounts: [], account_checks: [], daily_variance: [] } },
    policy: {
      december: scope === 'director'
        ? { tier: 140, amount: '160020', baseline: '114300' }
        : { tier: 130, amount: '160030', baseline: '123100' },
      targetPeriod,
      monthlyTargets: pickRoleMap(monthly),
      annualTargets: pickRoleMap(annual),
      ...(scope === 'director' ? {
        managerMonthlyTargets: managerMonthly,
        monthlyTargetsByMonth: { '2027-01': JAN_DIR, '2027-02': FEB_DIR },
        managerMonthlyTargetsByMonth: { '2027-01': JAN_MGR, '2027-02': FEB_MGR }
      } : {}),
      annualPersonalTargets: {},
      workloadMetrics: { coach: ['电话'], sales: ['电话'] },
      reportLive: false,
      reportPending: false
    }
  };
}

test('sanitizePerformanceSnapshot: 2027 显式字段白名单、经理剥离总监引用与非法输入 502', () => {
  const dir = sanitizePerformanceSnapshot(makeSnapshot({ scope: 'director' }), 'director');
  assert.equal(dir.policy.targetPeriod, '2027-01');
  assert.deepEqual(dir.policy.monthlyTargets.sales, JAN_DIR.sales);
  assert.deepEqual(dir.policy.managerMonthlyTargets.sales, JAN_MGR.sales);
  assert.deepEqual(dir.policy.monthlyTargetsByMonth['2027-02'].fitness, FEB_DIR.fitness);
  assert.deepEqual(dir.policy.managerMonthlyTargetsByMonth['2027-02'].fitness, FEB_MGR.fitness);

  const mgrInput = makeSnapshot({ scope: 'manager', monthly: JAN_MGR, annual: ANNUAL_MGR });
  mgrInput.policy.managerMonthlyTargets = JAN_DIR;
  mgrInput.policy.monthlyTargetsByMonth = { '2027-01': JAN_DIR };
  mgrInput.policy.managerMonthlyTargetsByMonth = { '2027-01': JAN_MGR };
  const mgr = sanitizePerformanceSnapshot(mgrInput, 'manager');
  assert.deepEqual(mgr.policy.managerMonthlyTargets, {});
  assert.deepEqual(mgr.policy.monthlyTargetsByMonth, {});
  assert.deepEqual(mgr.policy.managerMonthlyTargetsByMonth, {});

  const badPeriod = makeSnapshot({ targetPeriod: '2026-12' });
  assert.throws(() => sanitizePerformanceSnapshot(badPeriod, 'director'), { status: 502 });

  const badLen = makeSnapshot();
  badLen.policy.monthlyTargets = { ...badLen.policy.monthlyTargets, sales: ['100', '200'] };
  assert.throws(() => sanitizePerformanceSnapshot(badLen, 'director'), { status: 502 });

  const badMonthKey = makeSnapshot();
  badMonthKey.policy.managerMonthlyTargetsByMonth = { '2026-12': JAN_MGR };
  assert.throws(() => sanitizePerformanceSnapshot(badMonthKey, 'director'), { status: 502 });
});

test('s4-model: 2027-01/02 双角色显式五档（严禁反算）、yearLabel 修复与跨月 fail-closed', () => {
  // 2027-01 总监：110% 合计 = 78,000 + 71,000 = 149,000（反算会是 149,600）
  const dirJan = buildS4Model(makeSnapshot({ scope: 'director', today: '2027-01-02' }), 'month', 'month');
  assert.equal(dirJan.yearLabel, '2027 全年');
  assert.equal(dirJan.yearStart, '2027-01-01');
  const dirTotalRows = dirJan.tierGroups.find((g) => g.total).rows;
  assert.deepEqual(dirTotalRows.map((r) => dirJan.decimal.text(r.target)), ['136,000', '149,000', '163,000', '177,000', '190,000']);

  // 2027-01 经理（含切「全部」）：110% 合计 = 85,000 + 76,000 = 161,000（反算会是 161,700）
  const mgrJan = buildS4Model(makeSnapshot({ scope: 'manager', today: '2027-01-02', monthly: JAN_MGR, annual: ANNUAL_MGR }), 'month', 'month');
  const mgrAll = buildS4Selection(mgrJan, { role: 'manager', isManager: true, department: 'huiji' }, 'all');
  assert.equal(mgrAll.tierLabel, '全部合计');
  assert.deepEqual(mgrAll.tierRows.map((r) => mgrJan.decimal.text(r.target)), ['147,000', '161,000', '176,000', '190,000', '205,000']);

  // 2027-02：会籍冲刺 76,000，一二月经理三部冲刺合计 387,000；总监 140% = 经理 130%
  const dirFeb = buildS4Model(makeSnapshot({ scope: 'director', today: '2027-02-02', monthly: FEB_DIR }), 'month', 'month');
  const mgrFeb = buildS4Model(makeSnapshot({ scope: 'manager', today: '2027-02-02', monthly: FEB_MGR, annual: ANNUAL_MGR }), 'month', 'month');
  assert.equal(dirFeb.decimal.text(dirFeb.tierGroups.find((g) => g.name === '会籍部').rows[4].target), '70,000');
  assert.equal(mgrFeb.decimal.text(mgrFeb.tierGroups.find((g) => g.name === '会籍部').rows[3].target), '70,000');
  assert.equal(mgrFeb.decimal.text(mgrFeb.tierGroups.find((g) => g.name === '会籍部').rows[4].target), '76,000');
  assert.equal(dirFeb.decimal.text(dirFeb.tierGroups.find((g) => g.name === '泳训部').rows[4].target), '80,000');
  assert.equal(mgrFeb.decimal.text(mgrFeb.tierGroups.find((g) => g.name === '泳训部').rows[3].target), '80,000');

  // 周区间独立对每档按天数折算（而非从 100% 折算后再乘 110%）
  const mgrJanWeek = buildS4Model(makeSnapshot({ scope: 'manager', today: '2027-01-08', monthly: JAN_MGR, annual: ANNUAL_MGR }), 'month', 'week');
  const weekSales = mgrJanWeek.tierGroups.find((g) => g.name === '会籍部').rows;
  assert.equal(weekSales[1].target, (mgrJanWeek.decimal.parse('76000') * 5n) / 31n);

  // 单部门经理
  const salesOnly = buildS4Model(makeSnapshot({ scope: 'manager', today: '2027-01-02', monthly: JAN_MGR, annual: ANNUAL_MGR, onlyRoles: ['sales'] }), 'month', 'month');
  assert.deepEqual(salesOnly.summaries.map((s) => s.name), ['会籍部']);
  assert.equal(salesOnly.decimal.text(salesOnly.allGoal), '70,000');

  // 2027 全年视图
  const dirYear = buildS4Model(makeSnapshot({ scope: 'director', today: '2027-01-02' }), 'year', 'month');
  assert.equal(dirYear.yearLabel, '2027 全年');
  assert.equal(dirYear.decimal.text(dirYear.tierGroups[0].levels[4].total), '8,120,000'); // 会籍360万 + 泳训452万
  const mgrYear = buildS4Model(makeSnapshot({ scope: 'manager', today: '2027-01-02', monthly: JAN_MGR, annual: ANNUAL_MGR }), 'year', 'month');
  assert.equal(mgrYear.decimal.text(mgrYear.tierGroups[0].levels[3].total), '8,120,000'); // 经理130% = 总监140%
  assert.equal(mgrYear.decimal.text(mgrYear.tierGroups[0].levels[4].total), '8,750,000'); // 会籍388万 + 泳训487万

  // 目标月份失配或缺失时 fail-closed（绝不回落 114,300 / 123,100）
  const mismatch = buildS4Model(makeSnapshot({ scope: 'director', today: '2027-02-02', monthly: JAN_DIR, targetPeriod: '2027-01' }), 'month', 'month');
  assert.equal(mismatch.allGoal, null);
  assert.equal(mismatch.tierGroups.length, 0);
  const missingSel = buildS4Selection(mismatch, { role: 'admin', isAdmin: true }, 'all');
  assert.equal(missingSel.goal, null);
  assert.ok(missingSel.tierRows.every((r) => r.target === null));
});

test('manager-reports-core: 2027 分部门 140% 核对、跨月回溯与缺失 fail-closed', () => {
  const febSnap = makeSnapshot({ scope: 'director', today: '2027-02-02', monthly: FEB_DIR, managerMonthly: FEB_MGR });
  const overview = buildManagerReportsOverview({
    asOfDate: '2027-02-02',
    generatedAt: '2027-02-02T01:00:00Z',
    snapshot: febSnap,
    managerReports: [
      { manager_name: '傅岩珂', dept: '会籍部', report_date: '2027-02-01', self_daily_sales: '0', self_mtd_sales: '0', self_monthly_target: '76000' },
      { manager_name: '冯迪', dept: '泳训部', report_date: '2027-02-01', self_daily_sales: '0', self_mtd_sales: '0', self_monthly_target: '80000' },
      // 跨月回溯到 1 月 31 日：必须精确对照 1 月经理 140%（会籍 97,000）
      { manager_name: '傅岩珂', dept: '会籍部', report_date: '2027-01-31', self_daily_sales: '0', self_mtd_sales: '0', self_monthly_target: '97000' }
    ]
  });
  assert.equal(overview.referenceTargets.period, '2027-02');
  assert.equal(overview.referenceTargets.byDept['会籍部'].locked140, '76,000');
  assert.equal(overview.referenceTargets.byDept['泳训部'].locked140, '86,000');
  assert.equal(overview.referenceTargets.byDept['会籍部'].directorRef140, '70,000');
  const targetBanner = overview.reconciliation.redBanners.find((b) => b.kind === 'target_diff');
  assert.ok(targetBanner);
  assert.equal(targetBanner.managerName, '冯迪');
  assert.equal(targetBanner.diffAmount, '-6,000');

  const noTargets = buildManagerReportsOverview({
    asOfDate: '2027-02-02',
    generatedAt: '2027-02-02T01:00:00Z',
    snapshot: { ...febSnap, policy: { ...febSnap.policy, managerMonthlyTargets: {}, managerMonthlyTargetsByMonth: {} } },
    managerReports: []
  });
  assert.equal(noTargets.referenceTargets, null);
});

test('advisor-core: 2027 显式五档（不反算）、缺失 fail-closed 与 2026-12 兼容', () => {
  const ref2027 = normalizeSnapshotMeta({
    asOfDate: '2027-01-02', generatedAt: '2027-01-02T01:00:00Z', schemaVersion: 'sales28.daily_facts.v2',
    overallStatus: '正常', isGreen: true, managerSyncStatus: 'ok', sourceErrors: []
  });
  const pack = buildAdvisorFactPack(makeSnapshot({ scope: 'director', today: '2027-01-02' }), {
    view: 'month', range: 'month', deptFilter: 'all', periodLabel: '2027-01 月度', deptLabel: '全部', snapshotRef: ref2027
  });
  assert.equal(pack.totals.allGoal, '136,000');
  const totalTier110 = pack.tierGroups.find((g) => g.name === '双部门合计').rows.find((r) => r.tier === 110);
  assert.equal(totalTier110.target, '149,000'); // 显式值，非 136,000*1.1=149,600

  const missingPack = buildAdvisorFactPack(makeSnapshot({ scope: 'director', today: '2027-02-02', monthly: JAN_DIR, targetPeriod: '2027-01' }), {
    view: 'month', range: 'month', deptFilter: 'all', periodLabel: '2027-02 月度', deptLabel: '全部', snapshotRef: ref2027
  });
  assert.equal(missingPack.totals.allGoal, null);
  assert.equal(missingPack.tierGroups.find((g) => g.name === '双部门合计').rows[0].target, null);
});

function createPerfSandbox(snapshot) {
  const elements = new Map();
  const makeEl = (id = '') => ({
    id, textContent: '', innerHTML: '', hidden: false, disabled: false, dataset: {}, valueAsNumber: 0,
    classList: { toggle() {}, add() {}, remove() {} },
    prepended: [],
    addEventListener() {}, prepend(node) { this.prepended.push(node); }, appendChild() {}, replaceChildren() {},
    querySelector: () => makeEl(), querySelectorAll: () => [],
    getAttribute: () => 'true', setAttribute() {}, removeAttribute() {}
  });
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  let domReady = null;
  const monthBtn = makeEl('month-btn');
  const sandbox = {
    Intl, Math, Date, Number, String, Array, Object, Map, Set, BigInt, JSON, RegExp, Error, Promise,
    console,
    document: {
      hidden: false,
      getElementById: getEl,
      querySelector: (sel) => (sel.includes('data-view="month"') ? monthBtn : makeEl()),
      createElement: () => makeEl(),
      addEventListener() {}
    },
    window: {
      addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') domReady = fn; },
      performanceAdapter: {
        escHtml: (v) => String(v ?? ''),
        getSnapshot: async () => snapshot
      },
      performanceCountdown: { mount: () => ({ updateContext() {} }) }
    },
    echarts: { init: () => ({ setOption() {}, resize() {}, off() {}, on() {} }), getInstanceByDom: () => null },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: () => 0,
    setTimeout: () => 0,
    setInterval: () => 0
  };
  return {
    sandbox,
    elements,
    monthBtn,
    triggerReady: async () => {
      if (domReady) domReady();
      await new Promise((r) => setTimeout(r, 20));
    }
  };
}

test('四端旧版业绩看板: 2027-01 显式五档、单部门经理与空年度目标不抛错', async () => {
  const files = [
    ['assets/boss-inline-1.js', makeSnapshot({ scope: 'director', today: '2027-01-02' }), '149,000', '136,000'],
    ['assets/boss-m.js', makeSnapshot({ scope: 'director', today: '2027-01-02' }), '149,000', '136,000'],
    ['boss-mgr/assets/boss-inline-1.js', makeSnapshot({ scope: 'manager', today: '2027-01-02', monthly: JAN_MGR, annual: ANNUAL_MGR }), '161,000', '147,000'],
    ['boss-mgr/assets/boss-mgr.js', makeSnapshot({ scope: 'manager', today: '2027-01-02', monthly: JAN_MGR, annual: ANNUAL_MGR }), '161,000', '147,000']
  ];
  for (const [file, snap, expected110, expected100] of files) {
    const code = await readFile(new URL(`../performance/${file}`, import.meta.url), 'utf8');
    const ctx = createPerfSandbox(snap);
    vm.runInNewContext(code, ctx.sandbox, { filename: file });
    await ctx.triggerReady();
    assert.equal(ctx.elements.get('goal').textContent, expected100, `${file} 100% 基准`);
    assert.equal(ctx.monthBtn.textContent, '2027-01 本月', `${file} 应动态更新月份按钮文案`);
    const prependedText = ctx.elements.get('tierbar').prepended.map((n) => n.textContent).join(' ');
    assert.match(prependedText, /2027-01 显式五档目标/, `${file} 月度标题`);
    // 验证显式 110% 日需而非反算（总监 2027-01 110% = 149,000，实绩 20,000，余 30 天 -> 4,300；反算 149,600 会得 4,320）
    const expectedDaily110 = file.startsWith('boss-mgr/') ? '日需 4,700' : '日需 4,300';
    if (!file.startsWith('boss-mgr/')) {
      assert.ok(ctx.elements.get('tierbar').innerHTML.includes(expectedDaily110), `${file} 110% 合计应使用显式档位而非反算 (${expected110})`);
    } else {
      // 经理会籍 110% = 76,000，实绩 8,000，余 30 天 -> 2,267（反算 77,000 会得 2,300）
      assert.ok(ctx.elements.get('tierbar').innerHTML.includes('日需 2,267'), `${file} 经理会籍 110% 应使用显式档位而非反算`);
    }
    assert.equal(ctx.elements.get('status').dataset.error, 'false', `${file} 无运行时异常`);
    void expected110;
  }

  // 单部门经理（仅会籍部）且年度目标为空时不抛错
  const singleMgr = makeSnapshot({ scope: 'manager', today: '2027-01-02', monthly: JAN_MGR, annual: {}, onlyRoles: ['sales'] });
  const mgrCode = await readFile(new URL('../performance/boss-mgr/assets/boss-inline-1.js', import.meta.url), 'utf8');
  const mgrCtx = createPerfSandbox(singleMgr);
  vm.runInNewContext(mgrCode, mgrCtx.sandbox, { filename: 'boss-mgr-single' });
  await mgrCtx.triggerReady();
  assert.equal(mgrCtx.elements.get('goal').textContent, '70,000');
  assert.equal(mgrCtx.elements.get('status').dataset.error, 'false');
});

test('SQL 迁移静态合规：事务包裹、RLS、REVOKE、不改旧表且无敏感信息泄露', async () => {
  for (const file of ['20270102_targets_source.sql', '20270102_targets_readers.sql', '20270102_targets_readers_rollback.sql']) {
    const content = await readFile(new URL(`../sql/${file}`, import.meta.url), 'utf8');
    assert.match(content, /^BEGIN;/m, `${file} 必须 BEGIN`);
    assert.match(content, /^COMMIT;/m, `${file} 必须 COMMIT`);
    assert.doesNotMatch(content, /ALTER TABLE\s+(?:public\.targets|assessment_private\.annual_targets)/i, `${file} 不得修改旧目标表`);
    assert.doesNotMatch(content, /(?:UPDATE|DELETE FROM|INSERT INTO)\s+(?:public\.targets|assessment_private\.annual_targets)/i, `${file} 不得写入旧目标表`);
    assert.doesNotMatch(content, /\/Users\/|43\.161\.\d+\.\d+|1[3-9]\d{9}/, `${file} 不得包含本机路径/IP/手机号`);
  }
  const sourceSql = await readFile(new URL('../sql/20270102_targets_source.sql', import.meta.url), 'utf8');
  assert.match(sourceSql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sourceSql, /NOTIFY pgrst, 'reload schema'/);
  const readersSql = await readFile(new URL('../sql/20270102_targets_readers.sql', import.meta.url), 'utf8');
  assert.match(readersSql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(readersSql, /monthlyTargetsByMonth/);
  assert.match(readersSql, /managerMonthlyTargetsByMonth/);
  const rollbackSql = await readFile(new URL('../sql/20270102_targets_readers_rollback.sql', import.meta.url), 'utf8');
  assert.match(rollbackSql, /DROP FUNCTION IF EXISTS assessment_private\.target_policy_2027\(text, date\)/);
});
