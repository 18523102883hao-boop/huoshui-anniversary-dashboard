
  'use strict';

  const DEPARTMENTS = [
    { name: '泳训部', role: 'coach', color: '#a78bfa', product: '产品' },
    { name: '会籍部', role: 'sales', color: '#22d3ee', product: '卡型' },
  ];
  const TIERS = [100, 110, 120, 130, 140];
  // 数值与 targets.target_value 同口径（数据库为两位小数，1 元 = 100），故统一 ×100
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
  let currentRange = 'month';
  let currentFilter = 'all';
  let requestId = 0;
  let model;
  let trend;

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
    return { parse, text, chart: value => Number(value) / Number(factor) };
  }

  function progress(value) {
    return `<div class="track" aria-hidden="true"><i style="--width:${width(value)}"></i></div>`;
  }


  function rangeBounds(today, basePeriod, range) {
    const clampDay = d => (d < basePeriod.start ? basePeriod.start : d >= basePeriod.end ? shiftDay(basePeriod.end, -1) : d);
    if (range === 'month') return [basePeriod.start, shiftDay(basePeriod.end, -1)];
    const base = clampDay(today);
    if (range === 'yesterday') { const y = shiftDay(base, -1); return [y < basePeriod.start ? basePeriod.start : y, y < basePeriod.start ? basePeriod.start : y]; }
    const dt = new Date(base + 'T00:00:00Z');
    const dow = (dt.getUTCDay() + 6) % 7;
    const mon = shiftDay(base, -dow);
    return [mon < basePeriod.start ? basePeriod.start : mon, base];
  }

  function resolveBasePeriod(view, today) {
    if (view === 'year') return VIEWS.year;
    if (typeof today === 'string' && today.startsWith('2027-')) {
      const start = today.slice(0, 7) + '-01';
      return { start, end: nextMonth(start), targetPeriod: today.slice(0, 7) };
    }
    return VIEWS.month;
  }
  function resolvePolicy(policy, today) {
    if (typeof today === 'string' && today.startsWith('2027-') && policy.targetPeriod !== today.slice(0, 7)) {
      return { ...policy, annualTargets: {}, monthlyTargets: {} };
    }
    return policy;
  }
  function sumTierTargets(summaries, index) {
    const values = summaries.map(dept => dept.tierTargets?.[index]);
    return values.every(value => value != null) ? values.reduce((sum, value) => sum + value, 0n) : null;
  }

  async function load(view) {
    const range = view === 'year' ? 'month' : currentRange;
    const { today, deals, staff, targets, logs, yesterdayLogs, meta, policy: rawPolicy } = await window.performanceAdapter.getSnapshot(view, range);
    const basePeriod = resolveBasePeriod(view, today);
    const explicitMonth = today.startsWith('2027-');
    const policy = resolvePolicy(rawPolicy, today);
    const [rangeStart, rangeEnd] = rangeBounds(today, basePeriod, range);
    const period = range === 'month' ? basePeriod
      : { ...basePeriod, start: rangeStart, end: shiftDay(rangeEnd, 1) };
    const todayInView = today < basePeriod.start ? basePeriod.start : today >= basePeriod.end ? shiftDay(basePeriod.end, -1) : today;
    const workMonth = todayInView.slice(0, 7) + '-01';
    const yesterday = shiftDay(today, -1);
    const anomalies = meta?.anomalies || {};
    const decimal = moneyFormat([
      ...deals.map(deal => deal.amount), ...targets.map(target => target.target_value),
      ...Object.values(policy.annualPersonalTargets), policy.december.baseline,
      ...Object.values(policy.annualTargets).flat().filter(Boolean),
      ...Object.values(policy.monthlyTargets || {}).flat().filter(Boolean),
      ...(anomalies.daily_variance || []).flatMap(entry => [entry.daily_amount, entry.reported_amount, entry.difference]),
    ]);
    const monthDays = BigInt(dayDistance(basePeriod.start, basePeriod.end));
    const rangeDays = BigInt(dayDistance(period.start, period.end));
    const scale = value => value * rangeDays / monthDays;
    const personGoals = new Map(targets.filter(row => row.scope === 'person' && row.target_value != null)
      .map(row => [row.staff_id, decimal.parse(row.target_value)]));
    if (range !== 'month' && view !== 'year') {
      personGoals.forEach((value, key) => personGoals.set(key, scale(value)));
    }
    const buildDeptTierTargets = dept => TIERS.map((tier, idx) => {
      if (view === 'year') {
        const raw = policy.annualTargets?.[dept.role]?.[idx];
        return raw == null ? null : decimal.parse(raw);
      }
      if (explicitMonth) {
        const raw = policy.monthlyTargets?.[dept.role]?.[idx];
        if (raw == null) return null;
        const parsed = decimal.parse(raw);
        return range !== 'month' ? scale(parsed) : parsed;
      }
      const base = decimal.parse(policy.december.baseline);
      const scaledBase = range !== 'month' ? scale(base) : base;
      return scaledBase * BigInt(tier) / 100n;
    });
    const active = staff.filter(person => person.active === true && !person.is_test);
    const tests = new Set(staff.filter(person => person.is_test).map(person => person.name));
    const eligibleDeals = deals.filter(deal => !tests.has(deal.staff_name) && deal.amount != null && decimal.parse(deal.amount) > 0n);
    const summaries = DEPARTMENTS.map(dept => {
      const tierTargets = buildDeptTierTargets(dept);
      return {
        ...dept,
        tierTargets,
        goal: tierTargets[0],
        actual: 0n, count: 0, days: new Map(), employees: new Map(), products: new Map(), productCounts: new Map(),
        types: new Map([['新客', 0], ['老客', 0], ['未标注', 0]]),
      };
    });
    const byDepartment = new Map(summaries.map(dept => [dept.name, dept]));
    for (const deal of eligibleDeals) {
      const dept = byDepartment.get(deal.dept);
      if (!dept) continue;
      const amount = decimal.parse(deal.amount);
      dept.actual += amount;
      dept.count++;
      increment(dept.days, deal.deal_date, amount);
      increment(dept.employees, deal.staff_name, amount);
      const pname = deal.product?.trim() || deal.card_type?.trim() || '未标注';
      increment(dept.products, pname, amount);
      increment(dept.productCounts, pname, 1n);
      const label = deal.attribute?.trim() || '未标注';
      dept.types.set(label, (dept.types.get(label) || 0) + 1);
    }
    const allActual = eligibleDeals.reduce((sum, deal) => sum + decimal.parse(deal.amount), 0n);
    const depositsByStaff = new Map();
    for (const deal of eligibleDeals) {
      if (deal.dept === '定金') increment(depositsByStaff, deal.staff_name, decimal.parse(deal.amount));
    }
    const lastDealByDept = new Map();
    for (const deal of eligibleDeals) {
      if (!lastDealByDept.has(deal.dept)) lastDealByDept.set(deal.dept, new Map());
      const m = lastDealByDept.get(deal.dept);
      if (!m.has(deal.staff_name) || deal.deal_date > m.get(deal.staff_name)) m.set(deal.staff_name, deal.deal_date);
    }
    const logsInRange = range === 'month' ? logs : logs.filter(log => log.log_date >= period.start && log.log_date < period.end);
    const workByStaff = summarizeWork(logsInRange);
    const byRole = new Map(summaries.map(dept => [dept.role, dept]));
    const ranking = staff.filter(person => {
      const dept = byRole.get(person.role);
      return dept && !person.is_test && !person.exclude_ranking
        && (person.active || dept.employees.has(person.name) || depositsByStaff.has(person.name));
    }).map(person => {
      const dept = byRole.get(person.role);
      const annualGoal = policy.annualPersonalTargets[person.name];
      const goal = view === 'year' ? (annualGoal == null ? null : decimal.parse(annualGoal)) : personGoals.get(person.id);
      const actual = (dept.employees.get(person.name) ?? 0n) + (depositsByStaff.get(person.name) ?? 0n);
      const lastDeal = lastDealByDept.get(dept.name)?.get(person.name) || null;
      const daysSince = lastDeal ? Math.max(0, Math.round(dayDistance(lastDeal, todayInView)))
        : Math.max(0, Math.round(dayDistance(basePeriod.start, todayInView)));
      return { ...person, dept, goal, actual, work: workByStaff.get(person.name), lastDeal, daysSince };
    }).sort((a, b) => compareMoney(b.actual, a.actual) || a.name.localeCompare(b.name, 'zh-CN'));
    const filedYesterday = new Set(yesterdayLogs.map(log => log.staff_name));
    const dealsView = eligibleDeals.map(deal => ({
      staff_name: deal.staff_name, deal_date: deal.deal_date,
      product: deal.product, card_type: deal.card_type,
      attribute: deal.attribute, amount: deal.amount, dept: deal.dept,
    }));
    return {
      view, basePeriod, period, today, yesterday, workMonth, decimal, summaries, ranking, allActual, meta, anomalies, policy, workloadMetrics: policy.workloadMetrics,
      missed: active.filter(person => !filedYesterday.has(person.name)), deals: dealsView,
    };
  }

  function increment(map, key, value) {
    map.set(key, (map.get(key) ?? 0n) + value);
  }

  function compareMoney(a, b) {
    return a === b ? 0 : a > b ? 1 : -1;
  }

  function summarizeWork(logs) {
    const latest = new Map();
    // 按主键升序读取。同一员工同日若有多行，使用最后一行。
    for (const log of logs) latest.set(JSON.stringify([log.staff_name, log.log_date]), log);
    const staff = new Map();
    for (const { staff_name, metrics } of latest.values()) {
      if (!staff.has(staff_name)) staff.set(staff_name, { days: 0, metrics: new Map() });
      const work = staff.get(staff_name);
      work.days++;
      for (const [key, value] of Object.entries(metrics || {})) {
        if (value != null && value !== '' && Number.isFinite(Number(value))) {
          work.metrics.set(key, (work.metrics.get(key) || 0) + Number(value));
        }
      }
    }
    return staff;
  }

    function renderKeyFacts(data) {
    const el = $('keyfacts');
    if (!el) return;
    const { summaries, ranking, decimal } = data;
    const depts = summaries.filter(dept => dept.goal != null);
    el.innerHTML = depts.map(dept => {
      const staff = (ranking || []).filter(p => p.dept && p.dept.name === dept.name);
      const sorted = [...staff].sort((a, b) => Number(b.actual) - Number(a.actual));
      const top = sorted[0];
      const bottom = sorted[sorted.length - 1];
      let best = null;
      for (const [name, amount] of dept.products) {
        if (!name || name === '未标注' || name === '其他（合计）') continue;
        if (!best || absolute(amount) > absolute(best[1])) best = [name, amount];
      }
      const newCust = dept.types.get('新客') || 0;
      const oldCust = dept.types.get('老客') || 0;
      const reached = staff.filter(p => p.goal != null && p.actual >= p.goal).length;
      const filled = staff.filter(p => p.work && p.work.days > 0).length;
      return `<article class="kf-card ${dept.role}">
        <h4>${dept.name}</h4>
        <dl class="kf-list">
          <div><dt>业绩头名</dt><dd class="ok"${top ? ` data-staff="${window.performanceAdapter.escHtml(top.name)}"` : ''}>${top ? window.performanceAdapter.escHtml(top.name) + ' ' + decimal.text(top.actual) : '—'}</dd></div>
          <div><dt>业绩末位</dt><dd class="bad"${bottom && bottom !== top ? ` data-staff="${window.performanceAdapter.escHtml(bottom.name)}"` : ''}>${bottom && bottom !== top ? window.performanceAdapter.escHtml(bottom.name) + ' ' + decimal.text(bottom.actual) : '—'}</dd></div>
          <div><dt>主力产品</dt><dd${best ? ` data-product="${window.performanceAdapter.escHtml(best[0])}" data-dept="${window.performanceAdapter.escHtml(dept.name)}"` : ''}>${best ? window.performanceAdapter.escHtml(best[0]) + ' ' + decimal.text(best[1]) + ' · ' + (dept.productCounts?.get(best[0]) || 0n) + ' 单（' + percent(Number(dept.productCounts?.get(best[0]) || 0n) / Math.max(1, dept.count)) + '）' : '—'}</dd></div>
          <div><dt>新客占比</dt><dd>${dept.count ? percent(newCust / dept.count) : '—'}</dd></div>
          <div><dt>老客占比</dt><dd>${dept.count ? percent(oldCust / dept.count) : '—'}</dd></div>
          <div><dt>达标 / 填报</dt><dd data-action="fill">${reached}/${staff.length} · ${filled}/${staff.length}</dd></div>
          ${(() => { const idle = [...staff].filter(p => p.daysSince > 0).sort((a,b)=>b.daysSince-a.daysSince)[0]; return `<div><dt>最久未开单</dt><dd data-action="nodays" data-dept="${window.performanceAdapter.escHtml(dept.name)}">${idle ? window.performanceAdapter.escHtml(idle.name) + ' ' + idle.daysSince + ' 天' : '全部有单'}</dd></div>`; })()}
        </dl>
      </article>`;
    }).join('');
  }
  function renderDeptOverview(summaries, decimal, timeProgress, remainDays) {
    const el = $('dept-overview');
    if (!el) return;
    el.innerHTML = summaries.filter(dept => dept.goal != null).map(dept => {
      const done = rate(dept.actual, dept.goal);
      const pace = timeProgress > 0 ? Number(dept.actual) / (Number(dept.goal) * timeProgress) : null;
      const tone = pace == null ? '' : pace >= 1 ? 'ok' : pace >= 0.8 ? 'warn' : 'bad';
      return `<article class="dept-ov ${dept.role}">
        <div class="dept-ov-top">
          <div class="dept-ov-left">
            <h3>${dept.name}</h3>
            <p class="dept-ov-num"><strong>${decimal.text(dept.actual)}</strong><span>/ ${decimal.text(dept.goal)}</span></p>
            <div class="dept-ov-bar"><i style="--w:${width(done)}"></i><u style="--x:${width(timeProgress)}"></u></div>
            <div class="dept-ov-stats">
              <div><em>达成进度</em><b class="${tone}">${percent(pace)}</b></div>
              <div><em>100% 缺口</em><b class="${tone}">${decimal.text(missing(dept.actual, dept.goal))}</b></div>
            </div>
          </div>
          <div class="dept-ov-ring" style="--pct:${Math.max(0, Math.min(100, (done || 0) * 100))}%">
            <span>${percent(done)}</span><em>完成率</em>
          </div>
        </div>
        <div class="dept-gaps">${TIERS.map((tier, i) => {
          const target = dept.tierTargets?.[i] ?? null;
          const gap = target == null ? null : target - dept.actual;
          return `<div class="t${i}"><em>${tier}% 缺口</em><b class="${gap != null && gap <= 0n ? 'ok' : ''}">${gap == null ? '—' : (gap > 0n ? decimal.text(gap) : '已达成')}</b></div>`;
        }).join('')}</div>
        <div class="dept-ov-tiers">${TIERS.map((tier, i) => {
          const target = dept.tierTargets?.[i] ?? null;
          const hit = target != null && dept.actual >= target;
          const d = target != null && remainDays > 0 && !hit ? (target - dept.actual) / BigInt(remainDays) : null;
          return `<div class="t${i}"><em>${tier}% 日需</em><b>${target == null ? '—' : (hit ? '已达成' : (d == null ? '—' : formatInt.format(Math.round(Number(d) / 100))))}</b></div>`;
        }).join('')}</div>
      </article>`;
    }).join('');
  }
  function renderMonthlyTiers(actual, decimal, timeProgress, remainDays, summaries) {
    const bar = $('tierbar');
    bar.hidden = false;
    const rows = summaries.filter(dept => dept.goal != null)
      .map(dept => ({ name: dept.name, goal: dept.goal, tierTargets: dept.tierTargets, actual: dept.actual }));
    if (rows.length && rows.length === summaries.length) {
      rows.push({
        name: '双部门合计',
        goal: rows.reduce((sum, row) => sum + row.goal, 0n),
        tierTargets: TIERS.map((_, ti) => sumTierTargets(rows, ti)),
        actual: rows.reduce((sum, row) => sum + row.actual, 0n),
        total: true,
      });
    }
    const tierRows = row => TIERS.map((tier, ti) => {
      const target = row.tierTargets?.[ti] ?? null;
      const done = target == null ? null : rate(row.actual, target);
      const pace = target != null && timeProgress > 0 ? Number(row.actual) / (Number(target) * timeProgress) : null;
      const hit = target != null && row.actual >= target;
      const daily = target != null && remainDays > 0 ? (target - row.actual) / BigInt(remainDays) : null;
      return `<div class="tier-row t${ti}" data-dept="${window.performanceAdapter.escHtml(row.name)}" data-tier="${tier}" title="点击查看该档到人明细">
        <span class="tier-tag">${tier}%</span>
        <div class="tier-line"><i class="${hit ? 'hit' : ''}" style="--w:${width(done)}"></i><u style="--x:${width(timeProgress)}"></u></div>
        <span class="tier-val">${percent(done)}</span>
        <span class="tier-sub">达成进度 ${percent(pace)}</span>
        <span class="tier-sub">${target == null ? '待配置' : (daily == null ? '—' : (hit ? '已达成' : '日需 ' + formatInt.format(Math.round(Number(daily) / 100))))}</span>
      </div>`;
    }).join('');
    bar.innerHTML = `
      <div class="row"><h3>五档进度 · 完成率 / 达成进度</h3><span class="subtle">完成率 = 实绩÷目标 · 达成进度 = 实绩÷(目标×时间进度) · 金色竖线 = 时间进度 ${percent(timeProgress)} · 剩余 ${remainDays} 天</span></div>
      <div class="tier-blocks">${rows.map(row => `
        <div class="tier-block ${row.total ? 'total' : ''}">
          <div class="tier-block-head"><strong>${row.name}</strong><span>实时业绩 ${decimal.text(row.actual)}</span></div>
          <div class="tier-row tier-head"><span></span><span></span><span>完成率</span><span>达成进度</span><span>日需</span></div>
          ${tierRows(row)}
        </div>`).join('')}</div>`;
  }
  function renderOverview(data) {
    const { view, period, today, summaries, decimal, meta, policy } = data;
    const beforeStart = today < period.start;
    const actual = data.allActual;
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
    const paceRate = goal != null && timeProgress > 0 ? Number(actual) / (Number(goal) * timeProgress) : null;
    $('paceRate').textContent = percent(paceRate);
    $('gap').textContent = decimal.text(missing(actual, goal));
    $('pace').classList.toggle('warning', lagging);
    let paceLabel = '当前达到时间进度';
    if (beforeStart) paceLabel = view === 'year' ? '2027 年度未开始' : '测试月未开始';
    else if (completion == null) paceLabel = '当前目标待配置';
    else if (lagging) paceLabel = `落后时间进度 ${((timeProgress - completion) * 100).toFixed(1)} 个百分点`;
    $('pace').innerHTML = `
      <div class="pace-summary"><strong>${paceLabel}</strong><span class="subtle">${view === 'year' ? '本年度已过' : '本月时间已过'} ${elapsedDays} 天</span></div>
      <div class="pace-meter">
        <div class="pace-meta"><span>业绩 ${percent(completion)}</span><span class="pace-text"><i class="pace-marker-dot" aria-hidden="true"></i>时间进度 ${percent(timeProgress)}</span></div>
        <div class="pace-progress">
          ${progress(completion)}<i class="marker" aria-hidden="true" style="--width:${width(timeProgress)}"></i>
        </div>
      </div>`;
    renderDeptOverview(summaries, decimal, timeProgress, totalDays - elapsedDays);
    renderKeyFacts(data);
    if ($('sync-stamp')) {
      const stamp = meta && meta.synced_at ? formatSyncTime.format(new Date(meta.synced_at)) : '—';
      $('sync-stamp').textContent = stamp;
      $('elapsed-days').textContent = elapsedDays;
      $('time-pct').textContent = percent(timeProgress);
    }
    $('annual').hidden = view !== 'year';
    $('tierbar').hidden = view === 'year';
    if (view !== 'year') { renderMonthlyTiers(actual, decimal, timeProgress, totalDays - elapsedDays, summaries);
    const target = document.createElement('p');
    target.className = 'muted december-target';
    target.textContent = today.startsWith('2027-')
      ? `${today.slice(0, 7)} 显式五档目标（140%：${summaries.map(s => s.name.replace('部', '') + ' ' + (s.tierTargets?.[4] == null ? '待配置' : decimal.text(s.tierTargets[4]))).join(' · ')} 元）`
      : `12月目标 ${policy.december.tier}% · 单部门 ${formatInt.format(Number(policy.december.amount))} 元`;
    $('tierbar').prepend(target); return; }
    if (summaries.some(dept => policy.annualTargets?.[dept.role]?.length !== 5 || !policy.annualTargets[dept.role].every(value => value !== null))) {
      $('annual').innerHTML = '<div class="row"><h3>年度目标五档</h3><span class="subtle">年度目标待配置</span></div>';
      return;
    }
  const levels = TIERS.map((tier, index) => {
      const goals = summaries.map(dept => (policy.annualTargets[dept.role]?.[index] == null ? null : decimal.parse(policy.annualTargets[dept.role][index])));
      return { tier, goals, total: goals.reduce((sum, value) => sum + value, 0n) };
    });
    const next = levels.find(level => actual < level.total);
    $('annual').innerHTML = `
      <div class="row"><h3>年度目标五档</h3><span class="subtle">${next
        ? `距下一档 ${next.tier}% 还差 ${decimal.text(next.total - actual)} 元` : '已达到最高档 140%'} </span></div>
      <div class="tiers">${levels.map(level => `
        <article class="tier ${level === next ? 'next' : ''}">
          <div class="row"><strong>${level.tier}%</strong><span class="subtle">完成 ${percent(rate(actual, level.total))}</span></div>
          <div>${decimal.text(level.total)} 元</div>
          <p class="subtle">泳训 ${decimal.text(level.goals[0])} · 会籍 ${decimal.text(level.goals[1])}</p>
          ${progress(rate(actual, level.total))}
        </article>`).join('')}</div>`;
  }

  function renderComparison(data) {
    const { summaries, period, today, decimal } = data;
    const totalDays = dayDistance(period.start, period.end);
    const elapsedDays = Math.max(0, Math.min(totalDays, dayDistance(period.start, today)));
    const timeProgress = elapsedDays / totalDays;
    const remainDays = totalDays - elapsedDays;
    const count = summaries.reduce((total, dept) => total + dept.count, data.deals.filter(deal => deal.dept === '定金').length);
    $('deal-count').textContent = '逐单记录 ' + countFormat(count) + ' 条';
    const deptTiers = dept => {
      if (dept.goal == null) return '';
      const pace = timeProgress > 0 ? Number(dept.actual) / (Number(dept.goal) * timeProgress) : null;
      const daily = (tier, ti) => {
        const target = dept.tierTargets?.[ti] ?? null;
        if (target == null || remainDays <= 0) return '—';
        if (dept.actual >= target) return '已达成';
        return formatInt.format(Math.round(Number((target - dept.actual) / BigInt(remainDays)) / 100));
      };
      return `<div class="dept-tiers">
        <p class="subtle">时间进度完成率 <strong>${percent(pace)}</strong></p>
        <div class="dept-daily">${TIERS.map((tier, ti) =>
          `<span><b>${tier}%</b>${daily(tier, ti)}</span>`).join('')}</div>
      </div>`;
    };
    $('departments').innerHTML = summaries.map(dept => `
      <article class="dept ${dept.role}">
        <div class="row"><h3>${dept.name}</h3><strong>${percent(rate(dept.actual, dept.goal))}</strong></div>
        <p><strong>${decimal.text(dept.actual)}</strong> <span class="subtle">/ ${decimal.text(dept.goal)} 元</span></p>
        ${progress(rate(dept.actual, dept.goal))}
        <p class="subtle">缺口 ${decimal.text(missing(dept.actual, dept.goal))} · ${countFormat(dept.count)} 单</p>
        ${deptTiers(dept)}
      </article>`).join('');
    $('mix').innerHTML = summaries.map(dept => renderMix(dept, decimal)).join('');
    summaries.forEach(dept => renderMixPie(dept));

    const days = Array.from({ length: dayDistance(period.start, period.end) }, (_, index) => shiftDay(period.start, index));
    if (!trend) trend = echarts.init($('trend'), null, { renderer: 'canvas' });
    trend.off('click');
    trend.on('click', params => { if (params && params.name) openDayDetail(params.name); });
    trend.resize();
    trend.setOption({
      animation: false,
      grid: { left: 60, right: 16, top: 18, bottom: 26 },
      tooltip: {
        trigger: 'axis', renderMode: 'richText',
        formatter: items => {
          const day = days[items[0]?.dataIndex];
          if (!day) return '';
          return [day, ...summaries.map(dept => `${dept.name}  ${decimal.text(dept.days.get(day) ?? 0n)} 元`)].join('\n');
        },
      },
      xAxis: {
        type: 'category', data: days, boundaryGap: false,
        axisLabel: { color: '#9bb2d4', formatter: value => value.slice(5) },
        axisLine: { lineStyle: { color: '#365579' } },
      },
      yAxis: {
        type: 'value', minInterval: 1,
        axisLabel: { color: '#9bb2d4', formatter: value => countFormat(value) },
        splitLine: { lineStyle: { color: '#274367', type: 'dashed' } },
      },
      series: summaries.map(dept => ({
        name: dept.name, type: 'line', symbolSize: 5, showSymbol: days.length < 60, itemStyle: { color: dept.color },
        lineStyle: { width: 2.4 }, areaStyle: { opacity: .06 },
        data: days.map(day => dept.days.has(day) || day <= today ? decimal.chart(dept.days.get(day) ?? 0n) : null),
      })),
    }, true);
  }

  const MIX_COLORS = ['#4adea9', '#68b9ff', '#899bbe', '#ba9ff1'];

  function chartOf(el) {
    if (!el) return null;
    return echarts.getInstanceByDom(el) || echarts.init(el, null, { renderer: 'canvas' });
  }

  function renderMixPie(dept) {
    const el = document.getElementById('mix-pie-' + dept.role);
    if (!el) return;
    const chart = chartOf(el);
    if (!chart) return;
    const data = [...dept.types].map(([name, count], index) => ({
      name, value: count, itemStyle: { color: MIX_COLORS[Math.min(index, MIX_COLORS.length - 1)] },
    }));
    chart.off('click');
    chart.on('click', params => { if (params && params.name) openTypeDetail(dept.role, params.name); });
    chart.setOption({
      animation: false,
      tooltip: { trigger: 'item', renderMode: 'richText', formatter: item => `${item.name}  ${item.value} 单 (${item.percent}%)` },
      series: [{
        type: 'pie', radius: ['52%', '80%'], center: ['50%', '50%'], label: { show: false },
        itemStyle: { borderColor: '#0b2138', borderWidth: 2 }, data,
      }],
    }, true);
    chart.resize();
  }

  function renderStaffChart(rows, decimal) {
    const el = $('staff-chart');
    if (!el) return;
    return;
    const chart = chartOf(el);
    if (!chart) return;
    const data = rows.slice(0, 12)
      .map(person => ({
        name: person.name,
        value: Number(person.actual) / 100,
        itemStyle: { color: person.role === 'coach' ? '#a78bfa' : '#22d3ee' },
      }))
      .sort((a, b) => a.value - b.value);
    chart.setOption({
      animation: false,
      grid: { left: 74, right: 78, top: 6, bottom: 6 },
      xAxis: {
        type: 'value',
        axisLabel: { color: '#9bb2d4', formatter: value => (value >= 10000 ? (value / 10000) + '万' : value) },
        splitLine: { lineStyle: { color: '#27405c' } },
      },
      yAxis: {
        type: 'category', data: data.map(item => item.name),
        axisLabel: { color: '#c8daee' }, axisLine: { lineStyle: { color: '#365579' } },
      },
      series: [{
        type: 'bar', data, barWidth: 11,
        label: { show: true, position: 'right', color: '#e8f1fa', formatter: item => formatInt.format(item.value) },
      }],
    }, true);
    chart.resize();
  }

  function renderMix(dept, decimal) {
    const types = [...dept.types];
    const colors = ['#4adea9', '#68b9ff', '#899bbe', '#ba9ff1'];
    const color = index => colors[Math.min(index, colors.length - 1)];
    const products = [...dept.products].sort((a, b) => compareMoney(b[1], a[1]) || a[0].localeCompare(b[0], 'zh-CN'));
    const top = products.slice(0, 4);
    if (products.length > 4) {
      top.push(['其他（合计）', products.slice(4).reduce((total, [, amount]) => total + amount, 0n)]);
    }
    const largest = top.reduce((max, [, amount]) => absolute(amount) > max ? absolute(amount) : max, 0n);
    return `
      <article class="mix ${dept.role}">
        <div class="row"><h3>${dept.name}</h3><span class="subtle">${countFormat(dept.count)} 条逐单记录</span></div>
        <div class="mix-body">
          <div>
            <h4>成交占比（按单数）<span class="hint">点击环形看逐单名单</span></h4>
            <div id="mix-pie-${dept.role}" class="mix-pie" role="img" aria-label="${dept.name}成交占比图"></div>
            <ul class="categories">${types.map(([name, count], index) =>
              `<li><span><i class="dot" style="--tone:${color(index)}"></i>${window.performanceAdapter.escHtml(name)}</span>
                <span>${countFormat(count)} 单 · ${percent(dept.count ? count / dept.count : 0)}</span></li>`).join('')}</ul>
          </div>
          <div>
            <h4>${dept.product}结构（元）</h4>
            ${top.length ? `<ul class="products">${top.map(([name, amount]) =>
              `<li class="mix-product${name === '其他（合计）' ? '' : ' clickable'}" title="${name === '其他（合计）' ? '' : '点击查看该产品逐单'}" data-dept="${window.performanceAdapter.escHtml(dept.name)}" data-product="${name === '其他（合计）' ? '' : window.performanceAdapter.escHtml(name)}" style="--width:${width(rate(absolute(amount), largest))}"><span>${window.performanceAdapter.escHtml(name)}</span><span>${decimal.text(amount)}</span></li>`).join('')}</ul>`
              : '<p class="subtle">暂无成交</p>'}
          </div>
        </div>
      </article>`;
  }

  function renderRanking(data) {
    lastDashData = data;
    const { ranking, workMonth, decimal } = data;
    $('staff-period').textContent = `${ranking.length} 人 · 填报与过程工作量统计月 ${workMonth.slice(0, 7)}`;
    const cols = [
      { role: 'coach', id: 'ranking-coach', wid: 'workload-coach' },
      { role: 'sales', id: 'ranking-sales', wid: 'workload-sales' },
    ];
    cols.forEach(({ role, id, wid }) => {
      const el = $(id);
      const wel = $(wid);
      const rows = [...ranking].filter(p => p.role === role);
      const perf = [...rows].sort((a, b) => Number(b.actual) - Number(a.actual));
      if (el) {
        if (!perf.length) { el.innerHTML = '<p class="subtle">暂无员工</p>'; }
        else {
          el.innerHTML = `<table>
            <thead><tr><th>排名</th><th>员工</th><th>当前业绩</th><th>完成率</th><th>距离目标</th><th>未开单</th><th>填报</th></tr></thead>
            <tbody>${perf.map((person, index) => {
              const { name, goal, actual, work } = person;
              const rateValue = rate(actual, goal);
              const tone = rateValue == null ? '' : rateValue >= 1 ? 'rate-ok' : rateValue >= 0.8 ? 'rate-warn' : 'rate-bad';
              return `<tr class="staff-row" data-name="${window.performanceAdapter.escHtml(name)}" data-role="${role}" title="点击查看逐单明细">
                <td>${index + 1}</td>
                <td><b>${window.performanceAdapter.escHtml(name)}</b></td>
                <td>${decimal.text(actual)}</td>
                <td class="${tone}">${percent(rateValue)}</td>
                <td>${goal == null ? '待配置' : decimal.text(missing(actual, goal))}</td>
                <td class="${(person || {}).daysSince >= 7 ? 'rate-bad' : (person || {}).daysSince >= 3 ? 'rate-warn' : ''}">${(person || {}).daysSince || 0} 天</td>
                <td>${work?.days || 0} 天</td>
              </tr>`;
            }).join('')}</tbody>
          </table>`;
        }
      }
      if (wel) {
        const wl = [...rows].sort((a, b) => (b.work?.days || 0) - (a.work?.days || 0) || Number(b.actual) - Number(a.actual));
        const metrics = data.workloadMetrics[role] || [];
        if (!wl.length) { wel.innerHTML = '<p class="subtle">暂无员工</p>'; }
        else {
          wel.innerHTML = `<table>
            <thead><tr><th>员工</th>${metrics.map(key => `<th>${window.performanceAdapter.escHtml(key)}</th>`).join('')}</tr></thead>
            <tbody>${wl.map(person => {
              const work = person.work;
              return `<tr class="staff-row" data-name="${window.performanceAdapter.escHtml(person.name)}" data-role="${role}" title="点击查看逐单明细">
                <td><b>${window.performanceAdapter.escHtml(person.name)}</b></td>
                ${metrics.map(key => `<td>${work?.metrics.has(key) ? countFormat(work.metrics.get(key)) : '—'}</td>`).join('')}
              </tr>`;
            }).join('')}</tbody>
          </table>`;
        }
      }
    });
    bindStaffRows();
  }

  let lastDashData = null;
  function bindStaffRows() {
    const host = $('dashboard');
    if (!host || host.dataset.staffBound) return;
    host.dataset.staffBound = '1';
    host.addEventListener('click', ev => {
      const row = ev.target.closest('.staff-row');
      if (row) { openStaffDetail(row.dataset.name); return; }
      const prod = ev.target.closest('.mix-product.clickable');
      if (prod) { openProductDetail(prod.dataset.dept, prod.dataset.product); return; }
      const st = ev.target.closest('[data-staff]');
      if (st) { openStaffDetail(st.dataset.staff); return; }
      const pr = ev.target.closest('[data-product]');
      if (pr && pr.dataset.product) { openProductDetail(pr.dataset.dept, pr.dataset.product); return; }
      const tr = ev.target.closest('.tier-row[data-tier]');
      if (tr) { openTierDetail(tr.dataset.dept, tr.dataset.tier); return; }
      const fill = ev.target.closest('[data-action="fill"]');
      if (fill) { openFillList(); return; }
      const nd = ev.target.closest('[data-action="nodays"]');
      if (nd) { openNoDealList(nd.dataset.dept); return; }
    });
    const modal = $('staff-modal');
    const close = () => { modal.hidden = true; };
    $('modal-close').addEventListener('click', close);
    modal.addEventListener('click', ev => { if (ev.target === modal) close(); });
    document.addEventListener('keydown', ev => { if (ev.key === 'Escape') close(); });
  }
  function openTypeDetail(role, typeName) {
    const d = lastDashData;
    if (!d) return;
    const deptName = role === 'coach' ? '泳训部' : '会籍部';
    const items = (d.deals || []).filter(x => x.dept === deptName && (((x.attribute || '').trim()) || '未标注') === typeName)
      .sort((a, b) => String(b.deal_date).localeCompare(String(a.deal_date)));
    const total = items.reduce((sum, x) => sum + Number(x.amount || 0), 0);
    $('modal-title').textContent = deptName + ' · ' + typeName + ' 逐单';
    $('modal-sub').textContent = `共 ${items.length} 笔 · 合计 ${formatInt.format(total)} 元`;
    $('modal-body').innerHTML = items.length ? `<table>
      <thead><tr><th>日期</th><th>员工</th><th>产品 / 卡型</th><th>金额</th></tr></thead>
      <tbody>${items.map(x => `<tr><td>${x.deal_date}</td><td>${window.performanceAdapter.escHtml(x.staff_name)}</td><td>${window.performanceAdapter.escHtml(x.product || x.card_type || '未标注')}</td><td>${formatInt.format(Number(x.amount || 0))}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="3">合计 ${items.length} 笔</td><td>${formatInt.format(total)}</td></tr></tfoot>
    </table>` : '<p class="subtle">暂无成交记录</p>';
    $('staff-modal').hidden = false;
  }
  function openDayDetail(day) {
    const d = lastDashData;
    if (!d) return;
    const items = (d.deals || []).filter(x => x.deal_date === day)
      .sort((a, b) => Number(b.amount || 0) - Number(a.amount || 0));
    const total = items.reduce((sum, x) => sum + Number(x.amount || 0), 0);
    $('modal-title').textContent = day + ' 逐单明细';
    $('modal-sub').textContent = `共 ${items.length} 笔 · 合计 ${formatInt.format(total)} 元`;
    $('modal-body').innerHTML = items.length ? `<table>
      <thead><tr><th>部门</th><th>员工</th><th>产品 / 卡型</th><th>金额</th></tr></thead>
      <tbody>${items.map(x => `<tr><td>${window.performanceAdapter.escHtml(x.dept)}</td><td>${window.performanceAdapter.escHtml(x.staff_name)}</td><td>${window.performanceAdapter.escHtml(x.product || x.card_type || '未标注')}</td><td>${formatInt.format(Number(x.amount || 0))}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="3">合计 ${items.length} 笔</td><td>${formatInt.format(total)}</td></tr></tfoot>
    </table>` : '<p class="subtle">当日无成交记录</p>';
    $('staff-modal').hidden = false;
  }
  function openNoDealList(deptName) {
    const d = lastDashData;
    if (!d) return;
    const rows = (d.ranking || []).filter(p => !deptName || (p.dept && p.dept.name === deptName))
      .sort((a, b) => (b.daysSince || 0) - (a.daysSince || 0));
    $('modal-title').textContent = (deptName || '全部') + ' · 未开单天数';
    $('modal-sub').textContent = rows.length ? '按未开单天数排序 · 红色 ≥7 天，黄色 ≥3 天' : '暂无员工';
    $('modal-body').innerHTML = rows.length ? `<table>
      <thead><tr><th>员工</th><th>未开单</th><th>最近成交日</th></tr></thead>
      <tbody>${rows.map(p => `<tr><td>${window.performanceAdapter.escHtml(p.name)}</td><td class="${(p.daysSince||0) >= 7 ? 'rate-bad' : (p.daysSince||0) >= 3 ? 'rate-warn' : ''}">${p.daysSince || 0} 天</td><td>${p.lastDeal || '本月无成交'}</td></tr>`).join('')}</tbody>
    </table>` : '<p class="subtle">暂无员工</p>';
    $('staff-modal').hidden = false;
  }
  function openFillList() {
    const d = lastDashData;
    if (!d) return;
    const missing = (d.ranking || []).filter(p => !(p.work && p.work.days > 0));
    $('modal-title').textContent = '未填报员工';
    $('modal-sub').textContent = missing.length ? `本月尚未填报 ${missing.length} 人` : '本月全部员工均已填报';
    $('modal-body').innerHTML = missing.length
      ? `<table><thead><tr><th>部门</th><th>员工</th></tr></thead><tbody>${missing.map(p => `<tr><td>${window.performanceAdapter.escHtml(p.dept?.name || '')}</td><td>${window.performanceAdapter.escHtml(p.name)}</td></tr>`).join('')}</tbody></table>`
      : '<p class="subtle">无</p>';
    $('staff-modal').hidden = false;
  }
  function openTierDetail(deptName, tier) {
    const d = lastDashData;
    if (!d) return;
    const decimalText = v => d.decimal.text(v);
    const summaries = d.summaries || [];
    const dept = summaries.find(x => x.name === deptName);
    const isTotal = deptName === '双部门合计' || deptName === '合计';
    const staff = (d.ranking || []).filter(p => isTotal ? true : (p.dept && p.dept.name === deptName));
    const hasGoal = staff.some(p => p.goal != null);
    const t = BigInt(tier);
    const tierIndex = TIERS.indexOf(Number(tier));
    $('modal-title').textContent = deptName + ' · ' + tier + '% 档';
    let sub = '';
    if (dept && dept.tierTargets?.[tierIndex] != null) {
      const target = dept.tierTargets[tierIndex];
      const gap = target > dept.actual ? target - dept.actual : 0n;
      sub = '部门目标 ' + decimalText(target) + ' · 还差 ' + decimalText(gap) + ' 元';
    } else if (isTotal && !dept && summaries.length) {
      const target = sumTierTargets(summaries, tierIndex);
      if (target != null) {
        const totalActual = d.allActual;
        const gap = target > totalActual ? target - totalActual : 0n;
        sub = '合计目标 ' + decimalText(target) + ' · 还差 ' + decimalText(gap) + ' 元';
      }
    }
    $('modal-sub').textContent = sub;
    if (!hasGoal) {
      $('modal-body').innerHTML = '<p class="subtle">个人目标未配置，无法拆分到人</p>';
    } else {
      const rows = [...staff].sort((a, b) => Number(b.actual) - Number(a.actual)).map(p => {
        const g = p.goal == null ? null : p.goal * t / 100n;
        const gap = g == null ? null : (g - p.actual > 0n ? g - p.actual : 0n);
        return `<tr><td>${window.performanceAdapter.escHtml(p.name)}</td><td>${decimalText(p.actual)}</td><td>${g == null ? '待配置' : decimalText(g)}</td><td>${gap == null ? '—' : decimalText(gap)}</td></tr>`;
      }).join('');
      $('modal-body').innerHTML = `<table>
        <thead><tr><th>员工</th><th>当前业绩</th><th>${tier}% 档目标</th><th>距该档差</th></tr></thead>
        <tbody>${rows}</tbody></table>`;
    }
    $('staff-modal').hidden = false;
  }
  function openProductDetail(deptName, productName) {
    const d = lastDashData;
    if (!d || !productName) return;
    const items = (d.deals || []).filter(x => x.dept === deptName && (x.product || x.card_type || '未标注') === productName)
      .sort((a, b) => String(b.deal_date).localeCompare(String(a.deal_date)));
    const total = items.reduce((sum, x) => sum + Number(x.amount || 0), 0);
    $('modal-title').textContent = deptName + ' · ' + productName;
    $('modal-sub').textContent = `共 ${items.length} 笔 · 合计 ${formatInt.format(total)} 元`;
    $('modal-body').innerHTML = items.length ? `<table>
      <thead><tr><th>日期</th><th>员工</th><th>金额</th></tr></thead>
      <tbody>${items.map(x => `<tr><td>${x.deal_date}</td><td>${window.performanceAdapter.escHtml(x.staff_name)}</td><td>${formatInt.format(Number(x.amount || 0))}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="2">合计 ${items.length} 笔</td><td>${formatInt.format(total)}</td></tr></tfoot>
    </table>` : '<p class="subtle">暂无成交记录</p>';
    $('staff-modal').hidden = false;
  }
  function openStaffDetail(name) {
    const d = lastDashData;
    if (!d) return;
    const esc = window.performanceAdapter.escHtml;
    const deals = (d.deals || []).filter(x => x.staff_name === name)
      .sort((a, b) => String(b.deal_date).localeCompare(String(a.deal_date)));
    const total = deals.reduce((sum, x) => sum + Number(x.amount || 0), 0);
    const person = (d.ranking || []).find(p => p.name === name);
    const work = person?.work;
    $('modal-title').textContent = name + (person?.dept ? ' · ' + person.dept.name : '');
    $('modal-sub').textContent = `区间 ${d.period.start} 至 ${shiftDay(d.period.end, -1)} · 填报 ${work?.days || 0} 天`;

    const goalText = person?.goal == null ? '待配置' : d.decimal.text(person.goal);
    const rateVal = person?.goal != null && person.goal > 0n ? Number(person.actual) / Number(person.goal) : null;
    const rateText = rateVal == null ? '—' : (rateVal * 100).toFixed(1) + '%';
    const rateTone = rateVal == null ? '' : rateVal >= 1 ? 'rate-ok' : rateVal >= 0.8 ? 'rate-warn' : 'rate-bad';
    const gapText = person?.goal == null ? '—' : d.decimal.text(person.goal > person.actual ? person.goal - person.actual : 0n);
    const daysSince = person?.daysSince ?? 0;
    const idleTone = daysSince >= 7 ? 'rate-bad' : daysSince >= 3 ? 'rate-warn' : '';

    const kpiHtml = `<div class="modal-kpi-grid">
      <div class="modal-kpi"><span class="modal-kpi-label">成交笔数</span><b class="modal-kpi-val">${deals.length} 笔</b></div>
      <div class="modal-kpi"><span class="modal-kpi-label">合计业绩</span><b class="modal-kpi-val modal-kpi-hero">${formatInt.format(total)} 元</b></div>
      <div class="modal-kpi"><span class="modal-kpi-label">目标</span><b class="modal-kpi-val">${goalText}</b></div>
      <div class="modal-kpi"><span class="modal-kpi-label">完成率</span><b class="modal-kpi-val ${rateTone}">${rateText}</b></div>
      <div class="modal-kpi"><span class="modal-kpi-label">还差</span><b class="modal-kpi-val">${gapText}</b></div>
      <div class="modal-kpi"><span class="modal-kpi-label">未开单</span><b class="modal-kpi-val ${idleTone}">${daysSince} 天</b></div>
    </div>`;

    const role = person?.role || person?.dept?.role || '';
    const configuredMetrics = d.workloadMetrics?.[role] || [];
    const extraMetrics = work?.metrics ? [...work.metrics.keys()] : [];
    const metricKeys = [...new Set([...configuredMetrics, ...extraMetrics])];
    const hasWork = Boolean(work && (work.days > 0 || (work.metrics && work.metrics.size > 0)) && metricKeys.length > 0);
    const workHtml = `<div class="modal-section">
      <h4 class="modal-section-title">过程工作量</h4>
      ${hasWork ? `<div class="modal-table-scroll"><table class="modal-work-table">
        <thead><tr>${metricKeys.map(k => `<th>${esc(k)}</th>`).join('')}</tr></thead>
        <tbody><tr>${metricKeys.map(k => `<td><b>${work.metrics?.has(k) ? countFormat(work.metrics.get(k)) : '—'}</b></td>`).join('')}</tr></tbody>
      </table></div>` : '<p class="subtle">当前区间暂无工作量记录</p>'}
    </div>`;

    const dealsHtml = `<div class="modal-section">
      <h4 class="modal-section-title">逐单明细（${deals.length} 笔）</h4>
      ${deals.length ? `<table class="modal-deals-table">
        <thead><tr><th>日期</th><th>产品 / 卡型</th><th>新客/老客</th><th class="num">金额</th></tr></thead>
        <tbody>${deals.map(x => `<tr><td>${esc(x.deal_date)}</td><td>${esc(x.product || x.card_type || '未标注')}</td><td>${esc(x.attribute || '未标注')}</td><td class="num">${formatInt.format(Number(x.amount || 0))}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td colspan="3">合计</td><td class="num">${formatInt.format(total)}</td></tr></tfoot>
      </table>` : '<p class="subtle">当前区间暂无逐单记录</p>'}
    </div>`;

    $('modal-body').innerHTML = kpiHtml + workHtml + dealsHtml;
    $('staff-modal').hidden = false;
  }

  function renderAudit(data) {
    const { meta, anomalies, missed, yesterday, decimal } = data;
    const groups = new Map();
    for (const person of missed) {
      const group = DEPARTMENTS.find(dept => dept.role === person.role)?.name || '其他';
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(person.name);
    }
    const missedHtml = [...groups].map(([dept, names]) =>
      `<p class="missing-group subtle"><span>${dept}</span><span>${names.map(window.performanceAdapter.escHtml).join('、')}</span></p>`).join('');
    const merged = anomalies.merged_accounts || [];
    const aliases = anomalies.account_checks || [];
    const variances = [...(anomalies.daily_variance || [])].sort((a, b) =>
      compareMoney(absolute(decimal.parse(b.difference)), absolute(decimal.parse(a.difference))));
    const unknown = anomalies.unknown_staff || [];
    $('audit').innerHTML = `
      <article class="audit-item">
        <h3 class="${missed.length ? 'warning' : ''}">昨日漏填 ${missed.length} 人 <span class="subtle">· ${yesterday}</span></h3>
        ${missedHtml || '<p class="subtle">在职员工均已填报</p>'}
      </article>
      <article class="audit-item">
        <h3>过滤的无人员空白行 ${meta ? countFormat(anomalies.blank_rows ?? 0) + ' 行' : '—'}</h3>
        <p class="subtle">${meta ? `最近同步区间 ${window.performanceAdapter.escHtml(meta.range_start)} 至 ${window.performanceAdapter.escHtml(meta.range_end)}` : '暂无同步记录'}</p>
        ${unknown.length ? `<p class="warning">花名册异常 ${unknown.length} 行</p>` : ''}
      </article>
      <article class="audit-item">
        <h3>账号归并 ${meta ? '· 实际检测 ' + merged.length + ' 组多账号' : ''}</h3>
        <ul>${aliases.map(entry => `<li>${window.performanceAdapter.escHtml(entry.staff_name)} · ${(entry.accounts || []).map(account =>
          window.performanceAdapter.escHtml(account.name) + (account.reports ? ' ' + countFormat(account.reports) + ' 份日报' : ' 本次未出现')).join('，')}</li>`).join('')}
        ${merged.map(entry => `<li>${window.performanceAdapter.escHtml(entry.staff_name)} · ${(entry.accounts || []).map(account =>
          window.performanceAdapter.escHtml(account.name) + ' ' + countFormat(account.reports) + ' 份日报').join('，')}</li>`).join('')}
        ${!aliases.length && !merged.length ? '<li>暂无归并记录</li>' : ''}</ul>
      </article>
      <article class="audit-item">
        <h3>日报核验差额 ${meta ? variances.length + ' 行' : '—'}</h3>
        ${variances.length ? `<div class="audit-table-wrap"><table class="audit-variance-table">
          <thead><tr><th>日期</th><th>员工</th><th>部门</th><th class="num">逐单</th><th class="num">日报</th><th class="num">差额</th></tr></thead>
          <tbody>${variances.slice(0, 5).map(entry => `
            <tr>
              <td>${window.performanceAdapter.escHtml(entry.date)}</td>
              <td>${window.performanceAdapter.escHtml(entry.staff_name)}</td>
              <td>${window.performanceAdapter.escHtml(entry.dept)}</td>
              <td class="num">${decimal.text(decimal.parse(entry.daily_amount))}</td>
              <td class="num">${decimal.text(decimal.parse(entry.reported_amount))}</td>
              <td class="num diff">${decimal.text(decimal.parse(entry.difference))}</td>
            </tr>`).join('')}</tbody>
        </table></div>` : `<p class="subtle">${meta ? '逐单金额与原表日报合计一致' : '暂无核验记录'}</p>`}
        ${variances.length > 5 ? '<p class="subtle audit-more">按绝对差额显示前 5 行</p>' : ''}
      </article>`;
  }

  let syncCountdownFn = null;
  async function refresh({ quiet = false } = {}) {
    const id = ++requestId;
    const status = $('status');
    $('refresh').disabled = true;
    status.dataset.error = 'false';
    if (!quiet) status.textContent = '正在读取数据…';
    if (!quiet) $('dashboard').hidden = true;
    try {
      const data = await load(currentView);
      if (id !== requestId) return;
      if (quiet && model && JSON.stringify([data.deals, data.policy, data.meta, data.today]) ===
          JSON.stringify([model.deals, model.policy, model.meta, model.today])) return;
      model = data;
      const monthBtn = document.querySelector('#views [data-view="month"]');
      if (monthBtn && data.today.startsWith('2027-')) monthBtn.textContent = `${data.today.slice(0, 7)} 本月`;
      if (syncCountdownFn) syncCountdownFn(data.basePeriod);
      const synced = data.meta?.synced_at;
      const lastSyncEl = $('last-sync');
      if (lastSyncEl) {
        lastSyncEl.textContent = synced ? formatSyncTime.format(new Date(synced)) + '（北京时间）' : '暂无记录';
      }
      $('dashboard').hidden = false;
      renderOverview(data);
      renderComparison(data);
      renderRanking(data);
      renderAudit(data);
      status.textContent = data.policy.reportLive ? '今日快报 · 待日报核对' : data.policy.reportPending ? '含待日报核对的快报' : '';
    } catch (error) {
      if (quiet) return;
      if (id !== requestId) return;
      $('dashboard').hidden = true;
      const lastSyncEl = $('last-sync');
      if (lastSyncEl) lastSyncEl.textContent = '读取失败';
      const syncStampEl = $('sync-stamp');
      if (syncStampEl) syncStampEl.textContent = '读取失败';
      status.dataset.error = 'true';
      status.textContent = '读取数据失败，请刷新重试。' + error.message;
    } finally {
      if (id === requestId) $('refresh').disabled = false;
    }
  }

  function bindSwitch(group, key, change) {
    const host = $(group);
    if (!host) return;
    for (const button of host.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        if (button.getAttribute('aria-pressed') === 'true') return;
        $(group).querySelector('[aria-pressed=true]').setAttribute('aria-pressed', 'false');
        button.setAttribute('aria-pressed', 'true');
        change(button.dataset[key]);
      });
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    const countdown = window.performanceCountdown?.mount($('countdown'), {
      view: currentView,
      range: currentRange,
      period: VIEWS[currentView],
    });
    const syncCountdown = (period) => countdown?.updateContext({
      view: currentView,
      range: currentRange,
      period: period || model?.basePeriod || VIEWS[currentView],
    });
    syncCountdownFn = syncCountdown;
    bindSwitch('views', 'view', view => { currentView = view; syncCountdown(); refresh(); });
    bindSwitch('ranges', 'range', range => { currentRange = range; syncCountdown(); refresh(); });
    $('refresh').addEventListener('click', refresh);
    new ResizeObserver(() => { if (trend && !$('dashboard').hidden) trend.resize(); }).observe($('trend'));
    refresh();
    setInterval(() => {
      if (!document.hidden && !$('refresh').disabled) refresh({ quiet: true });
    }, 5000);
  });
