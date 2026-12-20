export function performanceSeed({ scope, view, range }) {
  const director = scope === 'director';
  const tag = director ? '总监合成' : '经理合成';
  const year = view === 'year';
  const relativeDay = range === 'yesterday' ? 15 : 16;
  const dealDate = year ? '2027-01-02' : '2026-12-' + relativeDay;
  const staff = [
    { id: tag + '-coach', name: tag + 'A', role: 'coach', active: true },
    { id: tag + '-sales', name: tag + 'B', role: 'sales', active: true }
  ];
  const deal = (index, dept, amount, product = '合成产品') => ({
    dept, staff_name: staff[index].name, deal_date: dealDate, product, attribute: '新客', amount
  });
  const coachMetrics = { 资源: 12, 体验课: 5, 培训班出勤: 18, 私教课: 9, 电话: 24, 场地开发: 3, 明日预约: 6 };
  const salesMetrics = { 资源: 15, 电话: 38, 到访: 7 };
  return {
    scope, today: '2026-12-16', staff,
    deals: [
      deal(0, '泳训部', director ? '11600.25' : '9200.20'),
      deal(1, '会籍部', '8300.70'),
      deal(0, '泳训部', '0.00', '零元占位单')
    ],
    targets: year ? [] : staff.map((person) => ({ scope: 'person', staff_id: person.id, target_value: '10000.00' })),
    logs: [
      { staff_name: staff[0].name, log_date: dealDate, metrics: coachMetrics },
      { staff_name: staff[1].name, log_date: dealDate, metrics: salesMetrics }
    ],
    yesterdayLogs: [{ staff_name: staff[0].name }],
    meta: {
      synced_at: '2026-12-16T01:00:00Z', range_start: '2026-12-01', range_end: '2026-12-16',
      anomalies: {
        blank_rows: 0,
        daily_variance: [
          {
            date: dealDate, staff_name: staff[0].name, dept: '泳训部',
            daily_amount: director ? '11600.25' : '9200.20',
            reported_amount: director ? '11200.25' : '9000.20',
            difference: director ? '400.00' : '200.00'
          }
        ]
      }
    },
    policy: {
      annualPersonalTargets: {},
      annualTargets: { coach: ['80000', '88000', '96000', '104000', '112000'], sales: ['70000', '77000', '84000', '91000', '98000'] },
      workloadMetrics: {
        coach: ['资源', '体验课', '培训班出勤', '私教课', '电话', '场地开发', '明日预约'],
        sales: ['资源', '电话', '到访']
      }
    }
  };
}
