import test from 'node:test';
import assert from 'node:assert/strict';
import { routeOwner } from '../src/route-owner.mjs';

test('S4 生产统一入口分流：体测/教练路径归 CoachMate，经营路径与参谋 API 归经营端', () => {
  // 生产 edge 按 routeOwner 分流：/assessment/overview、/assessment/assessment、/assessment/students、/assessment/coaches
  // 及其无前缀形式一律归 CoachMate（assessment），不会进入经营端 SPA。
  for (const path of [
    '/overview', '/assessment', '/students', '/coaches',
    '/assessment/overview', '/assessment/assessment', '/assessment/students', '/assessment/coaches',
    '/assessment/overview/', '/assessment/students/', '/console/overview', '/console/coaches'
  ]) {
    assert.equal(routeOwner(path), 'assessment', `体测/教练路径必须归 CoachMate: ${path}`);
  }
  for (const path of [
    '/assessment/performance', '/assessment/tasks', '/assessment/manager-reports',
    '/assessment/social-media', '/assessment/tv-control', '/assessment/tv',
    '/assessment/api/performance/snapshot', '/assessment/api/tasks', '/assessment/api/manager-reports/overview',
    '/assessment/api/advisor/briefs/latest', '/assessment/api/advisor/ask', '/api/advisor/bridge/claim',
    '/console/tasks', '/console/api/advisor/jobs/00000000-0000-4000-8000-000000000000'
  ]) {
    assert.equal(routeOwner(path), 'operations', `经营路径必须归经营端: ${path}`);
  }
  assert.equal(routeOwner('/assessment/'), 'assessment', '统一入口根路径由入口/体测端承接');
  assert.notEqual(routeOwner('/assessment/overview'), 'operations');
});
