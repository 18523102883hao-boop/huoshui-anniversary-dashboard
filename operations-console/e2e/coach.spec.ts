import { expect, test } from './fixtures';
import { ACCOUNTS, expectNoHorizontalOverflow, gotoDesktopTab, login, openDesktopNav, shot } from './helpers';

test.describe('普通教练 · 行级隔离验收', () => {
  test('默认进体测总览，侧边栏无业绩/社媒/教练团队，总览只显示本人学员数', async ({ page }) => {
    await login(page, ACCOUNTS.coach);
    await expect(page).toHaveURL(/(?:\/overview|#\/overview)$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('陈教练');
    await expect(page.getByText('教练视角 · 本人学员')).toBeVisible();

    // 呼出浮层菜单，确认只含 3 项体测业务菜单，绝不渲染业绩看板、任务盯办、社媒管理、教练团队
    await openDesktopNav(page);
    const navTexts = await page.locator('.sidebar-nav .nav-item').allTextContents();
    expect(navTexts.map((item) => item.trim())).toEqual(['体测总览', '体测中心', '学员名册']);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '教练团队' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '业绩看板' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '任务盯办' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '社媒管理' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // 只有本人 8 位学员，且没有全馆教练数
    await expect(page.locator('.card', { hasText: '我的在读学员' }).locator('.kpi')).toHaveText('8');
    await expect(page.locator('body')).not.toContainText('在职教练数');
    await expectNoHorizontalOverflow(page);
    await shot(page, '12-coach-dashboard');
  });

  test('打开全馆批次只看到本人名下学员，且没有教练归属进度', async ({ page }) => {
    await login(page, ACCOUNTS.coach);
    await gotoDesktopTab(page, '体测中心');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('体测中心');

    // 批次控制条显示的学员数已按教练切片
    await expect(page.getByText(/8 位学员/).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: '项目完成度' })).toBeVisible();
    await shot(page, '13-coach-capture');

    await page.getByRole('tab', { name: '进度与补录' }).click();
    await expect(page.getByText('共 8 人')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '归属教练' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '按教练分工统计' })).toHaveCount(0);
    await shot(page, '14-coach-progress');
  });

  test('直接访问 /coaches 与 /tasks 被重定向并提示无权限', async ({ page }) => {
    await login(page, ACCOUNTS.coach);
    await page.goto('/assessment/overview#/coaches');
    await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('教练团队');
    await expect(page.locator('.toast', { hasText: '仅总监与经理可访问' })).toBeVisible();
    await expect(page).toHaveURL(/(?:\/overview|#\/overview)$/);

    await page.goto('/assessment/overview#/tasks');
    await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('任务盯办');
    await expect(page.locator('.toast', { hasText: '当前账号无权访问该模块' })).toBeVisible();
    await expect(page).toHaveURL(/(?:\/overview|#\/overview)$/);
    expect((await page.request.get('/tasks')).status()).toBe(403);
    expect((await page.request.get('/assessment/tasks')).status()).toBe(403);
    expect((await page.request.get('/api/tasks')).status()).toBe(403);
  });

  test('直接调用管理员接口返回 403', async ({ page }) => {
    await login(page, ACCOUNTS.coach);
    const result = await page.evaluate(async () => {
      const response = await fetch('api/hub/admin/coaches', { credentials: 'same-origin' });
      return { status: response.status, body: await response.json() };
    });
    expect(result.status).toBe(403);
    expect(result.body.code).toBe('FORBIDDEN');
  });

  test('只能查看本人名下学员档案', async ({ page }) => {
    await login(page, ACCOUNTS.coach);
    await gotoDesktopTab(page, '学员名册');
    await expect(page.getByText('共 8 位学员')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('1370000');
    await shot(page, '15-coach-students');
  });
});
