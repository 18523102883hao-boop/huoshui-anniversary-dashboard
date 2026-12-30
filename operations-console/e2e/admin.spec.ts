import { expect, test } from './fixtures';
import { ACCOUNTS, expectNoHorizontalOverflow, expectReadablePrimaryButton, expectTableHeaderNotOverlapping, gotoDesktopTab, login, shot } from './helpers';

const MOCK_MODE = process.env.E2E_USE_MOCK_SERVER === '1';
const COACHMATE_FIXTURE_NOTE = '需独立 CoachMate 拆分夹具（4178/统一入口，本地 mock-server 仅承载经营中枢壳，不含体测页面）';

test.describe('总监（admin）全链路', () => {
  test('登录页：错误密码提示 → 默认经营首页 → 固定侧栏一级菜单 → 旧版业绩看板独立入口 → 独立体测总览', async ({ page }) => {
    await page.goto('/assessment/');
    await expect(page.locator('.login-card')).toBeVisible();
    await page.getByLabel('手机号').fill(ACCOUNTS.admin.phone);
    await page.getByLabel('密码', { exact: true }).fill('999999');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('手机号或密码错误');
    await shot(page, '01-login-error');

    await page.getByLabel('密码', { exact: true }).fill(ACCOUNTS.admin.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    // 1. 登录后默认进入独立经营首页（S4）
    await expect(page).toHaveURL(/\/assessment\/(?:\?.*)?$/);
    await expect(page.getByTestId('s4-home')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, '02-desktop-home');

    // 2. 固定侧栏一级菜单顺序严格一致（经营首页首位 + 保留旧业绩看板与全部原功能）
    await expect(page.locator('.sidebar')).toHaveClass(/pinned/);
    const labels = await page.locator('.sidebar-nav .nav-item').allTextContents();
    expect(labels.map((item) => item.trim())).toEqual(['经营首页', '业绩看板', '客户 CRM 系统', '任务盯办', '经理日报', '营销增长', '社媒管理', '电视大屏', '体测总览', '体测中心', '学员名册', '教练团队']);

    // 3. 旧版业绩看板保留独立入口与原样全宽可视化（主画布随固定侧栏缩进，无外层滚动条）
    await gotoDesktopTab(page, '业绩看板');
    await expect(page).toHaveURL(/\/assessment\/performance\/?$/);
    const iframe = page.locator('iframe[title="业绩看板"]');
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute('src', '/assessment/performance/boss.html');
    await expect(iframe.contentFrame().locator('#dashboard')).toBeVisible();
    const layoutMetrics = await page.evaluate(() => {
      const frame = document.querySelector('iframe.performance-frame')?.getBoundingClientRect();
      const sidebar = document.querySelector('.sidebar')?.getBoundingClientRect();
      return {
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        frameW: frame?.width ?? 0,
        frameH: frame?.height ?? 0,
        sidebarWidth: sidebar?.width ?? 0,
        outerScrollDelta: document.documentElement.scrollHeight - window.innerHeight
      };
    });
    expect(layoutMetrics.sidebarWidth).toBeGreaterThanOrEqual(176);
    expect(layoutMetrics.sidebarWidth).toBeLessThanOrEqual(192);
    expect(layoutMetrics.frameW).toBeGreaterThanOrEqual(layoutMetrics.viewportW - layoutMetrics.sidebarWidth - 2);
    expect(layoutMetrics.frameH).toBeGreaterThanOrEqual(layoutMetrics.viewportH - 2);
    expect(layoutMetrics.outerScrollDelta).toBeLessThanOrEqual(2);
    await shot(page, '02b-desktop-performance-retained');

    // 4. 切换到独立「体测总览」：独立 mock 模式明确校验 CoachMate 拆分边界；拆分夹具模式校验体测页面
    await gotoDesktopTab(page, '体测总览');
    await expect(page).toHaveURL(/\/assessment\/overview(?:#\/overview)?$/);
    if (MOCK_MODE) {
      await expect(page.getByTestId('coachmate-unavailable')).toBeVisible();
      await expect(page.getByTestId('coachmate-unavailable')).toContainText('CoachMate 体测端承接');
      await expectNoHorizontalOverflow(page);
      return;
    }
    await expect(page.getByRole('heading', { level: 1 })).toContainText('杨馆长');
    await expect(page.getByText('您当前正在使用初始密码')).toBeVisible();
    await expect(page.getByText('总监视角 · 全馆数据')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectReadablePrimaryButton(page);
    await shot(page, '02-admin-dashboard');
  });

  test('体测总览：全馆 KPI 与批次进度', async ({ page }) => {
    test.skip(MOCK_MODE, COACHMATE_FIXTURE_NOTE);
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '体测总览');
    const kpi = page.locator('.card', { hasText: '在读学员总数' }).locator('.kpi');
    await expect(kpi).toHaveText('24');
    await expect(page.locator('.card', { hasText: '在职教练数' }).locator('.kpi')).toHaveText('4');
    await expect(page.getByText('当前活跃批次')).toBeVisible();
    await expect(page.getByText('十一月全馆体测（现行 9 项）').first()).toBeVisible();
    await expect(page.getByText('即将开放').first()).toBeVisible();
  });

  test('体测中心：三个视图 + 9 项胶囊条 + 50 米跑全局隐藏', async ({ page }) => {
    test.skip(MOCK_MODE, COACHMATE_FIXTURE_NOTE);
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '体测中心');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('体测中心');

    // 视图 A：9 项胶囊条，且绝不出现 50 米跑
    const pills = page.locator('.pill-strip .pill');
    await expect(pills).toHaveCount(9);
    await expect(page.locator('body')).not.toContainText('50米跑');
    await shot(page, '03-admin-capture');

    // 点击「肩柔度」胶囊 → 出现优 / 中 / 差 三选一大按钮
    await page.locator('.pill', { hasText: '肩柔度' }).click();
    await expect(page.locator('.choice-row')).toBeVisible();
    await expect(page.locator('.choice-btn')).toHaveCount(3);

    // 点击胶囊可切换录入项目
    await pills.nth(3).click();
    await expect(pills.nth(3)).toHaveClass(/pill-active/);

    // 录入一条成绩（回车保存）
    const input = page.locator('.entry-input-wrap input');
    await input.fill('138.5');
    await input.press('Enter');
    await expect(page.locator('.toast', { hasText: '已保存' })).toBeVisible();

    // 视图 B：进度与补录 + 管理员教练分工
    await page.getByRole('tab', { name: '进度与补录' }).click();
    await expect(page.getByText('有缺测说明').first()).toBeVisible();
    await expect(page.getByRole('tab', { name: '按教练分工统计' })).toBeVisible();
    await shot(page, '04-admin-progress');
    await page.getByRole('tab', { name: '按教练分工统计' }).click();
    await expect(page.getByRole('columnheader', { name: '完成率' })).toBeVisible();
    await shot(page, '05-admin-coach-breakdown');

    // 视图 C：批量导入与小程序同步
    await page.getByRole('tab', { name: '批量导入与同步' }).click();
    await expect(page.getByText('下载带名单模板')).toBeVisible();
    await expect(page.getByText('同步到小程序测评记录')).toBeVisible();
    await shot(page, '06-admin-import');
    await expectNoHorizontalOverflow(page);
  });

  test('新建批次：默认 9 项现行项目，不含 50 米跑；空批次可安全删除', async ({ page }) => {
    test.skip(MOCK_MODE, COACHMATE_FIXTURE_NOTE);
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '体测中心');
    await page.getByRole('button', { name: '新建批次' }).first().click();

    await expect(page.getByRole('dialog')).toContainText('第 1 步 / 共 2 步');
    await page.getByLabel('批次名称').fill('自动化验收批次');
    await page.getByRole('button', { name: '下一步' }).click();

    await expect(page.getByRole('dialog')).toContainText('基础体能（现行 9 项）');
    await expect(page.getByRole('dialog')).not.toContainText('50米跑');
    const selectedCount = page.getByRole('dialog').getByText(/已选 \d+ 项/);
    await expect(selectedCount).toContainText('已选 9 项');
    await shot(page, '07-admin-new-batch');

    await page.getByRole('button', { name: '创建批次' }).click();
    await expect(page.locator('.toast', { hasText: '体测批次已创建' })).toBeVisible();
    await expect(page.getByRole('button', { name: '删除空批次' })).toBeVisible();

    await page.getByRole('button', { name: '删除空批次' }).click();
    await expect(page.getByRole('dialog')).toContainText('删除这个空批次');
    await page.getByRole('button', { name: '确认删除' }).click();
    await expect(page.locator('.toast', { hasText: '空批次已删除' })).toBeVisible();
    await expect(page.getByRole('button', { name: '删除空批次' })).toHaveCount(0);
  });

  test('学员名册与右侧详情抽屉', async ({ page }) => {
    test.skip(MOCK_MODE, COACHMATE_FIXTURE_NOTE);
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '学员名册');
    await expect(page.getByText('共 24 位学员')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '归属教练' })).toBeVisible();
    await expectTableHeaderNotOverlapping(page);
    await expectReadablePrimaryButton(page);
    await expectNoHorizontalOverflow(page);
    // 家长手机号绝不出现在页面上
    await expect(page.locator('body')).not.toContainText('1370000');
    await shot(page, '08-admin-students');

    await page.getByRole('button', { name: '林小满' }).first().click();
    const drawer = page.locator('.drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText('前往体测中心补录')).toBeVisible();
    await shot(page, '09-admin-student-drawer');

    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
  });

  test('教练团队：重置密码与停用二次确认', async ({ page }) => {
    test.skip(MOCK_MODE, COACHMATE_FIXTURE_NOTE);
    await login(page, ACCOUNTS.admin);
    await gotoDesktopTab(page, '教练团队');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('教练团队');
    await expect(page.getByText('在职教练总数')).toBeVisible();
    await expect(page.getByText('138****0001')).toBeVisible();
    await shot(page, '10-admin-coaches');

    await page.getByRole('button', { name: '重置密码' }).nth(1).click();
    await expect(page.getByRole('dialog')).toContainText('手机号后 6 位');
    await page.getByRole('button', { name: '确认重置' }).click();
    await expect(page.locator('.toast', { hasText: '手机号后 6 位' })).toBeVisible();

    await page.getByRole('button', { name: '停用' }).nth(1).click();
    await expect(page.getByRole('dialog')).toContainText('停用后该教练将无法登录网页中枢');
    await shot(page, '11-admin-disable-confirm');
    await page.getByRole('button', { name: '取消' }).click();
    // 管理员不能停用自己
    await expect(page.getByRole('button', { name: '停用' }).first()).toBeDisabled();
  });
});

test('imports scores by name and requires choosing the right student for duplicate names', async ({ page }) => {
  test.skip(MOCK_MODE, COACHMATE_FIXTURE_NOTE);
  await page.route('**/api/assessment/batches/demo_batch_current', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    const students = payload.data.stats.students;
    const candidates = students.filter((student: { studentName: string }) => ['唐小舟', '曹知远'].includes(student.studentName));
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) candidate.studentName = '同名验收学员';
    await route.fulfill({ response, json: payload });
  });
  await login(page, ACCOUNTS.admin);
  await gotoDesktopTab(page, '体测中心');
  await page.getByRole('tab', { name: '批量导入与同步' }).click();
  // Capture the exact Blob for macOS sandbox runs where Chromium emits the
  // download event but the host blocks persisting the downloaded file.
  await page.evaluate(() => {
    const original = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      if (blob instanceof Blob && blob.type.startsWith('text/csv')) Reflect.set(window, '__templateCsv', blob.text());
      return original(blob);
    };
  });
  const template = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载 CSV 模板' }).click();
  const { readFile } = await import('node:fs/promises');
  const downloaded = await template;
  expect(downloaded.suggestedFilename()).toMatch(/^体测模板_.+\.csv$/);
  const failure = await downloaded.failure();
  const csv: string = process.platform === 'darwin' && failure === 'canceled'
    ? await page.evaluate(() => Reflect.get(window, '__templateCsv'))
    : await readFile(await downloaded.path(), 'utf8');
  const header = csv.replace(/^\uFEFF/, '').split(/\r?\n/)[0].split(',');
  expect(header).not.toContain('学员编号');
  const columns = header.filter((column) => column !== '批次编号');
  expect(columns).toContain('肩柔度（优/中/差）');
  const values = new Map([
    ['学员姓名', '同名验收学员'],
    ['出生日期（如2018-05-01）', '2018/7/16'],
    ['肩柔度（优/中/差）', '优']
  ]);
  await page.locator('input[type=file]').setInputFiles({
    name: '姓名导入.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`${columns.join(',')}\n${columns.map((column) => values.get(column) ?? '').join(',')}\n`)
  });
  const confirm = page.getByRole('button', { name: '确认上传' });
  await expect(confirm).toBeDisabled();
  const chooser = page.getByRole('combobox', { name: /第 2 行/ });
  await expect(chooser).toBeVisible();
  const choice = chooser.locator('option').last();
  const chosenId = await choice.getAttribute('value');
  expect(chosenId).toBeTruthy();
  await chooser.selectOption(chosenId!);
  await expect(confirm).toBeEnabled();
  const preflight = page.waitForResponse(response => response.url().endsWith('/preview-sheet'));
  const profiles = page.waitForResponse(response => response.url().endsWith('/profile-batch'));
  const upload = page.waitForRequest(request => request.url().endsWith('/entries-batch'));
  const sync = page.waitForRequest(request => request.url().endsWith('/sync'));
  await confirm.click();
  expect((await preflight).ok()).toBe(true);
  const profileResponse = await profiles;
  expect(profileResponse.ok()).toBe(true);
  expect(profileResponse.request().postDataJSON().profileUpdates).toEqual([
    expect.objectContaining({ row: 2, studentId: chosenId, birthDate: '2018-07-16' })
  ]);
  expect((await upload).postDataJSON().entries).toEqual([
    { row: 2, studentId: chosenId, projectId: 'fitness.shoulder_flexibility', score: '优' }
  ]);
  expect((await sync).postDataJSON()).toEqual({studentIds:[chosenId]});
  await expect(page.getByRole('status').filter({hasText:'本次已同步'})).toBeVisible();
});
