#!/usr/bin/env node
/**
 * 模块 4 · 客户公海自动回收调度任务（幂等，可重复执行；可由 cron / launchd / 定时任务调用）：
 * - 24h 未首次跟进 / 连续 7 天无新跟进自动回池（固定 UTC 小时边界），写入回收日志、触发 3 天全局冷却与原领取人 7 天限制；
 * - 仅经 PostgREST 最小权限 RPC `crm_pool_recycle` 执行（令牌 CRM_POOL_UPSTREAM_TOKEN，独立 role=crm_pool_bff）；
 * - 未配置上游时失败关闭（退出码 2），不静默使用内存、不打印令牌；
 * - 输出单行 JSON 结果供日志采集与失败监控（退出码：0 成功，1 执行失败，2 配置缺失）。
 * 用法：node scripts/crm-pool-recycle-job.mjs [--department huiji|yongxun|admin | --department=huiji|yongxun|admin]
 * 严格参数解析：未知参数/拼写错误/多余位置参数在发起任何 RPC 前退出 2；未传 --department 才执行全馆回收。
 * 建议 cron：每 15 分钟执行一次，幂等无到期客户时 recycled=0；捕获非 0 退出码告警。
 */
import { pathToFileURL } from 'node:url';
import { createCrmPoolPostgrestStore } from '../src/crm-pool-postgrest-store.mjs';
import { resolveCrmPoolStoreConfig } from '../src/crm-pool-config.mjs';
import { StoreError } from '../src/store-utils.mjs';

export async function runCrmPoolRecycleJob({ store, now = new Date().toISOString(), department = '', logger = console } = {}) {
  if (!store || typeof store.recycleLeads !== 'function') {
    throw new StoreError('NOT_CONFIGURED', '客户公海回收任务未配置持久化存储', 503);
  }
  const startedAt = Date.now();
  const result = await store.recycleLeads({ now, department: String(department || '') });
  const payload = {
    event: 'crm_pool.recycle_job',
    status: 'ok',
    department: department || '',
    now,
    recycled: Number(result?.recycled) || 0,
    leadIds: Array.isArray(result?.leadIds) ? result.leadIds : [],
    durationMs: Date.now() - startedAt
  };
  try { logger.log(JSON.stringify(payload)); } catch { /* 日志不可写不影响任务结果 */ }
  return payload;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  // N10 / R4-04：严格解析全部参数——仅接受 --department <val> 或 --department=<val>；
  // 裸 --department、空值、非法部门、未知参数/拼写错误与多余位置参数一律在发起任何 RPC/网络请求前退出 2
  let department = '';
  let departmentSeen = false;
  const fail = (code) => {
    console.error(JSON.stringify({ event: 'crm_pool.recycle_job', status: 'error', code }));
    return 2;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (arg === '--department') {
      const value = argv[i + 1];
      if (value === undefined || value === null || String(value).trim() === '' || String(value).startsWith('-')) {
        return fail('INVALID_DEPARTMENT');
      }
      if (departmentSeen) return fail('INVALID_ARGUMENT');
      department = String(value);
      departmentSeen = true;
      i += 1;
      continue;
    }
    if (arg.startsWith('--department=')) {
      const value = arg.slice('--department='.length);
      if (value.trim() === '') return fail('INVALID_DEPARTMENT');
      if (departmentSeen) return fail('INVALID_ARGUMENT');
      department = value;
      departmentSeen = true;
      continue;
    }
    // 任何未知参数（含 --departmnt 等拼写错误）或多余位置参数
    return fail('INVALID_ARGUMENT');
  }
  if (department && !['huiji', 'yongxun', 'admin'].includes(department)) {
    return fail('INVALID_DEPARTMENT');
  }
  const config = resolveCrmPoolStoreConfig(env);
  if (config.mode !== 'postgrest') {
    console.error(JSON.stringify({ event: 'crm_pool.recycle_job', status: 'error', code: 'NOT_CONFIGURED' }));
    return 2;
  }
  let store;
  try {
    store = createCrmPoolPostgrestStore({
      baseUrl: config.baseUrl, apiKey: config.apiKey, token: config.token, timeoutMs: config.timeoutMs
    });
  } catch {
    console.error(JSON.stringify({ event: 'crm_pool.recycle_job', status: 'error', code: 'NOT_CONFIGURED' }));
    return 2;
  }
  try {
    await runCrmPoolRecycleJob({ store, now: new Date().toISOString(), department, logger: console });
    return 0;
  } catch (error) {
    const code = error instanceof StoreError ? error.code : 'UPSTREAM_UNAVAILABLE';
    console.error(JSON.stringify({ event: 'crm_pool.recycle_job', status: 'error', code }));
    return 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invokedPath && import.meta.url === invokedPath) {
  main().then((code) => { process.exitCode = code; }).catch(() => { process.exitCode = 1; });
}
