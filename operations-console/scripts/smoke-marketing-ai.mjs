#!/opt/homebrew/bin/node
/**
 * 营销中心「AI 拆解 → 口播/分镜脚本 → 生成宣传任务草稿」本地隔离 UI 冒烟（Mock AI 桥 + Mock server + Playwright）。
 * 绝不连接线上环境或真实模型：全部使用合成数据、内存 store、mock 桥。
 *
 * 用法：PATH=/opt/homebrew/bin:$PATH node scripts/smoke-marketing-ai.mjs
 * 可选环境变量：SMOKE_PORT（默认 4199）、SMOKE_AI_PORT（默认 18893）、SMOKE_OUT_DIR（截图目录，默认 /tmp/marketing-ai-smoke）
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NODE = process.execPath;
const PORT = Number(process.env.SMOKE_PORT || 4199);
const DOUYIN_PORT = Number(process.env.SMOKE_DOUYIN_PORT || 18894);
const DOUYIN_BASE = `http://127.0.0.1:${DOUYIN_PORT}`;
const AI_PORT = Number(process.env.SMOKE_AI_PORT || 18893);
const OUT_DIR = process.env.SMOKE_OUT_DIR || '/tmp/marketing-ai-smoke';
const BASE = `http://127.0.0.1:${PORT}`;
const AI_BASE = `http://127.0.0.1:${AI_PORT}`;
mkdirSync(OUT_DIR, { recursive: true });

const children = [];
function spawnChild(label, args, env = {}) {
  const child = spawn(NODE, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => { if (process.env.SMOKE_VERBOSE === '1') process.stdout.write(`[${label}] ${chunk}`); });
  child.stderr.on('data', (chunk) => process.stderr.write(`[${label}:err] ${chunk}`));
  children.push(child);
  return child;
}
async function waitFor(url, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`服务未就绪: ${url}`);
}

async function main() {
  spawnChild('mock-ai', ['scripts/mock-marketing-ai-bridge.mjs', String(AI_PORT), 'normal']);
  spawnChild('mock-douyin', ['scripts/mock-douyin-bridge.mjs', String(DOUYIN_PORT)]);
  spawnChild('mock-server', ['scripts/mock-server.mjs', String(PORT)], { DOUYIN_BRIDGE_URL: DOUYIN_BASE, MARKETING_AI_BRIDGE_URL: AI_BASE, MARKETING_AI_BRIDGE_TOKEN: 'synthetic-bridge-token' });
  await waitFor(`${AI_BASE}/healthz`);
  await waitFor(`${DOUYIN_BASE}/healthz`);
  await waitFor(`${BASE}/api/health`);

  const browser = await chromium.launch({ headless: true, executablePath: process.env.LOCAL_CHROME });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === BASE ? route.continue() : route.abort());
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
    const page = await context.newPage();
    const errors = [];
    const localOnly = (route) => new URL(route.request().url()).origin === BASE ? route.continue() : route.abort();
    const retries = async (context, page, prefix) => {
      const requests = [];
      await page.route('**/generate-task-draft', async (route) => {
        requests.push(route.request().postDataJSON().request_id);
        if (requests.length > 1) return route.continue();
        const saved = await route.fetch({ maxRedirects: 0 });
        assert.equal(saved.status(), 200);
        return route.abort();
      });
      const button = page.getByTestId('ai-draft-submit-btn');
      await button.click();
      await page.getByTestId('ai-draft-error').waitFor({ timeout: 10000 });
      await page.screenshot({ path: join(OUT_DIR, `${prefix}-draft-retry.png`) });
      await button.click();
      await page.waitForSelector('.modal', { state: 'detached' });
      assert.equal(requests.length, 2);
      assert.equal(requests[0], requests[1]);
      assert.match(requests[0], /^[a-f0-9-]{36}$/);
      const result = await context.request.get(`${BASE}/assessment/api/marketing/tasks`);
      assert.equal(result.status(), 200);
      return (await result.json()).data.items.filter((task) => task.title.startsWith('拍摄宣传任务：'));
    };
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('net::ERR_FAILED')) errors.push(message.text()); });

    // 登录（总监演示账号，合成数据；mock server 内存 store）
    await page.goto(`${BASE}/assessment/`);
    await page.getByLabel('手机号').fill('13800000000');
    await page.getByLabel('密码', { exact: true }).fill('000000');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForSelector('.app-main');

    await page.goto(`${BASE}/assessment/marketing?tab=topics`);
    await page.getByTestId('douyin-bind-btn').click();
    await page.getByTestId('douyin-qr-image').waitFor();
    const openAuthorization = page.getByRole('link', { name: '在本机直接打开授权' });
    assert.equal(await openAuthorization.getAttribute('href'), 'https://example.com/mock-douyin-scan');
    await page.getByTestId('douyin-copy-authorization').click();
    await page.waitForFunction(() => navigator.clipboard.readText().then(text => text.endsWith('/mock-douyin-scan')));
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).last().click();

    await page.waitForSelector('[data-testid="ai-breakdown-btn"]');
    const topicCount = await page.locator('.mkt-item-card').count();
    assert.ok(topicCount >= 3, `选题库应有演示选题，实际 ${topicCount}`);
    // 抖音收藏卡与 6 栏导航仍在
    assert.equal(await page.locator('.mkt-douyin-card').count(), 1, '抖音收藏卡应保留');
    assert.equal(await page.locator('.mkt-tab').count(), 6, '营销中心 6 栏应保留');

    // 首次并发保存后模拟响应丢失，重试读取已写入的那份模板。
    let savedBreakdown;
    let lostResponse = false;
    await page.route('**/ai-breakdown', async (route) => {
      if (lostResponse) return route.continue();
      lostResponse = true;
      const [browserResponse, concurrentResponse] = await Promise.all([
        route.fetch({ maxRedirects: 0 }),
        context.request.post(route.request().url(), { data: {}, maxRedirects: 0 })
      ]);
      assert.equal(browserResponse.status(), 200);
      assert.equal(concurrentResponse.status(), 200);
      savedBreakdown = (await browserResponse.json()).data.template.id;
      assert.equal((await concurrentResponse.json()).data.template.id, savedBreakdown);
      await route.abort();
    });
    await page.getByTestId('ai-breakdown-btn').first().click();
    await page.getByTestId('ai-error').waitFor({ timeout: 15000 });
    await page.screenshot({ path: join(OUT_DIR, 'desktop-ai-breakdown-retry.png') });
    const retryResponse = page.waitForResponse(response => response.url().endsWith('/ai-breakdown') && response.ok());
    await page.getByTestId('ai-retry-btn').click();
    assert.equal((await (await retryResponse).json()).data.template.id, savedBreakdown);
    await page.waitForSelector('[data-testid="ai-meta"]');
    await page.waitForSelector('[data-testid="ai-section-hook3s"]');
    const modalText = await page.locator('.modal').innerText();
    for (const expected of ['黄金 3 秒钩子', '内容结构', '为什么有效', '可复制要点', '契合 28 度业务', '合规与隐私提醒', '抖音口播脚本', '抖音分镜表', '小红书改写', '朋友圈文案', 'AI 可拍脚本']) {
      assert.ok(modalText.includes(expected), `AI 拆解弹窗应包含「${expected}」`);
    }
    await page.waitForTimeout(450);
    await page.screenshot({ path: join(OUT_DIR, 'desktop-ai-result.png'), fullPage: false });

    // 2) 各段复制按钮：复制黄金3秒 → 剪贴板内容校验
    const expectedHookId = await page.locator('[data-testid="ai-section-hook3s"] li').first().innerText();
    await page.locator('[data-testid="ai-copy-hook3s"]').click();
    await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text.includes('1.')));
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(clipboard.includes(expectedHookId), `剪贴板应包含黄金3秒首条（${expectedHookId}），实际：${clipboard.slice(0, 80)}`);
    await page.waitForFunction(() => document.querySelector('[data-testid="ai-copy-hook3s"]')?.textContent?.includes('已复制'));
    await page.locator('[data-testid="ai-copy-oralScript"]').click();
    await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text.includes('口播稿：') && text.includes('CTA：')));
    await page.locator('[data-testid="ai-copy-storyboard"]').click();
    await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text.includes('画面：') && text.includes('字幕：')));

    // 3) 底部「生成宣传任务草稿」小表单 → 确认 → 跳到宣传任务 tab 且出现在待审草稿
    const topicTitle = (await page.locator('.modal h2').innerText()).replace(/^AI 拆解 · /, '').trim();
    await page.locator('[data-testid="ai-draft-open-btn"]').click();
    await page.waitForSelector('[data-testid="ai-draft-form"]');
    await page.locator('[data-testid="ai-draft-department"]').selectOption('yongxun');
    await page.locator('[data-testid="ai-draft-channel"]').selectOption('XHS-ET01');
    const desktopDrafts = await retries(context, page, 'desktop');
    assert.equal(desktopDrafts.length, 1);
    await page.waitForFunction(() => {
      const active = document.querySelector('.mkt-tab.active');
      return active && active.textContent?.includes('宣传任务');
    }, undefined, { timeout: 10000 });
    await page.waitForFunction((title) => {
      const cards = [...document.querySelectorAll('.mkt-item-card')];
      return cards.some((card) => card.textContent?.includes(`拍摄宣传任务：${title}`) && card.textContent?.includes('待审草稿'));
    }, topicTitle, { timeout: 10000 });
    const taskCard = page.locator('.mkt-item-card', { hasText: `拍摄宣传任务：${topicTitle}` }).first();
    const taskCardText = await taskCard.innerText();
    for (const expected of ['待审草稿', '泳训部', 'XHS-ET01', 'AI 拆解要点', '【口播摘要】', '【分镜摘要】', 'AI拆解·']) {
      assert.ok(taskCardText.includes(expected), `任务草稿卡片应包含「${expected}」，实际：${taskCardText.slice(0, 300)}`);
    }
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(OUT_DIR, 'desktop-task-draft.png'), fullPage: false });
    assert.equal(await page.locator('.modal').count(), 0, '生成草稿后弹窗应关闭');

    // 4) 已有记录时直接回看（不重新请求 AI），可点「重新生成」
    await page.locator('.mkt-tab', { hasText: '选题库' }).click();
    await page.locator('[data-testid="ai-breakdown-btn"]').first().click();
    await page.waitForSelector('[data-testid="ai-meta"]');
    await page.waitForSelector('[data-testid="ai-regenerate-btn"]');
    assert.equal(await page.locator('[data-testid="ai-loading"]').count(), 0, '已有记录应直接展示，不进入 loading');
    const redoResponse = page.waitForResponse(response => response.url().endsWith('/ai-breakdown') && response.ok());
    await page.getByTestId('ai-regenerate-btn').click();
    const redo = await redoResponse;
    assert.equal(redo.request().postDataJSON().regenerate, true);
    const redoData = (await redo.json()).data;
    assert.equal(redoData.template.id, savedBreakdown);
    assert.equal(redoData.updated, true);
    await page.locator('.mkt-ai-source summary').click();
    await page.getByLabel('口播原文').fill('这是一条由编辑手工校对的合成口播。');
    await page.getByLabel('改写目标赛道').selectOption('huiji');
    const manualResponse = page.waitForResponse(response => response.url().endsWith('/ai-breakdown') && response.ok());
    await page.getByRole('button', { name: '按当前素材和赛道生成' }).click();
    const manual = (await (await manualResponse).json()).data;
    assert.equal(manual.sourceMaterial.mode, 'manual');
    assert.equal(manual.meta.targetBusinessLine, 'huiji');
    await page.getByTestId('ai-copy-full-shoot').click();
    await page.waitForFunction(() => navigator.clipboard.readText().then(text => text.includes('分镜表')));
    await page.waitForSelector('[data-testid="ai-meta"]');
    await page.locator('.modal-footer button', { hasText: /^关闭$/ }).click();
    await page.waitForSelector('.modal', { state: 'detached' });

    // 4b) 通用业务线选题也生成一份拆解（供经理只读回看）
    const generalCard = page.locator('.mkt-item-card', { hasText: '第一次去游泳馆，怎么判断水质管理好不好' }).first();
    if (await generalCard.count()) {
      await generalCard.locator('[data-testid="ai-breakdown-btn"]').click();
      await page.waitForSelector('[data-testid="ai-meta"]');
      await page.locator('.modal-footer button', { hasText: /^关闭$/ }).click();
      await page.waitForSelector('.modal', { state: 'detached' });
    }

    // 4c) 经理视角：不显示 AI拆解/生成草稿按钮；本部门+通用中已生成的选题可只读「查看AI拆解」
    const managerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await managerContext.route('**/*', localOnly);
    const managerPage = await managerContext.newPage();
    await managerPage.goto(`${BASE}/assessment/`);
    await managerPage.getByLabel('手机号').fill('13800000004');
    await managerPage.getByLabel('密码', { exact: true }).fill('000004');
    await managerPage.getByRole('button', { name: '登录', exact: true }).click();
    await managerPage.getByLabel('当前密码').waitFor({ state: 'visible' });
    await managerPage.getByLabel('当前密码').fill('000004');
    await managerPage.getByLabel('新密码', { exact: true }).fill('SyntheticManager2026');
    await managerPage.getByLabel('确认新密码').fill('SyntheticManager2026');
    await managerPage.getByRole('button', { name: '修改并进入' }).click();
    await managerPage.getByLabel('当前密码').waitFor({ state: 'hidden' });
    await managerPage.waitForSelector('.app-main');
    await managerPage.goto(`${BASE}/assessment/marketing?tab=topics`);
    await managerPage.waitForSelector('.mkt-item-card', { timeout: 15000 });
    assert.equal(await managerPage.locator('[data-testid="ai-breakdown-btn"]').count(), 0, '经理不应看到 AI拆解按钮');
    assert.equal(await managerPage.locator('.mkt-douyin-card').count(), 1, '经理选题库抖音收藏卡保留');
    const managerTopicTitles = await managerPage.locator('.mkt-item-card h3').allInnerTexts();
    assert.equal(managerTopicTitles.some((title) => title.includes('孩子第一次下水怕水')), false, '会籍经理不应看到泳训选题');
    const viewButtons = managerPage.locator('[data-testid="ai-view-btn"]');
    assert.ok(await viewButtons.count() >= 1, '经理应可查看本部门+通用中已生成的 AI 拆解');
    await viewButtons.first().click();
    await managerPage.waitForSelector('[data-testid="ai-meta"]');
    assert.equal(await managerPage.locator('[data-testid="ai-draft-open-btn"]').count(), 0, '经理不应看到生成宣传任务草稿按钮');
    assert.equal(await managerPage.locator('[data-testid="ai-regenerate-btn"]').count(), 0, '经理不应看到重新生成按钮');
    assert.ok((await managerPage.locator('.modal').innerText()).includes('黄金 3 秒钩子'), '经理只读弹窗应展示拆解结果');
    await managerPage.locator('.modal-footer button', { hasText: /^关闭$/ }).click();
    await managerContext.close();

    // 5) 移动端响应式：已有拆解结果直接查看 + 无横向溢出（390×844）
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, storageState: await context.storageState() });
    await mobile.route('**/*', localOnly);
    const mpage = await mobile.newPage();
    await mpage.goto(`${BASE}/assessment/marketing?tab=topics`);
    await mpage.waitForSelector('[data-testid="ai-breakdown-btn"]');
    const overflowList = await mpage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflowList <= 1, `移动端选题库横向溢出 ${overflowList}px`);
    await mpage.locator('[data-testid="ai-breakdown-btn"]').first().click();
    await mpage.waitForSelector('[data-testid="ai-meta"]');
    await mpage.locator('.mkt-ai-source summary').click();
    await mpage.getByLabel('口播原文').waitFor();

    await mpage.locator('[data-testid="ai-draft-open-btn"]').click();
    await mpage.waitForSelector('[data-testid="ai-draft-form"]');
    await mpage.waitForTimeout(450);
    const modalOverflow = await mpage.evaluate(() => {
      const modal = document.querySelector('.modal');
      return modal ? modal.scrollWidth - modal.clientWidth : 0;
    });
    assert.ok(modalOverflow <= 1, `移动端 AI 弹窗横向溢出 ${modalOverflow}px`);
    await mpage.screenshot({ path: join(OUT_DIR, 'mobile-ai-result.png'), fullPage: false });
    await mpage.getByTestId('ai-draft-department').selectOption('yongxun');
    await mpage.getByTestId('ai-draft-channel').selectOption('XHS-ET01');
    const mobileDrafts = await retries(mobile, mpage, 'mobile');
    assert.equal(mobileDrafts.length, 2, '另一次主动新建才产生第二份草稿');
    await mpage.screenshot({ path: join(OUT_DIR, 'mobile-task-draft.png') });

    async function sourceScreens(page, mode) {
      let health = 'degraded';
      await page.route('**/api/manager-reports/overview*', async (route) => {
        const response = await route.fetch({ maxRedirects: 0 });
        const body = await response.json();
        const market = body.data.managers.find((manager) => manager.dept === '市场部');
        market.sourceHealth = { status: health, syncedAt: health === 'degraded'
          ? '2026-12-19T08:00:00+08:00' : '2026-12-21T08:00:00+08:00' };
        await route.fulfill({ response, json: body });
      });
      await page.goto(`${BASE}/assessment/manager-reports`);
      const card = page.locator(mode === 'mobile' ? '[data-testid="mgr-mobile-card-market"]' : '[data-testid="mgr-card-market"]');
      await card.getByText('同步失败 · 最近成功同步', { exact: false }).waitFor();
      assert.match(await card.innerText(), /已入库至/);
      await card.screenshot({ path: join(OUT_DIR, `${mode}-report-source-failed.png`) });
      health = 'fresh';
      await page.getByRole('button', { name: '刷新' }).filter({ visible: true }).first().click();
      await card.getByText('同步正常 · 最近成功同步', { exact: false }).waitFor();
      assert.doesNotMatch(await card.innerText(), /同步失败/);
      await card.screenshot({ path: join(OUT_DIR, `${mode}-report-source-recovered.png`) });
    }
    await sourceScreens(page, 'desktop');
    await sourceScreens(mpage, 'mobile');
    async function resyncFavorites(page, mode, bind) {
      await page.goto(`${BASE}/assessment/marketing?tab=topics`);
      if (bind) {
        await page.getByRole('button', { name: '绑定我的抖音' }).click();
        await page.getByText('已绑定', { exact: false }).first().waitFor();
        await page.getByRole('button', { name: '关闭', exact: true }).last().click();
        await page.getByTestId('douyin-sync-btn').click();
        await page.getByTestId('douyin-sync-result').getByText('新增 2 条 · 待核 2 条', { exact: false }).waitFor();
      }
      await page.getByTestId('douyin-sync-btn').click();
      await page.getByTestId('douyin-sync-result').getByText('新增 0 条 · 待核 2 条 · 已存在 2 条', { exact: false }).waitFor();
      await page.getByTestId('douyin-sync-result').screenshot({ path: join(OUT_DIR, `${mode}-douyin-resync.png`) });
      await page.getByRole('button', { name: '查看待核选题' }).first().click();
      await page.getByRole('button', { name: '显示全部选题' }).waitFor();
      assert.equal(await page.locator('.mkt-item-card').count(), 1);
    }
    await resyncFavorites(page, 'desktop', true);
    await resyncFavorites(mpage, 'mobile', false);
    await mobile.close();

    assert.deepEqual(errors, [], `页面不应有控制台/运行时错误：${errors.join(' | ')}`);
    console.log(JSON.stringify({ ok: true, topicCount, topicTitle, screenshots: OUT_DIR, checks: ['ai-breakdown-concurrent-and-retry', 'copy-hook3s', 'copy-oralScript', 'copy-storyboard', 'task-draft', 'regenerate', 'mobile-responsive', 'desktop-and-mobile-draft-retry', 'desktop-and-mobile-source-recovery', 'desktop-and-mobile-douyin-resync'] }));
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exitCode = 1;
}).finally(() => {
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(process.exitCode || 0), 300);
});
