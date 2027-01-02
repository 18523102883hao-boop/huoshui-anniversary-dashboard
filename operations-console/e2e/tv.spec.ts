import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './fixtures';
import { ACCOUNTS, gotoDesktopTab, login } from './helpers';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = process.env.ASSESSMENT_SCREENSHOT_DIR || resolve(HERE, '../screenshots');
const TV_FIX_SHOT_DIR = process.env.ASSESSMENT_TV_FIX_SHOT_DIR || SHOT_DIR;

async function saveShot(page: import('@playwright/test').Page, filename: string, fullPage = false, dir = SHOT_DIR) {
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(350);
  await page.screenshot({ path: resolve(dir, filename), fullPage, scale: 'css' });
}

async function assertAllPanelsInsideViewport(
  page: import('@playwright/test').Page,
  vw: number,
  vh: number,
  selectors: string[]
) {
  const overflow = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    scrollH: document.documentElement.scrollHeight,
    innerW: window.innerWidth,
    innerH: window.innerHeight
  }));
  expect(overflow.scrollW, `scrollWidth(${overflow.scrollW}) > innerWidth(${overflow.innerW})`).toBeLessThanOrEqual(overflow.innerW + 1);
  expect(overflow.scrollH, `scrollHeight(${overflow.scrollH}) > innerHeight(${overflow.innerH})`).toBeLessThanOrEqual(overflow.innerH + 1);

  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    await expect(loc, `元素应可见: ${selector}`).toBeVisible();
    const box = await loc.boundingBox();
    expect(box, `元素应有有效 boundingBox: ${selector}`).not.toBeNull();
    if (!box) continue;
    expect(box.width, `${selector} width > 0`).toBeGreaterThan(0);
    expect(box.height, `${selector} height > 0`).toBeGreaterThan(0);
    expect(box.x, `${selector} left(${box.x}) >= 0`).toBeGreaterThanOrEqual(-1.5);
    expect(box.y, `${selector} top(${box.y}) >= 0`).toBeGreaterThanOrEqual(-1.5);
    expect(box.x + box.width, `${selector} right(${box.x + box.width}) <= ${vw}`).toBeLessThanOrEqual(vw + 1.5);
    expect(box.y + box.height, `${selector} bottom(${box.y + box.height}) <= ${vh}`).toBeLessThanOrEqual(vh + 1.5);
  }
}

test.describe('办公室实时电视大屏全链路验收（1080p + 配对/新版/测试喜报/撤销）', () => {
  test('配对授权 → 1080p 固定新版 → 隔离测试喜报 → 撤销自动回落配对页', async ({ page }, info) => {
    const { baseURL, launchOptions } = info.project.use;

    // 1. 独立 1920×1080 电视上下文（未配对）访问 /tv 自动落到配对页
    const tvBrowser = await chromium.launch(launchOptions);
    const tvContext = await tvBrowser.newContext({
      baseURL,
      viewport: { width: 1920, height: 1080 },
      serviceWorkers: 'block'
    });
    await tvContext.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === new URL(String(baseURL)).port
        ? route.continue()
        : route.abort();
    });
    await tvContext.addInitScript(() => {
      (window as any).__tvPlayAttempts = 0;
      HTMLMediaElement.prototype.play = function () {
        if (++(window as any).__tvPlayAttempts === 1) {
          return Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
        }
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
    });
    await tvContext.addInitScript(() => {
      localStorage.setItem('huoshui-dashboard-skin-15m', JSON.stringify({
        skin: 'legacy',
        nextRotation: Date.now() + 15 * 60 * 1000
      }));
    });
    const tvPage = await tvContext.newPage();
    const tvErrors: string[] = [];
    tvPage.on('pageerror', (err) => tvErrors.push(`pageerror: ${err.message}`));
    tvPage.on('console', (msg) => {
      if (msg.type() === 'error') tvErrors.push(`console.error: ${msg.text()}`);
    });

    try {
      await tvPage.goto('/tv');
      await expect(tvPage.locator('#pairForm')).toBeVisible();
      await expect(tvPage.locator('#totalSales')).toHaveCount(0);

      // 2. 总监登录管理中枢，进入「电视大屏」（/tv-control）生成 6 位配对码并截图 35
      await login(page, ACCOUNTS.admin);
      await gotoDesktopTab(page, '电视大屏');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('电视大屏');

      await page.getByLabel('新设备备注').fill('办公室主电视');
      await page.getByRole('button', { name: '生成 6 位配对码' }).click();
      const pairCodeEl = page.getByTestId('tv-pair-code');
      await expect(pairCodeEl).toBeVisible();
      const pairCode = (await pairCodeEl.textContent())?.trim() || '';
      expect(pairCode).toMatch(/^\d{6}$/);
      await saveShot(page, '35-tv-control-panel.png', true);

      // 3. 1080p 电视上下文输入配对码进入 /tv，验证固定新版、业绩目标 344,680 / 部门 172,340、会籍「到访」与无客户姓名泄露
      await tvPage.locator('#pairCode').fill(pairCode);
      await tvPage.locator('#pairSubmit').click();
      await expect(tvPage).toHaveURL(/\/tv\/?$/);
      await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
      await expect(tvPage.locator('#totalFoot')).toContainText('业绩目标 344,680');
      await expect(tvPage.locator('#deptHero')).toContainText('业绩目标 172,340');
      await expect(tvPage.locator('#wlBrief')).toContainText('到访');
      await expect(tvPage.locator('#wlSyncBadge')).toContainText('工作量同步于');
      // 严禁出现总监口径、旧周年庆数值、百分比目标文案或客户姓名字段
      const bodyText = await tvPage.locator('#stage').innerText();
      expect(bodyText).not.toContain('130%');
      expect(bodyText).not.toContain('140%');
      expect(bodyText).not.toContain('基线');
      expect(bodyText).not.toContain('冲刺');
      expect(bodyText).not.toContain('320,060');
      expect(bodyText).not.toContain('160,030');
      expect(bodyText).not.toContain('114,300');
      expect(bodyText).not.toContain('160,020');
      expect(bodyText).not.toContain('373,000');
      expect(bodyText).not.toContain('客户 ');
      const assertModern = async () => {
        await expect(tvPage.locator('body')).toHaveAttribute('data-skin', 'modern');
        await expect(tvPage.locator('#skinToggle')).toHaveCount(0);
        await expect(tvPage.locator('.ref-hero')).toBeVisible();
        await expect(tvPage.locator('.ref-deal-head')).toContainText('属性');
        await expect(tvPage.locator('.ref-deal-head')).not.toContainText('客户');
      };
      await assertModern();
      const started = Date.now();
      for (const minutes of [16, 31]) {
        const nextSnapshot = tvPage.waitForResponse(response =>
          response.url().includes('/api/tv/snapshot') && response.ok()
        );
        await tvPage.clock.setFixedTime(started + minutes * 60_000);
        await nextSnapshot;
        await assertModern();
        await saveShot(tvPage, `tv-modern-${minutes}min-1080p.png`);
      }
      await tvPage.clock.setFixedTime(Date.now());
      await tvPage.reload();
      await assertModern();
      await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
      await saveShot(tvPage, '33-tv-modern-1080p.png');

      // 5. 总监从 /tv-control 发射测试喜报，验证 #pop.show 弹窗出现「测试单 · 不计入统计」且总业绩金额不变，截图 34
      const totalBefore = (await tvPage.locator('#totalSales').textContent())?.trim() || '';
      expect(totalBefore).not.toBe('0');
      await page.getByLabel('演练金额（元）').fill('6688');
      await page.getByRole('button', { name: '发射测试喜报' }).click();
      await expect(page.getByText(/已发送测试喜报队列/)).toBeVisible();

      // 等待大屏轮询（≤4s）弹出喜报弹窗
      await expect(tvPage.locator('#pop.show')).toBeVisible({ timeout: 10_000 });
      await expect(tvPage.locator('#popTest.on')).toBeVisible();
      await expect(tvPage.locator('#popTest')).toHaveText('测试单 · 不计入统计');
      await expect(tvPage.locator('#popAmt')).toContainText('6,688');
      await expect(tvPage.locator('#audioPrompt')).toBeVisible();
      const attempts = () => tvPage.evaluate(() => (window as any).__tvPlayAttempts);
      expect(await attempts()).toBe(1);
      await tvPage.keyboard.press('Enter');
      await expect(tvPage.locator('#audioPrompt')).toBeHidden();
      await tvPage.keyboard.press('a');
      expect(await attempts()).toBe(2);
      await saveShot(tvPage, '34-tv-celebration-popup-1080p.png');

      // 验证总业绩数字未被测试单改变
      const totalAfter = (await tvPage.locator('#totalSales').textContent())?.trim() || '';
      expect(totalAfter).toBe(totalBefore);

      // 6. 总监一键撤销设备授权：先弹出点名设备的二次确认弹窗，确认后电视刷新 /tv 自动回到配对页
      await page.getByRole('button', { name: '刷新列表' }).click();
      const targetRow = page.locator('tbody tr', { hasText: '办公室主电视' }).first();
      await expect(targetRow).toContainText('已配对');
      await targetRow.getByRole('button', { name: '一键撤销' }).click();
      const revokeModal = page.getByTestId('tv-revoke-confirm-modal');
      await expect(revokeModal).toBeVisible();
      await expect(revokeModal).toContainText('办公室主电视');
      await expect(targetRow).toContainText('已配对');
      await revokeModal.getByTestId('tv-revoke-confirm-btn').click();
      await expect(revokeModal).toHaveCount(0);
      await expect(targetRow).toContainText('已撤销');

      await tvPage.goto('/tv');
      await expect(tvPage.locator('#pairForm')).toBeVisible();
      await expect(tvPage.locator('#totalSales')).toHaveCount(0);

      expect(tvErrors, tvErrors.join('\n')).toEqual([]);
    } finally {
      await tvContext.close();
      await tvBrowser.close();
    }
  });

  test('多视口自适应缩放零裁切（960×540 / 960×480 / 1280×720 / 1920×1080 / 3840×2160）+ 自动轮询恢复 + 喜报音频隔离 + 喜报全屏居中', async ({ page }, info) => {
    const { baseURL, launchOptions } = info.project.use;

    // 1. 总监生成一次性配对码
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '电视大屏');
    await page.getByLabel('新设备备注').fill('小米电视真机视口回归');
    await page.getByRole('button', { name: '生成 6 位配对码' }).click();
    const pairCode = (await page.getByTestId('tv-pair-code').textContent())?.trim() || '';
    expect(pairCode).toMatch(/^\d{6}$/);

    const tvBrowser = await chromium.launch(launchOptions);
    const tvContext = await tvBrowser.newContext({
      baseURL,
      viewport: { width: 960, height: 480 },
      deviceScaleFactor: 2,
      serviceWorkers: 'block'
    });
    await tvContext.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === new URL(String(baseURL)).port
        ? route.continue()
        : route.abort();
    });

    // 模拟电视浏览器自动播放策略拦截：首次自动调用 play() 抛 NotAllowedError，后续用户按键/点击后放行
    await tvContext.addInitScript(() => {
      let allowPlayback = false;
      (window as unknown as { __tvPlayAttempts: number }).__tvPlayAttempts = 0;
      const pauses = { count: 0 };
      (window as any).__tvAudioPauses = pauses;
      HTMLMediaElement.prototype.pause = () => { pauses.count++; };
      const unlockFlag = () => { allowPlayback = true; };
      window.addEventListener('keydown', unlockFlag, true);
      window.addEventListener('click', unlockFlag, true);
      HTMLMediaElement.prototype.play = function () {
        (window as unknown as { __tvPlayAttempts: number }).__tvPlayAttempts += 1;
        if (!allowPlayback) {
          const err = new Error('play() failed because the user did not interact with the document first.');
          err.name = 'NotAllowedError';
          return Promise.reject(err);
        }
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
    });

    const tvPage = await tvContext.newPage();
    const tvErrors: string[] = [];
    let expected502Error = false;
    tvPage.on('pageerror', (err) => tvErrors.push(`pageerror: ${err.message}`));
    tvPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (expected502Error && text.includes('status of 502')) return;
        tvErrors.push(`console.error: ${text}`);
      }
    });

    let snapshotCount = 0;
    let injectSingle502 = false;
    let latestSeq = 0;
    let events: Array<Record<string, unknown>> = [];
    let revokedIds: string[] = [];
    const playAttempts = () => tvPage.evaluate(() => (window as any).__tvPlayAttempts);
    const realEvent = (seq: number, id: string) => ({
      seq, event_id: id, source: 'realtime', is_test: false, created_at: new Date().toISOString(),
      staff_name: id, dept: '会籍部', product_name: '回归专用商品',
      attribute: '新客', amount: 2000, deal_type: 'new'
    });
    await tvPage.route('**/api/tv/snapshot*', async (route) => {
      snapshotCount += 1;
      if (injectSingle502) {
        injectSingle502 = false;
        await route.fulfill({
          status: 502,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ success: false, code: 'UPSTREAM_UNAVAILABLE', message: '模拟上游瞬断' })
        });
        return;
      }
      const upstream = await route.fetch();
      const json = await upstream.json();
      json.data.tv = { latest_seq: latestSeq, events, revoked_event_ids: revokedIds };
      await route.fulfill({ response: upstream, json });
    });

    try {
      // 2. 在 960×480（模拟小米电视 DPR=2 + 浏览器顶部工具栏）配对并进入大屏
      await tvPage.goto('/tv');
      await tvPage.locator('#pairCode').fill(pairCode);
      await tvPage.locator('#pairSubmit').click();
      await expect(tvPage).toHaveURL(/\/tv\/?$/);

      // 断言数据完整加载（非 0、部门与排行榜有数据、实时成交流有成交记录、诊断角标隐藏）
      await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
      await expect(tvPage.locator('#deptHero')).toContainText('会籍部');
      await expect(tvPage.locator('#deptHero')).toContainText('泳训部');
      await expect(tvPage.locator('#rankListM .rk').first()).toBeVisible();
      await expect(tvPage.locator('#rankListS .rk').first()).toBeVisible();
      await expect(tvPage.locator('#ticker .ref-deal-row').first()).toBeVisible();
      await expect(tvPage.locator('#tvDiagBadge')).toBeHidden();

      // 空闲、手势解锁均不能触发播放；不再提供独立静音设置按钮。
      await expect(tvPage.locator('#audioPrompt')).toBeHidden();
      await expect(tvPage.locator('#audioToggle')).toHaveCount(0);
      await tvPage.keyboard.press('Enter');
      expect(await playAttempts()).toBe(0);

      // 4. 逐一验收 4 种目标视口：零溢出 + 全部关键板块完整在视口内 + 落盘截图
      const modernSelectors = [
        'header',
        '.kpi.big',
        '.kpis .kpi:nth-child(2)',
        '#deptHero',
        '#mixWrap',
        '#ticker',
        '.ref-rank-membership',
        '.ref-rank-swim',
        '#wlBrief',
        '.ref-work-rank',
        '#tvControls'
      ];
      const viewports: Array<{ width: number; height: number; shot: string }> = [
        { width: 960, height: 480, shot: 'tv-960x480-modern.png' },
        { width: 960, height: 540, shot: 'tv-960x540-modern.png' },
        { width: 1280, height: 720, shot: 'tv-1280x720-modern.png' },
        { width: 1920, height: 1080, shot: 'tv-1920x1080-modern.png' },
        { width: 3840, height: 2160, shot: 'tv-3840x2160-modern.png' }
      ];

      for (const vp of viewports) {
        await tvPage.setViewportSize({ width: vp.width, height: vp.height });
        await tvPage.waitForTimeout(250);
        await assertAllPanelsInsideViewport(tvPage, vp.width, vp.height, ['#stage', ...modernSelectors]);
        await expect(tvPage.locator('body')).toHaveAttribute('data-render-mode', 'native');
        await saveShot(tvPage, vp.shot, false, TV_FIX_SHOT_DIR);
      }

      await tvPage.setViewportSize({ width: 960, height: 480 });
      await expect(tvPage.locator('body')).toHaveAttribute('data-skin', 'modern');
      await expect(tvPage.locator('#skinToggle')).toHaveCount(0);

      // 以超出容器高度的会籍榜确认新版保留榜内滚动。
      const rankScroll = await tvPage.evaluate(async () => {
        const tv = window as any;
        const original = tv.RANK_ALL;
        const list = document.getElementById('rankListM')!;
        try {
          const staff = original.find((row: { role: string }) => row.role === 'sales');
          tv.RANK_ALL = Array.from({ length: 40 }, (_, index) => ({
            ...staff, name: `滚动回归 ${index + 1}`
          }));
          tv.renderRank();
          const before = getComputedStyle(list).transform;
          await new Promise(resolve => setTimeout(resolve, 250));
          return { name: getComputedStyle(list).animationName, before, after: getComputedStyle(list).transform };
        } finally {
          tv.RANK_ALL = original;
          tv.renderRank();
        }
      });
      expect(rankScroll.name).toBe('marquee');
      expect(rankScroll.after).not.toBe(rankScroll.before);

      // 5. 断言自动轮询持续多次触发 + 瞬断 502 时显示诊断角标并在下一轮自动恢复隐藏
      expected502Error = true;
      injectSingle502 = true;
      latestSeq = 1;
      events = [realEvent(1, 'disconnected')];
      await expect(tvPage.locator('#tvDiagBadge')).toBeVisible({ timeout: 8_000 });
      await expect(tvPage.locator('#tvDiagBadge')).toContainText('HTTP 502');
      await expect(tvPage.locator('#tvDiagBadge')).toBeHidden({ timeout: 8_000 });
      expected502Error = false;
      expect(snapshotCount).toBeGreaterThanOrEqual(3);
      // 瞬断恢复不再跳到 latest_seq：断线期间发生的事件在下一轮成功快照补播。
      await expect(tvPage.locator('#pop.show')).toBeVisible({ timeout: 8_000 });
      await expect(tvPage.locator('#popWho')).toHaveText('disconnected');
      expect(await playAttempts()).toBe(1);
      revokedIds = ['disconnected'];
      await expect(tvPage.locator('#pop.show')).toHaveCount(0, { timeout: 8_000 });
      revokedIds = [];
      events = [];
      latestSeq = 1;

      // 6. 断言喜报全屏动效在 960×480 与 1920×1080 均 100% 居中完整显示零裁切
      await tvPage.setViewportSize({ width: 960, height: 480 });
      await tvPage.locator('#testCelebBtn').click();
      await expect(tvPage.locator('#pop.show')).toBeVisible({ timeout: 3_000 });
      await expect(tvPage.locator('#popTest.on')).toHaveText('测试单 · 不计入统计');
      const testHoldMs = Number(await tvPage.locator('#pop').getAttribute('data-hold-ms'));
      expect(testHoldMs).toBeGreaterThanOrEqual(16000);
      expect(testHoldMs).toBeLessThanOrEqual(30000);
      await tvPage.waitForTimeout(750);
      await assertAllPanelsInsideViewport(tvPage, 960, 480, ['#pop', '#pop .card', '#tvControls']);
      await saveShot(tvPage, 'tv-celebration-960x480.png', false, TV_FIX_SHOT_DIR);

      await tvPage.setViewportSize({ width: 1920, height: 1080 });
      await tvPage.waitForTimeout(350);
      await assertAllPanelsInsideViewport(tvPage, 1920, 1080, ['#pop', '#pop .card', '#tvControls']);
      await saveShot(tvPage, 'tv-celebration-1920x1080.png', false, TV_FIX_SHOT_DIR);

      expect(await playAttempts()).toBe(2);
      await expect(tvPage.locator('#audioPrompt')).toBeHidden();
      await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
      await tvPage.reload();
      await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
      await expect(tvPage.locator('#pop.show')).toHaveCount(0);
      expect(await playAttempts()).toBe(0);

      // 两条真实事件乱序到达，第一条重复投递，手势解锁后允许播放。
      latestSeq = 4;
      events = [realEvent(4, 'order-b'), realEvent(2, 'order-a'), realEvent(3, 'order-a')];
      await expect(tvPage.locator('#pop.show')).toBeVisible();
      await expect(tvPage.locator('#audioPrompt')).toBeVisible();
      expect(await playAttempts()).toBe(1);
      await tvPage.locator('#audioPrompt').click();
      await expect(tvPage.locator('#audioPrompt')).toBeHidden();
      expect(await playAttempts()).toBe(2);
      await expect(tvPage.locator('#popTest.on')).toHaveCount(0);
      await expect(tvPage.locator('#popWho')).toHaveText('order-a');
      const pausesBefore = await tvPage.evaluate(() => (window as any).__tvAudioPauses.count);
      revokedIds = ['order-a'];
      await expect(tvPage.locator('#popWho')).toHaveText('order-b');
      expect(await tvPage.evaluate(() => (window as any).__tvAudioPauses.count)).toBeGreaterThan(pausesBefore);
      expect(await playAttempts()).toBe(3);
      revokedIds = ['order-a', 'order-b'];
      await expect(tvPage.locator('#pop.show')).toHaveCount(0);
      expect(await playAttempts()).toBe(3);

      // 刷新后历史不重播；新测试喜报按标准时长展示，同样尝试播放并在手势解锁后补播一次；页面无独立静音按钮。
      expect(await playAttempts()).toBe(3);
      revokedIds = [];
      await tvPage.reload();
      await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');
      await expect(tvPage.locator('#audioToggle')).toHaveCount(0);
      await expect(tvPage.locator('#pop.show')).toHaveCount(0);
      expect(await playAttempts()).toBe(0);
      latestSeq = 5;
      events = [{ ...realEvent(5, 'standard-test'), source: 'test', is_test: true }];
      await expect(tvPage.locator('#pop.show #popTest.on')).toBeVisible();
      const reloadTestHoldMs = Number(await tvPage.locator('#pop').getAttribute('data-hold-ms'));
      expect(reloadTestHoldMs).toBeGreaterThanOrEqual(16000);
      expect(reloadTestHoldMs).toBeLessThanOrEqual(30000);
      await expect(tvPage.locator('#audioPrompt')).toBeVisible();
      expect(await playAttempts()).toBe(1);
      await tvPage.locator('#audioPrompt').click();
      await expect(tvPage.locator('#audioPrompt')).toBeHidden();
      expect(await playAttempts()).toBe(2);
      await expect(tvPage.locator('#popTest.on')).toBeVisible();
      await expect(tvPage.locator('#totalSales')).toHaveText('29,280.9');

      expect(tvErrors, tvErrors.join('\n')).toEqual([]);
    } finally {
      await tvContext.close();
      await tvBrowser.close();
    }
  });

  test('首次快照仅补播最近窗口未见事件，旧单不回放；渲染异常不标记已消费且重试后正常展示', async ({ page }, info) => {
    const { baseURL, launchOptions } = info.project.use;
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '电视大屏');
    await page.getByLabel('新设备备注').fill('首次快照与渲染重试回归');
    await page.getByRole('button', { name: '生成 6 位配对码' }).click();
    const pairCode = (await page.getByTestId('tv-pair-code').textContent())?.trim() || '';
    expect(pairCode).toMatch(/^\d{6}$/);

    const tvBrowser = await chromium.launch(launchOptions);
    const tvContext = await tvBrowser.newContext({
      baseURL,
      viewport: { width: 960, height: 480 },
      serviceWorkers: 'block'
    });
    await tvContext.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === new URL(String(baseURL)).port
        ? route.continue()
        : route.abort();
    });
    await tvContext.addInitScript(() => {
      (window as unknown as { __tvPlayAttempts: number }).__tvPlayAttempts = 0;
      HTMLMediaElement.prototype.play = function () {
        (window as unknown as { __tvPlayAttempts: number }).__tvPlayAttempts += 1;
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
    });
    const tvPage = await tvContext.newPage();
    const tvErrors: string[] = [];
    tvPage.on('pageerror', (err) => tvErrors.push(`pageerror: ${err.message}`));
    tvPage.on('console', (msg) => {
      if (msg.type() === 'error') tvErrors.push(`console.error: ${msg.text()}`);
    });

    const makeEvent = (seq: number, id: string, createdAt: string) => ({
      seq, event_id: id, source: 'realtime', is_test: false, created_at: createdAt,
      staff_name: id, dept: '会籍部', product_name: '回归专用商品',
      attribute: '新客', amount: 2000, deal_type: 'new'
    });
    const oldEvent = makeEvent(1, 'old-order', new Date(Date.now() - 10 * 60 * 1000).toISOString());
    const recentEvent = makeEvent(2, 'recent-order', new Date().toISOString());
    let latestSeq = 2;
    let events: Array<Record<string, unknown>> = [];
    let revokedIds: string[] = [];
    let initialServed = false;
    const snapshotUrls: string[] = [];
    await tvPage.route('**/api/tv/snapshot*', async (route) => {
      const url = route.request().url();
      snapshotUrls.push(url);
      const upstream = await route.fetch();
      const json = await upstream.json();
      if (!initialServed && url.includes('initial=1')) {
        initialServed = true;
        json.data.tv = { latest_seq: 2, events: [oldEvent, recentEvent], revoked_event_ids: [] };
      } else {
        json.data.tv = { latest_seq: latestSeq, events, revoked_event_ids: revokedIds };
      }
      await route.fulfill({ response: upstream, json });
    });
    const playAttempts = () => tvPage.evaluate(() => (window as unknown as { __tvPlayAttempts: number }).__tvPlayAttempts);
    const seenIds = () => tvPage.evaluate(() => {
      const raw = window.localStorage.getItem('huoshui-tv-seen-events-v1');
      if (!raw) return {} as Record<string, number>;
      const parsed = JSON.parse(raw);
      return (parsed && parsed.ids ? parsed.ids : parsed) as Record<string, number>;
    });

    try {
      await tvPage.goto('/tv');
      await tvPage.locator('#pairCode').fill(pairCode);
      await tvPage.locator('#pairSubmit').click();
      await expect(tvPage).toHaveURL(/\/tv\/?$/);

      // 首次快照：最近事件补播；超过 4 分钟客户端保护窗口的旧事件静默跳过并记为已消费
      await expect(tvPage.locator('#pop.show')).toBeVisible({ timeout: 8_000 });
      await expect(tvPage.locator('#popWho')).toHaveText('recent-order');
      expect(snapshotUrls.some((url) => url.includes('initial=1'))).toBe(true);
      const seenDuringPlayback = await seenIds();
      expect(seenDuringPlayback['old-order']).toBeGreaterThan(0);
      expect(seenDuringPlayback['recent-order']).toBeGreaterThan(0);

      revokedIds = ['recent-order'];
      events = [];
      await expect(tvPage.locator('#pop.show')).toHaveCount(0, { timeout: 8_000 });
      revokedIds = [];
      await expect.poll(async () => (await seenIds())['recent-order'], { timeout: 8_000 }).toBeGreaterThan(0);

      // 注入一次喜报 DOM 渲染异常：事件不得因入队即持久化 seen 而永久丢失；下一轮重试成功展示。
      await tvPage.evaluate(() => {
        const original = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function (name: string, value: string) {
          if (name === 'data-hold-ms' && (this as HTMLElement).id === 'pop') {
            Element.prototype.setAttribute = original;
            (window as unknown as { __threwRenderOnce: boolean }).__threwRenderOnce = true;
            throw new Error('模拟喜报弹窗渲染异常');
          }
          return original.call(this, name, value);
        };
      });
      latestSeq = 3;
      events = [makeEvent(3, 'render-retry', new Date().toISOString())];
      await expect(tvPage.locator('#pop.show')).toBeVisible({ timeout: 8_000 });
      await expect(tvPage.locator('#popWho')).toHaveText('render-retry');
      await expect.poll(playAttempts, { timeout: 10_000 }).toBe(2);
      expect(await tvPage.evaluate(() => (window as unknown as { __threwRenderOnce?: boolean }).__threwRenderOnce)).toBe(true);
      const seenBeforeFinish = await seenIds();
      expect(seenBeforeFinish['render-retry']).toBeGreaterThan(0);

      revokedIds = ['render-retry'];
      events = [];
      await expect(tvPage.locator('#pop.show')).toHaveCount(0, { timeout: 8_000 });
      await expect.poll(async () => (await seenIds())['render-retry'], { timeout: 8_000 }).toBeGreaterThan(0);
      expect(tvErrors, tvErrors.join('\n')).toEqual([]);
    } finally {
      await tvContext.close();
      await tvBrowser.close();
    }
  });
});

test('冷启动无手势、真实 MP3 playing、断网恢复和慢网内置曲目', async ({ page }) => {
  await login(page, ACCOUNTS.admin);
  let count = 1;
  let revoked: string[] = [];
  await page.route('**/api/tv/snapshot*', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.data.tv = { latest_seq: count, revoked_event_ids: revoked,
      events: Array.from({length: count}, (_, i) => ({
        seq: i+1, event_id: 'sync'+i, staff_name: 'sync'+i, created_at: new Date().toISOString(),
        amount: 100, source: 'realtime', product_name: '年卡'
      })) };
    await route.fulfill({response, json});
  });
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      (window as any).track = this;
      return play.call(this);
    };
  });
  await page.goto('/tv?shader=0');
  const pop = page.locator('#pop.show');
  await expect(pop).toBeVisible();
  const log = () => page.evaluate(() => (window as any).TV_DASHBOARD.diagnostics());
  if (await page.locator('#audioPrompt').isVisible()) {
    await expect(page.locator('#audioPrompt')).toContainText('确定');
    await page.keyboard.press('Enter');
  }
  await expect.poll(async () => (await log()).filter((x:any)=>x.kind==='playing').length).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as any).track.currentTime)).toBeGreaterThan(1.6);
  await page.context().setOffline(true);
  await expect(page.locator('#tvDiagBadge')).toContainText('离线');
  count = 2;
  revoked = ['sync0'];
  await page.context().setOffline(false);
  await expect(page.locator('#popWho')).toHaveText('sync1');
  await expect.poll(async () => (await log()).filter((x:any)=>x.kind==='playing').length).toBe(2);
  await expect(pop).toBeVisible();
  await expect(pop).toHaveCount(0, {timeout: 23000});
  expect(await page.evaluate(() => (window as any).track.paused)).toBe(true);
  console.log('media', await log());
  count = 3;
  await page.route('**/bgm-*.mp3*', async route => {
    await new Promise(resolve => setTimeout(resolve, 3600));
    await route.continue().catch(() => {});
  });
  await page.reload({waitUntil: 'domcontentloaded'});
  await expect(page.locator('#totalSales')).toBeVisible();
  await expect(pop).toBeVisible({timeout: 2400});
  await expect(page.locator('#popWho')).toHaveText('sync2');
  await expect(page.locator('#audioPrompt')).toBeHidden();
  const peak = await page.evaluate(async () => {
    const audio = (window as any).track as HTMLAudioElement;
    if (!audio.src.startsWith('blob:') || audio.muted || audio.loop || audio.volume === 0) return 0;
    const ctx = new AudioContext();
    const source = ctx.createMediaElementSource(audio);
    const analyser = ctx.createAnalyser();
    source.connect(analyser).connect(ctx.destination);
    await ctx.resume();
    await new Promise(resolve => setTimeout(resolve, 350));
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    return Math.max(...samples);
  });
  expect(peak).toBeGreaterThan(0.05);
  await page.waitForTimeout(3800);
  expect(await page.evaluate(() => (window as any).track.currentTime)).toBeGreaterThan(3.6);
  const events = await log();
  const starts = events.filter((x:any) => x.kind === 'playing');
  const shows = events.filter((x:any) => x.kind === 'show');
  expect(starts).toHaveLength(1);
  expect(shows).toHaveLength(1);
  expect(Math.abs(shows[0].at - starts[0].at)).toBeLessThan(50);
  expect(events.filter((x:any)=>x.kind==='fallback')).toHaveLength(1);
  await expect(pop).toHaveCount(0, {timeout: 16000});
  expect(await page.evaluate(() => (window as any).track.paused)).toBe(true);
  console.log('weak network', peak, await log());
});

test('2027-01 非对称分部门目标 1080p 渲染（97,000 / 108,000 / 205,000）且零 12 月残留', async ({ page }, info) => {
  await login(page, ACCOUNTS.admin);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await page.route('**/api/tv/snapshot*', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const salesTargets = ['70000', '76000', '83000', '90000', '97000'];
    const coachTargets = ['77000', '85000', '93000', '100000', '108000'];
    json.data.today = '2027-01-02';
    json.data.meta = {
      synced_at: '2027-01-02T01:00:00Z',
      range_start: '2027-01-01',
      range_end: '2027-01-02'
    };
    json.data.deals = [
      { dept: '会籍部', staff_name: '傅岩珂', deal_date: '2027-01-01', product: '月卡', card_type: '会籍卡', attribute: '新客', amount: '1000.00' },
      { dept: '泳训部', staff_name: '冯迪', deal_date: '2027-01-01', product: '私教课', card_type: '泳训课', attribute: '老客', amount: '2000.00' }
    ];
    json.data.policy = {
      ...json.data.policy,
      targetPeriod: '2027-01',
      monthlyTargets: { sales: salesTargets, coach: coachTargets },
      tvTarget: {
        period: '2027-01',
        configured: true,
        deptBaseline: '73500',
        totalBaseline: '147000',
        sprintTier: 140,
        sprintDeptTarget: '102500',
        sprintTotalTarget: '205000',
        tiers: [100, 110, 120, 130, 140],
        departments: {
          sales: { baseline: '70000', sprintTarget: '97000', tiers: salesTargets },
          coach: { baseline: '77000', sprintTarget: '108000', tiers: coachTargets }
        }
      }
    };
    json.data.tv = { latest_seq: 0, events: [], revoked_event_ids: [] };
    await route.fulfill({ response, json });
  });

  await page.goto('/tv?shader=0');
  await expect(page.locator('#actName')).toHaveText('28度活水馆 · 1月实时业绩大屏');
  await expect(page.locator('#totalSales')).toHaveText('3,000');
  await expect(page.locator('#sprintBadge')).toHaveText('业绩目标 205,000');
  await expect(page.locator('#totalFoot')).toContainText('业绩目标 205,000');
  await expect(page.locator('#daysLeft')).toHaveText('30');
  await expect(page.locator('#deptHero .dcard.m .dc-badge')).toHaveText('业绩目标 97,000');
  await expect(page.locator('#deptHero .dcard.s .dc-badge')).toHaveText('业绩目标 108,000');

  const bodyText = await page.locator('#stage').innerText();
  for (const forbidden of ['344,680', '172,340', '140%', '130%', '冲刺', '基线', '客户 ']) {
    expect(bodyText, `不应出现违禁文案: ${forbidden}`).not.toContain(forbidden);
  }
  await assertAllPanelsInsideViewport(page, 1920, 1080, ['#stage', 'header', '#deptHero', '#mixWrap', '#ticker', '#tvControls']);
  await saveShot(page, 'tv-2027-01-asymmetric-1080p.png');
  expect(errors, errors.join('\n')).toEqual([]);
});

test('浏览器真实自动播放限制下首单按键只补一次', async ({page}, info) => {
  await login(page, ACCOUNTS.admin);
  const browser = await chromium.launch({
    ...info.project.use.launchOptions,
    args: [...(info.project.use.launchOptions?.args || []), '--autoplay-policy=document-user-activation-required']
  });
  try {
    const tab = await browser.newPage({
      baseURL: info.project.use.baseURL, storageState: await page.context().storageState()
    });
    await tab.addInitScript(() => window.addEventListener('DOMContentLoaded', () =>
      (window as any).TV_DASHBOARD.triggerLocalTestCelebration()));
    await tab.goto('/tv?shader=0');
    await expect(tab.locator('#audioPrompt')).toBeVisible();
    await expect(tab.locator('#pop.show')).toBeVisible();
    await tab.keyboard.press('Enter');
    await expect.poll(() => tab.evaluate(() => (window as any).TV_DASHBOARD.isAudioUnlocked())).toBe(true);
    await tab.keyboard.press('a');
    const log = await tab.evaluate(() => (window as any).TV_DASHBOARD.diagnostics());
    console.log('gesture', log);
    expect(log.filter((x:any) => x.kind==='playing')).toHaveLength(1);
    expect(log.filter((x:any) => x.kind==='show')).toHaveLength(1);
  } finally { await browser.close(); }
});
