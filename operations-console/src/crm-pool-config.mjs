import { StoreError } from './store-utils.mjs';

/**
 * 模块 4 · CRM 客户公海启动配置解析（与 server.mjs 解耦，便于单测失败关闭口径）：
 * - 隔离预览必须显式 CRM_POOL_STORE_MODE=memory（或 CRM_POOL_PREVIEW=true 且未指定 mode）才允许进程内存储；
 * - 非预览环境缺 CRM_POOL_UPSTREAM_TOKEN / BASE / API_KEY 时一律失败关闭（CRM 接口 503），绝不静默回落内存；
 * - auto/postgrest 仅在专用令牌与上游地址齐全时走 PostgREST 最小权限 RPC。
 */
export function isCrmPoolPreviewEnv(env = {}) {
  return ['1', 'true', 'yes', 'on'].includes(String(env.CRM_POOL_PREVIEW || '').trim().toLowerCase());
}

export function resolveCrmPoolStoreConfig(env = {}) {
  const raw = String(env.CRM_POOL_STORE_MODE || '').trim().toLowerCase();
  const preview = isCrmPoolPreviewEnv(env);
  const baseUrl = String(env.CRM_POOL_UPSTREAM_BASE || env.PERFORMANCE_UPSTREAM_BASE || '').trim();
  const apiKey = String(env.CRM_POOL_UPSTREAM_API_KEY || env.PERFORMANCE_UPSTREAM_API_KEY || '').trim();
  const token = String(env.CRM_POOL_UPSTREAM_TOKEN || '').trim();
  const timeoutMs = Number(env.CRM_POOL_UPSTREAM_TIMEOUT_MS) || 8000;
  if (raw === 'memory' || (raw === '' && preview)) {
    return { mode: 'memory', explicit: raw === 'memory', preview, baseUrl: '', apiKey: '', token: '', timeoutMs };
  }
  if (raw === 'postgrest' || raw === 'auto' || (raw === '' && !preview)) {
    if (!baseUrl || !apiKey || !token) {
      return { mode: 'unavailable', error: 'NOT_CONFIGURED', explicit: false, preview, baseUrl: '', apiKey: '', token: '', timeoutMs };
    }
    return { mode: 'postgrest', explicit: raw === 'postgrest', preview, baseUrl, apiKey, token, timeoutMs };
  }
  return { mode: 'unavailable', error: 'INVALID_MODE', explicit: false, preview, baseUrl: '', apiKey: '', token: '', timeoutMs };
}

/** 外呼策略：合成试点默认开启且默认模拟拨号；仅当显式关闭合成试点且显式设置 tel 时才返回 tel */
export function resolveCrmPoolDialPolicy(env = {}) {
  const requested = String(env.CRM_POOL_DIAL_MODE || 'simulated').trim().toLowerCase();
  const rawSynthetic = String(env.CRM_POOL_SYNTHETIC_ONLY ?? 'true').trim().toLowerCase();
  const syntheticOnly = !['false', '0', 'off'].includes(rawSynthetic);
  const mode = requested === 'tel' && !syntheticOnly ? 'tel' : 'simulated';
  return { mode, syntheticOnly };
}

export function resolveCrmPoolStaffConfig(env = {}) {
  let directory = [];
  const rawDirectory = String(env.CRM_POOL_STAFF_DIRECTORY || '').trim();
  if (rawDirectory) {
    try {
      const parsed = JSON.parse(rawDirectory);
      if (Array.isArray(parsed)) directory = parsed;
    } catch {
      directory = [];
    }
  }
  return {
    staffDepartments: String(env.CRM_POOL_STAFF_DEPARTMENTS || '').trim(),
    staffDirectory: directory
  };
}

export function assertCrmPoolStoreConfig(config) {
  if (!config || config.mode === 'unavailable') {
    throw new StoreError('NOT_CONFIGURED', '客户公海数据持久化服务尚未配置，请联系运维', 503);
  }
  return config;
}
