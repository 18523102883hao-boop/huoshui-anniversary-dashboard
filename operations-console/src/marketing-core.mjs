import { StoreError } from './store-utils.mjs';
import { normalizePhone } from './auth-core.mjs';
import { validateTitle, validateDetail, validateDueDate, validateVisibility, validateManagerSubmitPayload, validateReviewTaskPayload } from './tasks-core.mjs';

/**
 * 营销增长中心（S7 · P1 MVP）纯业务逻辑：
 * 低粉高赞硬门禁、六维评分、行级切片、表单校验与导出序列化。
 * 红线：缺粉丝数 / 约数粉丝永远不判为「已核实低粉高赞」，只进入待核；
 * 低粉判定只认 fans_status='verified' + 阈值全部命中。
 */

export const BUSINESS_LINES = Object.freeze(['huiji', 'yongxun', 'general']);
export const BUSINESS_LINE_LABELS = Object.freeze({ huiji: '会籍部', yongxun: '泳训部', general: '通用' });
export const TOPIC_SOURCE_TYPES = Object.freeze(['manual', 'hotspot', 'collection', 'benchmark', 'customer_question']);
export const TOPIC_STATUSES = Object.freeze(['idea', 'selected', 'scripting', 'reviewing', 'publishing', 'published', 'archived']);
export const TOPIC_STATUS_LABELS = Object.freeze({
  idea: '灵感', selected: '已选题', scripting: '写脚本中', reviewing: '审核中', publishing: '准备发布', published: '已发布', archived: '已归档'
});
export const PLATFORMS = Object.freeze(['douyin', 'xhs', 'pyq', 'shipinhao', 'other']);
export const PLATFORM_LABELS = Object.freeze({ douyin: '抖音', xhs: '小红书', pyq: '朋友圈', shipinhao: '视频号', other: '其他' });
export const BENCHMARK_SOURCES = Object.freeze(['manual', 'official_cli', 'meabot', 'redfox']);
export const TEMPLATE_PLATFORMS = Object.freeze(['douyin', 'xhs', 'pyq', 'shipinhao']);
export const TEMPLATE_FORMATS = Object.freeze(['口播', '分镜', '图文', '朋友圈']);
export const KNOWLEDGE_CATEGORIES = Object.freeze(['产品', '课程', '价格', '水质', '师资', '常见问题', '合规词', '四赛道']);
export const COMMENT_TARGET_TYPES = Object.freeze(['topic', 'task', 'template', 'benchmark']);
export const SCORE_DIMENSIONS = Object.freeze([
  { key: 'replicability', label: '普通员工可复制性', weight: 25 },
  { key: 'businessRelevance', label: '28度业务关联度', weight: 25 },
  { key: 'leadValue', label: '潜在获客价值', weight: 20 },
  { key: 'contentPerformance', label: '内容表现', weight: 15 },
  { key: 'productionEase', label: '制作便利性', weight: 10 },
  { key: 'timeliness', label: '时效性', weight: 5 }
]);
export const DEFAULT_WEIGHTS = Object.freeze({ replicability: 25, businessRelevance: 25, leadValue: 20, contentPerformance: 15, productionEase: 10, timeliness: 5 });
export const DEFAULT_THRESHOLDS = Object.freeze({ fansMax: 10000, fansPreferredMax: 3000, likesMin: 500, withinDays: 30 });
export const WEIGHT_LABEL = '圆桌权重·待与原ICE口径对齐';

export const LOW_FAN_LABELS = Object.freeze({
  low_fan_verified: '已核实低粉高赞',
  pending_verify: '优秀内容候选·粉丝待核',
  not_qualified: '未达低粉门槛'
});

function invalid(message, field = '') {
  return new StoreError('INVALID_INPUT', message, 400, field);
}

function asString(value, max, field, { required = false, label = '' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw invalid(`请填写${label || field}`, field);
    return '';
  }
  if (typeof value !== 'string') throw invalid(`${label || field}格式无效`, field);
  const text = value.trim();
  if (required && !text) throw invalid(`请填写${label || field}`, field);
  if (text.length > max) throw invalid(`${label || field}不能超过 ${max} 字`, field);
  return text;
}

export function isValidHttpUrl(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateOptionalUrl(value, field, label) {
  const text = asString(value, 500, field, { label });
  if (text && !isValidHttpUrl(text)) throw invalid(`${label}须为有效的 http(s) 链接`, field);
  return text;
}

function validateIsoTime(value, field, { fallback = null } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const time = Date.parse(String(value));
  if (!Number.isFinite(time)) throw invalid('时间格式无效', field);
  return new Date(time).toISOString();
}

function validateDateOnly(value, field) {
  if (value === undefined || value === null || String(value).trim() === '') return '';
  const text = String(value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) throw invalid('日期格式须为 YYYY-MM-DD', field);
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
    throw invalid('不是有效日期', field);
  }
  return text;
}

function shanghaiToday(nowMs) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(nowMs));
}

function daysBetween(dateText, todayText) {
  const [y1, m1, d1] = dateText.split('-').map(Number);
  const [y2, m2, d2] = todayText.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

/* ------------------------------ 粉丝 / 点赞解析与门禁 ------------------------------ */

/** 解析粉丝数字段：只有纯精确数字才是 precise；缺失/约数/区间/万+/单位一律不算精确 */
export function parseFansCount(raw) {
  if (raw === null || raw === undefined) return { kind: 'missing' };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { kind: 'invalid' };
    return Number.isInteger(raw) ? { kind: 'precise', value: raw } : { kind: 'approximate', raw: String(raw), estimate: Math.floor(raw) };
  }
  if (typeof raw !== 'string') return { kind: 'invalid' };
  const text = raw.trim();
  if (!text || ['未知', '不详', '待核', '无', '-', '—', '?', '？'].includes(text)) return { kind: 'missing' };
  const compact = text.replace(/[,\s，]/g, '');
  if (/^\d{1,12}$/.test(compact)) return { kind: 'precise', value: Number(compact) };
  const estimate = parseApproxNumber(compact);
  return { kind: 'approximate', raw: text, ...(estimate === null ? {} : { estimate }) };
}

function parseApproxNumber(text) {
  const cleaned = String(text).replace(/,/g, '');
  const range = /^(\d+(?:\.\d+)?)\s*[-~至到]\s*(\d+(?:\.\d+)?)\s*([万wW千kK]?)$/.exec(cleaned);
  if (range) {
    const unit = unitMultiplier(range[3]);
    return Math.floor(Number(range[1]) * unit);
  }
  const match = /(?:约|近|大约|超|超过|大于|>)?\s*(\d+(?:\.\d+)?)\s*([万wW千kK]?)\+?\s*(?:左右|上下|以上|以内)?/.exec(cleaned);
  if (!match) return null;
  return Math.floor(Number(match[1]) * unitMultiplier(match[2]));
}

function unitMultiplier(unit) {
  if (unit === '万' || unit === 'w' || unit === 'W') return 10000;
  if (unit === '千' || unit === 'k' || unit === 'K') return 1000;
  return 1;
}

/** 解析点赞数：只有精确非负整数才可命中点赞门槛，约数/缺失进入待核 */
export function parseLikesCount(raw) {
  if (raw === null || raw === undefined) return { kind: 'missing' };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { kind: 'invalid' };
    return Number.isInteger(raw) ? { kind: 'precise', value: raw } : { kind: 'approximate', raw: String(raw), estimate: Math.floor(raw) };
  }
  if (typeof raw !== 'string') return { kind: 'invalid' };
  const text = raw.trim();
  if (!text || ['未知', '不详', '待核', '无', '-', '—'].includes(text)) return { kind: 'missing' };
  const compact = text.replace(/[,\s，]/g, '').replace(/赞$/, '');
  if (/^\d{1,12}$/.test(compact)) return { kind: 'precise', value: Number(compact) };
  const estimate = parseApproxNumber(compact);
  return { kind: 'approximate', raw: text, ...(estimate === null ? {} : { estimate }) };
}

/**
 * 低粉高赞硬门禁（默认：粉丝<10000 优先<3000、点赞≥500、近30天）：
 * - 粉丝缺失 → fans_status='missing' + low_fan_status='pending_verify'（优秀内容候选·粉丝待核）
 * - 粉丝约数/区间/单位 → fans_status='pending_verify' + low_fan_status='pending_verify'
 * - 只有精确粉丝数且粉丝<fansMax、点赞≥likesMin、发布日期在 withinDays 内 → low_fan_verified
 * - 零粉：按绝对门槛（点赞≥likesMin）入选，但 ratio 置空（不做除法）
 */
export function evaluateLowFan(input = {}, scoringConfig, nowMs = Date.now()) {
  const thresholds = scoringConfig?.thresholds || DEFAULT_THRESHOLDS;
  const fans = parseFansCount(input.authorFans ?? input.author_fans);
  const likes = parseLikesCount(input.likes);
  const publishDate = String(input.publishDate ?? input.publish_date ?? '').trim();
  const today = shanghaiToday(nowMs);
  const daysSincePublish = /^\d{4}-\d{2}-\d{2}$/.test(publishDate) ? daysBetween(publishDate, today) : null;
  const base = {
    fans_status: 'missing',
    low_fan_status: 'pending_verify',
    low_fan_verified: false,
    low_fan_label: LOW_FAN_LABELS.pending_verify,
    low_fan_reasons: [],
    low_fan_ratio: null,
    is_preferred: false,
    is_zero_fans: false,
    fans_value: null,
    likes_value: likes.kind === 'precise' ? likes.value : null,
    days_since_publish: daysSincePublish,
    thresholds: { ...thresholds }
  };

  if (fans.kind === 'precise') {
    base.fans_value = fans.value;
    base.is_zero_fans = fans.value === 0;
  }

  if (fans.kind === 'missing' || fans.kind === 'invalid') {
    return { ...base, fans_status: 'missing', low_fan_status: 'pending_verify', low_fan_label: LOW_FAN_LABELS.pending_verify, low_fan_reasons: ['missing_fans'] };
  }
  if (fans.kind === 'approximate') {
    return { ...base, fans_status: 'pending_verify', low_fan_status: 'pending_verify', low_fan_label: LOW_FAN_LABELS.pending_verify, low_fan_reasons: ['approximate_fans'] };
  }

  const fansVerified = { ...base, fans_status: 'verified' };
  const disqualified = [];
  if (fans.value >= thresholds.fansMax) disqualified.push('fans_above_max');
  if (likes.kind === 'precise' && likes.value < thresholds.likesMin) disqualified.push('likes_below_min');
  if (daysSincePublish !== null && daysSincePublish > thresholds.withinDays) disqualified.push('outside_window');
  if (disqualified.length) {
    return {
      ...fansVerified,
      low_fan_status: 'not_qualified',
      low_fan_verified: false,
      low_fan_label: '未达低粉门槛',
      low_fan_reasons: disqualified,
      low_fan_ratio: fans.value === 0 ? null : Math.round((likes.kind === 'precise' ? likes.value : 0) / fans.value * 10000) / 10000
    };
  }
  if (likes.kind === 'missing' || likes.kind === 'invalid') {
    return { ...fansVerified, low_fan_status: 'pending_verify', low_fan_verified: false, low_fan_label: '优秀内容候选·点赞待核', low_fan_reasons: ['missing_likes'] };
  }
  if (likes.kind === 'approximate') {
    return { ...fansVerified, low_fan_status: 'pending_verify', low_fan_verified: false, low_fan_label: '优秀内容候选·点赞待核', low_fan_reasons: ['approximate_likes'] };
  }
  if (!publishDate) {
    return { ...fansVerified, low_fan_status: 'pending_verify', low_fan_verified: false, low_fan_label: '优秀内容候选·日期待核', low_fan_reasons: ['missing_publish_date'] };
  }
  if (daysSincePublish === null) {
    return { ...fansVerified, low_fan_status: 'pending_verify', low_fan_verified: false, low_fan_label: '优秀内容候选·日期待核', low_fan_reasons: ['invalid_publish_date'] };
  }
  const ratio = fans.value === 0 ? null : Math.round((likes.value / fans.value) * 10000) / 10000;
  return {
    ...fansVerified,
    low_fan_status: 'low_fan_verified',
    low_fan_verified: true,
    low_fan_label: LOW_FAN_LABELS.low_fan_verified,
    low_fan_reasons: [],
    low_fan_ratio: ratio,
    is_preferred: fans.value < thresholds.fansPreferredMax
  };
}

/**
 * 批量筛选模拟（用于 9→8→3 验收与人工样本预检）：
 * total → hardGatePassed（点赞≥likesMin 且发布时间在窗口内）→ lowFanVerified（粉丝核实且<fansMax）。
 * 缺粉丝/约数粉丝样本只进入 pendingVerify，永不计入 lowFanVerified；同平台 item id 去重。
 */
export function screenSamples(samples, scoringConfig, nowMs = Date.now()) {
  const list = Array.isArray(samples) ? samples : [];
  const thresholds = scoringConfig?.thresholds || DEFAULT_THRESHOLDS;
  const seen = new Map();
  const items = [];
  let duplicates = 0;
  let pendingVerify = 0;
  let notQualified = 0;
  let lowFanVerified = 0;
  let preferred = 0;
  let hardGatePassed = 0;
  list.forEach((sample, index) => {
    const gate = evaluateLowFan(sample, scoringConfig, nowMs);
    const likesOk = gate.likes_value !== null && gate.likes_value >= thresholds.likesMin;
    const recentOk = gate.days_since_publish !== null && gate.days_since_publish <= thresholds.withinDays;
    const hardOk = likesOk && recentOk;
    const platform = String(sample?.platform || '').trim().toLowerCase();
    const itemId = String(sample?.platform_item_id ?? sample?.platformItemId ?? sample?.item_id ?? '').trim();
    const dedupeKey = platform && itemId ? `${platform}:${itemId}` : '';
    let duplicateOf = null;
    if (dedupeKey && seen.has(dedupeKey)) {
      duplicateOf = seen.get(dedupeKey);
      duplicates += 1;
    } else if (dedupeKey) {
      seen.set(dedupeKey, index);
    }
    const duplicate = duplicateOf !== null;
    if (hardOk && !duplicate) hardGatePassed += 1;
    if (!duplicate) {
      if (gate.low_fan_status === 'low_fan_verified') { lowFanVerified += 1; if (gate.is_preferred) preferred += 1; }
      else if (gate.low_fan_status === 'pending_verify') pendingVerify += 1;
      else notQualified += 1;
    }
    items.push({ index, dedupeKey, duplicate, duplicateOf, hardGatePassed: hardOk, ...gate });
  });
  return {
    total: list.length,
    hardGatePassed,
    lowFanVerified,
    preferred,
    pendingVerify,
    notQualified,
    duplicates,
    thresholds: { ...thresholds },
    items
  };
}

/* ------------------------------ 评分配置与六维评分 ------------------------------ */

export function defaultScoringConfig(nowIso = new Date().toISOString()) {
  return {
    thresholds: { ...DEFAULT_THRESHOLDS },
    weights: { ...DEFAULT_WEIGHTS },
    weightLabel: WEIGHT_LABEL,
    dimensions: SCORE_DIMENSIONS.map((d) => ({ ...d })),
    updatedAt: nowIso,
    updatedBy: 'seed'
  };
}

/** 校验并合并评分配置（管理员可配：低粉阈值 + 六维权重，权重合计必须=100） */
export function validateScoringConfig(payload, current = null, actor = null, nowMs = Date.now()) {
  const base = current || defaultScoringConfig();
  const body = payload && typeof payload === 'object' ? payload : {};
  const thresholds = { ...(base.thresholds || DEFAULT_THRESHOLDS) };
  if (body.thresholds !== undefined) {
    if (!body.thresholds || typeof body.thresholds !== 'object' || Array.isArray(body.thresholds)) throw invalid('阈值配置格式无效', 'thresholds');
    for (const key of ['fansMax', 'fansPreferredMax', 'likesMin', 'withinDays']) {
      if (body.thresholds[key] === undefined) continue;
      const num = Number(body.thresholds[key]);
      if (!Number.isInteger(num) || num < 0) throw invalid('阈值须为非负整数', `thresholds.${key}`);
      if (key === 'fansMax' && num < 1) throw invalid('粉丝上限阈值须大于 0', 'thresholds.fansMax');
      if (key === 'withinDays' && (num < 1 || num > 365)) throw invalid('时间窗口须为 1–365 天', 'thresholds.withinDays');
      thresholds[key] = num;
    }
    if (thresholds.fansPreferredMax > thresholds.fansMax) throw invalid('优先粉丝阈值不能大于粉丝上限阈值', 'thresholds.fansPreferredMax');
  }
  const weights = { ...(base.weights || DEFAULT_WEIGHTS) };
  if (body.weights !== undefined) {
    if (!body.weights || typeof body.weights !== 'object' || Array.isArray(body.weights)) throw invalid('权重配置格式无效', 'weights');
    for (const dimension of SCORE_DIMENSIONS) {
      const key = dimension.key;
      if (body.weights[key] === undefined) continue;
      const num = Number(body.weights[key]);
      if (!Number.isFinite(num) || num < 0 || num > 100) throw invalid(`「${dimension.label}」权重须为 0–100 的数字`, `weights.${key}`);
      weights[key] = num;
    }
  }
  const totalWeight = Object.values(weights).reduce((sum, n) => sum + Number(n || 0), 0);
  if (Math.abs(totalWeight - 100) > 0.01) throw invalid('六维权重合计必须为 100', 'weights');
  const weightLabel = body.weightLabel !== undefined
    ? asString(body.weightLabel, 80, 'weightLabel', { label: '权重口径说明' }) || WEIGHT_LABEL
    : (base.weightLabel || WEIGHT_LABEL);
  return {
    thresholds,
    weights,
    weightLabel,
    dimensions: SCORE_DIMENSIONS.map((d) => ({ ...d, weight: weights[d.key] })),
    updatedAt: new Date(nowMs).toISOString(),
    updatedBy: String(actor?.id || base.updatedBy || 'admin')
  };
}

/** 按当前权重计算六维加权得分（各维 0–100 分，加权总分 0–100） */
export function computeScoreBreakdown(scoresInput, scoringConfig) {
  if (scoresInput === undefined || scoresInput === null) return { total: 0, breakdown: null };
  if (typeof scoresInput !== 'object' || Array.isArray(scoresInput)) throw invalid('评分格式无效', 'scores');
  const config = scoringConfig || defaultScoringConfig();
  const weights = config.weights || DEFAULT_WEIGHTS;
  const scores = {};
  const weighted = {};
  let total = 0;
  let hasAny = false;
  for (const dimension of SCORE_DIMENSIONS) {
    const raw = scoresInput[dimension.key];
    if (raw === undefined || raw === null || raw === '') { scores[dimension.key] = 0; weighted[dimension.key] = 0; continue; }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > 100) throw invalid(`「${dimension.label}」评分须为 0–100`, `scores.${dimension.key}`);
    scores[dimension.key] = num;
    hasAny = true;
    const value = Math.round((num * Number(weights[dimension.key] || 0)) / 100 * 100) / 100;
    weighted[dimension.key] = value;
    total += value;
  }
  if (!hasAny) return { total: 0, breakdown: null };
  total = Math.round(total * 100) / 100;
  return {
    total,
    breakdown: {
      scores,
      weights: { ...weights },
      weighted,
      total,
      weightLabel: config.weightLabel || WEIGHT_LABEL,
      dimensions: SCORE_DIMENSIONS.map((d) => ({ key: d.key, label: d.label, weight: Number(weights[d.key] || 0), score: scores[d.key], weighted: weighted[d.key] }))
    }
  };
}

/* ------------------------------ 行级切片 ------------------------------ */

export const TOPIC_VISIBILITIES = Object.freeze(['private', 'team']);
export const VISIBILITY_LABELS = Object.freeze({ private: '私有', team: '团队选题' });

/** 是否总监/张浩口径（admin 可查看并拆解全部私有收藏与拆解） */
export function isMarketingAdmin(actor) {
  return Boolean(actor) && (actor.isAdmin === true || actor.role === 'admin');
}

/** 内容归属人：优先 owner_id，兼容旧数据的 created_by / captured_by */
export function marketingItemOwnerId(item) {
  return String(item?.owner_id || item?.created_by || item?.captured_by || '').trim();
}

export function isMarketingItemOwner(actor, item) {
  const owner = marketingItemOwnerId(item);
  return Boolean(actor?.id && owner && String(actor.id) === owner);
}

export function isPrivateMarketingItem(item) {
  return item?.visibility === 'private';
}

/**
 * 解析 AI 拆解手机号白名单（MARKETING_AI_PHONES）：仅来自部署环境配置，绝不在代码里硬编码真实手机号。
 * 空值返回空集合（失败关闭：未配置时任何人不可使用 AI 拆解）。
 */
export function parseMarketingAiPhones(raw) {
  const phones = new Set();
  const items = raw instanceof Set ? [...raw] : (Array.isArray(raw) ? raw : String(raw ?? '').split(','));
  for (const item of items) {
    const phone = normalizePhone(item);
    if (phone && /^\d{6,15}$/.test(phone)) phones.add(phone);
  }
  return phones;
}

/** AI 拆解与脚本生成仅对白名单账号开放（张浩/傅岩珂/冯迪/冉梦婷/湛娟，可配置）；教练一律不可用 */
export function canUseMarketingAiBreakdown(actor, aiPhones = null) {
  if (!actor || actor.role === 'coach') return false;
  if (!['admin', 'manager', 'marketing'].includes(actor.role)) return false;
  const allowed = aiPhones instanceof Set ? aiPhones : parseMarketingAiPhones(aiPhones);
  if (!allowed.size) return false;
  const phone = normalizePhone(actor.phone || '');
  return Boolean(phone && allowed.has(phone));
}

/**
 * 服务端行级切片：
 * - 总监（张浩）全量（含全部私有收藏与拆解）；
 * - 私有内容仅归属人本人可见（即使经理/市场部同事也不可越权查看他人私有收藏）；
 * - 团队选题/公共库：市场部同事全量；经理仅本部门 + 通用；教练无权。
 */
export function canActorViewMarketingItem(actor, item, field = 'business_line') {
  if (!actor) return false;
  if (isMarketingAdmin(actor)) return true;
  if (isPrivateMarketingItem(item)) return isMarketingItemOwner(actor, item);
  if (actor.role === 'marketing') return true;
  if (actor.role === 'manager' || actor.isManager === true) {
    const itemDept = String(item?.[field] || 'general');
    const actorDept = String(actor.department || 'general');
    return itemDept === 'general' || itemDept === actorDept;
  }
  return false;
}

export function sliceMarketingItems(actor, items, field = 'business_line') {
  return (items || []).filter((item) => canActorViewMarketingItem(actor, item, field));
}

/** 从 AI 拆解模板的 source_asset=`topic:<id>` 解析关联选题 id */
export function topicIdFromTemplate(template) {
  const asset = String(template?.source_asset || '');
  return asset.startsWith('topic:') ? asset.slice('topic:'.length) : '';
}

export function isAiBreakdownTemplate(template) {
  return String(template?.name || '').startsWith('AI拆解·') && Boolean(topicIdFromTemplate(template));
}

/**
 * 模板可见性：AI 拆解模板跟随关联选题的私有/团队状态；私有拆解仅归属人与张浩可见；
 * 团队拆解与普通模板沿用业务线行级切片（市场部全量、经理本部门+通用）。
 */
export function canActorViewTemplate(actor, template, linkedTopic = null) {
  if (!actor || !template) return false;
  if (isMarketingAdmin(actor)) return true;
  const topicPrivate = linkedTopic ? isPrivateMarketingItem(linkedTopic) : false;
  if (isPrivateMarketingItem(template) || topicPrivate) {
    return isMarketingItemOwner(actor, template) || (linkedTopic ? isMarketingItemOwner(actor, linkedTopic) : false);
  }
  if (actor.role === 'marketing') return true;
  if (actor.role === 'manager' || actor.isManager === true) {
    const itemDept = String(template.business_line || 'general');
    const actorDept = String(actor.department || 'general');
    return itemDept === 'general' || itemDept === actorDept;
  }
  return false;
}

export function sliceMarketingTemplates(actor, templates, allTopics = []) {
  const byId = allTopics instanceof Map
    ? allTopics
    : new Map((Array.isArray(allTopics) ? allTopics : []).map((topic) => [String(topic.id), topic]));
  return (templates || []).filter((template) => {
    const topicId = topicIdFromTemplate(template);
    const linked = topicId ? (byId.get(String(topicId)) || null) : null;
    return canActorViewTemplate(actor, template, linked);
  });
}

/** 主动分享/收回：仅归属人本人或张浩（admin）可操作 */
export function canActorManageTopicShare(actor, topic) {
  return Boolean(actor && topic) && (isMarketingAdmin(actor) || isMarketingItemOwner(actor, topic));
}

/** 给前端的安全 DTO 补充：可见范围、归属标识与操作能力（不改变持久化字段） */
export function decorateTopicForActor(actor, topic) {
  if (!topic) return topic;
  const ownerId = marketingItemOwnerId(topic);
  const ownerName = ownerId
    ? (String(topic.created_by || '') === ownerId ? (topic.created_by_name || '')
      : String(topic.captured_by || '') === ownerId ? (topic.captured_by_name || '') : (topic.created_by_name || topic.captured_by_name || ''))
    : '';
  const visibility = isPrivateMarketingItem(topic) ? 'private' : 'team';
  return {
    ...topic,
    visibility,
    owner_id: ownerId,
    owner_name: ownerName,
    is_owner: isMarketingItemOwner(actor, topic),
    can_share: canActorManageTopicShare(actor, topic),
    visibility_label: visibility === 'private' ? '私有 · 仅本人与张浩可见' : '团队选题'
  };
}

/* ------------------------------ 参考模板元数据脱敏（R5-01 / R5-03） ------------------------------ */

function marketingCollectionGet(collection, id) {
  const key = String(id ?? '');
  if (!key) return null;
  if (collection instanceof Map) return collection.get(key) || null;
  if (Array.isArray(collection)) return collection.find((item) => item && String(item.id) === key) || null;
  return null;
}

/* ------------------------------ 参考标题归一化（R8-02 / R9-01，JS 与 SQL 同口径） ------------------------------ */
/* ASCII 空白符集（b9421b5 规则）与完整 ECMAScript Unicode 空白符集（\s，兼容 13708b8 及历史生成器）：
 * 空格、制表、换行、回车、换页、垂直制表；以及 U+00A0 NBSP、U+1680 欧甘空格、U+2000–U+200A 各类空格、
 * U+2028/U+2029 行分隔符、U+202F 窄不换行空格、U+205F 中等数学空格、U+3000 全角空格、U+FEFF 零宽不换行空格。
 * 连续空白折叠为单空格并 trim 首尾。 */
const REFERENCE_TITLE_ASCII_WHITESPACE_RUN = /[ \t\r\n\f\v]+/g;
const REFERENCE_TITLE_ASCII_WHITESPACE_EDGE = /^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g;
const REFERENCE_TITLE_UNICODE_WHITESPACE_RUN = /\s+/g;
const REFERENCE_TITLE_UNICODE_WHITESPACE_EDGE = /^\s+|\s+$/g;

function trimReferenceTitle(value) {
  return String(value ?? '').replace(REFERENCE_TITLE_ASCII_WHITESPACE_EDGE, '');
}

function trimReferenceTitleUnicode(value) {
  return String(value ?? '').replace(REFERENCE_TITLE_UNICODE_WHITESPACE_EDGE, '');
}

/** 生成侧与脱敏匹配共用的参考标题归一化：完整 ECMAScript Unicode 空白折叠为单空格并 trim */
export function normalizeReferenceTitle(value) {
  return String(value ?? '').replace(REFERENCE_TITLE_UNICODE_WHITESPACE_RUN, ' ').trim();
}

/** 读取拆解模板 structure.meta 中记录的参考模板元数据（兼容旧版记录） */
export function templateReferenceMeta(template) {
  const structure = template?.structure;
  const meta = structure && typeof structure === 'object' && !Array.isArray(structure) ? structure.meta : null;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { id: '', name: '' };
  return {
    id: String(meta.referenceTemplateId ?? '').trim(),
    name: trimReferenceTitle(meta.referenceTemplateName ?? '')
  };
}

const REFERENCE_ANNOTATION_PREFIX = '(?:[ \\t]*>[ \\t]*)*(?:[-*+][ \\t]+)?参考模板[：:][ \\t]*';
const REFERENCE_ANNOTATION_LINE = /^(?:[ \t]*>[ \t]*)*(?:[-*+][ \t]+)?参考模板[：:]/;
const REFERENCE_ANNOTATION_SUFFIX = '[｜|·•—–\\-,，;；:：/（(【\\[!！?？。.]';

function escapeRegExpLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function referenceAnnotationNamePattern(name) {
  return String(name).split(/\r\n|\r|\n/).map(escapeRegExpLiteral).join('(?:\\r\\n|\\r|\\n)');
}

/** R8-02 / R9-01：每项候选名称同时生成原始标题（兼容正文 LF/CRLF 换行）、ASCII 空白归一化标题（b9421b5）
 *  与完整 ECMAScript Unicode 空白归一化标题（13708b8 及历史生成器），去重后按从长到短匹配，与 SQL 候选集合一致 */
function referenceAnnotationTitleCandidates(referenceNames) {
  const inputs = (Array.isArray(referenceNames) ? referenceNames : [referenceNames])
    .map(trimReferenceTitle)
    .filter(Boolean);
  const candidates = [];
  const seen = new Set();
  const add = (title) => {
    if (!title || seen.has(title)) return;
    seen.add(title);
    candidates.push(title);
  };
  for (const name of inputs) {
    add(name);
    add(trimReferenceTitle(name.replace(REFERENCE_TITLE_ASCII_WHITESPACE_RUN, ' ')));
    add(normalizeReferenceTitle(name));
  }
  return candidates.sort((a, b) => b.length - a.length);
}

/** R7-01 / R8-02：按候选参考标题精确移除整条标注（支持多行、LF/CRLF、正则元字符与尾部标注后缀） */
function stripKnownReferenceAnnotation(bodyMd, names) {
  if (typeof bodyMd !== 'string' || !bodyMd) return bodyMd;
  let result = bodyMd;
  for (const name of names) {
    const pattern = new RegExp(
      `^${REFERENCE_ANNOTATION_PREFIX}${referenceAnnotationNamePattern(name)}`
        + `(?=[ \\t]*(?:$|\\r|\\n|${REFERENCE_ANNOTATION_SUFFIX}))[^\\r\\n]*(?:\\r\\n|\\r|\\n|$)`,
      'gm'
    );
    result = result.replace(pattern, '');
  }
  return result;
}

function isReferenceAnnotationBoundary(trimmedLine) {
  if (!trimmedLine) return true;
  if (/^#{1,6}(?:\s|$)/.test(trimmedLine)) return true;
  if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmedLine)) return true;
  if (/^(?:-{3,}|\*{3,}|_{3,}|={3,})$/.test(trimmedLine)) return true;
  if (/^(?:```|~~~)/.test(trimmedLine)) return true;
  if (trimmedLine.startsWith('|') || trimmedLine.startsWith('>')) return true;
  return REFERENCE_ANNOTATION_LINE.test(trimmedLine);
}

/** R7-01 兜底：未知/已变更标题的历史落库文本，剥离标注行及其续行直到空行、标题、列表/分节边界或文末 */
function stripFallbackReferenceAnnotation(bodyMd) {
  if (typeof bodyMd !== 'string' || !bodyMd) return bodyMd;
  const kept = [];
  let skipping = false;
  for (const rawLine of bodyMd.split('\n')) {
    // R8-01：判断空行/边界前先剥离行尾 \r，确保 CRLF 空行与 LF 空行行为一致
    // R9-01：与 SQL 兜底 btrim 对齐完整 ECMAScript Unicode 空白符集（含 U+3000/U+00A0 视觉空行）
    const trimmed = trimReferenceTitleUnicode(rawLine);
    if (skipping) {
      if (!isReferenceAnnotationBoundary(trimmed)) continue;
      skipping = false;
    }
    if (REFERENCE_ANNOTATION_LINE.test(trimmed)) {
      skipping = true;
      continue;
    }
    kept.push(rawLine);
  }
  return kept.join('\n');
}

/**
 * R7-01 / R8-02：清洗 body_md 中的参考模板标题标注行（`> 参考模板：…`）。
 * referenceNames 可为单个标题或候选标题数组；每个标题同时尝试原始形式与归一化单行形式。
 * 精确命中时仅删除该标注行及其换行符，不进入未知标题多行跳过逻辑，完整保留紧邻正文。
 */
export function stripTemplateReferenceAnnotation(bodyMd, referenceNames = '') {
  if (typeof bodyMd !== 'string' || !bodyMd) return bodyMd;
  const candidates = referenceAnnotationTitleCandidates(referenceNames);
  return stripFallbackReferenceAnnotation(candidates.length ? stripKnownReferenceAnnotation(bodyMd, candidates) : bodyMd);
}

/** 从参考上下文（{ referenceTemplate, referenceTopic } 或 { templates, topics }）解析参考模板当前标题 */
function referenceTemplateTitleFromContext(template, referenceContext) {
  const meta = templateReferenceMeta(template);
  if (!meta.id || !referenceContext || typeof referenceContext !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(referenceContext, 'referenceTemplate')) {
    return trimReferenceTitle(referenceContext.referenceTemplate?.name ?? '');
  }
  if (referenceContext.templates) {
    return trimReferenceTitle(marketingCollectionGet(referenceContext.templates, meta.id)?.name ?? '');
  }
  return '';
}

/** R8-02：模板精确匹配候选 = meta 记录标题 + 参考模板当前数据库标题（均可解析为原始与归一化单行形式） */
function templateReferenceTitleCandidates(template, referenceContext = null) {
  const meta = templateReferenceMeta(template);
  return [meta.name, referenceTemplateTitleFromContext(template, referenceContext)];
}

/** 返回剥离 structure.meta.referenceTemplateId/referenceTemplateName 与正文参考标注的模板副本（不修改入参） */
export function stripTemplateReference(template, referenceContext = null) {
  if (!template || typeof template !== 'object') return template;
  const next = { ...template };
  if (template.structure && typeof template.structure === 'object' && !Array.isArray(template.structure)) {
    const cloned = JSON.parse(JSON.stringify(template.structure));
    if (cloned.meta && typeof cloned.meta === 'object' && !Array.isArray(cloned.meta)) {
      delete cloned.meta.referenceTemplateId;
      delete cloned.meta.referenceTemplateName;
    }
    next.structure = cloned;
  }
  if (typeof template.body_md === 'string') {
    next.body_md = stripTemplateReferenceAnnotation(template.body_md, templateReferenceTitleCandidates(template, referenceContext));
  }
  return next;
}

/** 写入/分享到团队前的参考校验：参考模板本身及其关联选题（若 source_asset='topic:<id>'）必须仍为 team 可见 */
export function isTemplateReferenceTeamValid(template, { templates = [], topics = [] } = {}) {
  const meta = templateReferenceMeta(template);
  if (!meta.id) return !meta.name;
  const reference = marketingCollectionGet(templates, meta.id);
  if (!reference || isPrivateMarketingItem(reference)) return false;
  const asset = String(reference.source_asset || '');
  if (!asset.startsWith('topic:')) return true;
  const linkedTopic = marketingCollectionGet(topics, asset.slice('topic:'.length));
  return Boolean(linkedTopic) && !isPrivateMarketingItem(linkedTopic);
}

/**
 * 按当前读者权限判定模板记录的参考模板是否可见：参考模板对读者不可见（私有或关联选题已私有且读者非归属人/admin）时为 false。
 * context 可传 { templates, topics }（Map 或数组）或已解析的 { referenceTemplate, referenceTopic }。
 */
export function isTemplateReferenceVisibleToActor(actor, template, context = {}) {
  const meta = templateReferenceMeta(template);
  if (!meta.id) return !meta.name;
  let reference = null;
  if (context && Object.prototype.hasOwnProperty.call(context, 'referenceTemplate')) {
    reference = context.referenceTemplate || null;
  } else if (context && context.templates) {
    reference = marketingCollectionGet(context.templates, meta.id);
  }
  if (!reference) return false;
  const linkedId = topicIdFromTemplate(reference);
  let linkedTopic = null;
  if (linkedId) {
    if (context && Object.prototype.hasOwnProperty.call(context, 'referenceTopic')) {
      linkedTopic = context.referenceTopic || null;
    } else if (context && context.topics) {
      linkedTopic = marketingCollectionGet(context.topics, linkedId);
    }
  }
  return canActorViewTemplate(actor, reference, linkedTopic);
}

/**
 * R6-02：模板更新合并阶段保护隐藏参考信息（编辑者对既有参考模板无查看权限时）。
 * - 既有 structure.meta 中隐藏的 referenceTemplateId / referenceTemplateName 原样保留，不被脱敏表单提交值抹掉；
 * - 提交正文与既有正文（或既有正文脱敏视图）归一化后一致时，视为仅改名/改标签等无关编辑，写回保留既有原始 body_md（含参考标注行）；
 * - 正文被实质修改时保留新正文，仅保留隐藏参考元数据。
 * 返回合并后的新载荷，不修改入参；编辑者响应仍由 decorateTemplateForActor 按读者权限清洗。
 */
export function preserveHiddenTemplateReference(validated, existing, actor, referenceContext = null) {
  if (!validated || !existing) return validated;
  const meta = templateReferenceMeta(existing);
  if (!meta.id && !meta.name) return validated;
  if (isTemplateReferenceVisibleToActor(actor, existing, referenceContext || {})) return validated;
  const existingStructure = existing.structure && typeof existing.structure === 'object' && !Array.isArray(existing.structure)
    ? existing.structure : null;
  const existingMeta = existingStructure?.meta && typeof existingStructure.meta === 'object' && !Array.isArray(existingStructure.meta)
    ? existingStructure.meta : null;
  const hiddenKeys = ['referenceTemplateId', 'referenceTemplateName']
    .filter((key) => existingMeta && Object.prototype.hasOwnProperty.call(existingMeta, key));
  const next = { ...validated };
  if (hiddenKeys.length) {
    const nextStructure = validated.structure && typeof validated.structure === 'object' && !Array.isArray(validated.structure)
      ? JSON.parse(JSON.stringify(validated.structure)) : {};
    const nextMeta = nextStructure.meta && typeof nextStructure.meta === 'object' && !Array.isArray(nextStructure.meta)
      ? nextStructure.meta : {};
    for (const key of hiddenKeys) nextMeta[key] = existingMeta[key];
    nextStructure.meta = nextMeta;
    next.structure = nextStructure;
  }
  if (typeof existing.body_md === 'string') {
    const normalizeBody = (text) => String(text ?? '').replace(/\r\n?/g, '\n').trim();
    const submittedBody = normalizeBody(validated.body_md);
    const existingBody = normalizeBody(existing.body_md);
    const sanitizedExistingBody = normalizeBody(stripTemplateReferenceAnnotation(
      existing.body_md, templateReferenceTitleCandidates(existing, referenceContext)
    ));
    if (submittedBody === existingBody || submittedBody === sanitizedExistingBody) {
      next.body_md = existing.body_md;
    }
  }
  return next;
}

export function decorateTemplateForActor(actor, template, linkedTopic = null, referenceContext = null) {
  if (!template) return template;
  const privateView = isPrivateMarketingItem(template) || Boolean(linkedTopic && isPrivateMarketingItem(linkedTopic));
  const meta = templateReferenceMeta(template);
  const hasReference = Boolean(meta.id || meta.name);
  const needsStrip = referenceContext
    ? hasReference && !isTemplateReferenceVisibleToActor(actor, template, referenceContext)
    : (!meta.id && Boolean(meta.name));
  const view = needsStrip ? stripTemplateReference(template, referenceContext) : template;
  return {
    ...view,
    visibility: privateView ? 'private' : 'team',
    owner_id: marketingItemOwnerId(template) || (linkedTopic ? marketingItemOwnerId(linkedTopic) : ''),
    is_private: privateView,
    visibility_label: privateView ? '私有 · 仅本人与张浩可见' : '团队可见'
  };
}

/* ------------------------------ 数据校验 ------------------------------ */

function normalizeMetricValue(raw, field, label) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) throw invalid(`${label}须为非负数字`, field);
    return Number.isInteger(raw) ? raw : Math.floor(raw);
  }
  if (typeof raw !== 'string') throw invalid(`${label}格式无效`, field);
  const text = raw.trim();
  if (!text) return null;
  const compact = text.replace(/[,\s，]/g, '');
  if (/^\d{1,12}$/.test(compact)) return Number(compact);
  if (/^\d{1,12}$/.test(compact.replace(/[+＋]$/, ''))) return Number(compact.replace(/[+＋]$/, ''));
  // 约数/区间原样保留，由门禁判待核
  if (text.length > 40) throw invalid(`${label}不能超过 40 字`, field);
  return text;
}

function normalizePlatform(value, fallback = 'douyin') {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (!PLATFORMS.includes(text)) throw invalid('平台仅支持 douyin / xhs / pyq / shipinhao / other', 'platform');
  return text;
}

function normalizeBusinessLine(value, fallback = 'general') {
  const text = String(value ?? '').trim();
  if (!text) return fallback;
  if (!BUSINESS_LINES.includes(text)) throw invalid('业务线仅支持 huiji / yongxun / general', 'business_line');
  return text;
}

function pickDefined(payload, existing, key, fallback) {
  if (payload && Object.prototype.hasOwnProperty.call(payload, key)) return payload[key];
  if (existing && Object.prototype.hasOwnProperty.call(existing, key)) return existing[key];
  return fallback;
}

const TOPIC_FIELDS = ['title', 'source_type', 'source_url', 'platform', 'platform_item_id', 'author_name', 'author_fans', 'likes', 'collects', 'comments_count', 'publish_date', 'captured_at', 'evidence_note', 'notes', 'business_line', 'status', 'scores'];

/** 校验选题入库（新建或 PATCH 合并后完整校验）；captured_by 永远由服务端 actor 注入 */
export function validateTopicPayload(payload, { existing = null, actor = null, nowMs = Date.now(), scoringConfig = null } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const title = asString(pickDefined(body, existing, 'title', ''), 160, 'title', { required: true, label: '选题标题' });
  const sourceType = String(pickDefined(body, existing, 'source_type', 'manual')).trim() || 'manual';
  if (!TOPIC_SOURCE_TYPES.includes(sourceType)) throw invalid('来源类型无效', 'source_type');
  const sourceUrl = validateOptionalUrl(pickDefined(body, existing, 'source_url', ''), 'source_url', '来源链接');
  const platform = normalizePlatform(pickDefined(body, existing, 'platform', 'douyin'), existing?.platform || 'douyin');
  const platformItemId = asString(pickDefined(body, existing, 'platform_item_id', ''), 120, 'platform_item_id', { label: '平台作品 ID' });
  const authorName = asString(pickDefined(body, existing, 'author_name', ''), 80, 'author_name', { label: '作者名称' });
  const authorFans = normalizeMetricValue(pickDefined(body, existing, 'author_fans', null), 'author_fans', '粉丝数');
  const likes = normalizeMetricValue(pickDefined(body, existing, 'likes', null), 'likes', '点赞数');
  const collects = normalizeMetricValue(pickDefined(body, existing, 'collects', null), 'collects', '收藏数');
  const commentsCount = normalizeMetricValue(pickDefined(body, existing, 'comments_count', null), 'comments_count', '评论数');
  const publishDate = validateDateOnly(pickDefined(body, existing, 'publish_date', ''), 'publish_date');
  const defaultCapturedAt = existing?.captured_at || new Date(nowMs).toISOString();
  const capturedAt = validateIsoTime(pickDefined(body, existing, 'captured_at', defaultCapturedAt), 'captured_at', { fallback: defaultCapturedAt });
  const evidenceNote = asString(pickDefined(body, existing, 'evidence_note', ''), 500, 'evidence_note', { label: '证据备注' });
  const notes = asString(pickDefined(body, existing, 'notes', ''), 2000, 'notes', { label: '拆解/改编要点' });
  const businessLine = normalizeBusinessLine(pickDefined(body, existing, 'business_line', 'general'), existing?.business_line || 'general');
  const status = String(pickDefined(body, existing, 'status', 'idea')).trim() || 'idea';
  if (!TOPIC_STATUSES.includes(status)) throw invalid('选题状态无效', 'status');
  const hasCounts = authorFans !== null || likes !== null || collects !== null || commentsCount !== null;
  if (hasCounts && !sourceUrl) throw invalid('填写作品计数时须提供来源链接（source_url）', 'source_url');
  if (['collection', 'benchmark'].includes(sourceType) && !sourceUrl) throw invalid('采集/对标选题须提供来源链接（source_url）', 'source_url');
  const scoresRaw = Object.prototype.hasOwnProperty.call(body, 'scores') ? body.scores : existing?.scores;
  const { total, breakdown } = computeScoreBreakdown(scoresRaw, scoringConfig);
  const capturedBy = String(actor?.id || existing?.captured_by || '');
  const capturedByName = String(actor?.name || existing?.captured_by_name || '');
  return {
    title, source_type: sourceType, source_url: sourceUrl, platform, platform_item_id: platformItemId, author_name: authorName,
    author_fans: authorFans, likes, collects, comments_count: commentsCount, publish_date: publishDate,
    captured_at: capturedAt, captured_by: capturedBy, captured_by_name: capturedByName,
    evidence_note: evidenceNote, notes, business_line: businessLine, status,
    scores: scoresRaw && typeof scoresRaw === 'object' ? scoresRaw : null,
    score_total: total, score_breakdown: breakdown, weight_label: breakdown?.weightLabel || (scoringConfig?.weightLabel || WEIGHT_LABEL)
  };
}

export function validateBenchmarkPayload(payload, { existing = null, actor = null, nowMs = Date.now() } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const platform = normalizePlatform(pickDefined(body, existing, 'platform', 'douyin'), existing?.platform || 'douyin');
  const accountName = asString(pickDefined(body, existing, 'account_name', ''), 80, 'account_name', { required: true, label: '账号名称' });
  const accountId = asString(pickDefined(body, existing, 'account_id', ''), 120, 'account_id', { label: '平台账号 ID' });
  const url = validateOptionalUrl(pickDefined(body, existing, 'url', ''), 'url', '主页链接');
  if (!url) throw invalid('请填写对标账号公开主页链接', 'url');
  const followers = normalizeMetricValue(pickDefined(body, existing, 'followers', null), 'followers', '粉丝数');
  const likesTotal = normalizeMetricValue(pickDefined(body, existing, 'likes_total', null), 'likes_total', '获赞总数');
  const category = asString(pickDefined(body, existing, 'category', ''), 60, 'category', { label: '类目' });
  const businessLine = normalizeBusinessLine(pickDefined(body, existing, 'business_line', 'general'), existing?.business_line || 'general');
  const notes = asString(pickDefined(body, existing, 'notes', ''), 1000, 'notes', { label: '备注' });
  const source = String(pickDefined(body, existing, 'source', 'manual')).trim() || 'manual';
  if (!BENCHMARK_SOURCES.includes(source)) throw invalid('对标来源无效', 'source');
  const lastCheckedAt = validateIsoTime(pickDefined(body, existing, 'last_checked_at', ''), 'last_checked_at', { fallback: new Date(nowMs).toISOString() });
  const evidenceUrl = validateOptionalUrl(pickDefined(body, existing, 'evidence_url', ''), 'evidence_url', '证据链接');
  const parsed = parseFansCount(followers);
  const followersStatus = parsed.kind === 'precise' ? 'verified' : (parsed.kind === 'missing' ? 'missing' : 'pending_verify');
  return {
    platform, account_name: accountName, account_id: accountId, url, followers, likes_total: likesTotal,
    followers_status: followersStatus, followers_label: followersStatus === 'verified' ? '粉丝已核实' : '粉丝待核',
    category, business_line: businessLine, notes, source, last_checked_at: lastCheckedAt, evidence_url: evidenceUrl,
    captured_by: String(actor?.id || existing?.captured_by || ''), captured_by_name: String(actor?.name || existing?.captured_by_name || ''),
    captured_at: validateIsoTime(pickDefined(body, existing, 'captured_at', ''), 'captured_at', { fallback: existing?.captured_at || new Date(nowMs).toISOString() })
  };
}

export function validateTemplatePayload(payload, { existing = null, actor = null, nowMs = Date.now(), visibility = undefined, ownerId = undefined } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const name = asString(pickDefined(body, existing, 'name', ''), 120, 'name', { required: true, label: '模板名称' });
  const platform = String(pickDefined(body, existing, 'platform', 'douyin')).trim() || 'douyin';
  if (!TEMPLATE_PLATFORMS.includes(platform)) throw invalid('模板平台仅支持 douyin / xhs / pyq / shipinhao', 'platform');
  const format = String(pickDefined(body, existing, 'format', '口播')).trim() || '口播';
  if (!TEMPLATE_FORMATS.includes(format)) throw invalid('模板形式仅支持 口播/分镜/图文/朋友圈', 'format');
  const businessLine = normalizeBusinessLine(pickDefined(body, existing, 'business_line', 'general'), existing?.business_line || 'general');
  const structureRaw = pickDefined(body, existing, 'structure', {});
  let structure = {};
  if (typeof structureRaw === 'string') {
    const text = structureRaw.trim();
    if (text) {
      try { structure = JSON.parse(text); } catch { throw invalid('模板结构须为有效 JSON', 'structure'); }
    }
  } else if (structureRaw && typeof structureRaw === 'object' && !Array.isArray(structureRaw)) {
    structure = structureRaw;
  } else if (structureRaw !== null && structureRaw !== undefined) {
    throw invalid('模板结构格式无效', 'structure');
  }
  if (JSON.stringify(structure).length > 12000) throw invalid('模板结构内容过大', 'structure');
  const bodyMd = asString(pickDefined(body, existing, 'body_md', ''), 8000, 'body_md', { label: '模板正文' });
  const sourceAsset = asString(pickDefined(body, existing, 'source_asset', ''), 200, 'source_asset', { label: '来源资产' });
  const status = String(pickDefined(body, existing, 'status', 'active')).trim() || 'active';
  if (!['active', 'draft', 'archived'].includes(status)) throw invalid('模板状态无效', 'status');
  // 可见范围与归属仅由服务端根据关联选题/操作者计算，忽略客户端传入值
  const nextVisibility = visibility === 'private' || visibility === 'team'
    ? visibility
    : (existing?.visibility === 'private' ? 'private' : 'team');
  const nextOwner = String(ownerId !== undefined ? ownerId : (existing?.owner_id || actor?.id || '')).trim().slice(0, 80);
  return {
    name, platform, format, business_line: businessLine, structure, body_md: bodyMd, source_asset: sourceAsset, status,
    visibility: nextVisibility, owner_id: nextOwner,
    updated_by: String(actor?.name || actor?.id || existing?.updated_by || ''), updated_at: new Date(nowMs).toISOString()
  };
}

export function validateKnowledgePayload(payload, { existing = null, actor = null, nowMs = Date.now() } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const category = String(pickDefined(body, existing, 'category', '常见问题')).trim() || '常见问题';
  if (!KNOWLEDGE_CATEGORIES.includes(category)) throw invalid('知识分类无效', 'category');
  const title = asString(pickDefined(body, existing, 'title', ''), 120, 'title', { required: true, label: '知识标题' });
  const content = asString(pickDefined(body, existing, 'content', ''), 5000, 'content', { required: true, label: '知识内容' });
  const source = asString(pickDefined(body, existing, 'source', ''), 200, 'source', { label: '资料来源' });
  const businessLine = normalizeBusinessLine(pickDefined(body, existing, 'business_line', 'general'), existing?.business_line || 'general');
  const status = String(pickDefined(body, existing, 'status', 'active')).trim() || 'active';
  if (!['active', 'draft', 'archived'].includes(status)) throw invalid('知识状态无效', 'status');
  return {
    category, title, content, source, business_line: businessLine, status,
    updated_by: String(actor?.name || actor?.id || existing?.updated_by || ''), updated_at: new Date(nowMs).toISOString()
  };
}

export function validateChannelPayload(payload, { existing = null } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const code = asString(pickDefined(body, existing, 'code', ''), 24, 'code', { required: true, label: '渠道码' }).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,23}$/.test(code)) throw invalid('渠道码须为 2–24 位大写字母、数字、- 或 _', 'code');
  const campaign = asString(pickDefined(body, existing, 'campaign', ''), 80, 'campaign', { label: '活动名称' });
  const platform = normalizePlatform(pickDefined(body, existing, 'platform', 'douyin'), existing?.platform || 'douyin');
  const department = normalizeBusinessLine(pickDefined(body, existing, 'department', 'general'), existing?.department || 'general');
  const taskId = asString(pickDefined(body, existing, 'task_id', ''), 80, 'task_id', { label: '关联任务' });
  const notes = asString(pickDefined(body, existing, 'notes', ''), 200, 'notes', { label: '备注' });
  const active = body.active !== undefined ? body.active === true : (existing ? existing.active !== false : true);
  return { code, campaign, platform, department, task_id: taskId, active, notes };
}

/** 宣传任务校验：完整复用任务盯办状态机与经理提交/总监验收规则 */
export function validateMarketingTaskPayload(payload, { existing = null, actor = null } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const title = validateTitle(pickDefined(body, existing, 'title', ''));
  const detail = validateDetail(pickDefined(body, existing, 'detail', ''));
  const visibility = validateVisibility(pickDefined(body, existing, 'visibility', 'team'), existing?.visibility || 'team');
  if (!(actor?.isAdmin || actor?.role === 'admin') && visibility === 'director_only') {
    throw invalid('仅总监可创建或指派「仅总监可见」任务', 'visibility');
  }
  const dueDate = validateDueDate(pickDefined(body, existing, 'due_date', pickDefined(body, existing, 'dueDate', null)));
  const department = normalizeBusinessLine(pickDefined(body, existing, 'department', 'general'), existing?.department || 'general');
  const topicId = asString(pickDefined(body, existing, 'topic_id', pickDefined(body, existing, 'topicId', '')), 80, 'topic_id', { label: '关联选题' });
  const templateId = asString(pickDefined(body, existing, 'template_id', pickDefined(body, existing, 'templateId', '')), 80, 'template_id', { label: '关联模板' });
  const channelCode = asString(pickDefined(body, existing, 'channel_code', pickDefined(body, existing, 'channelCode', '')), 24, 'channel_code', { label: '渠道码' }).toUpperCase();
  const assigneeUserId = asString(pickDefined(body, existing, 'assignee_user_id', pickDefined(body, existing, 'assigneeUserId', '')), 80, 'assignee_user_id', { label: '责任人' });
  const sourceTitle = asString(pickDefined(body, existing, 'source_title', ''), 200, 'source_title', { label: '来源说明' });
  return {
    title, detail, visibility, due_date: dueDate, department, topic_id: topicId, template_id: templateId,
    channel_code: channelCode, assignee_user_id: assigneeUserId, source_type: 'marketing', source_title: sourceTitle
  };
}

/** 营销任务编辑/状态流转参数校验（draft/open/pending_review/done/canceled/discarded） */
export function validateMarketingTaskPatchPayload(payload, { existing, actor = null } = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const action = String(body.action ?? 'update').trim() || 'update';
  if (!['update', 'publish', 'cancel', 'close', 'reopen', 'discard_draft'].includes(action)) {
    throw invalid('不支持的宣传任务操作', 'action');
  }
  if (action === 'update' || action === 'publish') {
    const fields = validateMarketingTaskPayload(body, { existing, actor });
    if (action === 'publish') fields.status = 'open';
    return { action, fields };
  }
  return { action, fields: {} };
}

export function validateMarketingCommentPayload(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const targetType = String(body.target_type ?? body.targetType ?? '').trim();
  if (!COMMENT_TARGET_TYPES.includes(targetType)) throw invalid('点评对象类型无效', 'target_type');
  const targetId = asString(body.target_id ?? body.targetId ?? '', 80, 'target_id', { required: true, label: '点评对象' });
  const text = String(body.body ?? '').trim();
  if (text.length < 1 || text.length > 500) throw invalid('点评内容须为 1–500 字', 'body');
  return { target_type: targetType, target_id: targetId, body: text };
}

export function validateManagerSubmit(taskPayload) {
  return validateManagerSubmitPayload(taskPayload);
}

export function validateDirectorReview(taskPayload) {
  return validateReviewTaskPayload(taskPayload);
}

/** 角色部门标注（导出/任务字段用） */
export const DEPARTMENT_LABEL_TEXT = Object.freeze({ huiji: '会籍部', yongxun: '泳训部', general: '通用' });
export function departmentText(value) {
  return DEPARTMENT_LABEL_TEXT[BUSINESS_LINES.includes(value) ? value : 'general'];
}

/* ------------------------------ 导出（CSV / JSON） ------------------------------ */

export const EXPORT_COLUMNS = Object.freeze({
  topics: [
    ['id', '编号'], ['title', '标题'], ['source_type', '来源类型'], ['platform', '平台'], ['platform_item_id', '平台作品ID'],
    ['author_name', '作者'], ['author_fans', '粉丝数'], ['likes', '点赞数'], ['collects', '收藏数'], ['comments_count', '评论数'],
    ['publish_date', '发布日期'], ['source_url', '来源链接'], ['captured_by_name', '采集人'], ['captured_at', '采集时点'],
    ['evidence_note', '证据备注'], ['fans_status', '粉丝状态'], ['low_fan_status', '低粉判定'], ['low_fan_label', '判定说明'],
    ['low_fan_verified', '是否核实低粉高赞'], ['low_fan_ratio', '赞粉比'], ['is_preferred', '优先关注'], ['business_line', '业务线'],
    ['status', '选题状态'], ['visibility', '可见范围'], ['owner_id', '归属人ID'], ['shared_at', '分享时间'],
    ['score_total', '评分'], ['notes', '拆解要点'], ['created_by_name', '创建人'], ['created_at', '创建时间'], ['updated_at', '更新时间']
  ],
  benchmarks: [
    ['id', '编号'], ['platform', '平台'], ['account_name', '账号名称'], ['account_id', '账号ID'], ['url', '主页链接'],
    ['followers', '粉丝数'], ['followers_status', '粉丝状态'], ['followers_label', '粉丝说明'], ['likes_total', '获赞总数'],
    ['category', '类目'], ['business_line', '业务线'], ['source', '来源'], ['notes', '备注'], ['last_checked_at', '最近核对'],
    ['evidence_url', '证据链接'], ['captured_by_name', '登记人'], ['captured_at', '登记时点']
  ],
  templates: [
    ['id', '编号'], ['name', '模板名称'], ['platform', '平台'], ['format', '形式'], ['business_line', '业务线'], ['status', '状态'],
    ['visibility', '可见范围'], ['owner_id', '归属人ID'],
    ['structure_json', '结构JSON'], ['body_md', '正文'], ['source_asset', '来源资产'], ['updated_by', '更新人'], ['updated_at', '更新时间']
  ],
  tasks: [
    ['id', '编号'], ['title', '标题'], ['detail', '说明'], ['status', '状态'], ['visibility', '可见范围'], ['department', '部门'],
    ['due_date', '截止日'], ['topic_id', '关联选题'], ['template_id', '关联模板'], ['channel_code', '渠道码'],
    ['assignee_user_id', '责任人'], ['submit_note', '成果说明'], ['evidence', '核查凭据'], ['review_note', '验收意见'],
    ['submitted_at', '提交时间'], ['reviewed_at', '验收时间'], ['closed_at', '关闭时间'], ['created_by_name', '创建人'], ['created_at', '创建时间']
  ],
  knowledge: [
    ['id', '编号'], ['category', '分类'], ['title', '标题'], ['content', '内容'], ['source', '来源'], ['business_line', '业务线'],
    ['status', '状态'], ['updated_by', '更新人'], ['updated_at', '更新时间']
  ],
  comments: [
    ['id', '编号'], ['target_type', '对象类型'], ['target_id', '对象ID'], ['author_id', '作者ID'], ['author_name', '作者'],
    ['author_role', '角色'], ['department', '部门'], ['body', '点评内容'], ['created_at', '时间']
  ],
  channels: [
    ['code', '渠道码'], ['campaign', '活动'], ['platform', '平台'], ['department', '部门'], ['active', '启用'],
    ['task_id', '关联任务'], ['notes', '备注'], ['created_at', '创建时间'], ['updated_at', '更新时间']
  ]
});

export function exportRowsFor(resource, data) {
  const rows = data || [];
  if (resource === 'templates') return rows.map((row) => ({ ...row, structure_json: JSON.stringify(row.structure || {}) }));
  if (resource === 'topics') return rows.map((row) => ({ ...row, author_fans: row.author_fans === null || row.author_fans === undefined ? '' : row.author_fans }));
  return rows;
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text;
  if (typeof value === 'boolean') text = value ? '是' : '否';
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);
  // 防 CSV 公式注入：以 = + - @ 开头的文本前加单引号
  if (/^[=+\-@]/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function toCsv(resource, rows) {
  const columns = EXPORT_COLUMNS[resource];
  if (!columns) throw invalid('不支持的导出资源', 'resource');
  const lines = [columns.map(([, label]) => csvCell(label)).join(',')];
  for (const row of rows || []) lines.push(columns.map(([key]) => csvCell(row?.[key])).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
