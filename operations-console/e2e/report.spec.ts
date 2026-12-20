import { chromium } from '@playwright/test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './fixtures';
import { ACCOUNTS, login } from './helpers';

const shots = process.env.ASSESSMENT_SCREENSHOT_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '../screenshots');

test('企微 H5 登录、正式成交首次喜报、幂等重放、双端同步和当日撤销', async ({ page }, info) => {
  await login(page, ACCOUNTS.admin);
  await page.goto('/assessment/tv?shader=0');
  await expect(page.locator('#totalSales')).toHaveText('29,280.9');
  const totals = async (route: string) => {
    const res = await page.request.get('/assessment/api/' + route);
    expect(res.ok()).toBeTruthy();
    const { data } = await res.json();
    return data.deals.reduce((sum: number, deal: { amount: string }) => sum + Math.round(Number(deal.amount) * 100), 0);
  };
  const tvBefore = await totals('tv/snapshot');
  const consoleBefore = await totals('performance/snapshot');
  const board = await page.context().newPage();
  await board.goto('/assessment/performance/boss.html');
  await expect(board.locator('#actual')).toHaveText('19,900.95');
  await board.bringToFront();

  const browser = await chromium.launch(info.project.use.launchOptions);
  try {
    const ctx = await browser.newContext({
      baseURL: info.project.use.baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true
    });
    const h5 = await ctx.newPage();
    const errors: string[] = [];
    h5.on('pageerror', error => errors.push(error.message));
    await h5.goto('/assessment/report');
    await h5.getByLabel('员工手机号').fill(ACCOUNTS.coach.phone);
    await h5.getByLabel('密码', { exact: true }).fill(ACCOUNTS.coach.password);
    await h5.getByRole('button', { name: '登录管理中枢' }).click();
    await expect(h5.locator('#staff')).toHaveText('验收员工');
    await expect(h5.locator('#deptSeg button')).toHaveCount(3);
    await h5.locator('#customProductName').fill('家庭年卡');
    await h5.locator('#customPrice').fill('3000.12');
    await expect(h5.locator('#amt')).toBeHidden();
    await h5.getByLabel('客户属性').selectOption('新客');
    await h5.locator('#cust').fill('合成客户不可出现在电视');
    await h5.screenshot({ path: resolve(shots, '36-report-h5.png'), fullPage: true });
    const submitted = h5.waitForResponse(r => r.url().endsWith('/api/report') && r.request().method() === 'POST');
    const started = Date.now();
    await h5.locator('#submit').click();
    const result = await submitted;
    expect(result.ok()).toBeTruthy();
    await expect(page.locator('#pop.show')).toBeVisible({ timeout: 8000 });
    expect(Date.now() - started).toBeLessThan(8000);
    await expect(page.locator('#popAmt')).toContainText('3,000');
    await expect(page.locator('#totalSales')).toHaveText('32,281.02');
    await expect(board.locator('#actual')).toHaveText('22,901.07', { timeout: 12000 });
    await expect(page.locator('#popTest.on')).toHaveCount(0);
    expect(await page.locator('body').innerText()).not.toContain('合成客户不可出现在电视');
    await page.screenshot({ path: resolve(shots, '37-report-live-celebration.png') });
    for (const productId of ['1bca611b-83a1-4765-8c56-b376d38c9cb5','8f6e1b92-5e5a-4a8d-9b6c-2f7b9d4c1003']) {
      const blocked = await h5.request.post('/assessment/api/report', { data: { ...result.request().postDataJSON(), requestId: crypto.randomUUID(), productId } });
      expect(blocked.status()).toBe(400);
    }
    const retry = await h5.request.post('/assessment/api/report', { data: result.request().postDataJSON() });
    expect(await retry.json()).toEqual(await result.json());
    expect(await totals('tv/snapshot')).toBe(tvBefore + 300012);
    expect(await totals('performance/snapshot')).toBe(consoleBefore + 300012);

    await h5.getByRole('button', { name: '我的上报' }).click();
    h5.once('dialog', dialog => dialog.accept());
    await h5.getByRole('button', { name: '撤销误报' }).click();
    await expect(h5.locator('#recList')).toContainText('已撤销');
    await expect(page.locator('#totalSales')).toHaveText('29,280.9', { timeout: 8000 });
    await expect(page.locator('#pop.show')).toHaveCount(0);
    await expect(board.locator('#actual')).toHaveText('19,900.95', { timeout: 12000 });
    expect(await totals('tv/snapshot')).toBe(tvBefore);
    expect(await totals('performance/snapshot')).toBe(consoleBefore);

    // 其他产品：选择泳训部「其他产品」后必须填写自定义课程名称与成交价格，旧产品仍保持兼容。
    await h5.locator('#sheetX').click();
    await expect(h5.locator('#sheet')).not.toHaveClass(/show/);
    await h5.locator('#deptSeg button[data-v="泳训部"]').click();
    await h5.locator('#prodSearch').fill('一对一');

    await expect(h5.locator('#customProductField')).toBeVisible();
    await h5.locator('#customProductName').fill('一对一15节');
    await h5.locator('#customPrice').fill('2250');
    await expect(h5.locator('#sheet')).toBeHidden();
    await expect(h5.locator('#toast')).not.toHaveClass(/show/);
    await h5.screenshot({ path: resolve(shots, '38-swim.png'), fullPage: true });
    await h5.getByLabel('客户属性').selectOption('新客');
    const customSubmitted = h5.waitForResponse(r => r.url().endsWith('/api/report') && r.request().method() === 'POST');
    await h5.locator('#submit').click();
    const customResult = await customSubmitted;
    expect(customResult.ok()).toBeTruthy();
    expect((await customResult.json()).data.product).toBe('一对一15节');
    await page.bringToFront();
    await expect(page.locator('#pop.show')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('#popWhat')).toContainText('一对一15节');
    await expect(page.locator('#popAmt')).toContainText('2,250');
    await expect(page.locator('#totalSales')).toHaveText('31,530.9');
    expect(await totals('tv/snapshot')).toBe(tvBefore + 225000);
    expect(await totals('performance/snapshot')).toBe(consoleBefore + 225000);
    await h5.bringToFront();
    await h5.getByRole('button', { name: '我的上报' }).click();
    await expect(h5.locator('#recList')).toContainText('一对一15节');
    h5.once('dialog', dialog => dialog.accept());
    await h5.getByRole('button', { name: '撤销误报' }).click();
    await expect(h5.locator('#recList')).toContainText('已撤销');
    await expect(page.locator('#totalSales')).toHaveText('29,280.9', { timeout: 8000 });
    await expect(page.locator('#pop.show')).toHaveCount(0);
    expect(await totals('tv/snapshot')).toBe(tvBefore);
    expect(await totals('performance/snapshot')).toBe(consoleBefore);
    // 旧产品仍可正常提交并保持原名称
    await h5.locator('#sheetX').click();
    await h5.locator('#deptSeg button[data-v="会籍部"]').click();
    await h5.locator('#prodSearch').fill('验收年卡');
    await h5.getByRole('button', { name: '验收年卡' }).click();
    await expect(h5.locator('#customProductField')).toBeVisible();
    await h5.locator('#amt').fill('100');
    await h5.getByLabel('客户属性').selectOption('新客');
    const legacySubmitted = h5.waitForResponse(r => r.url().endsWith('/api/report') && r.request().method() === 'POST');
    await h5.locator('#submit').click();
    const legacyResult = await legacySubmitted;
    expect(legacyResult.ok()).toBeTruthy();
    expect((await legacyResult.json()).data.product).toBe('验收年卡');
    await page.bringToFront();
    await expect(page.locator('#pop.show')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('#popWhat')).toContainText('验收年卡');
    await h5.bringToFront();
    await h5.getByRole('button', { name: '我的上报' }).click();
    h5.once('dialog', dialog => dialog.accept());
    await h5.getByRole('button', { name: '撤销误报' }).click();
    await expect(page.locator('#totalSales')).toHaveText('29,280.9', { timeout: 8000 });
    await expect(page.locator('#pop.show')).toHaveCount(0);
    expect(await totals('tv/snapshot')).toBe(tvBefore);
    expect(await totals('performance/snapshot')).toBe(consoleBefore);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
});

test('隔离测试员工在 H5 播放测试喜报且正式金额不变', async ({ page }, info) => {
  await login(page, ACCOUNTS.admin);
  await page.goto('/assessment/tv?shader=0');
  await expect(page.locator('#totalSales')).toHaveText('29,280.9');
  const browser = await chromium.launch(info.project.use.launchOptions);
  try {
    const context = await browser.newContext({
      baseURL: info.project.use.baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true
    });
    const h5 = await context.newPage();
    await h5.goto('/assessment/report');
    await h5.getByLabel('员工手机号').fill('13800000002');
    await h5.getByLabel('密码', { exact: true }).fill('000002');
    await h5.getByRole('button', { name: '登录管理中枢' }).click();
    await expect(h5.locator('#staff')).toHaveText('验收测试员工');
    await expect(h5.locator('#reportPrivateFields')).toBeHidden();
    await expect(h5.locator('#reportProofFields')).toBeHidden();
    await h5.getByRole('button', { name: '验收年卡' }).click();
    await h5.locator('#amt').fill('123.45');
    await h5.getByLabel('客户属性').selectOption('新客');
    await h5.locator('#submit').click();
    await expect(page.locator('#popTest.on')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('#popAmt')).toContainText('123.45');
    await expect(page.locator('#totalSales')).toHaveText('29,280.9');
    await h5.getByRole('button', { name: '我的上报' }).click();
    h5.once('dialog', dialog => dialog.accept());
    await h5.getByRole('button', { name: '撤销误报' }).click();
    await expect(h5.locator('#recList')).toContainText('已撤销');
    await expect(page.locator('#pop.show')).toHaveCount(0, { timeout: 8000 });
    await expect(page.locator('#totalSales')).toHaveText('29,280.9');
  } finally {
    await browser.close();
  }
});

test('普通定金原表单提交、幂等及撤销，定金不提供其他产品', async ({page}) => {
  await page.setViewportSize({width:390, height:844});
  await page.goto('/assessment/report');
  await page.getByLabel('员工手机号').fill(ACCOUNTS.coach.phone);
  await page.getByLabel('密码', {exact:true}).fill(ACCOUNTS.coach.password);
  await page.getByRole('button', {name:'登录管理中枢'}).click();
  await page.locator('#customProductName').fill('临时产品');
  await page.locator('#customPrice').fill('99');
  await page.getByRole('button', {name:'定金',exact:true}).click();
  await expect(page.locator('#customProductField')).toBeHidden();
  await expect(page.locator('#prodGroups')).not.toContainText('其他产品');
  await page.getByRole('button', {name:'验收定金'}).click();
  await expect(page.locator('#amt')).toHaveValue('');
  await page.locator('#amt').fill('300.12');
  await page.getByLabel('客户属性').selectOption('新客');
  await page.screenshot({path:resolve(shots,'39-deposit.png'),fullPage:true});
  const response = page.waitForResponse(r => r.url().endsWith('/api/report') && r.request().method()==='POST');
  await page.locator('#submit').click();
  const res = await response;
  expect(res.ok()).toBe(true);
  const body = res.request().postDataJSON();
  expect(body).not.toHaveProperty('customProductName');
  const receipt = await res.json();
  expect(receipt.data).toMatchObject({product:'验收定金', amountCents:30012});
  const replay = await page.request.post('/assessment/api/report',{data:body});
  expect(await replay.json()).toEqual(receipt);
  await page.getByRole('button',{name:'我的上报'}).click();
  const row = page.locator('#recList li').filter({hasText:'验收定金'});
  await expect(row).toHaveCount(1);
  page.once('dialog',dialog=>dialog.accept());
  await row.getByRole('button',{name:'撤销误报'}).click();
  await expect(row).toContainText('已撤销');
});
