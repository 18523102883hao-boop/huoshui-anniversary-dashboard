import { StoreError } from './store-utils.mjs';
import { sanitizePerformanceSnapshot } from './performance-core.mjs';
import {
  buildManagerReportsOverview,
  shanghaiToday,
  shiftIsoDate,
  validateOverviewDate
} from './manager-reports-core.mjs';

const RPC = Object.freeze({
  snapshot: 'assessment_director_snapshot',
  managerReports: 'assessment_director_manager_reports',
  reportDeals: 'assessment_sales28_report_deals',
  tasksList: 'assessment_director_tasks_list'
});

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * 总监端「经理日报 & 管理动作」只读上游聚合客户端。
 *
 * 硬隔离约束：
 * - 构造函数只接收和使用 directorToken（或仅提取 tokens.director），模块内部绝不持有、引用或接收 manager token；
 * - 并行调用 4 个既有只读 RPC，单模块失败降级不阻断主核账，核心双源同时失败则返回 502；
 * - 复用 HTTPS 校验、redirect: 'error'、超时与 8MB 流体积熔断。
 */
export function createManagerReportsUpstream({
  baseUrl,
  apiKey,
  directorToken,
  tokens,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  now = () => Date.now()
}) {
  const configError = () => new StoreError('NOT_CONFIGURED', '经理日报数据服务尚未配置', 503);
  const resolvedDirectorToken = String(directorToken ?? tokens?.director ?? '').trim();
  let base;
  try { base = new URL(baseUrl); } catch { throw configError(); }
  if (
    base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' ||
    base.search || base.hash || !apiKey || !resolvedDirectorToken || apiKey === resolvedDirectorToken
  ) {
    throw configError();
  }

  async function callDirectorRpc(rpcName, payload) {
    let response;
    try {
      response = await fetchImpl(new URL('/rest/v1/rpc/' + rpcName, base), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          apikey: apiKey,
          Authorization: 'Bearer ' + resolvedDirectorToken
        },
        body: JSON.stringify(payload ?? {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '经理日报数据服务暂不可用', 502);
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new StoreError('UPSTREAM_UNAVAILABLE', '经理日报数据服务暂不可用', 502);
    }

    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          await response.body.cancel().catch(() => {});
          throw new Error('RESPONSE_TOO_LARGE');
        }
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '经理日报数据服务暂不可用', 502);
    }
  }

  async function fetchOverview({ date = null } = {}) {
    const referenceToday = shanghaiToday(now());
    const asOfDate = validateOverviewDate(date, referenceToday);
    const monthStart = `${asOfDate.slice(0, 7)}-01`;
    const reportsFrom = monthStart < shiftIsoDate(asOfDate, -30) ? monthStart : shiftIsoDate(asOfDate, -30);
    const reportDealsFrom = shiftIsoDate(asOfDate, -7);

    // 跨年参数边界：performance-upstream.sql 对 p_view='month' 硬编码了 2026-12，进入 2027 年切 ('year','month')
    const snapshotView = asOfDate.startsWith('2026-12') ? 'month' : 'year';

    const [snapshotRes, managerReportsRes, reportDealsRes, tasksRes] = await Promise.allSettled([
      callDirectorRpc(RPC.snapshot, { p_view: snapshotView, p_range: 'month' }),
      callDirectorRpc(RPC.managerReports, { p_from: reportsFrom, p_to: asOfDate }),
      callDirectorRpc(RPC.reportDeals, { p_from: reportDealsFrom, p_to: asOfDate }),
      callDirectorRpc(RPC.tasksList, {})
    ]);

    const sourceStatus = {
      snapshot: 'fresh',
      managerReports: 'fresh',
      reportDeals: 'fresh',
      tasks: 'fresh'
    };

    let snapshot = null;
    if (snapshotRes.status === 'fulfilled') {
      try {
        snapshot = sanitizePerformanceSnapshot(snapshotRes.value, 'director');
      } catch {
        sourceStatus.snapshot = 'degraded';
      }
    } else {
      sourceStatus.snapshot = 'degraded';
    }

    let managerReports = null;
    let managerReportSourceHealth = null;
    if (managerReportsRes.status === 'fulfilled') {
      const value = managerReportsRes.value;
      managerReportSourceHealth = value?.source_health;
      managerReports = Array.isArray(value?.rows) ? value.rows : (Array.isArray(value) ? value : []);
    } else {
      sourceStatus.managerReports = 'degraded';
    }

    let reportDeals = null;
    if (reportDealsRes.status === 'fulfilled') {
      const value = reportDealsRes.value;
      reportDeals = Array.isArray(value) ? value : (Array.isArray(value?.rows) ? value.rows : []);
    } else {
      sourceStatus.reportDeals = 'degraded';
    }

    let tasksPayload = null;
    if (tasksRes.status === 'fulfilled' && tasksRes.value && typeof tasksRes.value === 'object') {
      tasksPayload = tasksRes.value;
    } else {
      sourceStatus.tasks = 'degraded';
    }

    if (sourceStatus.snapshot === 'degraded' && sourceStatus.managerReports === 'degraded') {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '经理日报与业绩数据源均暂不可用，请稍后重试', 502);
    }

    return buildManagerReportsOverview({
      asOfDate,
      generatedAt: new Date(now()).toISOString(),
      snapshot,
      managerReports,
      managerReportSourceHealth,
      reportDeals,
      tasksPayload,
      sourceStatus
    });
  }

  return { fetchOverview };
}
