import { randomUUID } from 'node:crypto';
import { buildMarketingSeed } from './marketing-seed.mjs';
import { isAiGeneratedTemplate } from './marketing-ai-core.mjs';
import { isTemplateReferenceTeamValid, stripTemplateReference } from './marketing-core.mjs';
import { StoreError } from './store-utils.mjs';

/**
 * 营销增长中心 P1 数据层（进程内结构化表；与 HTTP 处理器解耦，后续可无痛替换为 Supabase/CloudBase 表）。
 * 表：marketing_topics / benchmarks / templates / tasks / comments / channels / knowledge / scoring_config。
 * 红线：存储层不做权限判断，行级切片与写权限全部由 http-app 服务端强制执行。
 */
export function createMarketingStore({ seed = null, now = () => Date.now() } = {}) {
  const initial = seed || buildMarketingSeed(now());
  const db = {
    topics: structuredClone(initial.topics || []),
    benchmarks: structuredClone(initial.benchmarks || []),
    templates: structuredClone(initial.templates || []),
    tasks: structuredClone(initial.tasks || []),
    comments: structuredClone(initial.comments || []),
    channels: structuredClone(initial.channels || []),
    knowledge: structuredClone(initial.knowledge || []),
    hotspots: structuredClone(initial.hotspots || []),
    scoringConfig: structuredClone(initial.scoringConfig || buildMarketingSeed(now()).scoringConfig)
  };
  const clone = (value) => structuredClone(value);
  const newId = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

  function insert(collection, doc, prefix) {
    const id = doc.id || newId(prefix);
    const topicOwner = (row) => String(row.owner_id || row.created_by || row.captured_by || '');
    const conflict = db[collection].some((row) => row.id === id ||
      (collection === 'topics' && doc.platform_item_id && row.platform === doc.platform && row.platform_item_id === doc.platform_item_id
        && topicOwner(row) === topicOwner(doc)));
    if (conflict) throw new StoreError('CONFLICT', '数据已存在', 409);
    const record = { ...clone(doc), id };
    db[collection].push(record);
    return clone(record);
  }
  function update(collection, id, doc, expected) {
    const index = db[collection].findIndex((item) => String(item.id) === String(id));
    if (index < 0) return null;
    if (expected && Object.entries(expected).some(([key, value]) => JSON.stringify(db[collection][index][key] ?? null) !== JSON.stringify(value))) return null;
    const next = { ...db[collection][index], ...clone(doc), id: db[collection][index].id };
    db[collection][index] = next;
    return clone(next);
  }
  function get(collection, id) {
    const found = db[collection].find((item) => String(item.id) === String(id));
    return found ? clone(found) : null;
  }
  function list(collection) {
    return clone(db[collection]);
  }
  function remove(collection, id) {
    const before = db[collection].length;
    db[collection] = db[collection].filter((item) => String(item.id) !== String(id));
    return db[collection].length < before;
  }

  return {
    _db: db,
    newId,
    /* 选题 */
    listTopics: () => list('topics'),
    getTopic: (id) => get('topics', id),
    findTopicByPlatformItem: (platform, platformItemId, ownerId = null) => {
      const p = String(platform || '').toLowerCase();
      const key = String(platformItemId || '');
      if (!key) return null;
      const owner = ownerId === null || ownerId === undefined ? null : String(ownerId);
      const found = db.topics.find((item) => item.platform === p && String(item.platform_item_id || '') === key
        && (owner === null || String(item.owner_id || item.created_by || item.captured_by || '') === owner));
      return found ? clone(found) : null;
    },
    createTopic: (doc) => insert('topics', doc, 'mt'),
    updateTopic: (id, doc, expected) => update('topics', id, doc, expected),
    /** 原子更新选题分享状态并同步所有关联 AI 拆解模板可见性（单步完成，无中间可见性窗口） */
    setTopicShare: ({ topicId, topicPatch = {}, templateOwnerId = '', templateVisibility = 'team', nowIso = new Date().toISOString() } = {}) => {
      const index = db.topics.findIndex((item) => String(item.id) === String(topicId));
      if (index < 0) return null;
      const current = db.topics[index];
      const nextTopic = { ...current, ...clone(topicPatch), id: current.id };
      const templateIndexes = [];
      db.templates.forEach((template, idx) => {
        if (String(template.source_asset || '') === `topic:${String(topicId)}`) templateIndexes.push(idx);
      });
      db.topics[index] = nextTopic;
      const nextVisibility = templateVisibility === 'private' ? 'private' : 'team';
      // R5-01：本次同步为 team 的模板按分享后的可见性快照校验参考模板，失效则剥离参考元数据/标题标注后持久化
      const effectiveTemplates = db.templates.map((row, idx) => (
        templateIndexes.includes(idx) ? { ...row, visibility: nextVisibility } : row
      ));
      const templates = [];
      for (const idx of templateIndexes) {
        const currentTemplate = db.templates[idx];
        let nextTemplate = {
          ...currentTemplate,
          visibility: nextVisibility,
          owner_id: currentTemplate.owner_id || nextTopic.owner_id || templateOwnerId,
          updated_at: nowIso
        };
        if (nextVisibility === 'team' && !isTemplateReferenceTeamValid(nextTemplate, { templates: effectiveTemplates, topics: db.topics })) {
          nextTemplate = stripTemplateReference(nextTemplate, { templates: effectiveTemplates, topics: db.topics });
        }
        db.templates[idx] = nextTemplate;
        effectiveTemplates[idx] = nextTemplate;
        templates.push(clone(nextTemplate));
      }
      return { topic: clone(nextTopic), templates };
    },
    /**
     * N11：AI 拆解模板原子保存——先以当前选题最新 visibility/owner_id 复核调用方权限，
     * 被撤回私有后非 admin/归属人一律 403 TOPIC_ACCESS_REVOKED；私有选题按当前归属人落库，绝不写过期 team。
     */
    saveBreakdownTemplate: ({ topicId, templateId, template = {}, actor = {} } = {}) => {
      const topic = db.topics.find((item) => String(item.id) === String(topicId));
      if (!topic) throw new StoreError('TOPIC_ACCESS_REVOKED', '选题已收回为私有，当前账号无权继续生成 AI 拆解', 403);
      const topicOwner = String(topic.owner_id || topic.created_by || topic.captured_by || 'legacy_unassigned').trim() || 'legacy_unassigned';
      const actorId = String(actor?.id || '');
      const role = String(actor?.role || '').toLowerCase();
      const isAdmin = actor?.isAdmin === true || role === 'admin';
      const isManager = actor?.isManager === true || role === 'manager';
      let allowed = false;
      if (isAdmin) allowed = true;
      else if (topic.visibility === 'private') allowed = Boolean(actorId) && topicOwner === actorId;
      else if (role === 'marketing') allowed = true;
      else if (isManager) allowed = ['general', String(actor?.department || '')].includes(String(topic.business_line || 'general'));
      if (!allowed) throw new StoreError('TOPIC_ACCESS_REVOKED', '选题已收回为私有，当前账号无权继续生成 AI 拆解', 403);

      // R3-06：仅更新同一选题的 AI 拆解模板（与 marketing-ai-core 同口径），绝不覆盖手写模板
      const topicAsset = `topic:${String(topic.id)}`;
      const isTopicAiTemplate = (row) => row && isAiGeneratedTemplate(row) && String(row.source_asset || '') === topicAsset;
      let index = db.templates.findIndex((row) => isTopicAiTemplate(row));
      if (index < 0) index = db.templates.findIndex((row) => String(row.id) === String(templateId) && isTopicAiTemplate(row));
      const existing = index >= 0 ? db.templates[index] : null;
      const isPrivate = topic.visibility === 'private';
      const visibility = isPrivate ? 'private' : 'team';
      const ownerId = isPrivate ? topicOwner : (existing?.owner_id || topicOwner || actorId);
      const nowIso = new Date(now()).toISOString();
      let resolvedId = existing?.id || String(templateId);
      if (!existing && db.templates.some((row) => String(row.id) === resolvedId)) resolvedId = newId('ml_ai');
      let templateDoc = template && typeof template === 'object' ? clone(template) : {};
      // R5-03：团队可见写入边界复核参考模板及关联选题是否仍为 team；已撤回私有则彻底剥离参考元数据与正文标题标注
      if (visibility === 'team' && !isTemplateReferenceTeamValid(templateDoc, { templates: db.templates, topics: db.topics })) {
        templateDoc = stripTemplateReference(templateDoc, { templates: db.templates, topics: db.topics });
      }
      const doc = {
        ...templateDoc,
        id: resolvedId,
        visibility,
        owner_id: ownerId,
        updated_at: template?.updated_at || nowIso,
        created_at: existing?.created_at || template?.created_at || nowIso
      };
      if (existing) {
        db.templates[index] = { ...existing, ...doc, id: existing.id };
        return { template: clone(db.templates[index]), topic: clone(topic), created: false };
      }
      db.templates.push(doc);
      return { template: clone(doc), topic: clone(topic), created: true };
    },
    /* 对标账号 */
    listBenchmarks: () => list('benchmarks'),
    getBenchmark: (id) => get('benchmarks', id),
    createBenchmark: (doc) => insert('benchmarks', doc, 'mb'),
    updateBenchmark: (id, doc) => update('benchmarks', id, doc),
    /* 内容模板 */
    listTemplates: () => list('templates'),
    getTemplate: (id) => get('templates', id),
    createTemplate: (doc) => insert('templates', doc, 'ml'),
    updateTemplate: (id, doc) => update('templates', id, doc),
    /* 业务知识 */
    listKnowledge: () => list('knowledge'),
    getKnowledge: (id) => get('knowledge', id),
    createKnowledge: (doc) => insert('knowledge', doc, 'mk'),
    updateKnowledge: (id, doc) => update('knowledge', id, doc),
    /* 渠道码 */
    listChannels: () => list('channels'),
    getChannel: (code) => {
      const key = String(code || '').toUpperCase();
      const found = db.channels.find((item) => item.code === key);
      return found ? clone(found) : null;
    },
    createChannel: (doc) => {
      const record = { ...clone(doc), created_at: new Date(now()).toISOString(), updated_at: new Date(now()).toISOString() };
      db.channels.push(record);
      return clone(record);
    },
    updateChannel: (code, doc) => {
      const key = String(code || '').toUpperCase();
      const index = db.channels.findIndex((item) => item.code === key);
      if (index < 0) return null;
      const next = { ...db.channels[index], ...clone(doc), code: key, updated_at: new Date(now()).toISOString() };
      db.channels[index] = next;
      return clone(next);
    },
    /* 宣传任务 */
    listTasks: () => list('tasks'),
    getTask: (id) => get('tasks', id),
    createTask: (doc) => insert('tasks', doc, 'task'),
    updateTask: (id, doc) => update('tasks', id, doc),
    /* 点评 */
    listComments: ({ targetType = '', targetId = '' } = {}) => clone(db.comments.filter((item) => (
      (!targetType || item.target_type === targetType) && (!targetId || String(item.target_id) === String(targetId))
    ))),
    addComment: (doc) => insert('comments', { ...doc, created_at: new Date(now()).toISOString() }, 'mc'),
    /* 评分与阈值配置 */
    getScoringConfig: () => clone(db.scoringConfig),
    setScoringConfig: (config) => {
      db.scoringConfig = clone(config);
      return clone(db.scoringConfig);
    },
    /* 热点（可选） */
    listHotspots: () => list('hotspots'),
    createHotspot: (doc) => insert('hotspots', doc, 'mh'),
    /* 导出全量原始数据（不含内部函数） */
    exportRaw: () => clone({
      topics: db.topics, benchmarks: db.benchmarks, templates: db.templates, tasks: db.tasks,
      comments: db.comments, channels: db.channels, knowledge: db.knowledge
    }),
    remove
  };
}

/**
 * 持久化适配器未就绪/配置缺失时的失败关闭占位 store：
 * 仅营销接口返回 503，不影响经营中枢其他模块；绝不静默回退到内存（避免生产重启丢数据）。
 */
export function createUnavailableMarketingStore(cause = null) {
  const message = cause?.code === 'NOT_CONFIGURED'
    ? '营销数据持久化服务尚未配置，请联系运维'
    : '营销数据持久化服务暂不可用，请稍后再试';
  const deny = async () => { throw new StoreError(cause?.code === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'UPSTREAM_UNAVAILABLE', message, 503); };
  const methods = [
    'listTopics', 'getTopic', 'findTopicByPlatformItem', 'createTopic', 'updateTopic', 'setTopicShare', 'saveBreakdownTemplate',
    'listBenchmarks', 'getBenchmark', 'createBenchmark', 'updateBenchmark',
    'listTemplates', 'getTemplate', 'createTemplate', 'updateTemplate',
    'listKnowledge', 'getKnowledge', 'createKnowledge', 'updateKnowledge',
    'listChannels', 'getChannel', 'createChannel', 'updateChannel',
    'listTasks', 'getTask', 'createTask', 'updateTask',
    'listComments', 'addComment', 'getScoringConfig', 'setScoringConfig',
    'listHotspots', 'createHotspot', 'exportRaw', 'remove'
  ];
  const store = { mode: 'unavailable', newId: (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}` };
  for (const name of methods) store[name] = deny;
  return store;
}
