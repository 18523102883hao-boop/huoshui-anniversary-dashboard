import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import {
  ACCOUNTS, expectNoHorizontalOverflow, expectReadablePrimaryButton,
  gotoDesktopTab, login, openDesktopNav, resetSyntheticState, shot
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

  test('P2-1 红条 / 一线异常一键生成追办草稿：三段式确认 → 取消零写入 → 人工确认入草稿 → 重复确认幂等去重', async ({ page, isMobile, request }) => {
    test.skip(isMobile, '追办草稿三段式确认在桌面端验收');
    await resetSyntheticState(request);
    const taskPosts: Array<Record<string, unknown>> = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/tasks$/.test(new URL(req.url()).pathname)) {
        try { taskPosts.push(req.postDataJSON() as Record<string, unknown>); } catch { taskPosts.push({}); }
      }
    });
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '经理日报');
    await expect(page.getByTestId('manager-reports-page')).toBeVisible();

    // 1. 红条抽屉内新增「生成追办草稿」，原有只读警示文案原样保留
    await page.getByTestId('mgr-red-banner-item').first().click();
    const drawer = page.locator('.drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('只读核对说明：本页面不提供“自动对齐 / 自动改目标 / 自动扣分”。差额核清前严禁覆盖任何一方数据。');
    await expect(drawer.getByTestId('mgr-banner-create-draft')).toBeVisible();
    await drawer.getByTestId('mgr-banner-create-draft').click();

    // 2. 三段式确认弹窗：警示条 + 预填可编辑字段
    const modal = page.getByTestId('mgr-draft-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('未点击确认前不会写入任何内容；确认后仅存入任务盯办『待审草稿箱』，不会自动下发或发送消息。');
    await expect(modal.getByTestId('mgr-draft-title')).not.toHaveValue('');
    const bannerDetail = await modal.getByTestId('mgr-draft-detail').inputValue();
    expect(bannerDetail).toContain('汇报日期：');
    expect(bannerDetail).toContain('部门：泳训部');
    expect(bannerDetail).toContain('经理：周经理');
    expect(bannerDetail).toContain('逐单与核对线索：');
    await expect(modal.getByTestId('mgr-draft-due')).toHaveValue('2026-12-22');
    await expect(modal.getByTestId('mgr-draft-visibility')).toHaveValue('team');

    // 3. 取消（零写入）：关闭弹窗且零 API 调用、无状态条
    await modal.getByTestId('mgr-draft-cancel').click();
    await expect(modal).toBeHidden();
    expect(taskPosts.length, '取消后不得发起任何写入请求').toBe(0);
    await expect(page.getByTestId('mgr-draft-notice')).toHaveCount(0);

    // 4. 再次打开红条草稿：必填校验拦截空标题（仍零写入）
    await page.getByTestId('mgr-red-banner-item').first().click();
    await page.locator('.drawer').getByTestId('mgr-banner-create-draft').click();
    await expect(modal).toBeVisible();
    await modal.getByTestId('mgr-draft-title').fill('   ');
    await modal.getByTestId('mgr-draft-confirm').click();
    await expect(modal.getByTestId('mgr-draft-error')).toContainText('请填写草稿标题');
    await expect(modal).toBeVisible();
    expect(taskPosts.length, '空标题校验不得发起写入请求').toBe(0);

    // 5. 人工确认入草稿：可编辑标题/截止日，仅写入待审草稿
    await modal.getByTestId('mgr-draft-title').fill('E2E 追办草稿：泳训跨日差额');
    await modal.getByTestId('mgr-draft-due').fill('2026-12-23');
    await modal.getByTestId('mgr-draft-confirm').click();
    await expect(modal).toBeHidden({ timeout: 15000 });
    expect(taskPosts.length).toBe(1);
    const bannerPayload = taskPosts[0];
    expect(bannerPayload.title).toBe('E2E 追办草稿：泳训跨日差额');
    expect(bannerPayload.status).toBe('draft');
    expect(bannerPayload.assigneeUserIds).toEqual([]);
    expect(bannerPayload.visibility).toBe('team');
    expect(bannerPayload.dueDate).toBe('2026-12-23');
    expect(bannerPayload.sourceType).toBe('chat');
    expect(bannerPayload.sourceTitle).toBe('经理日报 · 追办草稿');
    expect(String(bannerPayload.sourceDedupeKey)).toMatch(/^mgr-report:banner:[A-Za-z0-9:_.-]{1,150}$/);
    expect(String(bannerPayload.sourceDedupeKey)).toMatch(/^[A-Za-z0-9:_.-]{8,160}$/);
    const notice = page.getByTestId('mgr-draft-notice');
    await expect(notice).toBeVisible();
    await expect(notice.getByRole('link', { name: '前往任务盯办审核并下发 ›' })).toHaveAttribute('href', '/assessment/tasks?focus=drafts');
    await expect(notice).toContainText('待审草稿箱');

    // 待审草稿箱真实落库且仅 1 条
    const tasksAfterFirst = await (await page.request.get('/assessment/api/tasks')).json();
    const createdDrafts = (tasksAfterFirst.data.tasks as Array<Record<string, unknown>>)
      .filter((task) => task.sourceTitle === '经理日报 · 追办草稿');
    expect(createdDrafts.length).toBe(1);
    expect(createdDrafts[0].status).toBe('draft');
    expect(createdDrafts[0].title).toBe('E2E 追办草稿：泳训跨日差额');
    expect(createdDrafts[0].sourceDedupeKey).toBe(bannerPayload.sourceDedupeKey);

    // 6. 同一红条再次确认：服务端按 sourceDedupeKey 幂等去重，不重复创建
    await page.getByTestId('mgr-red-banner-item').first().click();
    await page.locator('.drawer').getByTestId('mgr-banner-create-draft').click();
    await expect(modal).toBeVisible();
    await modal.getByTestId('mgr-draft-confirm').click();
    await expect(modal).toBeHidden({ timeout: 15000 });
    expect(taskPosts.length).toBe(2);
    expect(taskPosts[1].sourceDedupeKey).toBe(bannerPayload.sourceDedupeKey);
    await expect(notice).toContainText('未重复创建');
    const tasksAfterDedupe = await (await page.request.get('/assessment/api/tasks')).json();
    expect((tasksAfterDedupe.data.tasks as Array<Record<string, unknown>>)
      .filter((task) => task.sourceDedupeKey === bannerPayload.sourceDedupeKey).length).toBe(1);

    // 7. 一线异常抽屉（三类总人数 > 0）同样提供「生成追办草稿」，可清空截止日并按部门幂等去重
    await notice.getByRole('button', { name: '关闭草稿提示' }).click();
    await expect(notice).toHaveCount(0);
    await page.getByTestId('mgr-card-swim').getByRole('button', { name: /连续 0 单/ }).click();
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('一线异常归口');
    await drawer.getByTestId('mgr-alerts-create-draft').click();
    await expect(modal).toBeVisible();
    const alertsTitle = await modal.getByTestId('mgr-draft-title').inputValue();
    expect(alertsTitle).toContain('泳训部·周经理');
    const alertsDetail = await modal.getByTestId('mgr-draft-detail').inputValue();
    expect(alertsDetail).toContain('一线昨日漏报（3 人）：教练丙、教练丁、教练乙');
    expect(alertsDetail).toContain('教练丙（20 天）');
    expect(alertsDetail).toContain('高过程低成交（1 人）');
    expect(alertsDetail).toContain('教练乙（资源 14 · 电话 36 · 体验 4 · 私教 10 · 月累 0 元）');
    await expect(modal.getByTestId('mgr-draft-due')).toHaveValue('2026-12-22');
    await modal.getByTestId('mgr-draft-due').fill('');
    await modal.getByTestId('mgr-draft-visibility').selectOption('director_only');
    await modal.getByTestId('mgr-draft-confirm').click();
    await expect(modal).toBeHidden({ timeout: 15000 });
    expect(taskPosts.length).toBe(3);
    const alertsPayload = taskPosts[2];
    expect(alertsPayload.status).toBe('draft');
    expect(alertsPayload.assigneeUserIds).toEqual([]);
    expect(alertsPayload.dueDate).toBeNull();
    expect(alertsPayload.visibility).toBe('director_only');
    expect(alertsPayload.sourceTitle).toBe('经理日报 · 追办草稿');
    expect(String(alertsPayload.sourceDedupeKey)).toMatch(/^mgr-report:alerts:2026-12-21:[A-Za-z0-9:_.-]+$/);
    expect(String(alertsPayload.sourceDedupeKey)).toMatch(/^[A-Za-z0-9:_.-]{8,160}$/);
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('待审草稿箱');

    // 同部门同截点再次确认 → 幂等去重
    await page.getByTestId('mgr-card-swim').getByRole('button', { name: /连续 0 单/ }).click();
    await page.locator('.drawer').getByTestId('mgr-alerts-create-draft').click();
    await expect(modal).toBeVisible();
    await modal.getByTestId('mgr-draft-confirm').click();
    await expect(modal).toBeHidden({ timeout: 15000 });
    expect(taskPosts.length).toBe(4);
    expect(taskPosts[3].sourceDedupeKey).toBe(alertsPayload.sourceDedupeKey);
    await expect(notice).toContainText('未重复创建');
    const tasksFinal = await (await page.request.get('/assessment/api/tasks')).json();
    const drafts = (tasksFinal.data.tasks as Array<Record<string, unknown>>)
      .filter((task) => task.sourceTitle === '经理日报 · 追办草稿');
    expect(drafts.length).toBe(2);
    expect(new Set(drafts.map((task) => task.sourceDedupeKey)).size).toBe(2);
    await expectNoHorizontalOverflow(page);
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
