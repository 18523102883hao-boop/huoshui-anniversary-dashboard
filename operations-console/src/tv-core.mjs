import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { StoreError } from './store-utils.mjs';

/**
 * 办公室实时电视大屏核心纯逻辑：
 * - 设备 Cookie（ac_tv_device）HMAC-SHA256 签名与验签（时间恒定比对）
 * - 6 位数字配对码 / 设备令牌生成与 SHA-256 哈希
 * - 经理口径快照白名单清洗（严防总监 140% 目标与客户隐私泄露）
 * - 测试喜报与设备管理参数校验
 */
export const TV_DEVICE_COOKIE = 'ac_tv_device';
export const TV_DEVICE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
export const TV_PAIR_TTL_MS = 10 * 60 * 1000;

export const TV_PAIR_LIMITS = Object.freeze({
  ipWindowMs: 10 * 60 * 1000,
  ipMaxFailures: 10,
  phoneWindowMs: 15 * 60 * 1000,
  phoneMaxFailures: 5,
  phoneLockMs: 15 * 60 * 1000
});

const TV_LEGACY_TIER_VALUES = Object.freeze(['123100', '135410', '147720', '160030', '172340']);
const TV_DEFAULT_TIERS = Object.freeze([100, 110, 120, 130, 140]);
const TV_ALLOWED_TARGET_ROLES = Object.freeze(['sales', 'coach']);
const MONEY_NON_NEG_RE = /^\d{1,18}(?:\.\d{1,6})?$/;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PERIOD_2027_PLUS_RE = /^20(?:2[7-9]|[3-9]\d)-(0[1-9]|1[0-2])$/;
const MICRO_SCALE = 1000000n;

export const TV_MANAGER_TARGET = Object.freeze({
  configured: true,
  deptBaseline: '123100',
  totalBaseline: '246200',
  sprintTier: 140,
  sprintDeptTarget: '172340',
  sprintTotalTarget: '344680',
  tiers: TV_DEFAULT_TIERS,
  departments: Object.freeze({
    sales: Object.freeze({ baseline: '123100', sprintTarget: '172340', tiers: TV_LEGACY_TIER_VALUES }),
    coach: Object.freeze({ baseline: '123100', sprintTarget: '172340', tiers: TV_LEGACY_TIER_VALUES })
  })
});

const TV_DECEMBER_MANAGER = Object.freeze({
  tier: 140,
  amount: '172340',
  baseline: '123100'
});

const ALLOWED_DEPTS = new Set(['泳训部', '会籍部', '定金']);
const ALLOWED_CATEGORIES = new Set(['会籍卡', '泳训课', '健身', '定金']);
const ALLOWED_DEAL_TYPES = new Set(['new', 'renewal']);
const ALLOWED_EVENT_SOURCES = new Set(['test', 'realtime']);
const ALLOWED_ATTRIBUTES = new Set(['新客', '老客', '测试单']);
const ALLOWED_MEDIA_TYPES = new Set(['image', 'gif', 'video']);

const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

/** 生成 6 位纯数字一次性配对码（适配电视遥控器输入） */
export function generatePairCode() {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

/** 生成高熵原始设备令牌（明文绝不入库，仅哈希存库并写入签名 Cookie） */
export function generateDeviceToken() {
  return randomBytes(32).toString('base64url');
}

function signPayload(encoded, secret) {
  return createHmac('sha256', secret).update(encoded).digest('base64url');
}

export function makeTvDeviceToken({ deviceId, tokenHash, secret, now = Date.now(), ttlMs = TV_DEVICE_TTL_MS }) {
  if (!deviceId || !SHA256_RE.test(String(tokenHash || ''))) {
    throw new StoreError('INVALID_INPUT', '签发电视设备凭证参数无效', 400);
  }
  if (!secret) throw new StoreError('NOT_CONFIGURED', '服务会话密钥未配置', 503);
  const payload = {
    did: String(deviceId),
    th: String(tokenHash),
    exp: now + ttlMs
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${signPayload(encoded, secret)}`;
}

export function verifyTvDeviceToken(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || !token || !secret) return { valid: false, reason: 'missing' };
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { valid: false, reason: 'malformed' };
  const [encoded, signature] = parts;
  const expected = signPayload(encoded, secret);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return { valid: false, reason: 'signature' };
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'payload' };
  }
  if (!decoded || typeof decoded.did !== 'string' || !decoded.did) return { valid: false, reason: 'payload' };
  if (typeof decoded.th !== 'string' || !SHA256_RE.test(decoded.th)) return { valid: false, reason: 'payload' };
  if (typeof decoded.exp !== 'number' || !Number.isFinite(decoded.exp) || decoded.exp <= now) {
    return { valid: false, reason: 'expired' };
  }
  return { valid: true, payload: decoded };
}

export function tvDeviceCookie(token, { maxAgeSeconds = Math.floor(TV_DEVICE_TTL_MS / 1000), secure = false } = {}) {
  return `${TV_DEVICE_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

export function clearedTvDeviceCookie({ secure = false } = {}) {
  return `${TV_DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function validateDeviceLabel(raw) {
  const label = String(raw ?? '').trim();
  if (!label || label.length > 80) {
    throw new StoreError('INVALID_INPUT', '请填写 1~80 字的设备备注名称', 400, 'label');
  }
  return label;
}

export function validatePairCode(raw) {
  const code = String(raw ?? '').replace(/[\s-]+/g, '');
  if (!/^\d{6}$/.test(code)) {
    throw new StoreError('INVALID_INPUT', '请输入 6 位数字配对码', 400, 'code');
  }
  return code;
}

export function validateDeviceId(raw) {
  const id = String(raw ?? '').trim();
  if (!UUID_RE.test(id)) {
    throw new StoreError('INVALID_INPUT', '设备编号格式无效', 400, 'id');
  }
  return id;
}

export function readAfterSeq(params) {
  const raw = params.get('afterSeq');
  if (raw == null || raw === '') return 0;
  if (!/^\d{1,15}$/.test(raw)) {
    throw new StoreError('INVALID_INPUT', 'afterSeq 参数必须为非负整数', 400, 'afterSeq');
  }
  return Number(raw);
}

export function readInitialSnapshot(params) {
  const raw = params.get('initial');
  if (raw == null || raw === '') return false;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new StoreError('INVALID_INPUT', 'initial 参数须为 0 或 1', 400, 'initial');
}

export function readSnapshotSince(params) {
  const raw = params.get('since');
  if (raw == null || raw === '') return null;
  if (!/^\d{10,16}$/.test(raw)) {
    throw new StoreError('INVALID_INPUT', 'since 参数须为毫秒时间戳', 400, 'since');
  }
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0 || ms > 8640000000000000) {
    throw new StoreError('INVALID_INPUT', 'since 参数须为毫秒时间戳', 400, 'since');
  }
  return new Date(ms).toISOString();
}

/** 校验测试喜报输入：强制隔离为测试单，绝不写正式成交表 */
export function validateTestCelebrationPayload(body, actor) {
  const input = body && typeof body === 'object' ? body : {};
  const dept = String(input.dept ?? '').trim();
  if (!ALLOWED_DEPTS.has(dept)) {
    throw new StoreError('INVALID_INPUT', '部门须为「泳训部」「会籍部」或「定金」', 400, 'dept');
  }
  const staffName = String(input.staffName ?? input.staff_name ?? '').trim();
  if (!staffName || staffName.length > 60) {
    throw new StoreError('INVALID_INPUT', '请填写 1~60 字的员工姓名', 400, 'staffName');
  }
  const productName = String(input.productName ?? input.product_name ?? '').trim();
  if (!productName || productName.length > 120) {
    throw new StoreError('INVALID_INPUT', '请填写 1~120 字的产品名称', 400, 'productName');
  }
  const defaultCategory = dept === '泳训部' ? '泳训课' : dept === '定金' ? '定金' : '会籍卡';
  const category = String(input.category ?? defaultCategory).trim();
  if (!ALLOWED_CATEGORIES.has(category)) {
    throw new StoreError('INVALID_INPUT', '商品分类无效', 400, 'category');
  }
  const dealType = String(input.dealType ?? input.deal_type ?? 'new').trim();
  if (!ALLOWED_DEAL_TYPES.has(dealType)) {
    throw new StoreError('INVALID_INPUT', '成交类型须为新购（new）或续费（renewal）', 400, 'dealType');
  }
  const rawAmount = Number(input.amount);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 9999999.99) {
    throw new StoreError('INVALID_INPUT', '测试金额须为大于 0 的有效数字', 400, 'amount');
  }
  const amount = Math.round(rawAmount * 100) / 100;

  return {
    dept,
    staff_name: staffName,
    product_name: productName,
    category,
    deal_type: dealType,
    amount,
    created_by: String(actor?.id || actor?.name || 'console')
  };
}

const invalidUpstream = () => new StoreError('INVALID_UPSTREAM', '电视大屏数据格式无效', 502);
const isObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const asText = (value, maxLen = 256) => {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > maxLen) throw invalidUpstream();
  return value;
};
const asNumber = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidUpstream();
  return value;
};
const asMoney = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string' || !/^-?\d{1,18}(?:\.\d{1,6})?$/.test(value)) throw invalidUpstream();
  return value;
};
const asDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw invalidUpstream();
  }
  return value;
};
const asList = (value, transform, max = 30000) => {
  if (!Array.isArray(value) || value.length > max) throw invalidUpstream();
  return value.map(transform);
};
const asKeyValue = (value, transform) => {
  if (!isObject(value) || Object.keys(value).length > 1000) throw invalidUpstream();
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [asText(k), transform(v)]));
};
const asNonNegativeMoney = (value) => {
  if (typeof value !== 'string' || !MONEY_NON_NEG_RE.test(value)) throw invalidUpstream();
  return value;
};
const parseNonNegativeMicro = (value) => {
  const clean = asNonNegativeMoney(value);
  const [whole, frac = ''] = clean.split('.');
  return BigInt(whole) * MICRO_SCALE + BigInt(frac.padEnd(6, '0'));
};
const formatMicro = (micro) => {
  const whole = micro / MICRO_SCALE;
  const frac = micro % MICRO_SCALE;
  if (frac === 0n) return whole.toString();
  return `${whole.toString()}.${frac.toString().padStart(6, '0').replace(/0+$/, '')}`;
};
const roundDivideMicroToWholeYuanString = (totalMicro, divisor) => {
  const unit = MICRO_SCALE * BigInt(divisor);
  return ((totalMicro + unit / 2n) / unit).toString();
};
const unconfiguredTvTarget = (period) => ({
  period,
  configured: false,
  deptBaseline: null,
  totalBaseline: null,
  sprintTier: 140,
  sprintDeptTarget: null,
  sprintTotalTarget: null,
  tiers: [...TV_DEFAULT_TIERS],
  departments: {}
});
const cloneLegacyTvTarget = (period) => ({
  period,
  configured: true,
  deptBaseline: TV_MANAGER_TARGET.deptBaseline,
  totalBaseline: TV_MANAGER_TARGET.totalBaseline,
  sprintTier: TV_MANAGER_TARGET.sprintTier,
  sprintDeptTarget: TV_MANAGER_TARGET.sprintDeptTarget,
  sprintTotalTarget: TV_MANAGER_TARGET.sprintTotalTarget,
  tiers: [...TV_DEFAULT_TIERS],
  departments: {
    sales: {
      baseline: TV_MANAGER_TARGET.departments.sales.baseline,
      sprintTarget: TV_MANAGER_TARGET.departments.sales.sprintTarget,
      tiers: [...TV_LEGACY_TIER_VALUES]
    },
    coach: {
      baseline: TV_MANAGER_TARGET.departments.coach.baseline,
      sprintTarget: TV_MANAGER_TARGET.departments.coach.sprintTarget,
      tiers: [...TV_LEGACY_TIER_VALUES]
    }
  }
});

function validateMonthlyTargets(rawMonthly) {
  if (rawMonthly == null) return {};
  if (!isObject(rawMonthly) || Object.keys(rawMonthly).length > 20) throw invalidUpstream();
  const clean = {};
  for (const [role, values] of Object.entries(rawMonthly)) {
    const cleanRole = asText(role, 32);
    if (!Array.isArray(values) || values.length !== 5) throw invalidUpstream();
    const tiers = values.map(asNonNegativeMoney);
    if (TV_ALLOWED_TARGET_ROLES.includes(cleanRole)) {
      clean[cleanRole] = tiers;
    }
  }
  return clean;
}

function validateRawTvTarget(rawTvTarget) {
  if (rawTvTarget == null) return null;
  if (!isObject(rawTvTarget)) throw invalidUpstream();
  let period = '';
  if (rawTvTarget.period != null && rawTvTarget.period !== '') {
    period = asText(rawTvTarget.period, 16);
    if (!PERIOD_RE.test(period)) throw invalidUpstream();
  }
  let departments = null;
  if (rawTvTarget.departments != null) {
    if (!isObject(rawTvTarget.departments) || Object.keys(rawTvTarget.departments).length > 20) throw invalidUpstream();
    departments = {};
    for (const [role, entry] of Object.entries(rawTvTarget.departments)) {
      const cleanRole = asText(role, 32);
      if (!isObject(entry)) throw invalidUpstream();
      if (!TV_ALLOWED_TARGET_ROLES.includes(cleanRole)) continue;
      const baseline = asNonNegativeMoney(entry.baseline);
      const sprintTarget = asNonNegativeMoney(entry.sprintTarget);
      let tiers;
      if (entry.tiers != null) {
        if (!Array.isArray(entry.tiers) || entry.tiers.length !== 5) throw invalidUpstream();
        tiers = entry.tiers.map(asNonNegativeMoney);
      }
      departments[cleanRole] = tiers ? { baseline, sprintTarget, tiers } : { baseline, sprintTarget };
    }
  }
  return {
    period,
    configured: rawTvTarget.configured !== false,
    departments
  };
}

function buildTvTargetFromDepartments(period, deptEntries) {
  let totalBaseMicro = 0n;
  let totalSprintMicro = 0n;
  let count = 0;
  const departments = {};
  for (const role of TV_ALLOWED_TARGET_ROLES) {
    const entry = deptEntries[role];
    if (!entry) continue;
    const baseMicro = parseNonNegativeMicro(entry.baseline);
    const sprintMicro = parseNonNegativeMicro(entry.sprintTarget);
    if (baseMicro <= 0n || sprintMicro <= 0n) continue;
    totalBaseMicro += baseMicro;
    totalSprintMicro += sprintMicro;
    count += 1;
    departments[role] = entry.tiers
      ? { baseline: entry.baseline, sprintTarget: entry.sprintTarget, tiers: entry.tiers }
      : { baseline: entry.baseline, sprintTarget: entry.sprintTarget };
  }
  if (count === 0) return unconfiguredTvTarget(period);
  return {
    period,
    configured: true,
    deptBaseline: roundDivideMicroToWholeYuanString(totalBaseMicro, count),
    totalBaseline: formatMicro(totalBaseMicro),
    sprintTier: 140,
    sprintDeptTarget: roundDivideMicroToWholeYuanString(totalSprintMicro, count),
    sprintTotalTarget: formatMicro(totalSprintMicro),
    tiers: [...TV_DEFAULT_TIERS],
    departments
  };
}

function resolveTvTargetPolicy(rawPolicy, today) {
  const targetPeriod = rawPolicy.targetPeriod == null ? '' : asText(rawPolicy.targetPeriod, 16);
  if (targetPeriod && !PERIOD_2027_PLUS_RE.test(targetPeriod)) throw invalidUpstream();

  const monthlyTargets = validateMonthlyTargets(rawPolicy.monthlyTargets);
  const rawTvTarget = validateRawTvTarget(rawPolicy.tvTarget);
  const todayPeriod = today.slice(0, 7);

  if (today < '2027-01-01') {
    return {
      targetPeriod: '',
      monthlyTargets: {},
      tvTarget: cloneLegacyTvTarget(todayPeriod)
    };
  }

  if (targetPeriod && targetPeriod !== todayPeriod) {
    return {
      targetPeriod,
      monthlyTargets,
      tvTarget: unconfiguredTvTarget(todayPeriod)
    };
  }

  if (Object.keys(monthlyTargets).length > 0) {
    if (targetPeriod !== todayPeriod) {
      return {
        targetPeriod,
        monthlyTargets,
        tvTarget: unconfiguredTvTarget(todayPeriod)
      };
    }
    const entries = {};
    for (const role of TV_ALLOWED_TARGET_ROLES) {
      const tiers = monthlyTargets[role];
      if (!tiers) continue;
      entries[role] = { baseline: tiers[0], sprintTarget: tiers[4], tiers };
    }
    return {
      targetPeriod,
      monthlyTargets,
      tvTarget: buildTvTargetFromDepartments(todayPeriod, entries)
    };
  }

  if (rawTvTarget && rawTvTarget.configured && rawTvTarget.period === todayPeriod && rawTvTarget.departments) {
    return {
      targetPeriod,
      monthlyTargets: {},
      tvTarget: buildTvTargetFromDepartments(todayPeriod, rawTvTarget.departments)
    };
  }

  return {
    targetPeriod,
    monthlyTargets: {},
    tvTarget: unconfiguredTvTarget(todayPeriod)
  };
}

/**
 * 严格清洗电视大屏快照：
 * 1. 强制仅允许 manager 口径，杜绝总监 140% 目标（114300 / 160020）混入；
 * 2. 剥除所有内部审计 anomalies 与任何客户姓名/手机号字段；
 * 3. 对 tv.events 做逐字段白名单校验。
 */
export function sanitizeTvSnapshot(raw) {
  if (!isObject(raw) || raw.scope !== 'manager' || !isObject(raw.policy)) throw invalidUpstream();

  const staff = asList(raw.staff, (row) => {
    if (!isObject(row)) throw invalidUpstream();
    return {
      id: asText(row.id),
      name: asText(row.name),
      role: asText(row.role),
      active: row.active === true,
      is_test: row.is_test === true,
      exclude_ranking: row.exclude_ranking === true
    };
  });
  const knownNames = new Set(staff.map((row) => row.name));
  const knownIds = new Set(staff.map((row) => row.id));
  const checkName = (name) => {
    const clean = asText(name);
    if (!knownNames.has(clean)) throw invalidUpstream();
    return clean;
  };

  const deals = asList(raw.deals, (row) => {
    if (!isObject(row)) throw invalidUpstream();
    return {
      dept: asText(row.dept),
      staff_name: checkName(row.staff_name),
      deal_date: asDate(row.deal_date),
      product: asText(row.product),
      card_type: asText(row.card_type),
      attribute: asText(row.attribute),
      amount: asMoney(row.amount)
    };
  });

  const targets = asList(raw.targets, (row) => {
    if (!isObject(row) || !knownIds.has(row.staff_id)) throw invalidUpstream();
    return {
      scope: asText(row.scope),
      staff_id: asText(row.staff_id),
      target_value: asMoney(row.target_value)
    };
  });

  const goals = new Map(targets.filter((row) => row.scope === 'person')
    .map((row) => [row.staff_id, Number(row.target_value)]));
  const actuals = new Map();
  for (const deal of deals) {
    const amount = Number(deal.amount);
    if (amount > 0) actuals.set(deal.staff_name, (actuals.get(deal.staff_name) || 0) + amount);
  }
  const ranking = staff.filter((row) => !row.is_test && !row.exclude_ranking && (row.active || actuals.has(row.name)))
    .map((row) => ({ name: row.name, role: row.role, goal: goals.get(row.id) || 0, actual: actuals.get(row.name) || 0 }))
    .sort((a, b) => b.actual - a.actual || a.name.localeCompare(b.name, 'zh-CN'));

  const logs = asList(raw.logs, (row) => {
    if (!isObject(row)) throw invalidUpstream();
    return {
      staff_name: checkName(row.staff_name),
      log_date: asDate(row.log_date),
      metrics: asKeyValue(row.metrics, asNumber)
    };
  });

  const yesterdayLogs = asList(raw.yesterdayLogs ?? [], (row) => {
    if (!isObject(row)) throw invalidUpstream();
    return { staff_name: checkName(row.staff_name) };
  });

  const meta = raw.meta == null ? null : {
    synced_at: asText(raw.meta.synced_at),
    range_start: asText(raw.meta.range_start),
    range_end: asText(raw.meta.range_end)
  };

  const workloadMetrics = isObject(raw.policy.workloadMetrics)
    ? asKeyValue(raw.policy.workloadMetrics, (entries) => asList(entries, (item) => asText(item, 50), 50))
    : {
      coach: ['资源', '体验课', '培训班出勤', '私教课', '电话', '场地开发', '明日预约'],
      sales: ['资源', '电话', '到访']
    };

  const rawTv = isObject(raw.tv) ? raw.tv : { latest_seq: 0, events: [] };
  const latestSeq = Number(rawTv.latest_seq ?? 0);
  if (!Number.isInteger(latestSeq) || latestSeq < 0) throw invalidUpstream();

  const events = asList(rawTv.events ?? [], (evt) => {
    if (!isObject(evt)) throw invalidUpstream();
    const seq = Number(evt.seq);
    const source = asText(evt.source, 32);
    const dept = asText(evt.dept, 32);
    const category = asText(evt.category, 32);
    const dealType = asText(evt.deal_type, 32);
    const attribute = asText(evt.attribute, 32);
    const mediaType = evt.media_type == null || evt.media_type === '' ? null : asText(evt.media_type, 16);
    const mediaUrl = evt.media_url == null || evt.media_url === '' ? null : asText(evt.media_url, 500);
    if (!Number.isInteger(seq) || seq <= 0) throw invalidUpstream();
    if (!ALLOWED_EVENT_SOURCES.has(source) || !ALLOWED_DEPTS.has(dept) || !ALLOWED_CATEGORIES.has(category)) {
      throw invalidUpstream();
    }
    if (!ALLOWED_DEAL_TYPES.has(dealType) || !ALLOWED_ATTRIBUTES.has(attribute)) throw invalidUpstream();
    if (mediaType && !ALLOWED_MEDIA_TYPES.has(mediaType)) throw invalidUpstream();
    return {
      seq,
      event_id: asText(evt.event_id, 64),
      source,
      is_test: evt.is_test === true,
      dept,
      staff_name: asText(evt.staff_name, 60),
      product_name: asText(evt.product_name, 120),
      category,
      deal_type: dealType,
      attribute,
      amount: asMoney(evt.amount),
      media_type: mediaType,
      media_url: mediaUrl,
      created_at: asText(evt.created_at, 64)
    };
  }, 50);

  const today = asDate(raw.today);
  const resolvedTargets = resolveTvTargetPolicy(raw.policy, today);

  return {
    scope: 'manager',
    today,
    staff,
    deals,
    targets,
    ranking,
    logs,
    yesterdayLogs,
    meta,
    policy: {
      december: TV_DECEMBER_MANAGER,
      targetPeriod: resolvedTargets.targetPeriod,
      monthlyTargets: resolvedTargets.monthlyTargets,
      tvTarget: resolvedTargets.tvTarget,
      workloadMetrics,
      reportLive: raw.policy.reportLive === true,
      reportPending: Array.isArray(raw.policy.reportPending) && raw.policy.reportPending.length > 0
    },
    tv: {
      latest_seq: latestSeq,
      events,
      ...(rawTv.revoked_event_ids ? { revoked_event_ids: asList(rawTv.revoked_event_ids, (id) => asText(id, 64), 200) } : {})
    }
  };
}

export function mapTvRpcError(errorBody, httpStatus = 502) {
  const code = String(errorBody?.code || '').trim();
  const message = String(errorBody?.message || '').trim();
  if (code === '42501') {
    return new StoreError('INVALID_PAIR_CODE', '配对码无效、已使用或已过期，请重新生成', 401);
  }
  if (code === 'P0002') {
    return new StoreError('NOT_FOUND', '未找到对应的电视设备', 404);
  }
  if (code === '22023') {
    return new StoreError('INVALID_INPUT', message || '请求参数无效', 400);
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return new StoreError('FORBIDDEN', '无权操作电视大屏服务', 403);
  }
  return new StoreError('UPSTREAM_UNAVAILABLE', '电视大屏数据服务暂不可用，请稍后再试', 502);
}
