// 共享云服务初始化（CDN 形式）。endpoint / publishableKey 来自激活时返回的 publicConfig。
// eslint-disable-next-line no-undef
const supa = supabase.createClient(
  'https://example.invalid',
  'ARCHIVE_CONFIG_REQUIRED'
);
window.cloud = { database: supa };

// 类目 -> 部门 映射（业绩归属）
const CATEGORY_DEPT = {
  '会籍卡': '会籍部',
  '泳训课': '泳训部',
  '健身': '泳训部',
  '定金': '定金',
};
window.CATEGORY_DEPT = CATEGORY_DEPT;

// 角色 -> 中文
const ROLE_LABEL = { coach: '泳训教练', sales: '会籍销售' };
window.ROLE_LABEL = ROLE_LABEL;

/* R23：测试账号 —— 仅用于验证大屏呈现效果（上传音乐后的动画等），
   其名下所有成交/工作量一律不计入任何统计口径。
   判定方式：staff.is_test = true（由后台员工表维护），这里保留按姓名兜底的写法，
   防止个别环境 staff 查询未返回 is_test 字段时漏过滤。 */
window.TEST_STAFF_NAMES = ['测试'];
window.isTestStaff = function (row) {
  if (!row) return false;
  if (row.is_test === true) return true;
  return window.TEST_STAFF_NAMES.indexOf(row.name || row.staff_name) !== -1;
};

// 工作量指标定义（按角色）—— 上报页 / 大屏 / 后台 共用同一份口径（已剔除废弃的「场地服务」）
const WORKLOAD_METRICS = {
  coach: ['资源', '体验课', '培训班出勤', '私教课', '电话', '场地开发', '明日预约'],
  sales: ['资源', '电话', '到访'],
};
const ALL_WORKLOAD_METRICS = [...new Set([...WORKLOAD_METRICS.coach, ...WORKLOAD_METRICS.sales])];
window.WORKLOAD_METRICS = WORKLOAD_METRICS;
window.ALL_WORKLOAD_METRICS = ALL_WORKLOAD_METRICS;

// 旧版同步曾把会籍「今日到访」存为「体验课」。有新字段时优先使用，包括零值。
window.normalizeWorkloadMetrics = function (role, metrics) {
  const values = metrics || {};
  if (role !== 'sales' || !Object.hasOwn(values, '体验课')) return values;
  const { 体验课: legacyVisits, ...current } = values;
  if (!Object.hasOwn(current, '到访')) current['到访'] = legacyVisits;
  return current;
};

// 统一按 Asia/Shanghai 时区获取当前自然月范围，避免客户端时区或跨日偏差
window.getShanghaiDateKey = function (input) {
  const dt = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(dt.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const map = {};
  parts.forEach(p => { map[p.type] = p.value; });
  return `${map.year}-${map.month}-${map.day}`;
};

window.getShanghaiMonthContext = function (nowInput) {
  const today = window.getShanghaiDateKey(nowInput || new Date());
  const [yStr, mStr] = today.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const pad2 = n => String(n).padStart(2, '0');
  const period = `${year}-${pad2(month)}`;
  const monthStart = `${period}-01`;
  const nextMonthStart = `${nextYear}-${pad2(nextMonth)}-01`;
  return {
    year,
    month,
    today,
    period,
    monthStart,
    nextMonthStart,
    monthStartIso: `${monthStart}T00:00:00+08:00`,
    nextMonthStartIso: `${nextMonthStart}T00:00:00+08:00`,
    monthEndDate: new Date(`${nextMonthStart}T00:00:00+08:00`),
    monthLabel: `${year}年${month}月`,
  };
};

// 指标是否金额类（决定后台展示是否带 ¥）
window.isMoneyMetric = function (m) { return m === '业绩'; };

// 统一格式化金额
window.fmtMoney = function (n) {
  n = Number(n) || 0;
  if (Math.abs(n) >= 10000) {
    const w = n / 10000;
    return (Number.isInteger(w) ? w : w.toFixed(1)) + '万';
  }
  return n.toLocaleString('zh-CN');
};
window.fmtInt = function (n) { return (Number(n) || 0).toLocaleString('zh-CN'); };

/* R18：精确金额 —— 不做"万"省略、不四舍五入到万位。
   整数直接千分位；带小数（.5/.3 等）保留 1~2 位小数，去掉多余的 0。
   例：142784 → "142,784"；3550.5 → "3,550.5"；16299.5 → "16,299.5" */
window.fmtExact = function (n) {
  n = Number(n) || 0;
  return Number.isInteger(n) ? n.toLocaleString('zh-CN') : n.toLocaleString('zh-CN', {
    minimumFractionDigits: 0, maximumFractionDigits: 2
  });
};
// HTML 转义（客户姓名等为自由输入文本，上大屏前必须转义，防注入）
window.escHtml = function (s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
};
