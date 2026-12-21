#!/usr/bin/env node
/**
 * S4 经营中枢 · 隔离环境 WebKit 全量验收脚本（真实 Playwright WebKit 26 / webkit-2215）
 *
 * 覆盖：
 * 1) 私网预览 http://100.100.1.1:45896 只读多设备矩阵（桌面 1280/1440/1920、平板 768/1024、手机 375/390/430）
 *    安全区仿真、零横向溢出、图表非空、BigInt 配平、筛选/下钻、无模拟泄漏；截图写入 docs/s4/screenshots。
 * 2) 进程内隔离验证服务（同一 createHandler + 合成夹具，不触碰线上库/预览服务状态）：
 *    新旧口径同源对照、Sales 28 简报/追问/超时重试/失败重试/幂等入草稿/另行下发/效果跟踪、
 *    经理与教练权限隔离与零 chunk 泄漏、旧业绩看板深链与原样可视化。
 *
 * 运行：node scripts/verify-s4-webkit.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webkit } from '@playwright/test';
import { createHandler } from '../src/http-app.mjs';
import { createMemoryStore } from '../test/support/memory-store.mjs';
import { demoSeed } from '../test/support/demo-seed.mjs';
import { performanceSeed } from '../test/support/performance-seed.mjs';
import { createTasksMock } from '../test/support/tasks-mock.mjs';
import { createManagerReportsMock } from '../test/support/manager-reports-mock.mjs';
import { createReportMock } from '../test/support/report-mock.mjs';
import { createTvMock } from '../src/tv-mock.mjs';
import { createAdvisorMock } from '../src/advisor-mock.mjs';
import { runBridgeOnce, signedBridgePost } from './advisor-bridge.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT = join(ROOT, 'docs/s4');
const SHOTS = join(OUT, 'screenshots');
mkdirSync(SHOTS, { recursive: true });
const PREVIEW = process.env.S4_PREVIEW_BASE || 'http://100.100.1.1:45896/assessment';
const PREVIEW_ORIGIN = new URL(PREVIEW).origin;
const BRIDGE_SECRET = 'local-mock-advisor-bridge-hmac-v1';
const results = [];
const consoleErrors = [];
const legacyCspNotices = [];
function check(name, ok, detail = '') {
  const entry = { name, ok: Boolean(ok), detail: String(detail ?? '').slice(0, 400) };
  results.push(entry);
  if (ok) console.log(`PASS ${name}${detail ? ' :: ' + entry.detail : ''}`);
  else console.error(`FAIL ${name}${detail ? ' :: ' + entry.detail : ''}`);
}
function section(title) { console.log(`\n===== ${title} =====`); }

/* ------------------------------ 隔离验证服务 ------------------------------ */

function buildVerificationHandler({
  jobTtlMs, leaseTtlMs, performanceMock: customPerfMock = null, snapshotVariant = 'default'
} = {}) {
  const tv = createTvMock();
  const reports = createReportMock(tv);
  const defaultPerfMock = (selection) => reports.overlay(performanceSeed(selection), selection);
  let performanceMock = defaultPerfMock;
  if (snapshotVariant === 'green') {
    performanceMock = (selection) => {
      const snap = defaultPerfMock(selection);
      return {
        ...snap,
        policy: { ...snap.policy, reportLive: false, reportPending: false },
        meta: { ...snap.meta, anomalies: { ...snap.meta.anomalies, daily_variance: [] } }
      };
    };
  }
  if (typeof customPerfMock === 'function') performanceMock = customPerfMock;
  const advisorMock = createAdvisorMock({
    ...(jobTtlMs ? { jobTtlMs } : {}),
    ...(leaseTtlMs ? { leaseTtlMs } : {}),
    snapshotFor: async (selection) => performanceMock(selection)
  });
  const store = createMemoryStore(demoSeed());
  const tasksMock = createTasksMock();
  const handler = createHandler({
    store,
    config: {
      secret: 'verify-s4-secret',
      pepper: '',
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      performanceMock,
      tasksUpstream: tasksMock,
      managerReportsUpstream: createManagerReportsMock(),
      tvUpstream: tv,
      tvDir: join(ROOT, 'tv'),
      reportDir: join(ROOT, 'report'),
      reportUpstream: reports,
      advisorMock,
      advisorBridgeSecret: BRIDGE_SECRET,
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      tvDeviceCacheTtlMs: 0
    }
  });
  return { handler, advisorMock, performanceMock };
}

async function startServer(options = {}) {
  const { handler, advisorMock } = buildVerificationHandler(options);
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const base = `${origin}/assessment`;
  return {
    origin, base, advisorMock,
    close: () => new Promise((resolveClose) => server.close(resolveClose))
  };
}

async function apiLogin(base, phone, password) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, password })
  });
  if (!res.ok) throw new Error(`login ${phone} failed: ${res.status}`);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

async function apiRequest(base, cookie, path, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

/* ------------------------------ 浏览器辅助 ------------------------------ */

async function loginUI(page, base, phone, password) {
  await page.goto(`${base}/`, { waitUntil: 'load' });
  await page.waitForSelector('.login-card', { timeout: 10000 });
  await page.getByLabel('手机号').fill(phone);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForTimeout(900);
}

function trackPageErrors(page, bucket) {
  page.on('pageerror', (error) => { bucket.push(`pageerror:${error.message}`); consoleErrors.push(`pageerror:${error.message}`); });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    const sourceUrl = message.location()?.url || '';
    // 旧版业绩看板 iframe（受保护静态资源，保持原样不改 CSP）在 WebKit 会产生一条既有 CSP 样式表提示，单独记录不视为新代码错误
    if (/\/performance\//.test(sourceUrl) && /Content Security Policy/.test(text)) {
      legacyCspNotices.push(`${sourceUrl}: ${text}`);
      return;
    }
    bucket.push(`console:${text}`);
    consoleErrors.push(`console:${text}`);
  });
}

async function safeOverflow(page) {
  return page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth
  }));
}

/* ------------------------------ Part 0：HTTP 与安全边界 ------------------------------ */

async function httpChecks() {
  section('Part 0 · 私网预览与旧预览存活检查');
  const status = async (url) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(6000) }); return r.status; } catch { return 0; } };
  check('preview_private_200', (await status(`${PREVIEW}/`)) === 200, PREVIEW);
  check('preview_loopback_200', (await status('http://127.0.0.1:45896/assessment/')) === 200);
  check('preview_lan_200', (await status('http://192.168.68.213:45896/assessment/')) === 200);
  check('preview_old_45894_alive', (await status('http://127.0.0.1:45894/')) === 200 && (await status('http://127.0.0.1:45894/assessment/performance')) === 200);
  check('preview_deny_server_mjs', (await status(`${PREVIEW_ORIGIN}/server.mjs`)) !== 200);
  check('preview_deny_env_404', (await status(`${PREVIEW_ORIGIN}/.env`)) === 404);
  check('preview_deny_env_app_404', (await status(`${PREVIEW}/.env`)) === 404);
  check('preview_deny_source', [401, 404].includes(await status(`${PREVIEW}/src/http-app.mjs`)));
  check('preview_deny_scripts', [401, 404].includes(await status(`${PREVIEW}/scripts/mock-server.mjs`)));
  check('preview_health_200', (await status(`${PREVIEW}/api/health`)) === 200);
}

/* ------------------------------ Part 1：WebKit 只读矩阵 ------------------------------ */

const VIEWPORTS = [
  { name: 'desktop_1440', width: 1440, height: 900, mobile: false },
  { name: 'desktop_1280', width: 1280, height: 800, mobile: false },
  { name: 'desktop_1920', width: 1920, height: 1080, mobile: false },
  { name: 'tablet_768_portrait', width: 768, height: 1024, mobile: false },
  { name: 'tablet_1024_landscape', width: 1024, height: 768, mobile: false },
  { name: 'iphone_se_375', width: 375, height: 667, mobile: true },
  { name: 'iphone_15pro_390', width: 390, height: 844, mobile: true },
  { name: 'iphone_15promax_430', width: 430, height: 932, mobile: true }
];

async function runViewportMatrix(browser) {
  section('Part 1 · WebKit 私网预览多设备只读矩阵');
  for (const vp of VIEWPORTS) {
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height }, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1
    });
    const page = await ctx.newPage();
    const errors = [];
    trackPageErrors(page, errors);
    await loginUI(page, PREVIEW, '13800000000', '000000');
    await page.waitForSelector('[data-testid="s4-home"]', { timeout: 12000 });
    if (vp.mobile) {
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--sim-sat', '59px');
        document.documentElement.style.setProperty('--sim-sab', '34px');
      });
    }
    await page.waitForTimeout(900);
    const metrics = await page.evaluate(() => {
      const q = (sel) => document.querySelector(sel);
      const rect = (sel) => { const el = q(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, top: r.top, left: r.left, right: r.right }; };
      return {
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
        h1: q('h1')?.textContent?.trim(),
        audit: window.__S4_AUDIT__ || null,
        canvases: [...document.querySelectorAll('canvas')].map((c) => ({ w: c.width, h: c.height, cssW: c.getBoundingClientRect().width, cssH: c.getBoundingClientRect().height })),
        body: document.body.innerText,
        sidebarDisplay: q('.s4-sidebar') ? getComputedStyle(q('.s4-sidebar')).display : null,
        tabletTopbar: q('.s4-tablet-topbar') ? getComputedStyle(q('.s4-tablet-topbar')).display : null,
        mobileBar: q('.s4-mobile-bar') ? getComputedStyle(q('.s4-mobile-bar')).display : null,
        mobileBarPadTop: q('.s4-mobile-bar') ? parseFloat(getComputedStyle(q('.s4-mobile-bar')).paddingTop) : null,
        bottomNavPadBottom: q('.s4-mobile-bottom') ? parseFloat(getComputedStyle(q('.s4-mobile-bottom')).paddingBottom) : null,
        tabHeights: [...document.querySelectorAll('.mobile-tab')].map((el) => el.getBoundingClientRect().height),
        deptPillHeights: [...document.querySelectorAll('.s4-dept-pills button')].map((el) => el.getBoundingClientRect().height),
        tierCards: [...document.querySelectorAll('.s4-m-card')].filter((el) => el.getBoundingClientRect().width > 0).length,
        desktopTierVisible: (() => { const el = q('.s4-desktop-only .data-table'); return el ? el.getBoundingClientRect().width > 0 : false; })(),
        mobileTabsVisible: q('.s4-mobile-tabs') ? getComputedStyle(q('.s4-mobile-tabs')).display !== 'none' : false,
        chartTitles: [...document.querySelectorAll('.s4-viz-subhead strong')].map((e) => e.textContent),
        sidebarWidth: q('.s4-sidebar')?.getBoundingClientRect().width || 0,
        navItems: [...document.querySelectorAll('.s4-sidebar .nav-item')].map((el) => ({
          text: el.textContent?.trim() || '',
          oneLine: el.getBoundingClientRect().height <= 44 && el.scrollWidth <= el.clientWidth + 1
        })),
        primaryBottom: (() => { const el = q('.s4-primary'); return el ? Math.round(el.getBoundingClientRect().bottom + window.scrollY) : null; })(),
        inspectorBottom: (() => { const el = q('.s4-inspector'); const r = el?.getBoundingClientRect(); return r && r.width > 0 ? Math.round(r.bottom + window.scrollY) : null; })(),
        supportRect: (() => { const el = q('.s4-support-row'); if (!el) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top + window.scrollY), height: Math.round(r.height) }; })(),
        quickCols: (() => { const el = q('.s4-support-row .s4-quick-grid'); return el ? getComputedStyle(el).gridTemplateColumns.split(' ').filter(Boolean).length : 0; })()
      };
    });
    const a = metrics.audit || {};
    check(`vp_${vp.name}_no_errors`, errors.length === 0, errors.join(' | '));
    check(`vp_${vp.name}_no_overflow`, metrics.sw <= metrics.cw + 1, `sw=${metrics.sw} cw=${metrics.cw}`);
    check(`vp_${vp.name}_h1_home`, metrics.h1 === '经营首页', metrics.h1);
    check(`vp_${vp.name}_audit_core`, a.scope === 'director' && a.allActual === '19,900.95' && a.allGoal === '228,600' && a.completion === 8.7 && a.varianceCount === 1 && a.workloadMetricCount === 7 && a.staffCount === 2 && a.depositTotal === '0', JSON.stringify({ allActual: a.allActual, allGoal: a.allGoal, completion: a.completion, staff: a.staffCount }));
    check(`vp_${vp.name}_balance`, a.balance?.moneyOk === true && a.balance?.countOk === true, JSON.stringify(a.balance || null));
    check(`vp_${vp.name}_tiers`, Array.isArray(a.tierGroupNames) && a.tierGroupNames.join(',') === '双部门合计,泳训部,会籍部', JSON.stringify(a.tierGroupNames));
    check(`vp_${vp.name}_charts_4_nonempty`, metrics.canvases.length >= 4 && metrics.canvases.every((c) => c.w > 80 && c.cssH >= 40), JSON.stringify(metrics.canvases));
    const leaks = ['测试教练X', '零元占位单', '未归属员工'];
    check(`vp_${vp.name}_no_test_leaks`, leaks.every((w) => !metrics.body.includes(w)), leaks.filter((w) => metrics.body.includes(w)).join(','));
    if (vp.width >= 1080) {
      check(`vp_${vp.name}_desktop_shell`, metrics.sidebarDisplay !== 'none' && metrics.tabletTopbar === 'none' && metrics.mobileBar === 'none', JSON.stringify({ sidebar: metrics.sidebarDisplay, tablet: metrics.tabletTopbar, mobile: metrics.mobileBar }));
      check(`vp_${vp.name}_desktop_table`, metrics.desktopTierVisible === true);
      check(`vp_${vp.name}_sidebar_narrow_184`, metrics.sidebarWidth >= 176 && metrics.sidebarWidth <= 192, `width=${metrics.sidebarWidth}`);
      check(`vp_${vp.name}_nav_single_line`, metrics.navItems.length >= 10 && metrics.navItems.every((item) => item.oneLine), JSON.stringify(metrics.navItems.filter((item) => !item.oneLine)));
      check(`vp_${vp.name}_columns_balanced`, metrics.primaryBottom != null && metrics.inspectorBottom != null && Math.abs(metrics.primaryBottom - metrics.inspectorBottom) <= 180, `primaryBottom=${metrics.primaryBottom} inspectorBottom=${metrics.inspectorBottom} diff=${Math.abs(metrics.primaryBottom - metrics.inspectorBottom)}`);
      check(`vp_${vp.name}_support_row_below`, Boolean(metrics.supportRect) && metrics.supportRect.height > 100 && metrics.quickCols === 2 && metrics.supportRect.top >= Math.max(metrics.primaryBottom, metrics.inspectorBottom) - 2, JSON.stringify(metrics.supportRect));
    } else if (vp.width >= 768) {
      check(`vp_${vp.name}_tablet_shell`, metrics.sidebarDisplay === 'none' && metrics.tabletTopbar !== 'none' && metrics.mobileBar === 'none', JSON.stringify({ sidebar: metrics.sidebarDisplay, tablet: metrics.tabletTopbar, mobile: metrics.mobileBar }));
      check(`vp_${vp.name}_tablet_table`, metrics.desktopTierVisible === true);
    } else {
      check(`vp_${vp.name}_mobile_shell`, metrics.sidebarDisplay === 'none' && metrics.mobileBar !== 'none' && metrics.mobileTabsVisible === true, JSON.stringify({ sidebar: metrics.sidebarDisplay, mobile: metrics.mobileBar }));
      check(`vp_${vp.name}_mobile_cards`, metrics.tierCards === 5, `tierCards=${metrics.tierCards}`);
      check(`vp_${vp.name}_safe_area_top`, metrics.mobileBarPadTop >= 64, `padTop=${metrics.mobileBarPadTop}`);
      check(`vp_${vp.name}_safe_area_bottom`, metrics.bottomNavPadBottom >= 37, `padBottom=${metrics.bottomNavPadBottom}`);
      check(`vp_${vp.name}_touch_targets`, metrics.tabHeights.every((h) => h >= 44) && metrics.deptPillHeights.every((h) => h >= 44), JSON.stringify({ tabs: metrics.tabHeights, pills: metrics.deptPillHeights }));
    }
    const shotName = vp.name;
    await page.screenshot({ path: join(SHOTS, `home-${shotName}.png`), fullPage: vp.name === 'desktop_1440' });
    await ctx.close();
  }
}

/* ------------------------------ Part 2：状态化流程（隔离服务 A） ------------------------------ */

async function waitForText(page, selector, timeoutMs = 12000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const el = page.locator(selector).last();
    if (await el.count() > 0) {
      const text = await el.innerText().catch(() => '');
      if (text.trim()) return text;
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`timeout waiting for ${selector}`);
}

async function runStatefulFlows(browser) {
  section('Part 2 · 隔离服务 A：经营首页交互、Sales 28 全链路与角色隔离');
  const serverA = await startServer();
  let bridgeChild = null;
  try {
    /* ---- Director：首页交互、下钻、筛选、跨页 ---- */
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    trackPageErrors(page, errors);
    await loginUI(page, serverA.base, '13800000000', '000000');
    await page.waitForSelector('[data-testid="s4-home"]', { timeout: 12000 });
    await page.waitForTimeout(600);
    const audit0 = await page.evaluate(() => window.__S4_AUDIT__);
    check('director_home_loaded', audit0?.scope === 'director' && audit0?.allActual === '19,900.95', JSON.stringify(audit0?.allActual));

    // 区间切换
    await page.getByRole('tab', { name: '本周', exact: true }).first().click();
    await page.waitForTimeout(500);
    const auditWeek = await page.evaluate(() => window.__S4_AUDIT__);
    check('range_week_switch', auditWeek?.range === 'week' && auditWeek?.view === 'month', JSON.stringify({ view: auditWeek?.view, range: auditWeek?.range }));
    await page.getByRole('tab', { name: '昨日', exact: true }).first().click();
    await page.waitForTimeout(500);
    const auditY = await page.evaluate(() => window.__S4_AUDIT__);
    check('range_yesterday_switch', auditY?.range === 'yesterday');
    await page.getByRole('tab', { name: '2027 全年', exact: true }).first().click();
    await page.waitForTimeout(500);
    const auditYear = await page.evaluate(() => window.__S4_AUDIT__);
    check('range_year_switch', auditYear?.view === 'year' && Array.isArray(auditYear?.tierGroupNames) && auditYear.tierGroupNames.includes('年度五档'));
    await page.getByRole('tab', { name: '本月', exact: true }).first().click();
    await page.waitForTimeout(500);
    // 部门焦点
    await page.locator('.s4-dept-pills button', { hasText: '泳训部' }).first().click();
    await page.waitForTimeout(500);
    const auditDept = await page.evaluate(() => window.__S4_AUDIT__);
    const deptRows = await page.locator('.s4-primary .data-table tbody tr.is-clickable').count();
    check('dept_filter_works', auditDept?.deptFilter === '泳训部' && deptRows >= 2, JSON.stringify({ dept: auditDept?.deptFilter }));
    await page.locator('.s4-dept-pills button', { hasText: '全部部门' }).first().click();
    await page.waitForTimeout(400);

    // 下钻：核账
    await page.getByTestId('radar-audit').click();
    await page.waitForSelector('[data-testid="s4-drilldown-sheet"]');
    const auditSheetText = await page.getByTestId('s4-drilldown-sheet').innerText();
    check('drilldown_audit', auditSheetText.includes('核账与差额明细') && auditSheetText.includes('逐单高于日报') && auditSheetText.includes('只读'), auditSheetText.slice(0, 120).replace(/\n/g, ' '));
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await page.waitForTimeout(250);
    // 下钻：员工 + 滚动保持
    const staffRow = page.locator('.s4-primary .data-table tbody tr.is-clickable', { hasText: '总监合成A' }).first();
    await staffRow.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await staffRow.click();
    await page.waitForSelector('[data-testid="s4-drilldown-sheet"]');
    const staffSheetText = await page.getByTestId('s4-drilldown-sheet').innerText();
    check('drilldown_staff_7_workload', staffSheetText.includes('员工下钻') && ['资源', '体验课', '培训班出勤', '私教课', '电话', '场地开发', '明日预约'].every((m) => staffSheetText.includes(m)), staffSheetText.slice(0, 140).replace(/\n/g, ' '));
    await page.screenshot({ path: join(SHOTS, 'flow-staff-sheet-desktop.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);
    const scrollAfter = await page.evaluate(() => window.scrollY);
    check('drilldown_scroll_preserved', Math.abs(scrollAfter - scrollBefore) <= 60, `before=${scrollBefore} after=${scrollAfter}`);
    // 下钻：五档
    const tierRow = page.locator('.s4-primary .data-table tbody tr.is-clickable').first();
    await tierRow.scrollIntoViewIfNeeded();
    await tierRow.click();
    await page.waitForSelector('[data-testid="s4-drilldown-sheet"]');
    const tierSheetText = await page.getByTestId('s4-drilldown-sheet').innerText();
    check('drilldown_tier_groups', tierSheetText.includes('档位目标') && tierSheetText.includes('双部门合计') && tierSheetText.includes('泳训部') && tierSheetText.includes('会籍部'));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    // 跨页上下文联动：待办 → 任务盯办 focus
    const todoLink = page.getByTestId('home-todo-row').first();
    const todoHref = await todoLink.getAttribute('href');
    await todoLink.click();
    await page.waitForLoadState('load');
    await page.waitForTimeout(900);
    check('cross_page_todo_to_tasks', page.url().includes('/assessment/tasks') && todoHref?.includes('focus='), `${todoHref} -> ${page.url()}`);
    // 返回经营首页
    await page.locator('.s4-sidebar').getByRole('link', { name: '经营首页' }).click();
    await page.waitForLoadState('load');
    await page.waitForSelector('[data-testid="s4-home"]');
    await page.waitForTimeout(700);
    check('nav_back_home', page.url().replace(/\?.*$/, '').endsWith('/assessment/'), page.url());
    // 导航菜单完整性（总监含经营首页首位 + 全部原功能）
    const navLabels = (await page.locator('.s4-sidebar .nav-item').allInnerTexts()).map((s) => s.trim());
    check('director_nav_complete', navLabels[0] === '经营首页' && navLabels.includes('业绩看板') && navLabels.includes('任务盯办') && navLabels.includes('经理日报') && navLabels.includes('社媒管理') && navLabels.includes('电视大屏') && navLabels.includes('体测总览'), navLabels.join(','));

    /* ---- Sales 28：简报、追问（CLI 本机桥）、超时/失败重试、草稿确认与下发、效果跟踪 ---- */
    await page.waitForSelector('[data-testid="sales28-panel"]');
    await page.waitForTimeout(500);
    const morningBar = await page.getByTestId('s28-snapshot-bar').innerText();
    check('sales28_morning_is_green_false', morningBar.includes('is_green=false') && morningBar.includes('需核对'), morningBar.replace(/\n/g, ' '));
    check('sales28_needs_verification_banner', await page.getByTestId('s28-needs-verification').isVisible());
    await page.getByRole('tab', { name: '本周复盘', exact: true }).click();
    await page.waitForTimeout(700);
    const weeklyBar = await page.getByTestId('s28-snapshot-bar').innerText();
    check('sales28_weekly_is_green_true', weeklyBar.includes('is_green=true') && weeklyBar.includes('快照核平') && await page.getByTestId('s28-needs-verification').count() === 0, weeklyBar.replace(/\n/g, ' '));
    await page.getByRole('tab', { name: '今日晨报', exact: true }).click();
    await page.waitForTimeout(700);

    // 启动真实本机 Pull Worker CLI（HMAC 主动拉取 + 回写）
    bridgeChild = spawn(process.execPath, [
      join(ROOT, 'scripts/advisor-bridge.mjs'), '--base', serverA.base, '--secret', BRIDGE_SECRET,
      '--interval', '200', '--worker-id', 'verify-cli-bridge'
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((r) => setTimeout(r, 600));

    const cookieA = await apiLogin(serverA.base, '13800000000', '000000');
    const listTasks = async () => {
      const res = await apiRequest(serverA.base, cookieA, '/api/tasks');
      return res.json.data.tasks;
    };
    const draftsBefore = (await listTasks()).filter((t) => t.status === 'draft').length;
    const question = '核账差额现在应该优先查哪一天？';
    await page.getByLabel('向 Sales 28 追问').fill(question);
    await page.getByRole('button', { name: '发送' }).click();
    const replyText = await waitForText(page, '[data-testid="s28-bot-reply"]', 12000);
    check('sales28_ask_bridge_reply', replyText.includes('需核对') && replyText.includes('数据未全绿') && replyText.includes('is_green=false') && replyText.includes('核账'), replyText.slice(0, 160).replace(/\n/g, ' | '));
    check('sales28_ask_context_snapshot', replyText.includes('2026-12 月度') && replyText.includes('全部部门') && replyText.includes('2026-12-16'), replyText.slice(0, 120).replace(/\n/g, ' | '));
    await page.screenshot({ path: join(SHOTS, 'flow-sales28-reply-desktop.png') });

    // 预览 → 取消（零写入）
    await page.getByTestId('s28-preview-brief-draft').first().click();
    await page.waitForSelector('[data-testid="s4-draft-sheet"]');
    await page.waitForTimeout(320);
    const previewText = await page.getByTestId('s4-draft-sheet').innerText();
    check('draft_preview_gate_copy', previewText.includes('未点击确认前对草稿箱与任务表零写入') && previewText.includes('draft') && previewText.includes('chat'), previewText.slice(0, 140).replace(/\n/g, ' '));
    await page.screenshot({ path: join(SHOTS, 'flow-draft-preview-desktop.png') });
    await page.getByTestId('draft-cancel').click();
    await page.waitForTimeout(400);
    const draftsAfterCancel = (await listTasks()).filter((t) => t.status === 'draft').length;
    check('draft_cancel_zero_write', draftsAfterCancel === draftsBefore, `before=${draftsBefore} afterCancel=${draftsAfterCancel}`);

    // 确认 → +1 → 重复确认 → 幂等不变
    await page.getByTestId('s28-preview-brief-draft').first().click();
    await page.waitForSelector('[data-testid="s4-draft-sheet"]');
    await page.getByTestId('draft-confirm').click();
    await page.waitForSelector('[data-testid="home-draft-notice"]', { timeout: 8000 });
    const notice1 = await page.getByTestId('home-draft-notice').innerText();
    const draftsAfterConfirm = (await listTasks()).filter((t) => t.status === 'draft').length;
    check('draft_confirm_writes_one', notice1.includes('已人工确认写入待审草稿箱') && draftsAfterConfirm === draftsBefore + 1, `before=${draftsBefore} after=${draftsAfterConfirm}`);
    await page.getByTestId('s28-preview-brief-draft').first().click();
    await page.waitForSelector('[data-testid="s4-draft-sheet"]');
    await page.getByTestId('draft-confirm').click();
    await page.waitForTimeout(1100);
    const notice2 = await page.getByTestId('home-draft-notice').innerText();
    const draftsAfterSecond = (await listTasks()).filter((t) => t.status === 'draft').length;
    check('draft_reconfirm_idempotent', notice2.includes('幂等去重') && draftsAfterSecond === draftsAfterConfirm, `after1=${draftsAfterConfirm} after2=${draftsAfterSecond}`);
    const createdDraft = (await listTasks()).find((t) => t.status === 'draft' && t.title.includes('晨会双线跟进'));
    check('draft_created_by_director_chat', Boolean(createdDraft) && createdDraft.createdBy === 'demo_admin' && createdDraft.sourceType === 'chat' && createdDraft.sourceTitle.includes('Sales 28'), JSON.stringify({ id: createdDraft?.id, createdBy: createdDraft?.createdBy, sourceType: createdDraft?.sourceType }));

    // 另行下发：任务盯办 UI 审核草稿并确认下发（未下发前仍为 draft）
    await page.goto(`${serverA.base}/tasks?focus=drafts`, { waitUntil: 'load' });
    await page.waitForTimeout(1000);
    const draftCard = page.locator('[data-testid="draft-task-card"]', { hasText: '晨会双线跟进' }).first();
    await draftCard.scrollIntoViewIfNeeded();
    check('tasks_page_shows_confirmed_draft', await draftCard.isVisible());
    await draftCard.getByRole('button', { name: '下发', exact: true }).click();
    const publishDialog = page.getByRole('dialog', { name: '审定草稿 / 拆单下发' });
    await publishDialog.waitFor({ timeout: 6000 });
    await publishDialog.getByRole('button', { name: /周经理/ }).click();
    await publishDialog.getByRole('button', { name: '确认下发', exact: true }).click();
    await page.waitForTimeout(1200);
    const publishedTask = (await listTasks()).find((t) => t.id === createdDraft?.id);
    check('draft_published_separately', publishedTask?.status === 'open' && publishedTask?.assigneeUserId === 'demo_manager', JSON.stringify({ status: publishedTask?.status, assignee: publishedTask?.assigneeUserId }));
    await page.screenshot({ path: join(SHOTS, 'flow-tasks-after-publish.png') });

    // 效果跟踪（种子 + 本机桥写入新观察）
    await page.goto(`${serverA.base}/`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="sales28-panel"]');
    await page.waitForTimeout(700);
    const effectText = await page.locator('.s28-effects').innerText();
    check('sales28_effect_tracking_seed', effectText.includes('对照观察，非因果归因') && effectText.includes('+7,160') && effectText.includes('+5,600'), effectText.slice(0, 160).replace(/\n/g, ' | '));
    const newEffect = await signedBridgePost({
      base: serverA.base, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/effects',
      body: { effect: { taskId: 'verify-effect-01', title: '验证回访对照（确定性）', department: '泳训部', issuedDate: '2026-12-19', windowDays: 7, beforeAmount: 1000, beforeCount: 1, afterAmount: 1500.5, afterCount: 2, evidenceRef: { kind: 'audit', label: '核账与差额明细' } } }
    });
    check('bridge_put_effect_ok', newEffect.inserted === true);
    await page.getByRole('button', { name: '刷新经营首页' }).click();
    await page.waitForTimeout(1000);
    const effectText2 = await page.locator('.s28-effects').innerText();
    check('sales28_effect_tracking_new_visible', effectText2.includes('验证回访对照') && effectText2.includes('¥+500.5') && effectText2.includes('对照观察，非因果归因'), effectText2.slice(0, 160).replace(/\n/g, ' | '));

    // 本机桥受限简报写入（is_green=true 周报）→ UI 最新周报显示全绿
    const newBrief = {
      briefKind: 'weekly', runKey: 'sales28:weekly:2026-12-20',
      automationId: '943aac4e-128c-4639-8ae7-c82fb82eaa72',
      headline: '周复盘：核验通过，聚焦五档缺口与未开单跟进。',
      snapshot: { asOfDate: '2026-12-20', generatedAt: '2026-12-20T02:00:00Z', schemaVersion: 'sales28.weekly_facts.v1', overallStatus: '正常', isGreen: true, managerSyncStatus: 'ok', sourceErrors: [] },
      bullets: [{ tag: '五档缺口', tone: 'info', text: '按剩余天数线性折算日需，优先跟进未开单人员。', evidence: { kind: 'tier', pct: 100, label: '五档缺口' } }],
      previewActions: [{ suggestedDraftKey: 'advisor:brief:weekly:2026-12-20', title: '【参谋建议】周复盘跟进清单', detail: '仅预览，确认后入草稿箱，另行下发。', department: '跨部门', assignee: '两部门主管', visibility: 'team' }],
      generatedAt: '2026-12-20T02:00:00Z'
    };
    const putBrief = await signedBridgePost({ base: serverA.base, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/briefs', body: { brief: newBrief } });
    check('bridge_put_brief_ok', putBrief.inserted === true);
    await page.getByRole('button', { name: '刷新经营首页' }).click();
    await page.waitForTimeout(600);
    await page.getByRole('tab', { name: '本周复盘', exact: true }).click();
    await page.waitForTimeout(800);
    const updatedWeekly = await page.getByTestId('sales28-panel').innerText();
    check('brief_latest_updated_green', updatedWeekly.includes('is_green=true') && updatedWeekly.includes('周复盘：核验通过') && !updatedWeekly.includes('需核对 / 数据未全绿'), updatedWeekly.slice(0, 160).replace(/\n/g, ' | '));

    // 旧 vs 新同源口径对照（总监）
    const snapshotRes = await apiRequest(serverA.base, cookieA, '/api/performance/snapshot?view=month&range=month');
    const snap = snapshotRes.json.data;
    const expectedActual = (snap.deals.filter((d) => d.amount !== '0.00').reduce((sum, d) => sum + Math.round(Number(d.amount) * 100), 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
    check('snapshot_api_matches_home', expectedActual === '19,900.95' && expectedActual === audit0.allActual, `${expectedActual} vs ${audit0.allActual}`);
    await page.goto(`${serverA.base}/performance`, { waitUntil: 'load' });
    await page.waitForTimeout(1200);
    const iframe = page.locator('iframe[title="业绩看板"]');
    const frameSrc = await iframe.getAttribute('src');
    const frame = iframe.contentFrame();
    await frame.locator('#dashboard').waitFor({ timeout: 10000 });
    const oldText = await frame.locator('body').innerText();
    check('legacy_performance_retained', frameSrc === '/assessment/performance/boss.html' && oldText.includes('经营总览'), `src=${frameSrc}`);
    check('old_vs_new_director_numbers', oldText.includes('19,900.95') && oldText.includes('228,600') && oldText.includes('8.7%') && audit0.completion === 8.7, 'old board ↔ Home 使用同一 snapshot 口径');
    await page.screenshot({ path: join(SHOTS, 'legacy-performance-desktop.png') });

    // 体测/教练 4 个入口：隔离预览未挂载 CoachMate 时给出友好降级说明（不白屏、不循环跳转）
    for (const [label, routePath] of [['体测总览', '/overview'], ['体测中心', '/assessment'], ['学员名册', '/students'], ['教练团队', '/coaches']]) {
      await page.goto(`${serverA.origin}/assessment${routePath}`, { waitUntil: 'load' });
      const fallback = page.getByTestId('coachmate-unavailable');
      await fallback.waitFor({ timeout: 9000 }).catch(() => {});
      const fbText = await fallback.innerText().catch(() => '');
      check(`fitness_fallback_${routePath.slice(1)}`, fbText.includes(label) && fbText.includes('CoachMate') && fbText.includes('未挂载') && fbText.includes('返回经营首页') && page.url().endsWith(`/assessment${routePath}`), `${page.url()} :: ${fbText.slice(0, 80).replace(/\n/g, ' ')}`);
    }
    await page.goto(`${serverA.base}/`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="s4-home"]');
    await page.waitForTimeout(500);
    await page.locator('.s4-sidebar').getByRole('link', { name: '体测总览' }).click();
    await page.waitForLoadState('load');
    await page.waitForSelector('[data-testid="coachmate-unavailable"]', { timeout: 9000 });
    check('fitness_menu_click_friendly', page.url().endsWith('/assessment/overview') && (await page.getByTestId('coachmate-unavailable').innerText()).includes('CoachMate'), page.url());
    await page.screenshot({ path: join(SHOTS, 'fitness-unavailable-desktop.png') });
    await page.getByRole('link', { name: '返回经营首页' }).click();
    await page.waitForLoadState('load');
    await page.waitForSelector('[data-testid="s4-home"]', { timeout: 10000 });
    check('fitness_fallback_back_home', page.url().replace(/\?.*$/, '').endsWith('/assessment/'), page.url());
    await page.goto(`${serverA.base}/#/overview`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="coachmate-unavailable"]', { timeout: 10000 }).catch(() => {});
    check('fitness_hash_hop_no_loop', (await page.getByTestId('coachmate-unavailable').count()) === 1 && page.url().includes('/assessment/overview'), page.url());
    await ctx.close();

    // 结束 CLI 本机桥
    if (bridgeChild) { bridgeChild.kill('SIGTERM'); bridgeChild = null; }

    /* ---- 经理隔离：桌面 + 手机 + 请求层 ---- */
    const mgrCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const mgrPage = await mgrCtx.newPage();
    const mgrErrors = [];
    const mgrRequests = [];
    trackPageErrors(mgrPage, mgrErrors);
    mgrPage.on('request', (req) => mgrRequests.push(req.url()));
    await loginUI(mgrPage, serverA.base, '13800000004', '000004');
    const changeDialog = mgrPage.getByRole('dialog');
    check('manager_first_login_forced_change', await changeDialog.isVisible());
    await mgrPage.getByLabel('当前密码').fill('000004');
    await mgrPage.getByLabel('新密码', { exact: true }).fill('SyntheticManager2026');
    await mgrPage.getByLabel('确认新密码').fill('SyntheticManager2026');
    await mgrPage.getByRole('button', { name: '修改并进入' }).click();
    await mgrPage.waitForSelector('[data-testid="s4-home"]', { timeout: 10000 });
    await mgrPage.waitForTimeout(800);
    const mgrAudit = await mgrPage.evaluate(() => window.__S4_AUDIT__);
    const mgrText = await mgrPage.locator('body').innerText();
    const mgrForbidden = ['Sales 28', '今日晨报', '本周复盘', '待审草稿箱', '经理日报', '总监合成', '双部门合计'];
    const mgrLeaks = mgrForbidden.filter((w) => mgrText.includes(w));
    check('manager_desktop_zero_leaks', mgrLeaks.length === 0, mgrLeaks.join(','));
    check('manager_scope_correct', mgrAudit?.scope === 'manager' && mgrAudit?.allActual === '17,500.9' && mgrAudit?.completion === 7.1, JSON.stringify({ scope: mgrAudit?.scope, allActual: mgrAudit?.allActual, completion: mgrAudit?.completion }));
    const mgrOverflow = await safeOverflow(mgrPage);
    check('manager_desktop_no_overflow', mgrOverflow.sw <= mgrOverflow.cw + 1, `sw=${mgrOverflow.sw} cw=${mgrOverflow.cw}`);
    const mgrSupport = await mgrPage.locator('.s4-support-row').isVisible();
    check('manager_desktop_support_row', mgrSupport);
    const mgrNav = (await mgrPage.locator('.s4-sidebar .nav-item').allInnerTexts()).map((s) => s.trim());
    check('manager_nav_no_director_items', !mgrNav.includes('经理日报') && !mgrNav.includes('Sales 28'), mgrNav.join(','));
    check('manager_no_director_chunks', !mgrRequests.some((u) => /Sales28Panel|ManagerReportsPage/i.test(u)) && !mgrRequests.some((u) => u.includes('/api/advisor/') || u.includes('/api/manager-reports/')), mgrRequests.filter((u) => /advisor|manager-reports|Sales28|ManagerReports/i.test(u)).join(','));
    // 经理旧版看板与原样可视化、新旧口径对照
    await mgrPage.goto(`${serverA.base}/performance`, { waitUntil: 'load' });
    await mgrPage.waitForTimeout(1200);
    const mgrIframe = mgrPage.locator('iframe[title="业绩看板"]');
    const mgrFrameSrc = await mgrIframe.getAttribute('src');
    const mgrFrame = mgrIframe.contentFrame();
    await mgrFrame.locator('#dashboard').waitFor({ timeout: 10000 });
    const mgrOldText = await mgrFrame.locator('body').innerText();
    check('manager_legacy_board_scope', mgrFrameSrc === '/assessment/performance/boss-mgr/boss.html' && mgrOldText.includes('17,500.9') && mgrOldText.includes('7.1%'), `src=${mgrFrameSrc}`);
    await mgrPage.screenshot({ path: join(SHOTS, 'manager-legacy-performance.png') });
    // API 权限矩阵（经理新密码）
    const cookieM = await apiLogin(serverA.base, '13800000004', 'SyntheticManager2026');
    check('manager_api_advisor_403', (await apiRequest(serverA.base, cookieM, '/api/advisor/briefs/latest?kind=morning')).status === 403);
    check('manager_api_ask_403', (await apiRequest(serverA.base, cookieM, '/api/advisor/ask', { method: 'POST', body: { question: '越权提问', idempotencyKey: 'test-manager-0001', context: { view: 'month', range: 'month', deptFilter: 'all', snapshot: { asOfDate: '2026-12-16', generatedAt: '2026-12-16T01:00:00Z', schemaVersion: 'x.y.z', overallStatus: '正常', isGreen: true, managerSyncStatus: 'ok', sourceErrors: [] } } } })).status === 403);
    check('manager_api_manager_reports_403', (await apiRequest(serverA.base, cookieM, '/api/manager-reports/overview')).status === 403);
    const mgrTasksRes = await apiRequest(serverA.base, cookieM, '/api/tasks');
    check('manager_api_tasks_ok', mgrTasksRes.status === 200 && mgrTasksRes.json?.data?.role === 'manager');
    const mgrPerfRes = await apiRequest(serverA.base, cookieM, '/api/performance/snapshot?view=month&range=month');
    check('manager_api_performance_ok', mgrPerfRes.status === 200 && mgrPerfRes.json?.data?.scope === 'manager');
    const mgrReportsPage = await fetch(`${serverA.base}/manager-reports`, { headers: { cookie: cookieM } });
    check('manager_page_manager_reports_403', mgrReportsPage.status === 403, `status=${mgrReportsPage.status}`);
    await mgrCtx.close();

    // 经理手机端
    const mgrMobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mmPage = await mgrMobile.newPage();
    const mmErrors = [];
    trackPageErrors(mmPage, mmErrors);
    await loginUI(mmPage, serverA.base, '13800000004', 'SyntheticManager2026');
    await mmPage.waitForSelector('[data-testid="s4-home"]', { timeout: 10000 });
    await mmPage.waitForTimeout(700);
    const mmBottom = (await mmPage.locator('.s4-mobile-bottom .mobile-tab').allInnerTexts()).map((s) => s.trim());
    const mmTabs = (await mmPage.locator('.s4-mobile-tab').allInnerTexts()).map((s) => s.replace(/\s*\d+\s*$/, '').trim());
    const mmBody = await mmPage.locator('body').innerText();
    check('manager_mobile_tabs', mmBottom.join(',') === '首页,盯办,业绩,更多' && mmTabs.join(',') === '首页,待办,预警,更多', `bottom=${mmBottom.join(',')} inner=${mmTabs.join(',')}`);
    check('manager_mobile_zero_leaks', !['Sales 28', '经理日报', '待审草稿箱', '总监合成'].some((w) => mmBody.includes(w)));
    const mmOverflow = await safeOverflow(mmPage);
    check('manager_mobile_no_overflow', mmOverflow.sw <= mmOverflow.cw + 1, `sw=${mmOverflow.sw} cw=${mmOverflow.cw}`);
    await mmPage.getByTestId('home-tab-todos').click();
    await mmPage.waitForTimeout(300);
    await mmPage.screenshot({ path: join(SHOTS, 'manager-mobile-home.png') });
    await mmPage.getByTestId('home-tab-alerts').click();
    await mmPage.waitForTimeout(350);
    check('manager_mobile_alerts_panel', await mmPage.locator('[data-panel="alerts"]').isVisible());
    await mmPage.getByTestId('home-tab-more').click();
    await mmPage.waitForTimeout(350);
    check('manager_mobile_more_panel', await mmPage.locator('[data-panel="more"]').isVisible());
    await mgrMobile.close();

    /* ---- 教练接口 403 ---- */
    const cookieCoach = await apiLogin(serverA.base, '13800000001', '000001');
    check('coach_api_advisor_403', (await apiRequest(serverA.base, cookieCoach, '/api/advisor/briefs/latest')).status === 403);
    check('coach_api_tasks_403', (await apiRequest(serverA.base, cookieCoach, '/api/tasks')).status === 403);
    check('coach_api_performance_403', (await apiRequest(serverA.base, cookieCoach, '/api/performance/snapshot?view=month&range=month')).status === 403);
    check('coach_api_manager_reports_403', (await apiRequest(serverA.base, cookieCoach, '/api/manager-reports/overview')).status === 403);
    check('director_flow_no_errors', errors.length === 0, errors.slice(0, 4).join(' | '));
    check('manager_flow_no_errors', mgrErrors.length === 0 && mmErrors.length === 0, [...mgrErrors, ...mmErrors].slice(0, 3).join(' | '));
  } finally {
    if (bridgeChild) bridgeChild.kill('SIGTERM');
    await serverA.close();
  }
}

/* ------------------------------ Part 3：超时与失败重试（隔离服务 B） ------------------------------ */

async function runTimeoutRetryFlow(browser) {
  section('Part 3 · 隔离服务 B：无 Worker 响应超时 → 保留原问题与上下文 → 一键重试成功；失败重试');
  const serverB = await startServer({ jobTtlMs: 1200, leaseTtlMs: 800 });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors = [];
    trackPageErrors(page, errors);
    await loginUI(page, serverB.base, '13800000000', '000000');
    await page.waitForSelector('[data-testid="s4-home"]', { timeout: 12000 });
    await page.getByTestId('home-tab-sales28').click();
    await page.waitForSelector('[data-testid="sales28-panel"]');
    await page.waitForTimeout(600);
    const inputFont = await page.locator('.s28-input').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    check('mobile_sales28_input_font_16', inputFont >= 16, `fontSize=${inputFont}`);
    await page.screenshot({ path: join(SHOTS, 'mobile-sales28-panel.png') });

    const qt = '超时后保留原问题的追问';
    await page.getByLabel('向 Sales 28 追问').fill(qt);
    await page.getByRole('button', { name: '发送' }).click();
    await page.waitForSelector('[data-testid="s28-ask-error"]', { timeout: 12000 });
    const errText = await page.getByTestId('s28-ask-error').innerText();
    check('timeout_keeps_question_context', errText.includes(qt) && errText.includes('2026-12 月度') && errText.includes('保留原问题与上下文重试'), errText.slice(0, 160).replace(/\n/g, ' | '));
    await page.screenshot({ path: join(SHOTS, 'mobile-sales28-timeout-error.png') });
    // 本机桥恢复：一键重试（新幂等键）
    await page.getByTestId('s28-retry').click();
    await page.waitForTimeout(250);
    const retryResult = await runBridgeOnce({ base: serverB.base, secret: BRIDGE_SECRET, workerId: 'verify-retry-worker' });
    check('retry_claimed_by_bridge', retryResult.claimed === true && retryResult.completed === true, JSON.stringify(retryResult));
    const reply = await waitForText(page, '[data-testid="s28-bot-reply"]', 8000);
    check('retry_success_preserves_question', reply.includes('需核对') && reply.includes('数据未全绿'));
    // 失败分支：Worker 失败回写 → 错误卡保留原问题 → 重试成功
    const qf = '本机参谋失败后重试的问题';
    await page.getByLabel('向 Sales 28 追问').fill(qf);
    await page.getByRole('button', { name: '发送' }).click();
    let failed = null;
    for (let i = 0; i < 20 && !failed; i += 1) {
      await page.waitForTimeout(200);
      const claimed = await signedBridgePost({ base: serverB.base, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/claim', body: { workerId: 'verify-fail-worker' } });
      if (claimed) {
        failed = await signedBridgePost({ base: serverB.base, secret: BRIDGE_SECRET, path: '/api/advisor/bridge/fail', body: { jobId: claimed.jobId, workerId: 'verify-fail-worker', error: '本机参谋验证失败（保留原问题）', code: 'VERIFY_FAIL' } });
      }
    }
    check('fail_flow_worker_failed', failed?.status === 'failed' && failed?.retryable === true, JSON.stringify({ status: failed?.status }));
    await page.waitForSelector('[data-testid="s28-ask-error"]', { timeout: 8000 });
    const errText2 = await page.getByTestId('s28-ask-error').innerText();
    check('failed_job_error_card', errText2.includes(qf) && errText2.includes('本机参谋验证失败'), errText2.slice(0, 120).replace(/\n/g, ' | '));
    await page.getByTestId('s28-retry').click();
    await page.waitForTimeout(250);
    const retry2 = await runBridgeOnce({ base: serverB.base, secret: BRIDGE_SECRET, workerId: 'verify-retry-worker' });
    check('fail_retry_claimed', retry2.claimed === true && retry2.completed === true);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="s28-bot-reply"]').length >= 2, null, { timeout: 8000 });
    check('fail_retry_success', true);
    check('timeout_flow_no_errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await ctx.close();
  } finally {
    await serverB.close();
  }
}

/* ------------------------------ Part 4：全绿快照路径（隔离服务 C） ------------------------------ */

async function runGreenPath(browser) {
  section('Part 4 · 隔离服务 C：is_green=true 快照（无差额 / 无待核快报）展示与追问绑定');
  const serverC = await startServer({ snapshotVariant: 'green' });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const errors = [];
    trackPageErrors(page, errors);
    await loginUI(page, serverC.base, '13800000000', '000000');
    await page.waitForSelector('[data-testid="s4-home"]', { timeout: 12000 });
    await page.waitForTimeout(700);
    const audit = await page.evaluate(() => window.__S4_AUDIT__);
    check('green_home_is_green', audit?.isGreen === true && audit?.verifyStatus === '已核平' && audit?.varianceCount === 0, JSON.stringify({ isGreen: audit?.isGreen, status: audit?.verifyStatus }));
    const pill = await page.getByTestId('home-verify-pill').innerText();
    check('green_home_pill', pill.includes('已核平') && pill.includes('差额 0'), pill);
    await page.waitForSelector('[data-testid="sales28-panel"]');
    await page.waitForTimeout(500);
    await page.getByLabel('向 Sales 28 追问').fill('当前快照情况如何？');
    await page.getByRole('button', { name: '发送' }).click();
    await page.waitForTimeout(200);
    const result = await runBridgeOnce({ base: serverC.base, secret: BRIDGE_SECRET, workerId: 'verify-green-worker' });
    check('green_ask_claimed', result.claimed === true && result.completed === true);
    await page.waitForSelector('[data-testid="s28-bot-reply"]', { timeout: 8000 });
    const reply = await page.getByTestId('s28-bot-reply').last().innerText();
    check('green_reply_not_flagged', reply.includes('is_green=true') && !reply.includes('需核对 / 数据未全绿'), reply.slice(0, 140).replace(/\n/g, ' | '));
    check('green_flow_no_errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await ctx.close();
  } finally {
    await serverC.close();
  }
}

/* ------------------------------ Part 5：手机端主流程截图（隔离服务 D） ------------------------------ */

async function runMobileStory(browser) {
  section('Part 5 · 隔离服务 D：手机端（390）经营首页分区与 Sales 28 截图');
  const serverD = await startServer();
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    const errors = [];
    trackPageErrors(page, errors);
    await loginUI(page, serverD.base, '13800000000', '000000');
    await page.waitForSelector('[data-testid="s4-home"]', { timeout: 12000 });
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--sim-sat', '59px');
      document.documentElement.style.setProperty('--sim-sab', '34px');
    });
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, 'mobile-390-home.png') });
    const cards = await page.locator('.s4-m-card').count();
    check('mobile_390_tier_cards', cards === 5);
    await page.getByTestId('home-tab-sales28').click();
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, 'mobile-390-sales28.png') });
    check('mobile_390_sales28_visible', await page.getByTestId('sales28-panel').isVisible());
    await page.getByTestId('home-tab-todos').click();
    await page.waitForTimeout(400);
    check('mobile_390_todos_visible', await page.locator('[data-panel="todos"]').isVisible());
    await page.getByTestId('home-tab-more').click();
    await page.waitForTimeout(400);
    const moreText = await page.locator('[data-panel="more"]').innerText();
    check('mobile_390_more_links', moreText.includes('业绩看板（旧版）') && moreText.includes('任务盯办与待审草稿箱') && moreText.includes('经理日报'));
    await page.screenshot({ path: join(SHOTS, 'mobile-390-more.png') });
    // 打开抽屉（更多菜单按钮）
    await page.getByRole('button', { name: '更多菜单' }).click();
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(SHOTS, 'mobile-390-drawer.png') });
    const drawerVisible = await page.locator('.s4-drawer.open').isVisible();
    check('mobile_drawer_opens', drawerVisible);
    await page.getByRole('button', { name: '关闭抽屉' }).click();
    await page.waitForTimeout(250);
    check('mobile_drawer_closes', await page.locator('.s4-drawer.open').count() === 0);
    // 回首页删除已确认草稿? not needed (separate server)
    check('mobile_story_no_errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await ctx.close();
  } finally {
    await serverD.close();
  }
}


/* ------------------------------ Part 6：关键子页截图与双端回归（只读预览） ------------------------------ */

async function captureSubpages(browser) {
  section('Part 6 · 关键子页双端截图与零横向溢出（任务盯办 / 经理日报 / 社媒外壳 / 电视控制 / 旧版看板）');
  const targets = [
    { name: 'login', path: null, shot: 'page-login' },
    { name: 'tasks', path: '/tasks', heading: '任务盯办', shot: 'page-tasks' },
    { name: 'manager-reports', path: '/manager-reports', heading: /经理日报/, shot: 'page-manager-reports' },
    { name: 'social-media', path: '/social-media', heading: '社媒管理', shot: 'page-social-media' },
    { name: 'tv-control', path: '/tv-control', heading: '电视大屏', shot: 'page-tv-control' }
  ];
  for (const vp of [{ suffix: 'desktop', width: 1440, height: 900, mobile: false }, { suffix: 'mobile', width: 390, height: 844, mobile: true }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: vp.mobile, hasTouch: vp.mobile });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${PREVIEW}/`, { waitUntil: 'load' });
    await page.waitForSelector('.login-card');
    if (vp.suffix === 'desktop') await page.screenshot({ path: join(SHOTS, 'page-login-desktop.png') });
    else await page.screenshot({ path: join(SHOTS, 'page-login-mobile.png') });
    await page.getByLabel('手机号').fill('13800000000');
    await page.getByLabel('密码', { exact: true }).fill('000000');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForSelector('[data-testid="s4-home"]', { timeout: 12000 });
    for (const target of targets) {
      if (!target.path) continue;
      if (vp.mobile && target.name === 'manager-reports' && false) continue;
      pageErrors.length = 0;
      await page.goto(`${PREVIEW}${target.path}`, { waitUntil: 'load' });
      await page.waitForTimeout(1200);
      const info = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
        h1: [...document.querySelectorAll('h1')].map((e) => e.textContent?.trim()).join('|')
      }));
      const headingOk = typeof target.heading === 'string' ? info.h1.includes(target.heading) : target.heading.test(info.h1);
      // 社媒管理页既有本机 127.0.0.1:8787 探测在私网 IP 下被 WebKit 本机访问控制拦截（页面按设计降级为「状态未知」），不计为新代码错误
      const relevantErrors = pageErrors.filter((message) => !/127\.0\.0\.1:8787/.test(message));
      check(`subpage_${target.name}_${vp.suffix}_ok`, headingOk && info.sw <= info.cw + 1 && relevantErrors.length === 0, `h1=${info.h1} sw=${info.sw} cw=${info.cw} err=${relevantErrors.join(',')}`);
      await page.screenshot({ path: join(SHOTS, `${target.shot}-${vp.suffix}.png`) });
    }
    await ctx.close();
  }
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const startedAt = new Date().toISOString();
  const browser = await webkit.launch({ headless: true });
  try {
    await httpChecks();
    await runViewportMatrix(browser);
    await runStatefulFlows(browser);
    await runTimeoutRetryFlow(browser);
    await runGreenPath(browser);
    await runMobileStory(browser);
    await captureSubpages(browser);
  } finally {
    await browser.close();
  }
  const failed = results.filter((r) => !r.ok);
  const summary = {
    engine: 'Playwright WebKit 26 (webkit-2215) headless',
    preview: PREVIEW,
    startedAt, finishedAt: new Date().toISOString(),
    total: results.length, passed: results.length - failed.length, failed: failed.length,
    consoleErrors: consoleErrors.slice(0, 30),
    legacyPerformanceCspNotices: legacyCspNotices.length,
    legacyPerformanceCspNote: '旧版业绩看板 iframe 既有 CSP 提示（未修改旧看板 CSP），不计入新代码错误',
    results
  };
  writeFileSync(join(OUT, 'results-webkit.json'), JSON.stringify(summary, null, 2));
  console.log(`\nSUMMARY total=${summary.total} passed=${summary.passed} failed=${summary.failed}`);
  if (failed.length) {
    for (const f of failed) console.error(` - ${f.name}: ${f.detail}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('VERIFY FATAL', error?.stack || error);
  writeFileSync(join(OUT, 'results-webkit.json'), JSON.stringify({ fatal: String(error?.stack || error), results, consoleErrors }, null, 2));
  process.exitCode = 1;
});
