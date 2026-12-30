import { request } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoHorizontalOverflow, resetSyntheticState, shot } from './helpers';

/**
 * 客户 CRM 系统 P0 双端回归（全合成数据 mock-server，不连线上）：
 * - 经营中枢一级菜单统一「客户 CRM 系统」，企微展示标题「28度客户CRM」；
 * - 统一工作台默认「今日待跟进」，展示「逾期」「我的客户」，「客户公海」收为内部入口；
 * - 企微入口 /assessment/crm-pool/ 未登录显示登录页，登录后直达统一工作台默认今日待跟进；
 * - 兼容旧链接（物理路径 / 尾斜杠 / Hash 深链 / ?crmTab=pool|mine|today 查询串），权限与领取归属/跟进/退回不变；
 * - 每个用例前经 --allow-reset 测试专用端点重置合成内存夹具，独立运行与合并运行均不依赖用例顺序。
 */

const DESKTOP_ONLY = '桌面端执行一次即可';

// 共享内存 mock-server 夹具隔离：每个用例开始前重置为初始合成种子，消除用例/文件顺序依赖。
test.beforeEach(async ({ request }) => {
  await resetSyntheticState(request);
});

async function apiClient(baseURL: string, phone: string, password: string) {
  const ctx = await request.newContext({ baseURL });
  const login = await ctx.post('/assessment/api/auth/login', { data: { phone, password } });
  expect(login.status(), `API 登录失败 ${phone}`).toBe(200);
  return {
    async get(path: string) { const r = await ctx.get(path); return { status: r.status(), json: await r.json().catch(() => null), text: await r.text() }; },
    async post(path: string, data: unknown = {}) { const r = await ctx.post(path, { data }); return { status: r.status(), json: await r.json().catch(() => null), text: await r.text() }; },
    dispose: () => ctx.dispose()
  };
}

async function ensureBatchImported(baseURL: string) {
  const admin = await apiClient(baseURL, '13800000000', '000000');
  try {
    const fixture = await admin.get('/assessment/api/crm-pool/admin/import/synthetic-fixture');
    expect(fixture.status).toBe(200);
    const commit = await admin.post('/assessment/api/crm-pool/import/commit', { fixtureId: fixture.json.data.batchId, batchId: fixture.json.data.batchId });
    expect(commit.status, commit.text.slice(0, 200)).toBe(200);
  } finally { await admin.dispose(); }
}

/* ============================== 客户 CRM 系统 P0：统一命名 / 统一工作台 / 逾期 / 公海内部入口 / 旧链接 ============================== */

async function submitLoginForm(page: import('@playwright/test').Page, phone: string, password: string) {
  await expect(page.locator('.login-card')).toBeVisible();
  await page.getByLabel('手机号').fill(phone);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.login-card')).toBeHidden({ timeout: 15000 });
  await expect(page.locator('.app-main')).toBeVisible({ timeout: 15000 });
}

async function loginCrmP0Ui(page: import('@playwright/test').Page, phone: string, password: string) {
  await page.goto('/assessment/');
  await submitLoginForm(page, phone, password);
}

/** 为逾期视图准备一位当前在库（claimed）客户，返回对应登录账号 */
async function ensureClaimedLeadForCoach(baseURL: string) {
  const candidates: Array<[string, string]> = [['13800000002', '000002'], ['13800000001', '000001']];
  for (const [phone, password] of candidates) {
    const client = await apiClient(baseURL, phone, password);
    try {
      const boot = await client.get('/assessment/api/crm-pool/bootstrap');
      if (boot.status !== 200) continue;
      const owned = (boot.json.data.myLeads || []).find((lead: { pool_status: string }) => lead.pool_status === 'claimed');
      if (owned) return { phone, password, leadId: String(owned.id) };
      const target = (boot.json.data.pool || []).find((item: { claimable: boolean }) => item.claimable);
      if (!target) continue;
      const claim = await client.post(`/assessment/api/crm-pool/leads/${target.id}/claim`, {});
      if (claim.status === 200) return { phone, password, leadId: String(target.id) };
    } finally { await client.dispose(); }
  }
  throw new Error('无法准备在库客户用于逾期视图回归');
}

/* ============================== 桌面：一级菜单 / 企微标题 / 统一工作台 / 内部入口 ============================== */

test('CRM P0·桌面：一级菜单统一「客户 CRM 系统」、企微标题「28度客户CRM」、统一工作台默认今日待跟进与客户公海内部入口', async ({ page, isMobile }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await loginCrmP0Ui(page, '13800000000', '000000');
  await expect(page.getByTestId('s4-home')).toBeVisible();

  // 1. 一级菜单统一「客户 CRM 系统」，不再出现旧「客户公海」一级菜单
  const labels = (await page.locator('.sidebar-nav .nav-item').allTextContents()).map((item) => item.trim());
  expect(labels).toEqual(['经营首页', '业绩看板', '客户 CRM 系统', '任务盯办', '经理日报', '营销增长', '社媒管理', '电视大屏', '体测总览', '体测中心', '学员名册', '教练团队']);
  await expect(page.locator('.sidebar-nav').getByRole('link', { name: '客户公海', exact: true })).toHaveCount(0);
  const crmLink = page.locator('.sidebar-nav').getByRole('link', { name: '客户 CRM 系统', exact: true });
  await expect(crmLink).toBeVisible();
  await crmLink.click();
  await expect(page).toHaveURL(/\/assessment\/crm-pool\/?$/);
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });

  // 2. 企微展示标题「28度客户CRM」+ 页面一级标题「客户 CRM 系统」+ 统一工作台视图按钮
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('客户 CRM 系统');
  await expect(page.locator('.crm-pool-page .s4-page-header')).toContainText('28度客户CRM');
  await expect(page.getByTestId('crm-switch-employee')).toHaveText('统一工作台');
  await expect(page.getByTestId('crm-switch-admin')).toBeVisible();

  // 3. 默认今日待跟进；主分区仅 今日待跟进 / 逾期 / 我的客户
  const tablist = page.getByRole('tablist', { name: '统一工作台分区' });
  const tabs = tablist.getByRole('tab');
  await expect(tabs).toHaveCount(3);
  expect((await tabs.allInnerTexts()).map((text) => text.replace(/\d+/g, '').replace(/\s+/g, ''))).toEqual(['今日待跟进', '逾期', '我的客户']);
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-today-panel')).toContainText('今日待跟进');
  await expect(page.getByTestId('crm-tab-overdue')).toBeVisible();
  await expect(page.getByTestId('crm-tab-mine')).toBeVisible();
  await expect(page.getByRole('tab', { name: /公海/ })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-desktop-today');

  // 4. 客户公海收为内部入口：工作台内二级入口（非 tab），可进入公海并返回原分区
  const entry = page.getByTestId('crm-pool-entry');
  await expect(entry).toBeVisible();
  await expect(entry).toContainText('客户公海');
  await expect(entry).toContainText('内部入口');
  await expect(entry).not.toHaveAttribute('role', 'tab');

  await page.getByTestId('crm-tab-overdue').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-overdue')).toHaveAttribute('aria-selected', 'true');
  await shot(page, 'crm-p0-desktop-overdue-tab-empty');

  await page.getByTestId('crm-tab-mine').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
  await entry.click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await expect(entry).toHaveAttribute('aria-current', 'page');
  await shot(page, 'crm-p0-desktop-pool-entry');
  await page.getByTestId('crm-pool-back').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();

  await page.getByTestId('crm-tab-today').click();
  await entry.click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await page.getByTestId('crm-pool-back').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();

  // 5. 统一工作台 ↔ 管理看板切换后回到默认今日待跟进
  await page.getByTestId('crm-switch-admin').click();
  await expect(page.getByTestId('crm-admin-panel')).toBeVisible();
  await page.getByTestId('crm-switch-employee').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');

  // 6. 离开 CRM 路由恢复原文档标题
  await page.locator('.sidebar-nav').getByRole('link', { name: '经营首页', exact: true }).click();
  await expect(page.getByTestId('s4-home')).toBeVisible();
  await expect(page).toHaveTitle('28° 活水泳训 · 管理中枢');
});

/* ============================== 双端：旧链接 / 角色权限 / 领取归属、跟进、退回 ============================== */

test('CRM P0·旧链接与权限：默认今日待跟进，?crmTab 物理与 Hash 深链直达内部入口/我的客户，角色权限与领取归属/跟进/退回保持', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  await ensureBatchImported(baseURL || '');
  await loginCrmP0Ui(page, '13800000001', '000001');

  // 匿名与市场部角色仍不可访问 CRM 接口；非 HTML 的匿名校验请求与已登录市场部页面壳保持 401/403（HTML 导航登录页见下方企微入口用例）
  const anon = await request.newContext({ baseURL });
  try {
    expect((await anon.get('/assessment/api/crm-pool/bootstrap')).status()).toBe(401);
    expect((await anon.get('/assessment/crm-pool')).status()).toBe(401);
  } finally { await anon.dispose(); }
  const marketing = await apiClient(baseURL || '', '13800000006', '000006');
  try {
    expect((await marketing.get('/assessment/api/crm-pool/bootstrap')).status).toBe(403);
    expect((await marketing.get('/assessment/api/crm-pool/admin/overview')).status).toBe(403);
    expect((await marketing.get('/assessment/crm-pool')).status).toBe(403);
  } finally { await marketing.dispose(); }

  // 旧链接 1：物理路径 / 尾斜杠 / Hash 深链全部兼容，默认今日待跟进
  for (const path of ['/assessment/crm-pool', '/assessment/crm-pool/', '/assessment/#/crm-pool']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-employee')).toBeVisible();
    await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('crm-today-panel')).toBeVisible();
    await expect(page).toHaveTitle('28度客户CRM');
  }

  // 旧链接 2：?crmTab=pool（物理查询串 / Hash 深链查询串）直达客户公海内部入口
  for (const path of ['/assessment/crm-pool?crmTab=pool', '/assessment/#/crm-pool?crmTab=pool']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
    await expect(page.getByTestId('crm-pool-entry')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('crm-pool-total')).not.toHaveText('0');
    await page.getByTestId('crm-pool-back').click();
    await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  }

  // 旧链接 3：?crmTab=mine / today / 未知值回落今日待跟进
  for (const path of ['/assessment/crm-pool?crmTab=mine', '/assessment/#/crm-pool?crmTab=mine']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-mine-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-tab-mine')).toHaveAttribute('aria-selected', 'true');
  }
  for (const path of ['/assessment/crm-pool?crmTab=today', '/assessment/crm-pool?crmTab=legacy-unknown', '/assessment/#/crm-pool?crmTab=unknown']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-today-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  }

  // 角色权限：一线员工无管理看板切换，管理接口 403
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-employee')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-switch-admin')).toHaveCount(0);
  expect((await page.request.get('/assessment/api/crm-pool/admin/overview')).status()).toBe(403);

  // 领取归属 → 跟进 → 退回公海（经内部入口进入公海，兼容现有数据与流转）
  await page.getByTestId('crm-pool-entry').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  const claimBtn = page.locator('[data-testid="crm-pool-item"] [data-testid="crm-claim-btn"]:not([disabled])').first();
  if (await claimBtn.count()) {
    await claimBtn.click();
    await expect(page.getByTestId('crm-lead-detail')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
    const phone = (await page.getByTestId('crm-lead-phone').innerText()).trim();
    expect(/^1390002\d{4}$/.test(phone)).toBe(true);
    await expect(page.getByTestId('crm-followup-card')).toBeVisible();
    await page.getByTestId('crm-result-connected').click();
    await page.getByTestId('crm-intent-medium').click();
    await page.getByTestId('crm-followup-note').fill('CRM P0 合成回归：内部入口领取后跟进');
    await page.getByTestId('crm-save-followup').click();
    await expect(page.getByTestId('crm-timeline')).toContainText('CRM P0 合成回归：内部入口领取后跟进', { timeout: 10000 });
    await page.getByTestId('crm-return-btn').click();
    await expect(page.getByTestId('crm-sheet-return')).toBeVisible();
    await page.locator('[data-testid="crm-sheet-return"] [data-reason="暂无意向"]').click();
    await page.getByTestId('crm-confirm-return').click();
    await expect(page.getByTestId('crm-sheet-return')).toBeHidden({ timeout: 10000 });
    await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, `crm-p0-${suffix}-after-return`);
  }
});

/* ============================== 双端：逾期 Tab ============================== */

test('CRM P0·逾期视图：默认今日待跟进，逾期 Tab 展示服务端逾期客户与原因，点击可进入详情并返回', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  await ensureBatchImported(baseURL || '');
  const coach = await ensureClaimedLeadForCoach(baseURL || '');
  await page.route('**/api/crm-pool/bootstrap', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    const data = payload?.data;
    if (data && Array.isArray(data.myLeads)) {
      const target = data.myLeads.find((lead: { pool_status: string }) => lead.pool_status === 'claimed');
      if (target) {
        target.overdue = true;
        target.overdue_kind = 'system_no_first_followup_24h';
        data.overdue = { noFirst: 1, noFollowup: 0, total: 1, blocked: true };
        data.overdueLeadIds = [target.id];
      }
    }
    await route.fulfill({ status: response.status(), contentType: 'application/json', body: JSON.stringify(payload) });
  });
  await loginCrmP0Ui(page, coach.phone, coach.password);
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });

  // 默认仍是今日待跟进；逾期提醒条与跳转按钮可见
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-banner')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-count')).toContainText('1');
  await expect(page.getByTestId('crm-tab-overdue-count')).toHaveText('1');
  await expectNoHorizontalOverflow(page);

  await page.getByTestId('crm-overdue-view-btn').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-overdue')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-overdue-item')).toHaveCount(1);
  await expect(page.getByTestId('crm-overdue-item')).toContainText('24 小时内未首跟');
  await expect(page.getByTestId('crm-overdue-panel')).toContainText('逾期未跟进（1）');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-overdue`);

  await page.getByTestId('crm-overdue-item').click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-item')).toHaveCount(1);
});

/* ============================== 手机端：底部导航 / 抽屉 / 默认工作台 / 内部入口 ============================== */

test('CRM P0·手机端：底部导航与抽屉统一「客户 CRM 系统」、默认今日待跟进、内部入口进入公海并返回、无横向溢出', async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await ensureBatchImported(baseURL || '');
  await loginCrmP0Ui(page, '13800000001', '000001');
  // 拆分模式下教练登录后默认落地 CoachMate 体测端（真实 /overview），先进入经营端 CRM 页面再验证 S4 手机导航壳
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });

  // 教练底部导航：客户（不出现旧「公海」）
  const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
  const bottomLabels = (await bottomNav.locator('.mobile-tab').allTextContents()).map((item) => item.trim());
  expect(bottomLabels).toEqual(['客户', '总览', '体测', '更多']);
  await bottomNav.getByRole('link', { name: '客户', exact: true }).click();
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveURL(/\/assessment\/crm-pool\/?$/);

  // 顶栏标题与抽屉菜单统一「客户 CRM 系统」，抽屉无「客户公海」
  await expect(page.locator('.s4-mobile-bar-title')).toHaveText('客户 CRM 系统');
  await page.getByRole('button', { name: '打开导航' }).click();
  await expect(page.locator('.s4-drawer.open')).toBeVisible();
  const drawerLabels = (await page.locator('.s4-drawer-nav .s4-drawer-item').allTextContents()).map((item) => item.replace(/默认$/, '').trim());
  expect(drawerLabels).toEqual(['客户 CRM 系统', '体测总览', '体测中心', '学员名册']);
  await expect(page.locator('.s4-drawer-nav').getByRole('link', { name: '客户公海', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '关闭抽屉' }).click();

  // 默认今日待跟进 + 三 Tab + 内部入口
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('客户 CRM 系统');
  const tabs = page.getByRole('tablist', { name: '统一工作台分区' }).getByRole('tab');
  await expect(tabs).toHaveCount(3);
  expect((await tabs.allInnerTexts()).map((text) => text.replace(/\d+/g, '').replace(/\s+/g, ''))).toEqual(['今日待跟进', '逾期', '我的客户']);
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toContainText('客户公海');
  await expect(page.getByTestId('crm-pool-entry')).toContainText('内部入口');
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-today');

  // 逾期 Tab
  await page.getByTestId('crm-tab-overdue').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-overdue-empty');

  // 内部入口 → 客户公海（脱敏列表）→ 返回统一工作台
  await page.getByTestId('crm-pool-entry').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await expect(page.getByTestId('crm-pool-total')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toHaveAttribute('aria-current', 'page');
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-pool-entry');
  await page.getByTestId('crm-pool-back').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();

  // 我的客户 Tab
  await page.getByTestId('crm-tab-mine').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

/* ============================== 企微入口默认页 / 旧深链未登录 ============================== */

test('CRM P0·企微入口默认页：未登录打开 /assessment/crm-pool/ 展示登录页（非 401 JSON），登录后直达统一工作台默认今日待跟进，企微 UA 壳正常', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  const account = isMobile ? { phone: '13800000001', password: '000001' } : { phone: '13800000000', password: '000000' };

  // 企微内置浏览器 UA + HTML 导航匿名请求入口壳：200 HTML（不是 401 JSON，也不跳转企微报单 OAuth），含 SPA 挂载点与 base，不含任何客户数据
  const wecom = await request.newContext({
    baseURL,
    extraHTTPHeaders: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 wxwork/4.1.30 MicroMessenger/7.0.1 Language/zh'
    }
  });
  try {
    for (const path of ['/assessment/crm-pool/', '/assessment/crm-pool']) {
      const shell = await wecom.get(path);
      expect(shell.status(), `企微 UA 未登录入口壳 ${path}`).toBe(200);
      expect(shell.headers()['content-type'] || '').toContain('text/html');
      expect(shell.headers()['location']).toBeUndefined();
      const html = await shell.text();
      expect(html).toContain('<div id="root">');
      expect(html).toContain('<base href="/assessment/">');
      expect(html).not.toMatch(/139000[12]\d{4}/);
    }
  } finally { await wecom.dispose(); }

  // 浏览器流程：未登录打开企微应用主页候选地址 → 登录页（文档标题 28度客户CRM）→ 登录后停留在 /assessment/crm-pool/ 并默认今日待跟进
  await page.goto('/assessment/crm-pool/');
  await expect(page.locator('.login-card')).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.locator('body')).not.toContainText('AUTH_REQUIRED');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-wecom-entry-login`);
  await submitLoginForm(page, account.phone, account.password);
  await expect(page).toHaveURL(/\/assessment\/crm-pool\/?$/);
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('客户 CRM 系统');
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-wecom-entry-today`);
});

test('CRM P0·旧深链未登录：/assessment/crm-pool/?crmTab=pool 与 /assessment/#/crm-pool?crmTab=mine 登录后保留分区，默认页与权限不变', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  await ensureBatchImported(baseURL || '');

  // 旧物理深链 ?crmTab=pool：未登录先显示登录页，登录后直接进入客户公海内部入口，可返回统一工作台默认今日待跟进
  await page.goto('/assessment/crm-pool/?crmTab=pool');
  await expect(page.locator('.login-card')).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveTitle('28度客户CRM');
  await submitLoginForm(page, '13800000001', '000001');
  await expect(page).toHaveURL(/\/assessment\/crm-pool\/\?crmTab=pool$/);
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-pool-entry')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('crm-pool-total')).toHaveText('325');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-wecom-deeplink-pool`);
  await page.getByTestId('crm-pool-back').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');

  // 退出后打开旧 Hash 深链 ?crmTab=mine：未登录先显示登录页，登录后保留「我的客户」分区
  await page.request.post('/assessment/api/auth/logout');
  await page.goto('/assessment/#/crm-pool?crmTab=mine');
  await expect(page.locator('.login-card')).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveTitle('28度客户CRM');
  await submitLoginForm(page, '13800000001', '000001');
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-tab-mine')).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveTitle('28度客户CRM');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-wecom-deeplink-mine`);
});
