// 共享云服务初始化（CDN 形式）。endpoint / publishableKey 来自激活时返回的 publicConfig。
// eslint-disable-next-line no-undef
const cloud = WorkBuddyCloud.createWorkBuddyCloud({
  endpoint: 'https://huoshui-anniversary.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_m459mirI1Y8dz7onJmFeuV_TgBZv4JiRVGRKEQ5I3JnjFE4ZIvgh6G1',
});
window.cloud = cloud;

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

// 工作量指标定义（按角色）—— 上报页 / 大屏 / 后台 共用同一份口径
const WORKLOAD_METRICS = {
  coach: ['私教课', '培训班出勤', '资源', '电话', '体验课', '场地服务', '场地开发'],
  sales: ['资源', '电话', '体验课', '明日预约'],
};
const ALL_WORKLOAD_METRICS = [...new Set([...WORKLOAD_METRICS.coach, ...WORKLOAD_METRICS.sales])];
window.WORKLOAD_METRICS = WORKLOAD_METRICS;
window.ALL_WORKLOAD_METRICS = ALL_WORKLOAD_METRICS;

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
