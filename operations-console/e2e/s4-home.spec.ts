import { expect, test } from './fixtures';
import { ACCOUNTS, expectNoHorizontalOverflow, expectReadablePrimaryButton, gotoDesktopTab, login, shot } from './helpers';

/**
 * S4 经营中枢 · 官方应用经营首页与权限隔离回归（Chromium）
 * 可与 E2E_USE_MOCK_SERVER=1 组合独立运行；全量 WebKit 双端实测见 scripts/verify-s4-webkit.mjs。
 */
test.describe('S4 经营首页与旧版看板保留', () => {
  test('总监：默认经营首页 → 雷达/五档/全员摘要/待办 → 旧版业绩看板独立入口', async ({ page, isMobile }) => {
    test.skip(isMobile, '桌面端全链路在桌面项目执行');
    await login(page, ACCOUNTS.admin);
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
    await expect(page.getByTestId('s4-home')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: '经营首页' })).toBeVisible();
    await expect(page.getByTestId('s28-snapshot-bar')).toContainText('is_green=false');
    await expect(page.getByTestId('s28-needs-verification')).toBeVisible();
    await expect(page.getByTestId('sales28-panel')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectReadablePrimaryButton(page);
    const audit = await page.evaluate(() => (window as unknown as { __S4_AUDIT__?: Record<string, unknown> }).__S4_AUDIT__);
    expect(audit?.scope).toBe('director');
    expect(audit?.allActual).toBe('19,900.95');
    expect(audit?.allGoal).toBe('228,600');
    expect(audit?.completion).toBe(8.7);
    expect((audit?.balance as { moneyOk?: boolean; countOk?: boolean })?.moneyOk).toBe(true);
    expect((audit?.balance as { moneyOk?: boolean; countOk?: boolean })?.countOk).toBe(true);
    await shot(page, 's4-home-desktop');

    await page.getByTestId('radar-audit').click();
    await expect(page.getByTestId('s4-drilldown-sheet')).toContainText('核账与差额明细');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('s4-drilldown-sheet')).toHaveCount(0);

    await gotoDesktopTab(page, '业绩看板');
    await expect(page).toHaveURL(/\/assessment\/performance\/?$/);
    await expect(page.locator('iframe[title="业绩看板"]')).toHaveAttribute('src', '/assessment/performance/boss.html');
    await expect(page.locator('iframe[title="业绩看板"]').contentFrame().locator('#dashboard')).toBeVisible();
  });

  test('经理：默认经营首页零总监泄漏，Sales 28 / 经理日报 API 与页面均 403', async ({ page, isMobile }) => {
    test.skip(isMobile, '桌面端执行一次经理硬隔离校验');
    const phone = '13800000004';
    await page.goto('/assessment/');
    await expect(page.locator('.login-card')).toBeVisible();
    await page.getByLabel('手机号').fill(phone);
    await page.getByLabel('密码', { exact: true }).fill('000004');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByLabel('当前密码').fill('000004');
    await page.getByLabel('新密码', { exact: true }).fill('SyntheticManager2026');
    await page.getByLabel('确认新密码').fill('SyntheticManager2026');
    await page.getByRole('button', { name: '修改并进入' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    try {
      await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
      await expect(page.getByTestId('s4-home')).toBeVisible();
      await expectNoHorizontalOverflow(page);
      const body = await page.locator('body').innerText();
      for (const forbidden of ['Sales 28', '今日晨报', '本周复盘', '待审草稿箱', '经理日报', '总监合成', '双部门合计']) {
        expect(body).not.toContain(forbidden);
      }
      await expect(page.getByTestId('sales28-panel')).toHaveCount(0);
      const navLabels = (await page.locator('.sidebar-nav .nav-item').allTextContents()).map((s) => s.trim());
      expect(navLabels).not.toContain('经理日报');
      expect((await page.request.get('/assessment/api/advisor/briefs/latest?kind=morning')).status()).toBe(403);
      expect((await page.request.get('/assessment/api/manager-reports/overview')).status()).toBe(403);
      expect((await page.request.get('/assessment/manager-reports')).status()).toBe(403);
      await shot(page, 's4-home-manager');
    } finally {
      await page.request.post('/assessment/api/auth/logout');
      await page.request.post('/assessment/api/auth/login', { data: { phone: '13800000000', password: '000000' } });
      await page.request.post('/assessment/api/hub/admin/coaches/demo_manager/reset-password', { data: {} });
    }
  });
});
