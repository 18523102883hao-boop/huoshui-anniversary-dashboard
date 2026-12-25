import { StoreError } from '../../src/store-utils.mjs';
import { buildManagerReportsOverview, validateOverviewDate } from '../../src/manager-reports-core.mjs';

/**
 * 经理日报 & 管理动作 —— 本地合成夹具与 Mock 上游。
 * 全部姓名、单据、金额、手机号均为虚构合成数据，覆盖：
 * - 跨日 ±1,398 错位与 report_deals 3×699 vs 2×699 线索
 * - 单日差额与月累差额、重复模板目标差（172,300 / 170,000 vs 172,340）
 * - 普通定金剔除与单列透明统计
 * - 经理本人排除出一线异常名单、测试员工排除
 * - 非 28 度私密任务过滤与 11 位合成手机号二次脱敏
 * - 原始敏感字段（raw_record / actor_id / input / manager_wecom_id）零泄露检验
 */
export const SYNTHETIC_DEFAULT_DATE = '2026-12-21';

export function buildSyntheticManagerReportsBundle() {
  const snapshot = {
    scope: 'director',
    today: SYNTHETIC_DEFAULT_DATE,
    meta: {
      synced_at: '2026-12-21T00:52:00Z',
      range_start: '2026-12-01',
      range_end: SYNTHETIC_DEFAULT_DATE,
      anomalies: {
        blank_rows: 0,
        unknown_staff: [],
        merged_accounts: [],
        account_checks: [],
        daily_variance: []
      }
    },
    targets: [],
    policy: {
      annualTargets: {},
      annualPersonalTargets: {},
      workloadMetrics: {
        coach: ['资源', '电话', '体验课', '私教课'],
        sales: ['资源', '电话', '到访']
      },
      reportLive: true,
      reportPending: []
    },
    staff: [
      // 两位合成经理（必须严格排除出一线异常名单）
      { id: 'mgr_swim', name: '周经理', role: 'coach', active: true, is_test: false },
      { id: 'mgr_sales', name: '钱经理', role: 'sales', active: true, is_test: false },
      // 测试员工（必须排除）
      { id: 'test_01', name: '测试员工乙', role: 'coach', active: true, is_test: true },
      // 泳训部一线
      { id: 'c1', name: '教练甲', role: 'coach', active: true, is_test: false },
      { id: 'c2', name: '教练乙', role: 'coach', active: true, is_test: false },
      { id: 'c3', name: '教练丙', role: 'coach', active: true, is_test: false },
      { id: 'c4', name: '教练丁', role: 'coach', active: true, is_test: false },
      // 会籍部一线
      { id: 's1', name: '顾问甲', role: 'sales', active: true, is_test: false },
      { id: 's2', name: '顾问乙', role: 'sales', active: true, is_test: false }
    ],
    deals: [
      // 12-17：泳训系统 11,877（日报多报 +1,848）
      { dept: '泳训部', staff_name: '教练甲', deal_date: '2026-12-17', product: '私教年卡', card_type: '私教', attribute: '新客', amount: '11877.00' },
      // 12-18：泳训系统 7,878（含教练甲 2×699 = 1,398，日报报 6,480 → 差 -1,398）
      { dept: '泳训部', staff_name: '教练甲', deal_date: '2026-12-18', product: '成人基础班', card_type: '团课', attribute: '新客', amount: '699.00' },
      { dept: '泳训部', staff_name: '教练甲', deal_date: '2026-12-18', product: '成人基础班', card_type: '团课', attribute: '新客', amount: '699.00' },
      { dept: '泳训部', staff_name: '周经理', deal_date: '2026-12-18', product: '私教季卡', card_type: '私教', attribute: '续费', amount: '6480.00' },
      // 12-19：泳训系统 2,250（日报报 3,648 → 差 +1,398）
      { dept: '泳训部', staff_name: '周经理', deal_date: '2026-12-19', product: '儿童提高班', card_type: '团课', attribute: '新客', amount: '2250.00' },
      // 12-20：泳训系统 2,250（当日一致，但月累 24,255 vs 自报 25,628 差 +1,373）
      { dept: '泳训部', staff_name: '周经理', deal_date: '2026-12-20', product: '儿童提高班', card_type: '团课', attribute: '续费', amount: '2250.00' },
      // 普通定金（必须剔除出业绩核账并单列透明统计）
      { dept: '定金', staff_name: '教练乙', deal_date: '2026-12-20', product: '定金', card_type: '定金', attribute: '新客', amount: '500.00' },
      // 会籍部（12-20 当日与月累一致，顾问甲月累 4,270.5 精确小数）
      { dept: '会籍部', staff_name: '顾问甲', deal_date: '2026-12-15', product: '年卡分期', card_type: '会籍卡', attribute: '新客', amount: '4270.50' },
      { dept: '会籍部', staff_name: '顾问乙', deal_date: '2026-12-19', product: '亲子年卡', card_type: '会籍卡', attribute: '续费', amount: '12000.00' },
      { dept: '会籍部', staff_name: '钱经理', deal_date: '2026-12-20', product: '全家卡', card_type: '会籍卡', attribute: '新客', amount: '2898.00' }
    ],
    logs: [
      { staff_name: '教练乙', log_date: '2026-12-19', metrics: { 资源: 14, 电话: 36, 体验课: 4, 私教课: 10 } },
      { staff_name: '教练丙', log_date: '2026-12-18', metrics: { 资源: 5, 电话: 12, 体验课: 1, 私教课: 4 } },
      { staff_name: '顾问甲', log_date: '2026-12-19', metrics: { 资源: 43, 电话: 143, 到访: 12 } }
    ],
    yesterdayLogs: [
      { staff_name: '周经理' },
      { staff_name: '钱经理' },
      { staff_name: '教练甲' },
      { staff_name: '顾问乙' }
    ]
  };

  const managerReports = [
    {
      manager_wecom_id: 'wecom_secret_swim_001',
      manager_name: '周经理',
      dept: '泳训部',
      report_date: '2026-12-17',
      self_daily_sales: '13725.00',
      self_mtd_sales: '13275.00',
      self_monthly_target: '172300.00',
      today_work: '1.电话回访老客\n2.带练私教体验课',
      tomorrow_plan: '跟进重点家长 13900001234',
      work_types: ['业绩追踪', '客户跟进'],
      estimated_hours: null,
      item_count: 2,
      saturation: '中',
      raw_record: { secretField: 'SHOULD_NEVER_LEAK_RAW_RECORD', phone: '13900009999' },
      synced_at: '2026-12-17T13:20:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_swim_001',
      manager_name: '周经理',
      dept: '泳训部',
      report_date: '2026-12-18',
      self_daily_sales: '6480.00',
      self_mtd_sales: '19755.00',
      self_monthly_target: '172300.00',
      today_work: '1.带领打电话给家长\n2.群发唤醒\n3.辅助谈单',
      tomorrow_plan: '跟进体验课转单',
      work_types: ['业绩追踪', '客户跟进', '其他'],
      estimated_hours: null,
      item_count: 3,
      saturation: '中',
      raw_record: { secretField: 'RAW_RECORD_1218' },
      synced_at: '2026-12-18T13:20:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_swim_001',
      manager_name: '周经理',
      dept: '泳训部',
      report_date: '2026-12-19',
      self_daily_sales: '3648.00',
      self_mtd_sales: '23403.00',
      self_monthly_target: '172300.00',
      today_work: '1.电话沟通\n2.复盘课程成交',
      tomorrow_plan: '盘点私教预约家长名单',
      work_types: ['业绩追踪', '客户跟进', '学习'],
      estimated_hours: null,
      item_count: 2,
      saturation: '中',
      raw_record: { secretField: 'RAW_RECORD_1219' },
      synced_at: '2026-12-19T13:20:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_swim_001',
      manager_name: '周经理',
      dept: '泳训部',
      report_date: '2026-12-20',
      self_daily_sales: '2250.00',
      self_mtd_sales: '25628.00',
      self_monthly_target: '172300.00',
      today_work: '1.带领打电话给家长 13900008888\n2.群发唤醒\n3.辅助谈单',
      tomorrow_plan: '休息',
      work_types: ['业绩追踪', '客户跟进'],
      estimated_hours: null,
      item_count: 3,
      saturation: '中',
      raw_record: { secretField: 'RAW_RECORD_1220' },
      synced_at: '2026-12-21T00:50:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_sales_002',
      manager_name: '钱经理',
      dept: '会籍部',
      report_date: '2026-12-18',
      self_daily_sales: '0.00',
      self_mtd_sales: '4270.50',
      self_monthly_target: '170000.00',
      today_work: '1.梳理第三阶段目标缺口\n2.客户跟进回访',
      tomorrow_plan: '开会复盘全员到访情况',
      work_types: ['业绩追踪', '会议'],
      estimated_hours: null,
      item_count: 2,
      saturation: '低',
      raw_record: { secretField: 'RAW_SALES_1218' },
      synced_at: '2026-12-18T13:30:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_sales_002',
      manager_name: '钱经理',
      dept: '会籍部',
      report_date: '2026-12-19',
      self_daily_sales: '12000.00',
      self_mtd_sales: '16270.50',
      self_monthly_target: '170000.00',
      today_work: '1.复盘成交 12000\n2.沟通续费客户',
      tomorrow_plan: '推进全家卡签单',
      work_types: ['业绩追踪', '客户跟进', '会议'],
      estimated_hours: null,
      item_count: 2,
      saturation: '低',
      raw_record: { secretField: 'RAW_SALES_1219' },
      synced_at: '2026-12-19T13:30:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_sales_002',
      manager_name: '钱经理',
      dept: '会籍部',
      report_date: '2026-12-20',
      self_daily_sales: '2898.00',
      self_mtd_sales: '19168.50',
      self_monthly_target: '170000.00',
      today_work: '今天休息',
      tomorrow_plan: '第三阶段还有三天，目前第三阶段目标还差7000，全月总进度差20000，把每个人的业绩准备再好好盘一盘，联系重点家长 13700005678',
      work_types: ['客户跟进'],
      estimated_hours: null,
      item_count: 1,
      saturation: '低',
      raw_record: { secretField: 'RAW_SALES_1220' },
      synced_at: '2026-12-21T00:52:00Z'
    },
    // 市场部（新《日报周报表》来源；无销售额字段，仅展示提交/TDL/项目内容）
    {
      manager_wecom_id: 'wecom_secret_market_003',
      manager_name: '示例市场经理',
      dept: '市场部',
      report_date: '2026-12-18',
      self_daily_sales: null,
      self_mtd_sales: null,
      self_monthly_target: null,
      today_work: '1.整理本周内容排期\n2.复盘投放数据',
      tomorrow_plan: '推进直播脚本与素材拍摄',
      work_types: ['内容运营', '直播'],
      estimated_hours: null,
      item_count: 2,
      saturation: null,
      raw_record: { secretField: 'RAW_MARKET_1218', attachments: [] },
      synced_at: '2026-12-18T13:40:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_market_003',
      manager_name: '示例市场经理',
      dept: '市场部',
      report_date: '2026-12-19',
      self_daily_sales: null,
      self_mtd_sales: null,
      self_monthly_target: null,
      today_work: '1.对接达人合作\n2.剪辑短视频 2 条',
      tomorrow_plan: '完成周报素材归档',
      work_types: ['内容运营', '对接类'],
      estimated_hours: null,
      item_count: 2,
      saturation: null,
      raw_record: { secretField: 'RAW_MARKET_1219', attachments: [] },
      synced_at: '2026-12-19T13:40:00Z'
    },
    {
      manager_wecom_id: 'wecom_secret_market_003',
      manager_name: '示例市场经理',
      dept: '市场部',
      report_date: '2026-12-20',
      self_daily_sales: null,
      self_mtd_sales: null,
      self_monthly_target: null,
      today_work: '1.整理内容排期\n2.直播脚本复核 13900007777',
      tomorrow_plan: '对接拍摄团队并复盘阶段目标',
      work_types: ['所属项目A', '直播'],
      estimated_hours: null,
      item_count: 2,
      saturation: null,
      raw_record: { secretField: 'RAW_MARKET_1220', attachments: [] },
      synced_at: '2026-12-21T00:54:00Z'
    }
  ];

  const reportDeals = [
    {
      id: 'rd_01',
      actor_id: 'secret_actor_001',
      input: { secretInput: 'NEVER_EXPOSE' },
      deal_date: '2026-12-19',
      dept: '泳训部',
      staff_name: '教练甲',
      product_name: '成人基础班',
      amount_cents: 69900,
      is_reconciled: false
    },
    {
      id: 'rd_02',
      actor_id: 'secret_actor_001',
      input: { secretInput: 'NEVER_EXPOSE' },
      deal_date: '2026-12-19',
      dept: '泳训部',
      staff_name: '教练甲',
      product_name: '成人基础班',
      amount_cents: 69900,
      is_reconciled: false
    },
    {
      id: 'rd_03',
      actor_id: 'secret_actor_001',
      input: { secretInput: 'NEVER_EXPOSE' },
      deal_date: '2026-12-19',
      dept: '泳训部',
      staff_name: '教练甲',
      product_name: '成人基础班',
      amount_cents: 69900,
      is_reconciled: false
    }
  ];

  const tasksPayload = {
    today: SYNTHETIC_DEFAULT_DATE,
    tasks: [
      {
        id: 't_28_overdue',
        title: '核对 12-18 成人班收款凭证 13800001234',
        assigneeName: '周经理',
        visibility: 'team',
        status: 'open',
        dueDate: '2026-12-20',
        isOverdue: true
      },
      {
        id: 't_28_today',
        title: '梳理 28度 第三阶段会籍冲刺名单',
        assigneeName: '钱经理',
        visibility: 'team',
        status: 'open',
        dueDate: '2026-12-21',
        isOverdue: false
      },
      {
        id: 't_28_review',
        title: '泳训续费话术更新验收',
        assigneeName: '周经理',
        visibility: 'team',
        status: 'pending_review',
        dueDate: '2026-12-21'
      },
      {
        id: 't_28_draft_1',
        title: '复核泳训部冬季体验课排班',
        assigneeName: '周经理',
        visibility: 'team',
        status: 'draft',
        dueDate: '2026-12-22',
        draftAgeHours: 50
      },
      // 非 28 度私密任务（必须彻底过滤，只计整数 excludedNon28degCount = 2）
      {
        id: 't_non28_1',
        title: '小吃铺选址评估与地摊成本核算',
        sourceTitle: '餐饮项目选品讨论',
        assigneeName: '杨馆长',
        visibility: 'director_only',
        status: 'open',
        dueDate: '2026-12-22'
      },
      {
        id: 't_non28_2',
        title: '海外独立站冷启动测试方案',
        sourceTitle: '跨境周会',
        assigneeName: '杨馆长',
        visibility: 'director_only',
        status: 'draft',
        dueDate: '2026-12-22',
        draftAgeHours: 72
      }
    ]
  };

  return { snapshot, managerReports, reportDeals, tasksPayload };
}

export function createManagerReportsMock(options = {}) {
  const {
    defaultDate = SYNTHETIC_DEFAULT_DATE,
    failSnapshot = false,
    failManagerReports = false,
    failReportDeals = false,
    failTasks = false
  } = options;

  return {
    async fetchOverview({ date = null } = {}) {
      const asOfDate = validateOverviewDate(date, defaultDate);
      const bundle = buildSyntheticManagerReportsBundle();
      const sourceStatus = {
        snapshot: failSnapshot ? 'degraded' : 'fresh',
        managerReports: failManagerReports ? 'degraded' : 'fresh',
        reportDeals: failReportDeals ? 'degraded' : 'fresh',
        tasks: failTasks ? 'degraded' : 'fresh'
      };
      if (failSnapshot && failManagerReports) {
        throw new StoreError('UPSTREAM_UNAVAILABLE', '经理日报与业绩数据源均暂不可用，请稍后重试', 502);
      }
      return buildManagerReportsOverview({
        asOfDate,
        generatedAt: '2026-12-21T01:00:00.000Z',
        snapshot: failSnapshot ? null : bundle.snapshot,
        managerReports: failManagerReports ? null : bundle.managerReports,
        managerReportSourceHealth: Object.fromEntries(['legacy', 'market'].map((source) => [source, {
          status: 'ok', last_success_at: '2026-12-21T01:00:00.000Z', success_through_date: '2026-12-21'
        }])),
        reportDeals: failReportDeals ? null : bundle.reportDeals,
        tasksPayload: failTasks ? null : bundle.tasksPayload,
        sourceStatus
      });
    }
  };
}
