import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { routeOwner } from '../../operations-console/src/route-owner.mjs';
import { ACCOUNTS, OC, ROOT, loginClient, startAppServer } from './helpers.mjs';

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/**
 * 历史事故回归 1：路由错跳与权限隔离。
 * 事故背景：统一入口根路径 `/assessment/` 曾落回旧业绩看板或 4178 体测端；经理/教练越权访问总监与参谋接口。
 */
test('路由分流：经营首页根路径与业绩看板归经营端，体测子路径仍归 CoachMate', () => {
  for (const path of ['/assessment', '/assessment/', '/assessment/performance', '/assessment/tasks', '/assessment/marketing', '/assessment/social-media', '/assessment/tv-control', '/assessment/tv']) {
    assert.equal(routeOwner(path), 'operations', `经营路径必须归经营端: ${path}`);
  }
  for (const path of ['/assessment/overview', '/assessment/assessment', '/assessment/students', '/assessment/coaches', '/overview', '/students', '/coaches']) {
    assert.equal(routeOwner(path), 'assessment', `体测/教练路径仍归 4178: ${path}`);
  }
  assert.equal(routeOwner('/assessment/'), 'operations', '/assessment/ 由经营首页承接');
  assert.notEqual('/assessment/', '/assessment/performance', '首页与业绩看板使用独立路由');
});

test('前端路由与菜单：经营首页独立于业绩看板，点击首页不会误跳 /performance', () => {
  const app = read('operations-console/web/src/App.tsx');
  const layout = read('operations-console/web/src/components/AppLayout.tsx');
  const homePage = read('operations-console/web/src/pages/HomePage.tsx');
  const performancePage = read('operations-console/web/src/pages/PerformancePage.tsx');

  // 默认首页是 '/'（经营首页），不是 /performance
  assert.match(app, /const home = hasVenueAccess \? '\/' :/, '总监/经理默认首页必须是经营首页 /');
  assert.match(app, /path="\/"[\s\S]{0,220}<HomePage \/>/, '路由 "/" 必须渲染经营首页 HomePage');
  assert.match(app, /path="\/performance"[\s\S]{0,220}<PerformancePage role=\{role\} \/>/, '路由 "/performance" 必须独立渲染旧业绩看板');
  assert.doesNotMatch(app, /<Navigate\s+to="\/performance"/, '不得把首页或兜底路由重定向到业绩看板');

  // 菜单：经营首页与业绩看板是两个独立入口，href 分别为 /assessment/ 与 /assessment/performance
  assert.match(layout, /\{\s*to: '\/',\s*label: '经营首页'/, '菜单必须有「经营首页」入口且指向 /');
  assert.match(layout, /\{\s*to: '\/performance',\s*label: '业绩看板'/, '菜单必须有独立「业绩看板」入口且指向 /performance');
  assert.match(layout, /item\.to === '\/' \? '\/assessment\/' : `\/assessment\$\{item\.to\}`/, '首页 href 必须映射为 /assessment/，业绩看板映射为 /assessment/performance');
  const homeItem = layout.split('\n').find((line) => line.includes("label: '经营首页'")) || '';
  assert.match(homeItem, /to: '\/'/, '经营首页菜单项必须指向 /');
  assert.doesNotMatch(homeItem, /\/performance/, '经营首页菜单项不得包含 /performance');
  const perfItem = layout.split('\n').find((line) => line.includes("label: '业绩看板'")) || '';
  assert.match(perfItem, /to: '\/performance'/, '业绩看板菜单项必须独立指向 /performance');

  // 经营首页文案与独立入口；不得自动跳转到旧看板
  assert.match(homePage, /<h1>经营首页<\/h1>/, '经营首页必须渲染独立标题');
  assert.match(homePage, /href="\/assessment\/performance"/, '经营首页只能以独立链接进入旧版看板');
  assert.match(homePage, /旧版业绩看板独立入口/, '旧看板入口文案必须明确为独立入口');
  assert.doesNotMatch(homePage, /location\.replace\(['"]\/assessment\/performance|navigate\(['"]\/performance|<Navigate\s+to="\/performance"/, '进入经营首页不得自动跳转业绩看板');

  // 旧看板保留原样 iframe 文件
  assert.match(performancePage, /boss\.html/);
  assert.match(performancePage, /boss-m\.html/);
});

test('运行时：匿名访问受保护页面与 API 一律 401', async () => {
  const srv = await startAppServer();
  try {
    for (const [path, method] of [
      ['/', 'GET'],
      ['/performance', 'GET'],
      ['/manager-reports', 'GET'],
      ['/tasks', 'GET'],
      ['/marketing', 'GET'],
      ['/social-media', 'GET'],
      ['/tv-control', 'GET'],
      ['/api/performance/snapshot', 'GET'],
      ['/api/tasks', 'GET'],
      ['/api/manager-reports/overview', 'GET'],
      ['/api/advisor/briefs/latest', 'GET'],
      ['/api/advisor/ask', 'POST'],
      ['/api/advisor/jobs/00000000-0000-4000-8000-000000000000', 'GET'],
      ['/api/tv/snapshot', 'GET'],
      ['/api/marketing/tasks', 'GET']
    ]) {
      const response = await fetch(srv.base + path, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: method === 'POST' ? '{}' : undefined,
        redirect: 'manual'
      });
      if (path === '/') {
        // 根路径是登录可见的外壳（登录页），但不得把匿名用户当作已登录：API 必须 401
        assert.equal(response.status, 200, '根路径只返回登录外壳');
        continue;
      }
      assert.equal(response.status, 401, `匿名访问 ${method} ${path} 必须 401（实际 ${response.status}）`);
    }
  } finally {
    await srv.close();
  }
});

test('运行时：经理/市场部/教练越权访问总监与参谋接口一律 403，总监不被误拦', async () => {
  const srv = await startAppServer();
  try {
    const manager = await loginClient(srv.base, ACCOUNTS.manager.phone, ACCOUNTS.manager.password);
    assert.equal(manager.result.status, 200, '经理测试账号登录失败');
    const marketing = await loginClient(srv.base, ACCOUNTS.marketing.phone, ACCOUNTS.marketing.password);
    assert.equal(marketing.result.status, 200, '市场部测试账号登录失败');
    const coach = await loginClient(srv.base, ACCOUNTS.coach.phone, ACCOUNTS.coach.password);
    assert.equal(coach.result.status, 200, '教练测试账号登录失败');
    const admin = await loginClient(srv.base, ACCOUNTS.admin.phone, ACCOUNTS.admin.password);
    assert.equal(admin.result.status, 200, '总监测试账号登录失败');

    const directorOnly = [
      ['/api/manager-reports/overview', 'GET'],
      ['/api/advisor/briefs/latest', 'GET'],
      ['/api/advisor/ask', 'POST'],
      ['/api/advisor/jobs/00000000-0000-4000-8000-000000000000', 'GET']
    ];
    for (const [client, label] of [[manager, '经理'], [marketing, '市场部'], [coach, '教练']]) {
      for (const [path, method] of directorOnly) {
        const res = await client.request(path, { method, ...(method === 'POST' ? { body: { question: '越权验证', context: {} } } : {}) });
        assert.equal(res.status, 403, `${label}访问 ${method} ${path} 必须 403（实际 ${res.status}）`);
        assert.equal(res.body?.success, false, `${label}越权响应必须是结构化失败`);
      }
    }

    // 页面外壳：经理能看经营首页/业绩看板，但经理日报页被服务端 403；首页返回外壳不跳业绩看板
    const managerHome = await manager.request('/');
    assert.equal(managerHome.status, 200);
    assert.equal(managerHome.headers.get('location'), null, '首页不得 302 跳转业绩看板');
    assert.match(managerHome.text, /p1-ops-shell/);
    const managerPerf = await manager.request('/performance');
    assert.equal(managerPerf.status, 200, '经理可打开保留的旧版业绩看板入口');
    assert.match(managerPerf.text, /<base href="\/assessment\/">/, '旧看板页面必须保持 /assessment/ 挂载前缀');
    const managerReportsPage = await manager.request('/manager-reports');
    assert.equal(managerReportsPage.status, 403, '经理直访经理日报页面必须服务端 403');

    // 总监通过鉴权后，在未配置参谋/日报上游时应返回明确 503 降级而不是 401/403 或 200 假数据
    for (const path of ['/api/manager-reports/overview', '/api/advisor/briefs/latest']) {
      const res = await admin.request(path);
      assert.equal(res.status, 503, `未配置上游时总监访问 ${path} 应返回结构化 503（实际 ${res.status}）`);
      assert.equal(res.body?.success, false);
      assert.ok(res.body?.code, '降级响应必须带错误码');
    }
  } finally {
    await srv.close();
  }
});

test('源码约束：总监专属接口使用 resolveDirectorActor（拒绝经理/教练/report_only），不用放行经理的 resolvePerformanceActor', () => {
  const source = readFileSync(join(OC, 'src/http-app.mjs'), 'utf8');
  const directorFn = source.match(/async function resolveDirectorActor\(request, response\) \{[\s\S]*?\n  \}/)?.[0] || '';
  assert.match(directorFn, /resolveActor\(request, response, \{ fresh: true \}\)/, '总监解析必须实时查库');
  assert.match(directorFn, /if \(!isAdminActor\(actor\)\)/, '总监解析必须严格校验 isAdminActor');
  assert.match(directorFn, /FORBIDDEN[\s\S]*403/, '非总监必须返回 403');
  assert.doesNotMatch(directorFn, /resolvePerformanceActor/, '不得复用放行经理的 performance 解析');

  for (const route of ["'/api/manager-reports/overview'", "'/api/advisor/briefs/latest'", "'/api/advisor/ask'"]) {
    const idx = source.indexOf(`path === ${route}`);
    assert.ok(idx >= 0, `未找到路由 ${route}`);
    const block = source.slice(idx, idx + 400);
    assert.match(block, /resolveDirectorActor\(request, response\)/, `${route} 必须使用 resolveDirectorActor`);
  }
});
