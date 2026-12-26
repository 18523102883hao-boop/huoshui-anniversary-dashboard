import { request } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoHorizontalOverflow, shot } from './helpers';

/**
 * 模块 1-3 双端实测（Chromium 桌面 1440×900 / 手机 390×844，纯合成数据 mock-server，不连线上）：
 * 1) 经营首页部门切换：张浩默认全部、可切会籍/泳训（不含市场）；经理默认本部、只能再切全部；日期保留、金额/目标/缺口/日需/趋势/排行联动；
 * 2) 新媒体 AI 拆解白名单：张浩/经理/市场部白名单账号可拆解，私有收藏弹窗提示默认私有；
 * 3) 抖音收藏私有隔离：收藏默认私有仅本人与张浩可见、主动分享才进团队选题、拆解随分享联动、分配宣传任务与经理接收（提交验收）。
 */

const DESKTOP_ONLY = '桌面端执行一次即可';

async function loginUi(page: import('@playwright/test').Page, phone: string, password: string, newPassword?: string) {
  await page.goto('/assessment/');
  await expect(page.locator('.login-card')).toBeVisible();
  await page.getByLabel('手机号').fill(phone);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  if (newPassword) {
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByLabel('当前密码').fill(password);
    await page.getByLabel('新密码', { exact: true }).fill(newPassword);
    await page.getByLabel('确认新密码').fill(newPassword);
    await page.getByRole('button', { name: '修改并进入' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.locator('.app-main')).toBeVisible();
  } else {
    await expect(page.getByTestId('s4-home')).toBeVisible();
  }
}

async function resetManagerPassword(baseURL: string, userId: string) {
  const admin = await request.newContext({ baseURL });
  try {
    const login = await admin.post('/assessment/api/auth/login', { data: { phone: '13800000000', password: '000000' } });
    expect(login.status(), '管理员 API 登录失败').toBe(200);
    const reset = await admin.post(`/assessment/api/hub/admin/coaches/${userId}/reset-password`, { data: {} });
    expect([200, 404]).toContain(reset.status());
  } finally {
    await admin.dispose();
  }
}

async function audit(page: import('@playwright/test').Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => (window as unknown as { __S4_AUDIT__?: Record<string, unknown> }).__S4_AUDIT__ || {});
}

/* ============================== 模块 1：经营首页部门切换 ============================== */

test('首页部门切换·张浩：默认全部、可切会籍/泳训（不含市场）、日期保留、金额/目标/缺口/日需/趋势/排行联动', async ({ page, isMobile, baseURL }) => {
  await loginUi(page, '13800000000', '000000');
  await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
  const pills = page.locator('.s4-dept-pills button');
  await expect(pills).toHaveCount(3);
  expect((await pills.allTextContents()).map((t) => t.replace(/¥[\d,.]+/g, '').trim())).toEqual(['全部', '泳训部', '会籍部']);
  expect((await pills.allTextContents()).join(' ')).not.toContain('市场');
  await expect(pills.nth(0)).toHaveAttribute('aria-selected', 'true');

  let a = await audit(page);
  expect(a.scope).toBe('director');
  expect(a.departmentOptions).toEqual(['all', '泳训部', '会籍部']);
  expect(a.defaultDepartment).toBe('all');
  expect(a.deptFilter).toBe('all');
  expect(a.selectedActual).toBe('19,900.95');
  expect(a.selectedGoal).toBe('228,600');
  await expect(page.getByTestId('home-scope-label')).toHaveText('全馆');
  await expect(page.getByTestId('home-scope-actual')).toHaveText('¥19,900.95');
  await expect(page.getByTestId('home-scope-goal')).toHaveText('¥228,600');
  await shot(page, `marketing-home-admin-all-${isMobile ? 'mobile' : 'desktop'}`);

  // 切到会籍部：金额/目标/缺口/日需/趋势/排行同口径联动
  await pills.nth(2).click();
  await expect(pills.nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/dept=/);
  a = await audit(page);
  expect(a.deptFilter).toBe('会籍部');
  expect(a.selectedActual).toBe('8,300.7');
  expect(a.selectedGoal).toBe('114,300');
  expect(a.selectedGap).toBe('105,999.3');
  expect(typeof a.selectedDaily).toBe('number');
  expect(Number(a.selectedDaily)).toBeGreaterThan(0);
  expect(a.selectedCompletion).toBeCloseTo(7.3, 1);
  expect(a.staffNames).toEqual(['总监合成B']);
  expect((a.selectedTrendDaily as number[]).reduce((sum, n) => sum + (n || 0), 0)).toBeCloseTo(8300.7, 1);
  expect((a.balance as { moneyOk?: boolean })?.moneyOk).toBe(true);
  await expect(page.getByTestId('home-scope-label')).toHaveText('会籍部');
  await expect(page.getByTestId('home-scope-actual')).toHaveText('¥8,300.7');
  await expect(page.getByTestId('home-scope-goal')).toHaveText('¥114,300');
  await expect(page.getByTestId('home-scope-gap')).toHaveText('¥105,999.3');
  const rankingBody = await page.locator('section[aria-label="全员结构摘要"]').innerText();
  expect(rankingBody).toContain('总监合成B');
  expect(rankingBody).not.toContain('总监合成A');
  const tierBody = await page.locator('section[aria-label="五档目标缺口日需"]').innerText();
  expect(tierBody).toContain('会籍部');
  if (isMobile) expect(tierBody).toContain('达成 7.3%');
  else expect(tierBody).toContain('¥8,300.7');
  await shot(page, `marketing-home-admin-huiji-${isMobile ? 'mobile' : 'desktop'}`);

  // 日期保留：切日期不清部门；切部门不清日期
  await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('.s4-seg button')];
    (buttons.find((b) => b.textContent?.includes('本周')) as HTMLButtonElement | undefined)?.click();
  });
  await expect(page).toHaveURL(/range=week/);
  await expect(page).toHaveURL(/dept=/);
  a = await audit(page);
  expect(a.range).toBe('week');
  expect(a.deptFilter).toBe('会籍部');
  expect(a.selectedActual).toBe('8,300.7');
  await pills.nth(1).click();
  await expect(pills.nth(1)).toHaveAttribute('aria-selected', 'true');
  a = await audit(page);
  expect(a.range).toBe('week');
  expect(a.deptFilter).toBe('泳训部');
  expect(a.selectedActual).toBe('11,600.25');
  expect(a.staffNames).toEqual(['总监合成A']);
  expect((a.selectedTrendDaily as number[]).reduce((sum, n) => sum + (n || 0), 0)).toBeCloseTo(11600.25, 1);
  await expect(page).toHaveURL(/range=week/);
  await expect(page).toHaveURL(/dept=/);

  // 非法/越权部门参数（市场部）回落默认值，不出现市场部选项
  await page.goto('/assessment/?dept=市场部');
  await expect(page.getByTestId('s4-home')).toBeVisible();
  await expect(page.locator('.s4-dept-pills button').nth(0)).toHaveAttribute('aria-selected', 'true');
  a = await audit(page);
  expect(a.deptFilter).toBe('all');
  expect(a.departmentOptions).toEqual(['all', '泳训部', '会籍部']);
  expect(await page.locator('.s4-dept-pills').innerText()).not.toContain('市场');
  await expectNoHorizontalOverflow(page);
  await page.request.post('/assessment/api/auth/logout');
});

test('首页部门切换·经理：默认本部（本部/全部两选一），只能再切全部，无市场部与双部门合计', async ({ page, isMobile, baseURL }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await loginUi(page, '13800000004', '000004', 'SyntheticManager2026');
  try {
    await expect(page.getByTestId('s4-home')).toBeVisible();
    const pills = page.locator('.s4-dept-pills button');
    await expect(pills).toHaveCount(2);
    expect((await pills.allTextContents()).map((t) => t.replace(/¥[\d,.]+/g, '').trim())).toEqual(['会籍部（本部）', '全部']);
    await expect(pills.nth(0)).toHaveAttribute('aria-selected', 'true');
    let a = await audit(page);
    expect(a.scope).toBe('manager');
    expect(a.departmentOptions).toEqual(['会籍部', 'all']);
    expect(a.defaultDepartment).toBe('会籍部');
    expect(a.deptFilter).toBe('会籍部');
    expect(a.selectedActual).toBe('8,300.7');
    expect(a.staffNames).toEqual(['经理合成B']);
    await expect(page.getByTestId('home-scope-label')).toHaveText('会籍部');
    const body0 = await page.locator('body').innerText();
    expect(body0).not.toContain('市场部');
    expect(body0).not.toContain('双部门合计');
    await shot(page, 'marketing-home-manager-own-desktop');

    // 经理只能再切「全部」：快照可见部门合计，排行联动为全员
    await pills.nth(1).click();
    a = await audit(page);
    expect(a.deptFilter).toBe('all');
    expect(a.selectedActual).toBe('17,500.9');
    expect(new Set(a.staffNames as string[])).toEqual(new Set(['经理合成A', '经理合成B']));
    await expect(page.getByTestId('home-scope-label')).toHaveText('全部');
    await expect(page.locator('body')).not.toContainText('市场部');
  } finally {
    await page.request.post('/assessment/api/auth/logout');
    await resetManagerPassword(baseURL || '', 'demo_manager');
  }
});

/* ============================== 模块 2/3：新媒体私有收藏、AI 拆解白名单与主动分享 ============================== */

test('新媒体·市场部：收藏默认私有 → AI拆解（白名单+模板降级）→ 主动分享 → 分配宣传任务草稿', async ({ page, isMobile, baseURL }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await loginUi(page, '13800000006', '000006', 'SyntheticMarketing2026');
  const title = 'E2E私有收藏：会籍到店体验';
  const create = await page.request.post('/assessment/api/marketing/topics', {
    data: {
      title, source_type: 'collection', platform: 'xhs', platform_item_id: 'e2e-private-1',
      source_url: 'https://example.com/e2e/private-1', author_name: 'E2E作者', likes: 600, author_fans: null,
      publish_date: new Date().toISOString().slice(0, 10), notes: '合成测试：私有收藏默认不可被他人看见'
    }
  });
  expect(create.status(), await create.text()).toBe(200);
  const created = (await create.json()).data.topic;
  expect(created.visibility).toBe('private');
  expect(created.owner_id).toBe('demo_marketing');
  // 另一条保持私有、不分享，供经理视角越权隔离断言
  const keepPrivate = await page.request.post('/assessment/api/marketing/topics', {
    data: {
      title: 'E2E私有收藏：未分享样本', source_type: 'collection', platform: 'xhs', platform_item_id: 'e2e-private-2',
      source_url: 'https://example.com/e2e/private-2', likes: 520, publish_date: new Date().toISOString().slice(0, 10)
    }
  });
  expect(keepPrivate.status()).toBe(200);

  await page.goto('/assessment/marketing?tab=topics');
  await expect(page.getByTestId('topic-visibility-filter')).toBeVisible();
  const card = page.locator('article.mkt-item-card', { hasText: title });
  await expect(card).toBeVisible();
  await expect(card.getByText('私有 · 仅本人与张浩可见')).toBeVisible();
  await expect(card.getByTestId('topic-share-btn')).toHaveText(/分享到团队选题/);
  // 市场部可编辑 + 白名单 AI 拆解按钮可见
  await expect(card.getByTestId('ai-breakdown-btn')).toBeVisible();
  await expect(card.getByTestId('topic-assign-btn')).toHaveCount(0);

  // 私有选题被 AI 拆解：先走真实通道（mock 未配置 → 失败）→ 显式本地模板降级
  await card.getByTestId('ai-breakdown-btn').click();
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('ai-visibility-fact')).toContainText('私有（仅本人与张浩）');
  await expect(modal.getByTestId('ai-error')).toBeVisible({ timeout: 15000 });
  await modal.getByTestId('ai-fallback-btn').click();
  await expect(modal.getByTestId('ai-meta')).toBeVisible({ timeout: 15000 });
  await expect(modal.getByTestId('ai-private-notice')).toBeVisible();
  await expect(modal.getByTestId('ai-draft-open-btn')).toBeDisabled();
  await shot(page, 'marketing-ai-private-notice-desktop');

  // 在 AI 弹窗内主动分享 → 私有提示消失，草稿按钮可用；拆解模板随分享进入团队
  await modal.getByTestId('ai-share-topic-btn').click();
  await expect(modal.getByTestId('ai-private-notice')).toHaveCount(0);
  await expect(modal.getByTestId('ai-draft-open-btn')).toBeEnabled();
  await modal.getByTestId('ai-draft-open-btn').click();
  await expect(modal.getByTestId('ai-draft-form')).toBeVisible();
  await modal.getByTestId('ai-draft-department').selectOption('yongxun');
  await modal.getByTestId('ai-draft-channel').selectOption('XHS-ET01');
  await modal.getByTestId('ai-draft-submit-btn').click();
  await expect(modal).toBeHidden({ timeout: 15000 });
  await expect(page.getByText(`拍摄宣传任务：${title}`).first()).toBeVisible({ timeout: 10000 });
  await shot(page, 'marketing-task-draft-assigned-desktop');

  // 回到选题库：卡片变为团队选题 · 已分享，可再次收回
  await page.goto('/assessment/marketing?tab=topics');
  const sharedCard = page.locator('article.mkt-item-card', { hasText: title });
  await expect(sharedCard.getByText('团队选题 · 已分享')).toBeVisible();
  await expect(sharedCard.getByTestId('topic-share-btn')).toHaveText(/收回为私有/);
  await expect(sharedCard.getByTestId('topic-assign-btn')).toBeVisible();
  const privateCard = page.locator('article.mkt-item-card', { hasText: 'E2E私有收藏：未分享样本' });
  await expect(privateCard.getByText('私有 · 仅本人与张浩可见')).toBeVisible();
  await page.request.post('/assessment/api/auth/logout');
});

test('新媒体·经理与张浩：私有收藏隔离、团队成员 AI拆解与任务验收接收路径', async ({ page, isMobile, baseURL }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await loginUi(page, '13800000005', '000005', 'SyntheticManagerM2026');
  try {
    await page.goto('/assessment/marketing?tab=topics');
    await expect(page.getByTestId('topic-visibility-filter')).toBeVisible();
    // 未分享私有收藏对经理不可见；已分享团队选题可见且带分享徽标
    await expect(page.locator('article.mkt-item-card', { hasText: 'E2E私有收藏：未分享样本' })).toHaveCount(0);
    const sharedCard = page.locator('article.mkt-item-card', { hasText: 'E2E私有收藏：会籍到店体验' });
    await expect(sharedCard).toBeVisible();
    await expect(sharedCard.getByText('团队选题 · 已分享')).toBeVisible();
    // 经理不在公共库编辑角色：不显示编辑/分配/分享按钮；但白名单经理可使用 AI拆解（已有拆解则查看）
    await expect(sharedCard.getByTestId('topic-assign-btn')).toHaveCount(0);
    await expect(sharedCard.getByTestId('topic-share-btn')).toHaveCount(0);
    await expect(sharedCard.getByTestId('ai-breakdown-btn')).toBeVisible();
    await sharedCard.getByTestId('ai-breakdown-btn').click();
    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();
    await expect(modal.getByTestId('ai-visibility-fact')).toContainText('团队选题');
    await expect(modal.getByTestId('ai-meta')).toBeVisible({ timeout: 15000 });
    await expect(modal.getByTestId('ai-draft-open-btn')).toHaveCount(0);
    await page.keyboard.press('Escape'); await expect(modal).toBeHidden();

    // 宣传任务：分配至本部门的草稿对经理可见（责任人/分配信息保留）
    await page.goto('/assessment/marketing?tab=tasks');
    await expect(page.getByText('拍摄宣传任务：E2E私有收藏：会籍到店体验').first()).toBeVisible();
    await expect(page.locator('.mkt-banner', { hasText: '分配至本部门' }).first()).toBeVisible();
    await shot(page, 'marketing-manager-tasks-desktop');
  } finally {
    await page.request.post('/assessment/api/auth/logout');
    await resetManagerPassword(baseURL || '', 'demo_manager_m');
  }
});

/* ============================== 手机端 390×844（独立账号避免与桌面用例串状态） ============================== */

test('手机端·首页与新媒体：经理默认本部、张浩切部门、私有收藏与 AI 弹窗无横向溢出', async ({ page, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await loginUi(page, '13800000000', '000000');
  const pills = page.locator('.s4-dept-pills button');
  await expect(pills).toHaveCount(3);
  await expect(page.getByTestId('s4-home')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await pills.nth(2).click();
  await expect(page.getByTestId('home-scope-label')).toHaveText('会籍部');
  await expect(page.getByTestId('home-scope-actual')).toHaveText('¥8,300.7');
  await expectNoHorizontalOverflow(page);
  await shot(page, 'marketing-home-admin-huiji-mobile');
  await page.request.post('/assessment/api/auth/logout');

  // 泳训经理手机端：默认本部（泳训部），只能再切全部
  await loginUi(page, '13800000005', '000005', 'SyntheticManagerM2026');
  try {
    await expect(page.getByTestId('s4-home')).toBeVisible();
    const mpills = page.locator('.s4-dept-pills button');
    await expect(mpills).toHaveCount(2);
    expect((await mpills.allTextContents()).map((t) => t.replace(/¥[\d,.]+/g, '').trim())).toEqual(['泳训部（本部）', '全部']);
    await expect(mpills.nth(0)).toHaveAttribute('aria-selected', 'true');
    let a = await audit(page);
    expect(a.deptFilter).toBe('泳训部');
    expect(a.selectedActual).toBe('9,200.2');
    expectNoHorizontalOverflow(page);
    await shot(page, 'marketing-home-manager-own-mobile');
    await mpills.nth(1).click();
    a = await audit(page);
    expect(a.deptFilter).toBe('all');
    expect(a.selectedActual).toBe('17,500.9');
    await page.request.post('/assessment/api/auth/logout');
  } finally {
    // 密码在 API 复位前保持已改状态；手机端不依赖复位（若桌面端已运行则此处为幂等）
  }

  // 另一位市场部同事手机端：私有收藏 + AI 弹窗（点击降级生成后仍私有 → 弹窗内分享）
  await loginUi(page, '13800000007', '000007', 'SyntheticMarketingB2026');
  try {
    const title = 'E2E手机私有收藏：亲子泳训体验';
    const create = await page.request.post('/assessment/api/marketing/topics', {
      data: {
        title, source_type: 'collection', platform: 'douyin', platform_item_id: 'e2e-mobile-private-1',
        source_url: 'https://example.com/e2e/mobile-1', likes: 880, publish_date: new Date().toISOString().slice(0, 10), notes: '手机端私有收藏样本'
      }
    });
    expect(create.status(), await create.text()).toBe(200);
    await page.goto('/assessment/marketing?tab=topics');
    await expect(page.getByTestId('topic-visibility-filter')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const card = page.locator('article.mkt-item-card', { hasText: title });
    await expect(card.getByText('私有 · 仅本人与张浩可见')).toBeVisible();
    await shot(page, 'marketing-private-topic-mobile');
    await card.getByTestId('ai-breakdown-btn').click();
    const modal = page.getByRole('dialog');
    await expect(modal.getByTestId('ai-error')).toBeVisible({ timeout: 15000 });
    await modal.getByTestId('ai-fallback-btn').click();
    await expect(modal.getByTestId('ai-meta')).toBeVisible({ timeout: 15000 });
    await expect(modal.getByTestId('ai-private-notice')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, 'marketing-ai-modal-mobile');
    await modal.getByTestId('ai-share-topic-btn').click();
    await expect(modal.getByTestId('ai-private-notice')).toHaveCount(0);
    await expect(modal.getByTestId('ai-draft-open-btn')).toBeEnabled();
    await page.keyboard.press('Escape'); await expect(modal).toBeHidden();
    await expect(page.locator('article.mkt-item-card', { hasText: title }).getByText('团队选题 · 已分享')).toBeVisible();
    await expectNoHorizontalOverflow(page);
  } finally {
    await page.request.post('/assessment/api/auth/logout');
  }
});
