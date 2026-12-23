import { defaultScoringConfig } from '../../src/marketing-core.mjs';

/**
 * 测试替身：在内存中模拟 PostgREST `/rest/v1/rpc/marketing_*` 契约（与迁移 SQL 同名同参），
 * 供 npm test 在不依赖 PGlite 的情况下验证真实适配器与 BFF 的异步持久化路径；
 * 真实 SQL 语义/约束/RLS 由 test/marketing-db.mjs 在 PGlite 上单独实测。
 */
export function createMarketingRpcDouble({
  apiKey = 'test-anon-key', token = 'test-marketing-bff-token', now = () => Date.UTC(2026, 11, 23, 6, 0, 0)
} = {}) {
  const RESOURCES = ['topics', 'benchmarks', 'templates', 'tasks', 'comments', 'channels', 'knowledge', 'hotspots'];
  const PK = { topics: 'id', benchmarks: 'id', templates: 'id', tasks: 'id', comments: 'id', channels: 'code', knowledge: 'id', hotspots: 'id' };
  const tables = Object.fromEntries(RESOURCES.map((name) => [name, []]));
  const calls = [];
  let seq = 0;
  let seeded = false;
  let seedReason = null;
  let scoringConfig = defaultScoringConfig(new Date(now()).toISOString());
  let failNextError = null;
  let offline = false;

  const clone = (value) => structuredClone(value);
  const hide = (row) => {
    if (!row) return null;
    const { __seq, ...doc } = row;
    void __seq;
    return clone(doc);
  };
  const rpcError = (code, message, status = 400) => Object.assign(new Error(message), { rpcCode: code, rpcStatus: status });
  const requireResource = (resource) => {
    const name = String(resource || '').toLowerCase();
    if (!RESOURCES.includes(name)) throw rpcError('22023', '不支持的营销资源');
    return name;
  };
  const keyOf = (resource, id) => (resource === 'channels' ? String(id || '').toUpperCase() : String(id || ''));
  const findRow = (resource, id) => {
    const key = keyOf(resource, id);
    if (!key) return null;
    return tables[resource].find((row) => String(row[PK[resource]]) === key) || null;
  };
  function insertRow(resource, doc) {
    const row = { ...clone(doc), __seq: ++seq };
    if (resource === 'channels') row.code = String(row.code || '').toUpperCase();
    if (resource === 'topics' && row.platform_item_id) {
      const dup = tables.topics.some((item) => item.platform === String(row.platform || '').toLowerCase() && String(item.platform_item_id) === String(row.platform_item_id));
      if (dup) throw rpcError('23505', 'duplicate key value violates unique constraint "marketing_topics_platform_item_uidx"');
    }
    if (resource === 'channels' && findRow('channels', row.code)) {
      throw rpcError('23505', 'duplicate key value violates unique constraint "marketing_channels_pkey"');
    }
    tables[resource].push(row);
    return hide(row);
  }

  function handle(name, body) {
    switch (name) {
      case 'marketing_seed_if_empty': {
        if (seeded) return { seeded: false, reason: 'already_seeded' };
        if (RESOURCES.some((resource) => tables[resource].length > 0)) {
          seedReason = 'not_empty';
          return { seeded: false, reason: 'not_empty' };
        }
        const seed = body.p_seed || {};
        for (const resource of RESOURCES) {
          for (const doc of Array.isArray(seed[resource]) ? seed[resource] : []) insertRow(resource, doc);
        }
        seeded = true;
        return { seeded: true };
      }
      case 'marketing_list': {
        const resource = requireResource(body.p_resource);
        return [...tables[resource]].sort((a, b) => a.__seq - b.__seq).map(hide);
      }
      case 'marketing_get': {
        const resource = requireResource(body.p_resource);
        return hide(findRow(resource, body.p_id));
      }
      case 'marketing_find_topic': {
        const platform = String(body.p_platform || '').toLowerCase();
        const item = String(body.p_item_id || '');
        if (!platform || !item) return null;
        return hide(tables.topics.find((row) => row.platform === platform && String(row.platform_item_id || '') === item) || null);
      }
      case 'marketing_create': {
        const resource = requireResource(body.p_resource);
        if (!body.p_doc || typeof body.p_doc !== 'object') throw rpcError('22023', '营销数据格式无效');
        return insertRow(resource, body.p_doc);
      }
      case 'marketing_update': {
        const resource = requireResource(body.p_resource);
        if (!body.p_patch || typeof body.p_patch !== 'object') throw rpcError('22023', '营销更新数据格式无效');
        const row = findRow(resource, body.p_id);
        if (!row) return null;
        const key = PK[resource];
        const originalKey = row[key];
        Object.assign(row, clone(body.p_patch));
        row[key] = originalKey;
        return hide(row);
      }
      case 'marketing_delete': {
        const resource = requireResource(body.p_resource);
        const index = tables[resource].findIndex((row) => String(row[PK[resource]]) === keyOf(resource, body.p_id));
        if (index < 0) return false;
        tables[resource].splice(index, 1);
        return true;
      }
      case 'marketing_get_scoring_config':
        return clone(scoringConfig);
      case 'marketing_set_scoring_config': {
        const config = body.p_config;
        if (!config || typeof config !== 'object') throw rpcError('22023', '评分配置格式无效');
        const total = Object.values(config.weights || {}).reduce((sum, value) => sum + Number(value || 0), 0);
        if (Math.abs(total - 100) > 0.01) throw rpcError('23514', 'scoring config weights must sum to 100');
        scoringConfig = clone(config);
        return clone(scoringConfig);
      }
      default:
        throw rpcError('42883', 'unknown rpc');
    }
  }

  function jsonResponse(status, payload) {
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  }

  async function fetchImpl(url, init = {}) {
    const target = new URL(String(url));
    const match = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(target.pathname);
    const name = match ? match[1] : '';
    calls.push({ name, apikey: init.headers?.apikey, authorization: init.headers?.Authorization, body: init.body });
    if (offline) throw new Error('network offline');
    if (!match) return jsonResponse(404, { code: '404', message: 'not found' });
    if (init.headers?.apikey !== apiKey || init.headers?.Authorization !== 'Bearer ' + token) {
      return jsonResponse(401, { code: '42501', message: 'unauthorized rpc caller' });
    }
    if (failNextError) {
      const failure = failNextError;
      failNextError = null;
      return jsonResponse(failure.status ?? 400, { code: failure.code, message: failure.message });
    }
    try {
      const body = JSON.parse(init.body || '{}');
      return jsonResponse(200, handle(name, body));
    } catch (error) {
      return jsonResponse(error.rpcStatus ?? 400, { code: error.rpcCode || 'XX000', message: error.message });
    }
  }

  return {
    tables,
    calls,
    fetchImpl,
    failNext(error) { failNextError = error; },
    setOffline(value) { offline = value === true; },
    seedState: () => ({ seeded, seedReason }),
    rpcNames: () => calls.map((call) => call.name),
    rawRows: (resource) => tables[resource].map(hide),
    get scoringConfig() { return clone(scoringConfig); }
  };
}
