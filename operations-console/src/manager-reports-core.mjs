import { StoreError } from './store-utils.mjs';

/**
 * 经理日报 & 管理动作 —— 纯确定性核心计算引擎（零 LLM、零第三方依赖、BigInt 整数分精确核账）。
 *
 * 硬约束：
 * - 所有金额运算均以整数分（BigInt）完成，杜绝浮点误差；输出精确到元，严禁万元缩写与四舍五入；
 * - 普通定金默认剔除出业绩核账，并单列透明统计；
 * - 经理本人严格排除出一线异常名单，经理与一线分口径；
 * - TDL 五格采用确定性轻量规则（绿/黄/红），不打总分、不排序、不搞红黑榜；
 * - 非 28 度私密任务仅计整数 excludedNon28degCount，绝不下发明细；
 * - 全部外发文本经过 11 位手机号二次脱敏，且返回体严格白名单（无 raw_record / actor_id / input / manager_wecom_id）。
 */

export const DEPARTMENTS = Object.freeze([
  Object.freeze({ dept: '泳训部', role: 'coach', defaultManagerName: '冯迪', salesReconciled: true }),
  Object.freeze({ dept: '会籍部', role: 'sales', defaultManagerName: '傅岩珂', salesReconciled: true }),
  Object.freeze({ dept: '市场部', role: 'market', defaultManagerName: '市场部经理', salesReconciled: false })
]);

export const DEFAULT_MANAGER_NAMES = new Set(DEPARTMENTS.map((item) => item.defaultManagerName));

export const DEPT_BY_ROLE = Object.freeze(
  Object.fromEntries(DEPARTMENTS.map((item) => [item.role, item.dept]))
);

// 2026-12 已锁部门目标档位（整数分；与 scripts/build_sales28_daily_facts.py 及 20261218_sprint_target_140.sql 一致）
export const LOCKED_100_202612 = 12310000n; // 123,100 元
export const LOCKED_130_202612 = 16003000n; // 160,030 元
export const LOCKED_140_202612 = 17234000n; // 172,340 元
export const DIRECTOR_REF_140_202612 = 16002000n; // 总监内部参考线 160,020 元（仅元信息附注，不混入经理核账）

// 28 度任务确定性分类词表（1:1 复刻 scripts/build_sales28_daily_facts.py）
export const NON_28DEG_KEYWORDS = Object.freeze([
  '小吃铺', '地摊小吃', '园区门口铺位', '文旅园区', '景区配套', '面包店', '鸡脚',
  '云南香料', '海外独立站', '海外账号', 'AI商业化赛道', '视频号同城小店',
  '视频号本地生活', '代理分销', '连锁品牌决策人', '餐饮项目选品'
]);

export const PROTECTED_28DEG_KEYWORDS = Object.freeze([
  '28度', '活水馆', '泳训', '会籍', '教练', '大屏', '小程序', '业绩', '游泳',
  '跑步机', '水灸', '体测', '工资', '薪酬', '日报', '冯迪', '傅岩珂', '阿珂',
  '市场部'
]);

// 一线过程漏斗风险阈值（1:1 复刻 scripts/build_sales28_daily_facts.py）
export const HIGH_ACTIVITY_LOW_SALES_THRESHOLDS = Object.freeze({
  sales: Object.freeze({ resourceMin: 20, phoneMin: 60, visitMin: 8, salesMaxCents: 500000n }),
  coach: Object.freeze({ resourceMin: 10, phoneMin: 30, trialMin: 3, privateMin: 20, salesMaxCents: 300000n })
});

export const ZERO_DEAL_ALERT_DAYS = 3;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PHONE_11_RE = /\d{11}/g;

const WEEKLY_FOCUS_RE = /阶段|本周|周重心|周目标|全月|总进度|月目标|缺口|冲刺|还差|差\s*\d/;
const ACTION_VERB_RE = /电话|群发|炸鱼|谈单|陪访|跟进|邀约|复盘|盘点|盘一盘|排班|巡场|回访|拉新|体验课|转介绍|逼单|沟通|会议|面谈|辅导|梳理|带练|督导|联系|预约|接待/;
const ACTION_TARGET_RE = /家长|客户|会员|员工|教练|会籍|全员|每个人|名单|\d+\s*(人|个|组|单|通|条|笔|节|小时|w|万|元)/;
const SUMMARY_RESULT_RE = /成交|开单|转化|完成|达成|结果|卡点|原因|复盘|总结|问题|推进|到账|签单|未成交|漏报|提升|下降|还差|差\s*\d/;
const HANDOFF_RE = /代班|衔接|交接|值班|代理|托管|安排.{0,4}负责|由.{1,4}(接|负责|盯)/;
const REST_ONLY_RE = /^(?:今天|今日|明天|明日|全天)?\s*(?:休息|休假|调休|放假|轮休|休)\s*[。！!,.，]*$/;

/* ------------------------------ 日期工具 ------------------------------ */

export function shanghaiToday(nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(nowMs));
}

export function isValidIsoDate(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

export function shiftIsoDate(isoDate, deltaDays) {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + deltaDays)).toISOString().slice(0, 10);
}

export function diffIsoDays(laterIso, earlierIso) {
  const [y1, m1, d1] = laterIso.split('-').map(Number);
  const [y2, m2, d2] = earlierIso.split('-').map(Number);
  const ms = Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2);
  return Math.round(ms / 86_400_000);
}

export function validateOverviewDate(rawDate, referenceToday = shanghaiToday()) {
  if (rawDate === null || rawDate === undefined || String(rawDate).trim() === '') {
    return referenceToday;
  }
  const text = String(rawDate).trim();
  const minDate = shiftIsoDate(referenceToday, -30);
  if (!isValidIsoDate(text) || text > referenceToday || text < minDate) {
    throw new StoreError('INVALID_INPUT', '查询日期须为近 31 天内的有效日期（YYYY-MM-DD）', 400, 'date');
  }
  return text;
}

/* ------------------------------ 整数分金额工具 ------------------------------ */

/** 将元金额文本/数字无损解析为 BigInt 分（小数超出 2 位则四舍五入仅限异常输入防护，标准 0..2 位完全精确） */
export function parseYuanToCents(value) {
  if (value === null || value === undefined || value === '') return null;
  const cleaned = String(value).trim().replace(/,/g, '');
  if (!cleaned) return null;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!match) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = BigInt(match[2]);
  const rawFrac = match[3] || '';
  const fracTwo = (rawFrac + '00').slice(0, 2);
  let cents = whole * 100n + BigInt(fracTwo);
  if (rawFrac.length > 2 && Number(rawFrac[2]) >= 5) {
    cents += 1n;
  }
  return sign * cents;
}

/** 将整数分字段（如 report_deals.amount_cents）解析为 BigInt */
export function parseIntCents(value) {
  if (value === null || value === undefined || value === '') return null;
  const cleaned = String(value).trim().replace(/,/g, '');
  if (!/^[+-]?\d+$/.test(cleaned)) return null;
  return BigInt(cleaned);
}

/** 将整数分转为精确到元的纯十进制字符串（去掉多余末尾 0，绝不万元缩写） */
export function centsToPlainString(cents) {
  if (cents === null || cents === undefined) return null;
  const sign = cents < 0n ? '-' : '';
  const abs = cents < 0n ? -cents : cents;
  const whole = abs / 100n;
  const frac = Number(abs % 100n);
  if (frac === 0) return `${sign}${whole}`;
  const fracStr = String(frac).padStart(2, '0').replace(/0+$/, '');
  return `${sign}${whole}.${fracStr}`;
}

/** 将整数分格式化为千分位精确到元文本 */
export function formatCentsDisplay(cents, { signed = false } = {}) {
  if (cents === null || cents === undefined) return '—';
  const sign = cents < 0n ? '-' : (signed && cents > 0n ? '+' : '');
  const abs = cents < 0n ? -cents : cents;
  const wholeStr = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = Number(abs % 100n);
  if (frac === 0) return `${sign}${wholeStr}`;
  const fracStr = String(frac).padStart(2, '0').replace(/0+$/, '');
  return `${sign}${wholeStr}.${fracStr}`;
}

/* ------------------------------ 脱敏与分类工具 ------------------------------ */

export function maskPhoneNumbers(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(PHONE_11_RE, '[手机号]');
}

function truncateText(value, maxLen) {
  const safe = maskPhoneNumbers(value).replace(/\s+/g, ' ').trim();
  if (safe.length <= maxLen) return safe;
  return `${safe.slice(0, maxLen)}…`;
}

function safeLine(value) {
  return maskPhoneNumbers(value).trim();
}

export function isDepositDeal(deal) {
  if (!deal || typeof deal !== 'object') return false;
  const fields = [deal.dept, deal.category, deal.product, deal.product_name, deal.card_type];
  return fields.some((item) => String(item ?? '').trim() === '定金');
}

export function classifyTaskScope(task, managerNames = []) {
  const visibility = String(task?.visibility ?? 'team').trim();
  if (visibility !== 'director_only') return '28deg';
  const title = String(task?.title ?? '');
  const sourceTitle = String(task?.sourceTitle ?? task?.source_title ?? '');
  const combined = `${title}\n${sourceTitle}`;
  const hasNon28 = NON_28DEG_KEYWORDS.some((kw) => combined.includes(kw));
  const hasProtected = [...PROTECTED_28DEG_KEYWORDS, ...managerNames].some((kw) => kw && title.includes(kw));
  if (hasNon28 && !hasProtected) return 'non_28deg';
  return '28deg';
}

function isRestOnlyText(text) {
  const cleaned = String(text ?? '').trim();
  return !cleaned || REST_ONLY_RE.test(cleaned);
}

function inferItemCount(report) {
  const rawCount = report?.item_count;
  if (typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= 0) {
    return rawCount;
  }
  if (typeof rawCount === 'string' && /^\d+$/.test(rawCount.trim())) {
    return Number(rawCount.trim());
  }
  const text = String(report?.today_work ?? '').trim();
  if (!text) return 0;
  if (isRestOnlyText(text)) return 0;
  const parts = text
    .split(/(?:\r?\n|\/|；|;|\s*(?=\d+[.、)）]))/)
    .map((part) => part.replace(/^\d+[.、)）]\s*/, '').trim())
    .filter(Boolean);
  return parts.length;
}

/* ------------------------------ TDL 五格轻量判定 ------------------------------ */

/**
 * 确定性轻量 TDL 五格判定（只标绿/黄/红与依据，绝不打总分、不排序、不搞红黑榜）。
 */
export function evaluateTdlFiveGrid(report, { asOfDate } = {}) {
  const targetDateLabel = report?.report_date && isValidIsoDate(String(report.report_date).slice(0, 10))
    ? shiftIsoDate(String(report.report_date).slice(0, 10), 1)
    : asOfDate || '';
  const planPrefix = targetDateLabel
    ? (targetDateLabel === asOfDate ? `对应 ${targetDateLabel}（今日）` : `对应 ${targetDateLabel}`)
    : '明日计划';

  if (!report) {
    return {
      slots: [
        { key: 'weekly_focus', label: '周重心', status: 'red', hit: false, reason: '暂未获取到最新日报，无法判断周重心' },
        { key: 'daily_method', label: '日重心+方法', status: 'red', hit: false, reason: '暂未获取到最新日报，缺少执行动作记录' },
        { key: 'daily_summary', label: '当日总结', status: 'red', hit: false, reason: '暂未获取到最新日报，缺少当日总结' },
        { key: 'tomorrow_plan', label: '明日规划', status: 'red', hit: false, reason: `${planPrefix}未填报` },
        { key: 'max_three_items', label: '≤3件', status: 'red', hit: false, reason: '暂未获取到最新日报，条数待补齐' }
      ]
    };
  }

  const todayWork = maskPhoneNumbers(report.today_work ?? '').trim();
  const tomorrowPlan = maskPhoneNumbers(report.tomorrow_plan ?? '').trim();
  const combined = `${todayWork}\n${tomorrowPlan}`;
  const todayRest = isRestOnlyText(todayWork);
  const tomorrowRest = isRestOnlyText(tomorrowPlan);
  const hasRealContent = Boolean(todayWork || tomorrowPlan) && !(todayRest && tomorrowRest);

  // 1. 周重心
  let weeklySlot;
  if (!hasRealContent) {
    weeklySlot = { key: 'weekly_focus', label: '周重心', status: 'red', hit: false, reason: '当日与计划均为休息或空白，未写出本周重心' };
  } else if (WEEKLY_FOCUS_RE.test(combined)) {
    weeklySlot = { key: 'weekly_focus', label: '周重心', status: 'green', hit: true, reason: '已关联阶段/周/全月目标或缺口方向' };
  } else {
    weeklySlot = { key: 'weekly_focus', label: '周重心', status: 'yellow', hit: false, reason: '有工作内容，但未明确写出本周主攻目标或缺口' };
  }

  // 2. 日重心+方法
  let methodSlot;
  const actionMatches = todayWork.match(new RegExp(ACTION_VERB_RE.source, 'g')) || [];
  const hasTarget = ACTION_TARGET_RE.test(todayWork);
  if (!todayWork || (todayRest && !tomorrowPlan)) {
    methodSlot = { key: 'daily_method', label: '日重心+方法', status: 'red', hit: false, reason: '当日无执行记录且缺少后续方向' };
  } else if (todayRest) {
    methodSlot = { key: 'daily_method', label: '日重心+方法', status: 'yellow', hit: false, reason: '当日休息无动作记录，明日计划已保留方向' };
  } else if (actionMatches.length >= 2 || (actionMatches.length >= 1 && hasTarget)) {
    methodSlot = { key: 'daily_method', label: '日重心+方法', status: 'green', hit: true, reason: '已写出具体执行动作或对象方法' };
  } else {
    methodSlot = { key: 'daily_method', label: '日重心+方法', status: 'yellow', hit: false, reason: '表述偏概括，缺具体对象、人名或动作方法' };
  }

  // 3. 当日总结
  let summarySlot;
  if (!todayWork) {
    summarySlot = { key: 'daily_summary', label: '当日总结', status: 'red', hit: false, reason: '当日工作内容空白，缺少总结' };
  } else if (todayRest) {
    summarySlot = { key: 'daily_summary', label: '当日总结', status: 'yellow', hit: false, reason: '当日填报为休息，无可复盘成交或转化结果' };
  } else if (SUMMARY_RESULT_RE.test(todayWork)) {
    summarySlot = { key: 'daily_summary', label: '当日总结', status: 'green', hit: true, reason: '已包含成交、推进结果或卡点复盘信息' };
  } else if (todayWork.length < 6) {
    summarySlot = { key: 'daily_summary', label: '当日总结', status: 'red', hit: false, reason: '当日总结过短，缺乏有效复盘信息' };
  } else {
    summarySlot = { key: 'daily_summary', label: '当日总结', status: 'yellow', hit: false, reason: '有动作流水，缺成交或转化结果复盘' };
  }

  // 4. 明日规划
  let planSlot;
  if (!tomorrowPlan) {
    planSlot = { key: 'tomorrow_plan', label: '明日规划', status: 'red', hit: false, reason: `${planPrefix}未填写` };
  } else if (tomorrowRest) {
    if (HANDOFF_RE.test(tomorrowPlan)) {
      planSlot = { key: 'tomorrow_plan', label: '明日规划', status: 'yellow', hit: false, reason: `${planPrefix}休息，已提及代班或衔接安排` };
    } else {
      planSlot = { key: 'tomorrow_plan', label: '明日规划', status: 'red', hit: false, reason: `${planPrefix}填「休息」，未指定代班衔接人` };
    }
  } else if (tomorrowPlan.length >= 12 && (ACTION_VERB_RE.test(tomorrowPlan) || WEEKLY_FOCUS_RE.test(tomorrowPlan) || ACTION_TARGET_RE.test(tomorrowPlan))) {
    planSlot = { key: 'tomorrow_plan', label: '明日规划', status: 'green', hit: true, reason: `${planPrefix}已明确动作或目标对象` };
  } else {
    planSlot = { key: 'tomorrow_plan', label: '明日规划', status: 'yellow', hit: false, reason: `${planPrefix}表述较简略，建议补齐具体动作与责任对象` };
  }

  // 5. ≤3件
  const itemCount = inferItemCount(report);
  let countSlot;
  if (itemCount >= 1 && itemCount <= 3) {
    countSlot = { key: 'max_three_items', label: '≤3件', status: 'green', hit: true, reason: `共列 ${itemCount} 项工作，聚焦不超过 3 件` };
  } else if (itemCount === 0 && todayRest) {
    countSlot = { key: 'max_three_items', label: '≤3件', status: 'yellow', hit: false, reason: '当日休息，无工作事项条数可核' };
  } else if (itemCount >= 4 && itemCount <= 5) {
    countSlot = { key: 'max_three_items', label: '≤3件', status: 'yellow', hit: false, reason: `共列 ${itemCount} 项工作，略超 3 件建议收口` };
  } else if (itemCount > 5) {
    countSlot = { key: 'max_three_items', label: '≤3件', status: 'red', hit: false, reason: `共列 ${itemCount} 项工作，堆砌较多未聚焦核心 3 件` };
  } else {
    countSlot = { key: 'max_three_items', label: '≤3件', status: 'red', hit: false, reason: '未填报可识别的工作事项条数' };
  }

  return { slots: [weeklySlot, methodSlot, summarySlot, planSlot, countSlot] };
}

/* ------------------------------ 数据清洗辅助 ------------------------------ */

function normalizeSystemDeals(rawDeals, monthStart, asOfDate) {
  const included = [];
  const excludedDeposits = [];
  for (const deal of Array.isArray(rawDeals) ? rawDeals : []) {
    if (!deal || typeof deal !== 'object') continue;
    if (deal.is_test === true) continue;
    const dealDate = String(deal.deal_date ?? '').slice(0, 10);
    if (!isValidIsoDate(dealDate) || dealDate < monthStart || dealDate > asOfDate) continue;
    const cents = parseYuanToCents(deal.amount);
    if (cents === null || cents <= 0n) continue;
    const normalized = {
      dealDate,
      dept: String(deal.dept ?? '').trim(),
      staffName: maskPhoneNumbers(String(deal.staff_name ?? '').trim() || '未归属员工'),
      product: maskPhoneNumbers(String(deal.product ?? deal.card_type ?? '未标注').trim() || '未标注'),
      amountCents: cents
    };
    if (isDepositDeal(deal)) {
      excludedDeposits.push(normalized);
    } else {
      included.push(normalized);
    }
  }
  return { included, excludedDeposits };
}

function normalizeReportDeals(rawReportDeals, windowStart, asOfDate) {
  const included = [];
  let unreconciledCount = 0;
  for (const deal of Array.isArray(rawReportDeals) ? rawReportDeals : []) {
    if (!deal || typeof deal !== 'object') continue;
    if (deal.is_test === true || deal.revoked_at) continue;
    const dealDate = String(deal.deal_date ?? '').slice(0, 10);
    if (!isValidIsoDate(dealDate) || dealDate < windowStart || dealDate > asOfDate) continue;
    if (isDepositDeal(deal)) continue;
    let cents = parseIntCents(deal.amount_cents);
    if (cents === null) cents = parseYuanToCents(deal.amount);
    if (cents === null || cents <= 0n) continue;
    const isReconciled = deal.is_reconciled === true;
    if (!isReconciled) unreconciledCount += 1;
    included.push({
      dealDate,
      dept: String(deal.dept ?? '').trim(),
      staffName: maskPhoneNumbers(String(deal.staff_name ?? '').trim() || '未归属员工'),
      product: maskPhoneNumbers(String(deal.product_name ?? deal.product ?? deal.category ?? '未标注').trim() || '未标注'),
      amountCents: cents,
      isReconciled
    });
  }
  return { included, unreconciledCount };
}

function normalizeManagerReports(rawRows, maxDate) {
  const rows = [];
  for (const item of Array.isArray(rawRows) ? rawRows : []) {
    if (!item || typeof item !== 'object') continue;
    const reportDate = String(item.report_date ?? '').slice(0, 10);
    if (!isValidIsoDate(reportDate) || reportDate > maxDate) continue;
    const dept = String(item.dept ?? '').trim();
    const managerName = maskPhoneNumbers(String(item.manager_name ?? '').trim());
    if (!dept || !managerName) continue;
    rows.push({
      dept,
      managerName,
      reportDate,
      selfDailyCents: parseYuanToCents(item.self_daily_sales),
      selfMtdCents: parseYuanToCents(item.self_mtd_sales),
      selfTargetCents: parseYuanToCents(item.self_monthly_target),
      todayWork: safeLine(item.today_work ?? ''),
      tomorrowPlan: safeLine(item.tomorrow_plan ?? ''),
      workTypes: Array.isArray(item.work_types)
        ? item.work_types.map((wt) => maskPhoneNumbers(String(wt ?? '').trim())).filter(Boolean)
        : [],
      estimatedHours: item.estimated_hours === null || item.estimated_hours === undefined || String(item.estimated_hours).trim() === ''
        ? null
        : maskPhoneNumbers(String(item.estimated_hours).trim()),
      itemCount: item.item_count ?? null,
      saturation: item.saturation === null || item.saturation === undefined || String(item.saturation).trim() === ''
        ? null
        : maskPhoneNumbers(String(item.saturation).trim()),
      syncedAt: item.synced_at ? String(item.synced_at) : null
    });
  }
  rows.sort((a, b) => a.reportDate.localeCompare(b.reportDate) || a.dept.localeCompare(b.dept) || a.managerName.localeCompare(b.managerName));
  return rows;
}

function computeCompletedZeroStreak(dealDates, asOfDate, monthStart) {
  if (!dealDates.length) {
    return { lastDealDate: null, streakDays: Math.max(0, diffIsoDays(asOfDate, monthStart)) };
  }
  const latest = dealDates.reduce((acc, d) => (d > acc ? d : acc), dealDates[0]);
  if (latest >= asOfDate) return { lastDealDate: latest, streakDays: 0 };
  const yesterday = shiftIsoDate(asOfDate, -1);
  return { lastDealDate: latest, streakDays: Math.max(0, diffIsoDays(yesterday, latest)) };
}

function toMetricNumber(val) {
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function shortDay(isoDate) {
  return isoDate ? isoDate.slice(5) : '';
}

function pickLatestSyncedAt(values) {
  const valid = values.filter((v) => typeof v === 'string' && v.trim() !== '');
  if (!valid.length) return null;
  return valid.sort().at(-1);
}

/* ------------------------------ 核心聚合入口 ------------------------------ */

function buildReferenceTargets(resolvedDate, snapshot) {
  if (resolvedDate.startsWith('2026-12')) {
    return {
      locked100: formatCentsDisplay(LOCKED_100_202612),
      locked140: formatCentsDisplay(LOCKED_140_202612),
      directorRef140: formatCentsDisplay(DIRECTOR_REF_140_202612)
    };
  }
  const periodYm = resolvedDate.slice(0, 7);
  if (!/^2027-(0[1-9]|1[0-2])$/.test(periodYm)) return null;
  const policy = snapshot?.policy || {};
  const mgrSource = policy.managerMonthlyTargetsByMonth?.[periodYm]
    || (policy.targetPeriod === periodYm ? policy.managerMonthlyTargets : null);
  const dirSource = policy.monthlyTargetsByMonth?.[periodYm]
    || (policy.targetPeriod === periodYm ? policy.monthlyTargets : null);
  const salesDepts = DEPARTMENTS.filter((item) => item.salesReconciled);
  const byDept = {};
  const parts100 = [];
  const parts140 = [];
  const partsDir140 = [];
  for (const item of salesDepts) {
    const mgrTiers = Array.isArray(mgrSource?.[item.role]) && mgrSource[item.role].length === 5 ? mgrSource[item.role] : null;
    const dirTiers = Array.isArray(dirSource?.[item.role]) && dirSource[item.role].length === 5 ? dirSource[item.role] : null;
    if (!mgrTiers) continue;
    const t100 = parseYuanToCents(mgrTiers[0]);
    const t130 = parseYuanToCents(mgrTiers[3]);
    const t140 = parseYuanToCents(mgrTiers[4]);
    const d140 = dirTiers ? parseYuanToCents(dirTiers[4]) : null;
    if (t100 === null || t130 === null || t140 === null) continue;
    const shortName = item.dept.replace('部', '');
    byDept[item.dept] = {
      locked100: formatCentsDisplay(t100),
      locked130: formatCentsDisplay(t130),
      locked140: formatCentsDisplay(t140),
      directorRef140: d140 !== null ? formatCentsDisplay(d140) : '待配置'
    };
    parts100.push(`${shortName} ${byDept[item.dept].locked100}`);
    parts140.push(`${shortName} ${byDept[item.dept].locked140}`);
    partsDir140.push(`${shortName} ${byDept[item.dept].directorRef140}`);
  }
  if (Object.keys(byDept).length === 0) return null;
  return {
    period: periodYm,
    locked100: parts100.join(' / '),
    locked140: parts140.join(' / '),
    directorRef140: partsDir140.join(' / '),
    byDept
  };
}

export function buildManagerReportsOverview({
  asOfDate,
  generatedAt = new Date().toISOString(),
  snapshot = null,
  managerReports = null,
  managerReportSourceHealth = null,
  reportDeals = null,
  tasksPayload = null,
  sourceStatus = {}
} = {}) {
  const resolvedDate = isValidIsoDate(asOfDate) ? asOfDate : shanghaiToday();
  const monthStart = `${resolvedDate.slice(0, 7)}-01`;
  const window7dStart = shiftIsoDate(resolvedDate, -7);
  const yesterday = shiftIsoDate(resolvedDate, -1);
  const recent3dStart = shiftIsoDate(resolvedDate, -3);
  const recent5dDays = [5, 4, 3, 2, 1].map((offset) => shiftIsoDate(resolvedDate, -offset));
  const isDec2026 = resolvedDate.startsWith('2026-12');
  const referenceTargets = buildReferenceTargets(resolvedDate, snapshot);

  function resolveTargetsForPeriod(periodYm) {
    if (periodYm === '2026-12') {
      const dec = new Map();
      for (const item of DEPARTMENTS) {
        if (!item.salesReconciled) continue;
        dec.set(item.dept, {
          tier100: LOCKED_100_202612,
          tier130: LOCKED_130_202612,
          tier140: LOCKED_140_202612,
          director140: DIRECTOR_REF_140_202612
        });
      }
      return dec;
    }
    if (!/^2027-(0[1-9]|1[0-2])$/.test(periodYm)) return new Map();
    const policy = snapshot?.policy || {};
    const mgrSource = policy.managerMonthlyTargetsByMonth?.[periodYm]
      || (policy.targetPeriod === periodYm ? policy.managerMonthlyTargets : null);
    const dirSource = policy.monthlyTargetsByMonth?.[periodYm]
      || (policy.targetPeriod === periodYm ? policy.monthlyTargets : null);
    const byDept = new Map();
    for (const item of DEPARTMENTS) {
      if (!item.salesReconciled) continue;
      const mgrTiers = Array.isArray(mgrSource?.[item.role]) && mgrSource[item.role].length === 5 ? mgrSource[item.role] : null;
      const dirTiers = Array.isArray(dirSource?.[item.role]) && dirSource[item.role].length === 5 ? dirSource[item.role] : null;
      if (!mgrTiers) continue;
      const tier100 = parseYuanToCents(mgrTiers[0]);
      const tier130 = parseYuanToCents(mgrTiers[3]);
      const tier140 = parseYuanToCents(mgrTiers[4]);
      const director140 = dirTiers ? parseYuanToCents(dirTiers[4]) : null;
      if (tier100 !== null && tier130 !== null && tier140 !== null) {
        byDept.set(item.dept, { tier100, tier130, tier140, director140 });
      }
    }
    return byDept;
  }

  const currentPeriodYm = resolvedDate.slice(0, 7);
  const currentDeptTargets = resolveTargetsForPeriod(currentPeriodYm);
  const targetsByPeriodCache = new Map([[currentPeriodYm, currentDeptTargets]]);
  const getDeptTargets = (dateStr, dept) => {
    const ym = String(dateStr || '').slice(0, 7);
    if (!targetsByPeriodCache.has(ym)) targetsByPeriodCache.set(ym, resolveTargetsForPeriod(ym));
    return targetsByPeriodCache.get(ym).get(dept) || null;
  };

  // 1. 清洗系统成交（剔除定金并单列）与快报成交
  const { included: systemDeals, excludedDeposits } = normalizeSystemDeals(snapshot?.deals, monthStart, resolvedDate);
  const depositTotalCents = excludedDeposits.reduce((sum, item) => sum + item.amountCents, 0n);
  const { included: cleanReportDeals, unreconciledCount } = normalizeReportDeals(reportDeals, window7dStart, resolvedDate);
  const reports = normalizeManagerReports(managerReports, resolvedDate);
  const monthReports = reports.filter((row) => row.reportDate >= monthStart);

  // 动态合并经理名集合（绝不漏排）
  const managerNames = new Set(DEFAULT_MANAGER_NAMES);
  for (const row of reports) managerNames.add(row.managerName);

  // 按部门+日期索引系统成交
  const sysByDeptDate = new Map();
  const sysMtdByDept = new Map();
  for (const deal of systemDeals) {
    const key = `${deal.dept}\u001f${deal.dealDate}`;
    if (!sysByDeptDate.has(key)) sysByDeptDate.set(key, []);
    sysByDeptDate.get(key).push(deal);
    sysMtdByDept.set(deal.dept, (sysMtdByDept.get(deal.dept) || 0n) + deal.amountCents);
  }
  const sysMtdUntil = (dept, dateStr) => systemDeals
    .filter((d) => d.dept === dept && d.dealDate <= dateStr)
    .reduce((sum, d) => sum + d.amountCents, 0n);

  // 2. 三项双向核账（仅 diff !== 0n 进 redBanners）
  const checks = [];
  const targetDiffByManager = new Map();
  for (const row of monthReports) {
    const dayDeals = sysByDeptDate.get(`${row.dept}\u001f${row.reportDate}`) || [];
    const sysDailyCents = dayDeals.reduce((sum, d) => sum + d.amountCents, 0n);
    const dailyDiffCents = row.selfDailyCents !== null ? row.selfDailyCents - sysDailyCents : null;
    const sysMtdCents = sysMtdUntil(row.dept, row.reportDate);
    const mtdDiffCents = row.selfMtdCents !== null ? row.selfMtdCents - sysMtdCents : null;
    const deptTarget = getDeptTargets(row.reportDate, row.dept);
    const rowLocked140Cents = deptTarget ? deptTarget.tier140 : null;
    const targetDiffCents = row.selfTargetCents !== null && rowLocked140Cents !== null
      ? row.selfTargetCents - rowLocked140Cents
      : null;

    const dealClues = [...dayDeals]
      .sort((a, b) => (a.amountCents > b.amountCents ? -1 : a.amountCents < b.amountCents ? 1 : a.staffName.localeCompare(b.staffName)))
      .map((d) => `${d.staffName} ${formatCentsDisplay(d.amountCents)}元（${d.product}）`);

    const checkItem = {
      row,
      dayDeals,
      sysDailyCents,
      dailyDiffCents,
      sysMtdCents,
      mtdDiffCents,
      targetDiffCents,
      locked140Cents: rowLocked140Cents,
      dealClues
    };
    checks.push(checkItem);

    if (targetDiffCents !== null && targetDiffCents !== 0n) {
      const prev = targetDiffByManager.get(row.managerName) || {
        managerName: row.managerName,
        dept: row.dept,
        reportedCents: row.selfTargetCents,
        diffCents: targetDiffCents,
        locked140Cents: rowLocked140Cents,
        dates: []
      };
      prev.reportedCents = row.selfTargetCents;
      prev.diffCents = targetDiffCents;
      prev.locked140Cents = rowLocked140Cents;
      prev.dates.push(row.reportDate);
      targetDiffByManager.set(row.managerName, prev);
    }
  }

  let discrepancyCount = 0;
  for (const item of checks) {
    if (
      (item.dailyDiffCents !== null && item.dailyDiffCents !== 0n) ||
      (item.mtdDiffCents !== null && item.mtdDiffCents !== 0n) ||
      (item.targetDiffCents !== null && item.targetDiffCents !== 0n)
    ) {
      discrepancyCount += 1;
    }
  }

  const redBanners = [];
  const pairedCrossDays = new Set();

  // 2a. 检测同一经理近 7 日相反符号等额当日差额（跨日疑似错位）
  const dailyDiffChecks = checks.filter(
    (c) => c.row.reportDate >= window7dStart && c.dailyDiffCents !== null && c.dailyDiffCents !== 0n
  );
  for (let i = 0; i < dailyDiffChecks.length; i += 1) {
    const a = dailyDiffChecks[i];
    const keyA = `${a.row.managerName}\u001f${a.row.reportDate}`;
    if (pairedCrossDays.has(keyA)) continue;
    for (let j = i + 1; j < dailyDiffChecks.length; j += 1) {
      const b = dailyDiffChecks[j];
      const keyB = `${b.row.managerName}\u001f${b.row.reportDate}`;
      if (pairedCrossDays.has(keyB)) continue;
      if (
        a.row.dept === b.row.dept &&
        a.row.managerName === b.row.managerName &&
        a.dailyDiffCents + b.dailyDiffCents === 0n &&
        Math.abs(diffIsoDays(b.row.reportDate, a.row.reportDate)) <= 7
      ) {
        pairedCrossDays.add(keyA);
        pairedCrossDays.add(keyB);
        const crossClues = [];
        for (const deal of cleanReportDeals) {
          if (deal.dept === a.row.dept && (deal.dealDate === a.row.reportDate || deal.dealDate === b.row.reportDate)) {
            crossClues.push(`快报 ${shortDay(deal.dealDate)}：${deal.staffName} ${formatCentsDisplay(deal.amountCents)}元（${deal.product}）`);
          }
        }
        for (const deal of [...a.dayDeals, ...b.dayDeals]) {
          crossClues.push(`系统 ${shortDay(deal.dealDate)}：${deal.staffName} ${formatCentsDisplay(deal.amountCents)}元（${deal.product}）`);
        }
        const diffPair = `${formatCentsDisplay(a.dailyDiffCents, { signed: true })} / ${formatCentsDisplay(b.dailyDiffCents, { signed: true })}`;
        redBanners.push({
          id: `cross-${a.row.dept}-${a.row.reportDate}-${b.row.reportDate}`,
          kind: 'cross_day_shift',
          severity: 'danger',
          date: `${shortDay(a.row.reportDate)} / ${shortDay(b.row.reportDate)}`,
          dept: a.row.dept,
          managerName: a.row.managerName,
          headline: `${shortDay(a.row.reportDate)} / ${shortDay(b.row.reportDate)} ｜ ${a.row.dept}·${a.row.managerName} ｜ 当日销售额双向差额，疑似跨日错位`,
          diffAmount: diffPair,
          details: {
            managerReported: `${shortDay(a.row.reportDate)} 报 ${formatCentsDisplay(a.row.selfDailyCents)} 元；${shortDay(b.row.reportDate)} 报 ${formatCentsDisplay(b.row.selfDailyCents)} 元`,
            systemCalculated: `${shortDay(a.row.reportDate)} 算 ${formatCentsDisplay(a.sysDailyCents)} 元；${shortDay(b.row.reportDate)} 算 ${formatCentsDisplay(b.sysDailyCents)} 元`,
            dealClues: crossClues.slice(0, 12),
            crossDayDates: [a.row.reportDate, b.row.reportDate]
          }
        });
        break;
      }
    }
  }

  // 2b. 未被跨日合并的当日/月累差额
  const standaloneDiffChecks = checks
    .filter((c) => {
      const key = `${c.row.managerName}\u001f${c.row.reportDate}`;
      const hasDaily = !pairedCrossDays.has(key) && c.dailyDiffCents !== null && c.dailyDiffCents !== 0n;
      const hasMtd = c.mtdDiffCents !== null && c.mtdDiffCents !== 0n;
      return hasDaily || hasMtd;
    })
    .sort((a, b) => b.row.reportDate.localeCompare(a.row.reportDate));

  for (const item of standaloneDiffChecks) {
    const key = `${item.row.managerName}\u001f${item.row.reportDate}`;
    const hasDaily = !pairedCrossDays.has(key) && item.dailyDiffCents !== null && item.dailyDiffCents !== 0n;
    const kind = hasDaily ? 'daily_diff' : 'mtd_diff';
    const primaryDiff = hasDaily ? item.dailyDiffCents : item.mtdDiffCents;
    const headline = hasDaily
      ? `${shortDay(item.row.reportDate)} ｜ ${item.row.dept}·${item.row.managerName} ｜ 当日销售额待核${item.mtdDiffCents !== null && item.mtdDiffCents !== 0n ? '（同日累计也有差）' : ''}`
      : `${shortDay(item.row.reportDate)} ｜ ${item.row.dept}·${item.row.managerName} ｜ 当日一致但月累存在差额`;
    const detailClues = [...item.dealClues];
    if (item.mtdDiffCents !== null && item.mtdDiffCents !== 0n) {
      detailClues.unshift(`截至 ${item.row.reportDate} 月累：经理报 ${formatCentsDisplay(item.row.selfMtdCents)} 元，系统算 ${formatCentsDisplay(item.sysMtdCents)} 元，差 ${formatCentsDisplay(item.mtdDiffCents, { signed: true })} 元`);
    }
    redBanners.push({
      id: `${kind}-${item.row.dept}-${item.row.reportDate}-${item.row.managerName}`,
      kind,
      severity: 'danger',
      date: shortDay(item.row.reportDate),
      dept: item.row.dept,
      managerName: item.row.managerName,
      headline,
      diffAmount: formatCentsDisplay(primaryDiff, { signed: true }),
      details: {
        managerReported: hasDaily ? `${formatCentsDisplay(item.row.selfDailyCents)} 元（当日）` : `${formatCentsDisplay(item.row.selfMtdCents)} 元（月累）`,
        systemCalculated: hasDaily ? `${formatCentsDisplay(item.sysDailyCents)} 元（当日）` : `${formatCentsDisplay(item.sysMtdCents)} 元（月累）`,
        dealClues: detailClues.slice(0, 12),
        crossDayDates: []
      }
    });
  }

  // 2c. 重复模板目标差（两位经理合并为 1 条 warning 红条，避免挤占真实差额红条位）
  if (targetDiffByManager.size > 0) {
    const entries = [...targetDiffByManager.values()];
    const names = entries.map((e) => e.managerName).join(' & ');
    const diffLabel = entries.map((e) => formatCentsDisplay(e.diffCents, { signed: true })).join(' / ');
    const uniqueLocks = [...new Set(entries.map((e) => e.locked140Cents))];
    const lockSummary = uniqueLocks.length === 1
      ? formatCentsDisplay(uniqueLocks[0])
      : entries.map((e) => `${e.dept} ${formatCentsDisplay(e.locked140Cents)}`).join(' / ');
    redBanners.push({
      id: `target-diff-${resolvedDate.slice(0, 7)}`,
      kind: 'target_diff',
      severity: 'warning',
      date: '本月目标字段',
      dept: entries.length === 1 ? entries[0].dept : '双部门',
      managerName: names,
      headline: `本月目标字段 ｜ ${names} ｜ 重复模板目标差（系统锁 140%：${lockSummary}）`,
      diffAmount: diffLabel,
      details: {
        managerReported: entries.map((e) => `${e.managerName}填 ${formatCentsDisplay(e.reportedCents)} 元`).join('；'),
        systemCalculated: `系统锁定 140%：${lockSummary} 元`,
        dealClues: entries.map((e) => `${e.dept}·${e.managerName}：连续 ${e.dates.length} 天相同（${e.dates.map(shortDay).join('、')}），改一次模板即可收口`),
        crossDayDates: []
      }
    });
  }

  // 2d. report_deals vs snapshot.deals 跨日同金额线索（不重复覆盖已有交叉错位对）
  const sysSigDates = new Map();
  for (const deal of systemDeals) {
    if (deal.dealDate < window7dStart) continue;
    const sig = `${deal.dept}\u001f${deal.staffName}\u001f${deal.product}\u001f${deal.amountCents}`;
    if (!sysSigDates.has(sig)) sysSigDates.set(sig, new Set());
    sysSigDates.get(sig).add(deal.dealDate);
  }
  const seenReportShifts = new Set();
  for (const rDeal of cleanReportDeals) {
    const sig = `${rDeal.dept}\u001f${rDeal.staffName}\u001f${rDeal.product}\u001f${rDeal.amountCents}`;
    const sysDates = [...(sysSigDates.get(sig) || [])].sort();
    if (!sysDates.length || sysDates.includes(rDeal.dealDate)) continue;
    const shiftKey = `${sig}\u001f${rDeal.dealDate}`;
    if (seenReportShifts.has(shiftKey)) continue;
    seenReportShifts.add(shiftKey);
    const alreadyCovered = redBanners.some(
      (b) => b.kind === 'cross_day_shift' && b.dept === rDeal.dept &&
        b.details.crossDayDates.includes(rDeal.dealDate)
    );
    if (alreadyCovered) continue;
    const deptInfo = DEPARTMENTS.find((d) => d.dept === rDeal.dept);
    redBanners.push({
      id: `report-shift-${rDeal.dept}-${rDeal.dealDate}-${rDeal.amountCents}`,
      kind: 'report_unmatched',
      severity: 'warning',
      date: shortDay(rDeal.dealDate),
      dept: rDeal.dept,
      managerName: deptInfo?.defaultManagerName || '部门经理',
      headline: `${shortDay(rDeal.dealDate)} ｜ ${rDeal.dept}·${rDeal.staffName} ｜ 快报与系统存在同金额跨日差异`,
      diffAmount: formatCentsDisplay(rDeal.amountCents),
      details: {
        managerReported: `快报 ${rDeal.dealDate}：${rDeal.staffName} ${formatCentsDisplay(rDeal.amountCents)} 元（${rDeal.product}）`,
        systemCalculated: `系统日期：${sysDates.join('、')}`,
        dealClues: [`快报标记${rDeal.isReconciled ? '已核对' : '未认证'}，请对照原始收款凭证确认归属日期`],
        crossDayDates: [rDeal.dealDate, ...sysDates]
      }
    });
  }

  // 2e. 上游 daily_variance 差额 ≠ 0
  const varianceRows = Array.isArray(snapshot?.meta?.anomalies?.daily_variance)
    ? snapshot.meta.anomalies.daily_variance
    : [];
  for (const row of varianceRows) {
    const diffCents = parseYuanToCents(row?.difference);
    if (diffCents === null || diffCents === 0n) continue;
    const dept = String(row.dept ?? '').trim();
    const staffName = maskPhoneNumbers(row.staff_name ?? '');
    const vDate = String(row.date ?? '').slice(0, 10);
    redBanners.push({
      id: `variance-${dept}-${vDate}-${staffName}`,
      kind: 'daily_variance',
      severity: 'warning',
      date: shortDay(vDate),
      dept,
      managerName: staffName,
      headline: `${shortDay(vDate)} ｜ ${dept}·${staffName} ｜ 同步日核验差额待复核`,
      diffAmount: formatCentsDisplay(diffCents, { signed: true }),
      details: {
        managerReported: `${formatCentsDisplay(parseYuanToCents(row.reported_amount))} 元（上报）`,
        systemCalculated: `${formatCentsDisplay(parseYuanToCents(row.daily_amount))} 元（汇总）`,
        dealClues: ['来源：wecom_sync_meta.anomalies.daily_variance，严禁自动覆盖'],
        crossDayDates: []
      }
    });
  }

  // 3. 28 度任务过滤与汇总
  let tasks28deg;
  let overdueTasksForPrompt = [];
  if (!tasksPayload || typeof tasksPayload !== 'object' || sourceStatus.tasks === 'degraded') {
    tasks28deg = {
      degraded: true,
      excludedNon28degCount: 0,
      counts: { dueToday: 0, overdue: 0, pendingReview: 0, urgentDrafts: 0 },
      items: []
    };
  } else {
    const rawTasks = Array.isArray(tasksPayload.tasks) ? tasksPayload.tasks : [];
    const safeTasks = [];
    let excludedNon28degCount = 0;
    for (const task of rawTasks) {
      if (!task || typeof task !== 'object') continue;
      if (classifyTaskScope(task, managerNames) === 'non_28deg') {
        excludedNon28degCount += 1;
      } else {
        safeTasks.push(task);
      }
    }
    const openTasks = safeTasks.filter((t) => t.status === 'open');
    const overdue = openTasks.filter((t) => t.isOverdue === true || (t.dueDate && String(t.dueDate).slice(0, 10) < resolvedDate));
    const dueToday = openTasks.filter((t) => t.dueDate && String(t.dueDate).slice(0, 10) === resolvedDate && !overdue.includes(t));
    const pendingReview = safeTasks.filter((t) => t.status === 'pending_review');
    const urgentDrafts = safeTasks.filter(
      (t) => t.status === 'draft' && (
        (t.dueDate && String(t.dueDate).slice(0, 10) <= shiftIsoDate(resolvedDate, 1)) ||
        Number(t.draftAgeHours || 0) >= 48
      )
    );
    overdueTasksForPrompt = overdue;
    const pickedItems = [];
    const pushGroup = (list, category) => {
      for (const t of list) {
        if (pickedItems.length >= 12) return;
        pickedItems.push({
          id: String(t.id ?? `${category}-${pickedItems.length}`),
          category,
          title: maskPhoneNumbers(t.title ?? ''),
          assigneeName: maskPhoneNumbers(String(t.assigneeName ?? '').trim() || '未指派'),
          dueDate: t.dueDate ? String(t.dueDate).slice(0, 10) : null
        });
      }
    };
    pushGroup(overdue, 'overdue');
    pushGroup(dueToday, 'due_today');
    pushGroup(pendingReview, 'pending_review');

    tasks28deg = {
      degraded: false,
      excludedNon28degCount,
      counts: {
        dueToday: dueToday.length,
        overdue: overdue.length,
        pendingReview: pendingReview.length,
        urgentDrafts: urgentDrafts.length
      },
      items: pickedItems
    };
  }

  // 4. 一线过程漏斗与异常（严格排除测试账号与全部经理本人）
  const staffRows = Array.isArray(snapshot?.staff) ? snapshot.staff : [];
  const yesterdayLoggedNames = new Set(
    (Array.isArray(snapshot?.yesterdayLogs) ? snapshot.yesterdayLogs : [])
      .map((item) => maskPhoneNumbers(String(item?.staff_name ?? '').trim()))
      .filter(Boolean)
  );
  const metricsByStaff = new Map();
  for (const log of Array.isArray(snapshot?.logs) ? snapshot.logs : []) {
    const logDate = String(log?.log_date ?? '').slice(0, 10);
    if (!isValidIsoDate(logDate) || logDate < monthStart || logDate > resolvedDate) continue;
    const sName = maskPhoneNumbers(String(log?.staff_name ?? '').trim());
    if (!sName) continue;
    if (!metricsByStaff.has(sName)) metricsByStaff.set(sName, {});
    const bucket = metricsByStaff.get(sName);
    const metrics = log?.metrics && typeof log.metrics === 'object' ? log.metrics : {};
    for (const [k, v] of Object.entries(metrics)) {
      bucket[k] = (bucket[k] || 0) + toMetricNumber(v);
    }
  }
  const dealsByStaffDept = new Map();
  for (const deal of systemDeals) {
    const key = `${deal.dept}\u001f${deal.staffName}`;
    if (!dealsByStaffDept.has(key)) dealsByStaffDept.set(key, []);
    dealsByStaffDept.get(key).push(deal);
  }

  const frontlineByDept = new Map(DEPARTMENTS.map((d) => [d.dept, {
    missedYesterday: [],
    zeroDealStreak3d: [],
    highActivityLowSales: []
  }]));

  for (const member of staffRows) {
    if (!member || member.is_test === true || member.active !== true) continue;
    const dept = DEPT_BY_ROLE[member.role];
    const thresholds = HIGH_ACTIVITY_LOW_SALES_THRESHOLDS[member.role];
    if (!dept || !thresholds) continue; // 市场部等非销售角色不进入销售一线漏斗
    const name = maskPhoneNumbers(String(member.name ?? '').trim());
    if (!name || managerNames.has(name)) continue; // 硬隔离：经理本人绝不进入一线名单

    const deptAlerts = frontlineByDept.get(dept);
    if (!yesterdayLoggedNames.has(name)) {
      deptAlerts.missedYesterday.push(name);
    }
    const staffDeals = dealsByStaffDept.get(`${dept}\u001f${name}`) || [];
    const mtdCents = staffDeals.reduce((sum, d) => sum + d.amountCents, 0n);
    const { lastDealDate, streakDays } = computeCompletedZeroStreak(staffDeals.map((d) => d.dealDate), resolvedDate, monthStart);
    if (streakDays >= ZERO_DEAL_ALERT_DAYS) {
      deptAlerts.zeroDealStreak3d.push({ name, days: streakDays, lastDealDate });
    }
    const metrics = metricsByStaff.get(name) || {};
    const th = thresholds;
    if (member.role === 'sales') {
      const resource = metrics['资源'] || 0;
      const phone = metrics['电话'] || 0;
      const visit = metrics['到访'] || 0;
      const isHigh = resource >= th.resourceMin || phone >= th.phoneMin || visit >= th.visitMin;
      if (isHigh && mtdCents < th.salesMaxCents) {
        deptAlerts.highActivityLowSales.push({
          name,
          mtdSales: centsToPlainString(mtdCents),
          mtdSalesDisplay: formatCentsDisplay(mtdCents),
          highlightMetric: `资源 ${resource} · 电话 ${phone} · 到访 ${visit}`
        });
      }
    } else {
      const resource = metrics['资源'] || 0;
      const phone = metrics['电话'] || 0;
      const trial = metrics['体验课'] || 0;
      const priv = metrics['私教课'] || 0;
      const isHigh = resource >= th.resourceMin || phone >= th.phoneMin || trial >= th.trialMin || priv >= th.privateMin;
      if (isHigh && mtdCents < th.salesMaxCents) {
        deptAlerts.highActivityLowSales.push({
          name,
          mtdSales: centsToPlainString(mtdCents),
          mtdSalesDisplay: formatCentsDisplay(mtdCents),
          highlightMetric: `资源 ${resource} · 电话 ${phone} · 体验 ${trial} · 私教 ${priv}`
        });
      }
    }
  }

  for (const alerts of frontlineByDept.values()) {
    alerts.missedYesterday.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    alerts.zeroDealStreak3d.sort((a, b) => b.days - a.days || a.name.localeCompare(b.name, 'zh-CN'));
    alerts.highActivityLowSales.sort((a, b) => (parseYuanToCents(a.mtdSales) < parseYuanToCents(b.mtdSales) ? -1 : 1));
  }

  // 5. 组装三位经理卡片与 1 句确定性问话
  function healthFor(source, deptReports) {
    const health = managerReportSourceHealth?.[source];
    const parsed = Date.parse(health?.last_success_at);
    const syncedAt = Number.isFinite(parsed)
      ? new Date(parsed).toISOString() : pickLatestSyncedAt(deptReports.map((item) => item.syncedAt));
    const through = health?.success_through_date;
    let status = 'unknown';
    if (sourceStatus.managerReports === 'degraded' || /^failed_/.test(health?.status || '')) status = 'degraded';
    else if (health?.status === 'not_configured') status = 'not_configured';
    else if (health?.status === 'ok' && isValidIsoDate(through) && Number.isFinite(parsed)) {
      const expectedDate = shiftIsoDate(shanghaiToday(Date.parse(generatedAt)), -1);
      status = through >= expectedDate && shanghaiToday(parsed) >= expectedDate ? 'fresh' : 'stale';
    }
    return { status, syncedAt };
  }

  const managers = DEPARTMENTS.map(({ dept, defaultManagerName, salesReconciled }) => {
    const deptReports = reports.filter((r) => r.dept === dept);
    const managerName = deptReports.length ? deptReports.at(-1).managerName : defaultManagerName;
    const latest = deptReports.length ? deptReports.at(-1) : null;
    const reportedDates = new Set(deptReports.map((r) => r.reportDate));
    const missingRecent5d = recent5dDays.filter((d) => !reportedDates.has(d));

    const wtCounter = new Map();
    for (const r of deptReports) {
      if (r.reportDate >= recent3dStart && r.reportDate <= resolvedDate) {
        for (const wt of r.workTypes) {
          wtCounter.set(wt, (wtCounter.get(wt) || 0) + 1);
        }
      }
    }
    const workTypes3d = [...wtCounter.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([label, count]) => ({ label, count }));

    const targetDate = latest ? shiftIsoDate(latest.reportDate, 1) : null;
    const isToday = targetDate === resolvedDate;
    const anchorLabel = targetDate
      ? (isToday ? `对应 ${targetDate}（今日）计划` : `对应 ${targetDate} 计划`)
      : '尚无可用日报计划';
    const fullPlanText = latest?.tomorrowPlan || '';
    const anchoredPlan = {
      targetDate,
      isToday,
      anchorLabel,
      summary: fullPlanText ? truncateText(fullPlanText, 48) : '未填报',
      fullText: fullPlanText
    };

    const effort = {
      hoursFilled: Boolean(latest && latest.estimatedHours !== null),
      estimatedHours: latest?.estimatedHours ?? null,
      saturationFilled: Boolean(latest && latest.saturation !== null),
      saturation: latest?.saturation ?? null
    };

    const tdlFiveGrid = evaluateTdlFiveGrid(latest
      ? {
        report_date: latest.reportDate,
        today_work: latest.todayWork,
        tomorrow_plan: latest.tomorrowPlan,
        item_count: latest.itemCount
      }
      : null, { asOfDate: resolvedDate });
    const frontlineAlerts = frontlineByDept.get(dept);

    // 经理本人最新自报单行（与系统精确对比）；非销售部门无销售额口径，不展示以免出现“系统 0”误读
    let selfReportSummary = null;
    if (latest && salesReconciled) {
      const sysDaily = (sysByDeptDate.get(`${dept}\u001f${latest.reportDate}`) || []).reduce((sum, d) => sum + d.amountCents, 0n);
      const sysMtd = sysMtdUntil(dept, latest.reportDate);
      const mtdDiff = latest.selfMtdCents !== null ? latest.selfMtdCents - sysMtd : null;
      const dailyDiff = latest.selfDailyCents !== null ? latest.selfDailyCents - sysDaily : null;
      selfReportSummary = {
        reportDate: latest.reportDate,
        dailyReported: formatCentsDisplay(latest.selfDailyCents),
        dailySystem: formatCentsDisplay(sysDaily),
        dailyDiff: dailyDiff !== null ? formatCentsDisplay(dailyDiff, { signed: true }) : null,
        mtdReported: formatCentsDisplay(latest.selfMtdCents),
        mtdSystem: formatCentsDisplay(sysMtd),
        mtdDiff: mtdDiff !== null ? formatCentsDisplay(mtdDiff, { signed: true }) : null
      };
    }

    // 问经理 1 句话术（确定性优先级：核账差额 > 日报未交/漏填工时 > TDL 缺格 > 一线异常 > 逾期任务）
    const crossBanner = redBanners.find((b) => b.kind === 'cross_day_shift' && b.dept === dept);
    const deptDiffBanner = redBanners.find((b) => (b.kind === 'daily_diff' || b.kind === 'mtd_diff') && b.dept === dept);
    const targetInfo = targetDiffByManager.get(managerName);
    const deptCurrentTarget = currentDeptTargets.get(dept) || null;
    const deptLocked140Cents = targetInfo?.locked140Cents ?? deptCurrentTarget?.tier140 ?? null;
    const deptLocked100Cents = deptCurrentTarget?.tier100 ?? null;
    const targetReminder = targetInfo && deptLocked140Cents !== null
      ? `另外顺手把日报目标从 ${formatCentsDisplay(targetInfo.reportedCents)} 改成 ${formatCentsDisplay(deptLocked140Cents)}。`
      : '';
    const redSlots = tdlFiveGrid.slots.filter((s) => s.status === 'red');
    const deptOverdueTask = overdueTasksForPrompt.find((t) => maskPhoneNumbers(t.assigneeName || '').includes(managerName));

    let copyablePrompt = '';
    if (!salesReconciled) {
      // 市场部等非销售部门：只按日报提交与 TDL 进度对话术，不提及销售额/目标差额
      if (!reportedDates.has(yesterday)) {
        copyablePrompt = `${managerName}，${shortDay(yesterday)} 经理日报还未收到，麻烦今天补交一下并把对应 ${shortDay(resolvedDate)} 的重点动作写清楚。`;
      } else if (redSlots.length > 0) {
        copyablePrompt = `${managerName}，${shortDay(latest.reportDate)} 日报中「${redSlots.map((s) => s.label).join('、')}」暂缺，麻烦补充一下对应 ${shortDay(resolvedDate)} 的衔接安排。`;
      } else {
        copyablePrompt = `${managerName}，${shortDay(latest.reportDate)} 日报已收到，今天按计划推进重点动作，有卡点随时同步。`;
      }
    } else if (crossBanner) {
      copyablePrompt = `${managerName}，${crossBanner.date} ${dept}日报差 ${crossBanner.diffAmount} 元，疑似跨日错位，麻烦和相关员工核对原始收款凭证确认归属日期；${targetReminder || '确认后同步我一声。'}`;
    } else if (deptDiffBanner) {
      copyablePrompt = `${managerName}，${deptDiffBanner.date} ${dept}日报与系统差 ${deptDiffBanner.diffAmount} 元，麻烦对照当日成交明细核清原始凭证；${targetReminder || '确认后同步我一声。'}`;
    } else if (!reportedDates.has(yesterday)) {
      copyablePrompt = `${managerName}，${shortDay(yesterday)} 经理日报还未收到，麻烦今天补交一下并把对应 ${shortDay(resolvedDate)} 的重点动作写清楚。`;
    } else if (!effort.hoursFilled) {
      const mtdCents = sysMtdByDept.get(dept) || 0n;
      const gap100Text = deptLocked100Cents !== null && deptLocked100Cents > mtdCents
        ? `离 100% 线还差 ${formatCentsDisplay(deptLocked100Cents - mtdCents)} 元，`
        : '';
      const focusName = frontlineAlerts.highActivityLowSales[0]?.name;
      const focusClause = focusName ? `今天把 ${focusName} 的陪访排在哪几个小时？` : '今天的预计工时和重点动作分别怎么排？';
      copyablePrompt = `${managerName}，${gap100Text}${focusClause}${targetReminder}`;
    } else if (redSlots.length > 0) {
      copyablePrompt = `${managerName}，${shortDay(latest.reportDate)} 日报中「${redSlots.map((s) => s.label).join('、')}」暂缺，麻烦补充一下对应 ${shortDay(resolvedDate)} 的衔接安排。${targetReminder}`;
    } else if (frontlineAlerts.zeroDealStreak3d.length > 0) {
      copyablePrompt = `${managerName}，${dept}目前有 ${frontlineAlerts.zeroDealStreak3d.length} 人连续 0 单 ≥3 天（最久 ${frontlineAlerts.zeroDealStreak3d[0].name} ${frontlineAlerts.zeroDealStreak3d[0].days} 天），今天打算先带谁突破？`;
    } else if (frontlineAlerts.missedYesterday.length > 0) {
      copyablePrompt = `${managerName}，${dept}昨日有 ${frontlineAlerts.missedYesterday.length} 位一线漏报日报（${frontlineAlerts.missedYesterday.slice(0, 3).join('、')}），麻烦今天追齐。`;
    } else if (deptOverdueTask) {
      copyablePrompt = `${managerName}，28 度任务「${truncateText(deptOverdueTask.title, 20)}」已逾期，今天几点前能反馈进展或凭证？`;
    } else {
      copyablePrompt = `${managerName}，${shortDay(latest.reportDate)} 日报核对一致，今天按计划推进重点动作，有卡点随时同步。`;
    }

    // 手机端第 2 行最重提示摘要
    let topAlertText = '核账一致 · 无一线高优异常';
    let topAlertTone = 'ok';
    if (!salesReconciled) {
      if (!reportedDates.has(yesterday)) {
        topAlertText = `${shortDay(yesterday)} 日报未交 · 不参与销售核账`;
        topAlertTone = 'warning';
      } else if (redSlots.length > 0) {
        topAlertText = `日报已交 · TDL ${redSlots.length} 格待补 · 不参与销售核账`;
        topAlertTone = 'warning';
      } else {
        topAlertText = '日报已交 · 不参与销售核账';
        topAlertTone = 'ok';
      }
    } else if (crossBanner) {
      const zeroSuffix = frontlineAlerts.zeroDealStreak3d.length ? ` · ${frontlineAlerts.zeroDealStreak3d.length} 人连续 0 单` : '';
      topAlertText = `${crossBanner.date} 差 ${crossBanner.diffAmount}（跨日待核）${zeroSuffix}`;
      topAlertTone = 'danger';
    } else if (deptDiffBanner) {
      topAlertText = `${deptDiffBanner.date} 差 ${deptDiffBanner.diffAmount} 元待核凭证`;
      topAlertTone = 'danger';
    } else if (targetInfo && deptLocked140Cents !== null) {
      const missedSuffix = frontlineAlerts.missedYesterday.length ? ` · ${frontlineAlerts.missedYesterday.length} 人昨日漏报` : '';
      topAlertText = `模板目标差 ${formatCentsDisplay(targetInfo.diffCents, { signed: true })}（${formatCentsDisplay(targetInfo.reportedCents)} vs ${formatCentsDisplay(deptLocked140Cents)}）${missedSuffix}`;
      topAlertTone = 'warning';
    } else if (frontlineAlerts.zeroDealStreak3d.length > 0) {
      topAlertText = `${frontlineAlerts.zeroDealStreak3d.length} 人连续 0 单 ≥3 天`;
      topAlertTone = 'danger';
    } else if (frontlineAlerts.missedYesterday.length > 0) {
      topAlertText = `${frontlineAlerts.missedYesterday.length} 人昨日漏报日报`;
      topAlertTone = 'warning';
    }

    return {
      dept,
      managerName,
      salesReconciled,
      sourceHealth: healthFor(salesReconciled ? 'legacy' : 'market', deptReports),
      submission: {
        submittedYesterday: reportedDates.has(yesterday),
        reportedToday: reportedDates.has(resolvedDate),
        latestReportDate: latest?.reportDate ?? null,
        missingRecent5d
      },
      workTypes3d,
      tdlFiveGrid,
      anchoredPlan,
      effort,
      latestTodayWork: latest?.todayWork ?? '',
      selfReportSummary,
      frontlineAlerts,
      topAlertText,
      topAlertTone,
      primaryBannerId: salesReconciled
        ? (crossBanner?.id || deptDiffBanner?.id || (targetInfo ? `target-diff-${resolvedDate.slice(0, 7)}` : null))
        : null,
      copyablePrompt: maskPhoneNumbers(copyablePrompt)
    };
  });

  // 6. 新鲜度与降级状态
  const sources = {
    snapshot: {
      status: sourceStatus.snapshot === 'degraded' ? 'degraded' : (snapshot?.meta?.synced_at ? 'fresh' : 'stale'),
      latestDate: snapshot?.today ?? null,
      syncedAt: snapshot?.meta?.synced_at ?? null
    },
    managerReports: {
      status: managers.some(({ sourceHealth }) => ['degraded', 'not_configured'].includes(sourceHealth.status))
        ? 'degraded'
        : (managers.every(({ sourceHealth }) => sourceHealth.status === 'fresh') ? 'fresh' : 'stale'),
      latestDate: reports.length ? reports.at(-1).reportDate : null,
      syncedAt: pickLatestSyncedAt(reports.map((r) => r.syncedAt))
    },
    reportDeals: {
      status: sourceStatus.reportDeals === 'degraded' ? 'degraded' : 'fresh',
      latestDate: cleanReportDeals.length ? cleanReportDeals.map((d) => d.dealDate).sort().at(-1) : null,
      syncedAt: null
    },
    tasks: {
      status: sourceStatus.tasks === 'degraded' ? 'degraded' : 'fresh',
      latestDate: tasksPayload?.today ? String(tasksPayload.today).slice(0, 10) : null,
      syncedAt: null
    }
  };
  const hasDegraded = Object.values(sources).some((s) => s.status === 'degraded');
  const overallFreshness = hasDegraded ? 'degraded' : (redBanners.length > 0 ? 'needs_review' : 'ok');

  return {
    asOfDate: resolvedDate,
    generatedAt,
    freshness: {
      overall: overallFreshness,
      sources
    },
    referenceTargets,
    reconciliation: {
      discrepancyCount,
      redBanners,
      unreconciledCount,
      excludedDeposits: {
        count: excludedDeposits.length,
        totalAmount: formatCentsDisplay(depositTotalCents)
      }
    },
    managers,
    tasks28deg
  };
}
