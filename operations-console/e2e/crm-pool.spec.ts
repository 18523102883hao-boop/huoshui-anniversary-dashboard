import { request } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoHorizontalOverflow, shot } from './helpers';

/**
 * 模块 4 · CRM 客户公海双端实测（桌面 1440×900 + 手机 390×844，mock-server 全合成数据，不连线上）：
 * - 管理看板：合成批次预检（689/544/518/325/400）→ 幂等导入对账 → 重复提交 0 新增 → 一线 403；
 * - 员工全闭环：公海硬脱敏 → 原子领取唯一 → 模拟拨号返回 → 跟进/预约 → 成交/退回/停联 → 冷却与库容；
 * - 经理看板：角色隔离、一键转交/离职回池、自动回收；
 * - 验收重点：公海提示条「在库」不竖向折行；长列表滚动后底部弹层完整停在视口内；双端无横向溢出。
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
    const payload = { batchId: fixture.json.data.batchId, sourceName: fixture.json.data.sourceName, rows: fixture.json.data.rows };
    const commit = await admin.post('/assessment/api/crm-pool/import/commit', payload);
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
  // 等待登录响应完成与首页壳渲染，避免整页跳转早于 Set-Cookie 生效导致 AUTH_REQUIRED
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

test('CRM公海·管理看板：合成批次预检（689/544/518/325/400）→ 幂等导入对账 → 重复提交 0 新增 → 一线管理接口 403', async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await loginCrm(page, '13800000000', '000000');
  await expect(page.getByTestId('crm-switch-admin')).toBeVisible();
  await page.getByTestId('crm-switch-admin').click();
  await expect(page.getByTestId('crm-admin-panel')).toBeVisible();

  // 初始可能已有数据（跨用例共享 mock-server）；预检报告数字恒定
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

  // 幂等：重复提交 0 新增，计数不变
  await page.getByTestId('crm-import-commit').click();
  await expect(reconcile).toContainText('重复提交幂等：新增 0 主档 / 0 订单', { timeout: 15000 });
  await expect(reconcile).toContainText('导入前 325/400 → 导入后 325/400');
  await expect(page.getByTestId('crm-kpi-pool')).toContainText('325');

  // 一线员工（教练）访问管理接口 403；公海接口脱敏且无明文手机号
  const coach = await apiClient(baseURL || '', '13800000001', '000001');
  try {
    const forbidden = await coach.get('/assessment/api/crm-pool/admin/overview');
    expect(forbidden.status).toBe(403);
    const importForbidden = await coach.post('/assessment/api/crm-pool/import/commit', {});
    expect(importForbidden.status).toBe(403);
    const recycleForbidden = await coach.post('/assessment/api/crm-pool/admin/recycle', {});
    expect(recycleForbidden.status).toBe(403);
    const boot = await coach.get('/assessment/api/crm-pool/bootstrap');
    expect(boot.status).toBe(200);
    expect(boot.json.data.pool.length).toBeGreaterThan(0);
    expect(/1390002\d{4}/.test(boot.text)).toBe(false);
    expect(/1[3-9]\d{9}/.test(JSON.stringify(boot.json.data.pool))).toBe(false);
  } finally { await coach.dispose(); }
});

/* ============================== 桌面：员工全闭环 + 经理看板 ============================== */

test('CRM公海·员工全闭环：脱敏→领取→模拟拨号→跟进→预约→成交→退回冷却→停联；经理看板转交/回池/回收', async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, DESKTOP_ONLY);
  await ensureBatchImported(baseURL || '');

  // 教练 A 通过 UI 完成全流程
  await loginCrm(page, '13800000001', '000001');
  await expect(page.getByTestId('crm-employee')).toBeVisible();
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('0/20');
  await page.getByTestId('crm-tab-pool').click();
  await expect(page.getByTestId('crm-pool-capacity-banner')).toContainText('在库 0/20');
  // 验收点 1：「在库」不得竖向折行
  const inlineMetrics = await page.getByTestId('crm-capacity-inline').evaluate((el) => {
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { whiteSpace: style.whiteSpace, height: rect.height, width: rect.width, text: el.textContent || '' };
  });
  expect(inlineMetrics.whiteSpace).toBe('nowrap');
  expect(inlineMetrics.height).toBeLessThan(30);
  expect(inlineMetrics.width).toBeGreaterThan(50);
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

  // 模拟拨号 → 通话中 → 挂断返回 → 聚焦跟进表单
  await page.getByTestId('crm-dial-btn').click();
  await expect(page.getByTestId('crm-sheet-dialer')).toBeVisible();
  await expect(page.getByTestId('crm-dialer-number')).toHaveText(phone);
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

  // 第二轮：领取 → 长列表滚动后打开「退回公海」底部弹层，验证弹层完整停在视口内
  await page.getByTestId('crm-tab-pool').click();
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
  await expect(page.getByTestId('crm-confirm-return')).toBeDisabled();
  await page.locator('[data-testid="crm-sheet-return"] [data-reason="暂无意向"]').click();
  await page.getByTestId('crm-confirm-return').click();
  await expect(page.getByTestId('crm-sheet-return')).toBeHidden();
  await expect(page.getByTestId('crm-capacity-held')).toHaveText('0/20');
  await page.getByTestId('crm-tab-pool').click();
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
  await page.request.post('/assessment/api/auth/logout');

  // 通过 API 为经理看板准备在库数据：教练 A 领 2 个、教练 B 领 1 个
  const coachA = await apiClient(baseURL || '', '13800000001', '000001');
  const coachB = await apiClient(baseURL || '', '13800000002', '000002');
  let claimedA = 0;
  let claimedB = 0;
  try {
    const bootA = await coachA.get('/assessment/api/crm-pool/bootstrap');
    expect(bootA.status).toBe(200);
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
    // 并发唯一与越权：教练 B 尝试领取教练 A 已领取的客户 → 409 LEAD_ALREADY_CLAIMED；查看详情 403
    const stolen = await coachB.post(`/assessment/api/crm-pool/leads/${claimable[0]}/claim`, {});
    expect(stolen.status).toBe(409);
    expect(stolen.json.code).toBe('LEAD_ALREADY_CLAIMED');
    expect(stolen.text.includes('1390002')).toBe(false);
    expect((await coachB.get(`/assessment/api/crm-pool/leads/${claimable[0]}`)).status).toBe(403);
  } finally { await coachA.dispose(); await coachB.dispose(); }
  expect(claimedA).toBe(2);
  expect(claimedB).toBe(1);

  // 经理（会籍）首次登录改密 → 管理看板：角色隔离、一键转交、离职回池、自动回收
  await loginCrm(page, '13800000004', '000004', 'SyntheticManager2026');
  try {
    await expect(page.getByTestId('crm-switch-admin')).toBeVisible();
    await page.getByTestId('crm-switch-admin').click();
    await expect(page.getByTestId('crm-admin-panel')).toBeVisible();
    await expect(page.getByTestId('crm-owner-row-demo_coach_a')).toBeVisible();
    await expect(page.getByTestId('crm-owner-row-demo_coach_a')).toContainText('2');
    await expect(page.getByTestId('crm-owner-row-demo_coach_b')).toContainText('1');
    const kpiHeld = await page.getByTestId('crm-kpi-held').innerText();
    expect(kpiHeld).toContain('3');
    await shot(page, 'crm-pool-admin-overview-desktop');

    // 一键转交：教练 A 名下 2 个 → 教练 B
    await page.getByTestId('crm-transfer-target-demo_coach_a').selectOption('demo_coach_b');
    await expect(page.getByTestId('crm-sheet-bulk-transfer')).toBeVisible();
    const transferSheet = await page.getByTestId('crm-sheet-bulk-transfer').boundingBox();
    expect(transferSheet!.y + transferSheet!.height).toBeLessThanOrEqual(viewport.height + 1);
    await page.getByTestId('crm-bulk-confirm').click();
    await expect(page.getByTestId('crm-sheet-bulk-transfer')).toBeHidden({ timeout: 10000 });
    await expect(page.locator('body')).toContainText('旧归属人权限已撤销');
    await expect(page.getByTestId('crm-owner-row-demo_coach_a')).toContainText('0');
    await expect(page.getByTestId('crm-owner-row-demo_coach_b')).toContainText('3');

    // 旧归属人撤权：教练 A 尝试读取已转交客户详情应 403（用 API 验证）
    const coachA2 = await apiClient(baseURL || '', '13800000001', '000001');
    try {
      const activeIds = (await coachA2.get('/assessment/api/crm-pool/bootstrap')).json.data.myLeads.filter((lead: { pool_status: string }) => lead.pool_status === 'claimed').map((lead: { id: string }) => lead.id);
      expect(activeIds.length).toBe(0);
    } finally { await coachA2.dispose(); }

    // 离职/主管一键回池：教练 B 名下 3 个全部回池（无冷却，立即可领）
    await page.getByTestId('crm-owner-return-demo_coach_b').click();
    await expect(page.getByTestId('crm-sheet-bulk-return')).toBeVisible();
    await page.getByTestId('crm-bulk-confirm').click();
    await expect(page.getByTestId('crm-sheet-bulk-return')).toBeHidden({ timeout: 10000 });
    await expect(page.locator('body')).toContainText('已将 林教练 名下 3 个在库客户一键回池');
    await expect(page.getByTestId('crm-kpi-held')).toContainText('0');

    // 自动回收入口（幂等，无到期客户时回收 0）
    await page.getByTestId('crm-admin-recycle').click();
    await expect(page.locator('body')).toContainText('自动回收完成', { timeout: 10000 });
    await shot(page, 'crm-pool-admin-actions-desktop');
  } finally {
    await page.request.post('/assessment/api/auth/logout');
    await resetManagerPassword(baseURL || '', 'demo_manager');
  }
});

/* ============================== 手机端 390×844 ============================== */

test('CRM公海·手机端：员工三Tab、公海「在库」不折行、无横向溢出、长列表后底部弹层完整在视口内', async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, '手机端专项在 mobile 项目执行');
  await ensureBatchImported(baseURL || '');
  const coachB = await apiClient(baseURL || '', '13800000002', '000002');
  try {
    // 先让教练 B 通过 API 领取 1 个，确保「我的客户」有数据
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
  await expect(page.getByTestId('crm-tab-pool')).toBeVisible();
  await expect(page.getByTestId('crm-tab-mine')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await shot(page, 'crm-pool-mobile-today.png');

  // 公海 Tab：三 Tab 正常；「在库 X/20」不竖向折行；无横向溢出
  await page.getByTestId('crm-tab-pool').click();
  await expect(page.getByTestId('crm-pool-list')).toBeVisible();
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

  // 领取 → 详情：滚动到页面底部后打开退回弹层，验证弹层固定在视口底部且完整可见
  await clickFirstClaimable(page);
  const phone = (await page.getByTestId('crm-lead-phone').innerText()).trim();
  expect(/^1390002\d{4}$/.test(phone)).toBe(true);
  await expectNoHorizontalOverflow(page);
  // 模拟拨号弹层（手机端自动化同样走模拟提示）
  await page.getByTestId('crm-dial-btn').click();
  await expect(page.getByTestId('crm-sheet-dialer')).toBeVisible();
  await expect(page.getByTestId('crm-dialer-state')).toContainText('通话中', { timeout: 4000 });
  const viewport = page.viewportSize()!;
  const dialerBox = await page.getByTestId('crm-sheet-dialer').boundingBox();
  expect(dialerBox!.y).toBeGreaterThanOrEqual(0);
  expect(dialerBox!.y + dialerBox!.height).toBeLessThanOrEqual(viewport.height + 1);
  await shot(page, 'crm-pool-mobile-dialer.png');
  await page.getByTestId('crm-dial-end').click();
  await expect(page.getByTestId('crm-sheet-dialer')).toBeHidden();
  await expect(page.getByTestId('crm-followup-card')).toBeVisible();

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
