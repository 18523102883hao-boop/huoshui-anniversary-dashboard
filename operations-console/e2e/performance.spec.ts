import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import { ACCOUNTS, expectNoHorizontalOverflow, gotoDesktopTab, login, resetSyntheticState, shot } from './helpers';

const PUBLIC = '/assessment';

test.beforeEach(async ({ request }) => {
  await resetSyntheticState(request);
});
const managerAccount = (mobile: boolean) => {
  const phone = ['138', '0000', mobile ? '0005' : '0004'].join('');
  return { phone, password: phone.slice(-6) };
};

async function enterManager(page: Page, mobile: boolean) {
  const account = managerAccount(mobile);
  await login(page, account);
  await expect(page.getByRole('dialog')).toBeVisible();
  expect((await page.request.get(PUBLIC + '/performance')).status()).toBe(403);
  expect((await page.request.get(PUBLIC + '/tasks')).status()).toBe(403);
  expect((await page.request.get(PUBLIC + '/social-media')).status()).toBe(403);
  expect((await page.request.get(PUBLIC + '/api/performance/snapshot')).status()).toBe(403);
  expect((await page.request.get(PUBLIC + '/api/tasks')).status()).toBe(403);
  await page.getByLabel('当前密码').fill(account.password);
  await page.getByLabel('新密码', { exact: true }).fill('SyntheticManager2026');
  await page.getByLabel('确认新密码').fill('SyntheticManager2026');
  await page.getByRole('button', { name: '修改并进入' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
}

type Box = { x: number; y: number; width: number; height: number };

function boxesOverlap(a: Box, b: Box, tolerance = 1): boolean {
  return (
    a.x < b.x + b.width - tolerance &&
    a.x + a.width > b.x + tolerance &&
    a.y < b.y + b.height - tolerance &&
    a.y + a.height > b.y + tolerance
  );
}

async function verifyDesktopCountdownAndPace(
  page: Page,
  iframe: ReturnType<Page['locator']>,
  options: { checkLargeCountdown?: boolean } = {}
) {
  const frame = iframe.contentFrame();
  await expect(frame.locator('.brand p')).toHaveCount(0);
  await expect(frame.locator('.ov-status')).toHaveCount(0);
  await expect(frame.locator('#countdown')).toBeVisible();
  for (const id of ['#cdD', '#cdH', '#cdM', '#cdS']) {
    const text = (await frame.locator(id).textContent())?.trim() ?? '';
    expect(text, `${id} 必须为合法数字`).toMatch(id === '#cdD' ? /^\d+$/ : /^\d{2}$/);
  }
  if (options.checkLargeCountdown) {
    const numFontSize = await frame.locator('#countdown .cd-box .n').first().evaluate((el) =>
      parseFloat(getComputedStyle(el).fontSize)
    );
    expect(numFontSize, `1440px 下倒计时数字字号(${numFontSize}px) 必须 >= 26px`).toBeGreaterThanOrEqual(26);
  }

  const countdownBox = await frame.locator('#countdown').boundingBox();
  const brandBox = await frame.locator('.brand').boundingBox();
  const actionsBox = await frame.locator('.actions').boundingBox();
  expect(countdownBox && brandBox && actionsBox).toBeTruthy();
  expect(boxesOverlap(countdownBox!, brandBox!), '#countdown 与 .brand 不得重叠').toBe(false);
  expect(boxesOverlap(countdownBox!, actionsBox!), '#countdown 与 .actions 不得重叠').toBe(false);
  expect(boxesOverlap(brandBox!, actionsBox!), '.brand 与 .actions 不得重叠').toBe(false);

  const menuBtn = page.getByRole('button', { name: '展开导航菜单' });
  if (await menuBtn.isVisible()) {
    const menuBox = await menuBtn.boundingBox();
    expect(menuBox).toBeTruthy();
    expect(boxesOverlap(countdownBox!, menuBox!), '#countdown 与左上角菜单按钮不得重叠').toBe(false);
    expect(boxesOverlap(brandBox!, menuBox!), '.brand 与左上角菜单按钮不得重叠').toBe(false);
  }

  // 经营总览同行校验：#sync-stamp、#elapsed-days、#time-pct 必须位于 .section-head 内且与 h2#overview-title 同行
  const overviewTitleBox = await frame.locator('.section-head h2#overview-title').boundingBox();
  expect(overviewTitleBox).toBeTruthy();
  const titleCenterY = overviewTitleBox!.y + overviewTitleBox!.height / 2;
  for (const id of ['#sync-stamp', '#elapsed-days', '#time-pct']) {
    const item = frame.locator(`.section-head ${id}`);
    await expect(item, `${id} 必须位于 .section-head 内并可见`).toBeVisible();
    const box = await item.boundingBox();
    expect(box).toBeTruthy();
    const centerY = box!.y + box!.height / 2;
    expect(
      Math.abs(centerY - titleCenterY),
      `${id} 与 h2#overview-title 垂直中心差(${Math.abs(centerY - titleCenterY).toFixed(1)}px) 应保持同行`
    ).toBeLessThanOrEqual(12);
  }

  await expectNoHorizontalOverflow(page);
  const frameOverflow = await frame.locator('body').evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth
  }));
  expect(
    frameOverflow.scrollWidth,
    `iframe 横向溢出：${frameOverflow.scrollWidth} > ${frameOverflow.clientWidth}`
  ).toBeLessThanOrEqual(frameOverflow.clientWidth + 1);

  const paceBox = await frame.locator('#pace').boundingBox();
  const progressBox = await frame.locator('#pace .pace-progress').boundingBox();
  const trackBox = await frame.locator('#pace .track').boundingBox();
  expect(paceBox && progressBox && trackBox).toBeTruthy();
  expect(
    trackBox!.width,
    `.pace .track 宽度(${trackBox!.width.toFixed(1)}) 必须 >= #pace 容器宽度(${paceBox!.width.toFixed(1)}) 的 55%`
  ).toBeGreaterThanOrEqual(paceBox!.width * 0.55);
  await expect(frame.locator('#pace .marker')).toBeVisible();

  // 可点击下钻元素统一手型指针（绝不出现 help 光标）
  const clickableSelectors = [
    '.staff-row',
    '.tier-row[data-tier]',
    '[data-action="fill"]',
    '[data-action="nodays"]',
    '.mix-product.clickable',
    '.kf-list dd[data-staff]',
    '.kf-list dd[data-product]:not([data-product=""])'
  ];
  for (const selector of clickableSelectors) {
    const loc = frame.locator(selector).first();
    await expect(loc, `${selector} 应存在且可见`).toBeVisible();
    const cursor = await loc.evaluate((el) => getComputedStyle(el).cursor);
    expect(cursor, `${selector} cursor 必须为 pointer`).toBe('pointer');
  }
}

for (const role of ['admin', 'manager'] as const) {
  test(`${role} 原看板图表、区间、钻取、倒计时、时间进度条及资源隔离`, async ({ page, isMobile }) => {
    if (role === 'manager') await enterManager(page, isMobile);
    else await login(page, ACCOUNTS.admin);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(PUBLIC + '/performance');
    const file = role === 'admin' ? (isMobile ? 'boss-m.html' : 'boss.html') : (isMobile ? 'boss-mgr/index.html' : 'boss-mgr/boss.html');
    const iframe = page.locator('iframe[title="业绩看板"]');
    await expect(iframe).toHaveAttribute('src', PUBLIC + '/performance/' + file);
    const frame = iframe.contentFrame();
    await expect(frame.locator('#dashboard')).toBeVisible();
    await expect(frame.locator('.december-target')).toContainText(role === 'admin' ? '140% · 单部门 160,020' : '130% · 单部门 160,030');
    await expect(frame.locator('#trend').locator(isMobile ? 'svg' : 'canvas, svg').first()).toBeVisible();
    await expect(frame.locator('#mix').locator('canvas, svg').first()).toBeVisible();

    // 默认态倒计时与时间进度条验收
    await expect(frame.locator('#countdown')).toBeVisible();
    await expect(frame.locator('#cdLabel')).toContainText('本月收官');
    if (isMobile) {
      await expect(frame.locator('.masthead-meta')).toHaveCount(0);
      await expect(frame.locator('.ov-status')).toHaveCount(0);
      await expect(frame.locator('#sync-stamp')).toBeVisible();
      await expect(frame.locator('#elapsed-days')).toBeVisible();
      await expect(frame.locator('#time-pct')).toBeVisible();
      for (const id of ['#cdD', '#cdH', '#cdM', '#cdS']) {
        const text = (await frame.locator(id).textContent())?.trim() ?? '';
        expect(text, `${id} 必须为合法数字`).toMatch(id === '#cdD' ? /^\d+$/ : /^\d{2}$/);
      }
      const cdBox = await frame.locator('#countdown').boundingBox();
      expect(cdBox).toBeTruthy();
      expect(cdBox!.height, '手机端倒计时应保持单行紧凑').toBeLessThanOrEqual(56);
      await expect(frame.locator('#pace .track')).toBeVisible();
      await expect(frame.locator('#pace .marker')).toBeVisible();
      const paceBox = await frame.locator('#pace').boundingBox();
      const trackBox = await frame.locator('#pace .track').boundingBox();
      expect(paceBox && trackBox).toBeTruthy();
      expect(trackBox!.width).toBeGreaterThanOrEqual(paceBox!.width * 0.75);
      await expectNoHorizontalOverflow(page);
      const frameOverflow = await frame.locator('body').evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      }));
      expect(frameOverflow.scrollWidth).toBeLessThanOrEqual(frameOverflow.clientWidth + 1);
      await shot(page, role === 'admin' ? '28-director-perf-countdown-mobile' : '29-manager-perf-countdown-mobile');
    } else {
      // 1440×900 视口校验与截图
      await verifyDesktopCountdownAndPace(page, iframe, { checkLargeCountdown: true });
      await shot(page, role === 'admin' ? '26-director-perf-countdown-1440' : '27-manager-perf-countdown-1440');

      // 验证首屏关键事实卡内联可点项下钻弹窗正常
      await frame.locator('[data-action="fill"]').first().click();
      await expect(frame.getByRole('dialog')).toBeVisible();
      await frame.locator('#modal-close').click();
      await expect(frame.getByRole('dialog')).toBeHidden();

      // 1280×800 常见笔记本视口零重叠、零溢出与进度条宽度校验
      await page.setViewportSize({ width: 1280, height: 800 });
      await verifyDesktopCountdownAndPace(page, iframe);
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    // 员工详情弹窗重构验收（桌面 6 列 KPI + 单行横表；手机 3×2 KPI + 两列表；零元空单已过滤）
    const firstCoachRow = frame.locator('#ranking-coach .staff-row').first();
    await expect(firstCoachRow).toBeVisible();
    await firstCoachRow.click();
    const staffDialog = frame.getByRole('dialog');
    await expect(staffDialog).toBeVisible();
    const modalSubText = (await frame.locator('#modal-sub').textContent()) ?? '';
    expect(modalSubText, '#modal-sub 必须精简为区间与填报天数').toContain('区间 2026-12-01 至 2026-12-31 · 填报 1 天');
    expect(modalSubText, '#modal-sub 不得包含旧版工作量拼接').not.toContain('工作量：');
    await expect(frame.locator('.modal-kpi-grid')).toBeVisible();
    await expect(frame.locator('.modal-kpi-grid .modal-kpi')).toHaveCount(6);
    await expect(frame.locator('.modal-kpi-grid')).toContainText('1 笔');
    await expect(frame.locator('.modal-work-table')).toBeVisible();
    if (isMobile) {
      await expect(frame.locator('.modal-work-table thead th')).toHaveCount(2);
      await expect(frame.locator('.modal-work-table tbody tr')).toHaveCount(7);
    } else {
      await expect(frame.locator('.modal-table-scroll .modal-work-table thead th')).toHaveCount(7);
      await expect(frame.locator('.modal-table-scroll .modal-work-table tbody tr')).toHaveCount(1);
    }
    await expect(frame.locator('.modal-deals-table')).toBeVisible();
    await expect(frame.locator('.modal-deals-table tbody tr')).toHaveCount(1);
    await expect(staffDialog).not.toContainText('零元占位单');
    await expectNoHorizontalOverflow(page);
    const modalFrameOverflow = await frame.locator('body').evaluate(() => ({
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      boxScrollWidth: document.querySelector('.modal-box')?.scrollWidth ?? 0,
      boxClientWidth: document.querySelector('.modal-box')?.clientWidth ?? 0
    }));
    expect(modalFrameOverflow.docScrollWidth).toBeLessThanOrEqual(modalFrameOverflow.docClientWidth + 1);
    expect(modalFrameOverflow.boxScrollWidth).toBeLessThanOrEqual(modalFrameOverflow.boxClientWidth + 1);
    if (role === 'admin') {
      await shot(page, isMobile ? '31-director-staff-modal-mobile' : '30-director-staff-modal-desktop');
    }
    await frame.locator('#modal-close').click();
    await expect(staffDialog).toBeHidden();

    // 总监五档「双部门合计 / 合计」弹窗副标题合计目标校验
    if (role === 'admin') {
      const totalTierRow = frame.locator('.tier-block.total .tier-row[data-tier="100"]').first();
      await expect(totalTierRow).toBeVisible();
      await totalTierRow.click();
      await expect(staffDialog).toBeVisible();
      await expect(frame.locator('#modal-sub')).toContainText('合计目标');
      await expect(frame.locator('#modal-sub')).toContainText('还差');
      await frame.locator('#modal-close').click();
      await expect(staffDialog).toBeHidden();
    }

    // 日报核验差额轻表校验
    if (isMobile) {
      await frame.locator('#daily-variance summary').click();
      await expect(frame.locator('#daily-variance .audit-variance-table')).toBeVisible();
      await expect(frame.locator('#daily-variance .audit-variance-table thead th')).toHaveCount(4);
      const auditOverflow = await frame.locator('body').evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      }));
      expect(auditOverflow.scrollWidth).toBeLessThanOrEqual(auditOverflow.clientWidth + 1);
    } else {
      await expect(frame.locator('.audit-variance-table')).toBeVisible();
      await expect(frame.locator('.audit-variance-table thead th')).toHaveCount(6);
    }

    // 周期/区间联动校验：本周 -> 2027 全年 -> 切回 2026-12 本月
    await frame.locator('[data-range="week"]').click();
    await expect(frame.locator('#cdLabel')).toContainText('本周收官');
    await expect(frame.locator('#dashboard')).toBeVisible();

    await frame.locator('.mix-product.clickable').first().click();
    await expect(frame.getByRole('dialog')).toBeVisible();
    await expect(frame.getByRole('dialog')).toContainText('合成产品');
    await expect(frame.locator('#modal-sub')).not.toContainText('点击按日期倒序');
    await frame.locator('#modal-close').click();

    await frame.locator('[data-range="yesterday"]').click();
    await expect(frame.locator('#period')).toContainText('2026-12-15');
    await expect(frame.locator('#cdLabel')).toContainText('本月收官');

    await frame.locator('[data-view="year"]').click();
    await expect(frame.locator('#cdLabel')).toContainText('2027 开局');
    await expect(frame.locator('#annual .tiers, #tiers').first()).toContainText('140%');

    await frame.locator('#refresh').click();
    await expect(frame.locator('#dashboard')).toBeVisible();

    await frame.locator('[data-view="month"]').click();
    await frame.locator('[data-range="month"]').click();
    await expect(frame.locator('#cdLabel')).toContainText('本月收官');
    await expect(frame.locator('#dashboard')).toBeVisible();

    const response = await page.request.get(PUBLIC + '/api/performance/snapshot?scope=' + (role === 'admin' ? 'manager' : 'director'));
    expect(response.status()).toBe(200);
    const { data } = await response.json();
    expect(data.scope).toBe(role === 'admin' ? 'director' : 'manager');
    expect(data.policy.december.amount).toBe(role === 'admin' ? '160020' : '160030');
    const forbidden = role === 'admin'
      ? ['boss-mgr/boss.html', 'boss-mgr/assets/boss-mgr.js', 'boss-mgr/assets/countdown.css', 'boss-mgr/assets/countdown.js']
      : ['boss.html', 'boss-m.html', 'assets/boss-m.js', 'assets/countdown.css', 'assets/countdown.js'];
    for (const asset of forbidden) expect((await page.request.get(PUBLIC + '/performance/' + asset)).status()).toBe(403);
    if (role === 'manager') {
      // 经理业务权限放开：可正常访问任务盯办、体测总览、体测中心、学员名册、教练团队（200）
      for (const route of ['/tasks', '/api/tasks', '/overview', '/assessment', '/students', '/coaches', '/api/assessment/bootstrap', '/api/hub/students', '/api/hub/admin/coaches', '/api/hub/overview']) {
        expect((await page.request.get(PUBLIC + route)).status(), `经理应可访问 ${route}`).toBe(200);
      }
      // 经理护栏：禁止重置或停用总监账号（403）
      expect((await page.request.post(PUBLIC + '/api/hub/admin/coaches/demo_admin/reset-password', { data: {} })).status()).toBe(403);
      expect((await page.request.post(PUBLIC + '/api/hub/admin/coaches/demo_admin/toggle-web-access', { data: { disabled: true } })).status()).toBe(403);
    }
    expect(errors).toEqual([]);
  });
}

test('教练直达及匿名资源请求在服务端拒绝', async ({ page }) => {
  expect((await page.request.get(PUBLIC + '/performance/boss.html')).status()).toBe(401);
  await login(page, ACCOUNTS.coach);
  for (const route of ['/performance', '/tasks', '/social-media', '/performance/boss.html', '/performance/boss-mgr/index.html', '/api/performance/snapshot', '/api/tasks']) {
    expect((await page.request.get(PUBLIC + route)).status()).toBe(403);
  }
  await expect(page.locator('.sidebar-nav').getByText(/业绩看板|任务盯办|营销增长|社媒管理/)).toHaveCount(0);
  expect((await page.request.get(PUBLIC + '/api/assessment/bootstrap')).status()).toBe(200);
});

async function paste(page: Page, value: string) {
  await page.getByLabel('粘贴本机服务链接').evaluate((input, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, value);
}

const MOCK_EMBED_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>麦田社媒工作台</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; padding: 28px 32px;
      background: radial-gradient(ellipse at 18% 0%, #102a58 0%, #020617 62%);
      color: #e6f2ff; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    }
    .panel {
      border: 1px solid #23446a; border-radius: 14px; padding: 22px 24px;
      background: linear-gradient(145deg, #102344, rgba(8, 19, 42, 0.96));
    }
    .title { margin: 0 0 8px; font-size: 20px; font-weight: 650; color: #e6f2ff; }
    .sub { margin: 0 0 18px; font-size: 13px; color: #9bb2d4; }
    .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
    .kpi { border: 1px solid rgba(34, 211, 238, 0.28); border-radius: 12px; padding: 16px; background: rgba(7, 21, 44, 0.85); }
    .kpi b { display: block; font-size: 26px; color: #22d3ee; margin-top: 6px; }
  </style>
</head>
<body>
  <div class="panel" data-testid="mock-maitian-embed">
    <h2 class="title">麦田社媒管理工作台（本机内嵌模拟视图）</h2>
    <p class="sub">仅用于本地自动化验收：验证全宽 iframe 加载、工具条避让与深蓝视觉统一。</p>
    <div class="grid">
      <div class="kpi">本周待发选题<b>12</b></div>
      <div class="kpi">已排期短视频<b>8</b></div>
      <div class="kpi">互动回复率<b>96%</b></div>
    </div>
  </div>
</body>
</html>`;

test('社媒桌面全宽内嵌、刷新、切换账号、离线提示、非法地址及无密钥探测', async ({ page, context, isMobile }) => {
  test.skip(isMobile, '使用桌面会话验证全宽内嵌与跨账号本地存储隔离');
  const first = 'http://127.0.0.1:8787/?key=synthetic-first';
  const second = 'http://127.0.0.1:8787/?key=synthetic-second';
  const probes: string[] = [];
  const embedRequests: string[] = [];
  let serviceOnline = false;

  await context.route('http://127.0.0.1:8787/**', (route) => {
    const reqUrl = route.request().url();
    const parsed = new URL(reqUrl);
    if (parsed.searchParams.get('embed') === '1') {
      embedRequests.push(reqUrl);
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MOCK_EMBED_HTML });
    }
    probes.push(reqUrl);
    if (serviceOnline) {
      return route.fulfill({
        status: 200,
        headers: { 'Access-Control-Allow-Origin': '*' },
        contentType: 'text/plain; charset=utf-8',
        body: 'ok'
      });
    }
    return route.abort();
  });

  await page.addInitScript(() => {
    window.open = (...args) => {
      Reflect.set(window, '__socialOpen', args);
      return null;
    };
  });

  const consoleErrors: string[] = [];
  await login(page, ACCOUNTS.admin);
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await gotoDesktopTab(page, '社媒管理');
  await expect(page).toHaveURL(/\/assessment\/social-media$/);
  await expect(page.getByText('本机服务 · 未配置')).toBeVisible();
  await expect(page.locator('iframe[title="社媒管理（麦田）"]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'social_desktop_1440', { fullPage: false });
  expect(probes).toHaveLength(0);
  expect(consoleErrors).toHaveLength(0);

  const openBtn = page.getByRole('button', { name: '新标签打开' });
  await expect(openBtn).toBeDisabled();
  for (const url of [
    'https://127.0.0.1:8787/?key=x', 'http://localhost:8787/?key=x', 'http://127.1:8787/?key=x',
    'http://127.0.0.1:8787/x?key=x', 'http://127.0.0.1:8787/?key=x&key=y',
    'http://127.0.0.1:8787/?key=x&extra=y', 'http://127.0.0.1:8787/?key=',
    'http://127.0.0.1:8787/?key=%20', 'http://127.0.0.1:8787/?key=x#y',
    'http://127.0.0.1:8787@external.invalid/?key=x'
  ]) {
    await paste(page, url);
    await expect(openBtn).toBeDisabled();
    await expect(page.locator('iframe[title="社媒管理（麦田）"]')).toHaveCount(0);
  }

  // 粘贴有效链接后自动切入全宽内嵌视图，绝不回显明文 key
  await paste(page, first);
  const iframe = page.locator('iframe[title="社媒管理（麦田）"]');
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', `${first}&embed=1`);
  await expect(iframe).toHaveAttribute('allow', /loopback-network/);
  await expect(iframe).toHaveAttribute('allow', /local-network-access/);
  await expect(iframe.contentFrame().getByTestId('mock-maitian-embed')).toBeVisible();
  await expect(page.getByText('synthetic-first')).toHaveCount(0);
  const leakedInDom = await page.evaluate((secret) => {
    if (document.body.innerText.includes(secret)) return true;
    for (const el of document.querySelectorAll('*')) {
      for (const attr of el.attributes) {
        if (el.tagName === 'IFRAME' && attr.name === 'src') continue;
        if (attr.value.includes(secret)) return true;
      }
      if (el instanceof HTMLInputElement && el.value.includes(secret)) return true;
    }
    return false;
  }, 'synthetic-first');
  expect(leakedInDom).toBe(false);

  // 状态未知时显示可关闭提示条
  const hintBar = page.locator('.social-hint-bar');
  await expect(hintBar).toBeVisible();
  await page.getByRole('button', { name: '关闭提示' }).click();
  await expect(hintBar).toHaveCount(0);

  // 刷新整页后保持已保存状态并继续渲染内嵌视图
  await page.reload();
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', `${first}&embed=1`);
  await expect(iframe).toHaveAttribute('allow', /loopback-network/);

  // 切换服务在线并点击「刷新」：重新加载 iframe 并重新探活为「本机服务有响应」
  serviceOnline = true;
  const probesBeforeRefresh = probes.length;
  const embedsBeforeRefresh = embedRequests.length;
  await page.getByRole('button', { name: '刷新' }).click();
  await expect(page.locator('.social-toolbar').getByText('本机服务有响应')).toBeVisible();
  expect(probes.length).toBeGreaterThan(probesBeforeRefresh);
  expect(embedRequests.length).toBeGreaterThan(embedsBeforeRefresh);
  await expect(iframe.contentFrame().getByTestId('mock-maitian-embed')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, '11c-admin-social-embed');

  // 点击「新标签打开」使用原链接（不含 embed=1）兜底打开
  await page.getByRole('button', { name: '新标签打开' }).click();
  expect(await page.evaluate(() => Reflect.get(window, '__socialOpen'))).toEqual([first, '_blank', 'noopener,noreferrer']);

  // 点击「更换链接」进入粘贴卡片且不回显明文，「取消」返回内嵌视图
  await page.getByRole('button', { name: '更换链接' }).click();
  await expect(iframe).toHaveCount(0);
  await expect(page.getByLabel('粘贴本机服务链接')).toHaveValue('');
  await expect(page.getByText('synthetic-first')).toHaveCount(0);
  await page.getByRole('button', { name: '取消' }).click();
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', `${first}&embed=1`);

  // 所有无密钥探活请求必须严格等于根路径（不含任何 key 参数）
  expect(probes.length).toBeGreaterThan(0);
  expect(probes.every((url) => url === 'http://127.0.0.1:8787/')).toBe(true);

  // 跨账号隔离：经理看不到总监链接，可独立保存并清除
  await page.request.post('/api/auth/logout');
  await enterManager(page, false);
  await page.goto(PUBLIC + '/social-media');
  await expect(iframe).toHaveCount(0);
  await expect(openBtn).toBeDisabled();
  await paste(page, second);
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', `${second}&embed=1`);
  await page.getByRole('button', { name: '清除链接' }).click();
  await expect(iframe).toHaveCount(0);
  await expect(openBtn).toBeDisabled();

  // 切回总监账号：原有链接不受影响
  await page.request.post('/api/auth/logout');
  await login(page, ACCOUNTS.admin);
  await page.goto(PUBLIC + '/social-media');
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', `${first}&embed=1`);
  expect(probes.every((url) => url === 'http://127.0.0.1:8787/')).toBe(true);
});

test('社媒手机端（390×844）不渲染本机 iframe、显示引导提示并保留管理操作', async ({ page, context, isMobile }) => {
  test.skip(!isMobile, '仅在移动端 390×844 视口执行手机端社媒验收');
  const first = 'http://127.0.0.1:8787/?key=synthetic-mobile';
  const probes: string[] = [];

  await context.route('http://127.0.0.1:8787/**', (route) => {
    probes.push(route.request().url());
    return route.abort();
  });

  await page.addInitScript(() => {
    window.open = (...args) => {
      Reflect.set(window, '__socialOpen', args);
      return null;
    };
  });

  const consoleErrors: string[] = [];
  await login(page, ACCOUNTS.admin);
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto(PUBLIC + '/social-media');
  await expect(page).toHaveURL(/\/assessment\/social-media$/);
  await expect(page.getByText('麦田社媒服务运行在电脑本机（127.0.0.1:8787），请在电脑端 Chrome 查看页内大屏')).toBeVisible();
  await expect(page.locator('iframe[title="社媒管理（麦田）"]')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // P2-4：手机端顶栏改为清晰「电脑端工具」灰蓝标 + 两个主操作（返回宣传任务 / 复制电脑端访问指引）+ 备用管理副区
  await expect(page.getByText('电脑端工具', { exact: true })).toBeVisible();
  await expect(page.getByText(/本机服务 · /)).toHaveCount(0);
  const backTasks = page.getByTestId('social-mobile-back-tasks');
  await expect(backTasks).toBeVisible();
  await expect(backTasks).toHaveAttribute('href', '/assessment/marketing?tab=tasks');
  await expect(backTasks).toContainText('返回宣传任务');
  await expect(page.getByText('本机链接备用管理（换机 / 调试用）')).toBeVisible();
  const copyGuide = page.getByTestId('social-mobile-copy-guide');
  await expect(copyGuide).toContainText('复制电脑端访问指引');
  for (const locator of [backTasks, copyGuide]) {
    const box = await locator.boundingBox();
    expect(box!.height, '手机端社媒主操作按钮高度应 >= 44px').toBeGreaterThanOrEqual(44);
  }
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await copyGuide.click();
  await expect(page.locator('.toast')).toContainText('已复制电脑端访问指引');
  const guideClip = await page.evaluate(() => navigator.clipboard.readText());
  expect(guideClip).toContain('https://www.cqbuddy.com/assessment/social-media');
  expect(guideClip).toContain('麦田社媒服务');
  await expectNoHorizontalOverflow(page);

  const openBtn = page.getByRole('button', { name: '新标签打开' });
  await expect(openBtn).toBeDisabled();
  await paste(page, first);
  await expect(page.getByLabel('粘贴本机服务链接')).toHaveValue('');
  await expect(page.getByText('synthetic-mobile')).toHaveCount(0);
  await expect(page.locator('iframe[title="社媒管理（麦田）"]')).toHaveCount(0);
  await expect(openBtn).toBeEnabled();
  await expectNoHorizontalOverflow(page);
  await shot(page, 'social_mobile_390', { fullPage: false, scale: 'css' });

  await openBtn.click();
  expect(await page.evaluate(() => Reflect.get(window, '__socialOpen'))).toEqual([first, '_blank', 'noopener,noreferrer']);

  await page.getByRole('button', { name: '清除链接' }).click();
  await expect(openBtn).toBeDisabled();
  expect(probes).toHaveLength(0);
  expect(consoleErrors).toHaveLength(0);
});
