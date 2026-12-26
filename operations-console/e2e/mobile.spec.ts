import { expect, test } from './fixtures';
import { ACCOUNTS, expectNoHorizontalOverflow, login, shot } from './helpers';

test.describe('移动端 390×844 / 360×800 响应式验收', () => {
  test('总监：默认经营首页（A2 手机）→ 底栏四格与抽屉完整导航 → 分区切换与体测入口', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.login-card')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '16-mobile-login');

    await login(page, ACCOUNTS.admin);
    // S4：总监/经理默认首页为经营首页（/assessment/）
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
    await expect(page.getByTestId('s4-home')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '17-mobile-home');

    // 底部四格单手导航：首页 / 盯办 / 日报 / 更多（锁死不溢出）
    const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
    await expect(bottomNav).toBeVisible();
    const bottomLabels = (await bottomNav.locator('.mobile-tab').allTextContents()).map((item) => item.trim());
    expect(bottomLabels).toEqual(['首页', '盯办', '日报', '更多']);
    // 首页分区切换：首页 / Sales 28 / 待办 / 更多
    const tabLabels = (await page.locator('.s4-mobile-tab').allInnerTexts()).map((t) => t.replace(/\s*\d+\s*$/, '').trim());
    expect(tabLabels).toEqual(['首页', 'Sales 28', '待办', '更多']);
    await page.getByTestId('home-tab-sales28').click();
    await expect(page.getByTestId('sales28-panel')).toBeVisible();
    await page.getByTestId('home-tab-todos').click();
    await expect(page.locator('[data-panel="todos"]')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '17b-mobile-todos');

    // 手机端抽屉完整菜单（经营首页首位 + 保留全部原功能）
    await page.getByRole('button', { name: '更多菜单' }).click();
    await expect(page.locator('.s4-drawer.open')).toBeVisible();
    const drawerLabels = (await page.locator('.s4-drawer-nav .s4-drawer-item').allTextContents()).map((item) => item.trim());
    // 经营首页为默认首页，抽屉项在标签后带「默认」徽标（S4 起）
    expect(drawerLabels).toEqual(['经营首页默认', '业绩看板', '任务盯办', '营销增长', '经理日报', '社媒管理', '电视大屏', '体测总览', '体测中心', '学员名册', '教练团队']);
    await shot(page, '18-mobile-nav');

    // 进入体测总览（CoachMate 承接）
    await page.locator('.s4-drawer-nav').getByRole('link', { name: '体测总览' }).click();
    await expect(page).toHaveURL(/(?:\/overview|#\/overview)$/);
    await expect(page.getByText('总监视角 · 全馆数据')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '19-mobile-dashboard');

    // 以下为 CoachMate 体测端自身导航
    await page.getByRole('button', { name: '更多菜单' }).click();
    await expect(page.locator('.sidebar.open')).toBeVisible();
    await page.locator('.sidebar-nav').getByRole('link', { name: '体测中心' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('体测中心');
    await expect(page.locator('.pill-strip .pill')).toHaveCount(9);
    await expectNoHorizontalOverflow(page);
    await shot(page, '20-mobile-capture');

    await page.getByRole('button', { name: '打开导航' }).click();
    await expect(page.locator('.sidebar.open')).toBeVisible();
    await page.locator('.sidebar-nav').getByRole('link', { name: '学员名册' }).click();
    await expect(page.getByText('共 24 位学员')).toBeVisible();
    await expect(page.locator('.sidebar.open')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await shot(page, '21-mobile-students');

    await page.getByRole('button', { name: '打开导航' }).click();
    await expect(page.locator('.sidebar.open')).toBeVisible();
    await page.locator('.sidebar-nav').getByRole('link', { name: '教练团队' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('教练团队');
    await expectNoHorizontalOverflow(page);
  });

  test('360×800 小屏视口：经营首页、底栏与抽屉导航零横向溢出', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await login(page, ACCOUNTS.admin);
    await expect(page.getByTestId('s4-home')).toBeVisible();
    await expectNoHorizontalOverflow(page);

    const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
    await bottomNav.getByRole('link', { name: '盯办' }).click();
    await expect(page).toHaveURL(/\/assessment\/tasks$/);
    await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.getByRole('button', { name: '更多菜单' }).click();
    await expect(page.locator('.s4-drawer.open')).toBeVisible();
    await page.locator('.s4-drawer-nav').getByRole('link', { name: '体测总览' }).click();
    await expect(page.getByText('当前活跃批次')).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // 进入 CoachMate 页面后使用其自身抽屉
    await page.getByRole('button', { name: '更多菜单' }).click();
    await page.locator('.sidebar-nav').getByRole('link', { name: '教练团队' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('教练团队');
    await expectNoHorizontalOverflow(page);
  });

  test('普通教练：移动端默认进体测总览且看不到业绩/社媒/教练团队', async ({ page }) => {
    await login(page, ACCOUNTS.coach);
    await expect(page).toHaveURL(/(?:\/overview|#\/overview)$/);
    await page.getByRole('button', { name: '打开导航' }).click();
    await expect(page.locator('.sidebar.open')).toBeVisible();
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '教练团队' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '业绩看板' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '任务盯办' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '经理日报' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '社媒管理' })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await shot(page, '21-mobile-coach-nav');
  });
});
