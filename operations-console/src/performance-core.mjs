export class PerformanceError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const DECEMBER = Object.freeze({
  director: Object.freeze({ tier: 140, amount: '160020', baseline: '114300' }),
  manager: Object.freeze({ tier: 130, amount: '160030', baseline: '123100' })
});

export function performanceScopeFor(actor) {
  return actor?.role === 'admin' ? 'director' : actor?.role === 'manager' ? 'manager' : null;
}

export function readPerformanceSelection(params) {
  // Scope comes only from the authenticated session.
  const view = params.get('view') ?? 'month';
  const range = params.get('range') ?? 'month';
  if (params.getAll('view').length > 1 || params.getAll('range').length > 1 ||
      !['month', 'year'].includes(view) || !['month', 'week', 'yesterday'].includes(range) ||
      (view === 'year' && range !== 'month')) {
    throw new PerformanceError('INVALID_INPUT', '业绩统计区间无效', 400);
  }
  return { view, range };
}

const invalid = () => new PerformanceError('INVALID_UPSTREAM', '业绩数据格式无效', 502);
const isObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const text = (value) => {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > 256) throw invalid();
  return value;
};
const number = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
  return value;
};
const money = (value) => {
  if (typeof value !== 'string' || !/^-?\d{1,18}(?:\.\d{1,6})?$/.test(value)) throw invalid();
  return value;
};
const date = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw invalid();
  return value;
};
const list = (value, transform, max = 30000) => {
  if (!Array.isArray(value) || value.length > max) throw invalid();
  return value.map(transform);
};
const keyValue = (value, transform) => {
  if (!isObject(value) || Object.keys(value).length > 1000) throw invalid();
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [text(key), transform(entry)]));
};

export function sanitizePerformanceSnapshot(raw, scope) {
  if (!isObject(raw) || !Object.hasOwn(DECEMBER, scope) || raw.scope !== scope || !isObject(raw.policy)) throw invalid();
  const annualTargets = keyValue(raw.policy.annualTargets, (values) => {
    if (!Array.isArray(values) || values.length !== 5) throw invalid();
    return list(values, (value) => value === null ? null : money(value), 5);
  });
  const targetMap = (input) => keyValue(input ?? {}, (values) => {
    if (!Array.isArray(values) || values.length !== 5) throw invalid();
    return list(values, (value) => value === null ? null : money(value), 5);
  });
  const byMonthTargetMap = (input) => {
    const rawMap = input ?? {};
    if (!isObject(rawMap) || Object.keys(rawMap).length > 12) throw invalid();
    return Object.fromEntries(Object.entries(rawMap).map(([monthKey, deptMap]) => {
      if (!/^2027-(0[1-9]|1[0-2])$/.test(monthKey)) throw invalid();
      return [monthKey, targetMap(deptMap)];
    }));
  };
  const monthlyTargets = targetMap(raw.policy.monthlyTargets);
  const managerMonthlyTargets = scope === 'director' ? targetMap(raw.policy.managerMonthlyTargets) : {};
  const monthlyTargetsByMonth = scope === 'director' ? byMonthTargetMap(raw.policy.monthlyTargetsByMonth) : {};
  const managerMonthlyTargetsByMonth = scope === 'director' ? byMonthTargetMap(raw.policy.managerMonthlyTargetsByMonth) : {};
  const targetPeriod = text(raw.policy.targetPeriod);
  if (targetPeriod && !/^2027-(0[1-9]|1[0-2])$/.test(targetPeriod)) throw invalid();
  const staff = list(raw.staff, (row) => ({
    id: text(row.id), name: text(row.name), role: text(row.role),
    active: row.active === true, is_test: row.is_test === true, exclude_ranking: row.exclude_ranking === true
  }));
  const knownNames = new Set(staff.map((row) => row.name));
  const knownIds = new Set(staff.map((row) => row.id));
  const scoped = scope === 'manager';
  const checkName = (name) => {
    if (scoped && !knownNames.has(name)) throw invalid();
    return text(name);
  };
  const meta = raw.meta == null ? null : {
    synced_at: text(raw.meta.synced_at), range_start: text(raw.meta.range_start), range_end: text(raw.meta.range_end),
    anomalies: {
      blank_rows: number(raw.meta.anomalies?.blank_rows ?? 0),
      unknown_staff: list(raw.meta.anomalies?.unknown_staff ?? [], () => true),
      merged_accounts: list(raw.meta.anomalies?.merged_accounts ?? [], accountGroup),
      account_checks: list(raw.meta.anomalies?.account_checks ?? [], accountGroup),
      daily_variance: list(raw.meta.anomalies?.daily_variance ?? [], (row) => ({
        date: date(row.date), staff_name: checkName(row.staff_name), dept: text(row.dept),
        daily_amount: money(row.daily_amount), reported_amount: money(row.reported_amount), difference: money(row.difference)
      }))
    }
  };
  function accountGroup(row) {
    return {
      staff_name: checkName(row.staff_name),
      accounts: list(row.accounts, (account) => ({
        name: text(account.name), rows: number(account.rows ?? 0), count: number(account.count ?? 0),
        amount: account.amount == null ? null : money(account.amount)
      }), 100)
    };
  }
  return {
    scope, today: date(raw.today), staff, meta,
    deals: list(raw.deals, (row) => ({
      dept: text(row.dept), staff_name: checkName(row.staff_name), deal_date: date(row.deal_date),
      product: text(row.product), card_type: text(row.card_type), attribute: text(row.attribute), amount: money(row.amount)
    })),
    targets: list(raw.targets, (row) => {
      if (scoped && !knownIds.has(row.staff_id)) throw invalid();
      return { scope: text(row.scope), staff_id: text(row.staff_id), target_value: money(row.target_value) };
    }),
    logs: list(raw.logs, (row) => ({
      staff_name: checkName(row.staff_name), log_date: date(row.log_date), metrics: keyValue(row.metrics, number)
    })),
    yesterdayLogs: list(raw.yesterdayLogs, (row) => ({ staff_name: checkName(row.staff_name) })),
    policy: {
      december: DECEMBER[scope], annualTargets, monthlyTargets, managerMonthlyTargets,
      monthlyTargetsByMonth, managerMonthlyTargetsByMonth, targetPeriod,
      reportLive: raw.policy.reportLive === true,
      reportPending: Array.isArray(raw.policy.reportPending) && raw.policy.reportPending.length > 0,
      annualPersonalTargets: keyValue(raw.policy.annualPersonalTargets, money),
      workloadMetrics: keyValue(raw.policy.workloadMetrics, (entries) => list(entries, text, 50))
    }
  };
}
