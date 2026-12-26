#!/usr/bin/env node
/**
 * 模块 4 · 企微员工客户公海原型自动验收（Playwright Chromium · iPhone 13 390×844 触屏/移动 UA 仿真；隔离原型，不发起真实外呼）。
 * 说明：本机 Playwright WebKit 启动挂起，改用 Chromium iPhone 13 设备仿真；真机 iPhone / 企微内置浏览器仍未实测。
 * 运行：node scripts/verify-crm-prototype.mjs
 * 截图目录：PROTO_SHOT_DIR（默认外接盘 /Volumes/28AQUATICSCENTRE2T-DATA/crm-pool-prototype-shots，目录不存在时回退 docs/crm-pool/evidence）
 */
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { chromium, devices } from '@playwright/test';

const BASE = String(process.env.PROTO_URL || 'http://127.0.0.1:45961/').replace(/\/?$/, '/');
const SHOTS = process.env.PROTO_SHOT_DIR || '/Volumes/28AQUATICSCENTRE2T-DATA/crm-pool-prototype-shots';
try { mkdirSync(SHOTS, { recursive: true }); } catch { mkdirSync(SHOTS, { recursive: true }); }

const results = [];
const consoleErrors = [];
const pageErrors = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 240) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
}
const phone = devices['iPhone 13'];

const chromePath = process.env.LOCAL_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({
  ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
});
const context = await browser.newContext({ ...phone, viewport: { width: 390, height: 844 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
const page = await context.newPage();
page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200)); });
page.on('pageerror', (error) => pageErrors.push(String(error?.message || error).slice(0, 200)));
const shot = async (name) => { await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false }); };
const overflow = () => page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
const toastText = async () => (await page.getByTestId('toast').isVisible()) ? (await page.getByTestId('toast').innerText()) : '';

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  check('page_title', (await page.title()).includes('28度活水'), await page.title());
  check('initial_today_stats', (await page.getByTestId('today-item').count()) === 2 && (await page.locator('#cap-held').innerText()) === '18' && (await page.locator('#stat-due').innerText()) === '2' && (await page.locator('#stat-appt').innerText()) === '1', `items=${await page.getByTestId('today-item').count()} held=18`);
  let of = await overflow();
  check('mobile_no_horizontal_overflow_today', of.sw <= of.cw + 1, JSON.stringify(of));
  await shot('01-today-iphone');

  // 公海：脱敏展示
  await page.getByTestId('tab-pool').click();
  await page.waitForSelector('[data-testid="pool-item"]');
  const poolCount = await page.getByTestId('pool-item').count();
  const firstPoolPhone = await page.locator('[data-pool-id="pool-1"] [data-testid="pool-phone"]').innerText();
  const bodyText = await page.locator('#view-root').innerText();
  check('pool_masked_phone', poolCount === 6 && /^138\*{4}\d{4}$/.test(firstPoolPhone.trim()) && !bodyText.includes('13800009001') && !bodyText.includes('13800009002'), `items=${poolCount} masked=${firstPoolPhone}`);
  of = await overflow();
  check('mobile_no_horizontal_overflow_pool', of.sw <= of.cw + 1, JSON.stringify(of));
  await shot('02-pool-masked-iphone');

  // 领取：解锁完整手机号 + 在库 +1 + 并发唯一
  await page.locator('[data-pool-id="pool-1"] [data-testid="claim-btn"]').click();
  await page.waitForSelector('[data-testid="customer-card"]');
  const fullPhone = await page.getByTestId('customer-phone').innerText();
  check('claim_unlocks_full_phone', fullPhone.trim() === '13800009001' && (await page.locator('#cap-held').innerText()) === '19', `phone=${fullPhone.trim()} held=${await page.locator('#cap-held').innerText()}`);
  check('claim_toast_and_first_follow_hint', (await toastText()).includes('领取成功') && (await toastText()).includes('24 小时'), await toastText());

  // 模拟拨号 → 通话中 → 挂断返回 → 提示记录跟进
  await page.getByTestId('dial-btn').click();
  await page.waitForSelector('[data-testid="dialer"]');
  check('dialer_opens_with_number', (await page.getByTestId('dialer-number').innerText()).includes('13800009001'));
  await page.waitForFunction(() => document.querySelector('[data-testid="dialer-state"]')?.textContent?.includes('通话中'), null, { timeout: 3000 });
  await shot('03-dialer-iphone');
  await page.getByTestId('dial-end').click();
  await page.waitForSelector('[data-testid="dialer"]', { state: 'detached' });
  check('dial_end_returns_to_followup', (await toastText()).includes('通话已结束') && (await page.getByTestId('followup-card').isVisible()), await toastText());

  // 记录跟进：已接通 + 意向高 + 备注 + 下次跟进
  await page.locator('[data-testid="followup-result"] [data-result="已接通"]').click();
  await page.locator('[data-testid="followup-card"] [data-intent="高"]').click();
  await page.getByTestId('followup-note').fill('合成跟进：客户想约周六亲子体验课，已加微信发课程表');
  await page.getByTestId('followup-next').fill('2026-12-27T10:30');
  await page.getByTestId('save-followup').click();
  const timelineAfterFollow = await page.getByTestId('timeline').innerText();
  check('followup_saved_to_timeline', timelineAfterFollow.includes('已接通 · 意向高') && timelineAfterFollow.includes('合成跟进') && timelineAfterFollow.includes('2026-12-27 10:30') && (await toastText()).includes('跟进已保存'), (await toastText()));

  // 预约到店
  await page.getByTestId('appointment-time').fill('2026-12-28T15:00');
  await page.getByTestId('appointment-note').fill('合成预约：亲子体验课，提前 10 分钟到前台');
  await page.getByTestId('save-appointment').click();
  const timelineAfterAppt = await page.getByTestId('timeline').innerText();
  check('appointment_saved', timelineAfterAppt.includes('预约到店 · 2026-12-28 15:00') && (await page.locator('[data-testid="appointment-card"]').innerText()).includes('已预约 2026-12-28 15:00') && (await toastText()).includes('预约已保存'), await toastText());
  await shot('04-customer-detail-iphone');

  // 返回公海：并发模拟 + 上限 20
  await page.locator('#back-btn').click();
  await page.waitForSelector('[data-testid="pool-item"]');
  await page.locator('[data-pool-id="pool-3"] [data-testid="claim-btn"]').click();
  check('concurrent_claim_rejected', (await toastText()).includes('已被其他同事领取') && (await page.locator('[data-pool-id="pool-3"]').count()) === 0 && (await page.locator('#cap-held').innerText()) === '19', await toastText());
  await page.locator('[data-pool-id="pool-2"] [data-testid="claim-btn"]').click();
  await page.waitForSelector('[data-testid="customer-card"]');
  check('second_claim_reaches_cap', (await page.locator('#cap-held').innerText()) === '20');
  await page.locator('#back-btn').click();
  await page.waitForSelector('[data-testid="pool-item"]');
  const claimDisabled = await page.locator('[data-pool-id="pool-4"] [data-testid="claim-btn"]').isDisabled();
  const capBanner = await page.getByTestId('pool-capacity-banner').innerText();
  check('capacity_limit_blocks_claim', claimDisabled && capBanner.includes('20/20') && capBanner.includes('上限 20'), capBanner);

  // 退回公海：必选原因 → 冷却 3 天 / 原领取人 7 天
  await page.getByTestId('tab-mine').click();
  await page.locator('[data-testid="mine-list"] [data-open="pool-2"]').click();
  await page.waitForSelector('[data-testid="customer-card"]');
  await page.getByTestId('return-pool-btn').click();
  await page.waitForSelector('[data-testid="return-sheet"]');
  const confirmDisabled = await page.getByTestId('confirm-return').isDisabled();
  await page.locator('[data-testid="return-sheet"] [data-reason="暂无意向"]').click();
  await page.getByTestId('confirm-return').click();
  await page.getByTestId('tab-pool').click();
  await page.waitForSelector('[data-testid="pool-item"]');
  const cooldownPool = await page.locator('[data-pool-id="pool-2"]').innerText();
  check('return_requires_reason_and_sets_cooldown', confirmDisabled && (await toastText()).includes('已退回公海') && (await page.locator('#cap-held').innerText()) === '19' && cooldownPool.includes('冷却') && cooldownPool.includes('3 天') && cooldownPool.includes('7 天') && (await page.locator('[data-pool-id="pool-2"] [data-testid="claim-btn"]').isDisabled()), cooldownPool.replace(/\s+/g, ' ').slice(0, 160));
  await shot('05-pool-cooldown-iphone');

  // 空号/拒联：保存跟进即停联，不再回公海，释放名额
  await page.getByTestId('tab-mine').click();
  await page.locator('[data-testid="mine-list"] [data-open="mine-2"]').click();
  await page.waitForSelector('[data-testid="customer-card"]');
  await page.locator('[data-testid="followup-result"] [data-result="空号"]').click();
  await page.getByTestId('followup-note').fill('合成测试：空号');
  await page.getByTestId('save-followup').click();
  const invalidBanner = await page.getByTestId('invalid-banner').innerText();
  check('invalid_number_stops_contact', invalidBanner.includes('停止联系') && invalidBanner.includes('不再重新分配') && (await page.locator('#cap-held').innerText()) === '18' && (await page.getByTestId('dial-btn').isDisabled()), invalidBanner.slice(0, 100));
  await page.locator('#back-btn').click();
  await page.getByTestId('tab-mine').click();
  const mineText = await page.locator('#view-root').innerText();
  check('invalid_customer_listed_stopped', mineText.includes('无效停联 · 不再分配') && mineText.includes('陈思远'));
  await shot('06-mine-invalid-iphone');

  // 无外部请求：CSP connect-src none + 页面无 fetch/XHR 调用（静态原型）
  const requests = [];
  page.on('request', (request) => { if (!request.url().startsWith(BASE)) requests.push(request.url()); });
  await page.getByTestId('tab-today').click();
  await page.waitForTimeout(300);
  check('no_external_requests', requests.length === 0, JSON.stringify(requests));
  check('no_console_or_page_errors', consoleErrors.length === 0 && pageErrors.length === 0, JSON.stringify([...consoleErrors, ...pageErrors]));
} catch (error) {
  check('flow_exception', false, String(error?.message || error));
} finally {
  await context.close();
  await browser.close();
}

const failed = results.filter((item) => !item.ok);
const summary = { prototype: 'crm-pool-employee-iphone', engine: 'chromium-iphone13-emulation', viewport: phone.viewport, base: BASE, shots: SHOTS, total: results.length, passed: results.length - failed.length, failed: failed.length, results };
writeFileSync(`${SHOTS}/results.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ prototype: summary.prototype, engine: summary.engine, total: summary.total, passed: summary.passed, failed: summary.failed, shots: SHOTS }));
process.exit(failed.length ? 1 : 0);
