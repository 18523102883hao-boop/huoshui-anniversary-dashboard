/**
 * 客户 CRM 系统（P1）统一命名、一级三栏平铺导航与工作台纯函数：
 * - 经营中枢一级菜单 / 页面标题统一「客户 CRM 系统」；
 * - 企业微信内展示标题「28度客户CRM」（文档标题随路由切换，离开 CRM 自动恢复）；
 * - 一级三栏平铺：「今日待办 / 我的客户 / 客户公海」，彻底移除「客户公海内部入口」与「返回统一工作台」夹层；
 * - 旧深链 100% 兼容：?crmTab=today|overdue|mine|pool（含 hash 深链 #/crm-pool?crmTab=...）；
 *   其中 ?crmTab=overdue 落到「今日待办」并自动选中「逾期优先」筛选胶囊；未知值回落「今日待办」（默认全部）；
 * - 今日待办按客户 id 去重并排序：逾期优先 → 今日预约 → 今日待跟 → 未来 7 天到店；
 * - 我的客户搜索 / 意向 / 状态 / 排序纯函数；快捷下次跟进时间预设纯函数；管理看板员工排序纯函数。
 */
export const CRM_MENU_LABEL = '客户 CRM 系统';
export const CRM_WECOM_TITLE = '28度客户CRM';
export const CRM_POOL_ENTRY_LABEL = '客户公海';
export const CRM_BASE_TITLE = '28° 活水泳训 · 管理中枢';

export type CrmTabKey = 'today' | 'mine' | 'pool';
export type CrmLegacyTabKey = 'today' | 'overdue' | 'mine' | 'pool';
export type CrmTodayFilterKey = 'all' | 'overdue' | 'appt' | 'nofirst' | 'week';
export type CrmMineStatusFilter = '' | 'claimed' | 'appointment' | 'converted' | 'invalid_stopped';
export type CrmMineSortKey = 'next' | 'visit' | 'intent';
export type CrmNextPresetKey = 'today_pm' | 'tomorrow_10' | 'three_days' | 'weekend';
export type CrmOwnerSortKey = 'overdue' | 'firstRate' | 'holding';

/** 一级三栏平铺（按展示顺序）；客户公海不再作为内部入口或二级返回页 */
export const CRM_WORKBENCH_TABS: ReadonlyArray<{ key: CrmTabKey; label: string }> = [
  { key: 'today', label: '今日待办' },
  { key: 'mine', label: '我的客户' },
  { key: 'pool', label: '客户公海' }
];

/** 今日待办顶部横滑快捷筛选胶囊（40px 高触控友好） */
export const CRM_TODAY_FILTERS: ReadonlyArray<{ key: CrmTodayFilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'overdue', label: '逾期优先' },
  { key: 'appt', label: '今日预约' },
  { key: 'nofirst', label: '24h 未首跟' },
  { key: 'week', label: '未来 7 天到店' }
];

/** 跟进表单快捷下次跟进时间芯片 */
export const CRM_NEXT_PRESETS: ReadonlyArray<{ key: CrmNextPresetKey; label: string }> = [
  { key: 'today_pm', label: '今天下午' },
  { key: 'tomorrow_10', label: '明天 10:00' },
  { key: 'three_days', label: '3 天后' },
  { key: 'weekend', label: '本周末' }
];

const CRM_TAB_KEYS: readonly CrmLegacyTabKey[] = ['today', 'overdue', 'mine', 'pool'];

function readRawCrmTab(search: string, hash: string): string {
  let raw = new URLSearchParams(String(search || '')).get('crmTab');
  if (raw === null || raw === '') {
    const hashText = String(hash || '');
    const queryAt = hashText.indexOf('?');
    if (queryAt >= 0) raw = new URLSearchParams(hashText.slice(queryAt + 1)).get('crmTab');
  }
  const normalized = String(raw || '').trim().toLowerCase();
  return CRM_TAB_KEYS.includes(normalized as CrmLegacyTabKey) ? normalized : '';
}

/**
 * 解析 CRM 初始一级分区（today | mine | pool）：
 * - 物理路径查询串优先（/assessment/crm-pool?crmTab=pool）；
 * - 其次兼容 HashRouter 旧深链中的查询串（/assessment/#/crm-pool?crmTab=pool）；
 * - 旧 ?crmTab=overdue 合并进「今日待办」（筛选由 resolveCrmTodayFilter 处理）；
 * - 缺省或未知值一律回落「今日待办」，保证默认落地页稳定。
 */
export function resolveCrmTab(search: string = '', hash: string = ''): CrmTabKey {
  const raw = readRawCrmTab(search, hash);
  if (raw === 'mine') return 'mine';
  if (raw === 'pool') return 'pool';
  return 'today';
}

/** 旧 ?crmTab=overdue 深链自动选中「逾期优先」筛选胶囊，其余默认「全部」 */
export function resolveCrmTodayFilter(search: string = '', hash: string = ''): CrmTodayFilterKey {
  return readRawCrmTab(search, hash) === 'overdue' ? 'overdue' : 'all';
}

/** 逾期原因文案（与服务端 CRM_RECYCLE_REASONS 枚举一致） */
export function overdueReasonLabel(kind?: string | null): string {
  if (kind === 'system_no_first_followup_24h') return '24 小时内未首跟';
  if (kind === 'system_no_followup_7d') return '连续 7 天未跟进';
  return '逾期未跟进';
}

/** 文档标题：CRM 路由展示「28度客户CRM」（企微内标题同步），其他路由保持经营中枢原标题 */
export function documentTitleForRoute(route: string): string {
  const normalized = String(route || '').replace(/\/+$/, '') || '/';
  return normalized === '/crm-pool' ? CRM_WECOM_TITLE : CRM_BASE_TITLE;
}

/* ------------------------------ 今日待办（去重 + 排序 + 快捷筛选） ------------------------------ */

export interface CrmTodoLeadLike {
  id: string;
  pool_status?: string;
  overdue?: boolean;
  overdue_kind?: string;
  claimed_at?: string | null;
  next_followup_at?: string | null;
  appointment_at?: string | null;
}

export interface CrmTodayTodoOptions {
  todayFollowupIds: readonly string[];
  todayAppointmentIds: readonly string[];
  today: string;
}

export type CrmTodayCounts = Record<CrmTodayFilterKey, number>;

export interface CrmTodayTodo<T extends CrmTodoLeadLike = CrmTodoLeadLike> {
  /** 去重后的今日待办全集，排序：逾期优先 → 今日预约 → 今日待跟 → 未来 7 天到店 */
  list: T[];
  counts: CrmTodayCounts;
  /** 每个客户命中的分类集合（用于胶囊筛选与徽标展示） */
  flags: Record<string, { overdue: boolean; apptToday: boolean; followupToday: boolean; weekAppt: boolean }>;
}

const DAY_MS = 24 * 3600 * 1000;

function shanghaiDayStartMs(today: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(today || '').trim());
  if (!m) return Number.NaN;
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00+08:00`);
}

function toMs(value?: string | null): number {
  if (!value) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/** appointment_at 是否落在今日 00:00（上海）至未来第 7 天结束之间（含今日） */
export function isAppointmentWithinNextDays(appointmentAt: string | null | undefined, today: string, days = 7): boolean {
  const start = shanghaiDayStartMs(today);
  const at = toMs(appointmentAt);
  if (!Number.isFinite(start) || !Number.isFinite(at)) return false;
  return at >= start && at < start + (days + 1) * DAY_MS;
}

/** 今日预约：优先使用服务端 todayAppointmentIds，同时兜底 appointment_at 落在今日（上海） */
export function isAppointmentToday(appointmentAt: string | null | undefined, today: string): boolean {
  const start = shanghaiDayStartMs(today);
  const at = toMs(appointmentAt);
  if (!Number.isFinite(start) || !Number.isFinite(at)) return false;
  return at >= start && at < start + DAY_MS;
}

function cmpTimeAsc(a?: string | null, b?: string | null): number {
  const am = toMs(a);
  const bm = toMs(b);
  const av = Number.isFinite(am) ? am : Number.POSITIVE_INFINITY;
  const bv = Number.isFinite(bm) ? bm : Number.POSITIVE_INFINITY;
  if (av === bv) return 0;
  return av < bv ? -1 : 1;
}

/**
 * 构建今日待办：
 * 数据范围 = 逾期客户 ∪ 今日待跟 ∪ 今日预约 ∪ 未来 7 天预约，按客户 id 去重；
 * 排序 = 逾期优先（按领取/逾期时间） → 今日预约 → 今日待跟 → 未来 7 天到店。
 */
export function buildTodayTodo<T extends CrmTodoLeadLike>(leads: readonly T[], options: CrmTodayTodoOptions): CrmTodayTodo<T> {
  const followupSet = new Set((options.todayFollowupIds || []).map(String));
  const appointmentSet = new Set((options.todayAppointmentIds || []).map(String));
  const today = options.today;
  const flags: CrmTodayTodo['flags'] = {};
  const rows: Array<{ lead: T; rank: number; time: string | null }> = [];
  const seen = new Set<string>();
  const counts: CrmTodayCounts = { all: 0, overdue: 0, appt: 0, nofirst: 0, week: 0 };

  for (const lead of leads) {
    if (!lead || !lead.id || seen.has(lead.id)) continue;
    seen.add(lead.id);
    // 今日待办仅面向当前在库（claimed）客户
    if (lead.pool_status && lead.pool_status !== 'claimed') continue;
    const overdue = Boolean(lead.overdue);
    const apptToday = appointmentSet.has(lead.id) || isAppointmentToday(lead.appointment_at, today);
    const followupToday = followupSet.has(lead.id);
    const weekAppt = isAppointmentWithinNextDays(lead.appointment_at, today, 7);
    const nofirst = overdue && lead.overdue_kind === 'system_no_first_followup_24h';
    flags[lead.id] = { overdue, apptToday, followupToday, weekAppt };
    if (overdue) counts.overdue += 1;
    if (apptToday) counts.appt += 1;
    if (nofirst) counts.nofirst += 1;
    if (weekAppt) counts.week += 1;
    if (!overdue && !apptToday && !followupToday && !weekAppt) continue;
    counts.all += 1;
    let rank = 0;
    let time: string | null = null;
    if (overdue) {
      rank = 0;
      time = lead.claimed_at || lead.next_followup_at || null;
    } else if (apptToday) {
      rank = 1;
      time = lead.appointment_at || null;
    } else if (followupToday) {
      rank = 2;
      time = lead.next_followup_at || null;
    } else {
      rank = 3;
      time = lead.appointment_at || null;
    }
    rows.push({ lead, rank, time });
  }

  rows.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.rank === 0) {
      // 逾期优先：先按领取时间先后（越早领取越优先），再按下次跟进时间
      const claimCmp = cmpTimeAsc(a.lead.claimed_at || a.time, b.lead.claimed_at || b.time);
      if (claimCmp !== 0) return claimCmp;
      return cmpTimeAsc(a.lead.next_followup_at, b.lead.next_followup_at) || String(a.lead.id).localeCompare(String(b.lead.id));
    }
    const timeCmp = cmpTimeAsc(a.time, b.time);
    if (timeCmp !== 0) return timeCmp;
    return String(a.lead.id).localeCompare(String(b.lead.id));
  });

  return { list: rows.map((row) => row.lead), counts, flags };
}

/** 按快捷筛选胶囊过滤今日待办（保持去重与既有排序） */
export function filterTodayTodo<T extends CrmTodoLeadLike>(todo: CrmTodayTodo<T>, filter: CrmTodayFilterKey): T[] {
  if (filter === 'all') return todo.list;
  return todo.list.filter((lead) => {
    const flag = todo.flags[lead.id];
    if (!flag) return false;
    if (filter === 'overdue') return flag.overdue;
    if (filter === 'appt') return flag.apptToday;
    if (filter === 'nofirst') return flag.overdue && lead.overdue_kind === 'system_no_first_followup_24h';
    if (filter === 'week') return flag.weekAppt;
    return true;
  });
}

/* ------------------------------ 我的客户（搜索 / 筛选 / 排序） ------------------------------ */

export interface CrmMineLeadLike {
  id: string;
  pool_status?: string;
  name?: string;
  name_masked?: string;
  phone?: string;
  phone_masked?: string;
  source_channel?: string;
  ticket_types?: string[];
  intent_level?: string;
  appointment_at?: string | null;
  next_followup_at?: string | null;
  last_visit_at?: string | null;
}

export interface CrmMineQuery {
  search?: string;
  intent?: string;
  status?: CrmMineStatusFilter;
  sort?: CrmMineSortKey;
}

/** 姓名 / 手机号或尾号 / 票型 / 来源 统一搜索（大小写不敏感） */
export function matchesLeadSearch(lead: CrmMineLeadLike, keyword: string): boolean {
  const raw = String(keyword || '').trim().toLowerCase();
  if (!raw) return true;
  const haystack = [
    lead.name, lead.name_masked, lead.phone, lead.phone_masked,
    lead.source_channel, ...(Array.isArray(lead.ticket_types) ? lead.ticket_types : [])
  ].map((item) => String(item || '')).join(' ').toLowerCase();
  if (haystack.includes(raw)) return true;
  // 允许用纯数字尾号命中脱敏手机号（如输入 0215 命中 139****0215）
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 3 && /^[\d\s-]+$/.test(raw)) {
    return String(lead.phone_masked || '').includes(digits) || String(lead.phone || '').includes(digits);
  }
  return false;
}

export function intentSortRank(intent?: string | null): number {
  if (intent === 'high') return 4;
  if (intent === 'medium') return 3;
  if (intent === 'low') return 2;
  if (intent === 'none') return 1;
  return 0;
}

/** 我的客户「跟进中」列表过滤 + 排序（作用于当前在库客户） */
export function queryMineLeads<T extends CrmMineLeadLike>(leads: readonly T[], query: CrmMineQuery = {}): T[] {
  const status = query.status || '';
  const keyword = query.search || '';
  const intent = query.intent || '';
  if (status === 'converted' || status === 'invalid_stopped') return [];
  const filtered = leads.filter((lead) => {
    if (!matchesLeadSearch(lead, keyword)) return false;
    if (intent === 'pending') { if ((lead.intent_level || '') !== '') return false; }
    else if (intent && (lead.intent_level || '') !== intent) return false;
    if (status === 'appointment') return Boolean(lead.appointment_at);
    return true;
  });
  const sort = query.sort || 'next';
  return filtered.slice().sort((a, b) => {
    if (sort === 'visit') {
      const cmp = cmpTimeDesc(a.last_visit_at, b.last_visit_at);
      if (cmp !== 0) return cmp;
      return String(a.id).localeCompare(String(b.id));
    }
    if (sort === 'intent') {
      const diff = intentSortRank(b.intent_level) - intentSortRank(a.intent_level);
      if (diff !== 0) return diff;
      const next = cmpTimeAsc(a.next_followup_at, b.next_followup_at);
      if (next !== 0) return next;
      return String(a.id).localeCompare(String(b.id));
    }
    // 默认：下次跟进时间由近到远（未设置排后）
    const next = cmpTimeAsc(a.next_followup_at, b.next_followup_at);
    if (next !== 0) return next;
    return String(a.id).localeCompare(String(b.id));
  });
}

/** 我的客户「已成交 / 已停联」历史列表过滤（保留服务端分页顺序） */
export function queryClosedLeads<T extends CrmMineLeadLike>(leads: readonly T[], query: CrmMineQuery = {}): T[] {
  const keyword = query.search || '';
  const intent = query.intent || '';
  const status = query.status || '';
  return leads.filter((lead) => {
    if (status === 'claimed' || status === 'appointment') return false;
    if (status === 'converted' && lead.pool_status !== 'converted') return false;
    if (status === 'invalid_stopped' && lead.pool_status !== 'invalid_stopped') return false;
    if (intent === 'pending') { if ((lead.intent_level || '') !== '') return false; }
    else if (intent && (lead.intent_level || '') !== intent) return false;
    return matchesLeadSearch(lead, keyword);
  });
}

function cmpTimeDesc(a?: string | null, b?: string | null): number {
  const am = toMs(a);
  const bm = toMs(b);
  const av = Number.isFinite(am) ? am : Number.NEGATIVE_INFINITY;
  const bv = Number.isFinite(bm) ? bm : Number.NEGATIVE_INFINITY;
  if (av === bv) return 0;
  return av > bv ? -1 : 1;
}

/* ------------------------------ 快捷下次跟进时间 ------------------------------ */

function pad2(n: number): string { return String(n).padStart(2, '0'); }

export function formatLocalInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 快捷下次跟进时间芯片 → datetime-local 值（本地时区） */
export function nextFollowupPresetValue(key: CrmNextPresetKey, now: Date = new Date()): string {
  const base = new Date(now.getTime());
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0);
  if (key === 'today_pm') {
    const afternoon = new Date(d.getTime());
    afternoon.setHours(15, 0, 0, 0);
    const minAllowed = base.getTime() + 30 * 60 * 1000;
    if (afternoon.getTime() < minAllowed) {
      // 已过下午 15:00：落到今天 2 小时后并取整到 30 分钟
      const later = new Date(minAllowed);
      later.setMinutes(Math.ceil(later.getMinutes() / 30) * 30, 0, 0);
      return formatLocalInput(later);
    }
    return formatLocalInput(afternoon);
  }
  if (key === 'tomorrow_10') {
    const next = new Date(d.getTime());
    next.setDate(next.getDate() + 1);
    next.setHours(10, 0, 0, 0);
    return formatLocalInput(next);
  }
  if (key === 'three_days') {
    const next = new Date(d.getTime());
    next.setDate(next.getDate() + 3);
    next.setHours(10, 0, 0, 0);
    return formatLocalInput(next);
  }
  // 本周末：下一次周六 10:00（若今天就是周六且未过 10:00 则取今天）
  const day = d.getDay(); // 0 周日 ... 6 周六
  let addDays = (6 - day + 7) % 7;
  const weekend = new Date(d.getTime());
  weekend.setDate(weekend.getDate() + addDays);
  weekend.setHours(10, 0, 0, 0);
  if (weekend.getTime() <= base.getTime()) {
    addDays += 7;
    weekend.setDate(weekend.getDate() + 7);
  }
  return formatLocalInput(weekend);
}

/* ------------------------------ 团队管理排序 ------------------------------ */

export interface CrmOwnerStatLike {
  owner_id: string;
  owner_name: string;
  claimed_total: number;
  first_followup_24h: number;
  holding: number;
  overdue_total: number;
  converted_total?: number;
}

/** 24h 首跟率 = 24h 内首跟达标数 / 当前归属主档（在库 + 已成交）；无基数按 0 */
export function ownerFirstFollowupRate(row: Pick<CrmOwnerStatLike, 'first_followup_24h' | 'holding' | 'converted_total'>): number {
  const base = Math.max(0, Number(row.holding) || 0) + Math.max(0, Number(row.converted_total) || 0);
  if (!base) return 0;
  return Math.max(0, Math.min(1, (Number(row.first_followup_24h) || 0) / base));
}

/** 团队管理员工表现排序：逾期数 / 24h首跟率 / 在库数（降序，稳定按姓名兜底） */
export function sortOwnerStats<T extends CrmOwnerStatLike>(owners: readonly T[], sort: CrmOwnerSortKey): T[] {
  return owners.slice().sort((a, b) => {
    let diff = 0;
    if (sort === 'overdue') diff = (Number(b.overdue_total) || 0) - (Number(a.overdue_total) || 0);
    else if (sort === 'holding') diff = (Number(b.holding) || 0) - (Number(a.holding) || 0);
    else diff = ownerFirstFollowupRate(b) - ownerFirstFollowupRate(a);
    if (diff !== 0) return diff;
    return String(a.owner_name || a.owner_id).localeCompare(String(b.owner_name || b.owner_id), 'zh-CN');
  });
}

/* ------------------------------ 保存并下一位 ------------------------------ */

/**
 * 保存并下一位：根据最新可见列表挑选下一位客户。
 * - 空列表 → null；
 * - 当前客户已不在列表内（如完成跟进后移出「今日待办」）→ 回到剩余列表首位；
 * - 仅剩当前客户一位 → null；
 * - 仍在列表内 → 循环取下一位（末尾回绕；若下一位等于当前客户也返回 null）。
 */
export function pickNextLeadId(ids: readonly string[], currentId: string | null): string | null {
  if (!Array.isArray(ids) || ids.length === 0) return null;
  const current = currentId || null;
  const idx = current ? ids.indexOf(current) : -1;
  if (idx < 0) return ids[0] || null;
  if (ids.length <= 1) return null;
  const next = ids[(idx + 1) % ids.length] || null;
  return next && next !== current ? next : null;
}
