'use strict';

const DEPARTMENTS = [
  { name: '泳训部', role: 'coach', product: '产品' },
  { name: '会籍部', role: 'sales', product: '卡型' },
];
const TIERS = [100, 110, 120, 130, 140];
const ANNUAL_TARGETS = {
  '泳训部': [3480000, 3828000, 4176000, 4524000, 4870000],
  '会籍部': [2770000, 3047000, 3324000, 3601000, 3880000],
  // 市场部为半年目标；140% 档 H1 350,000 元、H2 1,050,000 元。
  '市场部': [1000000, 1100000, 1200000, 1300000, 1400000],
  '健身部': [220000, 242000, 264000, 286000, 300000],
};
const ANNUAL_PERSONAL_TARGETS = {};
const VIEWS = {
  month: { start: '2026-12-01', end: '2027-01-01', targetPeriod: '2026-12' },
  year: { start: '2027-01-01', end: '2028-01-01' },
};
const $ = id => document.getElementById(id);
const formatInt = new Intl.NumberFormat('zh-CN');
const formatSyncTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const dayMs = 86400000;
const asDate = key => new Date(key + 'T00:00:00Z');
const dayDistance = (start, end) => (asDate(end) - asDate(start)) / dayMs;
const shiftDay = (day, distance) => new Date(+asDate(day) + distance * dayMs).toISOString().slice(0, 10);
const nextMonth = key => {
  const day = asDate(key);
  day.setUTCMonth(day.getUTCMonth() + 1);
  return day.toISOString().slice(0, 10);
};
const absolute = value => value < 0n ? -value : value;
const missing = (actual, goal) => goal == null ? null : goal > actual ? goal - actual : 0n;
const rate = (actual, goal) => goal > 0n ? Number(actual) / Number(goal) : null;
const percent = value => value == null ? '—' : (value * 100).toFixed(1) + '%';
const width = value => Math.min(100, Math.max(0, (value || 0) * 100)) + '%';
const countFormat = value => formatInt.format(value);
let currentView = 'month';
let currentFilter = 'all';
let requestId = 0;
let model;
let rankingExpanded = false;
const RANKING_LIMIT = 10;

// PostgREST 将金额转为十进制文本。先对齐小数位，再以整数累加和求差。
// 数据查询、目标档位和汇总口径与桌面版 boss.html 对齐。
function moneyFormat(values) {
  const decimals = value => (String(value).split('.')[1] || '').length;
  const scale = values.reduce((max, value) => Math.max(max, decimals(value)), 0);
  const factor = 10n ** BigInt(scale);
  const parse = value => {
    const [whole, fraction = ''] = String(value).split('.');
    const digits = whole + fraction.padEnd(scale, '0');
    return BigInt(digits);
  };
  const text = value => {
    if (value == null) return '—';
    const digits = absolute(value);
    const fraction = (digits % factor).toString().padStart(scale, '0').replace(/0+$/, '');
    const whole = formatInt.format(digits / factor);
    return (value < 0n ? '−' : '') + whole + (fraction ? '.' + fraction : '');
  };
  return { parse, text };
}

function progress(value) {
  return `<div class="track" aria-hidden="true"><i style="--width:${width(value)}"></i></div>`;
}

async function readPages(query) {
  const rows = [];
  const size = 500;
  while (true) {
    const { data, error } = await query().range(rows.length, rows.length + size - 1);
    if (error) throw new Error(error.message);
    rows.push(...data);
    if (data.length < size) return rows;
  }
}

async function load(view, today) {
  const db = window.cloud.database;
  const period = VIEWS[view];
  const todayInView = today < period.start ? period.start : today >= period.end ? shiftDay(period.end, -1) : today;
  const workMonth = todayInView.slice(0, 7) + '-01';
  const yesterday = shiftDay(today, -1);
  const [deals, staff, targets, logs, yesterdayLogs, metaRows] = await Promise.all([
    readPages(() => db.from('wecom_deals').select('dept,staff_name,deal_date,product,card_type,attribute,amount::text')
      .gte('deal_date', period.start).lt('deal_date', period.end).order('id')),
    readPages(() => db.from('staff').select('id,name,role,active,is_test').order('id')),
    period.targetPeriod ? readPages(() => db.from('targets').select('scope,staff_id,dept,target_value::text')
      .eq('period', period.targetPeriod).eq('metric', '业绩').order('id')) : [],
    readPages(() => db.from('worklogs').select('staff_name,log_date,metrics')
      .gte('log_date', workMonth).lt('log_date', nextMonth(workMonth)).order('id')),
    readPages(() => db.from('worklogs').select('staff_name').eq('log_date', yesterday).order('id')),
    readPages(() => db.from('wecom_sync_meta').select('value').eq('key', 'deals_last_sync').order('key')),
  ]);
  const meta = metaRows[0]?.value;
  const anomalies = meta?.anomalies || {};
  const decimal = moneyFormat([
    ...deals.map(deal => deal.amount), ...targets.map(target => target.target_value),
    ...Object.values(ANNUAL_PERSONAL_TARGETS),
    ...(anomalies.daily_variance || []).flatMap(entry => [entry.daily_amount, entry.reported_amount, entry.difference]),
  ]);
  const deptGoals = new Map(targets.filter(row => row.scope === 'dept' && row.target_value != null)
    .map(row => [row.dept, decimal.parse(row.target_value)]));
  const personGoals = new Map(targets.filter(row => row.scope === 'person' && row.target_value != null)
    .map(row => [row.staff_id, decimal.parse(row.target_value)]));
  const active = staff.filter(person => person.active === true && person.is_test === false && !window.isTestStaff(person));
  const tests = new Set(staff.filter(window.isTestStaff).map(person => person.name));
  const eligibleDeals = deals.filter(deal => !tests.has(deal.staff_name) && !window.isTestStaff(deal));
  const summaries = DEPARTMENTS.map(dept => ({
    ...dept,
    goal: view === 'year' ? decimal.parse(ANNUAL_TARGETS[dept.name][0]) : deptGoals.get(dept.name),
    actual: 0n, count: 0, days: new Map(), employees: new Map(), products: new Map(),
    types: new Map([['新客', 0], ['老客', 0], ['未标注', 0]]),
  }));
  const byDepartment = new Map(summaries.map(dept => [dept.name, dept]));
  for (const deal of eligibleDeals) {
    const dept = byDepartment.get(deal.dept);
    if (!dept) continue;
    const amount = decimal.parse(deal.amount);
    dept.actual += amount;
    dept.count++;
    increment(dept.days, deal.deal_date, amount);
    increment(dept.employees, deal.staff_name, amount);
    increment(dept.products, deal.product?.trim() || deal.card_type?.trim() || '未标注', amount);
    const label = deal.attribute?.trim() || '未标注';
    dept.types.set(label, (dept.types.get(label) || 0) + 1);
  }
  const workByStaff = summarizeWork(logs, new Map(staff.map(person => [person.name, person.role])));
  const byRole = new Map(summaries.map(dept => [dept.role, dept]));
  const ranking = staff.filter(person => {
    const dept = byRole.get(person.role);
    return dept && !window.isTestStaff(person) && (person.active || dept.employees.has(person.name));
  }).map(person => {
    const dept = byRole.get(person.role);
    const annualGoal = ANNUAL_PERSONAL_TARGETS[person.name];
    const goal = view === 'year' ? (annualGoal == null ? null : decimal.parse(annualGoal)) : personGoals.get(person.id);
    const actual = dept.employees.get(person.name) ?? 0n;
    return { ...person, dept, goal, actual, work: workByStaff.get(person.name) };
  }).sort((a, b) => compareMoney(b.actual, a.actual) || a.name.localeCompare(b.name, 'zh-CN'));
  const filedYesterday = new Set(yesterdayLogs.map(log => log.staff_name));
  return {
    view, period, today, yesterday, workMonth, decimal, summaries, ranking, meta, anomalies,
    missed: active.filter(person => !filedYesterday.has(person.name)),
  };
}

function increment(map, key, value) {
  map.set(key, (map.get(key) ?? 0n) + value);
}

function compareMoney(a, b) {
  return a === b ? 0 : a > b ? 1 : -1;
}

function summarizeWork(logs, roles) {
  const latest = new Map();
  // 按主键升序读取。同一员工同日若有多行，使用最后一行。
  for (const log of logs) latest.set(JSON.stringify([log.staff_name, log.log_date]), log);
  const staff = new Map();
  for (const { staff_name, metrics } of latest.values()) {
    if (!staff.has(staff_name)) staff.set(staff_name, { days: 0, metrics: new Map() });
    const work = staff.get(staff_name);
    work.days++;
    for (const [key, value] of Object.entries(window.normalizeWorkloadMetrics(roles.get(staff_name), metrics))) {
      if (value != null && value !== '' && Number.isFinite(Number(value))) {
        work.metrics.set(key, (work.metrics.get(key) || 0) + Number(value));
      }
    }
  }
  return staff;
}


function renderOverview({ view, period, today, summaries, decimal }) {
  const actual = summaries.reduce((total, dept) => total + dept.actual, 0n);
  const goal = summaries.every(dept => dept.goal != null)
    ? summaries.reduce((total, dept) => total + dept.goal, 0n) : null;
  const completion = rate(actual, goal);
  const totalDays = dayDistance(period.start, period.end);
  const elapsedDays = Math.max(0, Math.min(totalDays, dayDistance(period.start, today)));
  const timeProgress = elapsedDays / totalDays;
  const lagging = completion != null && completion < timeProgress;

  $('period').textContent = `${period.start} 至 ${shiftDay(period.end, -1)}`;
  $('actual').textContent = decimal.text(actual);
  $('goal').textContent = goal == null ? '待配置' : decimal.text(goal);
  $('completion').textContent = percent(completion);
  $('gap').textContent = decimal.text(missing(actual, goal));

  let paceLabel = '达到时间进度';
  if (today < period.start) paceLabel = view === 'year' ? '2027 年度未开始' : '测试月未开始';
  else if (completion == null) paceLabel = '当前目标待配置';
  else if (lagging) paceLabel = `落后 ${((timeProgress - completion) * 100).toFixed(1)} 个百分点`;
  $('pace').classList.toggle('warning', lagging);
  $('pace').innerHTML = `<strong>${paceLabel}</strong> <span>· 时间进度 ${percent(timeProgress)}</span>`;

  $('annual').hidden = view !== 'year';
  if (view !== 'year') return;

  const levels = TIERS.map((tier, index) => {
    const goals = summaries.map(dept => decimal.parse(ANNUAL_TARGETS[dept.name][index]));
    return { tier, goals, total: goals.reduce((sum, value) => sum + value, 0n) };
  });
  const next = levels.find(level => actual < level.total);
  $('next-tier').textContent = next
    ? `距下一档 ${next.tier}% 还差 ${decimal.text(next.total - actual)} 元` : '已达到最高档 140%';
  $('tiers').innerHTML = levels.map(level => `
    <article class="panel tier ${level === next ? 'next' : ''}">
      <div class="row">
        <h3>${level.tier}%</h3>
        <strong class="tier-total">${decimal.text(level.total)} <span>元</span></strong>
      </div>
      <p class="muted">泳训 ${decimal.text(level.goals[0])} · 会籍 ${decimal.text(level.goals[1])}</p>
      ${progress(rate(actual, level.total))}
    </article>`).join('');
}

function renderDepartments({ summaries, decimal }) {
  const count = summaries.reduce((total, dept) => total + dept.count, 0);
  $('deal-count').textContent = count ? `逐单 ${countFormat(count)} 条` : '暂无成交';
  $('departments').innerHTML = summaries.map(dept => {
    const completion = rate(dept.actual, dept.goal);
    return `
      <article class="panel department ${dept.role}">
        <div class="row">
          <h3>${dept.name}</h3>
          <strong class="dept-rate" aria-label="完成率 ${percent(completion)}">${percent(completion)}</strong>
        </div>
        <p class="dept-values">
          <strong class="dept-amount">${decimal.text(dept.actual)}</strong>
          <span class="muted">/ ${dept.goal == null ? '目标待配置' : decimal.text(dept.goal) + ' 元'}</span>
        </p>
        ${progress(completion)}
        <div class="row muted">
          <p>缺口 ${decimal.text(missing(dept.actual, dept.goal))}</p>
          <p>${countFormat(dept.count)} 单</p>
        </div>
      </article>`;
  }).join('');
}

function renderTrend({ summaries, period, today, decimal }) {
  const trend = $('trend');
  if (!summaries.some(dept => dept.count)) {
    trend.innerHTML = '<p class="muted">暂无逐日成交数据</p>';
    return;
  }

  const days = Array.from({ length: dayDistance(period.start, period.end) },
    (_, index) => shiftDay(period.start, index));
  const values = days.map(day => summaries.map(dept => dept.days.get(day) ?? (day <= today ? 0n : null)));
  let max = 0n;
  let min = 0n;
  let finalIndex = 0;
  values.forEach((row, index) => {
    for (const value of row) {
      if (value == null) continue;
      if (value > max) max = value;
      if (value < min) min = value;
      finalIndex = index;
    }
  });

  const x = index => 3 + 314 * index / (days.length - 1);
  const y = value => 106 - 100 * Number(value - min) / (Number(max - min) || 1);
  const lines = summaries.map((dept, series) => {
    const segments = [];
    let command = 'M';
    values.forEach((row, index) => {
      const value = row[series];
      if (value == null) {
        command = 'M';
        return;
      }
      const point = `${x(index).toFixed(2)} ${y(value).toFixed(2)}`;
      // 短横线使只有单日数据的线段同样可见。
      segments.push(`${command}${point}${command === 'M' ? 'h.5' : ''}`);
      command = 'L';
    });
    return `<path class="series ${dept.role}" d="${segments.join(' ')}"/>`;
  }).join('');

  trend.innerHTML = `
    <p class="trend-axis">区间 ${decimal.text(min)} 至 ${decimal.text(max)} 元</p>
    <svg class="trend-plot" viewBox="0 0 320 112" preserveAspectRatio="none"
         role="img" aria-label="泳训部和会籍部逐日成交金额折线图">
      <path class="grid-line" d="M3 6H317 M3 56H317 M3 106H317" fill="none"/>
      <line class="baseline" x1="3" x2="317" y1="${y(0n)}" y2="${y(0n)}"/>
      ${lines}
      <line id="trend-guide" class="guide" x1="3" x2="3" y1="6" y2="106"/>
    </svg>
    <div class="row trend-labels" aria-hidden="true"><span>${days[0].slice(5)}</span><span>${days.at(-1).slice(5)}</span></div>
    <input id="trend-day-picker" class="trend-slider" type="range" min="0" max="${finalIndex}"
           value="${finalIndex}" aria-label="逐日查询日期" ${finalIndex === 0 ? 'disabled' : ''}>
    <output id="trend-day" class="trend-day" for="trend-day-picker" aria-live="off"></output>`;

  const slider = $('trend-day-picker');
  const selectDay = () => {
    const index = slider.valueAsNumber;
    const day = days[index];
    const amounts = values[index];
    const position = x(index);
    $('trend-guide').setAttribute('x1', position);
    $('trend-guide').setAttribute('x2', position);
    slider.setAttribute('aria-valuetext', day);
    $('trend-day').innerHTML = `<time datetime="${day}">${day}</time>` + summaries.map((dept, series) =>
      `<span class="${dept.role}">${dept.name} <strong>${amounts[series] == null ? '—' :
        decimal.text(amounts[series]) + ' 元'}</strong></span>`).join('');
  };
  slider.addEventListener('input', selectDay);
  selectDay();
}

function renderMix(dept, decimal) {
  if (!dept.count) {
    return `<article class="panel mix ${dept.role}"><h3>${dept.name}</h3><p class="empty muted">暂无成交</p></article>`;
  }

  const types = [...dept.types];
  const colors = ['#55dac1', '#68acff', '#91a8bf', '#c3a5eb'];
  const color = index => colors[Math.min(index, colors.length - 1)];
  const products = [...dept.products].sort((a, b) => compareMoney(b[1], a[1]) || a[0].localeCompare(b[0], 'zh-CN'));
  const top = products.slice(0, 4);
  if (products.length > 4) {
    top.push(['其他（合计）', products.slice(4).reduce((total, [, amount]) => total + amount, 0n)]);
  }
  const largest = top.reduce((max, [, amount]) => absolute(amount) > max ? absolute(amount) : max, 0n);
  return `
    <article class="panel mix ${dept.role}">
      <h3>${dept.name}</h3>
      <h4>成交占比（按单数）</h4>
      <div class="segments" aria-hidden="true">${types.map(([, count], index) =>
        `<i style="--category:${color(index)};--width:${width(count / dept.count)}"></i>`).join('')}</div>
      <ul class="categories">${types.map(([name, count], index) => `
        <li><span><i class="dot" style="--category:${color(index)}"></i>${escHtml(name)}</span>
          <span>${countFormat(count)} 单 · ${percent(count / dept.count)}</span></li>`).join('')}</ul>
      <h4>${dept.product}结构（元）</h4>
      <ul class="products">${top.map(([name, amount]) =>
        `<li style="--width:${width(rate(absolute(amount), largest))}"><span>${escHtml(name)}</span><span>${decimal.text(amount)}</span></li>`).join('')}</ul>
    </article>`;
}

function renderRanking({ ranking, workMonth, decimal }) {
  const rows = ranking.filter(person => currentFilter === 'all' || person.role === currentFilter);
  const visible = rankingExpanded ? rows : rows.slice(0, RANKING_LIMIT);
  $('staff-count').textContent = rows.length === visible.length ? `${rows.length} 人` : `前 ${visible.length} 名 / ${rows.length} 人`;

  const toggle = $('expand-ranking');
  toggle.hidden = rows.length <= RANKING_LIMIT;
  toggle.setAttribute('aria-expanded', String(rankingExpanded));
  toggle.textContent = rankingExpanded ? '收起' : `展开全部（${rows.length} 人）`;

  $('ranking').innerHTML = rows.length ? `
    <table class="staff-table" aria-label="员工排名，金额单位为元">
      <colgroup><col><col><col><col><col></colgroup>
      <thead><tr>
        <th scope="col">名次</th><th scope="col">员工</th><th scope="col">实绩</th>
        <th scope="col">完成率</th><th scope="col">缺口</th>
      </tr></thead>
      <tbody>${visible.map(({ name, role, dept, goal, actual }, index) => `
        <tr>
          <td>${index + 1}</td>
          <td><strong>${escHtml(name)}</strong><span class="staff-dept ${role}">${dept.name}</span></td>
          <td>${decimal.text(actual)}</td>
          <td>${percent(rate(actual, goal))}</td>
          <td>${goal == null ? '待配置' : decimal.text(missing(actual, goal))}</td>
        </tr>`).join('')}</tbody>
    </table>` : '<p class="empty muted">暂无员工</p>';

  $('workload').innerHTML = `
    <p class="muted">统计月 ${workMonth.slice(0, 7)} · 当前榜单 ${visible.length} 人</p>
    <ul class="work-list">${visible.map(({ name, role, goal, work }) => {
      const metrics = (window.WORKLOAD_METRICS[role] || []).filter(key => work?.metrics.has(key));
      return `
        <li>
          <div class="row">
            <strong>${escHtml(name)}</strong>
            <span class="muted">已填报 ${work?.days || 0} 天</span>
          </div>
          <p class="muted">个人目标 ${goal == null ? '待配置' : decimal.text(goal) + ' 元'}</p>
          <div class="work-metrics">${metrics.length ? metrics.map(key =>
            `<span>${key} <strong>${countFormat(work.metrics.get(key))}</strong></span>`).join('') : '暂无工作量记录'}</div>
        </li>`;
    }).join('')}</ul>`;
}

function renderAudit({ meta, anomalies, missed, yesterday, decimal }) {
  const groups = new Map();
  for (const person of missed) {
    const dept = DEPARTMENTS.find(dept => dept.role === person.role)?.name || '其他';
    if (!groups.has(dept)) groups.set(dept, []);
    groups.get(dept).push(person.name);
  }
  const missingGroups = [...groups].map(([dept, names]) =>
    `<p><strong>${dept}</strong> · ${names.map(escHtml).join('、')}</p>`).join('');
  const aliases = anomalies.account_checks || [];
  const merged = anomalies.merged_accounts || [];
  const unknown = anomalies.unknown_staff || [];
  const variances = [...(anomalies.daily_variance || [])].sort((a, b) =>
    compareMoney(absolute(decimal.parse(b.difference)), absolute(decimal.parse(a.difference))));
  const renderAccounts = (entries, audit) => entries.map(entry =>
    `<li>${escHtml(entry.staff_name)} · ${(entry.accounts || []).map(account => escHtml(account.name) +
      (audit && !account.reports ? ' 本次未出现' : ` ${countFormat(account.reports)} 份日报`)).join('，')}</li>`).join('');

  const items = [
    {
      id: 'missing-logs',
      title: `昨日漏填 · ${missed.length} 人`,
      warning: missed.length > 0,
      body: `<p class="muted">${yesterday}</p>${missingGroups || '<p>在职员工均已填报</p>'}`,
    },
    {
      id: 'blank-rows',
      title: `过滤空白行 · ${meta ? countFormat(anomalies.blank_rows ?? 0) + ' 行' : '暂无记录'}`,
      body: `<p>${meta ? `最近同步区间 ${escHtml(meta.range_start)} 至 ${escHtml(meta.range_end)}` :
        '暂无同步记录'}</p>${unknown.length ? `<p class="warning">花名册异常 ${unknown.length} 行</p>` : ''}`,
    },
    {
      id: 'merged-accounts',
      title: `双号合并 · ${meta ? merged.length + ' 组' : '暂无记录'}`,
      body: `<ul class="audit-list">${renderAccounts(aliases, true)}${renderAccounts(merged, false)}
        ${!aliases.length && !merged.length ? '<li>暂无归并记录</li>' : ''}</ul>`,
    },
    {
      id: 'daily-variance',
      title: `逐单核验差额 · ${meta ? variances.length + ' 行' : '暂无记录'}`,
      warning: variances.length > 0,
      body: `<ul class="audit-list">${variances.length ? variances.slice(0, 5).map(entry => `
        <li>${escHtml(entry.date)} · ${escHtml(entry.staff_name)} · ${escHtml(entry.dept)}
          <b>${decimal.text(decimal.parse(entry.difference))} 元</b><br>
          逐单 ${decimal.text(decimal.parse(entry.daily_amount))} · 日报 ${decimal.text(decimal.parse(entry.reported_amount))}</li>
      `).join('') : `<li>${meta ? '逐单金额与原表日报合计一致' : '暂无核验记录'}</li>`}</ul>
      ${variances.length > 5 ? '<p class="muted">按绝对差额显示前 5 行</p>' : ''}`,
    },
  ];
  const open = new Set([...$('audit').querySelectorAll('details[open]')].map(item => item.id));
  $('audit').innerHTML = items.map(item => `
    <details id="${item.id}" class="disclosure" ${open.has(item.id) ? 'open' : ''}>
      <summary${item.warning ? ' class="warning"' : ''}>${item.title}</summary>
      <div class="disclosure-body">${item.body}</div>
    </details>`).join('');
}

async function refresh() {
  const id = ++requestId;
  const status = $('status');
  const synced = $('last-sync');
  model = null;
  $('refresh').disabled = true;
  $('dashboard').hidden = true;
  status.dataset.error = 'false';
  status.textContent = '正在读取数据…';

  try {
    if (!window.cloud?.database) throw new Error('云端连接初始化失败');
    const data = await load(currentView, window.getShanghaiDateKey(new Date()));
    if (id !== requestId) return;
    renderOverview(data);
    renderDepartments(data);
    renderTrend(data);
    $('mix').innerHTML = data.summaries.map(dept => renderMix(dept, data.decimal)).join('');
    renderRanking(data);
    renderAudit(data);

    const syncedAt = new Date(data.meta?.synced_at ?? NaN);
    if (Number.isNaN(syncedAt.getTime())) {
      synced.textContent = '暂无记录';
      synced.removeAttribute('datetime');
    } else {
      synced.textContent = formatSyncTime.format(syncedAt);
      synced.dateTime = syncedAt.toISOString();
    }
    model = data;
    $('dashboard').hidden = false;
    status.textContent = '';
  } catch (error) {
    if (id !== requestId) return;
    if (!synced.dateTime) synced.textContent = '读取失败';
    status.dataset.error = 'true';
    status.textContent = `读取数据失败，请刷新重试。 ${error.message}`;
  } finally {
    if (id === requestId) $('refresh').disabled = false;
  }
}

function bindSwitch(group, key, change) {
  for (const button of $(group).querySelectorAll('button')) {
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-pressed') === 'true') return;
      $(group).querySelector('[aria-pressed=true]').setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-pressed', 'true');
      change(button.dataset[key]);
    });
  }
}

bindSwitch('views', 'view', view => {
  currentView = view;
  rankingExpanded = false;
  refresh();
});
bindSwitch('filters', 'filter', filter => {
  currentFilter = filter;
  rankingExpanded = false;
  if (model) renderRanking(model);
});
$('expand-ranking').addEventListener('click', () => {
  rankingExpanded = !rankingExpanded;
  if (model) renderRanking(model);
});
$('refresh').addEventListener('click', refresh);
refresh();
