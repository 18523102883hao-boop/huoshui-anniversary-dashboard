import { expect, test } from './fixtures';
import { ACCOUNTS, expectNoHorizontalOverflow, login, shot } from './helpers';

test.describe('移动端 390×844 / 360×800 响应式验收', () => {
  test('总监：默认全宽业绩看板 → 底部导航切换体测总览与体测中心 → 抽屉切学员名册与教练团队', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.login-card')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '16-mobile-login');

    await login(page, ACCOUNTS.admin);
    // 默认首页为全宽手机版业绩看板
    await expect(page).toHaveURL(/\/assessment\/performance\/?$/);
    const iframe = page.locator('iframe[title="业绩看板"]');
    await expect(iframe).toHaveAttribute('src', '/assessment/performance/boss-m.html');
    await expect(iframe.contentFrame().locator('#dashboard')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '17-mobile-performance-home');

    // 底部精简导航栏展示：业绩 / 盯办 / 日报 / 总览 + 更多（方案 A1 锁死 5 格，社媒收入「更多」抽屉）
    const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
    await expect(bottomNav).toBeVisible();
    const bottomLabels = (await bottomNav.locator('.mobile-tab').allTextContents()).map((item) => item.trim());
    expect(bottomLabels).toEqual(['业绩', '盯办', '日报', '总览', '更多']);
    await expect(bottomNav.getByRole('link', { name: '盯办' })).toBeVisible();
    await expect(bottomNav.getByRole('link', { name: '日报' })).toBeVisible();
    await bottomNav.getByRole('link', { name: '总览' }).click();
    await expect(page).toHaveURL(/(?:\/overview|#\/overview)$/);
    await expect(page.getByText('总监视角 · 全馆数据')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '17b-mobile-dashboard');

    // 点击底部「更多」打开完整 9 项抽屉导航，验证顺序并跳转「体测中心」「学员名册」「教练团队」
    await page.getByRole('button', { name: '更多菜单' }).click();
    await expect(page.locator('.sidebar.open')).toBeVisible();
    const drawerLabels = await page.locator('.sidebar-nav .nav-item').allTextContents();
    expect(drawerLabels.map((item) => item.trim())).toEqual(['业绩看板', '任务盯办', '经理日报', '社媒管理', '体测总览', '体测中心', '学员名册', '教练团队', '电视大屏']);
    await shot(page, '18-mobile-nav');

    await page.locator('.sidebar-nav').getByRole('link', { name: '体测中心' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('体测中心');
    await expect(page.locator('.pill-strip .pill')).toHaveCount(9);
    await expectNoHorizontalOverflow(page);
    await shot(page, '19-mobile-capture');

    await page.getByRole('button', { name: '打开导航' }).click();
    await expect(page.locator('.sidebar.open')).toBeVisible();
    await page.locator('.sidebar-nav').getByRole('link', { name: '学员名册' }).click();
    await expect(page.getByText('共 24 位学员')).toBeVisible();
    await expect(page.locator('.sidebar.open')).toHaveCount(0); // 切换路由后自动收起
    await expectNoHorizontalOverflow(page);
    await shot(page, '20-mobile-students');

    await page.getByRole('button', { name: '打开导航' }).click();
    await expect(page.locator('.sidebar.open')).toBeVisible();
    await page.locator('.sidebar-nav').getByRole('link', { name: '教练团队' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('教练团队');
    await expectNoHorizontalOverflow(page);
  });

  test('360×800 小屏视口：业绩看板、底部导航与体测页零横向溢出', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await login(page, ACCOUNTS.admin);
    await expect(page.locator('iframe[title="业绩看板"]').contentFrame().locator('#dashboard')).toBeVisible();
    await expectNoHorizontalOverflow(page);

    const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
    await bottomNav.getByRole('link', { name: '总览' }).click();
    await expect(page.getByText('当前活跃批次')).toBeVisible();
    await expectNoHorizontalOverflow(page);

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
