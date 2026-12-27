import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CRM_BASE_TITLE, CRM_MENU_LABEL, CRM_POOL_ENTRY_LABEL, CRM_WECOM_TITLE, CRM_WORKBENCH_TABS,
  documentTitleForRoute, overdueReasonLabel, resolveCrmTab
} from '../web/src/lib/crm-workbench.ts';
import { resolveAppRoute } from '../web/src/lib/routes.ts';

/**
 * 客户 CRM 系统 P0：统一命名、统一工作台默认分区、客户公海内部入口、旧链接兼容与页面源码契约。
 * 纯函数直接导入 web TS 源码（Node 原生类型剥离），页面/布局以源码契约防止命名回退。
 */

test('CRM P0 命名契约：一级菜单「客户 CRM 系统」、企微展示「28度客户CRM」、公海仅作内部入口', () => {
  assert.equal(CRM_MENU_LABEL, '客户 CRM 系统');
  assert.equal(CRM_WECOM_TITLE, '28度客户CRM');
  assert.equal(CRM_POOL_ENTRY_LABEL, '客户公海');
  assert.equal(CRM_BASE_TITLE, '28° 活水泳训 · 管理中枢');
});

test('CRM P0 统一工作台：主分区为今日待跟进 / 逾期 / 我的客户，客户公海不在主分区', () => {
  assert.deepEqual(CRM_WORKBENCH_TABS.map((item) => item.key), ['today', 'overdue', 'mine']);
  assert.deepEqual(CRM_WORKBENCH_TABS.map((item) => item.label), ['今日待跟进', '逾期', '我的客户']);
  assert.equal(CRM_WORKBENCH_TABS.some((item) => String(item.key) === 'pool' || item.label.includes('公海')), false);
  assert.equal(overdueReasonLabel('system_no_first_followup_24h'), '24 小时内未首跟');
  assert.equal(overdueReasonLabel('system_no_followup_7d'), '连续 7 天未跟进');
  assert.equal(overdueReasonLabel(''), '逾期未跟进');
  assert.equal(overdueReasonLabel(undefined), '逾期未跟进');
});

test('CRM P0 默认与旧链接兼容：无参数默认今日待跟进，crmTab 物理查询串与 Hash 深链查询串均生效', () => {
  // 默认（无 query / 未知 query / 空值）一律今日待跟进
  assert.equal(resolveCrmTab('', ''), 'today');
  assert.equal(resolveCrmTab('?', ''), 'today');
  assert.equal(resolveCrmTab('?crmTab=', ''), 'today');
  assert.equal(resolveCrmTab('?crmTab=unknown', ''), 'today');
  assert.equal(resolveCrmTab('?crmTab=today', ''), 'today');
  // 旧链接物理路径查询串
  assert.equal(resolveCrmTab('?crmTab=pool', ''), 'pool');
  assert.equal(resolveCrmTab('?crmTab=mine', ''), 'mine');
  assert.equal(resolveCrmTab('?foo=1&crmTab=POOL', ''), 'pool');
  // HashRouter 旧深链查询串（/assessment/#/crm-pool?crmTab=pool）
  assert.equal(resolveCrmTab('', '#/crm-pool?crmTab=pool'), 'pool');
  assert.equal(resolveCrmTab('', '#/crm-pool?crmTab=mine&x=1'), 'mine');
  assert.equal(resolveCrmTab('', '#/crm-pool'), 'today');
  // 查询串优先于 hash 查询串；新增 overdue 深链同样生效
  assert.equal(resolveCrmTab('?crmTab=mine', '#/crm-pool?crmTab=pool'), 'mine');
  assert.equal(resolveCrmTab('?crmTab=overdue', ''), 'overdue');
  // 路由解析保持 CRM 旧物理路径 / 尾斜杠 / Hash 深链指向同一 /crm-pool
  assert.equal(resolveAppRoute({ pathname: '/assessment/crm-pool', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/crm-pool/', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment/', hash: '#/crm-pool?crmTab=pool' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/crm-pool', hash: '' }), '/crm-pool');
  assert.equal(resolveAppRoute({ pathname: '/assessment//crm-pool///', hash: '' }), '/crm-pool');
});

test('CRM P0 企微展示标题：CRM 路由文档标题为「28度客户CRM」，离开 CRM 恢复经营中枢原标题', () => {
  assert.equal(documentTitleForRoute('/crm-pool'), '28度客户CRM');
  assert.equal(documentTitleForRoute('/crm-pool/'), '28度客户CRM');
  assert.equal(documentTitleForRoute('/'), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute('/performance'), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute('/marketing'), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute(''), CRM_BASE_TITLE);
  assert.equal(documentTitleForRoute('/crm-pool-other'), CRM_BASE_TITLE);
});

test('CRM P0 源码契约：菜单/页面/标题/工作台/内部入口按统一命名接线，无旧「客户公海」一级菜单与旧「今日跟进」分区', async () => {
  const layout = await readFile(new URL('../web/src/components/AppLayout.tsx', import.meta.url), 'utf8');
  const page = await readFile(new URL('../web/src/pages/CrmPoolPage.tsx', import.meta.url), 'utf8');
  const app = await readFile(new URL('../web/src/App.tsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../web/src/styles/crm-pool.css', import.meta.url), 'utf8');

  assert.match(layout, /label:\s*CRM_MENU_LABEL/);
  assert.match(layout, /shortLabel:\s*'客户'/);
  assert.equal(layout.includes("label: '客户公海'"), false, '一级菜单不得再使用「客户公海」');
  assert.equal(layout.includes("shortLabel: '公海'"), false, '底部导航不得再使用旧简称「公海」');

  assert.match(app, /document\.title = documentTitleForRoute\(route\)/);
  assert.match(page, /import \{[\s\S]*CRM_MENU_LABEL[\s\S]*\} from '\.\.\/lib\/crm-workbench'/);
  assert.match(page, /title=\{CRM_MENU_LABEL\}/);
  assert.match(page, /CRM_WECOM_TITLE/);
  assert.equal(page.includes('员工工作台'), false, '视图按钮统一为「统一工作台」');
  assert.match(page, /统一工作台/);
  assert.match(page, /resolveCrmTab\(window\.location\.search, window\.location\.hash\)/);
  assert.match(page, /CRM_WORKBENCH_TABS\.map/);
  assert.match(page, /data-testid="crm-pool-entry"/);
  assert.match(page, /data-testid="crm-overdue-panel"/);
  assert.match(page, /data-testid="crm-pool-back"/);
  assert.match(page, /data-testid="crm-overdue-item"/);
  assert.equal(page.includes("['today', '今日跟进']"), false, '旧「今日跟进」分区名已统一为「今日待跟进」');
  assert.equal(page.includes('aria-label="客户公海分区"'), false, '工作台主分区不再以客户公海命名');
  assert.match(css, /\.crm-pool-entry\s*\{/);
  assert.match(css, /\.crm-tab-count\s*\{/);
});
