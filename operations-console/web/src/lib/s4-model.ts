/**
 * S4 经营首页确定性计算引擎（纯函数 + BigInt 精确口径）
 * 与经营仓既有统计口径 / 旧业绩看板保持一致：
 * - 剔除测试账号与零元占位单；定金计入全馆总实绩 + 归属员工个人实绩，不计入部门卡片；
 * - 时间进度与目标完成率分列展示；核账待核优先于部门互差；差额只读标方向不推断原因；
 * - 五档目标档位（100/110/120/130/140）线性折算日需；经理范围由服务端快照切片决定，不显示「双部门合计」。
 */

export interface PerfVariance {
  date: string;
  staff_name: string;
  dept: string;
  daily_amount: string;
  reported_amount: string;
  difference: string;
}

export interface PerfSnapshot {
  scope: 'director' | 'manager';
  today: string;
  staff: { id: string; name: string; role: string; active: boolean; is_test?: boolean; exclude_ranking?: boolean }[];
  meta: {
    synced_at?: string;
    range_start?: string;
    range_end?: string;
    anomalies?: {
      blank_rows?: number;
      unknown_staff?: unknown[];
      merged_accounts?: unknown[];
      account_checks?: unknown[];
      daily_variance?: PerfVariance[];
    };
  } | null;
  deals: { dept: string; staff_name: string; deal_date: string; product?: string; card_type?: string; attribute?: string; amount: string }[];
  targets: { scope: string; staff_id: string; target_value: string }[];
  logs: { staff_name: string; log_date: string; metrics: Record<string, number> }[];
  yesterdayLogs: { staff_name: string }[];
  policy: {
    december: { tier: number; amount: string; baseline: string };
    annualTargets: Record<string, (string | null)[]>;
    monthlyTargets?: Record<string, (string | null)[]>;
    managerMonthlyTargets?: Record<string, (string | null)[]>;
    monthlyTargetsByMonth?: Record<string, Record<string, (string | null)[]>>;
    managerMonthlyTargetsByMonth?: Record<string, Record<string, (string | null)[]>>;
    targetPeriod?: string;
    annualPersonalTargets: Record<string, string>;
    workloadMetrics: Record<string, string[]>;
    reportLive?: boolean;
    reportPending?: boolean;
  };
}

export interface MoneyDecimal {
  scale: number;
  factor: bigint;
  parse: (value: string | number | null | undefined) => bigint;
  text: (value: bigint | null | undefined) => string;
  currency: (value: bigint | null | undefined) => string;
  chart: (value: bigint) => number;
}

export const S4_DEPARTMENTS = Object.freeze([
  { name: '泳训部', role: 'coach' },
  { name: '会籍部', role: 'sales' }
]);
export const S4_TIERS = Object.freeze([100, 110, 120, 130, 140]);

const DAY_MS = 86400000;
const intFormatter = new Intl.NumberFormat('zh-CN');
const syncFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

export const asDate = (key: string): number => new Date(key + 'T00:00:00Z').getTime();
export const dayDistance = (start: string, end: string): number => (asDate(end) - asDate(start)) / DAY_MS;
export const shiftDay = (day: string, distance: number): string => new Date(asDate(day) + distance * DAY_MS).toISOString().slice(0, 10);
export const absoluteBig = (value: bigint): bigint => (value < 0n ? -value : value);
export const missingBig = (actual: bigint, goal: bigint | null): bigint | null => (goal == null ? null : goal > actual ? goal - actual : 0n);
export const rateBig = (actual: bigint, goal: bigint | null): number | null => (goal != null && goal > 0n ? Number(actual) / Number(goal) : null);
export const percentText = (value: number | null): string => (value == null ? '—' : (value * 100).toFixed(1) + '%');
export const formatBjTimestamp = (iso?: string | null): string => (iso && Number.isFinite(Date.parse(iso)) ? syncFormatter.format(new Date(iso)) : '—');
export const compareMoney = (a: bigint, b: bigint): number => (a === b ? 0 : a > b ? 1 : -1);

export function moneyFormat(values: (string | number | null | undefined)[]): MoneyDecimal {
  const decimals = (v: string | number | null | undefined) => (String(v ?? '').split('.')[1] || '').length;
  const scale = values.reduce<number>((max, v) => Math.max(max, decimals(v)), 0);
  const factor = 10n ** BigInt(scale);
  const parse = (value: string | number | null | undefined): bigint => {
    const str = String(value ?? '0').trim().replace(/,/g, '');
    if (!str || str === 'null' || str === 'undefined') return 0n;
    const neg = str.startsWith('-');
    const clean = neg ? str.slice(1) : str;
    const [whole = '0', fraction = ''] = clean.split('.');
    const digits = BigInt((whole || '0') + fraction.padEnd(scale, '0').slice(0, scale));
    return neg ? -digits : digits;
  };
  const text = (value: bigint | null | undefined): string => {
    if (value == null) return '—';
    const digits = absoluteBig(value);
    const fraction = scale > 0 ? (digits % factor).toString().padStart(scale, '0').replace(/0+$/, '') : '';
    const whole = intFormatter.format(digits / factor);
    return (value < 0n ? '−' : '') + whole + (fraction ? '.' + fraction : '');
  };
  const currency = (value: bigint | null | undefined): string => (value == null ? '—' : '¥' + text(value));
  const chart = (value: bigint): number => Number(value) / Number(factor);
  return { scale, factor, parse, text, currency, chart };
}

export function computeDailyRunRate(target: bigint | null, actual: bigint, remainDays: number): number | null {
  if (target == null || remainDays <= 0) return null;
  if (actual >= target) return 0;
  return Math.round(Number((target - actual) / BigInt(remainDays)) / 100);
}

export function formatVarianceDirection(decimal: MoneyDecimal, diffStr: string): { dir: string; signText: string; tone: 'warn' | 'ok' } {
  const val = decimal.parse(diffStr);
  if (val > 0n) return { dir: '逐单高于日报', signText: `+${decimal.currency(val)}`, tone: 'warn' };
  if (val < 0n) return { dir: '逐单低于日报', signText: `−${decimal.currency(absoluteBig(val))}`, tone: 'warn' };
  return { dir: '与日报持平', signText: '¥0', tone: 'ok' };
}

interface Period { start: string; end: string }

export function rangeBounds(today: string, basePeriod: Period, range: string): [string, string] {
  const clampDay = (d: string) => (d < basePeriod.start ? basePeriod.start : d >= basePeriod.end ? shiftDay(basePeriod.end, -1) : d);
  if (range === 'month' || range === 'year') return [basePeriod.start, shiftDay(basePeriod.end, -1)];
  const base = clampDay(today);
  if (range === 'yesterday') {
    const y = shiftDay(base, -1);
    const yy = y < basePeriod.start ? basePeriod.start : y;
    return [yy, yy];
  }
  const dow = (new Date(base + 'T00:00:00Z').getUTCDay() + 6) % 7;
  const mon = shiftDay(base, -dow);
  return [mon < basePeriod.start ? basePeriod.start : mon, base];
}

function summarizeWork(logs: PerfSnapshot['logs']): Map<string, { days: number; metrics: Map<string, number> }> {
  const latest = new Map<string, PerfSnapshot['logs'][number]>();
  for (const log of logs) latest.set(JSON.stringify([log.staff_name, log.log_date]), log);
  const staff = new Map<string, { days: number; metrics: Map<string, number> }>();
  for (const { staff_name, metrics } of latest.values()) {
    if (!staff.has(staff_name)) staff.set(staff_name, { days: 0, metrics: new Map() });
    const work = staff.get(staff_name)!;
    work.days += 1;
    for (const [key, value] of Object.entries(metrics || {})) {
      if (value != null && value !== ('' as unknown) && Number.isFinite(Number(value))) {
        work.metrics.set(key, (work.metrics.get(key) || 0) + Number(value));
      }
    }
  }
  return staff;
}

export interface S4StaffRow {
  id: string;
  name: string;
  role: string;
  active: boolean;
  dept: { name: string; role: string } | null;
  goal: bigint | null;
  actual: bigint;
  deptAmt: bigint;
  depAmt: bigint;
  dealCount: number;
  deptDealCount: number;
  depositDealCount: number;
  lastDeal: string | null;
  daysSince: number;
  work: { days: number; metrics: Map<string, number> } | null;
  effortScore: number | null;
}

export interface S4DeptSummary {
  name: string;
  role: string;
  goal: bigint | null;
  actual: bigint;
  count: number;
  days: Map<string, bigint>;
  employees: Map<string, bigint>;
  products: Map<string, bigint>;
  productCounts: Map<string, bigint>;
  types: Map<string, number>;
}

export interface S4TierRow {
  tier: number;
  target: bigint | null;
  done: number | null;
  pace: number | null;
  hit: boolean;
  gap: bigint | null;
  daily: number | null;
}

export interface S4TierGroup {
  name: string;
  role?: string;
  total?: boolean;
  annual?: boolean;
  configured?: boolean;
  goal?: bigint | null;
  actual?: bigint;
  rows?: S4TierRow[];
  levels?: { tier: number; goals: (bigint | null)[]; total: bigint | null; done: number | null; gap: bigint | null; daily: number | null }[];
}

export interface S4YesterdaySummary {
  date: string;
  total: bigint;
  count: number;
  depositActual: bigint;
  depositCount: number;
  byDept: Map<string, { actual: bigint; count: number }>;
  hasData: boolean;
}

export interface S4Balance {
  ok: boolean;
  moneyOk: boolean;
  countOk: boolean;
  typeCountOk: boolean;
  allActual: string;
  deptSum: string;
  depositSum: string;
  depositCount: number;
  staffSum: string;
  productSum: string;
  trendSum: string;
  allCount: number;
  deptCount: number;
  staffDealCount: number;
  deficitVsRateDifferent: boolean;
  maxDeficitName: string | null;
  minRateName: string | null;
  hasZeroPlaceholder: boolean;
  hasTestDeal: boolean;
}

export interface S4Model {
  scope: 'director' | 'manager';
  view: 'month' | 'year';
  range: 'month' | 'week' | 'yesterday';
  period: Period;
  yearLabel: string;
  yearStart: string;
  today: string;
  yesterday: string;
  workMonth: string;
  totalDays: number;
  elapsedDays: number;
  remainDays: number;
  timeProgress: number;
  allActual: bigint;
  allGoal: bigint | null;
  depositTotal: bigint;
  depositCount: number;
  completion: number | null;
  paceRate: number | null;
  lagging: boolean;
  paceLagPp: number;
  decimal: MoneyDecimal;
  summaries: S4DeptSummary[];
  tierGroups: S4TierGroup[];
  annualConfigured: boolean;
  ranking: S4StaffRow[];
  deals: PerfSnapshot['deals'];
  missed: { name: string }[];
  meta: PerfSnapshot['meta'];
  variances: PerfVariance[];
  verifyStatus: string;
  verifyTone: 'ok' | 'warn';
  isGreen: boolean;
  policy: PerfSnapshot['policy'];
  workloadMetrics: Record<string, string[]>;
  chartDays: string[];
  trendSeries: {
    days: string[];
    byDeptDaily: Record<string, (number | null)[]>;
    byDeptCum: Record<string, (number | null)[]>;
    allDaily: (number | null)[];
    allCum: (number | null)[];
  };
  yesterdaySummary: S4YesterdaySummary;
  maxGaps: {
    deptGap: { lead: S4DeptSummary | null; lag: S4DeptSummary | null; pp: number; amount: bigint };
    staffDeficit: (S4StaffRow & { deficit: bigint; completionRate: number }) | null;
    minRateStaff: (S4StaffRow & { deficit: bigint; completionRate: number }) | null;
    deptSpreads: { dept: S4DeptSummary; top: S4StaffRow | null; bottom: S4StaffRow | null; spread: bigint; reached: number; hasGoals: boolean; filled: number }[];
    longestIdle: S4StaffRow | null;
    topVariance: PerfVariance | null;
  };
  idleSorted: S4StaffRow[];
  unfilledList: S4StaffRow[];
  balance: S4Balance;
}

export function buildS4Model(snapshot: PerfSnapshot, requestedView: string, requestedRange: string): S4Model {
  const scope: 'director' | 'manager' = snapshot.scope === 'manager' ? 'manager' : 'director';
  const safeView: 'month' | 'year' = requestedView === 'year' ? 'year' : 'month';
  const safeRange: 'month' | 'week' | 'yesterday' = safeView === 'year' ? 'month' : (['month', 'week', 'yesterday'].includes(requestedRange) ? requestedRange as 'month' | 'week' | 'yesterday' : 'month');
  const today = snapshot.today;
  const todayYear = Number(today.slice(0, 4));
  const targetYear = todayYear === 2027 ? 2027 : todayYear + 1;
  const yearStart = `${targetYear}-01-01`;
  const yearEnd = `${targetYear + 1}-01-01`;
  const yearLabel = `${targetYear} 全年`;
  const monthEnd = (() => {
    const [y, m] = today.split('-').map(Number);
    return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  })();
  const basePeriod: Period = safeView === 'year' ? { start: yearStart, end: yearEnd } : { start: today.slice(0, 7) + '-01', end: monthEnd };
  const [rangeStart, rangeEnd] = rangeBounds(today, basePeriod, safeRange);
  const period: Period = safeRange === 'month' || safeView === 'year' ? basePeriod : { start: rangeStart, end: shiftDay(rangeEnd, 1) };
  const todayInView = today < basePeriod.start ? basePeriod.start : today >= basePeriod.end ? shiftDay(basePeriod.end, -1) : today;
  const workMonth = todayInView.slice(0, 7) + '-01';
  const yesterday = shiftDay(today, -1);
  const anomalies = snapshot.meta?.anomalies || {};
  const policy = today.startsWith('2027-') && snapshot.policy.targetPeriod !== today.slice(0, 7)
    ? { ...snapshot.policy, annualTargets: {}, monthlyTargets: {}, managerMonthlyTargets: {}, monthlyTargetsByMonth: {}, managerMonthlyTargetsByMonth: {} }
    : snapshot.policy;
  const dealsRaw = Array.isArray(snapshot.deals) ? snapshot.deals : [];
  const staffRaw = Array.isArray(snapshot.staff) ? snapshot.staff : [];
  const targetsRaw = Array.isArray(snapshot.targets) ? snapshot.targets : [];
  const logsRaw = Array.isArray(snapshot.logs) ? snapshot.logs : [];
  const yesterdayLogsRaw = Array.isArray(snapshot.yesterdayLogs) ? snapshot.yesterdayLogs : [];

  const decimal = moneyFormat([
    ...dealsRaw.map((d) => d.amount),
    ...targetsRaw.map((t) => t.target_value),
    ...Object.values(policy.annualPersonalTargets || {}),
    policy.december?.baseline,
    ...Object.values(policy.annualTargets || {}).flat().filter((v): v is string => Boolean(v)),
    ...Object.values(policy.monthlyTargets || {}).flat().filter((v): v is string => Boolean(v)),
    ...((anomalies.daily_variance || []) as PerfVariance[]).flatMap((e) => [e.daily_amount, e.reported_amount, e.difference]),
    '0.00'
  ]);

  // 可见部门：总监=双部门；经理=快照内实际存在员工的部门（服务端已按经理范围切片），绝不含双部门合计
  const managerVisibleDepts = S4_DEPARTMENTS.filter((dept) => staffRaw.some((p) => !p.is_test && p.role === dept.role));
  const visibleDepts = scope === 'director' ? [...S4_DEPARTMENTS] : (managerVisibleDepts.length ? managerVisibleDepts : [S4_DEPARTMENTS[0]]);

  const explicitMonth = today.startsWith('2027-');
  const deptGoals = new Map<string, bigint>();
  for (const dept of visibleDepts) {
    const value = explicitMonth ? policy.monthlyTargets?.[dept.role]?.[0] : policy.december?.baseline;
    if (value != null) deptGoals.set(dept.name, decimal.parse(value));
  }
  const personGoals = new Map<string, bigint>(
    targetsRaw.filter((r) => r.scope === 'person' && r.target_value != null).map((r) => [r.staff_id, decimal.parse(r.target_value)])
  );
  if (safeRange !== 'month' && safeView !== 'year') {
    const monthDays = BigInt(Math.max(1, dayDistance(basePeriod.start, basePeriod.end)));
    const rangeDays = BigInt(Math.max(1, dayDistance(period.start, period.end)));
    const scale = (v: bigint) => (v * rangeDays) / monthDays;
    deptGoals.forEach((v, k) => deptGoals.set(k, scale(v)));
    personGoals.forEach((v, k) => personGoals.set(k, scale(v)));
  }

  const tests = new Set(staffRaw.filter((p) => p.is_test).map((p) => p.name));
  // 首页口径仅统计可见业务部门（泳训部/会籍部）与定金：市场部及其他非业务部门一律不计入金额、目标、缺口、日需、趋势与排行。
  const countableDepts = new Set<string>([...visibleDepts.map((dept) => dept.name), '定金']);
  const eligibleDeals = dealsRaw.filter((d) => !tests.has(d.staff_name) && d.amount != null && decimal.parse(d.amount) > 0n && countableDepts.has(d.dept));

  const summaries: S4DeptSummary[] = visibleDepts.map((dept) => ({
    name: dept.name,
    role: dept.role,
    goal: safeView === 'year'
      ? (policy.annualTargets?.[dept.role]?.[0] == null ? null : decimal.parse(policy.annualTargets[dept.role][0]))
      : (deptGoals.get(dept.name) ?? null),
    actual: 0n, count: 0, days: new Map(), employees: new Map(), products: new Map(), productCounts: new Map(),
    types: new Map([['新客', 0], ['老客', 0], ['未标注', 0]])
  }));
  const byDepartment = new Map(summaries.map((d) => [d.name, d]));
  const increment = (map: Map<string, bigint>, key: string, value: bigint) => map.set(key, (map.get(key) ?? 0n) + value);

  for (const deal of eligibleDeals) {
    const dept = byDepartment.get(deal.dept);
    if (!dept) continue;
    const amt = decimal.parse(deal.amount);
    dept.actual += amt;
    dept.count += 1;
    increment(dept.days, deal.deal_date, amt);
    increment(dept.employees, deal.staff_name, amt);
    const pname = (deal.product ?? '').trim() || (deal.card_type ?? '').trim() || '未标注';
    increment(dept.products, pname, amt);
    increment(dept.productCounts, pname, 1n);
    const label = (deal.attribute ?? '').trim() || '未标注';
    dept.types.set(label, (dept.types.get(label) || 0) + 1);
  }

  const depositDeals = eligibleDeals.filter((d) => d.dept === '定金');
  const depositTotal = depositDeals.reduce((s, d) => s + decimal.parse(d.amount), 0n);
  const depositCount = depositDeals.length;
  const allActual = eligibleDeals.reduce((sum, d) => sum + decimal.parse(d.amount), 0n);
  const allGoal = summaries.every((d) => d.goal != null) ? summaries.reduce((sum, d) => sum + (d.goal ?? 0n), 0n) : null;

  const depositsByStaff = new Map<string, bigint>();
  const depositDays = new Map<string, bigint>();
  for (const deal of depositDeals) {
    const amt = decimal.parse(deal.amount);
    increment(depositsByStaff, deal.staff_name, amt);
    increment(depositDays, deal.deal_date, amt);
  }
  const lastDealByStaff = new Map<string, string>();
  for (const deal of eligibleDeals) {
    if (!lastDealByStaff.has(deal.staff_name) || deal.deal_date > lastDealByStaff.get(deal.staff_name)!) lastDealByStaff.set(deal.staff_name, deal.deal_date);
  }
  const logsInRange = safeRange === 'month' || safeView === 'year' ? logsRaw : logsRaw.filter((l) => l.log_date >= period.start && l.log_date < period.end);
  const workByStaff = summarizeWork(logsInRange);
  const byRole = new Map(summaries.map((d) => [d.role, d]));

  const ranking: S4StaffRow[] = staffRaw
    .filter((person) => {
      const dept = byRole.get(person.role);
      return Boolean(dept) && !person.is_test && !person.exclude_ranking
        && (person.active || (dept?.employees.has(person.name) ?? false) || depositsByStaff.has(person.name));
    })
    .map((person) => {
      const dept = byRole.get(person.role)!;
      const annualGoal = policy.annualPersonalTargets?.[person.name];
      const goal = safeView === 'year'
        ? (annualGoal == null ? null : decimal.parse(annualGoal))
        : (personGoals.has(person.id) ? personGoals.get(person.id)! : null);
      const deptAmt = dept.employees.get(person.name) ?? 0n;
      const depAmt = depositsByStaff.get(person.name) ?? 0n;
      const actual = deptAmt + depAmt;
      const lastDeal = lastDealByStaff.get(person.name) || null;
      const daysSince = lastDeal
        ? Math.max(0, Math.round(dayDistance(lastDeal, todayInView)))
        : Math.max(0, Math.round(dayDistance(basePeriod.start, todayInView)));
      const work = workByStaff.get(person.name) ?? null;
      const deptDealCount = eligibleDeals.filter((d) => d.staff_name === person.name && d.dept === dept.name).length;
      const depositDealCount = eligibleDeals.filter((d) => d.staff_name === person.name && d.dept === '定金').length;
      const dealCount = deptDealCount + depositDealCount;
      const effortScore = work ? [...work.metrics.values()].reduce((acc, n) => acc + n, 0) : null;
      return { ...person, dept: { name: dept.name, role: dept.role }, goal, actual, deptAmt, depAmt, deptDealCount, depositDealCount, work, lastDeal, daysSince, dealCount, effortScore };
    })
    .sort((a, b) => compareMoney(b.actual, a.actual) || a.name.localeCompare(b.name, 'zh-CN'));

  const totalDays = Math.max(1, dayDistance(period.start, period.end));
  const elapsedDays = safeView === 'year' && today < period.start ? 0 : Math.max(0, Math.min(totalDays, dayDistance(period.start, today)));
  const remainDays = Math.max(0, totalDays - elapsedDays);
  const timeProgress = elapsedDays / totalDays;
  const completion = rateBig(allActual, allGoal);
  const paceRate = allGoal != null && timeProgress > 0 ? Number(allActual) / (Number(allGoal) * timeProgress) : null;
  const lagging = today >= period.start && completion != null && completion < timeProgress;
  const paceLagPp = completion != null ? (timeProgress - completion) * 100 : 0;

  // 五档目标：总监=双部门+合计；经理=仅可见部门（无合计）
  const annualConfigured = summaries.every((d) => policy.annualTargets?.[d.role]?.length === 5 && policy.annualTargets[d.role].every((v) => v != null));
  const tierGroups: S4TierGroup[] = [];
  if (safeView === 'year') {
    const levels = S4_TIERS.map((tier, idx) => {
      const goals = summaries.map((d) => (policy.annualTargets?.[d.role]?.[idx] == null ? null : decimal.parse(policy.annualTargets[d.role][idx])));
      const totalGoal = goals.every((g) => g != null) ? goals.reduce((s, g) => s + (g ?? 0n), 0n) : null;
      return { tier, goals, total: totalGoal, done: rateBig(allActual, totalGoal), gap: missingBig(allActual, totalGoal), daily: computeDailyRunRate(totalGoal, allActual, remainDays) };
    });
    tierGroups.push({ name: '年度五档', annual: true, configured: annualConfigured, levels });
  } else {
    const baseGroups: { name: string; role: string; goal: bigint; actual: bigint; total: boolean }[] = summaries
      .filter((d) => d.goal != null)
      .map((d) => ({ name: d.name, role: d.role, goal: d.goal!, actual: d.actual, total: false }));
    if (scope === 'director' && baseGroups.length === summaries.length && baseGroups.length > 0) {
      baseGroups.unshift({
        name: '双部门合计', role: 'total',
        goal: baseGroups.reduce((s, r) => s + r.goal, 0n),
        actual: allActual, total: true
      });
    }
    for (const grp of baseGroups) {
      tierGroups.push({
        ...grp,
        rows: S4_TIERS.map((tier, idx) => {
          const roles = grp.total ? summaries.map((d) => d.role) : [grp.role];
          const target = resolveMonthlyTierTarget(policy, decimal, roles, idx, tier, explicitMonth, grp.goal, period, basePeriod, safeRange);
          if (target == null) return { tier, target: null, done: null, pace: null, hit: false, gap: null, daily: null };
          const done = rateBig(grp.actual, target);
          const pace = timeProgress > 0 ? Number(grp.actual) / (Number(target) * timeProgress) : null;
          const hit = grp.actual >= target;
          const gap = target > grp.actual ? target - grp.actual : 0n;
          const daily = computeDailyRunRate(target, grp.actual, remainDays);
          return { tier, target, done, pace, hit, gap, daily };
        })
      });
    }
  }

  // 昨日对照（快照内可见范围聚合）
  const yDeals = eligibleDeals.filter((d) => d.deal_date === yesterday);
  const yByDept = new Map(summaries.map((d) => [d.name, { actual: 0n, count: 0 }]));
  let yDepositActual = 0n;
  let yDepositCount = 0;
  for (const d of yDeals) {
    const amt = decimal.parse(d.amount);
    if (d.dept === '定金') { yDepositActual += amt; yDepositCount += 1; }
    else if (yByDept.has(d.dept)) {
      const slot = yByDept.get(d.dept)!;
      slot.actual += amt; slot.count += 1;
    }
  }
  const yTotal = yDeals.reduce((s, d) => s + decimal.parse(d.amount), 0n);
  const yesterdaySummary: S4YesterdaySummary = {
    date: yesterday, total: yTotal, count: yDeals.length, depositActual: yDepositActual, depositCount: yDepositCount, byDept: yByDept, hasData: yDeals.length > 0
  };

  const sortedDepts = [...summaries].sort((a, b) => (rateBig(b.actual, b.goal) ?? 0) - (rateBig(a.actual, a.goal) ?? 0));
  const leadDept = sortedDepts[0] ?? null;
  const lagDept = sortedDepts[sortedDepts.length - 1] ?? null;
  const deptGapPp = ((rateBig(leadDept?.actual ?? 0n, leadDept?.goal ?? null) ?? 0) - (rateBig(lagDept?.actual ?? 0n, lagDept?.goal ?? null) ?? 0)) * 100;
  const deptGapAmount = absoluteBig((leadDept?.actual ?? 0n) - (lagDept?.actual ?? 0n));

  const staffWithGoals = ranking
    .filter((p) => p.goal != null)
    .map((p) => ({ ...p, deficit: p.goal! > p.actual ? p.goal! - p.actual : 0n, completionRate: rateBig(p.actual, p.goal) ?? 0 }));
  const staffDeficit = [...staffWithGoals].sort((a, b) => compareMoney(b.deficit, a.deficit))[0] || null;
  const minRateStaff = [...staffWithGoals].sort((a, b) => a.completionRate - b.completionRate || compareMoney(b.deficit, a.deficit))[0] || null;

  const deptSpreads = summaries.map((dept) => {
    const members = ranking.filter((p) => p.dept?.name === dept.name);
    const top = members[0] || null;
    const bottom = members.length > 1 ? members[members.length - 1] : null;
    const spread = top && bottom ? top.actual - bottom.actual : 0n;
    const reached = members.filter((p) => p.goal != null && p.actual >= p.goal).length;
    const hasGoals = members.some((p) => p.goal != null);
    const filled = members.filter((p) => p.work && p.work.days > 0).length;
    return { dept, top, bottom, spread, reached, hasGoals, filled };
  });

  const idleSorted = [...ranking].sort((a, b) => b.daysSince - a.daysSince || compareMoney(a.actual, b.actual));
  const variances = [...((anomalies.daily_variance || []) as PerfVariance[])].sort((a, b) => {
    const abs = (v: string) => absoluteBig(decimal.parse(v));
    return compareMoney(abs(b.difference), abs(a.difference));
  });
  const topVariance = variances[0] || null;
  const filedYesterday = new Set(yesterdayLogsRaw.map((l) => l.staff_name));
  const active = staffRaw.filter((p) => p.active === true && !p.is_test);
  const missed = active.filter((p) => !filedYesterday.has(p.name));

  let verifyStatus = '已核平';
  let verifyTone: 'ok' | 'warn' = 'ok';
  if (policy.reportLive) { verifyStatus = '今日快报 · 待日报核对'; verifyTone = 'warn'; }
  else if (variances.length > 0) { verifyStatus = `待核对 · ${variances.length} 条差额`; verifyTone = 'warn'; }
  else if (policy.reportPending) { verifyStatus = '含待核对快报'; verifyTone = 'warn'; }
  const isGreen = verifyTone === 'ok' && variances.length === 0;

  // 趋势序列（年视图按月聚合）
  const chartDays = safeView === 'year'
    ? Array.from({ length: 12 }, (_, i) => `${yearStart.slice(0, 4)}-${String(i + 1).padStart(2, '0')}-01`)
    : Array.from({ length: Math.max(1, Math.round(dayDistance(period.start, period.end))) }, (_, i) => shiftDay(period.start, i));
  let runningAll = 0n;
  const trendSeries: S4Model['trendSeries'] = {
    days: chartDays,
    byDeptDaily: Object.fromEntries(summaries.map((d) => [d.name, [] as (number | null)[]])),
    byDeptCum: Object.fromEntries(summaries.map((d) => [d.name, [] as (number | null)[]])),
    allDaily: [], allCum: []
  };
  const runningDept = new Map(summaries.map((d) => [d.name, 0n]));
  for (const day of chartDays) {
    const validDay = safeView === 'year' || day <= today;
    const monthPrefix = day.slice(0, 7);
    const sumByKey = (map: Map<string, bigint>) => {
      if (safeView !== 'year') return map.get(day) ?? 0n;
      let acc = 0n;
      for (const [k, v] of map.entries()) if (k.startsWith(monthPrefix)) acc += v;
      return acc;
    };
    let daySum = sumByKey(depositDays);
    for (const d of summaries) {
      const val = sumByKey(d.days);
      daySum += val;
      if (validDay) {
        runningDept.set(d.name, (runningDept.get(d.name) ?? 0n) + val);
        trendSeries.byDeptDaily[d.name].push(decimal.chart(val));
        trendSeries.byDeptCum[d.name].push(decimal.chart(runningDept.get(d.name)!));
      } else {
        trendSeries.byDeptDaily[d.name].push(null);
        trendSeries.byDeptCum[d.name].push(null);
      }
    }
    if (validDay) {
      runningAll += daySum;
      trendSeries.allDaily.push(decimal.chart(daySum));
      trendSeries.allCum.push(decimal.chart(runningAll));
    } else {
      trendSeries.allDaily.push(null);
      trendSeries.allCum.push(null);
    }
  }

  const model: S4Model = {
    scope, view: safeView, range: safeRange, period, yearLabel, yearStart, today, yesterday, workMonth,
    totalDays, elapsedDays, remainDays, timeProgress, allActual, allGoal, depositTotal, depositCount,
    completion, paceRate, lagging, paceLagPp, decimal, summaries, tierGroups, annualConfigured, ranking,
    deals: eligibleDeals, missed, meta: snapshot.meta, variances, verifyStatus, verifyTone, isGreen, policy,
    workloadMetrics: policy.workloadMetrics || {}, chartDays, trendSeries, yesterdaySummary,
    maxGaps: {
      deptGap: { lead: leadDept, lag: lagDept, pp: deptGapPp, amount: deptGapAmount },
      staffDeficit, minRateStaff, deptSpreads, longestIdle: idleSorted[0] || null, topVariance
    },
    idleSorted,
    unfilledList: ranking.filter((p) => !(p.work && p.work.days > 0)),
    balance: { ok: false } as S4Balance
  };
  model.balance = verifyArithmeticBalance(model);
  return model;
}

/** 笔数与金额双配平核验（与既有旧看板基线同口径） */
export function verifyArithmeticBalance(model: S4Model): S4Balance {
  const deptSum = model.summaries.reduce((acc, d) => acc + d.actual, 0n);
  const deptCount = model.summaries.reduce((acc, d) => acc + d.count, 0);
  const depositDeals = model.deals.filter((d) => d.dept === '定金');
  const depositSum = depositDeals.reduce((acc, d) => acc + model.decimal.parse(d.amount), 0n);
  const depositCount = depositDeals.length;
  const staffSum = model.ranking.reduce((acc, p) => acc + p.actual, 0n);
  const staffDealCount = model.ranking.reduce((acc, p) => acc + p.dealCount, 0);
  const excludedDeals = model.deals.filter((d) => !model.ranking.some((p) => p.name === d.staff_name));
  const excludedSum = excludedDeals.reduce((acc, d) => acc + model.decimal.parse(d.amount), 0n);
  const excludedCount = excludedDeals.length;
  const productSum = model.summaries.reduce((acc, d) => acc + [...d.products.values()].reduce((s, v) => s + v, 0n), 0n);
  const trendSum = model.summaries.reduce((acc, d) => acc + [...d.days.values()].reduce((s, v) => s + v, 0n), 0n);
  const typeCountOk = model.summaries.every((d) => [...d.types.values()].reduce((s, n) => s + n, 0) === d.count);
  const moneyOk = deptSum + depositSum === model.allActual
    && staffSum + excludedSum === model.allActual
    && productSum + depositSum === model.allActual
    && trendSum + depositSum === model.allActual;
  const countOk = deptCount + depositCount === model.deals.length
    && staffDealCount + excludedCount === model.deals.length
    && typeCountOk;
  return {
    ok: moneyOk && countOk, moneyOk, countOk, typeCountOk,
    allActual: model.decimal.text(model.allActual), deptSum: model.decimal.text(deptSum),
    depositSum: model.decimal.text(depositSum), depositCount,
    staffSum: model.decimal.text(staffSum), productSum: model.decimal.text(productSum),
    trendSum: model.decimal.text(trendSum), allCount: model.deals.length, deptCount, staffDealCount,
    deficitVsRateDifferent: Boolean(model.maxGaps.staffDeficit && model.maxGaps.minRateStaff && model.maxGaps.staffDeficit.name !== model.maxGaps.minRateStaff.name),
    maxDeficitName: model.maxGaps.staffDeficit?.name || null,
    minRateName: model.maxGaps.minRateStaff?.name || null,
    hasZeroPlaceholder: model.deals.some((d) => model.decimal.parse(d.amount) <= 0n),
    hasTestDeal: model.deals.some((d) => d.staff_name === '测试教练X')
  };
}

export function getPeriodLabel(model: S4Model): string {
  if (model.view === 'year') return model.yearLabel;
  if (model.range === 'month') return `${model.today.slice(0, 7)} 月度`;
  if (model.range === 'week') return '本周区间';
  return '昨日单日';
}

export function getScopeLabel(model: S4Model): string {
  return model.scope === 'director' ? '总监口径（全馆可见）' : '经理口径（本部门隔离）';
}

/* ------------------------------ 首页部门切换与联动口径（模块 1） ------------------------------ */

export interface S4HomeActor {
  role?: string;
  isAdmin?: boolean;
  isManager?: boolean;
  department?: string;
  departmentLabel?: string;
}

export interface S4DeptOption {
  key: string;
  label: string;
}

export interface S4TierRowView {
  tier: number;
  target: bigint | null;
  actual: bigint;
  done: number | null;
  gap: bigint | null;
  daily: number | null;
  hit: boolean;
}

export interface S4Selection {
  key: string;
  label: string;
  isAll: boolean;
  actual: bigint;
  goal: bigint | null;
  completion: number | null;
  count: number;
  depositTotal: bigint;
  gap: bigint | null;
  daily: number | null;
  tierLabel: string;
  tierRows: S4TierRowView[];
  ranking: S4StaffRow[];
  trend: { daily: (number | null)[]; cum: (number | null)[] };
  yesterday: { date: string; total: bigint; count: number; byDept: Map<string, { actual: bigint; count: number }> };
  options: S4DeptOption[];
  defaultKey: string;
}

/** 经理部门编码（huiji/yongxun）→ 首页部门名；无法识别返回空串 */
export function departmentNameForActor(actor: S4HomeActor | null | undefined): string {
  const code = String(actor?.department || '').trim().toLowerCase();
  if (code === 'huiji' || code === '会籍' || code === '会籍部') return '会籍部';
  if (code === 'yongxun' || code === '泳训' || code === '泳训部') return '泳训部';
  const label = String(actor?.departmentLabel || '').trim();
  return ['会籍部', '泳训部'].includes(label) ? label : '';
}

/** 首页可见部门选项：张浩（总监）默认全部，可切会籍/泳训（不含市场）；经理默认本部，只能再切全部 */
export function departmentOptionsForActor(model: S4Model, actor: S4HomeActor | null | undefined): S4DeptOption[] {
  const isDirector = Boolean(actor?.isAdmin || actor?.role === 'admin') || (!actor?.role && model.scope === 'director');
  if (isDirector) {
    return [{ key: 'all', label: '全部' }, ...model.summaries.map((dept) => ({ key: dept.name, label: dept.name }))];
  }
  const own = departmentNameForActor(actor);
  if (own && model.summaries.some((dept) => dept.name === own)) {
    return [{ key: own, label: `${own}（本部）` }, { key: 'all', label: '全部' }];
  }
  return [{ key: 'all', label: '全部' }];
}

export function defaultDepartmentForActor(model: S4Model, actor: S4HomeActor | null | undefined): string {
  const options = departmentOptionsForActor(model, actor);
  const own = departmentNameForActor(actor);
  if (options.some((option) => option.key === own)) return own;
  return 'all';
}

/** 非法/越权/过期的部门参数（如市场部）一律回落到角色默认值，避免直接构造 URL 读取范围外数据 */
export function resolveDepartmentFilter(model: S4Model, actor: S4HomeActor | null | undefined, requested: string | null | undefined): string {
  const options = departmentOptionsForActor(model, actor);
  const wanted = String(requested || '').trim();
  if (wanted && options.some((option) => option.key === wanted)) return wanted;
  return defaultDepartmentForActor(model, actor);
}

export function resolveMonthlyTierTarget(
  policy: PerfSnapshot['policy'],
  decimal: MoneyDecimal,
  roles: string[],
  tierIndex: number,
  tier: number,
  explicitMonth: boolean,
  baseGoal: bigint | null,
  period: Period,
  basePeriod: Period,
  safeRange: 'month' | 'week' | 'yesterday'
): bigint | null {
  if (!explicitMonth) return baseGoal == null ? null : (baseGoal * BigInt(tier)) / 100n;
  if (!roles.length) return null;
  const rawTargets = roles.map((role) => policy.monthlyTargets?.[role]?.[tierIndex]);
  if (!rawTargets.every((value): value is string => value != null)) return null;
  const explicit = rawTargets.reduce<bigint>((sum, value) => sum + decimal.parse(value), 0n);
  if (safeRange === 'month') return explicit;
  const monthDays = BigInt(Math.max(1, dayDistance(basePeriod.start, basePeriod.end)));
  const rangeDays = BigInt(Math.max(1, dayDistance(period.start, period.end)));
  return (explicit * rangeDays) / monthDays;
}

export function buildTierRows(goal: bigint | null, actual: bigint, remainDays: number): S4TierRowView[] {
  return S4_TIERS.map((tier) => {
    const target = goal == null ? null : (goal * BigInt(tier)) / 100n;
    return {
      tier,
      target,
      actual,
      done: rateBig(actual, target),
      gap: target == null ? null : (target > actual ? target - actual : 0n),
      daily: computeDailyRunRate(target, actual, remainDays),
      hit: target != null && actual >= target
    };
  });
}

function yearTierRowsForDept(model: S4Model, summary: S4DeptSummary): S4TierRowView[] {
  const annual = model.policy.annualTargets?.[summary.role] || [];
  return S4_TIERS.map((tier, index) => {
    const raw = annual[index];
    const target = raw == null ? null : model.decimal.parse(raw);
    const actual = summary.actual;
    return {
      tier,
      target,
      actual,
      done: rateBig(actual, target),
      gap: target == null ? null : (target > actual ? target - actual : 0n),
      daily: computeDailyRunRate(target, actual, model.remainDays),
      hit: target != null && actual >= target
    };
  });
}

/**
 * 首页部门筛选联动：金额、目标、缺口、日需、趋势、排行、昨日对照全部使用同一选中范围。
 * - all：全部可见业务部门 + 定金（总监默认）；经理「全部」为快照内全部可见部门；
 * - 部门名：仅该部门口径（不含定金，与部门卡一致）。
 */
export function buildS4Selection(model: S4Model, actor: S4HomeActor | null | undefined, deptFilter: string): S4Selection {
  const options = departmentOptionsForActor(model, actor);
  const defaultKey = defaultDepartmentForActor(model, actor);
  const key = options.some((option) => option.key === deptFilter) ? deptFilter : defaultKey;
  const summary = key === 'all' ? null : model.summaries.find((item) => item.name === key) || null;
  const isAll = key === 'all' || !summary;

  let tierLabel = '全部合计';
  let tierRows: S4TierRowView[];
  if (isAll) {
    if (model.view === 'year') {
      tierLabel = model.tierGroups[0]?.name || '年度五档';
      tierRows = (model.tierGroups[0]?.levels || []).map((level) => ({
        tier: level.tier,
        target: level.total,
        actual: model.allActual,
        done: rateBig(model.allActual, level.total),
        gap: level.total == null ? null : (level.total > model.allActual ? level.total - model.allActual : 0n),
        daily: computeDailyRunRate(level.total, model.allActual, model.remainDays),
        hit: level.total != null && model.allActual >= level.total
      }));
    } else {
      const totalGroup = model.tierGroups.find((group) => group.total);
      if (totalGroup) {
        tierLabel = totalGroup.name;
        tierRows = (totalGroup.rows || []).map((row) => ({ ...row, actual: model.allActual }));
      } else {
        tierLabel = '全部合计';
        const explicitMonth = model.today.startsWith('2027-');
        const monthEnd = (() => {
          const [y, m] = model.today.split('-').map(Number);
          return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
        })();
        const basePeriod: Period = { start: model.today.slice(0, 7) + '-01', end: monthEnd };
        const roles = model.summaries.map((item) => item.role);
        tierRows = S4_TIERS.map((tier, idx) => {
          const target = resolveMonthlyTierTarget(
            model.policy, model.decimal, roles, idx, tier, explicitMonth, model.allGoal, model.period, basePeriod, model.range
          );
          return {
            tier,
            target,
            actual: model.allActual,
            done: rateBig(model.allActual, target),
            gap: target == null ? null : (target > model.allActual ? target - model.allActual : 0n),
            daily: computeDailyRunRate(target, model.allActual, model.remainDays),
            hit: target != null && model.allActual >= target
          };
        });
      }
    }
  } else if (model.view === 'year') {
    tierLabel = summary!.name;
    tierRows = yearTierRowsForDept(model, summary!);
  } else {
    tierLabel = summary!.name;
    const group = model.tierGroups.find((item) => item.name === summary!.name && !item.total);
    if (group?.rows) {
      tierRows = group.rows.map((row) => ({ ...row, actual: summary!.actual }));
    } else if (model.today.startsWith('2027-')) {
      tierRows = S4_TIERS.map((tier) => ({
        tier, target: null, actual: summary!.actual, done: null, gap: null, daily: null, hit: false
      }));
    } else {
      tierRows = buildTierRows(summary!.goal, summary!.actual, model.remainDays);
    }
  }

  const actual = isAll ? model.allActual : summary!.actual;
  const goal = isAll ? model.allGoal : summary!.goal;
  const baseRow = tierRows.find((row) => row.tier === 100) || null;
  // M12：单部门排行使用部门实际额与部门成交笔数重算（不含定金）；「全部」视角才计入定金个人实绩
  const ranking = isAll
    ? model.ranking
    : model.ranking
        .filter((person) => person.dept?.name === summary!.name)
        .map((person) => ({ ...person, actual: person.deptAmt, depAmt: 0n, dealCount: person.deptDealCount }))
        .sort((a, b) => compareMoney(b.actual, a.actual) || a.name.localeCompare(b.name, 'zh-CN'));
  const yesterdayByDept = new Map<string, { actual: bigint; count: number }>();
  if (isAll) {
    for (const item of model.summaries) {
      const slot = model.yesterdaySummary.byDept.get(item.name);
      if (slot) yesterdayByDept.set(item.name, slot);
    }
  } else {
    const slot = model.yesterdaySummary.byDept.get(summary!.name);
    if (slot) yesterdayByDept.set(summary!.name, slot);
  }
  const yesterdayTotal = isAll
    ? model.yesterdaySummary.total
    : (model.yesterdaySummary.byDept.get(summary!.name)?.actual ?? 0n);
  const yesterdayCount = isAll
    ? model.yesterdaySummary.count
    : (model.yesterdaySummary.byDept.get(summary!.name)?.count ?? 0);

  return {
    key,
    label: isAll ? '全部' : summary!.name,
    isAll,
    actual,
    goal,
    completion: rateBig(actual, goal),
    count: isAll ? model.deals.length : summary!.count,
    depositTotal: isAll ? model.depositTotal : 0n,
    gap: baseRow?.gap ?? null,
    daily: baseRow?.daily ?? null,
    tierLabel,
    tierRows,
    ranking,
    trend: {
      daily: isAll ? model.trendSeries.allDaily : (model.trendSeries.byDeptDaily[summary!.name] || []),
      cum: isAll ? model.trendSeries.allCum : (model.trendSeries.byDeptCum[summary!.name] || [])
    },
    yesterday: { date: model.yesterday, total: yesterdayTotal, count: yesterdayCount, byDept: yesterdayByDept },
    options,
    defaultKey
  };
}
