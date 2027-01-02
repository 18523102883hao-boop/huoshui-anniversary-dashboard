import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const shots = '/tmp/chromis-auth-screenshots';

test('直达登录保留深链，刷新持续登录，退出后恢复登录', async ({ page, isMobile }) => {
  mkdirSync(shots, { recursive: true });
  const path = '/assessment/performance?from=direct#section';
  const response = await page.goto(path);
  expect(response?.status()).toBe(200);
  await expect(page.locator('.login-card')).toBeVisible();
  await page.screenshot({ path: `${shots}/${isMobile ? 'mobile' : 'desktop'}-login.png` });
  await page.locator('#login-phone').fill('13800000000');
  await page.locator('#login-password').fill('000000');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.login-card')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp('/assessment/performance\\?from=direct#section$'));
  await page.reload();
  await expect(page.locator('.login-card')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp('/assessment/performance\\?from=direct#section$'));
  const cookie = (await page.context().cookies()).find(item => item.name === 'ac_session');
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe('Lax');
  expect(cookie!.expires - Date.now() / 1000).toBeGreaterThan(29 * 86400);
  await page.request.post('/assessment/api/auth/logout');
  await page.reload();
  await expect(page.locator('.login-card')).toBeVisible();
  await expect(page).toHaveURL(new RegExp('/assessment/performance\\?from=direct#section$'));
});
