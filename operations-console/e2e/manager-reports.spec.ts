import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import {
  ACCOUNTS, expectNoHorizontalOverflow, expectReadablePrimaryButton,
  gotoDesktopTab, login, openDesktopNav, shot
} from './helpers';

const MANAGER = { phone: '13800000004', initialPassword: '000004' };
const MANAGER_NEW_PW = 'SyntheticManager2026';

async function loginManager(page: Page): Promise<boolean> {
  await page.request.post('/api/auth/logout');
  const tryNew = await page.request.post('/api/auth/login', {
    data: { phone: MANAGER.phone, password: MANAGER_NEW_PW }
  });
  if (tryNew.ok()) {
    await page.goto('/assessment/performance');
    await expect(page.locator('.app-main')).toBeVisible();
    return false;
  }
  await login(page, { phone: MANAGER.phone, password: MANAGER.initialPassword });
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByLabel('当前密码').fill(MANAGER.initialPassword);
  await page.getByLabel('新密码', { exact: true }).fill(MANAGER_NEW_PW);
  await page.getByLabel('确认新密码').fill(MANAGER_NEW_PW);
  await page.getByRole('button', { name: '修改并进入' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
  return true;
}

test.describe('经理日报 & 管理动作 · 双端与硬隔离验收', () => {
  test('桌面端（1440×900 / 1280×800）：总监 4 块渲染、抽屉明细、复制问话、跳任务盯办与零溢出', async ({ page, isMobile }) => {
    test.skip(isMobile, '仅在桌面端执行 1440 / 1280 验收');
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '经理日报');
    await expect(page).toHaveURL(/\/assessment\/manager-reports$/);
    await expect(page.getByTestId('manager-reports-page')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: /经理日报/ })).toBeVisible();

    // 1. 置顶核账红条最多 3 条 + 三位经理卡片（泳训/会籍/市场）+ 28 度追办条
    const bannerCount = await page.getByTestId('mgr-red-banner-item').count();
    expect(bannerCount).toBeGreaterThan(0);
    expect(bannerCount).toBeLessThanOrEqual(3);
    await expect(page.getByTestId('mgr-card-swim')).toBeVisible();
    await expect(page.getByTestId('mgr-card-sales')).toBeVisible();
    const marketCard = page.getByTestId('mgr-card-market');
    await expect(marketCard).toBeVisible();
    await expect(marketCard).toContainText('市场部');
    await expect(marketCard).toContainText('示例市场经理');
    await expect(marketCard).toContainText('未填');
    await expect(marketCard).not.toContainText('NaN');
    await expect(marketCard).toContainText('不参与销售');
    await expect(page.getByTestId('mgr-tasks-bar')).toBeVisible();

    // 2. 确认不含 6 类砍掉项与敏感信息
    const bodyText = await page.locator('body').innerText();
    for (const forbidden of ['小吃铺', '海外独立站', 'raw_record', 'SHOULD_NEVER_LEAK', '自动对齐', '自动扣分', '红黑榜', '评分榜', '评论区', '导出 PDF']) {
      expect(bodyText).not.toContain(forbidden);
    }

    // 3. 1440×900 零横向溢出 + 按钮对比度达标
    await expectNoHorizontalOverflow(page);
    await expectReadablePrimaryButton(page);
    await shot(page, '26-admin-manager-reports-1440');

    // 4. 点击核账红条 → 右侧抽屉展开且含只读警示
    await page.getByTestId('mgr-red-banner-item').first().click();
    const drawer = page.locator('.drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('严禁覆盖任何一方数据');
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);

    // 5. 点击 TDL 小格 / 一线异常 / 看昨日全文均能打开抽屉
    await page.getByTestId('mgr-card-swim').locator('.mgr-tdl-chip').first().click();
    await expect(drawer).toContainText('TDL 五格判定依据');
    await page.keyboard.press('Escape');

    await page.getByTestId('mgr-card-swim').getByRole('button', { name: /连续 0 单/ }).click();
    await expect(drawer).toContainText('一线异常归口');
    await expect(drawer).toContainText('已排除周经理');
    await page.keyboard.press('Escape');

    await page.getByTestId('mgr-card-sales').getByRole('button', { name: /看昨日全文/ }).click();
    await expect(drawer).toContainText('昨日日报全文');
    await page.keyboard.press('Escape');

    await marketCard.getByRole('button', { name: /看昨日全文/ }).click();
    await expect(drawer).toContainText('昨日日报全文');
    await expect(drawer).toContainText('市场部');
    await page.keyboard.press('Escape');

    // 6. 复制问话 Toast 提示
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByTestId('mgr-card-swim').getByRole('button', { name: '复制问话' }).click();
    await expect(page.locator('.toast')).toContainText('已复制问周经理话术');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('周经理');

    // 7. 1280×800 中宽屏零横向溢出
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectNoHorizontalOverflow(page);

    // 8. 点击「前往任务盯办」直达 /assessment/tasks
    await page.getByRole('link', { name: /前往任务盯办/ }).click();
    await expect(page).toHaveURL(/\/assessment\/tasks$/);
  });

  test('手机端（390×844 / 360×800）：A1 底栏 4 格、总入口、3 张 3 行卡、底部抽屉与零横向溢出', async ({ page, isMobile }) => {
    test.skip(!isMobile, '仅在移动端执行 390 / 360 验收');
    await login(page, ACCOUNTS.admin);
    const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
    await expect(bottomNav).toBeVisible();
    const bottomLabels = (await bottomNav.locator('.mobile-tab').allTextContents()).map((s) => s.trim());
    expect(bottomLabels).toEqual(['首页', '业绩', '盯办', '日报', '更多']);

    await bottomNav.getByRole('link', { name: '日报' }).click();
    await expect(page).toHaveURL(/\/assessment\/manager-reports$/);
    await expect(page.getByTestId('mgr-mobile-entry')).toBeVisible();
    await expect(page.getByTestId('mgr-mobile-card-swim')).toBeVisible();
    await expect(page.getByTestId('mgr-mobile-card-sales')).toBeVisible();
    const marketMobileCard = page.getByTestId('mgr-mobile-card-market');
    await expect(marketMobileCard).toBeVisible();
    await expect(marketMobileCard).toContainText('市场 · 示例市场经理');
    await expect(marketMobileCard).toContainText('不参与销售核账');
    await expect(marketMobileCard).not.toContainText('NaN');
    await expectNoHorizontalOverflow(page);
    await shot(page, '27-mobile-manager-reports-390');

    // 点开红条底部 Sheet
    await page.getByTestId('mgr-mobile-card-swim').locator('.mgr-m-line2').click();
    const drawer = page.locator('.drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('严禁覆盖任何一方数据');
    await page.keyboard.press('Escape');

    // 复制问话
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByTestId('mgr-mobile-card-swim').getByRole('button', { name: /一键复制问周经理/ }).click();
    await expect(page.locator('.toast')).toContainText('已复制问周经理话术');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('周经理');

    // 360×800 小屏零横向溢出
    await page.setViewportSize({ width: 360, height: 800 });
    await expectNoHorizontalOverflow(page);
    await expect(bottomNav.locator('.mobile-tab')).toHaveCount(5);
    expect((await bottomNav.locator('.mobile-tab').allTextContents()).map((s) => s.trim())).toEqual(['首页', '业绩', '盯办', '日报', '更多']);
  });

  test('硬隔离：经理端 DOM 零入口、零下载独立 chunk、底栏零变化、直访页与 API 均 403', async ({ page, isMobile }) => {
    const requestedUrls: string[] = [];
    page.on('request', (req) => {
      requestedUrls.push(req.url());
    });

    const changedPassword = await loginManager(page);
    try {
      let navScope;
      if (isMobile) {
        const bottomLabels = (await page.getByRole('navigation', { name: '底部快捷导航' }).locator('.mobile-tab').allTextContents()).map((s) => s.trim());
        expect(bottomLabels).toEqual(['首页', '盯办', '业绩', '更多']);
        await page.getByRole('button', { name: '更多菜单' }).click();
        await expect(page.locator('.s4-drawer.open')).toBeVisible();
        navScope = page.locator('.s4-drawer-nav');
      } else {
        await openDesktopNav(page);
        navScope = page.locator('.sidebar-nav');
      }

      // DOM 零「经理日报」节点
      await expect(navScope.getByRole('link', { name: '经理日报' })).toHaveCount(0);
      await expect(navScope.getByRole('link', { name: '任务盯办' })).toBeVisible();

      // 经理浏览过程中零下载 ManagerReportsPage chunk、零请求 manager-reports API
      expect(requestedUrls.some((u) => /ManagerReportsPage/i.test(u))).toBe(false);
      expect(requestedUrls.some((u) => u.includes('/api/manager-reports/'))).toBe(false);

      // 直访页面壳与 API 均被服务端 403 拦截
      const pageRes = await page.request.get('/assessment/manager-reports');
      expect(pageRes.status()).toBe(403);
      const apiRes = await page.request.get('/assessment/api/manager-reports/overview');
      expect(apiRes.status()).toBe(403);
    } finally {
      if (changedPassword) {
        await page.request.post('/api/auth/logout');
        await page.request.post('/api/auth/login', { data: ACCOUNTS.admin });
        await page.request.post('/api/hub/admin/coaches/demo_manager/reset-password', { data: {} });
      }
    }
  });

  test('硬隔离：教练直访经理日报页面与 API 均 403', async ({ page, isMobile }) => {
    test.skip(isMobile, '桌面端执行一次教练 403 校验即可');
    // 在无 CoachMate 4178 跨端页面的 mock-server 环境下直接通过登录接口获取教练会话校验 403 隔离
    const loginRes = await page.request.post('/assessment/api/auth/login', { data: ACCOUNTS.coach });
    expect(loginRes.status()).toBe(200);
    expect((await page.request.get('/assessment/manager-reports')).status()).toBe(403);
    expect((await page.request.get('/assessment/api/manager-reports/overview')).status()).toBe(403);
  });
});
