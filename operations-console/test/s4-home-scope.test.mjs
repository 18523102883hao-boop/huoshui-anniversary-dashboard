import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceSeed } from './support/performance-seed.mjs';
import {
  buildS4Model, buildS4Selection, departmentOptionsForActor, defaultDepartmentForActor,
  resolveDepartmentFilter
} from '../web/src/lib/s4-model.ts';

/**
 * 模块 1：经营首页部门切换与联动口径（纯函数，Node 原生 TS 类型剥离直接导入）。
 * - 张浩（admin）默认全部，可切会籍/泳训，不含市场；
 * - 经理默认本部，只能再切全部；
 * - 金额/目标/缺口/日需/趋势/排行/昨日对照全部按同一部门筛选联动；
 * - 市场部成交不进入首页任何口径。
 */

const ADMIN = { role: 'admin', isAdmin: true, department: 'general' };
const HUIJI_MANAGER = { role: 'manager', isManager: true, department: 'huiji', departmentLabel: '会籍部' };
const YONGXUN_MANAGER = { role: 'manager', isManager: true, department: 'yongxun', departmentLabel: '泳训部' };

function directorSnapshot() {
  const snap = performanceSeed({ scope: 'director', view: 'month', range: 'month' });
  snap.policy.december = { tier: 140, amount: '160020', baseline: '114300' };
  // 混入市场部成交与非业务部门成交：首页不得统计、不得出现在部门选项
  snap.deals.push({ dept: '市场部', staff_name: '市场部合成', deal_date: '2026-12-16', product: '市场活动', attribute: '新客', amount: '9999.00' });
  snap.deals.push({ dept: '健身部', staff_name: '健身合成', deal_date: '2026-12-16', product: '健身卡', attribute: '新客', amount: '500.00' });
  return snap;
}

function managerSnapshot() {
  const snap = performanceSeed({ scope: 'manager', view: 'month', range: 'month' });
  snap.policy.december = { tier: 130, amount: '160030', baseline: '123100' };
  snap.deals.push({ dept: '定金', staff_name: snap.staff[0].name, deal_date: '2026-12-16', product: '定金', attribute: '新客', amount: '300.00' });
  snap.deals.push({ dept: '市场部', staff_name: '市场部合成', deal_date: '2026-12-16', product: '市场活动', attribute: '新客', amount: '8888.00' });
  return snap;
}

test('部门选项与默认值：张浩全部/会籍/泳训（无市场）；经理默认本部、只能切全部', () => {
  const model = buildS4Model(directorSnapshot(), 'month', 'month');
  const adminOptions = departmentOptionsForActor(model, ADMIN);
  assert.deepEqual(adminOptions, [
    { key: 'all', label: '全部' },
    { key: '泳训部', label: '泳训部' },
    { key: '会籍部', label: '会籍部' }
  ]);
  assert.equal(defaultDepartmentForActor(model, ADMIN), 'all');
  assert.equal(adminOptions.some((item) => item.label.includes('市场')), false, '不含市场部');

  const huijiOptions = departmentOptionsForActor(model, HUIJI_MANAGER);
  assert.deepEqual(huijiOptions, [
    { key: '会籍部', label: '会籍部（本部）' },
    { key: 'all', label: '全部' }
  ]);
  assert.equal(defaultDepartmentForActor(model, HUIJI_MANAGER), '会籍部');
  const yongxunOptions = departmentOptionsForActor(model, YONGXUN_MANAGER);
  assert.deepEqual(yongxunOptions, [
    { key: '泳训部', label: '泳训部（本部）' },
    { key: 'all', label: '全部' }
  ]);
  assert.equal(defaultDepartmentForActor(model, YONGXUN_MANAGER), '泳训部');

  // 非法/越权部门参数（市场部、其他部门、空值）回落角色默认值；经理可显式切到全部
  for (const requested of ['市场部', '健身部', '不存在', '', null, undefined]) {
    assert.equal(resolveDepartmentFilter(model, HUIJI_MANAGER, requested), '会籍部');
    assert.equal(resolveDepartmentFilter(model, ADMIN, requested), 'all');
  }
  assert.equal(resolveDepartmentFilter(model, HUIJI_MANAGER, 'all'), 'all');
  assert.equal(resolveDepartmentFilter(model, ADMIN, '会籍部'), '会籍部');
  assert.equal(resolveDepartmentFilter(model, ADMIN, '泳训部'), '泳训部');
  assert.equal(resolveDepartmentFilter(model, YONGXUN_MANAGER, '会籍部'), '泳训部', '泳训经理不能切到会籍部');
});

test('不含市场：市场部/非业务部门成交不计入金额、部门汇总、趋势、排行与配平', () => {
  const model = buildS4Model(directorSnapshot(), 'month', 'month');
  assert.deepEqual(model.summaries.map((item) => item.name), ['泳训部', '会籍部']);
  // 11,600.25 + 8,300.70；市场部 9,999 与健身部 500 被排除
  assert.equal(model.decimal.text(model.allActual), '19,900.95');
  assert.equal(model.deals.some((deal) => deal.dept === '市场部' || deal.dept === '健身部'), false);
  assert.equal(model.ranking.some((person) => person.name.includes('市场') || person.name.includes('健身')), false);
  assert.equal(model.balance.moneyOk, true);
  assert.equal(model.balance.countOk, true);
  for (const trend of [...model.trendSeries.allDaily, ...model.trendSeries.allCum]) {
    assert.ok(!trend || trend <= 19900.95, '趋势累计不得夹带市场部金额');
  }
});

test('部门切换联动：金额/目标/缺口/日需/趋势/排行/昨日对照同口径切换', () => {
  const model = buildS4Model(directorSnapshot(), 'month', 'month');
  assert.equal(model.summaries.length, 2);
  const huiji = model.summaries.find((item) => item.name === '会籍部');
  const yongxun = model.summaries.find((item) => item.name === '泳训部');
  assert.ok(huiji.goal && huiji.goal > 0n);

  const all = buildS4Selection(model, ADMIN, 'all');
  assert.equal(all.actual, model.allActual);
  assert.equal(all.goal, model.allGoal);
  assert.equal(all.tierLabel, '双部门合计');
  assert.equal(all.ranking.length, 2);
  assert.equal(all.trend.daily, model.trendSeries.allDaily);
  assert.equal(all.yesterday.total, model.yesterdaySummary.total);
  assert.equal(all.gap, all.tierRows.find((row) => row.tier === 100).gap);
  assert.equal(all.daily, all.tierRows.find((row) => row.tier === 100).daily);

  const hj = buildS4Selection(model, ADMIN, '会籍部');
  assert.equal(hj.isAll, false);
  assert.equal(hj.label, '会籍部');
  assert.equal(hj.actual, huiji.actual);
  assert.equal(hj.goal, huiji.goal);
  assert.equal(hj.count, huiji.count);
  assert.equal(hj.completion, Number(huiji.actual) / Number(huiji.goal));
  assert.equal(hj.tierLabel, '会籍部');
  assert.deepEqual(hj.ranking.map((person) => person.dept.name), ['会籍部']);
  assert.equal(hj.ranking.every((person) => person.dept.name === '会籍部'), true, '排行仅本部门');
  assert.equal(hj.trend.daily, model.trendSeries.byDeptDaily['会籍部']);
  assert.equal(hj.trend.cum, model.trendSeries.byDeptCum['会籍部']);
  assert.equal(hj.yesterday.total, model.yesterdaySummary.byDept.get('会籍部').actual);
  assert.equal(hj.yesterday.byDept.size, 1);
  // 100% 档缺口/日需与该部门五档行一致，且不混入全馆合计
  const hjTier100 = hj.tierRows.find((row) => row.tier === 100);
  assert.equal(hjTier100.actual, huiji.actual);
  assert.equal(hjTier100.target, huiji.goal);
  assert.equal(hj.gap, hjTier100.gap);
  assert.equal(hj.daily, hjTier100.daily);
  assert.notEqual(hj.actual, all.actual);
  assert.notEqual(hj.goal, all.goal);
  assert.notEqual(all.trend.daily, model.trendSeries.byDeptDaily['会籍部']);

  const yx = buildS4Selection(model, ADMIN, '泳训部');
  assert.equal(yx.actual, yongxun.actual);
  assert.equal(yx.ranking.every((person) => person.dept.name === '泳训部'), true);
  assert.equal(yx.trend.daily, model.trendSeries.byDeptDaily['泳训部']);
});

test('经理默认本部与切全部：本部=本部门口径，全部=快照可见部门合计（不含市场）', () => {
  const model = buildS4Model(managerSnapshot(), 'month', 'month');
  // 夹具含两部门（与生产经理快照一致：由上游 staff_scope 切片）
  assert.deepEqual(model.summaries.map((item) => item.name), ['泳训部', '会籍部']);
  const huiji = model.summaries.find((item) => item.name === '会籍部');
  const own = buildS4Selection(model, HUIJI_MANAGER, '会籍部');
  assert.equal(own.actual, huiji.actual);
  assert.equal(own.goal, huiji.goal);
  assert.equal(own.ranking.every((person) => person.dept.name === '会籍部'), true);

  const all = buildS4Selection(model, HUIJI_MANAGER, 'all');
  assert.equal(all.isAll, true);
  assert.equal(all.actual, model.allActual);
  assert.equal(all.goal, model.allGoal);
  assert.equal(all.tierLabel, '全部合计');
  assert.equal(all.tierRows.length, 5);
  assert.equal(all.ranking.length, 2);
  // 经理「全部」目标 = 快照可见部门目标之和，且市场部 8,888 不计入
  const expectedGoal = model.summaries.reduce((sum, item) => sum + item.goal, 0n);
  assert.equal(model.allGoal, expectedGoal);
  assert.equal(model.deals.some((deal) => deal.dept === '市场部'), false);
  assert.equal(all.actual, huiji.actual + model.summaries.find((item) => item.name === '泳训部').actual + model.depositTotal);
});

test('年视图：部门切换读取该部门年度五档目标并联动实绩/缺口/日需', () => {
  const snap = performanceSeed({ scope: 'director', view: 'year', range: 'month' });
  const model = buildS4Model(snap, 'year', 'month');
  const huiji = model.summaries.find((item) => item.name === '会籍部');
  const selection = buildS4Selection(model, ADMIN, '会籍部');
  assert.equal(selection.tierRows.length, 5);
  assert.equal(selection.tierRows[0].target, model.decimal.parse(model.policy.annualTargets.sales[0]));
  assert.equal(selection.tierRows.every((row) => row.actual === huiji.actual), true);
  assert.equal(selection.trend.daily.length, 12);
  assert.notEqual(selection.tierRows[0].target, buildS4Selection(model, ADMIN, 'all').tierRows[0].target);
});

test('M12 单部门排行不计定金：合成 300 元定金只进「全部」个人实绩，部门金额/笔数与单部门排行保持一致', () => {
  const baseSnap = directorSnapshot();
  const baseModel = buildS4Model(baseSnap, 'month', 'month');
  const huijiBase = baseModel.summaries.find((item) => item.name === '会籍部');
  const salesName = baseModel.ranking.find((person) => person.dept?.name === '会籍部')?.name;
  assert.ok(salesName, '需要会籍部员工样本');
  const baseSingle = buildS4Selection(baseModel, ADMIN, '会籍部');
  const basePerson = baseSingle.ranking.find((person) => person.name === salesName);
  const baseAllPerson = buildS4Selection(baseModel, ADMIN, 'all').ranking.find((person) => person.name === salesName);
  assert.ok(basePerson && baseAllPerson);
  const baseModelTotal = baseModel.allActual;

  const depositSnap = directorSnapshot();
  depositSnap.deals.push({ dept: '定金', staff_name: salesName, deal_date: '2026-12-17', product: '定金', attribute: '新客', amount: '300.00' });
  const depositModel = buildS4Model(depositSnap, 'month', 'month');
  const huijiAfter = depositModel.summaries.find((item) => item.name === '会籍部');
  const singleAfter = buildS4Selection(depositModel, ADMIN, '会籍部');
  const personAfter = singleAfter.ranking.find((person) => person.name === salesName);
  const allAfterPerson = buildS4Selection(depositModel, ADMIN, 'all').ranking.find((person) => person.name === salesName);

  assert.equal(huijiAfter.actual, huijiBase.actual, '定金不改变部门金额');
  assert.equal(huijiAfter.count, huijiBase.count, '定金不改变部门成交笔数');
  assert.equal(singleAfter.actual, baseSingle.actual, '单部门实绩不含定金');
  assert.equal(singleAfter.count, baseSingle.count, '单部门笔数不含定金');
  assert.ok(personAfter, '单部门排行仍包含该员工');
  assert.equal(personAfter.actual, basePerson.actual, '单部门排行个人金额不含定金');
  assert.equal(personAfter.dealCount, basePerson.dealCount, '单部门排行个人笔数不含定金');
  assert.equal(personAfter.depAmt, 0n, '单部门视角不携带定金');
  assert.equal(allAfterPerson.actual, baseAllPerson.actual + 30000n, '全部视角个人金额计入 300 元定金');
  assert.equal(allAfterPerson.dealCount, baseAllPerson.dealCount + 1, '全部视角个人笔数计入定金单');
  assert.equal(allAfterPerson.depAmt, 30000n);
  assert.equal(depositModel.allActual, baseModelTotal + 30000n, '全部实际额计入定金');
  assert.equal(depositModel.depositTotal, 30000n);
});
