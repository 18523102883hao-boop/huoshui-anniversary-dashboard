import { request } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoHorizontalOverflow, shot } from './helpers';

/**
 * 模块 4 · CRM 客户公海双端实测（桌面 1440×900 + 手机 390×844，mock-server 全合成数据，不连线上）：
 * - 管理看板：合成夹具 ID 预检（689/544/518/325/400）→ 幂等导入对账 → 四接口对经理一律 403 → 经理 UI 无导入区；
 * - 员工全闭环：脱敏 → 分页/筛选 → 详情返回保持筛选/页码/滚动 → 原子领取 → 模拟拨号 → 跟进/预约 → 成交/退回/停联；
 * - m1 详情 .crm-meta-grid 间距、m3 焦点陷阱/关闭归还/内联错误/移动 toast 避开顶栏、B4 普通 iPhone UA + webdriver 隐藏仍不走 tel:；
 * - 经理看板本部门隔离（仅会籍部员工/客户，转交下拉来自可信目录）、一键转交/回池、自动回收。
 */

const DESKTOP_ONLY = '桌面端执行一次即可';

async function apiClient(baseURL: string, phone: string, password: string) {
  const ctx = await request.newContext({ baseURL });
  const login = await ctx.post('/assessment/api/auth/login', { data: { phone, password } });
  expect(login.status(), `API 登录失败 ${phone}`).toBe(200);
  return {
    async get(path: string) { const r = await ctx.get(path); return { status: r.status(), json: await r.json().catch(() => null), text: await r.text() }; },
    async post(path: string, data: unknown = {}) { const r = await ctx.post(path, { data }); return { status: r.status(), json: await r.json().catch(() => null), text: await r.text() }; },
    dispose: () => ctx.dispose()
  };
}

async function ensureBatchImported(baseURL: string) {
  const admin = await apiClient(baseURL, '13800000000', '000000');
  try {
    const fixture = await admin.get('/assessment/api/crm-pool/admin/import/synthetic-fixture');
    expect(fixture.status).toBe(200);
    const commit = await admin.post('/assessment/api/crm-pool/import/commit', { fixtureId: fixture.json.data.batchId, batchId: fixture.json.data.batchId });
    expect(commit.status, commit.text.slice(0, 200)).toBe(200);
    return commit.json.data;
  } finally { await admin.dispose(); }
}

async function loginCrm(page: import('@playwright/test').Page, phone: string, password: string, newPassword?: string) {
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
  }
  await expect(page.locator('.login-card')).toBeHidden({ timeout: 15000 });
  await expect(page.locator('.app-main')).toBeVisible({ timeout: 15000 });
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
}

async function resetManagerPassword(baseURL: string, userId: string) {
  const admin = await apiClient(baseURL, '13800000000', '000000');
  try { await admin.post(`/assessment/api/hub/admin/coaches/${userId}/reset-password`, {}); } finally { await admin.dispose(); }
}

async function clickFirstClaimable(page: import('@playwright/test').Page) {
  const enabled = page.locator('[data-testid="crm-pool-item"] [data-testid="crm-claim-btn"]:not([disabled])').first();
  await expect(enabled).toBeVisible();
  await enabled.click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
}

/* ============================== 桌面：管理看板 / 导入对账 ============================== */

test('CRM公海·管理看板：受控夹具预检（689/544/518/325/400）→ 幂等导入对账 → 重复提交 0 新增 → 一线管理接口 403', async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await loginCrm(page, '13800000000', '000000');
  await expect(page.getByTestId('crm-switch-admin')).toBeVisible();
  await page.getByTestId('crm-switch-admin').click();
  await expect(page.getByTestId('crm-admin-panel')).toBeVisible();

  await page.getByTestId('crm-import-precheck').click();
  await expect(page.getByTestId('crm-import-report')).toBeVisible();
  await expect(page.getByTestId('crm-report-total')).toHaveText('689');
  await expect(page.getByTestId('crm-report-schedule')).toHaveText('544');
  await expect(page.getByTestId('crm-report-valid')).toHaveText('518');
  await expect(page.getByTestId('crm-report-invalid')).toHaveText('171');
  await expect(page.getByTestId('crm-report-existing')).toHaveText('40');
  await expect(page.getByTestId('crm-report-owner')).toHaveText('35');
  await expect(page.getByTestId('crm-report-dnc')).toHaveText('18');
  await expect(page.getByTestId('crm-report-auth')).toHaveText('25');
  await expect(page.getByTestId('crm-report-eligible')).toHaveText('400');
  await expect(page.getByTestId('crm-report-leads')).toHaveText('325');
  await expect(page.getByTestId('crm-report-orders')).toHaveText('400');
  await expect(page.getByTestId('crm-report-dup')).toHaveText('75');
  await expect(page.getByTestId('crm-report-status')).toHaveText('new');
  await shot(page, 'crm-pool-admin-precheck-desktop');

  await page.getByTestId('crm-import-commit').click();
  const reconcile = page.getByTestId('crm-import-reconcile');
  await expect(reconcile).toBeVisible({ timeout: 15000 });
  await expect(reconcile).toContainText('本次新增主档 325、订单 400');
  await expect(reconcile).toContainText('导入前 0/0 → 导入后 325/400');
  await expect(reconcile).toContainText('对账通过');
  await expect(page.getByTestId('crm-kpi-pool')).toContainText('325');
  await shot(page, 'crm-pool-admin-imported-desktop');

  await page.getByTestId('crm-import-commit').click();
  await expect(reconcile).toContainText('重复提交幂等：新增 0 主档 / 0 订单', { timeout: 15000 });
  await expect(reconcile).toContainText('导入前 325/400 → 导入后 325/400');
  await expect(page.getByTestId('crm-kpi-pool')).toContainText('325');

  // 一线员工与管理接口隔离
  const coach = await apiClient(baseURL || '', '13800000001', '000001');
  try {
    expect((await coach.get('/assessment/api/crm-pool/admin/overview')).status).toBe(403);
    expect((await coach.post('/assessment/api/crm-pool/import/commit', { fixtureId: 'SYN-BATCH-20261226-01' })).status).toBe(403);
    expect((await coach.post('/assessment/api/crm-pool/admin/recycle', {})).status).toBe(403);
    const boot = await coach.get('/assessment/api/crm-pool/bootstrap');
    expect(boot.status).toBe(200);
    expect(boot.json.data.pool.length).toBe(30);
    expect(boot.json.data.poolPaging.total).toBe(325);
    expect(boot.json.data.dialPolicy).toEqual({ mode: 'simulated', syntheticOnly: true });
    expect(boot.json.data.pool.every((item: { is_synthetic: boolean }) => item.is_synthetic === true)).toBe(true);
    expect(/1390002\d{4}/.test(boot.text)).toBe(false);
    expect(/1[3-9]\d{9}/.test(JSON.stringify(boot.json.data.pool))).toBe(false);
    const page2 = await coach.get('/assessment/api/crm-pool/pool?page=2&pageSize=30');
    expect(page2.status).toBe(200);
    expect(page2.json.data.page).toBe(2);
    expect(page2.json.data.items.length).toBe(30);
    expect(page2.json.data.total).toBe(325);
    const oversize = await coach.get('/assessment/api/crm-pool/pool?pageSize=500');
    expect(oversize.json.data.pageSize).toBe(50);
  } finally { await coach.dispose(); }
});

/* ============================== 桌面：员工全闭环 + 经理看板 ============================== */

test('CRM公海·员工全闭环：分页/筛选/详情返回保持、脱敏→领取→模拟拨号→跟进→预约→成交→退回冷却→停联；经理看板本部门隔离', async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await ensureBatchImported(baseURL || '');

  await loginCrm(page, '13800000001', '000001');
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('0/20');
  await page.getByTestId('crm-pool-entry').click();
  await expect(page.getByTestId('crm-pool-capacity-banner')).toContainText('在库 0/20');
  const inlineMetrics = await page.getByTestId('crm-capacity-inline').evaluate((el) => {
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { whiteSpace: style.whiteSpace, height: rect.height, width: rect.width, text: el.textContent || '' };
  });
  expect(inlineMetrics.whiteSpace).toBe('nowrap');
  expect(inlineMetrics.height).toBeLessThan(30);
  expect(inlineMetrics.width).toBeGreaterThan(50);
  await expect(page.getByTestId('crm-pool-total')).toHaveText('325');
  await expect(page.locator('[data-testid="crm-pool-item"]')).toHaveCount(30);
  const poolText = await page.locator('[data-testid="crm-pool-list"]').innerText();
  expect(/139\*{4}\d{4}/.test(poolText)).toBe(true);
  expect(/1390002\d{4}/.test(poolText)).toBe(false, '公海列表不得出现明文手机号');
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-pool-pool-masked-desktop');

  // 领取 → 解锁明文
  await clickFirstClaimable(page);
  const phone = (await page.getByTestId('crm-lead-phone').innerText()).trim();
  expect(/^1390002\d{4}$/.test(phone)).toBe(true);
  await expect(page.getByTestId('crm-dial-btn')).toBeVisible();
  await expect(page.locator('body')).toContainText('领取成功');
  // m1：.crm-meta-grid 间距正常、标签与值不粘连
  const metaMetrics = await page.getByTestId('crm-lead-detail').locator('.crm-meta-grid').evaluate((el) => {
    const style = window.getComputedStyle(el);
    const pairs = Array.from(el.children).map((child) => {
      const span = child.querySelector('span');
      const strong = child.querySelector('strong');
      const sr = span?.getBoundingClientRect();
      const vr = strong?.getBoundingClientRect();
      return { gap: sr && vr ? vr.top - sr.bottom : -999, tag: span?.textContent || '', value: strong?.textContent || '' };
    });
    return { display: style.display, pairs };
  });
  expect(metaMetrics.display).toBe('grid');
  expect(metaMetrics.pairs.length).toBeGreaterThanOrEqual(4);
  for (const pair of metaMetrics.pairs) expect(pair.gap).toBeGreaterThanOrEqual(2);

  // 模拟拨号 → 通话中 → 挂断返回 → 聚焦跟进表单
  await page.getByTestId('crm-dial-btn').click();
  await expect(page.getByTestId('crm-sheet-dialer')).toBeVisible();
  await expect(page.getByTestId('crm-dialer-number')).toHaveText(phone);
  await expect(page.getByTestId('crm-sheet-dialer')).toContainText('合成数据试点');
  await expect(page.getByTestId('crm-sheet-dialer')).not.toContainText('1380000xxxx');
  await expect(page.getByTestId('crm-dialer-state')).toContainText('通话中', { timeout: 4000 });
  await shot(page, 'crm-pool-dialer-desktop');
  await page.getByTestId('crm-dial-end').click();
  await expect(page.getByTestId('crm-sheet-dialer')).toBeHidden();
  await expect(page.locator('[data-testid="crm-followup-card"]')).toBeVisible();

  // 记录跟进
  await page.getByTestId('crm-result-connected').click();
  await page.getByTestId('crm-intent-high').click();
  await page.getByTestId('crm-followup-note').fill('E2E 合成跟进：客户想约周六亲子体验课');
  await page.getByTestId('crm-followup-next').fill('2026-12-28T10:30');
  await page.getByTestId('crm-save-followup').click();
  await expect(page.getByTestId('crm-timeline')).toContainText('已接通 · 意向高', { timeout: 10000 });
  await expect(page.getByTestId('crm-timeline')).toContainText('E2E 合成跟进');

  // 预约到店
  await page.getByTestId('crm-appointment-time').fill('2026-12-29T15:00');
  await page.getByTestId('crm-appointment-note').fill('E2E 合成预约：提前 10 分钟到前台');
  await page.getByTestId('crm-save-appointment').click();
  await expect(page.getByTestId('crm-timeline')).toContainText('预约到店', { timeout: 10000 });
  await expect(page.getByTestId('crm-appointment-card')).toContainText('已预约');

  // 标记成交 → 释放库容
  await page.getByTestId('crm-convert-btn').click();
  await expect(page.getByTestId('crm-sheet-convert')).toBeVisible();
  await page.getByTestId('crm-convert-note').fill('E2E 合成成交：亲子年卡');
  await page.getByTestId('crm-confirm-convert').click();
  await expect(page.getByTestId('crm-sheet-convert')).toBeHidden();
  await expect(page.getByTestId('crm-lead-status')).toContainText('已成交', { timeout: 10000 });
  await expect(page.getByTestId('crm-converted-banner')).toBeVisible();
  await expect(page.getByTestId('crm-followup-card')).toHaveCount(0);
  await expect(page.getByTestId('crm-dial-btn')).toBeDisabled();
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('0/20');

  // 第二轮：领取 → 长列表滚动后打开「退回公海」底部弹层 + m3 焦点陷阱/关闭归还/内联错误
  await page.getByTestId('crm-pool-entry').click();
  await clickFirstClaimable(page);
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('1/20');
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(page.getByTestId('crm-return-btn')).toBeVisible();
  await page.getByTestId('crm-return-btn').click();
  const overlayStyle = await page.getByTestId('crm-sheet-overlay').evaluate((el) => {
    const s = window.getComputedStyle(el);
    return { position: s.position, align: s.alignItems };
  });
  expect(overlayStyle.position).toBe('fixed');
  expect(['flex-end', 'end', 'flow-end']).toContain(overlayStyle.align);
  const sheetBox = await page.getByTestId('crm-sheet-return').boundingBox();
  const viewport = page.viewportSize()!;
  expect(sheetBox).not.toBeNull();
  expect(sheetBox!.y).toBeGreaterThanOrEqual(0);
  expect(sheetBox!.y + sheetBox!.height).toBeLessThanOrEqual(viewport.height + 1);
  expect(sheetBox!.y + sheetBox!.height).toBeGreaterThanOrEqual(viewport.height - 34);
  await shot(page, 'crm-pool-return-sheet-desktop');
  // 焦点陷阱：焦点在弹层内循环；Escape 关闭并归还到触发按钮
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="crm-sheet-return"]')))).toBe(true);
  for (let i = 0; i < 12; i += 1) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="crm-sheet-return"]')))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('crm-sheet-return')).toBeHidden();
  await expect(page.getByTestId('crm-return-btn')).toBeFocused();
  // 重新打开：网络失败时在弹层内显示内联错误（不被遮罩覆盖）
  await page.getByTestId('crm-return-btn').click();
  await expect(page.getByTestId('crm-sheet-return')).toBeVisible();
  await page.locator('[data-testid="crm-sheet-return"] [data-reason="暂无意向"]').click();
  await page.route('**/api/crm-pool/leads/*/return', (route) => route.abort());
  await page.getByTestId('crm-confirm-return').click();
  await expect(page.getByTestId('crm-sheet-error')).toBeVisible();
  await expect(page.getByTestId('crm-sheet-return')).toBeVisible();
  const errBox = await page.getByTestId('crm-sheet-error').boundingBox();
  expect(errBox!.y).toBeGreaterThan(sheetBox!.y);
  expect(errBox!.y + errBox!.height).toBeLessThanOrEqual(viewport.height + 1);
  await page.unroute('**/api/crm-pool/leads/*/return');
  await page.getByTestId('crm-confirm-return').click();
  await expect(page.getByTestId('crm-sheet-return')).toBeHidden();
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('0/20');
  await page.getByTestId('crm-pool-entry').click();
  const coolingCard = page.locator('[data-testid="crm-pool-item"]', { hasText: '冷却中' }).first();
  await expect(coolingCard).toBeVisible();
  await expect(coolingCard).toContainText('冷却至');
  await expect(coolingCard.getByTestId('crm-claim-btn')).toBeDisabled();
  await shot(page, 'crm-pool-cooldown-desktop');

  // 第三轮：领取 → 空号停联 → 释放库容、不再流出
  await clickFirstClaimable(page);
  await page.getByTestId('crm-stop-btn').click();
  await expect(page.getByTestId('crm-sheet-stop')).toBeVisible();
  const stopBox = await page.getByTestId('crm-sheet-stop').boundingBox();
  expect(stopBox!.y + stopBox!.height).toBeLessThanOrEqual(viewport.height + 1);
  await page.locator('[data-testid="crm-sheet-stop"] [data-reason="空号"]').click();
  await page.getByTestId('crm-confirm-stop').click();
  await expect(page.getByTestId('crm-sheet-stop')).toBeHidden();
  await expect(page.getByTestId('crm-invalid-banner')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('crm-lead-status')).toContainText('无效停联');
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('0/20');
  await page.getByTestId('crm-tab-mine').click();
  await expect(page.getByTestId('crm-closed-item').first()).toBeVisible();
  await expect(page.locator('body')).toContainText('无效停联');

  // 通过 API 为经理看板准备在库数据：教练 A（huiji）领 2 个、教练 B（yongxun）领 1 个
  const coachA = await apiClient(baseURL || '', '13800000001', '000001');
  const coachB = await apiClient(baseURL || '', '13800000002', '000002');
  let claimedA = 0;
  let claimedB = 0;
  try {
    const bootA = await coachA.get('/assessment/api/crm-pool/bootstrap');
    const claimable = bootA.json.data.pool.filter((item: { claimable: boolean }) => item.claimable).map((item: { id: string }) => item.id);
    expect(claimable.length).toBeGreaterThan(5);
    for (let i = 0; i < 2; i += 1) {
      const res = await coachA.post(`/assessment/api/crm-pool/leads/${claimable[i]}/claim`, {});
      if (res.status === 200) claimedA += 1;
    }
    const bootB = await coachB.get('/assessment/api/crm-pool/bootstrap');
    const poolB = bootB.json.data.pool.filter((item: { claimable: boolean }) => item.claimable).map((item: { id: string }) => item.id);
    const other = poolB.find((id: string) => !claimable.slice(0, 2).includes(id));
    const resB = await coachB.post(`/assessment/api/crm-pool/leads/${other}/claim`, {});
    if (resB.status === 200) claimedB += 1;
    const stolen = await coachB.post(`/assessment/api/crm-pool/leads/${claimable[0]}/claim`, {});
    expect(stolen.status).toBe(409);
    expect(stolen.json.code).toBe('LEAD_ALREADY_CLAIMED');
    expect(stolen.text.includes('1390002')).toBe(false);
    expect((await coachB.get(`/assessment/api/crm-pool/leads/${claimable[0]}`)).status).toBe(403);
  } finally { await coachA.dispose(); await coachB.dispose(); }
  expect(claimedA).toBe(2);
  expect(claimedB).toBe(1);

  // 经理（会籍 huiji）首次登录改密 → 本部门隔离看板
  await page.request.post('/assessment/api/auth/logout');
  await loginCrm(page, '13800000004', '000004', 'SyntheticManager2026');
  try {
    await expect(page.getByTestId('crm-switch-admin')).toBeVisible();
    await page.getByTestId('crm-switch-admin').click();
    await expect(page.getByTestId('crm-admin-panel')).toBeVisible();
    // M4：经理看不到导入区与批次管理按钮；四个导入 API 全部 403
    await expect(page.getByTestId('crm-import-panel')).toHaveCount(0);
    await expect(page.getByTestId('crm-import-precheck')).toHaveCount(0);
    await expect(page.getByTestId('crm-import-commit')).toHaveCount(0);
    await expect(page.getByTestId('crm-import-rollback')).toHaveCount(0);
    await expect(page.getByTestId('crm-import-audit')).toHaveCount(0);
    expect((await page.request.get('/assessment/api/crm-pool/admin/import/synthetic-fixture')).status()).toBe(403);
    expect((await page.request.post('/assessment/api/crm-pool/import/precheck', { data: { fixtureId: 'SYN-BATCH-20261226-01' } })).status()).toBe(403);
    expect((await page.request.post('/assessment/api/crm-pool/import/commit', { data: { fixtureId: 'SYN-BATCH-20261226-01' } })).status()).toBe(403);
    expect((await page.request.post('/assessment/api/crm-pool/import/rollback', { data: { batchId: 'SYN-BATCH-20261226-01' } })).status()).toBe(403);
    // 本部门隔离：会籍经理仅见会籍员工与客户（coachA 2 个），看不到泳训 coachB 及其客户
    await expect(page.getByTestId('crm-owner-row-demo_coach_a')).toBeVisible();
    await expect(page.getByTestId('crm-owner-row-demo_coach_a')).toContainText('2');
    await expect(page.getByTestId('crm-owner-row-demo_coach_b')).toHaveCount(0);
    await expect(page.getByTestId('crm-kpi-held')).toContainText('2');
    await shot(page, 'crm-pool-admin-overview-desktop');

    // 一键转交：教练 A 名下 2 个 → 教练 C（同部门 huiji；下拉不含泳训教练 B）
    const targetOptions = await page.getByTestId('crm-transfer-target-demo_coach_a').locator('option').evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    expect(targetOptions).toContain('demo_coach_c');
    expect(targetOptions).not.toContain('demo_coach_b');
    expect(targetOptions).not.toContain('demo_left');
    expect(targetOptions).not.toContain('demo_marketing');
    await page.getByTestId('crm-transfer-target-demo_coach_a').selectOption('demo_coach_c');
    await expect(page.getByTestId('crm-sheet-bulk-transfer')).toBeVisible();
    const transferSheet = await page.getByTestId('crm-sheet-bulk-transfer').boundingBox();
    expect(transferSheet!.y + transferSheet!.height).toBeLessThanOrEqual(viewport.height + 1);
    await page.getByTestId('crm-bulk-confirm').click();
    await expect(page.getByTestId('crm-sheet-bulk-transfer')).toBeHidden({ timeout: 10000 });
    await expect(page.locator('body')).toContainText('旧归属人权限已撤销');
    await expect(page.getByTestId('crm-owner-row-demo_coach_a')).toContainText('0');
    await expect(page.getByTestId('crm-owner-row-demo_coach_c')).toContainText('2');

    const coachA2 = await apiClient(baseURL || '', '13800000001', '000001');
    try {
      const activeIds = (await coachA2.get('/assessment/api/crm-pool/bootstrap')).json.data.myLeads.filter((lead: { pool_status: string }) => lead.pool_status === 'claimed').map((lead: { id: string }) => lead.id);
      expect(activeIds.length).toBe(0);
    } finally { await coachA2.dispose(); }

    // 离职/主管一键回池：教练 C 名下 2 个全部回池（无冷却，立即可领）
    await page.getByTestId('crm-owner-return-demo_coach_c').click();
    await expect(page.getByTestId('crm-sheet-bulk-return')).toBeVisible();
    await page.getByTestId('crm-bulk-confirm').click();
    await expect(page.getByTestId('crm-sheet-bulk-return')).toBeHidden({ timeout: 10000 });
    await expect(page.locator('body')).toContainText('已将 赵教练 名下 2 个在库客户一键回池');
    await expect(page.getByTestId('crm-kpi-held')).toContainText('0');

    await page.getByTestId('crm-admin-recycle').click();
    await expect(page.locator('body')).toContainText('自动回收完成', { timeout: 10000 });
    await shot(page, 'crm-pool-admin-actions-desktop');
  } finally {
    await page.request.post('/assessment/api/auth/logout');
    await resetManagerPassword(baseURL || '', 'demo_manager');
  }
});

/* ============================== 桌面：公海详情返回保持筛选/页码/滚动 ============================== */

test('CRM公海·列表返回恢复：筛选 + 第 2 页 + 滚动锚点，进入详情再返回保持不变', async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await ensureBatchImported(baseURL || '');
  await loginCrm(page, '13800000003', '000003');
  await page.getByTestId('crm-pool-entry').click();
  await expect(page.getByTestId('crm-pool-total')).toBeVisible();
  await page.getByTestId('crm-pool-source').selectOption('排卡课');
  await expect(page.getByTestId('crm-pool-list')).toBeVisible();
  await page.getByTestId('crm-pool-next').click();
  await expect(page.getByTestId('crm-pool-page-info')).toContainText('第 2 /');
  const listBefore = await page.locator('[data-testid="crm-pool-item"]').evaluateAll((items) => items.map((item) => item.getAttribute('data-lead-id')));
  await page.locator('[data-testid="crm-pool-item"]').nth(6).scrollIntoViewIfNeeded();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  expect(scrollBefore).toBeGreaterThan(80);
  await page.locator('[data-testid="crm-pool-item"]').nth(6).getByTestId('crm-pool-detail-btn').click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-lead-detail')).toContainText('公海 · 脱敏');
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-pool-list')).toBeVisible();
  await expect(page.getByTestId('crm-pool-source')).toHaveValue('排卡课');
  await expect(page.getByTestId('crm-pool-page-info')).toContainText('第 2 /');
  await expect.poll(async () => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollBefore - 220);
  const listAfter = await page.locator('[data-testid="crm-pool-item"]').evaluateAll((items) => items.map((item) => item.getAttribute('data-lead-id')));
  expect(listAfter.length).toBe(30);
  expect(listAfter).toEqual(listBefore);
});

/* ============================== 手机端 390×844 ============================== */

test('CRM公海·手机端：工作台三Tab + 客户公海内部入口、325 分页/筛选、详情返回保持、.crm-meta-grid、普通 iPhone UA 模拟拨号不走 tel:、toast 不压顶栏', async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await page.addInitScript(() => {
    // 模拟普通 iPhone 企微/浏览器环境：隐藏 webdriver 标记并设置真实移动 UA（验证不再依赖 navigator.webdriver 兜底）
    Object.defineProperty(navigator, 'userAgent', {
      get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      configurable: true
    });
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined, configurable: true });
  });
  const requestedUrls: string[] = [];
  page.on('request', (req) => requestedUrls.push(req.url()));
  await ensureBatchImported(baseURL || '');
  const coachB = await apiClient(baseURL || '', '13800000002', '000002');
  try {
    const boot = await coachB.get('/assessment/api/crm-pool/bootstrap');
    if (boot.json.data.capacity.held === 0) {
      const claimable = boot.json.data.pool.find((item: { claimable: boolean }) => item.claimable);
      const claimed = await coachB.post(`/assessment/api/crm-pool/leads/${claimable.id}/claim`, {});
      expect(claimed.status).toBe(200);
    }
  } finally { await coachB.dispose(); }

  await loginCrm(page, '13800000002', '000002');
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await expect(page.getByTestId('crm-tab-today')).toBeVisible();
  await expect(page.getByTestId('crm-tab-overdue')).toBeVisible();
  await expect(page.getByTestId('crm-tab-mine')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toBeVisible();
  expect(await page.getByRole('tab', { name: /公海/ }).count()).toBe(0);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-pool-mobile-today.png');

  // 客户公海内部入口：服务端分页 30/页、总数 325、DOM/首屏高度可控；「在库 X/20」不折行
  await page.getByTestId('crm-pool-entry').click();
  await expect(page.getByTestId('crm-pool-list')).toBeVisible();
  await expect(page.getByTestId('crm-pool-total')).not.toHaveText('0');
  await expect(page.locator('[data-testid="crm-pool-item"]')).toHaveCount(30);
  await expect(page.getByTestId('crm-pool-page-info')).toContainText('第 1 /');
  const perf = await page.evaluate(() => ({ nodes: document.querySelectorAll('*').length, scrollHeight: document.documentElement.scrollHeight }));
  expect(perf.nodes).toBeLessThan(2600);
  expect(perf.scrollHeight).toBeLessThan(14000);
  const pill = await page.getByTestId('crm-capacity-inline').evaluate((el) => {
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
    return { whiteSpace: style.whiteSpace, height: rect.height, lineHeight, text: el.textContent || '' };
  });
  expect(pill.whiteSpace).toBe('nowrap');
  expect(pill.text).toContain('在库');
  expect(pill.height).toBeLessThanOrEqual(pill.lineHeight * 1.6 + 2);
  const bannerText = await page.getByTestId('crm-pool-capacity-banner').innerText();
  expect(bannerText).toContain('在库');
  expect(/1390002\d{4}/.test(await page.locator('[data-testid="crm-pool-list"]').innerText())).toBe(false);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-pool-mobile-pool-masked.png');

  // 筛选 + 第 2 页 + 滚动锚点 → 详情返回保持
  await page.getByTestId('crm-pool-source').selectOption('排卡课');
  await expect(page.getByTestId('crm-pool-list')).toBeVisible();
  await expect(page.locator('[data-testid="crm-pool-item"]').first()).toContainText('排卡课');
  await page.getByTestId('crm-pool-search').fill('139****');
  await page.getByTestId('crm-pool-search-btn').click();
  await expect(page.getByTestId('crm-pool-list')).toBeVisible();
  await page.getByTestId('crm-pool-next').click();
  await expect(page.getByTestId('crm-pool-page-info')).toContainText('第 2 /');
  await page.locator('[data-testid="crm-pool-item"]').nth(5).scrollIntoViewIfNeeded();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  expect(scrollBefore).toBeGreaterThan(80);
  const listBefore = await page.locator('[data-testid="crm-pool-item"]').evaluateAll((items) => items.map((item) => item.getAttribute('data-lead-id')));
  await page.locator('[data-testid="crm-pool-item"]').nth(5).getByTestId('crm-pool-detail-btn').click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-lead-detail')).toContainText('公海 · 脱敏');
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-pool-list')).toBeVisible();
  await expect(page.getByTestId('crm-pool-source')).toHaveValue('排卡课');
  await expect(page.getByTestId('crm-pool-search')).toHaveValue('139****');
  await expect(page.getByTestId('crm-pool-page-info')).toContainText('第 2 /');
  await expect.poll(async () => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollBefore - 220);
  const listAfter = await page.locator('[data-testid="crm-pool-item"]').evaluateAll((items) => items.map((item) => item.getAttribute('data-lead-id')));
  expect(listAfter).toEqual(listBefore);
  await page.getByTestId('crm-pool-reset-btn').click();
  await expect(page.getByTestId('crm-pool-page-info')).toContainText('第 1 /');

  // 「我的客户」→ 已领取详情：.crm-meta-grid 间距、普通 iPhone UA 拨号仍走模拟弹层（绝不 tel:）
  await page.getByTestId('crm-tab-mine').click();
  await page.getByTestId('crm-mine-item').first().click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  const meta = await page.getByTestId('crm-lead-detail').locator('.crm-meta-grid').evaluate((el) => {
    const style = window.getComputedStyle(el);
    const pairs = Array.from(el.children).map((child) => {
      const span = child.querySelector('span');
      const strong = child.querySelector('strong');
      const sr = span?.getBoundingClientRect();
      const vr = strong?.getBoundingClientRect();
      return { gap: sr && vr ? vr.top - sr.bottom : -999 };
    });
    return { display: style.display, columns: style.gridTemplateColumns.split(' ').length, pairs };
  });
  expect(meta.display).toBe('grid');
  expect(meta.columns).toBeGreaterThanOrEqual(2);
  for (const pair of meta.pairs) expect(pair.gap).toBeGreaterThanOrEqual(2);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-pool-mobile-detail-meta.png');

  await page.getByTestId('crm-dial-btn').click();
  await expect(page.getByTestId('crm-sheet-dialer')).toBeVisible();
  await expect(page.getByTestId('crm-dialer-state')).toContainText('通话中', { timeout: 4000 });
  expect(page.url().startsWith('http')).toBe(true);
  expect(page.url().includes('tel:')).toBe(false);
  expect(requestedUrls.some((url) => url.startsWith('tel:'))).toBe(false);
  await expect(page.getByTestId('crm-sheet-dialer')).toContainText('合成数据试点');
  await expect(page.getByTestId('crm-sheet-dialer')).not.toContainText('1380000xxxx');
  const dialerBox = await page.getByTestId('crm-sheet-dialer').boundingBox();
  const viewport = page.viewportSize()!;
  expect(dialerBox!.y).toBeGreaterThanOrEqual(0);
  expect(dialerBox!.y + dialerBox!.height).toBeLessThanOrEqual(viewport.height + 1);
  await shot(page, 'crm-pool-mobile-dialer.png');
  await page.getByTestId('crm-dial-end').click();
  await expect(page.getByTestId('crm-sheet-dialer')).toBeHidden();
  await expect(page.getByTestId('crm-followup-card')).toBeVisible();

  // m3：移动端 toast 位于底部导航上方安全区，与顶部栏/页面标题不重叠
  const toastBox = await page.locator('.toast').last().boundingBox();
  const topbarBox = await page.locator('.s4-mobile-bar').boundingBox();
  expect(toastBox).not.toBeNull();
  expect(topbarBox).not.toBeNull();
  const overlapsTopbar = !(toastBox!.x + toastBox!.width <= topbarBox!.x || topbarBox!.x + topbarBox!.width <= toastBox!.x
    || toastBox!.y + toastBox!.height <= topbarBox!.y || topbarBox!.y + topbarBox!.height <= toastBox!.y);
  expect(overlapsTopbar).toBe(false);
  expect(toastBox!.y + toastBox!.height).toBeLessThanOrEqual(viewport.height + 1);

  // 退回弹层：固定在视口底部且完整可见、无横向溢出
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.getByTestId('crm-return-btn').scrollIntoViewIfNeeded();
  await page.getByTestId('crm-return-btn').click();
  await expect(page.getByTestId('crm-sheet-return')).toBeVisible();
  const box = await page.getByTestId('crm-sheet-return').boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1);
  expect(box!.y + box!.height).toBeGreaterThanOrEqual(viewport.height - 34);
  const overlayPos = await page.getByTestId('crm-sheet-overlay').evaluate((el) => window.getComputedStyle(el).position);
  expect(overlayPos).toBe('fixed');
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-pool-mobile-return-sheet.png');
  await page.getByTestId('crm-sheet-return').getByRole('button', { name: '关闭弹层' }).click();
  await expect(page.getByTestId('crm-sheet-return')).toBeHidden();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

/* ============================== M11：物理路径与 Hash 深链、刷新、返回 ============================== */

test('CRM公海·路由一致：/assessment/crm-pool 与 /assessment/#/crm-pool 深链、刷新与返回均保持一致', async ({ page }) => {
  await loginCrm(page, '13800000001', '000001');
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await page.goto('/assessment/#/crm-pool');
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  expect(page.url()).not.toContain('#/overview');
  await page.reload();
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-tab-overdue')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toBeVisible();
});

/* ============================== R3-04 手机端：跟进历史真实总数与加载更多 ============================== */

test('CRM公海·R3-04 手机端历史记录：展示真实总数 120 与已加载进度，点击加载更多追加第 2 页且不丢滚动位置', async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await ensureBatchImported(baseURL || '');
  const coachB = await apiClient(baseURL || '', '13800000002', '000002');
  let leadId = '';
  try {
    const boot = await coachB.get('/assessment/api/crm-pool/bootstrap');
    expect(boot.status).toBe(200);
    const claimed = (boot.json.data.myLeads || []).find((lead: { pool_status: string }) => lead.pool_status === 'claimed');
    if (claimed) leadId = claimed.id;
    else {
      const target = (boot.json.data.pool || []).find((item: { claimable: boolean }) => item.claimable);
      expect(target, '需要至少一个可领取客户用于历史分页回归').toBeTruthy();
      const claim = await coachB.post(`/assessment/api/crm-pool/leads/${target.id}/claim`, {});
      expect(claim.status, claim.text.slice(0, 200)).toBe(200);
      leadId = target.id;
    }
  } finally { await coachB.dispose(); }
  expect(Boolean(leadId)).toBe(true);

  await loginCrm(page, '13800000002', '000002');
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  const buildFollowups = (pageNum: number) => Array.from({ length: 50 }, (_, index) => {
    const seq = (pageNum - 1) * 50 + index + 1;
    return {
      id: `r304_e2e_fu_${seq}`, lead_id: leadId, kind: 'followup', result: 'connected', result_label: '已接通',
      intent_level: 'high', intent_label: '高', note: `R3-04 历史第 ${seq} 条`, next_followup_at: null,
      appointment_at: null, appointment_note: '', actor_id: 'demo_coach_b', actor_name: '林教练',
      created_at: new Date(Date.UTC(2026, 11, 20, 0, 0, seq)).toISOString()
    };
  });
  let baseDetail: { success: boolean; data: Record<string, unknown> } | null = null;
  const requestedQueries: string[] = [];
  await page.route(`**/api/crm-pool/leads/${leadId}*`, async (route) => {
    const url = new URL(route.request().url());
    const pageParam = url.searchParams.get('followupsPage');
    if (!pageParam) {
      const response = await route.fetch();
      baseDetail = await response.json();
      const data = { ...(baseDetail?.data || {}), followups: buildFollowups(1), followups_total: 120, followups_has_more: true };
      await route.fulfill({ status: response.status(), contentType: 'application/json', body: JSON.stringify({ ...(baseDetail || { success: true }), data }) });
      return;
    }
    requestedQueries.push(url.searchParams.toString());
    const pageNum = Number(pageParam);
    expect(pageNum).toBeGreaterThanOrEqual(2);
    const data = { ...(baseDetail?.data || {}), followups: buildFollowups(pageNum), followups_total: 120, followups_has_more: pageNum < 3 };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...(baseDetail || { success: true }), data }) });
  });

  await page.getByTestId('crm-tab-mine').click();
  const mineItem = page.getByTestId('crm-mine-item').filter({ hasText: '跟进中' }).first();
  await expect(mineItem).toBeVisible();
  await mineItem.click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-timeline-title')).toHaveText('历史记录（120）');
  await expect(page.getByTestId('crm-timeline-meta')).toContainText('已加载 50/120');
  await expect(page.getByTestId('crm-timeline-item')).toHaveCount(50);
  await expect(page.getByTestId('crm-timeline-item').first()).toContainText('R3-04 历史第 1 条');
  await expect(page.getByTestId('crm-timeline-item').nth(49)).toContainText('R3-04 历史第 50 条');
  const loadMore = page.getByTestId('crm-followups-load-more');
  await expect(loadMore).toBeVisible();
  await expect(loadMore).toHaveText('加载更多历史记录');
  await expectNoHorizontalOverflow(page);
  await loadMore.scrollIntoViewIfNeeded();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  expect(scrollBefore).toBeGreaterThan(80);
  await shot(page, 'crm-pool-mobile-followups-total-load-more');

  const page2Response = page.waitForResponse((res) => res.url().includes(`/api/crm-pool/leads/${leadId}?followupsPage=2`) && res.status() === 200);
  await loadMore.click();
  await page2Response;
  await expect(page.getByTestId('crm-timeline-item')).toHaveCount(100);
  await expect(page.getByTestId('crm-timeline-title')).toHaveText('历史记录（120）');
  await expect(page.getByTestId('crm-timeline-meta')).toContainText('已加载 100/120');
  await expect(page.getByTestId('crm-timeline-item').nth(50)).toContainText('R3-04 历史第 51 条');
  await expect(page.getByTestId('crm-timeline-item').nth(99)).toContainText('R3-04 历史第 100 条');
  expect(requestedQueries.some((query) => query === 'followupsPage=2')).toBe(true);
  const texts = await page.getByTestId('crm-timeline-item').allInnerTexts();
  expect(new Set(texts).size).toBe(100);
  const scrollAfter = await page.evaluate(() => window.scrollY);
  expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThanOrEqual(4);
  await expect(loadMore).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-pool-mobile-followups-after-load-more');
});

/* ============================== R4-02 手机端：保存跟进刷新使旧分页请求作废 ============================== */

test('CRM公海·R4-02 手机端保存跟进与延迟第 2 页重叠：旧分页作废不覆写游标，最终 121 条唯一历史无漏号 049', async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await ensureBatchImported(baseURL || '');
  const coachB = await apiClient(baseURL || '', '13800000002', '000002');
  let leadId = '';
  try {
    const boot = await coachB.get('/assessment/api/crm-pool/bootstrap');
    expect(boot.status).toBe(200);
    const claimed = (boot.json.data.myLeads || []).find((lead: { pool_status: string }) => lead.pool_status === 'claimed');
    if (claimed) leadId = claimed.id;
    else {
      const target = (boot.json.data.pool || []).find((item: { claimable: boolean }) => item.claimable);
      expect(target, '需要至少一个可领取客户用于 R4-02 重叠分页回归').toBeTruthy();
      const claim = await coachB.post(`/assessment/api/crm-pool/leads/${target.id}/claim`, {});
      expect(claim.status, claim.text.slice(0, 200)).toBe(200);
      leadId = target.id;
    }
  } finally { await coachB.dispose(); }
  expect(Boolean(leadId)).toBe(true);

  const NEW_NOTE = 'R4-02 重叠保存新跟进';
  const history = Array.from({ length: 120 }, (_, index) => {
    const seq = String(index + 1).padStart(3, '0');
    return {
      id: `r402_e2e_fu_${seq}`, lead_id: leadId, kind: 'followup', result: 'connected', result_label: '已接通',
      intent_level: 'high', intent_label: '高', note: `R4-02 历史第 ${seq} 条`, next_followup_at: null,
      appointment_at: null, appointment_note: '', actor_id: 'demo_coach_b', actor_name: '林教练',
      created_at: new Date(Date.UTC(2026, 11, 20, 0, 0, index + 1)).toISOString()
    };
  });
  let savedFollowup: Record<string, unknown> | null = null;
  let baseDetail: { success: boolean; data: Record<string, unknown> } | null = null;
  let signalPage2Arrived: () => void = () => {};
  const page2Arrived = new Promise<void>((resolve) => { signalPage2Arrived = resolve; });
  let releasePage2: () => void = () => {};
  const page2Release = new Promise<void>((resolve) => { releasePage2 = resolve; });
  let signalPage2Settled: () => void = () => {};
  const page2Settled = new Promise<void>((resolve) => { signalPage2Settled = resolve; });
  let heldPage2 = false;
  const requestedPages: string[] = [];
  const snapshotFor = (pageNo: number) => {
    const list = savedFollowup ? [savedFollowup, ...history] : history;
    return {
      followups: list.slice((pageNo - 1) * 50, pageNo * 50),
      followups_total: list.length,
      followups_has_more: list.length > pageNo * 50
    };
  };
  await page.route('**/api/crm-pool/leads/**', async (route) => {
    const requestUrl = new URL(route.request().url());
    if (route.request().method() !== 'GET' || requestUrl.pathname !== `/assessment/api/crm-pool/leads/${leadId}`) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const payload = await response.json();
    if (!baseDetail) baseDetail = payload;
    const realNew = (payload?.data?.followups || []).find((item: { note?: string }) => item?.note === NEW_NOTE);
    if (realNew) savedFollowup = realNew;
    const pageParam = requestUrl.searchParams.get('followupsPage');
    const pageNo = pageParam ? Number(pageParam) : 1;
    if (pageParam) requestedPages.push(requestUrl.searchParams.toString());
    const data = { ...(payload?.data || {}), ...snapshotFor(pageNo) };
    if (pageNo === 2 && !heldPage2) {
      heldPage2 = true;
      signalPage2Arrived();
      await page2Release;
      try {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...(payload || baseDetail || { success: true }), data }) });
      } catch {
        // 页面已按新代际中止旧分页请求，旧响应到达也被丢弃
      } finally { signalPage2Settled(); }
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...(payload || baseDetail || { success: true }), data }) });
  });

  await loginCrm(page, '13800000002', '000002');
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await page.getByTestId('crm-tab-mine').click();
  const mineItem = page.getByTestId('crm-mine-item').filter({ hasText: '跟进中' }).first();
  await expect(mineItem).toBeVisible();
  await mineItem.click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-timeline-title')).toHaveText('历史记录（120）');
  await expect(page.getByTestId('crm-timeline-meta')).toContainText('已加载 50/120');
  await expect(page.getByTestId('crm-timeline-item')).toHaveCount(50);
  const loadMore = page.getByTestId('crm-followups-load-more');
  await expect(loadMore).toBeVisible();
  await loadMore.scrollIntoViewIfNeeded();
  await shot(page, 'crm-pool-mobile-r4-02-before-overlap');
  await loadMore.click();
  await Promise.race([page2Arrived, new Promise((_, reject) => setTimeout(() => reject(new Error('第 2 页分页请求未发出')), 10000))]);

  // 旧第 2 页请求挂起期间通过正常表单保存新跟进 → 详情刷新至 121 条，同时作废旧分页请求
  await page.getByTestId('crm-result-connected').click();
  await page.getByTestId('crm-intent-high').click();
  await page.getByTestId('crm-followup-note').fill(NEW_NOTE);
  await page.getByTestId('crm-followup-next').fill('2026-12-29T10:30');
  const savedResponse = page.waitForResponse((res) => res.url().endsWith(`/api/crm-pool/leads/${leadId}/followups`) && res.request().method() === 'POST');
  await page.getByTestId('crm-save-followup').click();
  expect((await savedResponse).status()).toBe(200);
  await expect(page.getByTestId('crm-timeline-title')).toHaveText('历史记录（121）');
  await expect(page.getByTestId('crm-timeline-meta')).toContainText('已加载 50/121');
  await expect(page.getByTestId('crm-timeline-item')).toHaveCount(50);
  await expect(page.getByTestId('crm-timeline-item').first()).toContainText(NEW_NOTE);

  // 释放旧第 2 页响应：过期响应必须被丢弃，不得覆写 followupsTotal / 游标 / 列表
  releasePage2();
  await page2Settled;
  await page.waitForTimeout(300);
  await expect(page.getByTestId('crm-timeline-title')).toHaveText('历史记录（121）');
  await expect(page.getByTestId('crm-timeline-meta')).toContainText('已加载 50/121');
  await expect(page.getByTestId('crm-timeline-item')).toHaveCount(50);
  await expect(loadMore).toBeVisible();

  // 后续翻页按新快照推进：第 2 页 → 100 条，第 3 页 → 121 条全部唯一历史
  await loadMore.scrollIntoViewIfNeeded();
  const nextPage2 = page.waitForResponse((res) => res.url().includes(`/api/crm-pool/leads/${leadId}?followupsPage=2`) && res.status() === 200);
  await loadMore.click();
  await nextPage2;
  await expect(page.getByTestId('crm-timeline-item')).toHaveCount(100);
  await expect(page.getByTestId('crm-timeline-title')).toHaveText('历史记录（121）');
  await expect(page.getByTestId('crm-timeline-meta')).toContainText('已加载 100/121');
  const nextPage3 = page.waitForResponse((res) => res.url().includes(`/api/crm-pool/leads/${leadId}?followupsPage=3`) && res.status() === 200);
  await loadMore.click();
  await nextPage3;
  await expect(page.getByTestId('crm-followups-load-more')).toHaveCount(0);
  await expect(page.getByTestId('crm-timeline-item')).toHaveCount(121);
  await expect(page.getByTestId('crm-timeline-title')).toHaveText('历史记录（121）');
  const texts = await page.getByTestId('crm-timeline-item').allInnerTexts();
  expect(new Set(texts).size).toBe(121);
  expect(texts.filter((text) => text.includes(NEW_NOTE)).length).toBe(1);
  for (let seq = 1; seq <= 120; seq += 1) {
    const label = `R4-02 历史第 ${String(seq).padStart(3, '0')} 条`;
    expect(texts.some((text) => text.includes(label)), `缺少 ${label}`).toBe(true);
  }
  expect(texts.some((text) => text.includes('R4-02 历史第 049 条'))).toBe(true);
  expect(requestedPages.filter((query) => query === 'followupsPage=2').length).toBeGreaterThanOrEqual(2);
  await page.getByTestId('crm-timeline').getByRole('heading').scrollIntoViewIfNeeded();
  await shot(page, 'crm-pool-mobile-r4-02-after-overlap');
  await expectNoHorizontalOverflow(page);
});

/* ============================== 客户 CRM 系统 P0：统一命名 / 统一工作台 / 逾期 / 公海内部入口 / 旧链接 ============================== */

async function loginCrmP0Ui(page: import('@playwright/test').Page, phone: string, password: string) {
  await page.goto('/assessment/');
  await expect(page.locator('.login-card')).toBeVisible();
  await page.getByLabel('手机号').fill(phone);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.login-card')).toBeHidden({ timeout: 15000 });
  await expect(page.locator('.app-main')).toBeVisible({ timeout: 15000 });
}

/** 为逾期视图准备一位当前在库（claimed）客户，返回对应登录账号 */
async function ensureClaimedLeadForCoach(baseURL: string) {
  const candidates: Array<[string, string]> = [['13800000002', '000002'], ['13800000001', '000001']];
  for (const [phone, password] of candidates) {
    const client = await apiClient(baseURL, phone, password);
    try {
      const boot = await client.get('/assessment/api/crm-pool/bootstrap');
      if (boot.status !== 200) continue;
      const owned = (boot.json.data.myLeads || []).find((lead: { pool_status: string }) => lead.pool_status === 'claimed');
      if (owned) return { phone, password, leadId: String(owned.id) };
      const target = (boot.json.data.pool || []).find((item: { claimable: boolean }) => item.claimable);
      if (!target) continue;
      const claim = await client.post(`/assessment/api/crm-pool/leads/${target.id}/claim`, {});
      if (claim.status === 200) return { phone, password, leadId: String(target.id) };
    } finally { await client.dispose(); }
  }
  throw new Error('无法准备在库客户用于逾期视图回归');
}

/* ============================== 桌面：一级菜单 / 企微标题 / 统一工作台 / 内部入口 ============================== */

test('CRM P0·桌面：一级菜单统一「客户 CRM 系统」、企微标题「28度客户CRM」、统一工作台默认今日待跟进与客户公海内部入口', async ({ page, isMobile }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await loginCrmP0Ui(page, '13800000000', '000000');
  await expect(page.getByTestId('s4-home')).toBeVisible();

  // 1. 一级菜单统一「客户 CRM 系统」，不再出现旧「客户公海」一级菜单
  const labels = (await page.locator('.sidebar-nav .nav-item').allTextContents()).map((item) => item.trim());
  expect(labels).toEqual(['经营首页', '业绩看板', '任务盯办', '营销增长', '客户 CRM 系统', '经理日报', '社媒管理', '电视大屏', '体测总览', '体测中心', '学员名册', '教练团队']);
  await expect(page.locator('.sidebar-nav').getByRole('link', { name: '客户公海', exact: true })).toHaveCount(0);
  const crmLink = page.locator('.sidebar-nav').getByRole('link', { name: '客户 CRM 系统', exact: true });
  await expect(crmLink).toBeVisible();
  await crmLink.click();
  await expect(page).toHaveURL(/\/assessment\/crm-pool\/?$/);
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });

  // 2. 企微展示标题「28度客户CRM」+ 页面一级标题「客户 CRM 系统」+ 统一工作台视图按钮
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('客户 CRM 系统');
  await expect(page.locator('.crm-pool-page .s4-page-header')).toContainText('28度客户CRM');
  await expect(page.getByTestId('crm-switch-employee')).toHaveText('统一工作台');
  await expect(page.getByTestId('crm-switch-admin')).toBeVisible();

  // 3. 默认今日待跟进；主分区仅 今日待跟进 / 逾期 / 我的客户
  const tablist = page.getByRole('tablist', { name: '统一工作台分区' });
  const tabs = tablist.getByRole('tab');
  await expect(tabs).toHaveCount(3);
  expect((await tabs.allInnerTexts()).map((text) => text.replace(/\d+/g, '').replace(/\s+/g, ''))).toEqual(['今日待跟进', '逾期', '我的客户']);
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-today-panel')).toContainText('今日待跟进');
  await expect(page.getByTestId('crm-tab-overdue')).toBeVisible();
  await expect(page.getByTestId('crm-tab-mine')).toBeVisible();
  await expect(page.getByRole('tab', { name: /公海/ })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-desktop-today');

  // 4. 客户公海收为内部入口：工作台内二级入口（非 tab），可进入公海并返回原分区
  const entry = page.getByTestId('crm-pool-entry');
  await expect(entry).toBeVisible();
  await expect(entry).toContainText('客户公海');
  await expect(entry).toContainText('内部入口');
  await expect(entry).not.toHaveAttribute('role', 'tab');

  await page.getByTestId('crm-tab-overdue').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-overdue')).toHaveAttribute('aria-selected', 'true');
  await shot(page, 'crm-p0-desktop-overdue-tab-empty');

  await page.getByTestId('crm-tab-mine').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
  await entry.click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await expect(entry).toHaveAttribute('aria-current', 'page');
  await shot(page, 'crm-p0-desktop-pool-entry');
  await page.getByTestId('crm-pool-back').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();

  await page.getByTestId('crm-tab-today').click();
  await entry.click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await page.getByTestId('crm-pool-back').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();

  // 5. 统一工作台 ↔ 管理看板切换后回到默认今日待跟进
  await page.getByTestId('crm-switch-admin').click();
  await expect(page.getByTestId('crm-admin-panel')).toBeVisible();
  await page.getByTestId('crm-switch-employee').click();
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');

  // 6. 离开 CRM 路由恢复原文档标题
  await page.locator('.sidebar-nav').getByRole('link', { name: '经营首页', exact: true }).click();
  await expect(page.getByTestId('s4-home')).toBeVisible();
  await expect(page).toHaveTitle('28° 活水泳训 · 管理中枢');
});

/* ============================== 双端：旧链接 / 角色权限 / 领取归属、跟进、退回 ============================== */

test('CRM P0·旧链接与权限：默认今日待跟进，?crmTab 物理与 Hash 深链直达内部入口/我的客户，角色权限与领取归属/跟进/退回保持', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  await ensureBatchImported(baseURL || '');
  await loginCrmP0Ui(page, '13800000001', '000001');

  // 匿名与市场部角色仍不可访问 CRM 页面/接口（权限口径不变）
  const anon = await request.newContext({ baseURL });
  try {
    expect((await anon.get('/assessment/api/crm-pool/bootstrap')).status()).toBe(401);
    expect((await anon.get('/assessment/crm-pool')).status()).toBe(401);
  } finally { await anon.dispose(); }
  const marketing = await apiClient(baseURL || '', '13800000006', '000006');
  try {
    expect((await marketing.get('/assessment/api/crm-pool/bootstrap')).status).toBe(403);
    expect((await marketing.get('/assessment/api/crm-pool/admin/overview')).status).toBe(403);
    expect((await marketing.get('/assessment/crm-pool')).status).toBe(403);
  } finally { await marketing.dispose(); }

  // 旧链接 1：物理路径 / 尾斜杠 / Hash 深链全部兼容，默认今日待跟进
  for (const path of ['/assessment/crm-pool', '/assessment/crm-pool/', '/assessment/#/crm-pool']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-employee')).toBeVisible();
    await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('crm-today-panel')).toBeVisible();
    await expect(page).toHaveTitle('28度客户CRM');
  }

  // 旧链接 2：?crmTab=pool（物理查询串 / Hash 深链查询串）直达客户公海内部入口
  for (const path of ['/assessment/crm-pool?crmTab=pool', '/assessment/#/crm-pool?crmTab=pool']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
    await expect(page.getByTestId('crm-pool-entry')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('crm-pool-total')).not.toHaveText('0');
    await page.getByTestId('crm-pool-back').click();
    await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  }

  // 旧链接 3：?crmTab=mine / today / 未知值回落今日待跟进
  for (const path of ['/assessment/crm-pool?crmTab=mine', '/assessment/#/crm-pool?crmTab=mine']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-mine-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-tab-mine')).toHaveAttribute('aria-selected', 'true');
  }
  for (const path of ['/assessment/crm-pool?crmTab=today', '/assessment/crm-pool?crmTab=legacy-unknown', '/assessment/#/crm-pool?crmTab=unknown']) {
    await page.goto(path);
    await expect(page.getByTestId('crm-today-panel')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  }

  // 角色权限：一线员工无管理看板切换，管理接口 403
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-employee')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('crm-switch-admin')).toHaveCount(0);
  expect((await page.request.get('/assessment/api/crm-pool/admin/overview')).status()).toBe(403);

  // 领取归属 → 跟进 → 退回公海（经内部入口进入公海，兼容现有数据与流转）
  await page.getByTestId('crm-pool-entry').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  const claimBtn = page.locator('[data-testid="crm-pool-item"] [data-testid="crm-claim-btn"]:not([disabled])').first();
  if (await claimBtn.count()) {
    await claimBtn.click();
    await expect(page.getByTestId('crm-lead-detail')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
    const phone = (await page.getByTestId('crm-lead-phone').innerText()).trim();
    expect(/^1390002\d{4}$/.test(phone)).toBe(true);
    await expect(page.getByTestId('crm-followup-card')).toBeVisible();
    await page.getByTestId('crm-result-connected').click();
    await page.getByTestId('crm-intent-medium').click();
    await page.getByTestId('crm-followup-note').fill('CRM P0 合成回归：内部入口领取后跟进');
    await page.getByTestId('crm-save-followup').click();
    await expect(page.getByTestId('crm-timeline')).toContainText('CRM P0 合成回归：内部入口领取后跟进', { timeout: 10000 });
    await page.getByTestId('crm-return-btn').click();
    await expect(page.getByTestId('crm-sheet-return')).toBeVisible();
    await page.locator('[data-testid="crm-sheet-return"] [data-reason="暂无意向"]').click();
    await page.getByTestId('crm-confirm-return').click();
    await expect(page.getByTestId('crm-sheet-return')).toBeHidden({ timeout: 10000 });
    await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, `crm-p0-${suffix}-after-return`);
  }
});

/* ============================== 双端：逾期 Tab ============================== */

test('CRM P0·逾期视图：默认今日待跟进，逾期 Tab 展示服务端逾期客户与原因，点击可进入详情并返回', async ({ page, baseURL, isMobile }) => {
  const suffix = isMobile ? 'mobile' : 'desktop';
  await ensureBatchImported(baseURL || '');
  const coach = await ensureClaimedLeadForCoach(baseURL || '');
  await page.route('**/api/crm-pool/bootstrap', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    const data = payload?.data;
    if (data && Array.isArray(data.myLeads)) {
      const target = data.myLeads.find((lead: { pool_status: string }) => lead.pool_status === 'claimed');
      if (target) {
        target.overdue = true;
        target.overdue_kind = 'system_no_first_followup_24h';
        data.overdue = { noFirst: 1, noFollowup: 0, total: 1, blocked: true };
        data.overdueLeadIds = [target.id];
      }
    }
    await route.fulfill({ status: response.status(), contentType: 'application/json', body: JSON.stringify(payload) });
  });
  await loginCrmP0Ui(page, coach.phone, coach.password);
  await page.goto('/assessment/crm-pool');
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });

  // 默认仍是今日待跟进；逾期提醒条与跳转按钮可见
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-banner')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-count')).toContainText('1');
  await expect(page.getByTestId('crm-tab-overdue-count')).toHaveText('1');
  await expectNoHorizontalOverflow(page);

  await page.getByTestId('crm-overdue-view-btn').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expect(page.getByTestId('crm-tab-overdue')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-overdue-item')).toHaveCount(1);
  await expect(page.getByTestId('crm-overdue-item')).toContainText('24 小时内未首跟');
  await expect(page.getByTestId('crm-overdue-panel')).toContainText('逾期未跟进（1）');
  await expectNoHorizontalOverflow(page);
  await shot(page, `crm-p0-${suffix}-overdue`);

  await page.getByTestId('crm-overdue-item').click();
  await expect(page.getByTestId('crm-lead-detail')).toBeVisible();
  await expect(page.getByTestId('crm-lead-status')).toContainText('跟进中');
  await page.getByTestId('crm-detail-back').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expect(page.getByTestId('crm-overdue-item')).toHaveCount(1);
});

/* ============================== 手机端：底部导航 / 抽屉 / 默认工作台 / 内部入口 ============================== */

test('CRM P0·手机端：底部导航与抽屉统一「客户 CRM 系统」、默认今日待跟进、内部入口进入公海并返回、无横向溢出', async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await ensureBatchImported(baseURL || '');
  await loginCrmP0Ui(page, '13800000001', '000001');

  // 教练底部导航：客户（不出现旧「公海」）
  const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
  const bottomLabels = (await bottomNav.locator('.mobile-tab').allTextContents()).map((item) => item.trim());
  expect(bottomLabels).toEqual(['客户', '总览', '体测', '更多']);
  await bottomNav.getByRole('link', { name: '客户', exact: true }).click();
  await expect(page.getByTestId('crm-pool-page')).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveURL(/\/assessment\/crm-pool\/?$/);

  // 顶栏标题与抽屉菜单统一「客户 CRM 系统」，抽屉无「客户公海」
  await expect(page.locator('.s4-mobile-bar-title')).toHaveText('客户 CRM 系统');
  await page.getByRole('button', { name: '打开导航' }).click();
  await expect(page.locator('.s4-drawer.open')).toBeVisible();
  const drawerLabels = (await page.locator('.s4-drawer-nav .s4-drawer-item').allTextContents()).map((item) => item.replace(/默认$/, '').trim());
  expect(drawerLabels).toEqual(['客户 CRM 系统', '体测总览', '体测中心', '学员名册']);
  await expect(page.locator('.s4-drawer-nav').getByRole('link', { name: '客户公海', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '关闭抽屉' }).click();

  // 默认今日待跟进 + 三 Tab + 内部入口
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await expect(page).toHaveTitle('28度客户CRM');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('客户 CRM 系统');
  const tabs = page.getByRole('tablist', { name: '统一工作台分区' }).getByRole('tab');
  await expect(tabs).toHaveCount(3);
  expect((await tabs.allInnerTexts()).map((text) => text.replace(/\d+/g, '').replace(/\s+/g, ''))).toEqual(['今日待跟进', '逾期', '我的客户']);
  await expect(page.getByTestId('crm-tab-today')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('crm-today-panel')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toContainText('客户公海');
  await expect(page.getByTestId('crm-pool-entry')).toContainText('内部入口');
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-today');

  // 逾期 Tab
  await page.getByTestId('crm-tab-overdue').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-overdue-empty');

  // 内部入口 → 客户公海（脱敏列表）→ 返回统一工作台
  await page.getByTestId('crm-pool-entry').click();
  await expect(page.getByTestId('crm-pool-panel')).toBeVisible();
  await expect(page.getByTestId('crm-pool-total')).toBeVisible();
  await expect(page.getByTestId('crm-pool-entry')).toHaveAttribute('aria-current', 'page');
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-p0-mobile-pool-entry');
  await page.getByTestId('crm-pool-back').click();
  await expect(page.getByTestId('crm-overdue-panel')).toBeVisible();

  // 我的客户 Tab
  await page.getByTestId('crm-tab-mine').click();
  await expect(page.getByTestId('crm-mine-panel')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
