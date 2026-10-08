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
