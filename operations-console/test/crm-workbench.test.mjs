import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CRM_BASE_TITLE, CRM_MENU_LABEL, CRM_NEXT_PRESETS, CRM_POOL_ENTRY_LABEL, CRM_TODAY_FILTERS,
  CRM_WECOM_TITLE, CRM_WORKBENCH_TABS, buildTodayTodo, documentTitleForRoute, filterTodayTodo,
  formatLocalInput, matchesLeadSearch, nextFollowupPresetValue, overdueReasonLabel,
  ownerFirstFollowupRate, pickNextLeadId, queryClosedLeads, queryMineLeads, resolveCrmTab, resolveCrmTodayFilter,
  sortOwnerStats
} from '../web/src/lib/crm-workbench.ts';
import { resolveAppRoute } from '../web/src/lib/routes.ts';

/**
 * 客户 CRM 系统 P1：统一命名、一级三栏平铺（今日待办 / 我的客户 / 客户公海）、旧深链兼容、
 * 今日待办去重排序与快捷筛选、我的客户搜索筛选排序、快捷下次跟进时间与团队管理排序纯函数；
 * 页面源码契约防止回退到 P0 的公海内部入口夹层。
 */

test('CRM P1 命名契约：一级菜单「客户 CRM 系统」、企微展示「28度客户CRM」、公海为一级三栏之一', () => {
  assert.equal(CRM_MENU_LABEL, '客户 CRM 系统');
  assert.equal(CRM_WECOM_TITLE, '28度客户CRM');
  assert.equal(CRM_POOL_ENTRY_LABEL, '客户公海');
  assert.equal(CRM_BASE_TITLE, '28° 活水泳训 · 管理中枢');
});

test('CRM P1 一级三栏平铺：今日待办 / 我的客户 / 客户公海（不再有逾期独立 Tab 或内部入口）', () => {
  assert.deepEqual(CRM_WORKBENCH_TABS.map((item) => item.key), ['today', 'mine', 'pool']);
  assert.deepEqual(CRM_WORKBENCH_TABS.map((item) => item.label), ['今日待办', '我的客户', '客户公海']);
  assert.deepEqual(CRM_TODAY_FILTERS.map((item) => item.key), ['all', 'overdue', 'appt', 'nofirst', 'week']);
  assert.deepEqual(CRM_TODAY_FILTERS.map((item) => item.label), ['全部', '逾期优先', '今日预约', '24h 未首跟', '未来 7 天到店']);
  assert.equal(overdueReasonLabel('system_no_first_followup_24h'), '24 小时内未首跟');
  assert.equal(overdueReasonLabel('system_no_followup_7d'), '连续 7 天未跟进');
  assert.equal(overdueReasonLabel(''), '逾期未跟进');
  assert.equal(overdueReasonLabel(undefined), '逾期未跟进');
});

test('CRM P1 旧深链 100% 兼容：crmTab=today|overdue|mine|pool 与 Hash 深链；overdue 落今日待办并选中逾期优先；未知值回落今日待办', () => {
  // 默认（无 query / 未知 query / 空值）一律今日待办 + 全部
  assert.equal(resolveCrmTab('', ''), 'today');
  assert.equal(resolveCrmTab('?', ''), 'today');
  assert.equal(resolveCrmTab('?crmTab=', ''), 'today');
  assert.equal(resolveCrmTab('?crmTab=unknown', ''), 'today');
  assert.equal(resolveCrmTab('?crmTab=today', ''), 'today');
  assert.equal(resolveCrmTodayFilter('?crmTab=unknown', ''), 'all');
  assert.equal(resolveCrmTodayFilter('?crmTab=today', ''), 'all');
  // 旧 ?crmTab=overdue → 今日待办 + 自动选中「逾期优先」
  assert.equal(resolveCrmTab('?crmTab=overdue', ''), 'today');
  assert.equal(resolveCrmTodayFilter('?crmTab=overdue', ''), 'overdue');
  assert.equal(resolveCrmTab('', '#/crm-pool?crmTab=overdue&x=1'), 'today');
  assert.equal(resolveCrmTodayFilter('', '#/crm-pool?crmTab=overdue&x=1'), 'overdue');
  // 物理路径查询串 / Hash 深链
  assert.equal(resolveCrmTab('?crmTab=pool', ''), 'pool');
  assert.equal(resolveCrmTab('?crmTab=mine', ''), 'mine');
  assert.equal(resolveCrmTab('?foo=1&crmTab=POOL', ''), 'pool');
  assert.equal(resolveCrmTab('', '#/crm-pool?crmTab=pool'), 'pool');
  assert.equal(resolveCrmTab('', '#/crm-pool?crmTab=mine&x=1'), 'mine');
  assert.equal(resolveCrmTab('', '#/crm-pool'), 'today');
  // 查询串优先于 hash 查询串
  assert.equal(resolveCrmTab('?crmTab=mine', '#/crm-pool?crmTab=pool'), 'mine');
  assert.equal(resolveCrmTodayFilter('?crmTab=mine', '#/crm-pool?crmTab=overdue'), 'all');
  assert.equal(resolveCrmTodayFilter('?crmTab=overdue', '#/crm-pool?crmTab=pool'), 'overdue');
  // 路由解析保持 CRM 旧物理路径 / 尾斜杠 / Hash 深链指向同一 /crm-pool
  assert.equal(resolveAppRoute({ pathname: '/assessment/crm-pool', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/crm-pool/', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/', hash: '#/crm-pool?crmTab=pool' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/crm-pool', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment//crm-pool///', hash: '' }), '/crm-pool');
});

test('CRM P1 企微展示标题：CRM 路由文档标题为「28度客户CRM」，离开 CRM 恢复经营中枢原标题', () => {
  assert.equal(documentTitleForRoute('/crm-pool'), '28度客户CRM');
  assert.equal(documentTitleForRoute('/crm-pool/'), '28度客户CRM');
  assert.equal(documentTitleForRoute('/'), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute('/performance'), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute('/marketing'), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute(''), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute('/crm-pool-other'), CRM_BASE_TITLE);
});

/* ------------------------------ 今日待办去重、排序与快捷筛选 ------------------------------ */

function todoLead(over = {}) {
  return {
    id: 'L', pool_status: 'claimed', overdue: false, overdue_kind: '',
    claimed_at: '2026-12-30T02:00:00.000Z', next_followup_at: null, appointment_at: null,
    ...over
  };
}

test('CRM P1 今日待办：合并逾期/今日待跟/今日预约/未来 7 天预约并按客户 id 去重，排序逾期→今日预约→今日待跟→未来 7 天', () => {
  const today = '2026-12-31';
  const leads = [
    todoLead({ id: 'future-early', appointment_at: '2027-01-02T02:00:00.000Z' }),
    todoLead({ id: 'future-late', appointment_at: '2027-01-07T02:00:00.000Z' }),
    todoLead({ id: 'future-outside', appointment_at: '2027-01-09T02:00:00.000Z' }),
    todoLead({ id: 'today-followup', next_followup_at: '2026-12-31T09:00:00.000Z' }),
    todoLead({ id: 'today-appt', appointment_at: '2026-12-31T06:30:00.000Z' }),
    todoLead({ id: 'overdue-late', overdue: true, overdue_kind: 'system_no_followup_7d', claimed_at: '2026-12-29T02:00:00.000Z' }),
    todoLead({ id: 'overdue-early', overdue: true, overdue_kind: 'system_no_first_followup_24h', claimed_at: '2026-12-28T02:00:00.000Z' }),
    todoLead({ id: 'both-overdue-appt', overdue: true, overdue_kind: 'system_no_first_followup_24h', claimed_at: '2026-12-30T02:00:00.000Z', appointment_at: '2026-12-31T01:00:00.000Z' }),
    todoLead({ id: 'plain', next_followup_at: '2027-01-10T02:00:00.000Z' }),
    todoLead({ id: 'converted', pool_status: 'converted', overdue: true, claimed_at: '2026-12-01T02:00:00.000Z' }),
    todoLead({ id: 'dup', overdue: true, claimed_at: '2026-12-27T02:00:00.000Z' }),
    todoLead({ id: 'dup', overdue: true, claimed_at: '2026-12-27T02:00:00.000Z' })
  ];
  const todo = buildTodayTodo(leads, {
    today,
    todayFollowupIds: ['today-followup'],
    todayAppointmentIds: ['today-appt']
  });
  assert.deepEqual(todo.list.map((lead) => lead.id), [
    'dup', 'overdue-early', 'overdue-late', 'both-overdue-appt',
    'today-appt', 'today-followup',
    'future-early', 'future-late'
  ]);
  assert.equal(todo.counts.all, 8);
  assert.equal(todo.counts.overdue, 4);
  assert.equal(todo.counts.appt, 2); // today-appt + both-overdue-appt 今日预约？
  assert.equal(todo.counts.nofirst, 2); // overdue-early + both-overdue-appt
  assert.equal(todo.counts.week, 4); // today-appt + both-overdue-appt + future-early + future-late
  // 去重后全部 id 唯一
  assert.equal(new Set(todo.list.map((lead) => lead.id)).size, todo.list.length);
  // 快捷筛选胶囊
  assert.deepEqual(filterTodayTodo(todo, 'all').map((lead) => lead.id), todo.list.map((lead) => lead.id));
  assert.deepEqual(filterTodayTodo(todo, 'overdue').map((lead) => lead.id), ['dup', 'overdue-early', 'overdue-late', 'both-overdue-appt']);
  assert.deepEqual(filterTodayTodo(todo, 'appt').map((lead) => lead.id), ['both-overdue-appt', 'today-appt']);
  assert.deepEqual(filterTodayTodo(todo, 'nofirst').map((lead) => lead.id), ['overdue-early', 'both-overdue-appt']);
  assert.deepEqual(filterTodayTodo(todo, 'week').map((lead) => lead.id), ['both-overdue-appt', 'today-appt', 'future-early', 'future-late']);
});

test('CRM P1 今日待办：无任何命中时为空，空在库/无逾期计数为 0（绝不报假 0 也绝不伪造）', () => {
  const todo = buildTodayTodo([
    todoLead({ id: 'plain', next_followup_at: '2027-01-10T02:00:00.000Z' })
  ], { today: '2026-12-31', todayFollowupIds: [], todayAppointmentIds: [] });
  assert.equal(todo.list.length, 0);
  assert.deepEqual(todo.counts, { all: 0, overdue: 0, appt: 0, nofirst: 0, week: 0 });
});

/* ------------------------------ 我的客户搜索 / 筛选 / 排序 ------------------------------ */

test('CRM P1 我的客户：搜索姓名/手机号或尾号/票型/来源，意向与状态筛选，按下次跟进/最近到店/高意向排序', () => {
  const leads = [
    { id: 'a', pool_status: 'claimed', name: '林女士', phone: '13900020215', phone_masked: '139****0215', source_channel: '排卡课', ticket_types: ['10次游泳卡'], intent_level: 'high', next_followup_at: '2027-01-02T02:00:00.000Z', last_visit_at: '2026-12-20T02:00:00.000Z', appointment_at: null },
    { id: 'b', pool_status: 'claimed', name: '周先生', phone: '13800913412', phone_masked: '138****3412', source_channel: '到店登记', ticket_types: ['儿童单次票'], intent_level: 'medium', next_followup_at: '2026-12-31T08:00:00.000Z', last_visit_at: '2026-12-29T02:00:00.000Z', appointment_at: '2027-01-03T02:00:00.000Z' },
    { id: 'c', pool_status: 'claimed', name: '赵妈妈', phone: '13755100215', phone_masked: '137****0215', source_channel: '线上咨询', ticket_types: ['私教体验课'], intent_level: 'low', next_followup_at: null, last_visit_at: '2026-12-26T02:00:00.000Z', appointment_at: null }
  ];
  // 搜索
  assert.deepEqual(queryMineLeads(leads, { search: '林' }).map((l) => l.id), ['a']);
  assert.deepEqual(queryMineLeads(leads, { search: '0215' }).map((l) => l.id), ['a', 'c']);
  assert.deepEqual(queryMineLeads(leads, { search: '139****0215' }).map((l) => l.id), ['a']);
  assert.deepEqual(queryMineLeads(leads, { search: '私教' }).map((l) => l.id), ['c']);
  assert.deepEqual(queryMineLeads(leads, { search: '到店登记' }).map((l) => l.id), ['b']);
  assert.equal(matchesLeadSearch(leads[1], '13800913412'), true);
  // 意向筛选
  assert.deepEqual(queryMineLeads(leads, { intent: 'high' }).map((l) => l.id), ['a']);
  assert.deepEqual(queryMineLeads(leads, { intent: 'medium' }).map((l) => l.id), ['b']);
  // 待判断意向（intent_level 为空）筛选
  const pendingLead = { id: 'p', pool_status: 'claimed', name: '待判断客', phone_masked: '139****9999', source_channel: '线上咨询', ticket_types: [], intent_level: '', next_followup_at: null, last_visit_at: null, appointment_at: null };
  assert.deepEqual(queryMineLeads([...leads, pendingLead], { intent: 'pending' }).map((l) => l.id), ['p']);
  // 状态筛选：已预约
  assert.deepEqual(queryMineLeads(leads, { status: 'appointment' }).map((l) => l.id), ['b']);
  // 已成交/已停联状态不走「跟进中」列表
  assert.deepEqual(queryMineLeads(leads, { status: 'converted' }), []);
  assert.deepEqual(queryMineLeads(leads, { status: 'invalid_stopped' }), []);
  // 默认排序：下次跟进由近到远，未设置排后
  assert.deepEqual(queryMineLeads(leads).map((l) => l.id), ['b', 'a', 'c']);
  // 最近到店倒序
  assert.deepEqual(queryMineLeads(leads, { sort: 'visit' }).map((l) => l.id), ['b', 'c', 'a']);
  // 高意向优先
  assert.deepEqual(queryMineLeads(leads, { sort: 'intent' }).map((l) => l.id), ['a', 'b', 'c']);

  const closed = [
    { id: 'x', pool_status: 'converted', name: '成交客', phone_masked: '139****0001', source_channel: '排卡课', ticket_types: ['年卡'], intent_level: 'high' },
    { id: 'y', pool_status: 'invalid_stopped', name: '停联客', phone_masked: '139****0002', source_channel: '排卡课', ticket_types: [], intent_level: 'low' }
  ];
  assert.deepEqual(queryClosedLeads(closed, {}).map((l) => l.id), ['x', 'y']);
  assert.deepEqual(queryClosedLeads(closed, { status: 'converted' }).map((l) => l.id), ['x']);
  assert.deepEqual(queryClosedLeads(closed, { status: 'invalid_stopped' }).map((l) => l.id), ['y']);
  assert.deepEqual(queryClosedLeads(closed, { status: 'claimed' }), []);
  assert.deepEqual(queryClosedLeads(closed, { search: '停联' }).map((l) => l.id), ['y']);
});

/* ------------------------------ 快捷下次跟进时间 ------------------------------ */

test('CRM P1 快捷下次跟进时间芯片：今天下午/明天 10:00/3 天后/本周末 生成合法 datetime-local 且均晚于当前', () => {
  assert.deepEqual(CRM_NEXT_PRESETS.map((item) => item.key), ['today_pm', 'tomorrow_10', 'three_days', 'weekend']);
  const now = new Date(2026, 11, 31, 10, 15); // 2026-12-31 周四 10:15 本地时间
  assert.equal(nextFollowupPresetValue('today_pm', now), '2026-12-31T15:00');
  assert.equal(nextFollowupPresetValue('tomorrow_10', now), '2027-01-01T10:00');
  assert.equal(nextFollowupPresetValue('three_days', now), '2027-01-03T10:00');
  assert.equal(nextFollowupPresetValue('weekend', now), '2027-01-02T10:00');
  // 已过 15:00 时「今天下午」顺延到 2 小时后
  const evening = new Date(2026, 11, 31, 16, 40);
  const pm = nextFollowupPresetValue('today_pm', evening);
  assert.equal(pm.slice(0, 10), '2026-12-31');
  assert.ok(pm > formatLocalInput(evening));
  // 周六上午「本周末」取今天 10:00；周六下午顺延到下周
  const satMorning = new Date(2027, 0, 2, 9, 0);
  assert.equal(nextFollowupPresetValue('weekend', satMorning), '2027-01-02T10:00');
  const satAfternoon = new Date(2027, 0, 2, 11, 0);
  assert.equal(nextFollowupPresetValue('weekend', satAfternoon), '2027-01-09T10:00');
});

/* ------------------------------ 团队管理：员工排序 ------------------------------ */

test('CRM P1 团队管理：支持按逾期数 / 24h 首跟率 / 在库数排序（不暴露 owner_id）', () => {
  const owners = [
    { owner_id: 'demo_coach_a', owner_name: '陈教练', claimed_total: 5, first_followup_24h: 2, holding: 4, overdue_total: 1, converted_total: 0 },
    { owner_id: 'demo_coach_b', owner_name: '林教练', claimed_total: 8, first_followup_24h: 1, holding: 2, overdue_total: 3, converted_total: 6 },
    { owner_id: 'demo_coach_c', owner_name: '赵教练', claimed_total: 3, first_followup_24h: 2, holding: 3, overdue_total: 0, converted_total: 0 }
  ];
  assert.equal(ownerFirstFollowupRate(owners[0]), 0.5);
  assert.equal(ownerFirstFollowupRate(owners[1]), 0.125);
  assert.equal(ownerFirstFollowupRate(owners[2]), 2 / 3);
  assert.equal(ownerFirstFollowupRate({ first_followup_24h: 1, holding: 0, converted_total: 0 }), 0);
  assert.deepEqual(sortOwnerStats(owners, 'overdue').map((o) => o.owner_id), ['demo_coach_b', 'demo_coach_a', 'demo_coach_c']);
  assert.deepEqual(sortOwnerStats(owners, 'firstRate').map((o) => o.owner_id), ['demo_coach_c', 'demo_coach_a', 'demo_coach_b']);
  assert.deepEqual(sortOwnerStats(owners, 'holding').map((o) => o.owner_id), ['demo_coach_a', 'demo_coach_c', 'demo_coach_b']);
});

test('CRM P1 保存并下一位：列表 2→1 当前客户已移出仍切到最后 1 位；仅剩当前 1 位返回 null；列表内循环回绕；空列表返回 null', () => {
  // 1) 今日待办只剩 2 位 [A, B]，办完 A 后 A 移出列表 → 剩余 ['B'] 仍应切到 B
  assert.equal(pickNextLeadId(['B'], 'A'), 'B');
  // 2) 仅剩当前客户 1 位 → 已是最后一位
  assert.equal(pickNextLeadId(['A'], 'A'), null);
  // 3) 仍在列表内循环切下一位（含末尾回绕）
  assert.equal(pickNextLeadId(['A', 'B'], 'A'), 'B');
  assert.equal(pickNextLeadId(['A', 'B', 'C'], 'B'), 'C');
  assert.equal(pickNextLeadId(['A', 'B', 'C'], 'C'), 'A');
  // 4) 空列表 / null 当前客户
  assert.equal(pickNextLeadId([], 'A'), null);
  assert.equal(pickNextLeadId([], null), null);
  // 当前客户不在列表且列表为空
  assert.equal(pickNextLeadId([], 'Z'), null);
  // 当前客户未定位（null）时回到列表首位
  assert.equal(pickNextLeadId(['B', 'C'], null), 'B');
  assert.equal(pickNextLeadId(['A'], null), 'A');
});

/* ------------------------------ 源码契约 ------------------------------ */

test('CRM P1 源码契约：一级三栏平铺、删除内部入口/返回按钮、时间轴置顶、手机拇指栏与双栏驾驶舱、隐藏 owner_id', async () => {
  const layout = await readFile(new URL('../web/src/components/AppLayout.tsx', import.meta.url), 'utf8');
  const page = await readFile(new URL('../web/src/pages/CrmPoolPage.tsx', import.meta.url), 'utf8');
  const app = await readFile(new URL('../web/src/App.tsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../web/src/styles/crm-pool.css', import.meta.url), 'utf8');

  assert.match(layout, /label:\s*CRM_MENU_LABEL/);
  assert.match(layout, /shortLabel:\s*'客户'/);
  assert.equal(layout.includes("label: '客户公海'"), false, '一级菜单不得再使用「客户公海」');
  assert.equal(layout.includes("shortLabel: '公海'"), false, '底部导航不得再使用旧简称「公海」');

  assert.match(app, /document\.title = documentTitleForRoute\(route\)/);
  // P1-2：/performance 外层统一 opsUiV1（冻结 iframe 内层不动）
  assert.match(app, /path="\/performance"[\s\S]*?<AppLayout fullBleed opsUiV1><PerformancePage role=\{role\} \/><\/AppLayout>/);
  assert.match(page, /import \{[\s\S]*CRM_MENU_LABEL[\s\S]*\} from '\.\.\/lib\/crm-workbench'/);
  assert.match(page, /title=\{CRM_MENU_LABEL\}/);
  assert.match(page, /CRM_WECOM_TITLE/);
  assert.match(page, /resolveCrmTab\(window\.location\.search, window\.location\.hash\)/);
  assert.match(page, /resolveCrmTodayFilter\(window\.location\.search, window\.location\.hash\)/);
  assert.match(page, /CRM_WORKBENCH_TABS\.map/);
  assert.match(page, /data-testid=\{`crm-tab-\$\{item\.key\}`\}/);
  assert.match(page, /data-testid=\{`crm-filter-\$\{item\.key\}`\}/);
  assert.match(page, /data-testid="crm-timeline"/);
  assert.match(page, /data-testid="crm-thumb-bar"/);
  assert.match(page, /data-testid="crm-cockpit"/);
  assert.match(page, /保存并下一位/);
  // P1 已彻底删除内部入口与返回统一工作台
  assert.equal(page.includes('data-testid="crm-pool-entry"'), false, '「客户公海」内部入口卡片必须删除');
  assert.equal(page.includes('data-testid="crm-pool-back"'), false, '「返回统一工作台」按钮必须删除');
  assert.equal(page.includes('crm-employee-head'), false, '冗余员工身份条必须删除');
  assert.equal(page.includes('crm-strip'), false, '4 张空心统计卡必须删除');
  // 隐藏英文 owner_id：不再渲染 crm-mono 的 owner_id 文本
  assert.equal(page.includes('crm-muted crm-mono">{row.owner_id}'), false, '管理看板不得展示英文 owner_id');
  // 冻结红线：不得触碰 performance/** 目录（源码中不出现 convenience import）
  assert.equal(/from '.*performance\//.test(page), false);
  assert.match(css, /\.crm-tab-count\s*\{/);
  assert.match(css, /\.crm-thumb-bar\s*\{/);
  // 方案 B+：新增/改写样式不得使用 border-left: 3px+ 彩色粗竖条
  assert.equal(/border-left\s*:\s*[3-9]px/.test(css), false, '严禁左侧彩色粗竖条');
});
