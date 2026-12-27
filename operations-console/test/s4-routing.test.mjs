import test from 'node:test';
import assert from 'node:assert/strict';
import { routeOwner } from '../src/route-owner.mjs';

test('S4 生产统一入口分流：体测/教练路径归 CoachMate，经营路径与参谋 API 归经营端', () => {
  // 生产 edge 按 routeOwner 分流：/assessment/overview、/assessment/assessment、/assessment/students、/assessment/coaches
  // 及其无前缀形式一律归 CoachMate（assessment），不会进入经营端 SPA。
  for (const path of [
    '/overview', '/students', '/coaches',
    '/assessment/overview', '/assessment/assessment', '/assessment/students', '/assessment/coaches',
    '/assessment/overview/', '/assessment/students/', '/console/overview', '/console/coaches',
    '/assessment/assessment-assets/index-CEc25Xye.js'
  ]) {
    assert.equal(routeOwner(path), 'assessment', `体测/教练路径必须归 CoachMate: ${path}`);
  }
  for (const path of [
    '/', '/assessment', '/assessment/',
    '/assessment/performance', '/assessment/tasks', '/assessment/manager-reports',
    '/assessment/social-media', '/assessment/tv-control', '/assessment/tv',
    '/assessment/marketing', '/assessment/marketing/', '/console/marketing',
    '/assessment/crm-pool', '/assessment/crm-pool/', '/console/crm-pool',
    '/assessment/ops-assets/index-d7rsUaef.js',
    '/assessment/api/performance/snapshot', '/assessment/api/tasks', '/assessment/api/manager-reports/overview',
    '/assessment/api/advisor/briefs/latest', '/assessment/api/advisor/ask', '/api/advisor/bridge/claim',
    '/assessment/api/marketing/bootstrap', '/assessment/api/marketing/topics', '/console/api/marketing/topics',
    '/assessment/api/crm-pool/bootstrap', '/assessment/api/crm-pool/pool', '/assessment/api/crm-pool/admin/overview',
    '/assessment/api/crm-pool/import/precheck', '/assessment/api/crm-pool/leads/lead_x/claim', '/console/api/crm-pool/pool',
    '/assessment/api/auth/login', '/assessment/api/auth/logout', '/assessment/api/auth/me', '/assessment/api/auth/change-password',
    '/api/auth/login', '/api/auth/me', '/console/api/auth/login',
    '/assessment/api/auth/wecom/start', '/assessment/api/auth/wecom/callback',
    '/console/tasks', '/console/api/advisor/jobs/00000000-0000-4000-8000-000000000000'
  ]) {
    assert.equal(routeOwner(path), 'operations', `经营路径必须归经营端: ${path}`);
  }
  for (const path of [
    '/assessment/api/health', '/assessment/api/hub/tasks', '/assessment/api/assessment/bootstrap'
  ]) {
    assert.equal(routeOwner(path), 'assessment', `体测接口仍归 CoachMate: ${path}`);
  }
  assert.equal(routeOwner('/assessment/'), 'operations', '统一入口根路径由经营端 S4 经营首页承接');
  assert.equal(routeOwner('/assessment'), 'operations', '无尾斜杠统一入口根路径由经营端承接（入口层 308 到 /assessment/）');
  assert.notEqual(routeOwner('/assessment/overview'), 'operations');
  // 客户 CRM 系统 P0：旧企微试点 /assessment/crm-pilot/ 仍由生产 Nginx 独立代理，本仓库 routeOwner 不接管（旧试点与回退路径保持原样）
  assert.equal(routeOwner('/assessment/crm-pilot'), null);
  assert.equal(routeOwner('/assessment/crm-pilot/'), null);
  assert.equal(routeOwner('/console/crm-pilot/'), null);
  assert.equal(routeOwner('/assessment/api/crm-pilot/state'), null);
  // CRM 旧链接（含尾斜杠/console 前缀/API）仍归经营端，路由不变
  for (const path of ['/assessment/crm-pool/?crmTab=pool', '/crm-pool', '/console/crm-pool/', '/api/crm-pool/bootstrap', '/assessment/api/crm-pool/pool']) {
    assert.equal(routeOwner(path), 'operations', `CRM 旧链接仍归经营端: ${path}`);
  }
});
