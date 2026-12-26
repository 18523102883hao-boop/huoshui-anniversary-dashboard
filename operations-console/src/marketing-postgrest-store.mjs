import { randomUUID } from 'node:crypto';
import { StoreError } from './store-utils.mjs';
import { buildMarketingSeed } from './marketing-seed.mjs';
import { WEIGHT_LABEL } from './marketing-core.mjs';

/**
 * 营销增长中心 · 真实持久化适配器（Supabase/PostgREST 最小权限 RPC）。
 *
 * 与经营仓既有 upstream（performance/tasks/advisor）同一模式：
 * - 复用 PERFORMANCE_UPSTREAM_BASE / PERFORMANCE_UPSTREAM_API_KEY（可用 MARKETING_UPSTREAM_* 覆盖）；
 * - 仅持独立令牌 MARKETING_UPSTREAM_TOKEN（Supabase JWT role=marketing_bff），与 director/manager/bridge 严格分离；
 * - 浏览器永不接触令牌；所有读写只经 public.marketing_* SECURITY DEFINER RPC，marketing_bff 无任何表直读/直写权限；
 * - 存储层不做权限判断：行级切片、低粉硬门禁、去重、状态机与证据字段注入仍由 http-app 服务端强制执行，
 *   SQL 侧以 CHECK 约束/唯一索引/RLS 默认 deny 做第二道保险。
 */
const RPC = Object.freeze({
  list: 'marketing_list',
  get: 'marketing_get',
  findTopic: 'marketing_find_topic',
  create: 'marketing_create',
  update: 'marketing_update',
  remove: 'marketing_delete',
  getScoringConfig: 'marketing_get_scoring_config',
  setScoringConfig: 'marketing_set_scoring_config',
  seedIfEmpty: 'marketing_seed_if_empty',
  shareTopic: 'marketing_topic_share',
  saveBreakdown: 'marketing_save_breakdown'
});

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 32 * 1024;
const RESOURCES = Object.freeze(['topics', 'benchmarks', 'templates', 'tasks', 'comments', 'channels', 'knowledge', 'hotspots']);
const ID_PREFIX = Object.freeze({ topics: 'mt', benchmarks: 'mb', templates: 'ml', knowledge: 'mk', comments: 'mc', hotspots: 'mh' });

function mapRpcError(errorBody, httpStatus) {
  const code = String(errorBody?.code ?? '').trim();
  const message = String(errorBody?.message ?? '').trim();
  if (message.includes('TOPIC_ACCESS_REVOKED')) {
    return new StoreError('TOPIC_ACCESS_REVOKED', '选题已收回为私有，当前账号无权继续生成 AI 拆解', 403);
  }
  const safeChinese = /^[\u4e00-\u9fa5][\u4e00-\u9fa5\w，。、：；（）()·\s\-]{2,160}$/.test(message) && !/[;{}\n\r]/.test(message);
  if (code === '23505') return new StoreError('CONFLICT', '数据已存在（唯一键冲突），请刷新后重试', 409);
  if (code === '23514' || code === '23502' || code === '22P02' || code === '22007' || code === '22008') {
    return new StoreError('CONSTRAINT_VIOLATION', safeChinese ? message : '营销数据不符合业务约束，请检查后重试', 400);
  }
  if (code === '22023') return new StoreError('INVALID_INPUT', safeChinese ? message : '营销请求参数不符合要求', 400);
  if (code === '42501' || httpStatus === 401 || httpStatus === 403) return new StoreError('FORBIDDEN', '无权访问营销数据服务', 403);
  return new StoreError('UPSTREAM_UNAVAILABLE', '营销数据服务暂不可用，请稍后再试', 502);
}

/** 数据库 timestamptz 经 to_jsonb 输出为 +00:00 文本；统一还原为 BFF 的 ISO-8601（.000Z）口径 */
function normalizeValue(value) {
  if (typeof value !== 'string' || !value) return value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return value;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}
function normalizeRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = { ...row };
  for (const key of Object.keys(out)) {
    if (key === 'updatedAt' || key.endsWith('_at')) out[key] = normalizeValue(out[key]);
  }
  return out;
}
function normalizeRows(rows) {
  return Array.isArray(rows) ? rows.map(normalizeRow) : [];
}
function normalizeValueDeep(value) {
  if (Array.isArray(value)) return value.map(normalizeValueDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = normalizeValueDeep(item);
    return out;
  }
  return normalizeValue(value);
}
function normalizeConfig(config) {
  if (!config || typeof config !== 'object') return config;
  return { ...config, updatedAt: normalizeValue(config.updatedAt) };
}

/** 各资源列默认值（与迁移 SQL 的列默认一致；仅用于建单/首灌种子时补齐可选字段，更新时不应用） */
function defaultsFor(resource, nowIso) {
  switch (resource) {
    case 'topics':
      return {
        source_type: 'manual', source_url: '', platform: 'douyin', platform_item_id: '', author_name: '',
        author_fans: null, likes: null, collects: null, comments_count: null, publish_date: '',
        captured_at: nowIso, captured_by: '', captured_by_name: '', evidence_note: '', notes: '',
        fans_status: 'missing', low_fan_status: 'pending_verify', low_fan_verified: false,
        low_fan_label: '优秀内容候选·粉丝待核', low_fan_reasons: [], low_fan_ratio: null,
        is_preferred: false, is_zero_fans: false, fans_value: null, likes_value: null, days_since_publish: null,
        business_line: 'general', status: 'idea', scores: null, score_total: 0, score_breakdown: null,
        weight_label: WEIGHT_LABEL, count_history: [], visibility: 'team', owner_id: '', shared_by: '', shared_at: null,
        created_by: '', created_by_name: '', created_at: nowIso, updated_at: nowIso
      };
    case 'benchmarks':
      return {
        platform: 'douyin', account_id: '', followers: null, likes_total: null, followers_status: 'missing',
        followers_label: '粉丝待核', category: '', business_line: 'general', notes: '', source: 'manual',
        last_checked_at: nowIso, evidence_url: '', captured_by: '', captured_by_name: '', captured_at: nowIso,
        created_by: '', created_by_name: '', created_at: nowIso, updated_at: nowIso
      };
    case 'templates':
      return {
        platform: 'douyin', format: '口播', business_line: 'general', status: 'active', structure: {},
        body_md: '', source_asset: '', visibility: 'team', owner_id: '', updated_by: '', updated_at: nowIso, created_at: nowIso
      };
    case 'tasks':
      return {
        detail: '', status: 'draft', visibility: 'team', due_date: null, department: 'general',
        topic_id: '', template_id: '', channel_code: '', assignee_user_id: '', source_type: 'marketing',
        source_title: '', submit_note: '', evidence: '', submitted_by: null, submitted_by_name: '', submitted_at: null,
        review_note: '', reviewed_by: null, reviewed_by_name: '', reviewed_at: null, closed_at: null,
        created_by: '', created_by_name: '', created_at: nowIso, updated_at: nowIso
      };
    case 'comments':
      return { author_name: '', department: 'general', created_at: nowIso };
    case 'channels':
      return {
        campaign: '', platform: 'douyin', department: 'general', active: true, task_id: '', notes: '',
        created_by: '', created_by_name: '', created_at: nowIso, updated_at: nowIso
      };
    case 'knowledge':
      return { source: '', business_line: 'general', status: 'active', updated_by: '', updated_at: nowIso, created_at: nowIso };
    case 'hotspots':
      return { platform: 'douyin', rank: null, url: '', keyword: '', captured_at: nowIso, source: 'manual', created_at: nowIso };
    default:
      return {};
  }
}

function completeDoc(resource, doc, nowIso) {
  const base = { ...defaultsFor(resource, nowIso), ...(doc && typeof doc === 'object' ? doc : {}) };
  if (!base.id && ID_PREFIX[resource]) base.id = `${ID_PREFIX[resource]}_${randomUUID().replaceAll('-', '')}`;
  return base;
}

export function createMarketingPostgrestStore({
  baseUrl, apiKey, token, fetchImpl = globalThis.fetch, timeoutMs = 8000, now = () => Date.now(), seed = null
} = {}) {
  const configError = () => new StoreError('NOT_CONFIGURED', '营销数据持久化服务尚未配置', 503);
  let base;
  try { base = new URL(baseUrl); } catch { throw configError(); }
  const key = String(apiKey || '').trim();
  const bearer = String(token || '').trim();
  if (
    base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
    !key || !bearer || key === bearer
  ) throw configError();

  async function readLimitedJson(response, maxBytes) {
    if (!response.body) return null;
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : null;
  }

  async function callRpc(rpcName, payload) {
    let response;
    try {
      response = await fetchImpl(new URL('/rest/v1/rpc/' + rpcName, base), {
        method: 'POST',
        headers: {
          Accept: 'application/json', 'Content-Type': 'application/json',
          apikey: key, Authorization: 'Bearer ' + bearer
        },
        body: JSON.stringify(payload ?? {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '营销数据服务暂不可用，请稍后再试', 502);
    }
    if (!response.ok) {
      let errorBody = null;
      try { errorBody = await readLimitedJson(response, MAX_ERROR_BYTES); } catch { errorBody = null; }
      throw mapRpcError(errorBody, response.status);
    }
    try {
      return await readLimitedJson(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof StoreError) throw error;
      throw new StoreError('UPSTREAM_UNAVAILABLE', '营销数据服务响应异常，请稍后再试', 502);
    }
  }

  function newId(prefix) { return `${prefix}_${randomUUID().replaceAll('-', '')}`; }

  /* 首次启动且库为空时自动灌入种子（SQL 侧以事务 + advisory lock 幂等执行；重启后已有数据不覆盖） */
  let seedPromise = null;
  function ensureSeeded() {
    if (!seedPromise) {
      seedPromise = (async () => {
        const nowIso = new Date(now()).toISOString();
        const seedData = seed || buildMarketingSeed(now());
        const payload = {};
        for (const resource of RESOURCES) {
          const rows = Array.isArray(seedData[resource]) ? seedData[resource] : [];
          payload[resource] = rows.map((doc) => completeDoc(resource, doc, nowIso));
        }
        await callRpc(RPC.seedIfEmpty, { p_seed: payload });
      })();
      seedPromise.catch(() => { seedPromise = null; });
    }
    return seedPromise;
  }

  async function list(resource) {
    await ensureSeeded();
    return normalizeRows(await callRpc(RPC.list, { p_resource: resource }));
  }
  async function get(resource, id) {
    await ensureSeeded();
    const keyText = String(id ?? '');
    if (!keyText) return null;
    return normalizeRow(await callRpc(RPC.get, { p_resource: resource, p_id: keyText }));
  }
  async function create(resource, doc) {
    await ensureSeeded();
    const nowIso = new Date(now()).toISOString();
    const payload = completeDoc(resource, doc, nowIso);
    return normalizeRow(await callRpc(RPC.create, { p_resource: resource, p_doc: payload }));
  }
  async function update(resource, id, patch) {
    await ensureSeeded();
    const keyText = String(id ?? '');
    if (!keyText) return null;
    const result = await callRpc(RPC.update, { p_resource: resource, p_id: keyText, p_patch: patch && typeof patch === 'object' ? patch : {} });
    return result ? normalizeRow(result) : null;
  }
  async function remove(resource, id) {
    await ensureSeeded();
    const result = await callRpc(RPC.remove, { p_resource: resource, p_id: String(id ?? '') });
    return result === true;
  }

  async function createTask(doc) {
    await ensureSeeded();
    const nowIso = new Date(now()).toISOString();
    const record = completeDoc('tasks', { ...doc, id: doc?.id || randomUUID() }, nowIso);
    return normalizeRow(await callRpc(RPC.create, { p_resource: 'tasks', p_doc: record }));
  }
  async function createChannel(doc) {
    await ensureSeeded();
    const nowIso = new Date(now()).toISOString();
    const record = { ...completeDoc('channels', doc, nowIso), created_at: nowIso, updated_at: nowIso };
    return normalizeRow(await callRpc(RPC.create, { p_resource: 'channels', p_doc: record }));
  }
  async function updateChannel(code, doc) {
    const keyText = String(code || '').toUpperCase();
    if (!keyText) return null;
    const result = await update('channels', keyText, { ...(doc || {}), updated_at: new Date(now()).toISOString() });
    return result ? normalizeRow(result) : null;
  }
  async function addComment(doc) {
    await ensureSeeded();
    const nowIso = new Date(now()).toISOString();
    const record = completeDoc('comments', { ...(doc || {}), created_at: nowIso }, nowIso);
    return normalizeRow(await callRpc(RPC.create, { p_resource: 'comments', p_doc: record }));
  }

  return {
    mode: 'postgrest',
    newId,
    /* 选题 */
    listTopics: () => list('topics'),
    getTopic: (id) => get('topics', id),
    findTopicByPlatformItem: async (platform, platformItemId, ownerId = null) => {
      const keyText = String(platformItemId || '');
      if (!keyText) return null;
      await ensureSeeded();
      const p = String(platform || '').toLowerCase();
      if (ownerId !== null && ownerId !== undefined) {
        const owner = String(ownerId);
        const rows = await list('topics');
        return rows.find((row) => row.platform === p && String(row.platform_item_id || '') === keyText
          && String(row.owner_id || row.created_by || row.captured_by || '') === owner) || null;
      }
      const result = await callRpc(RPC.findTopic, { p_platform: p, p_item_id: keyText });
      return result ? normalizeRow(result) : null;
    },
    createTopic: async (doc) => {
      const record = completeDoc('topics', doc, new Date(now()).toISOString());
      return create('topics', record);
    },
    updateTopic: (id, doc, expected) => update('topics', id, expected ? { ...doc, _capture_guard: expected } : doc),
    /** 原子分享/收回：单 RPC 事务更新选题与关联 AI 拆解模板可见性 */
    setTopicShare: async ({ topicId, topicPatch = {}, templateOwnerId = '', templateVisibility = 'team', nowIso } = {}) => {
      const result = await callRpc(RPC.shareTopic, {
        p_topic_id: String(topicId || ''),
        p_topic_patch: topicPatch && typeof topicPatch === 'object' ? topicPatch : {},
        p_template_patch: {
          visibility: templateVisibility === 'private' ? 'private' : 'team',
          owner_id: String(templateOwnerId || ''),
          updated_at: nowIso || new Date(now()).toISOString()
        }
      });
      return result ? normalizeValueDeep(result) : null;
    },
    /** N11：同一事务内锁定关联选题并复核可见性/归属人，原子写入 AI 拆解模板 */
    saveBreakdownTemplate: async ({ topicId, templateId, template = {}, actor = {} } = {}) => {
      const result = await callRpc(RPC.saveBreakdown, {
        p_topic_id: String(topicId || ''),
        p_template_id: String(templateId || ''),
        p_template_doc: template && typeof template === 'object' ? template : {},
        p_actor: {
          id: String(actor.id || ''), role: String(actor.role || ''), department: String(actor.department || ''),
          isAdmin: actor.isAdmin === true, isManager: actor.isManager === true
        }
      });
      const out = result ? normalizeValueDeep(result) : null;
      if (!out || !out.template) {
        throw new StoreError('UPSTREAM_UNAVAILABLE', 'AI 拆解保存服务响应异常，请稍后再试', 502);
      }
      return { template: normalizeRow(out.template), topic: out.topic ? normalizeRow(out.topic) : null, created: out.created === true };
    },
    /* 对标账号 */
    listBenchmarks: () => list('benchmarks'),
    getBenchmark: (id) => get('benchmarks', id),
    createBenchmark: (doc) => create('benchmarks', doc),
    updateBenchmark: (id, doc) => update('benchmarks', id, doc),
    /* 内容模板 */
    listTemplates: () => list('templates'),
    getTemplate: (id) => get('templates', id),
    createTemplate: (doc) => create('templates', doc),
    updateTemplate: (id, doc) => update('templates', id, doc),
    /* 业务知识 */
    listKnowledge: () => list('knowledge'),
    getKnowledge: (id) => get('knowledge', id),
    createKnowledge: (doc) => create('knowledge', doc),
    updateKnowledge: (id, doc) => update('knowledge', id, doc),
    /* 渠道码 */
    listChannels: () => list('channels'),
    getChannel: async (code) => {
      const keyText = String(code || '').toUpperCase();
      return keyText ? get('channels', keyText) : null;
    },
    createChannel,
    updateChannel,
    /* 宣传任务 */
    listTasks: () => list('tasks'),
    getTask: (id) => get('tasks', id),
    createTask,
    updateTask: (id, doc) => update('tasks', id, doc),
    /* 点评 */
    listComments: async ({ targetType = '', targetId = '' } = {}) => {
      const rows = await list('comments');
      return rows.filter((item) => (
        (!targetType || item.target_type === targetType) && (!targetId || String(item.target_id) === String(targetId))
      ));
    },
    addComment,
    /* 评分与阈值配置 */
    getScoringConfig: async () => {
      await ensureSeeded();
      return normalizeConfig(await callRpc(RPC.getScoringConfig, {}));
    },
    setScoringConfig: async (config) => {
      await ensureSeeded();
      return normalizeConfig(await callRpc(RPC.setScoringConfig, { p_config: config }));
    },
    /* 热点（可选） */
    listHotspots: () => list('hotspots'),
    createHotspot: (doc) => create('hotspots', doc),
    /* 全量原始导出（与管理端导出同口径，不含内部函数） */
    exportRaw: async () => {
      const [topics, benchmarks, templates, tasks, comments, channels, knowledge] = await Promise.all([
        list('topics'), list('benchmarks'), list('templates'), list('tasks'),
        list('comments'), list('channels'), list('knowledge')
      ]);
      return { topics, benchmarks, templates, tasks, comments, channels, knowledge };
    },
    remove,
    close: async () => {}
  };
}

export { RPC as MARKETING_RPC_NAMES };
