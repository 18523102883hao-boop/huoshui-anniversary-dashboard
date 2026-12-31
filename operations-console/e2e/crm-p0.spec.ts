import { request } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoHorizontalOverflow, resetSyntheticState, shot } from './helpers';

/**
 * 客户 CRM 系统 P1 双端回归（全合成数据 mock-server，不连线上）：
 * - 顶栏瘦身：标题「客户 CRM 系统」+ 仅在测试模式展示「测试模式」徽标 + 在库胶囊 + 刷新 + 「统一工作台 ｜ 团队管理」；
 * - 一级三栏平铺：今日待办 / 我的客户 / 客户公海（无旧「客户公海」内部入口卡片与「返回统一工作台」夹层）；
 * - 旧深链 100% 兼容：?crmTab=today|overdue|mine|pool（物理路径查询串与 Hash 深链）；overdue 落今日待办并自动选中「逾期优先」；
 * - 今日待办按客户去重 + 横滑快捷筛选胶囊；详情时间轴置顶 + 手机底部拇指栏 + 半屏合一 Sheet + 电脑驾驶舱；
 * - 企微入口 /assessment/crm-pool/ 未登录显示登录页，登录后直达今日待办；角色权限与领取/跟进/成交/退回不变。
 */

const DESKTOP_ONLY = '桌面端执行一次即可';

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

function localInput(hoursFromNow: number): string {
  const d = new Date(Date.now() + hoursFromNow * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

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

/* ============================== 桌面：P1 顶栏 / 一级三栏 / 视图切换 ============================== */

test('CRM P1·桌面：顶栏瘦身 + 一级三栏平铺今日待办/我的客户/客户公海 + 统一工作台｜团队管理切换 + 去内部入口夹层', async ({ page, isMobile }) => {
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

  // 2. 顶栏瘦身：标题 + 仅测试模式徽标 + 在库胶囊 + 刷新 + 统一工作台 ｜ 团队管理
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('客户 CRM 系统');
  await expect(page.getByTestId('crm-synthetic-mode-badge')).toHaveText('测试模式');
  await expect(page.getByTestId('crm-top-capacity')).toContainText('在库');
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('0/20');
  await expect(page.getByTestId('crm-refresh-btn')).toHaveAttribute('aria-label', '刷新客户数据');
  await expect(page.getByTestId('crm-switch-employee')).toHaveText('统一工作台');
  await expect(page.getByTestId('crm-switch-admin')).toHaveText('团队管理');
  await expect(page.locator('.crm-scope-switch')).toContainText('统一工作台');
  await expect(page.locator('.crm-scope-switch')).toContainText('｜');
  await expect(page.locator('.crm-scope-switch')).toContainText('团队管理');
  // 已删除冗余身份条、4 张空心统计卡、客户公海内部入口与返回按钮
  await expect(page.locator('.crm-employee-head')).toHaveCount(0);
  await expect(page.locator('.crm-strip')).toHaveCount(0);
  await expect(page.getByTestId('crm-pool-entry')).toHaveCount(0);
  await expect(page.getByTestId('crm-pool-back')).toHaveCount(0);

  // 3. 一级三栏平铺：今日待办 / 我的客户 / 客户公海（均为 role=tab）
  const tablist = page.getByRole('tablist', { name: '客户工作台分区' });
  const tabs = tablist.getByRole('tab');
  await expect(tabs).toHaveCount(3);
  expect((await tabs.allInnerTexts()).map((text) => text.replace(/\d+/g, '').replace(/\s+/g, ''))).toEqual(['今日待办', '我的客户', '客户公海']);
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  // 无在库客户时今日待办给行动化空态（去公海领客户），不再让员工回上方找入口
  await expect(page.getByTestId('crm-empty-go-pool')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-desktop-today');

  await page.getByTestId('crm-tab-mine').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-mine')).toHaveAttribute('aria-selected', 'true');
  await shot(page, 'crm-p0-desktop-mine-empty');

  await page.getByTestId('crm-tab-pool').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-pool')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-pool-total')).toBeVisible();
  await expect(page.locator('.crm-split-placeholder')).toHaveCount(0);
  await expect(page.getByTestId('crm-pool-entry')).toHaveCount(0);
  await shot(page, 'crm-p0-desktop-pool');

  // 4. 统一工作台 ↔ 团队管理切换后回到默认今日待办
  await page.getByTestId('crm-switch-admin').click();
  await expect(page.getByTestId('crm-admin-panel')).toBeVisible();
  await expect(page.getByTestId('crm-admin-owners')).toBeVisible();
  await page.getByTestId('crm-switch-employee').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');

  // 5. 离开 CRM 路由恢复原文档标题
  await page.locator('.sidebar-nav').getByRole('link', { name: '经营首页', exact: true }).click();
  await expect(page.getByTestId('s4-home')).toBeVisible();
  await expect(page).toHaveTitle('28° 活水泳训 · 管理中枢');
});

/* ============================== 双端：旧深链 / 角色权限 / 领取 → 跟进 → 退回 / 成交 ============================== */

test('CRM P1·旧链接与权限：默认今日待办，?crmTab=today|overdue|mine|pool 及 Hash 深链全部兼容，领取→合一跟进→退回/成交闭环保留', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  await ensureBatchImported(baseURL || '');
  await loginCrmP0Ui(page, '13800000001', '000001');

  // 匿名与市场部角色仍不可访问 CRM 接口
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

  // 旧链接 1：物理路径 / 尾斜杠 / Hash 深链全部兼容，默认今日待办 + 全部筛选
  for (const path of ['/assessment/crm-pool', '/assessment/crm-pool/', '/assessment/#/crm-pool']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-employee')).toBeVisible();
    await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('crm-today-panel')).toBeVisible();
    await expect(page.getByTestId('crm-filter-all')).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveTitle('28度客户CRM');
  }

  // 旧链接 2：?crmTab=pool（物理查询串 / Hash 深链查询串）直达一级「客户公海」
  for (const path of ['/assessment/crm-pool?crmTab=pool', '/assessment/#/crm-pool?crmTab=pool']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
    await expect(page.getByTestId('crm-tab-pool')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('crm-pool-total')).not.toHaveText('0');
    await page.getByTestId('crm-tab-today').click();
    await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  }

  // 旧链接 3：?crmTab=mine / today / 未知值回落今日待办
  for (const path of ['/assessment/crm-pool?crmTab=mine', '/assessment/#/crm-pool?crmTab=mine']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-mine-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-tab-mine')).toHaveAttribute('aria-selected', 'true');
  }
  for (const path of ['/assessment/crm-pool?crmTab=today', '/assessment/crm-pool?crmTab=legacy-unknown', '/assessment/#/crm-pool?crmTab=unknown']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-today-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('crm-filter-all')).toHaveAttribute('aria-pressed', 'true');
  }
  // 旧链接 4：?crmTab=overdue 落到「今日待办」并自动选中「逾期优先」筛选胶囊
  for (const path of ['/assessment/crm-pool?crmTab=overdue', '/assessment/#/crm-pool?crmTab=overdue']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-today-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('crm-filter-overdue')).toHaveAttribute('aria-pressed', 'true');
  }

  // 角色权限：一线员工无团队管理切换，管理接口 403
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-employee')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-switch-admin')).toHaveCount(0);
  expect((await page.request.get('/assessment/api/crm-pool/admin/overview')).status()).toBe(403);

  // 领取归属 → 合一表单记录跟进（桌面内联 / 手机半屏 Sheet）→ 退回公海
  await page.getByTestId('crm-tab-pool').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  const claimBtn = page.locator('[data-testid="crm-pool-item"] [data-testid="crm-claim-btn"]:not([disabled])').first();
  await expect(claimBtn).toBeVisible();
  await claimBtn.click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('1/20');
  const phone = (await page.getByTestId('crm-lead-phone').innerText()).trim();
  expect(/^1390002\d{4}$/.test(phone)).toBe(true);

  if (isMobile) {
    await expect(page.getByTestId('crm-thumb-bar')).toBeVisible();
    await page.getByTestId('crm-thumb-followup').click();
    await expect(page.getByTestId('crm-sheet-followup')).toBeVisible();
  }
  await expect(page.getByTestId('crm-followup-card')).toBeVisible();
  await page.getByTestId('crm-result-connected').click();
  await page.getByTestId('crm-intent-medium').click();
  await page.getByTestId('crm-followup-note').fill('CRM P1 合成回归：领取后记录首次跟进');
  await page.getByTestId('crm-followup-next').fill(localInput(2));
  await page.getByTestId('crm-save-followup').click();
  await expect(page.getByTestId('crm-timeline')).toContainText('CRM P1 合成回归：领取后记录首次跟进', { timeout: 10000 });
  if (isMobile) await expect(page.getByTestId('crm-sheet-followup')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p1-${suffix}-after-followup`);

  // 更多 → 退回公海（手机走底部拇指栏「更多」抽屉，电脑走「更多」下拉）
  if (isMobile) {
    await page.getByTestId('crm-thumb-more').click();
    await expect(page.getByTestId('crm-sheet-more')).toBeVisible();
    await expect(page.getByTestId('crm-sheet-more')).toContainText('3 天内公海暂不可领');
    await page.getByTestId('crm-more-return').click();
  } else {
    await page.getByTestId('crm-more-btn').click();
    await page.getByTestId('crm-return-btn').click();
  }
  await expect(page.getByTestId('crm-sheet-return')).toBeVisible();
  await page.locator('[data-testid="crm-sheet-return"] [data-reason="暂无意向"]').click();
  await page.getByTestId('crm-confirm-return').click();
  await expect(page.getByTestId('crm-sheet-return')).toBeHidden({ timeout: 10000 });
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-mine')).toHaveAttribute('aria-selected', 'true');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p1-${suffix}-after-return`);

  // 再领一位 → 合一表单（跟进 + 顺带预约到店）→ 标记成交 → 给出「前往企微业绩上报」入口
  await page.getByTestId('crm-tab-pool').click();
  const claimBtn2 = page.locator('[data-testid="crm-pool-item"] [data-testid="crm-claim-btn"]:not([disabled])').first();
  await expect(claimBtn2).toBeVisible();
  await claimBtn2.click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible({ timeout: 15000 });
  if (isMobile) {
    await page.getByTestId('crm-thumb-appt').click();
    await expect(page.getByTestId('crm-sheet-appt')).toBeVisible();
    await expect(page.getByTestId('crm-followup-with-appt')).toBeChecked();
  }
  await page.getByTestId('crm-result-connected').click();
  await page.getByTestId('crm-followup-note').fill('CRM P1 合成回归：跟进与预约一次保存');
  await page.getByTestId('crm-followup-next').fill(localInput(3));
  if (!isMobile) {
    await page.getByTestId('crm-followup-with-appt').check();
  }
  await page.getByTestId('crm-appointment-time').fill(localInput(27));
  await page.getByTestId('crm-appointment-note').fill('周末亲子体验课');
  await page.getByTestId('crm-save-followup').click();
  await expect(page.getByTestId('crm-timeline')).toContainText('周末亲子体验课', { timeout: 10000 });
  await expect(page.getByTestId('crm-timeline')).toContainText('CRM P1 合成回归：跟进与预约一次保存');

  if (isMobile) {
    await page.getByTestId('crm-thumb-more').click();
    await expect(page.getByTestId('crm-sheet-more')).toBeVisible();
    await page.getByTestId('crm-more-convert').click();
  } else {
    await page.getByTestId('crm-more-btn').click();
    await page.getByTestId('crm-convert-btn').click();
  }
  await expect(page.getByTestId('crm-sheet-convert')).toBeVisible();
  await page.getByTestId('crm-convert-note').fill('CRM P1 合成成交：亲子年卡');
  await page.getByTestId('crm-confirm-convert').click();
  await expect(page.getByTestId('crm-sheet-convert')).toBeHidden({ timeout: 10000 });
  await expect(page.getByTestId('crm-lead-status')).toContainText('已成交', { timeout: 10000 });
  await expect(page.getByTestId('crm-converted-banner')).toBeVisible();
  await expect(page.getByTestId('crm-report-link')).toHaveAttribute('href', '/assessment/report');
  await expect(page.getByTestId('crm-converted-banner')).toContainText('前往企微业绩上报');

  // P2-2：成交后顶部横幅与详情横幅均提供「一键复制成交客户信息」，格式固定且不泄露无权限字段
  const topCopyBtn = page.locator('[data-testid="crm-converted-report-banner"] [data-testid="crm-copy-convert-info"]');
  const detailCopyBtn = page.locator('[data-testid="crm-converted-banner"] [data-testid="crm-copy-convert-info"]');
  await expect(topCopyBtn).toBeVisible();
  await expect(topCopyBtn).toContainText('一键复制成交客户信息');
  await expect(detailCopyBtn).toBeVisible();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await detailCopyBtn.click();
  await expect(page.locator('.toast').last()).toContainText('已复制成交信息，可直接粘贴到业绩上报备注栏');
  const detailClip = await page.evaluate(() => navigator.clipboard.readText());
  expect(detailClip).toMatch(/^客户：.+｜已购：.+｜备注：CRM P1 合成成交：亲子年卡$/);
  expect(detailClip).not.toMatch(/\d{11}/);
  if (isMobile) {
    // 手机端详情为页内流式渲染，顶部横幅与详情横幅同时可点；桌面端详情在抽屉中，顶部横幅被抽屉遮挡不强行点击
    await topCopyBtn.click();
    await expect(page.locator('.toast').last()).toContainText('已复制成交信息，可直接粘贴到业绩上报备注栏');
    const topClip = await page.evaluate(() => navigator.clipboard.readText());
    expect(topClip).toBe(detailClip);
  }
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p1-${suffix}-after-convert`);
});

/* ============================== 双端：今日待办去重 + 逾期优先筛选 ============================== */

test('CRM P1·今日待办：逾期客户置顶并展示原因，快捷胶囊「逾期优先」可筛选，点击进入详情并返回', async ({ page, baseURL, isMobile }) => {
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

  // 默认今日待办；逾期提醒条与「只看逾期」按钮可见
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-banner')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-banner')).toContainText('已暂停领取新客户');
  await expect(page.getByTestId('crm-tab-today-count')).toHaveText('1');
  await expect(page.getByTestId('crm-filter-overdue-count')).toHaveText('1');
  await expect(page.getByTestId('crm-filter-nofirst-count')).toHaveText('1');
  await expect(page.getByTestId('crm-today-item')).toContainText('24 小时内未首跟');
  await expectNoHorizontalOverflow(page);

  // 只看逾期 → 今日待办 + 逾期优先筛选（去重后仅 1 位）
  await page.getByTestId('crm-overdue-view-btn').click();
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-filter-overdue')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('crm-today-item')).toHaveCount(1);
  await expect(page.getByTestId('crm-today-item')).toContainText('24 小时内未首跟');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p1-${suffix}-today-overdue`);

  await page.getByTestId('crm-today-item').click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
  await expect(page.getByTestId('crm-timeline')).toBeVisible();
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-today-item')).toHaveCount(1);
});

/* ============================== 手机端：底部导航 / 抽屉 / 公海首屏直见 / 详情时间轴 + 拇指栏 ============================== */

test('CRM P1·手机端：三栏平铺 + 公海首屏直见客户（y<320）+ 详情时间轴置顶 + 底部拇指栏 + 半屏合一面板，无横向溢出', async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await ensureBatchImported(baseURL || '');
  await loginCrmP0Ui(page, '13800000001', '000001');
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });

  // 教练底部导航：客户（不出现旧「公海」）
  const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
  const bottomLabels = (await bottomNav.locator('.mobile-tab').allTextContents()).map((item) => item.trim());
  expect(bottomLabels).toEqual(['客户', '总览', '体测', '更多']);
  await bottomNav.getByRole('link', { name: '客户', exact: true }).click();
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  // 顶栏标题与抽屉菜单统一「客户 CRM 系统」
  await expect(page.locator('.s4-mobile-bar-title')).toHaveText('客户 CRM 系统');
  await page.getByRole('button', { name: '打开导航' }).click();
  await expect(page.locator('.s4-drawer.open')).toBeVisible();
  const drawerLabels = (await page.locator('.s4-drawer-nav .s4-drawer-item').allTextContents()).map((item) => item.replace(/默认$/, '').trim());
  expect(drawerLabels).toEqual(['客户 CRM 系统', '体测总览', '体测中心', '学员名册']);
  await expect(page.locator('.s4-drawer-nav').getByRole('link', { name: '客户公海', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '关闭抽屉' }).click();

  // 一级三栏平铺
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('客户 CRM 系统');
  const tabs = page.getByRole('tablist', { name: '客户工作台分区' }).getByRole('tab');
  await expect(tabs).toHaveCount(3);
  expect((await tabs.allInnerTexts()).map((text) => text.replace(/\d+/g, '').replace(/\s+/g, ''))).toEqual(['今日待办', '我的客户', '客户公海']);
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toHaveCount(0);
  await expect(page.getByTestId('crm-pool-back')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-today');

  // 客户公海：首屏直见第 1 位客户与领取按钮（y < 320），单行搜索 + 折叠筛选
  await page.getByTestId('crm-tab-pool').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-pool')).toHaveAttribute('aria-selected', 'true');
  const firstCard = await page.locator('[data-testid="crm-pool-item"]').first().boundingBox();
  const firstClaim = await page.locator('[data-testid="crm-pool-item"] [data-testid="crm-claim-btn"]').first().boundingBox();
  expect(firstCard, '第 1 位公海客户应可见').not.toBeNull();
  expect(firstCard!.y, `手机公海首客 y=${firstCard!.y} 应 < 320`).toBeLessThan(320);
  expect(firstClaim!.y).toBeLessThan(844);
  await expect(page.locator('.crm-pool-filter-panel')).toBeHidden();
  await page.getByTestId('crm-pool-filter-toggle').click();
  await expect(page.locator('.crm-pool-filter-panel')).toBeVisible();
  await expect(page.getByTestId('crm-pool-source')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-pool-first-screen');

  // 领取 → 详情时间轴置顶 + 底部固定拇指栏 + 半屏合一 Sheet
  await page.locator('[data-testid="crm-pool-item"] [data-testid="crm-claim-btn"]:not([disabled])').first().click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
  await expect(page.getByTestId('crm-timeline')).toBeVisible();
  const timelineBox = await page.getByTestId('crm-timeline').boundingBox();
  expect(timelineBox, '时间轴应在首屏可见').not.toBeNull();
  expect(timelineBox!.y, `手机详情时间轴 y=${timelineBox!.y} 应 < 844`).toBeLessThan(844);
  await expect(page.getByTestId('crm-thumb-bar')).toBeVisible();
  const thumbButtons = page.locator('.crm-thumb-btn');
  await expect(thumbButtons).toHaveCount(5);
  for (let i = 0; i < 5; i += 1) {
    const box = await thumbButtons.nth(i).boundingBox();
    expect(box!.height, `拇指栏按钮 ${i} 高度应 >= 48px`).toBeGreaterThanOrEqual(48);
  }
  const barBox = await page.getByTestId('crm-thumb-bar').boundingBox();
  const navBox = await bottomNav.boundingBox();
  expect(barBox!.y + barBox!.height).toBeLessThanOrEqual(navBox!.y + 2);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-detail');

  // 记跟进半屏 Sheet：合一表单（拨打结果 / 意向 / 备注 / 快捷下次跟进 / 顺带预约到店）
  await page.getByTestId('crm-thumb-followup').click();
  await expect(page.getByTestId('crm-sheet-followup')).toBeVisible();
  await expect(page.getByTestId('crm-followup-card')).toBeVisible();
  await expect(page.getByTestId('crm-result-connected')).toBeVisible();
  await expect(page.getByTestId('crm-followup-note')).toBeVisible();
  for (const preset of ['today_pm', 'tomorrow_10', 'three_days', 'weekend', 'custom']) {
    await expect(page.getByTestId(`crm-next-preset-${preset}`)).toBeVisible();
  }
  const sheetBox = await page.getByTestId('crm-sheet-followup').boundingBox();
  expect(sheetBox!.y).toBeGreaterThan(0);
  expect(sheetBox!.y + sheetBox!.height).toBeLessThanOrEqual(845);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-followup-sheet');
  await page.getByTestId('crm-sheet-followup').getByRole('button', { name: '关闭弹层' }).click();
  await expect(page.getByTestId('crm-sheet-followup')).toBeHidden();

  // 约到店半屏 Sheet：自动勾选顺带预约到店并展开到店时间
  await page.getByTestId('crm-thumb-appt').click();
  await expect(page.getByTestId('crm-sheet-appt')).toBeVisible();
  await expect(page.getByTestId('crm-followup-with-appt')).toBeChecked();
  await expect(page.getByTestId('crm-appointment-time')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('crm-sheet-appt')).toBeHidden();

  // 我的客户：搜索/筛选/排序 + 最近跟进摘要
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await page.getByTestId('crm-tab-mine').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
  await expect(page.getByTestId('crm-mine-search')).toBeVisible();
  await page.getByTestId('crm-mine-search').fill('不存在的关键词xyz');
  await expect(page.getByTestId('crm-empty-clear-filter')).toBeVisible();
  await page.getByTestId('crm-empty-clear-filter').click();
  await expect(page.getByTestId('crm-mine-item').first()).toBeVisible();
  await expect(page.getByTestId('crm-mine-item').first()).toContainText('最近');
  await expectNoHorizontalOverflow(page);
});

/* ============================== 企微入口默认页 / 旧深链未登录 ============================== */

test('CRM P1·企微入口默认页：未登录打开 /assessment/crm-pool/ 展示登录页（非 401 JSON），登录后直达今日待办，企微 UA 壳正常', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  const account = isMobile ? { phone: '13800000001', password: '000001' } : { phone: '13800000000', password: '000000' };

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
  await expect(page.getByTestId('crm-tab-pool')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-wecom-entry-today`);
});

test('CRM P1·旧深链未登录：/assessment/crm-pool/?crmTab=pool 与 /assessment/#/crm-pool?crmTab=mine 登录后保留分区，默认页与权限不变', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  await ensureBatchImported(baseURL || '');

  await page.goto('/assessment/crm-pool/?crmTab=pool');
  await expect(page.locator('.login-card')).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveTitle('28度客户CRM');
  await submitLoginForm(page, '13800000001', '000001');
  await expect(page).toHaveURL(/\/assessment\/crm-pool\/\?crmTab=pool$/);
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-tab-pool')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-pool-total')).toHaveText('325');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-wecom-deeplink-pool`);
  await page.getByTestId('crm-tab-today').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');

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

test('CRM P3 手机 390×844 团队切换热区和公海首客', async ({ page, baseURL, isMobile }, testInfo) => {
  test.skip(!isMobile, '手机项目验收');
  await ensureBatchImported(baseURL || '');
  await loginCrmP0Ui(page, '13800000000', '000000');
  await page.goto('/assessment/crm-pool?crmTab=pool');
  const buttons = [page.getByTestId('crm-switch-employee'), page.getByTestId('crm-switch-admin')];
  const heights: number[] = [];
  for (const button of buttons) {
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    heights.push(box!.height);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
  const firstLead = page.getByTestId('crm-pool-item').first();
  await expect(firstLead).toBeVisible();
  const y = (await firstLead.boundingBox())!.y;
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  console.log(`P3 mobile switch heights=${heights.join(',')} pool first y=${y} overflow=${overflow}`);
  await testInfo.attach('CRM 手机测量', { body: JSON.stringify({ heights, y, overflow }), contentType: 'application/json' });
  expect(y).toBeLessThan(320);
  expect(overflow).toBe(0);
  await shot(page, 'crm_pool_mobile_390', { fullPage: false, scale: 'css' });
  await buttons[1].click();
  await expect(page.getByTestId('crm-admin-panel')).toBeVisible();
  await shot(page, 'crm_switch_mobile_390', { fullPage: false, scale: 'css' });
});

test('CRM P3 双会话版本冲突保留草稿，复核后连续保存且刷新仍见摘要', async ({ page, baseURL, isMobile }) => {
  await ensureBatchImported(baseURL || '');
  const { phone, password, leadId } = await ensureClaimedLeadForCoach(baseURL || '');
  const other = await apiClient(baseURL || '', phone, password);
  try {
    const endpoint = `/assessment/api/crm-pool/leads/${leadId}`;
    const before = await other.get(endpoint);
    const serverNow = (await other.get('/assessment/api/crm-pool/bootstrap')).json.data.serverNow;
    const initial = await other.post(`${endpoint}/followups`, {
      result: 'connected', note: '初始跟进摘要', nextFollowupAt: serverNow,
      expectedUpdatedAt: before.json.data.lead.updated_at
    });
    expect(initial.status).toBe(200);
    await loginCrmP0Ui(page, phone, password);
    await page.goto('/assessment/crm-pool?crmTab=today');
    await page.reload();
    await expect(page.getByTestId('crm-today-item').filter({ hasText: '最近：已接通 · 初始跟进摘要' })).toBeVisible();
    await page.getByTestId('crm-tab-mine').click();
    const row = page.getByTestId('crm-mine-item').filter({ hasText: '最近：已接通 · 初始跟进摘要' });
    await expect(row).toBeVisible();
    if (!isMobile) await shot(page, 'crm_persisted_summary_desktop_1440', { fullPage: false, mask: [page.getByTestId('crm-lead-phone')], maskColor: '#e5e7eb' });
    await row.click();
    await expect(page.getByTestId('crm-timeline')).toContainText('初始跟进摘要');
    if (isMobile) await page.getByTestId('crm-thumb-followup').click();
    await page.getByTestId('crm-result-connected').click();
    await page.getByTestId('crm-followup-note').fill('本端跟进草稿');
    await page.getByTestId('crm-followup-next').fill(localInput(3));
    await page.getByTestId('crm-followup-with-appt').check();
    const appointmentAt = localInput(27);
    await page.getByTestId('crm-appointment-time').fill(appointmentAt);
    await page.getByTestId('crm-appointment-note').fill('本端预约草稿');

    const remote = await other.post(`${endpoint}/followups`, {
      result: 'no_answer', note: '另一端保存的记录', expectedUpdatedAt: initial.json.data.lead.updated_at
    });
    expect(remote.status).toBe(200);
    const conflict = page.waitForResponse((res) => res.url().endsWith(`/leads/${leadId}/followups`) && res.request().method() === 'POST');
    await page.getByTestId('crm-save-followup').click();
    expect((await conflict).status()).toBe(409);
    const banner = page.getByTestId('crm-version-conflict-banner');
    await expect(banner).toContainText('客户已被另一端更新');
    await expect(page.getByTestId('crm-followup-note')).toHaveValue('本端跟进草稿');
    await expect(page.getByTestId('crm-appointment-time')).toHaveValue(appointmentAt);
    await expect(page.getByTestId('crm-appointment-note')).toHaveValue('本端预约草稿');
    if (!isMobile) {
      await banner.scrollIntoViewIfNeeded();
      await shot(page, 'crm_version_conflict_desktop_1440', { mask: [page.getByTestId('crm-lead-phone')], maskColor: '#e5e7eb' });
    }
    await banner.getByRole('button', { name: '刷新最新记录' }).click();
    await expect(banner).toBeHidden();
    await expect(page.getByTestId('crm-timeline')).toContainText('另一端保存的记录');
    await expect(page.getByTestId('crm-followup-note')).toHaveValue('本端跟进草稿');
    await expect(page.getByTestId('crm-appointment-note')).toHaveValue('本端预约草稿');

    const followed = page.waitForResponse((res) => res.url().endsWith(`/leads/${leadId}/followups`) && res.request().method() === 'POST');
    const appointed = page.waitForResponse((res) => res.url().endsWith(`/leads/${leadId}/appointment`) && res.request().method() === 'POST');
    await page.getByTestId('crm-save-followup').click();
    const [followup, appointment] = await Promise.all([followed, appointed]);
    expect(followup.status()).toBe(200);
    expect(appointment.status()).toBe(200);
    expect(appointment.request().postDataJSON().expectedUpdatedAt).toBe((await followup.json()).data.lead.updated_at);
    await expect(page.getByTestId('crm-timeline')).toContainText('本端预约草稿');
    await page.reload();
    await expect(page.getByTestId('crm-today-item').filter({ hasText: '最近：预约到店' })).toBeVisible();
    await page.getByTestId('crm-tab-mine').click();
    await expect(page.getByTestId('crm-mine-item').filter({ hasText: '最近：预约到店' })).toBeVisible();
  } finally { await other.dispose(); }
});
