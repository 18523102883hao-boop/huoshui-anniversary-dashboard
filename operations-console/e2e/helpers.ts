import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

export const ACCOUNTS = {
  admin: { phone: '13800000000', password: '000000' },
  coach: { phone: '13800000001', password: '000001' }
};

export async function login(page: Page, account: { phone: string; password: string }) {
  await page.goto('/assessment/');
  await expect(page.locator('.login-card')).toBeVisible();
  await page.getByLabel('手机号').fill(account.phone);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  if (['13800000004', '13800000005'].includes(account.phone) && account.password === account.phone.slice(-6)) {
    await expect(page.getByRole('dialog')).toBeVisible();
    return;
  }
  if (account.phone === ACCOUNTS.coach.phone) {
    await expect(page).toHaveURL(/(?:\/overview|#\/overview)$/);
  } else {
    // S4：总监/经理登录后默认进入独立「经营首页」（/assessment/）
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
  }
  await expect(page.locator('.app-main')).toBeVisible();
}

/** 页面不允许出现横向溢出（Apple 风格容器留白的硬性视觉验收项） */
export async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth
  }));
  expect(overflow.scrollWidth, `横向溢出：${overflow.scrollWidth} > ${overflow.clientWidth}`).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

/** 所有按钮都必须形成明确对比（杜绝白字白底这种低级视觉缺陷） */
export async function expectReadablePrimaryButton(page: Page) {
  const problems = await page.evaluate(() => {
    const issues: string[] = [];
    document.querySelectorAll<HTMLElement>('.btn').forEach((element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const transparent = style.backgroundColor === 'rgba(0, 0, 0, 0)' || style.backgroundColor === 'transparent';
      const hasBorder = parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== 'none';
      if (transparent && !hasBorder) issues.push(`按钮「${element.textContent?.trim()}」既无背景也无边框`);
      if (style.color === style.backgroundColor) issues.push(`按钮「${element.textContent?.trim()}」文字与背景同色`);
    });
    return issues;
  });
  expect(problems, problems.join('；')).toEqual([]);
}

/** 表头不得遮挡第一行数据（粘性表头 + 滚动容器场景） */
export async function expectTableHeaderNotOverlapping(page: Page) {
  const overlap = await page.evaluate(() => {
    const table = document.querySelector('.table');
    if (!table) return false;
    const head = table.querySelector('thead');
    const firstRow = table.querySelector('tbody tr');
    if (!head || !firstRow) return false;
    const headRect = head.getBoundingClientRect();
    const rowRect = firstRow.getBoundingClientRect();
    return rowRect.top < headRect.bottom - 1;
  });
  expect(overlap, '表头遮挡了第一行数据').toBe(false);
}

export async function openDesktopNav(page: Page) {
  const sidebar = page.locator('.sidebar');
  const trigger = page.getByRole('button', { name: '展开导航菜单' });
  if (await trigger.isVisible()) {
    await trigger.click();
  }
  await expect(sidebar).toHaveClass(/(desktop-open|pinned)/);
}

export async function gotoDesktopTab(page: Page, name: string) {
  await openDesktopNav(page);
  await page.locator('.sidebar-nav').getByRole('link', { name }).click();
}

export async function shot(page: Page, name: string, options: Parameters<Page['screenshot']>[0] = {}) {
  if (!process.env.ASSESSMENT_SCREENSHOT_DIR) return;
  await page.waitForTimeout(320); // 等待过渡动效结束，截图才是最终视觉状态
  await page.screenshot({ fullPage: true, ...options, path: `${process.env.ASSESSMENT_SCREENSHOT_DIR}/${name}.png` });
}

/**
 * E2E 专用：重置本地合成夹具（mock 模式由 mock-server、拆分模式由 split-local 承载，二者仅在 Playwright webServer 显式 --allow-reset 时开启）。
 * 让每个用例从同一合成种子开始，消除共享夹具导致的用例/文件顺序依赖；正式 server.mjs/生产不提供该端点（404），不触达真实数据或外呼。
 */
export async function resetSyntheticState(request: APIRequestContext) {
  const response = await request.post('/assessment/api/__e2e/reset');
  expect(response.ok(), `合成夹具重置失败 HTTP ${response.status()}`).toBe(true);
  const payload = await response.json();
  expect(payload?.data?.reset).toBe(true);
}
