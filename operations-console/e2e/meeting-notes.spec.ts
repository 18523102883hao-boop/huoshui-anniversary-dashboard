import { expect, test } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { expectNoHorizontalOverflow, expectReadablePrimaryButton, shot } from './helpers';

/**
 * 事项 86 · 任务盯办整合会议纪要 / 持久化白板图 / 折叠逐字文稿 双端真实浏览器验收（桌面 1440×900 + iPhone 390×844）。
 * 全部使用本机隔离 mock-server 合成数据（MOCK_TASKS_SCENARIO=meeting-notes），每个用例前重置内存种子。
 */
const PASSWORD = 'MeetingScenario2026';
const ACCOUNTS = {
  admin: '13800000000',
  coach: '13800000001',
  manager: '13800000004',
  manager2: '13800000005',
  viewer: '13800000006',
  marketingB: '13800000007'
};
const TASK_IDS = {
  managerDraft: '22222222-2222-4222-8222-222222222201',
  viewerDraft: '22222222-2222-4222-8222-222222222202',
  managerDraft2: '22222222-2222-4222-8222-222222222203',
  directorOnlyDraft: '22222222-2222-4222-8222-222222222204'
};
const SENSITIVE_NOTE = 'gm_demo_sensitive_03';
const SENSITIVE_ASSET = 'asset_demo_sensitive_03';
const REGULAR_NOTE = 'gn_demo_weekly_01';

test.beforeEach(async ({ baseURL }) => {
  const response = await fetch(new URL('/__mock__/reset', baseURL), { method: 'POST' });
  expect(response.ok, '重置会议纪要隔离 mock 种子失败').toBeTruthy();
});

async function logoutApi(page: Page) {
  await page.request.post('/assessment/api/auth/logout').catch(() => {});
}

async function loginUi(page: Page, phone: string) {
  await logoutApi(page);
  await page.goto('/assessment/');
  await expect(page.locator('.login-card')).toBeVisible();
  await page.getByLabel('手机号').fill(phone);
  await page.getByLabel('密码', { exact: true }).fill(PASSWORD);
  const loginResponse = page.waitForResponse((response) => response.url().includes('/api/auth/login') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  expect((await loginResponse).status()).toBe(200);
  await expect(page.locator('.login-card')).toHaveCount(0);
  await expect(page.locator('.app-main')).toBeVisible();
  // 等待登录后的导航与首屏数据请求稳定，避免读到上一会话残留的导航项（修复双端重复复跑时序）
  await expect(page.locator('.s4-nav-item').first()).toBeAttached();
  await page.waitForLoadState('networkidle').catch(() => {});
}

async function gotoTasks(page: Page, tab: 'tasks' | 'meetings' = 'meetings') {
  await page.goto('/assessment/tasks');
  await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
  await expect(page.getByTestId('tasks-view-tabs')).toBeVisible();
  if (tab === 'meetings') {
    await page.getByTestId('tasks-tab-meetings').click();
    await expect(page.getByTestId('tasks-tab-meetings')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('meeting-notes-section')).toBeVisible();
  } else {
    await expect(page.getByTestId('tasks-tab-execute')).toHaveAttribute('aria-selected', 'true');
  }
}

/** P0-2：总监公开会议必须先经过二次确认弹窗（列出会议标题与实际受众），确认后才写入 */
async function confirmPublishMeeting(page: Page) {
  const modal = page.getByTestId('meeting-publish-confirm-modal');
  await expect(modal).toBeVisible();
  await expect(modal).toContainText('泳训部经理、会籍部经理及白名单市场负责人将可见本场纪要、章节、逐字稿与白板图，可随时撤回');
  await modal.getByTestId('meeting-publish-confirm-btn').click();
  await expect(modal).toHaveCount(0);
}

async function expectImageLoaded(locator: Locator) {
  await expect(locator).toBeVisible();
  await expect.poll(async () => locator.evaluate((el) => {
    const img = el as HTMLImageElement;
    return img.complete ? img.naturalWidth : 0;
  }), { timeout: 15000 }).toBeGreaterThan(0);
  return locator.evaluate((el) => (el as HTMLImageElement).naturalWidth);
}

async function expandTranscript(card: Locator) {
  await expect(card.getByTestId('transcript-drawer')).toHaveCount(0);
  await expect(card.getByTestId('transcript-toggle')).toHaveAttribute('aria-expanded', 'false');
  await card.getByTestId('transcript-toggle').click();
  await expect(card.getByTestId('transcript-toggle')).toHaveAttribute('aria-expanded', 'true');
  const drawer = card.getByTestId('transcript-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByTestId('transcript-body')).toContainText('闭馆期间抖音');
  return drawer;
}

async function publishRegular02AsDirector(page: Page) {
  await loginUi(page, ACCOUNTS.admin);
  await gotoTasks(page);
  const card = page.locator('[data-testid="meeting-card"][data-note-id="gm_demo_regular_02"]');
  await expect(card.getByTestId('meeting-visibility-badge')).toHaveText('仅总监可见·待公开');
  await expect(card.getByTestId('meeting-triage-badge')).toContainText('分类提示：常规业务线索');
  await expect(card.getByTestId('meeting-triage-reason')).toContainText('仅作参考，不自动公开');
  await card.getByTestId('meeting-visibility-toggle').click();
  await confirmPublishMeeting(page);
  await expect(page.locator('.toast', { hasText: '已向经理公开该场会议' })).toBeVisible();
  await expect(card.getByTestId('meeting-visibility-badge')).toHaveText('已向经理公开');
  await expect(card.getByTestId('meeting-locked-badge')).toBeVisible();
}

async function navItemTexts(page: Page): Promise<string[]> {
  const items = page.locator('.s4-nav-item');
  await expect(items.first()).toBeAttached();
  await expect.poll(async () => (await items.allTextContents()).filter((text) => text.trim()).length).toBeGreaterThan(0);
  return (await items.allTextContents()).map((text) => text.trim());
}

async function assertMeetingCoreVisible(page: Page, card: Locator, opts: { screenshotPrefix?: string } = {}) {
  await expect(card).toContainText('周一馆务例会 · 泳训与会籍协同');
  await expect(card).toContainText('闭馆期营销安排');
  await expect(card).toContainText('约 25 分钟');
  await expect(card.getByTestId('meeting-chapters')).toContainText('闭馆期营销安排');
  await expect(card.getByTestId('meeting-quotes')).toContainText('闭馆期营销排班确认');
  // 白板配图真实加载（naturalWidth > 0，640×360 PNG），点击可放大预览
  const boardImg = card.getByTestId('meeting-board-image').first();
  const naturalWidth = await expectImageLoaded(boardImg);
  expect(naturalWidth).toBe(640);
  await card.getByTestId('meeting-board-figure').first().click();
  const lightbox = page.getByRole('dialog', { name: '会议白板图预览' });
  await expect(lightbox).toBeVisible();
  const lightboxWidth = await expectImageLoaded(lightbox.getByTestId('meeting-lightbox-image'));
  expect(lightboxWidth).toBe(640);
  await lightbox.getByRole('button', { name: '关闭' }).click();
  await expect(lightbox).toHaveCount(0);
  // 默认折叠的完整录音逐字文稿抽屉：按需拉取详情 + 关键词筛选高亮
  const drawer = await expandTranscript(card);
  const input = drawer.getByTestId('transcript-keyword-input');
  await expect(drawer.getByTestId('transcript-match-count')).toContainText('共 6 段');
  await input.fill('视频号');
  await expect(drawer.getByTestId('transcript-match-count')).toContainText('命中 1 / 6 段');
  await expect(drawer.getByTestId('transcript-body').locator('mark')).toHaveText('视频号');
  await input.fill('不存在的关键词');
  await expect(drawer.getByTestId('transcript-match-count')).toContainText('命中 0 / 6 段');
  await expect(drawer).toContainText('未找到包含');
  await input.fill('');
  await expect(drawer.getByTestId('transcript-match-count')).toContainText('共 6 段');
  await expectNoHorizontalOverflow(page);
  await expectReadablePrimaryButton(page);
  if (opts.screenshotPrefix) await shot(page, opts.screenshotPrefix);
}

/* ============================== 场景 1：0 条任务下发仍可见会议全貌 ============================== */

test('场景1 · 经理端：常规会议经总监逐场公开且 0 条任务下发（全在草稿箱）仍可见完整会议、白板图与逐字文稿', async ({ page, isMobile }) => {
  const assetResponses: Array<{ status: number; type: string; url: string }> = [];
  page.on('response', (response) => {
    if (response.url().includes('/api/tasks/meetings/') && response.url().includes('/assets/')) {
      assetResponses.push({ status: response.status(), type: response.headers()['content-type'] || '', url: response.url() });
    }
  });
  await publishRegular02AsDirector(page);
  await loginUi(page, ACCOUNTS.manager);
  await gotoTasks(page);
  const section = page.getByTestId('meeting-notes-section');
  await expect(section).toHaveAttribute('data-mode', 'manager');
  await expect(section.locator('.meeting-section-subtitle')).toContainText('总监已逐场确认公开');
  // P0-2：URL 查询参数 ?tab=meetings 可直接进入会议纪要 Tab
  await page.goto('/assessment/tasks?tab=meetings');
  await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
  await expect(page.getByTestId('tasks-tab-meetings')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('meeting-notes-section')).toBeVisible();
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(2);
  // 0 条草稿泄露、0 条私密会议、0 条 tasks（全部仍在总监草稿箱）
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toContain('组织架构调整与薪酬方案内部讨论');
  expect(bodyText).not.toContain('仅总监跟进的年度预算内部测算草稿');
  expect(bodyText).not.toContain('待审草稿');
  await expect(page.getByLabel('待下发草稿区')).toHaveCount(0);
  await expect(page.getByTestId('draft-task-card')).toHaveCount(0);
  await expect(page.locator('[data-testid="manager-my-task-card"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="manager-peer-task-card"]')).toHaveCount(0);
  const card = page.locator(`[data-testid="meeting-card"][data-note-id="${REGULAR_NOTE}"]`);
  await expect(card.getByTestId('meeting-no-assigned-tasks')).toContainText('本场暂无下发给本人的专项任务');
  await assertMeetingCoreVisible(page, card, { screenshotPrefix: `meeting-s1-manager-${isMobile ? 'mobile' : 'desktop'}` });
  expect(assetResponses.length).toBeGreaterThan(0);
  expect(assetResponses.every((item) => item.status === 200 && item.type === 'image/png' && item.url.includes('/assessment/api/tasks/meetings/'))).toBe(true);
});

test('场景1 · 冉梦婷模拟号（WEB_TASKS_VIEWER_PHONES 白名单市场部）：底栏/侧栏显示任务盯办且可见会议全貌、配图与逐字文稿', async ({ page, isMobile }) => {
  await publishRegular02AsDirector(page);
  await loginUi(page, ACCOUNTS.viewer);
  // 白名单市场部负责人默认进入任务盯办
  await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
  const items = await navItemTexts(page);
  expect(items).toContain('任务盯办');
  expect(items.join(' ')).not.toContain('经营首页');
  expect(items.join(' ')).not.toContain('客户公海');
  expect(items.join(' ')).not.toContain('经理日报');
  expect(items.join(' ')).not.toContain('电视大屏');
  if (isMobile) {
    const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
    await expect(bottomNav).toBeVisible();
    await expect(bottomNav.getByRole('link', { name: '盯办' })).toBeVisible();
  } else {
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '任务盯办' })).toBeVisible();
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '经营首页' })).toHaveCount(0);
    await expect(page.locator('.sidebar-nav').getByRole('link', { name: '客户公海' })).toHaveCount(0);
  }
  await gotoTasks(page);
  await expect(page.getByTestId('meeting-notes-section')).toHaveAttribute('data-mode', 'manager');
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(2);
  await expect(page.getByTestId('draft-task-card')).toHaveCount(0);
  await expect(page.locator('[data-testid="manager-my-task-card"]')).toHaveCount(0);
  const card = page.locator(`[data-testid="meeting-card"][data-note-id="${REGULAR_NOTE}"]`);
  await expect(card.getByTestId('meeting-no-assigned-tasks')).toContainText('本场暂无下发给本人的专项任务');
  await assertMeetingCoreVisible(page, card, { screenshotPrefix: `meeting-s1-viewer-${isMobile ? 'mobile' : 'desktop'}` });
});

/* ============================== 场景 2：下发后双角色同页协作 + 越权 403 ============================== */

test('场景2 · 总监下发后经理与冉梦婷模拟号在同一页既看会议全貌又看各自执行任务并提交凭据；湛娟模拟号与教练 403', async ({ page, isMobile }) => {
  // 1. 总监端：查看全部会议（默认仅总监可见）并可对照审定本场任务草稿
  await loginUi(page, ACCOUNTS.admin);
  await gotoTasks(page);
  const directorSection = page.getByTestId('meeting-notes-section');
  await expect(directorSection).toHaveAttribute('data-mode', 'director');
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(3);
  await expect(directorSection.locator('.meeting-section-subtitle')).toContainText('分类结果仅作提示、不自动公开');
  const sensitiveCard = page.locator(`[data-testid="meeting-card"][data-note-id="${SENSITIVE_NOTE}"]`);
  await expect(sensitiveCard.getByTestId('meeting-visibility-badge')).toHaveText('仅总监可见·待公开');
  await expect(sensitiveCard.getByTestId('meeting-triage-badge')).toContainText('分类提示：敏感人事/薪酬/架构');
  await expect(sensitiveCard.getByTestId('meeting-triage-reason')).toContainText('组织架构调整');
  const regularCardDirector = page.locator(`[data-testid="meeting-card"][data-note-id="${REGULAR_NOTE}"]`);
  await expect(regularCardDirector.getByTestId('meeting-linked-tasks')).toContainText('本场关联任务草稿与下发（4）');
  await expect(regularCardDirector.getByTestId('meeting-linked-task-card')).toHaveCount(4);
  await expect(regularCardDirector).toContainText('仅总监跟进的年度预算内部测算草稿');
  // 常规会议 regular_02 默认仅总监可见、分类仅提示；总监逐场公开后经理与白名单市场部才可见
  const regular2CardDirector = page.locator('[data-testid="meeting-card"][data-note-id="gm_demo_regular_02"]');
  await expect(regular2CardDirector.getByTestId('meeting-visibility-badge')).toHaveText('仅总监可见·待公开');
  await expect(regular2CardDirector.getByTestId('meeting-triage-badge')).toContainText('分类提示：常规业务线索');
  await expect(regular2CardDirector.getByTestId('meeting-triage-reason')).toContainText('默认仅总监可见');
  await regular2CardDirector.getByTestId('meeting-visibility-toggle').click();
  await confirmPublishMeeting(page);
  await expect(page.locator('.toast', { hasText: '已向经理公开该场会议' })).toBeVisible();
  await expect(regular2CardDirector.getByTestId('meeting-visibility-badge')).toHaveText('已向经理公开');
  await expect(regular2CardDirector.getByTestId('meeting-locked-badge')).toBeVisible();

  // 2. 总监下发 3 条草稿（经理 2 条 + 市场部负责人 1 条），仅总监可见草稿保留在草稿箱
  for (const id of [TASK_IDS.managerDraft, TASK_IDS.viewerDraft, TASK_IDS.managerDraft2]) {
    const res = await page.request.patch(`/assessment/api/tasks/${id}`, { data: { action: 'publish' } });
    expect(res.status(), `publish ${id}: ${await res.text()}`).toBe(200);
  }
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
  // 刷新后默认落「任务执行」Tab，草稿箱立即可见
  await expect(page.getByTestId('tasks-tab-execute')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-testid="draft-task-card"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="draft-task-card"]')).toContainText('仅总监跟进的年度预算内部测算草稿');
  // 切到「会议纪要」Tab 核对会议卡片与本场关联任务
  await page.getByTestId('tasks-tab-meetings').click();
  await expect(page.getByTestId('meeting-notes-section')).toBeVisible();
  await expect(regularCardDirector.getByTestId('meeting-linked-task-card')).toHaveCount(4);
  await expect(regularCardDirector.getByTestId('meeting-linked-task-card').filter({ hasText: '进行中' })).toHaveCount(3);
  await shot(page, `meeting-s2-director-${isMobile ? 'mobile' : 'desktop'}`);

  // 3. 经理（周经理）：同一页既见会议全貌又见 2 条本人执行任务；提交凭据；一键跳回来源会议纪要
  await loginUi(page, ACCOUNTS.manager);
  await gotoTasks(page);
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(2);
  await expect(page.locator('[data-testid="meeting-notes-section"]')).toBeVisible();
  const managerSection = page.getByTestId('meeting-notes-section');
  await expect(managerSection.locator('[data-testid="meeting-my-task-card"]')).toHaveCount(2);
  const managerMeetingTask = managerSection.locator('[data-testid="meeting-my-task-card"]', { hasText: '整理闭馆期抖音与视频号发布排期' });
  await expect(managerMeetingTask.getByRole('button', { name: '提交完成' })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain('仅总监跟进的年度预算内部测算草稿');
  await expect(page.getByLabel('待下发草稿区')).toHaveCount(0);
  await expect(page.getByTestId('draft-task-card')).toHaveCount(0);
  // 任务列表区同样显示本人任务，并能一键跳回来源会议纪要
  await page.getByTestId('tasks-tab-execute').click();
  await expect(page.getByTestId('tasks-tab-execute')).toHaveAttribute('aria-selected', 'true');
  const jumpButtons = page.getByTestId('task-jump-to-meeting');
  await expect(jumpButtons).toHaveCount(2);
  // P0-2：点击「查看来源会议纪要」先切到会议纪要 Tab，再滚动定位到来源会议卡片
  await jumpButtons.first().click();
  await expect(page.getByTestId('tasks-tab-meetings')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('meeting-notes-section')).toBeVisible();
  await expect.poll(async () => {
    return page.locator(`#meeting-${REGULAR_NOTE}`).evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top < window.innerHeight && rect.bottom > 0;
    });
  }, { timeout: 8000 }).toBe(true);
  // 通过会议卡片下的联动任务提交完成凭据
  await managerMeetingTask.getByRole('button', { name: '提交完成' }).click();
  const submitDialog = page.getByRole('dialog', { name: '提交完成成果' });
  await expect(submitDialog).toBeVisible();
  await submitDialog.getByLabel('完成成果说明（必填，2–500 字）').fill('已完成闭馆期抖音、小红书与视频号三平台发布排期');
  await submitDialog.getByLabel('可核查凭据（必填，2–500 字）').fill('飞书排期表 #publish-calendar-1227');
  await submitDialog.getByRole('button', { name: '提交总监验收' }).click();
  await expect(page.locator('.toast', { hasText: '等待总监验收' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
  await expect(page.getByTestId('tasks-tab-execute')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('tasks-tab-meetings').click();
  await expect(page.getByTestId('meeting-notes-section').locator('[data-testid="meeting-my-task-card"]', { hasText: '整理闭馆期抖音与视频号发布排期' })).toContainText('待验收');
  await expect(page.getByTestId('meeting-notes-section')).toContainText('闭馆期营销安排');
  const managerBoardImg = page.locator(`[data-testid="meeting-card"][data-note-id="${REGULAR_NOTE}"]`).getByTestId('meeting-board-image').first();
  expect(await expectImageLoaded(managerBoardImg)).toBe(640);
  await expectNoHorizontalOverflow(page);
  await expectReadablePrimaryButton(page);
  await shot(page, `meeting-s2-manager-${isMobile ? 'mobile' : 'desktop'}`);

  // 4. 冉梦婷模拟号（白名单市场部）：同一页既见会议全貌又见本人执行任务并提交凭据；
  //    仍无权访问经营首页数据、客户公海、经理日报、业绩看板与电视大屏
  await loginUi(page, ACCOUNTS.viewer);
  for (const forbidden of [
    '/assessment/api/hub/overview',
    '/assessment/api/performance/snapshot',
    '/assessment/api/crm-pool/bootstrap',
    '/assessment/api/manager-reports/overview',
    '/assessment/api/tv/snapshot'
  ]) {
    expect((await page.request.get(forbidden)).status(), `白名单市场部访问 ${forbidden} 应 403`).toBe(403);
  }
  expect((await page.goto('/assessment/crm-pool'))?.status()).toBe(403);
  expect((await page.goto('/assessment/manager-reports'))?.status()).toBe(403);
  await gotoTasks(page);
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(2);
  const viewerSection = page.getByTestId('meeting-notes-section');
  await expect(viewerSection.locator('[data-testid="meeting-my-task-card"]')).toHaveCount(1);
  const viewerMeetingTask = viewerSection.locator('[data-testid="meeting-my-task-card"]', { hasText: '确认开馆体验课引流活动方案' });
  await expect(viewerMeetingTask.getByRole('button', { name: '提交完成' })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain('仅总监跟进的年度预算内部测算草稿');
  await expect(page.getByTestId('draft-task-card')).toHaveCount(0);
  await viewerMeetingTask.getByRole('button', { name: '提交完成' }).click();
  const viewerDialog = page.getByRole('dialog', { name: '提交完成成果' });
  await viewerDialog.getByLabel('完成成果说明（必填，2–500 字）').fill('已确认开馆体验课引流活动与办卡优惠组合方案');
  await viewerDialog.getByLabel('可核查凭据（必填，2–500 字）').fill('飞书文档 #opening-campaign-2027');
  await viewerDialog.getByRole('button', { name: '提交总监验收' }).click();
  await expect(page.locator('.toast', { hasText: '等待总监验收' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
  await page.getByTestId('tasks-tab-meetings').click();
  await expect(page.getByTestId('meeting-notes-section').locator('[data-testid="meeting-my-task-card"]', { hasText: '确认开馆体验课引流活动方案' })).toContainText('待验收');
  await expect(page.getByTestId('meeting-notes-section')).toContainText('闭馆期营销安排');
  await expectNoHorizontalOverflow(page);
  await shot(page, `meeting-s2-viewer-${isMobile ? 'mobile' : 'desktop'}`);

  // 5. 非白名单市场部（湛娟模拟号）：导航无任务盯办，页面与全部会议/配图接口 403
  await loginUi(page, ACCOUNTS.marketingB);
  await expect(page.locator('.s4-nav-item', { hasText: '营销增长' })).toBeAttached();
  const marketingBNav = await navItemTexts(page);
  expect(marketingBNav).toContain('营销增长');
  expect(marketingBNav).not.toContain('任务盯办');
  const marketingBPage = await page.goto('/assessment/tasks');
  expect(marketingBPage?.status()).toBe(403);
  expect((await page.request.get('/assessment/api/tasks')).status()).toBe(403);
  expect((await page.request.get('/assessment/api/tasks/meetings')).status()).toBe(403);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${REGULAR_NOTE}`)).status()).toBe(403);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${REGULAR_NOTE}/assets/asset_demo_weekly_01`)).status()).toBe(403);
  expect((await page.request.patch(`/assessment/api/tasks/meetings/${SENSITIVE_NOTE}`, { data: { visibility: 'team' } })).status()).toBe(403);

  // 6. 普通教练：无任务盯办入口，页面与全部会议/配图接口 403
  await loginUi(page, ACCOUNTS.coach);
  await expect(page.locator('.s4-nav-item').first()).toBeAttached();
  const coachNav = await navItemTexts(page);
  expect(coachNav).not.toContain('任务盯办');
  const coachPage = await page.goto('/assessment/tasks');
  expect(coachPage?.status()).toBe(403);
  expect((await page.request.get('/assessment/api/tasks')).status()).toBe(403);
  expect((await page.request.get('/assessment/api/tasks/meetings')).status()).toBe(403);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${REGULAR_NOTE}`)).status()).toBe(403);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${REGULAR_NOTE}/assets/asset_demo_weekly_01`)).status()).toBe(403);
});

/* ============================== 场景 3：待审会议默认仅总监可见、旧版本拒绝与总监逐场公开/撤回 ============================== */

test('场景3 · 待审会议默认仅总监可见：经理端列表/详情/配图不可见；总监「向经理公开」后可见、「撤回为仅总监可见」后立即恢复 404', async ({ page, isMobile }) => {
  // 1. 经理端（先由总监公开另一场常规会议作为可见基线）：待审敏感会议在列表/详情/配图全部不可见
  await publishRegular02AsDirector(page);
  await loginUi(page, ACCOUNTS.manager);
  await gotoTasks(page);
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(2);
  expect(await page.locator('body').innerText()).not.toContain('组织架构调整与薪酬方案内部讨论');
  expect((await page.request.get('/assessment/api/tasks/meetings')).status()).toBe(200);
  const listBefore = await (await page.request.get('/assessment/api/tasks/meetings')).json();
  expect(listBefore.data.meetings.some((m: { noteId: string }) => m.noteId === SENSITIVE_NOTE)).toBe(false);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${SENSITIVE_NOTE}`)).status()).toBe(404);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${SENSITIVE_NOTE}/assets/${SENSITIVE_ASSET}`)).status()).toBe(404);
  await shot(page, `meeting-s3-manager-hidden-${isMobile ? 'mobile' : 'desktop'}`);

  // 2. 总监端：打开 V1 页面后后台同步 V2；旧页仍携带 V1 版本点击「向经理公开」→ 必须被拒绝并提示重新查看，不得自动重试
  await loginUi(page, ACCOUNTS.admin);
  await gotoTasks(page);
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(3);
  const sensitiveCard = page.locator(`[data-testid="meeting-card"][data-note-id="${SENSITIVE_NOTE}"]`);
  await expect(sensitiveCard.getByTestId('meeting-visibility-badge')).toHaveText('仅总监可见·待公开');
  await expect(sensitiveCard.getByTestId('meeting-triage-badge')).toContainText('分类提示：敏感人事/薪酬/架构');
  await expect(sensitiveCard.getByTestId('meeting-triage-reason')).toContainText('组织架构调整');
  expect(await expectImageLoaded(sensitiveCard.getByTestId('meeting-board-image').first())).toBe(640);
  const versionV1 = await sensitiveCard.getAttribute('data-version');
  expect(versionV1).toMatch(/^[0-9a-f]{32}$/);
  const bumpResponse = await page.request.post(`/assessment/__mock__/meetings/${SENSITIVE_NOTE}/bump`, { data: { marker: 'R10-V2' } });
  expect(bumpResponse.status()).toBe(200);
  const versionV2 = (await bumpResponse.json()).data.version as string;
  expect(versionV2).toMatch(/^[0-9a-f]{32}$/);
  expect(versionV2).not.toBe(versionV1);
  let publishPatchCount = 0;
  const publishPatchBodies: Array<Record<string, unknown>> = [];
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes(`/api/tasks/meetings/${SENSITIVE_NOTE}`)) {
      publishPatchCount += 1;
      publishPatchBodies.push((request.postDataJSON() || {}) as Record<string, unknown>);
    }
  });
  await sensitiveCard.getByTestId('meeting-visibility-toggle').click();
  // P0-2：公开前必须二次确认弹窗，确认后才发起 PATCH
  await confirmPublishMeeting(page);
  await expect(page.locator('.toast', { hasText: '会议内容已更新' })).toBeVisible();
  await expect(sensitiveCard.getByTestId('meeting-visibility-badge')).toHaveText('仅总监可见·待公开');
  await expect(sensitiveCard).toContainText('R10-V2');
  await expect(sensitiveCard).toHaveAttribute('data-version', versionV2);
  // 旧页携带实际展示的 V1 版本，被拒绝后只发过一次 PATCH，绝不自动重试
  await page.waitForTimeout(250);
  expect(publishPatchCount).toBe(1);
  expect(publishPatchBodies[0]).toMatchObject({ action: 'set_visibility', visibility: 'team', version: versionV1 });
  const afterStaleList = await (await page.request.get('/assessment/api/tasks/meetings')).json();
  const afterStaleMeeting = afterStaleList.data.meetings.find((m: { noteId: string }) => m.noteId === SENSITIVE_NOTE);
  expect(afterStaleMeeting.visibility).toBe('director_only');
  expect(afterStaleMeeting.visibilityLockedByDirector).toBe(false);
  expect(afterStaleMeeting.version).toBe(versionV2);
  // 总监已看到刷新后的 V2 内容，再次手动点击「向经理公开」并确认公开，携带新版本才成功
  await sensitiveCard.getByTestId('meeting-visibility-toggle').click();
  await confirmPublishMeeting(page);
  await expect(page.locator('.toast', { hasText: '已向经理公开该场会议' })).toBeVisible();
  await expect(sensitiveCard.getByTestId('meeting-visibility-badge')).toHaveText('已向经理公开');
  await expect(sensitiveCard.getByTestId('meeting-locked-badge')).toBeVisible();
  await expect(sensitiveCard.getByTestId('meeting-visibility-toggle')).toContainText('撤回为仅总监可见');
  expect(publishPatchCount).toBe(2);
  expect(publishPatchBodies[1]).toMatchObject({ action: 'set_visibility', visibility: 'team', version: versionV2 });
  await shot(page, `meeting-s3-director-published-${isMobile ? 'mobile' : 'desktop'}`);

  // 3. 经理端：立即看到该场会议、配图与逐字文稿
  await loginUi(page, ACCOUNTS.manager);
  await gotoTasks(page);
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(3);
  const managerSensitiveCard = page.locator(`[data-testid="meeting-card"][data-note-id="${SENSITIVE_NOTE}"]`);
  await expect(managerSensitiveCard).toBeVisible();
  await expect(managerSensitiveCard).toContainText('组织架构调整与薪酬方案内部讨论');
  await expect(managerSensitiveCard).toContainText('R10-V2');
  await expect(managerSensitiveCard.getByTestId('meeting-visibility-badge')).toHaveText('已向经理公开');
  const publishedImg = managerSensitiveCard.getByTestId('meeting-board-image').first();
  expect(await expectImageLoaded(publishedImg)).toBe(640);
  await managerSensitiveCard.getByTestId('transcript-toggle').click();
  await expect(managerSensitiveCard.getByTestId('transcript-drawer')).toBeVisible();
  // mock-server 敏感会议逐字稿不含 '闭馆期间抖音'，单独断言
  await expect(managerSensitiveCard.getByTestId('transcript-body')).toContainText('组织架构调整');
  const detailRes = await page.request.get(`/assessment/api/tasks/meetings/${SENSITIVE_NOTE}`);
  expect(detailRes.status()).toBe(200);
  const assetRes = await page.request.get(`/assessment/api/tasks/meetings/${SENSITIVE_NOTE}/assets/${SENSITIVE_ASSET}`);
  expect(assetRes.status()).toBe(200);
  expect(assetRes.headers()['content-type']).toBe('image/png');
  expect(assetRes.headers()['x-content-type-options']).toBe('nosniff');
  expect(assetRes.headers()['content-security-policy']).toBe("default-src 'none'");
  expect(assetRes.headers()['cache-control']).toBe('private, max-age=86400');
  await expectNoHorizontalOverflow(page);
  await shot(page, `meeting-s3-manager-visible-${isMobile ? 'mobile' : 'desktop'}`);

  // 4. 总监点击「撤回为仅总监可见」
  await loginUi(page, ACCOUNTS.admin);
  await gotoTasks(page);
  const sensitiveCardAgain = page.locator(`[data-testid="meeting-card"][data-note-id="${SENSITIVE_NOTE}"]`);
  await expect(sensitiveCardAgain.getByTestId('meeting-visibility-toggle')).toContainText('撤回为仅总监可见');
  await sensitiveCardAgain.getByTestId('meeting-visibility-toggle').click();
  await expect(page.locator('.toast', { hasText: '已撤回为仅总监可见' })).toBeVisible();
  await expect(sensitiveCardAgain.getByTestId('meeting-visibility-badge')).toHaveText('仅总监可见·待公开');
  await expect(sensitiveCardAgain.getByTestId('meeting-locked-badge')).toBeVisible();

  // 5. 经理端：列表/详情/配图立即恢复不可见（404）
  await loginUi(page, ACCOUNTS.manager);
  await gotoTasks(page);
  await expect(page.locator('[data-testid="meeting-card"]')).toHaveCount(2);
  expect(await page.locator('body').innerText()).not.toContain('组织架构调整与薪酬方案内部讨论');
  expect((await page.request.get('/assessment/api/tasks/meetings')).status()).toBe(200);
  const listAfter = await (await page.request.get('/assessment/api/tasks/meetings')).json();
  expect(listAfter.data.meetings.some((m: { noteId: string }) => m.noteId === SENSITIVE_NOTE)).toBe(false);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${SENSITIVE_NOTE}`)).status()).toBe(404);
  expect((await page.request.get(`/assessment/api/tasks/meetings/${SENSITIVE_NOTE}/assets/${SENSITIVE_ASSET}`)).status()).toBe(404);
  await shot(page, `meeting-s3-manager-revoked-${isMobile ? 'mobile' : 'desktop'}`);
});
