import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';

const origin = 'http://127.0.0.1:' + (process.env.LOCAL_SPLIT_PORT || '45882');
const browser = await chromium.launch({
  executablePath: process.env.LOCAL_CHROME,
  args: ['--no-proxy-server', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
});
try {
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  await context.route('**/*', (route) => {
    return new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  const api = (path) => '/assessment/api/' + path;
  const request = page.request;
  async function get(path, expected, owner) {
    const response = await request.get(path);
    assert.equal(response.status(), expected, path);
    assert.equal(response.headers()['x-local-surface'], owner, path);
    return response;
  }
  async function login(phone, password) {
    await page.goto('/assessment/');
    await page.getByLabel('手机号').fill(phone);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await get(api('tasks'), 401, 'operations');
  await login('13800000000', '000000');
  await page.waitForURL('**/assessment/performance');
  await page.locator('iframe.performance-frame').waitFor();
  await get(api('performance/snapshot'), 200, 'operations');
  await get('/assessment/performance/boss-m.html', 200, 'operations');
  await get('/assessment/performance/boss-mgr/boss.html', 403, 'operations');
  console.log('PASS shared admin login and director performance shells');

  await page.goto('/assessment/tasks');
  await page.getByRole('heading', { name: '任务盯办' }).waitFor();
  await get(api('tasks'), 200, 'operations');
  await page.goto('/assessment/social-media');
  await page.locator('.social-shell').waitFor();
  await page.goto('/assessment/assessment');
  await page.locator('.app-main').waitFor();
  await get(api('assessment/bootstrap'), 200, 'assessment');
  await get(api('hub/students'), 200, 'assessment');
  console.log('PASS tasks, media shell, and same-cookie handover into CoachMate');

  await get('/assessment/report', 200, 'operations');
  await get('/assessment/tv', 200, 'operations');
  await get(api('tv/devices'), 200, 'operations');
  const created = await request.post(api('tv/devices'), { data: { label: 'Synthetic TV' } });
  assert.equal(created.status(), 200);
  const { device, pairCode } = (await created.json()).data;
  const tv = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  await tv.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const tvPage = await tv.newPage();
  await tvPage.goto('/assessment/tv');
  await tvPage.locator('#pairCode').fill(pairCode);
  await tvPage.locator('#pairSubmit').click();
  await tvPage.locator('#totalSales').waitFor();
  assert.equal((await tv.request.get(api('tv/snapshot'))).status(), 200);
  assert.equal((await request.post(api('tv/devices/' + device.id + '/revoke'))).status(), 200);
  assert.equal((await tv.request.get(api('tv/snapshot'))).status(), 401);
  await tv.close();
  console.log('PASS separate TV device pairing and revocation through the split ingress');

  await request.post(api('auth/logout'));
  await login('13800000004', '000004');
  await page.getByLabel('当前密码').fill('000004');
  await page.getByLabel('新密码', { exact: true }).fill('SyntheticSplitManager2026');
  await page.getByLabel('确认新密码').fill('SyntheticSplitManager2026');
  await page.getByRole('button', { name: '修改并进入' }).click();
  await page.waitForURL('**/assessment/performance');
  await get('/assessment/performance/boss-mgr/boss.html', 200, 'operations');
  await get('/assessment/performance/boss-mgr/index.html', 200, 'operations');
  await get('/assessment/performance/boss.html', 403, 'operations');
  console.log('PASS manager password update shared across backends and dashboard isolation');
  await request.post(api('auth/logout'));
  await login('13800000001', '000001');
  await page.locator('.app-main').waitFor();
  await get(api('assessment/bootstrap'), 200, 'assessment');
  await get(api('tasks'), 403, 'operations');
  await get(api('performance/snapshot'), 403, 'operations');
  console.log('PASS report/TV edges, coach access and management denial');
} finally {
  await browser.close();
}
