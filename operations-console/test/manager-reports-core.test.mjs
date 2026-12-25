import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildManagerReportsOverview,
  centsToPlainString,
  classifyTaskScope,
  evaluateTdlFiveGrid,
  formatCentsDisplay,
  isDepositDeal,
  maskPhoneNumbers,
  parseYuanToCents,
  validateOverviewDate
} from '../src/manager-reports-core.mjs';
import { buildSyntheticManagerReportsBundle, SYNTHETIC_DEFAULT_DATE } from './support/manager-reports-mock.mjs';

test('金额引擎：BigInt 整数分精确到元，零浮点误差且无万元缩写', () => {
  assert.equal(parseYuanToCents('172,340'), 17234000n);
  assert.equal(parseYuanToCents('4270.5'), 427050n);
  assert.equal(parseYuanToCents('0.1') + parseYuanToCents('0.2'), 30n);
  assert.equal(parseYuanToCents('-1398.00'), -139800n);
  assert.equal(parseYuanToCents(''), null);
  assert.equal(parseYuanToCents('abc'), null);

  assert.equal(centsToPlainString(17234000n), '172340');
  assert.equal(centsToPlainString(427050n), '4270.5');
  assert.equal(centsToPlainString(1160025n), '11600.25');
  assert.equal(formatCentsDisplay(17234000n), '172,340');
  assert.equal(formatCentsDisplay(-139800n, { signed: true }), '-1,398');
  assert.equal(formatCentsDisplay(139800n, { signed: true }), '+1,398');
  assert.equal(formatCentsDisplay(427050n), '4,270.5');
});

test('日期校验：默认上海今日，拒绝非法日期、未来日期和超近 31 天日期', () => {
  assert.equal(validateOverviewDate(null, '2026-12-21'), '2026-12-21');
  assert.equal(validateOverviewDate('', '2026-12-21'), '2026-12-21');
  assert.equal(validateOverviewDate('2026-12-21', '2026-12-21'), '2026-12-21');
  assert.equal(validateOverviewDate('2026-11-21', '2026-12-21'), '2026-11-21'); // 精确第 31 天闭区间边界

  for (const bad of ['2026-11-20', '2026-12-22', '2026-02-30', '2026/12/21', 'invalid']) {
    assert.throws(() => validateOverviewDate(bad, '2026-12-21'), { status: 400, field: 'date' }, bad);
  }
});

test('脱敏、定金识别与非 28 度任务确定性过滤', () => {
  assert.equal(maskPhoneNumbers('联系 13800001234 或 13900005678'), '联系 [手机号] 或 [手机号]');
  assert.equal(isDepositDeal({ dept: '定金', product: '其他' }), true);
  assert.equal(isDepositDeal({ dept: '会籍部', card_type: '定金' }), true);
  assert.equal(isDepositDeal({ dept: '会籍部', product: '年卡' }), false);

  assert.equal(classifyTaskScope({ visibility: 'director_only', title: '小吃铺选址', sourceTitle: '餐饮' }), 'non_28deg');
  assert.equal(classifyTaskScope({ visibility: 'director_only', title: '28度泳训馆旁小吃铺调研' }), '28deg');
  assert.equal(classifyTaskScope({ visibility: 'team', title: '海外独立站' }), '28deg');
});

test('TDL 五格轻量判定：覆盖绿/黄/红分支且不输出总分或排名字段', () => {
  const missing = evaluateTdlFiveGrid(null, { asOfDate: '2026-12-21' });
  assert.equal(missing.slots.length, 5);
  assert.ok(missing.slots.every((s) => s.status === 'red'));
  assert.equal('score' in missing, false);
  assert.equal('rank' in missing, false);

  const rest = evaluateTdlFiveGrid({
    report_date: '2026-12-20',
    today_work: '1.带领打电话给家长\n2.群发唤醒\n3.辅助谈单',
    tomorrow_plan: '休息',
    item_count: 3
  }, { asOfDate: '2026-12-21' });
  const byKey = Object.fromEntries(rest.slots.map((s) => [s.key, s]));
  assert.equal(byKey.weekly_focus.status, 'yellow');
  assert.equal(byKey.daily_method.status, 'green');
  assert.equal(byKey.daily_summary.status, 'yellow');
  assert.equal(byKey.tomorrow_plan.status, 'red');
  assert.match(byKey.tomorrow_plan.reason, /2026-12-21（今日）/);
  assert.equal(byKey.max_three_items.status, 'green');

  const full = evaluateTdlFiveGrid({
    report_date: '2026-12-20',
    today_work: '本周冲刺缺口，电话跟进家长 5 组，今日成交 2 单复盘转化卡点',
    tomorrow_plan: '对应明日重点陪访 3 位高意向客户并复盘阶段目标',
    item_count: 6
  }, { asOfDate: '2026-12-21' });
  const fullByKey = Object.fromEntries(full.slots.map((s) => [s.key, s]));
  assert.equal(fullByKey.weekly_focus.status, 'green');
  assert.equal(fullByKey.daily_method.status, 'green');
  assert.equal(fullByKey.daily_summary.status, 'green');
  assert.equal(fullByKey.tomorrow_plan.status, 'green');
  assert.equal(fullByKey.max_three_items.status, 'red');

  const handoff = evaluateTdlFiveGrid({
    report_date: '2026-12-20',
    today_work: '联系老客',
    tomorrow_plan: '休息，由教练甲代班衔接',
    item_count: 4
  }, { asOfDate: '2026-12-21' });
  const handoffByKey = Object.fromEntries(handoff.slots.map((s) => [s.key, s]));
  assert.equal(handoffByKey.tomorrow_plan.status, 'yellow');
  assert.equal(handoffByKey.max_three_items.status, 'yellow');
});

test('核心聚合：跨日错位、模板目标差、定金剔除、日历锚定、经理排除一线、零敏感泄露', () => {
  const bundle = buildSyntheticManagerReportsBundle();
  const overview = buildManagerReportsOverview({
    asOfDate: SYNTHETIC_DEFAULT_DATE,
    generatedAt: '2026-12-21T01:00:00.000Z',
    ...bundle
  });

  // 1. 普通定金被剔除出业绩核账，并单列透明统计
  assert.deepEqual(overview.reconciliation.excludedDeposits, { count: 1, totalAmount: '500' });
  assert.equal(overview.reconciliation.unreconciledCount, 3);

  // 2. 140% 目标锁定 172,340（总监参考线 160,020 分列）
  assert.equal(overview.referenceTargets.locked140, '172,340');
  assert.equal(overview.referenceTargets.directorRef140, '160,020');

  // 3. 置顶核账红条：跨日 ±1,398 排在首位，模板目标差合并为 1 条
  const cross = overview.reconciliation.redBanners.find((b) => b.kind === 'cross_day_shift');
  assert.ok(cross);
  assert.equal(cross.diffAmount, '-1,398 / +1,398');
  assert.ok(cross.details.dealClues.some((c) => c.includes('快报 12-19')));
  assert.ok(cross.details.dealClues.some((c) => c.includes('系统 12-18')));
  const targetBanner = overview.reconciliation.redBanners.find((b) => b.kind === 'target_diff');
  assert.ok(targetBanner);
  assert.equal(targetBanner.diffAmount, '-40 / -2,340');
  assert.ok(overview.reconciliation.discrepancyCount >= 5);

  // 4. 三位经理对照：日历锚定今日、一线异常严格排除经理本人与测试员工
  const swim = overview.managers.find((m) => m.dept === '泳训部');
  const sales = overview.managers.find((m) => m.dept === '会籍部');
  const market = overview.managers.find((m) => m.dept === '市场部');
  assert.equal(overview.managers.length, 3);
  assert.ok(market);
  assert.equal(market.managerName, '示例市场经理');
  assert.equal(market.salesReconciled, false);
  assert.equal(swim.salesReconciled, true);
  assert.equal(sales.salesReconciled, true);
  assert.equal(market.selfReportSummary, null);
  assert.equal(market.effort.hoursFilled, false);
  assert.equal(market.effort.saturationFilled, false);
  assert.equal(market.effort.estimatedHours, null);
  assert.equal(market.anchoredPlan.isToday, true);
  assert.deepEqual(market.workTypes3d.map((x) => x.label).sort(), ['内容运营', '所属项目A', '直播', '对接类'].sort());
  assert.equal(market.tdlFiveGrid.slots.length, 5);
  assert.equal(market.topAlertTone, 'ok');
  assert.ok(market.copyablePrompt.includes('日报已收到'));
  assert.ok(overview.reconciliation.redBanners.every((b) => !String(b.headline).includes('市场部') && !String(b.headline).includes('示例市场经理')));
  assert.equal(overview.reconciliation.redBanners.some((b) => b.kind === 'target_diff' && b.managerName.includes('示例市场经理')), false);
  assert.equal(market.primaryBannerId, null);
  assert.equal(swim.anchoredPlan.isToday, true);
  assert.equal(swim.anchoredPlan.anchorLabel, '对应 2026-12-21（今日）计划');
  assert.deepEqual(sales.submission.missingRecent5d, ['2026-12-16', '2026-12-17']);
  assert.equal(market.submission.submittedYesterday, true);
  assert.deepEqual(market.submission.missingRecent5d, ['2026-12-16', '2026-12-17']);
  assert.equal(swim.frontlineAlerts.missedYesterday.includes('周经理'), false);
  assert.equal(swim.frontlineAlerts.missedYesterday.includes('测试员工乙'), false);
  assert.equal(sales.frontlineAlerts.missedYesterday.includes('钱经理'), false);
  assert.ok(swim.frontlineAlerts.highActivityLowSales.some((x) => x.name === '教练乙'));
  assert.ok(sales.frontlineAlerts.highActivityLowSales.some((x) => x.name === '顾问甲' && x.mtdSalesDisplay === '4,270.5'));
  assert.deepEqual(market.frontlineAlerts.missedYesterday, []);
  assert.ok(!JSON.stringify(overview).includes('NaN'));

  // 5. 非 28 度私密任务仅计数，绝不下发明细
  assert.equal(overview.tasks28deg.degraded, false);
  assert.equal(overview.tasks28deg.excludedNon28degCount, 2);
  assert.equal(overview.tasks28deg.counts.overdue, 1);
  assert.equal(overview.tasks28deg.counts.dueToday, 1);
  assert.equal(overview.tasks28deg.counts.pendingReview, 1);
  assert.equal(overview.tasks28deg.counts.urgentDrafts, 1);

  // 6. 严格白名单与二次脱敏检查
  const serialized = JSON.stringify(overview);
  for (const forbidden of [
    'raw_record', 'SHOULD_NEVER_LEAK', 'actor_id', 'secret_actor_001', 'NEVER_EXPOSE',
    'manager_wecom_id', 'wecom_secret_swim_001', '小吃铺', '海外独立站'
  ]) {
    assert.equal(serialized.includes(forbidden), false, `响应体不得泄露 ${forbidden}`);
  }
  assert.doesNotMatch(serialized, /\d{11}/, '响应体不得出现任何 11 位连续明文手机号');
});

test('市场源故障保留旧日报，配置缺失和恢复各自可见', () => {
  const row = { dept: '市场部', manager_name: '示例市场经理', report_date: '2026-12-20',
    today_work: '保留日报', synced_at: '2026-12-20T08:00:00+08:00' };
  const build = (status, through) => buildManagerReportsOverview({
    asOfDate: '2026-12-22', generatedAt: '2026-12-22T10:00:00+08:00', managerReports: [row],
    managerReportSourceHealth: { market: { status, last_success_at: through + 'T08:00:00+08:00', success_through_date: through } }
  });
  for (const status of ['failed_read', 'not_configured']) {
    const result = build(status, '2026-12-20');
    const card = result.managers.find((item) => item.dept === '市场部');
    assert.equal(card.sourceHealth.status, status === 'failed_read' ? 'degraded' : 'not_configured');
    assert.equal(card.latestTodayWork, '保留日报');
    assert.equal(result.freshness.sources.managerReports.status, 'degraded');
  }
  assert.equal(build('ok', '2026-12-20').managers.at(-1).sourceHealth.status, 'stale');
  assert.equal(build('ok', '2026-12-21').managers.at(-1).sourceHealth.status, 'fresh');
});
