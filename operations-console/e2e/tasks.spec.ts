import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';
import {
  ACCOUNTS, expectNoHorizontalOverflow, expectReadablePrimaryButton,
  gotoDesktopTab, login, shot
} from './helpers';

const MANAGER_1 = { phone: '13800000004', initialPassword: '000004', name: '周经理' };
const MANAGER_2 = { phone: '13800000005', initialPassword: '000005', name: '钱经理' };
const MANAGER_NEW_PW = 'SyntheticManager2026';

/** 登录经理账号（兼容已被前序用例改密或首次登录强制改密两种状态），返回是否由本次触发了首改 */
async function loginManager(page: Page, account: { phone: string; initialPassword: string }): Promise<boolean> {
  await page.request.post('/api/auth/logout');
  const tryNew = await page.request.post('/api/auth/login', {
    data: { phone: account.phone, password: MANAGER_NEW_PW }
  });
  if (tryNew.ok()) {
    await page.goto('/assessment/tasks');
    await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
    return false;
  }
  await login(page, { phone: account.phone, password: account.initialPassword });
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByLabel('当前密码').fill(account.initialPassword);
  await page.getByLabel('新密码', { exact: true }).fill(MANAGER_NEW_PW);
  await page.getByLabel('确认新密码').fill(MANAGER_NEW_PW);
  await page.getByRole('button', { name: '修改并进入' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page).toHaveURL(/\/assessment\/performance$/);
  await gotoDesktopTab(page, '任务盯办');
  await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
  return true;
}

test.describe('任务盯办 · 双端全链路验收', () => {
  test('桌面端全闭环：总监审稿拆单下发 → 经理 1 空填拦截与提审 → 经理 2 防误消与硬脱敏 → 退回保原截止日 → 重提验收关闭', async ({ page, isMobile }) => {
    test.skip(isMobile, '桌面端执行双角色完整协作闭环');
    let changedManager2Password = false;
    try {
      // 1. 总监登录进入「任务盯办」并截图自查
      await login(page, ACCOUNTS.admin);
      await gotoDesktopTab(page, '任务盯办');
      await expect(page).toHaveURL(/\/assessment\/tasks$/);
      await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
      await expect(page.getByRole('button', { name: '新建任务' })).toBeVisible();
      await expect(page.getByLabel('待我验收区')).toBeVisible();
      await expect(page.getByLabel('待下发草稿区')).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await expectReadablePrimaryButton(page);
      await shot(page, '23-admin-tasks-desktop');

      // 2. 整场丢弃外部供应商会议草稿
      const vendorGroup = page.locator('[data-testid="draft-meeting-group"]', { hasText: '外部供应商洽谈（待甄别）' });
      await expect(vendorGroup).toBeVisible();
      await vendorGroup.getByRole('button', { name: '整场丢弃' }).click();
      await expect(page.getByRole('dialog', { name: '整场丢弃会议草稿' })).toBeVisible();
      await page.getByRole('button', { name: '确认整场丢弃' }).click();
      await expect(page.locator('.toast', { hasText: '整场丢弃' })).toBeVisible();
      await expect(vendorGroup).toHaveCount(0);

      // 3. 审定草稿并拆分为双经理独立任务下发（设定明确截止日 2026-12-25）
      const splitTitle = '复盘秋季续费转化名单并补齐跟进话术';
      const draftCard = page.locator('[data-testid="draft-task-card"]', { hasText: splitTitle });
      await expect(draftCard).toBeVisible();
      await draftCard.getByRole('button', { name: '编辑 / 拆单' }).click();

      const publishDialog = page.getByRole('dialog', { name: '审定草稿 / 拆单下发' });
      await expect(publishDialog).toBeVisible();
      await publishDialog.getByLabel('截止日期（选填）').fill('2026-12-25');
      // 周经理已预选，再勾选钱经理形成双经理拆单
      await publishDialog.getByRole('button', { name: /钱经理/ }).click();
      await expect(publishDialog.getByText('已同时选择 2 位责任人')).toBeVisible();
      await publishDialog.getByRole('button', { name: '拆分下发（2 单）' }).click();
      await expect(page.locator('.toast', { hasText: '拆分为 2 条独立任务下发' })).toBeVisible();

      // 4. 经理 1（周经理）登录：验证无草稿/无私密/无建单按钮 + 截图 + 空填拦截 + 提交成果凭据
      await loginManager(page, MANAGER_1);
      await expect(page.getByRole('button', { name: '新建任务' })).toHaveCount(0);
      await expect(page.getByLabel('待下发草稿区')).toHaveCount(0);
      await expect(page.locator('body')).not.toContainText('评估下季度场馆续租与年度预算方案');
      await expect(page.getByLabel('我的任务指标')).toContainText('我的逾期');
      await expect(page.getByLabel('我的任务指标')).toContainText('我的待办');
      await expect(page.getByLabel('我的任务指标')).toContainText('待总监验收');
      await expectNoHorizontalOverflow(page);
      await expectReadablePrimaryButton(page);
      await shot(page, '24-manager-tasks-desktop');

      const m1SplitCard = page.locator('[data-testid="manager-my-task-card"]', { hasText: splitTitle });
      await expect(m1SplitCard).toBeVisible();
      await m1SplitCard.getByRole('button', { name: '提交完成' }).click();

      const submitDialog = page.getByRole('dialog', { name: '提交完成成果' });
      await expect(submitDialog).toBeVisible();
      const submitBtn = submitDialog.getByRole('button', { name: '提交总监验收' });
      // 空填或少于 2 字必须禁用提交
      await expect(submitBtn).toBeDisabled();
      await submitDialog.getByLabel('完成成果说明（必填，2–500 字）').fill('好');
      await submitDialog.getByLabel('可核查凭据（必填，2–500 字）').fill('图');
      await expect(submitBtn).toBeDisabled();

      // 填齐成果说明与可核查凭据后正常提交
      await submitDialog.getByLabel('完成成果说明（必填，2–500 字）').fill('已完成秋季高意向续费名单回访，11 组家长确认本周续卡');
      await submitDialog.getByLabel('可核查凭据（必填，2–500 字）').fill('飞书台账 #2026-12-renewal 及微信回访群截图');
      await expect(submitBtn).toBeEnabled();
      await submitBtn.click();
      await expect(page.locator('.toast', { hasText: '等待总监验收' })).toBeVisible();

      // 5. 经理 2（钱经理）登录：确认本人拆单仍在「我的待办」且看不到经理 1 逾期红标与退回原因
      changedManager2Password = await loginManager(page, MANAGER_2);
      const m2SplitCard = page.locator('[data-testid="manager-my-task-card"]', { hasText: splitTitle });
      await expect(m2SplitCard).toBeVisible();
      await expect(m2SplitCard.getByRole('button', { name: '提交完成' })).toBeVisible();

      await page.getByRole('tab', { name: /团队公开协作/ }).click();
      const peerOverdueCard = page.locator('[data-testid="manager-peer-task-card"]', { hasText: '核查周末体验课未到场回访表' });
      await expect(peerOverdueCard).toBeVisible();
      await expect(peerOverdueCard).toContainText('周经理');
      await expect(peerOverdueCard).not.toContainText('已逾期');
      await expect(peerOverdueCard).not.toContainText('请补充未接通家长的二次回访时间与备注');
      await expect(peerOverdueCard.getByRole('button', { name: '提交完成' })).toHaveCount(0);

      // 6. 总监登录退回重做：空原因被拦，填写原因退回后严格保留原截止日 2026-12-25
      await page.request.post('/api/auth/logout');
      await login(page, ACCOUNTS.admin);
      await gotoDesktopTab(page, '任务盯办');
      const reviewCard = page.locator('[data-testid="review-task-card"]', { hasText: splitTitle });
      await expect(reviewCard).toBeVisible();
      await expect(reviewCard).toContainText('已完成秋季高意向续费名单回访');
      await expect(reviewCard).toContainText('飞书台账 #2026-12-renewal');
      await reviewCard.getByRole('button', { name: '退回重做' }).click();

      const rejectDialog = page.getByRole('dialog', { name: '退回重做' });
      await expect(rejectDialog).toContainText('2026-12-25');
      const rejectConfirm = rejectDialog.getByRole('button', { name: '确认退回' });
      await expect(rejectConfirm).toBeDisabled();
      await rejectDialog.getByLabel('退回原因（必填，2–500 字）').fill('缺');
      await expect(rejectConfirm).toBeDisabled();
      await rejectDialog.getByLabel('退回原因（必填，2–500 字）').fill('请补齐未续费家长的具体顾虑分类表');
      await expect(rejectConfirm).toBeEnabled();
      await rejectConfirm.click();
      await expect(page.locator('.toast', { hasText: '原截止日期不变' })).toBeVisible();

      // 7. 经理 1 重新登录看到退回原因横幅 + 原截止日不变，重提成果与凭据
      await loginManager(page, MANAGER_1);
      const reopenedCard = page.locator('[data-testid="manager-my-task-card"]', { hasText: splitTitle });
      await expect(reopenedCard).toBeVisible();
      await expect(reopenedCard).toContainText('2026-12-25');
      await expect(reopenedCard.getByTestId('manager-reject-banner')).toContainText('请补齐未续费家长的具体顾虑分类表');
      await reopenedCard.getByRole('button', { name: '提交完成' }).click();
      const resubmitDialog = page.getByRole('dialog', { name: '提交完成成果' });
      await resubmitDialog.getByLabel('完成成果说明（必填，2–500 字）').fill('已补齐 7 位暂缓续费家长的顾虑分类与二次跟进安排');
      await resubmitDialog.getByLabel('可核查凭据（必填，2–500 字）').fill('飞书台账 #2026-12-renewal-v2 已更新');
      await resubmitDialog.getByRole('button', { name: '提交总监验收' }).click();
      await expect(page.locator('.toast', { hasText: '等待总监验收' })).toBeVisible();

      // 8. 总监最终确认关闭任务
      await page.request.post('/api/auth/logout');
      await login(page, ACCOUNTS.admin);
      await gotoDesktopTab(page, '任务盯办');
      const finalReviewCard = page.locator('[data-testid="review-task-card"]', { hasText: splitTitle });
      await expect(finalReviewCard).toBeVisible();
      await finalReviewCard.getByRole('button', { name: '确认关闭' }).click();
      await expect(page.locator('.toast', { hasText: '已确认验收并关闭任务' })).toBeVisible();

      await page.getByRole('tab', { name: /已完成/ }).click();
      await expect(page.locator('[data-testid="director-task-card"]', { hasText: splitTitle })).toBeVisible();
    } finally {
      // 若本次用例修改了 demo_manager_m 初始密码，恢复其初始状态以免影响后续移动端用例
      if (changedManager2Password) {
        await page.request.post('/api/auth/logout');
        await page.request.post('/api/auth/login', { data: ACCOUNTS.admin });
        await page.request.post('/api/hub/admin/coaches/demo_manager_m/reset-password', { data: {} });
      }
    }
  });

  test('移动端（390×844 / 360×800）：底栏一键进入任务盯办且零横向溢出', async ({ page, isMobile }) => {
    test.skip(!isMobile, '仅在移动端视口执行手机端任务盯办验收');
    await login(page, ACCOUNTS.admin);
    const bottomNav = page.getByRole('navigation', { name: '底部快捷导航' });
    await expect(bottomNav).toBeVisible();
    await bottomNav.getByRole('link', { name: '盯办' }).click();
    await expect(page).toHaveURL(/\/assessment\/tasks$/);
    await expect(page.getByRole('heading', { level: 1, name: '任务盯办' })).toBeVisible();
    await expect(page.getByRole('button', { name: '新建任务' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectReadablePrimaryButton(page);
    await shot(page, '25-mobile-tasks');

    await page.setViewportSize({ width: 360, height: 800 });
    await expectNoHorizontalOverflow(page);
  });
});
