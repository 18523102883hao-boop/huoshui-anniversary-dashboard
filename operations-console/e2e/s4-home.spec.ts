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
    // 桌面布局平衡：侧栏收窄至 184px（176–192）、菜单单行不截断、左右栏底部高度接近、辅助区位于两栏之后
    const layout = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      const sidebar = rect('.s4-sidebar');
      const primary = rect('.s4-primary');
      const inspector = rect('.s4-inspector');
      const support = rect('.s4-support-row');
      const nav = [...document.querySelectorAll('.s4-sidebar .nav-item')].map((el) => {
        const box = el.getBoundingClientRect();
        return { text: el.textContent?.trim() || '', oneLine: box.height <= 44 && el.scrollWidth <= el.clientWidth + 1 };
      });
      return {
        sidebarWidth: sidebar?.width || 0,
        primaryBottom: primary ? primary.bottom + window.scrollY : 0,
        inspectorBottom: inspector ? inspector.bottom + window.scrollY : 0,
        supportTop: support ? support.top + window.scrollY : 0,
        supportHeight: support?.height || 0,
        nav
      };
    });
    expect(layout.sidebarWidth).toBeGreaterThanOrEqual(176);
    expect(layout.sidebarWidth).toBeLessThanOrEqual(192);
    expect(layout.nav.length).toBeGreaterThanOrEqual(10);
    expect(layout.nav.every((item) => item.oneLine), `菜单不得截断或折行: ${JSON.stringify(layout.nav.filter((i) => !i.oneLine))}`).toBe(true);
    expect(Math.abs(layout.primaryBottom - layout.inspectorBottom), `左右栏底部高度差过大: ${layout.primaryBottom} vs ${layout.inspectorBottom}`).toBeLessThanOrEqual(180);
    expect(layout.supportHeight).toBeGreaterThan(100);
    expect(layout.supportTop).toBeGreaterThanOrEqual(Math.max(layout.primaryBottom, layout.inspectorBottom) - 2);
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

  test('隔离预览：体测/教练入口展示友好降级说明（不白屏/不循环），返回经营首页可用', async ({ page, isMobile }) => {
    test.skip(isMobile, '桌面端执行一次即可');
    test.skip(Boolean(process.env.LOCAL_COACHMATE_CONSOLE), '仅在独立 mock-server 未挂载 CoachMate 时验证降级页');
    await login(page, ACCOUNTS.admin);
    await page.locator('.s4-sidebar').getByRole('link', { name: '体测总览' }).click();
    const fallback = page.getByTestId('coachmate-unavailable');
    await expect(fallback).toBeVisible();
    await expect(page).toHaveURL(/\/assessment\/overview$/);
    await expect(fallback).toContainText('CoachMate');
    await expect(fallback).toContainText('未挂载');
    await expect(fallback).toContainText('返回经营首页');
    await page.getByRole('link', { name: '返回经营首页' }).click();
    await expect(page.getByTestId('s4-home')).toBeVisible();
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
  });

  test('经营首页导航/刷新/旧看板直达回归（桌面与手机同测）', async ({ page, isMobile }) => {
    await login(page, ACCOUNTS.admin);
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
    await expect(page.getByTestId('s4-home')).toBeVisible();
    // 刷新首页仍停留在经营首页（不回跳旧业绩看板、不落到 4178）
    await page.reload();
    await expect(page.getByTestId('s4-home')).toBeVisible();
    if (isMobile) {
      await expect(page.locator('.s4-mobile-bar-title')).toHaveText('经营首页');
    } else {
      await expect(page.getByRole('heading', { level: 1, name: '经营首页' })).toBeVisible();
    }
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);

    // 切到任务盯办，再点击「经营首页」必须回到经营首页而不是业绩看板
    if (isMobile) {
      await page.locator('.mobile-bottom-nav').getByRole('link', { name: /盯办/ }).click();
    } else {
      await gotoDesktopTab(page, '任务盯办');
    }
    await expect(page).toHaveURL(/\/assessment\/tasks$/);
    await expect(page.getByRole('heading', { name: '任务盯办' }).first()).toBeVisible();
    if (isMobile) {
      await page.locator('.mobile-bottom-nav').getByRole('link', { name: /首页/ }).click();
    } else {
      await page.locator('.s4-sidebar').getByRole('link', { name: '经营首页' }).click();
    }
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
    await expect(page.getByTestId('s4-home')).toBeVisible();
    await expect(page.locator('iframe[title="业绩看板"]')).toHaveCount(0);

    // 旧版业绩看板深链直达与刷新保持（桌面 boss.html / 手机 boss-m.html）
    const legacyFrame = isMobile ? '/assessment/performance/boss-m.html' : '/assessment/performance/boss.html';
    await page.goto('/assessment/performance');
    await expect(page).toHaveURL(/\/assessment\/performance\/?$/);
    await expect(page.locator('iframe[title="业绩看板"]')).toHaveAttribute('src', legacyFrame);
    await page.reload();
    await expect(page.locator('iframe[title="业绩看板"]')).toHaveAttribute('src', legacyFrame);
    await expect(page.getByTestId('s4-home')).toHaveCount(0);

    // 从旧看板点击经营首页同样回到经营首页
    if (isMobile) {
      await page.locator('.mobile-bottom-nav').getByRole('link', { name: /首页/ }).click();
    } else {
      await page.locator('.s4-sidebar').getByRole('link', { name: '经营首页' }).click();
    }
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
    await expect(page.getByTestId('s4-home')).toBeVisible();
    await expect(page.locator('iframe[title="业绩看板"]')).toHaveCount(0);
  });

  test('经理：默认经营首页零总监泄漏，Sales 28 / 经理日报 API 与页面均 403', async ({ page, isMobile }) => {
    test.skip(isMobile, '桌面端执行一次经理硬隔离校验');
    const phone = '13800000004';
    const initialPassword = '000004';
    const newPassword = 'SyntheticManager2026';
    // 前序用例（原业绩看板/经理日报）可能已把同一隔离经理账号改密且未复位；两种状态都要能进入经理校验
    const tryChanged = await page.request.post('/assessment/api/auth/login', { data: { phone, password: newPassword } });
    if (tryChanged.ok()) {
      await page.goto('/assessment/');
      await expect(page.locator('.app-main')).toBeVisible();
    } else {
      await page.goto('/assessment/');
      await expect(page.locator('.login-card')).toBeVisible();
      await page.getByLabel('手机号').fill(phone);
      await page.getByLabel('密码', { exact: true }).fill(initialPassword);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.getByLabel('当前密码').fill(initialPassword);
      await page.getByLabel('新密码', { exact: true }).fill(newPassword);
      await page.getByLabel('确认新密码').fill(newPassword);
      await page.getByRole('button', { name: '修改并进入' }).click();
      await expect(page.getByRole('dialog')).toBeHidden();
    }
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
