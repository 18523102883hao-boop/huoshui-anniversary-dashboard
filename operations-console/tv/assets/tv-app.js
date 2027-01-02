/* 28度活水馆 · 办公室实时电视大屏主控脚本（严格 ES5，兼容 Chrome 55+ Android TV 浏览器；同源 BFF 经理口径 + 隔离喜报动效） */
(function () {
  'use strict';

  function $(id) {
    return document.getElementById(id);
  }

  var launchConfetti = null;
  try {
    if (window.confetti && typeof window.confetti.create === 'function') {
      launchConfetti = window.confetti.create(null, { useWorker: false });
    }
  } catch (e) {
    launchConfetti = null;
  }

  var pathname = String(window.location.pathname || '');
  var MOUNT_BASE = pathname.indexOf('/assessment/') === 0 ? '/assessment' : '';
  var API_BASE = MOUNT_BASE + '/api/tv';
  var TV_ASSET_BASE = MOUNT_BASE + '/tv/';
  var TV_PAIR_URL = MOUNT_BASE + '/tv/pair';

  var BUILD_VER = '20270102tv5';
  var BASE_W = 1920;
  var BASE_H = 1080;
  var RING_C = 2 * Math.PI * 42;
  var TK_PER_PAGE = 2;
  var SNAPSHOT_TIMEOUT_MS = 18000;
  var POLL_INTERVAL_MS = 4000;
  var POLL_RETRY_MS = 2000;
  var REAL_EVENT_QUEUE_MAX_AGE_MS = 240000;
  var SEEN_EVENTS_STORAGE_KEY = 'huoshui-tv-seen-events-v1';
  var SEEN_EVENTS_TTL_MS = 24 * 60 * 60 * 1000;

  var LEGACY_DECEMBER_TV_TARGET = {
    deptBaseline: 123100,
    totalBaseline: 246200,
    sprintTier: 140,
    sprintDeptTarget: 172340,
    sprintTotalTarget: 344680,
    tiers: [100, 110, 120, 130, 140]
  };

  var DEFAULT_WORKLOAD_METRICS = {
    coach: ['资源', '体验课', '培训班出勤', '私教课', '电话', '场地开发', '明日预约'],
    sales: ['资源', '电话', '到访']
  };

  var DEPT_META = [
    { key: '会籍部', role: 'sales', cls: 'm', label: 'MEMBERSHIP', c0: '#22d3ee', c1: '#a5f3fc' },
    { key: '泳训部', role: 'coach', cls: 's', label: 'SWIM TRAINING', c0: '#a78bfa', c1: '#ddd6fe' }
  ];

  /* ===== 轻量全局错误捕获与自诊断角标（正常加载数据时完全隐藏） ===== */
  var lastDiagMessage = '';

  function showDiag(message) {
    lastDiagMessage = String(message || '');
    var el = $('tvDiagBadge');
    if (!el) return;
    if (!lastDiagMessage) {
      el.textContent = '';
      el.hidden = true;
      return;
    }
    el.textContent = '⚠ ' + lastDiagMessage;
    el.hidden = false;
  }

  function clearDiag() {
    lastDiagMessage = '';
    var el = $('tvDiagBadge');
    if (!el) return;
    el.textContent = '';
    el.hidden = true;
  }

  window.addEventListener('error', function (ev) {
    var msg = ev && ev.message ? String(ev.message) : '未知脚本错误';
    if (msg.length > 90) msg = msg.slice(0, 90) + '…';
    showDiag('页面脚本异常：' + msg);
  });

  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev && ev.reason ? (ev.reason.message || String(ev.reason)) : '异步任务异常';
    if (reason.length > 90) reason = reason.slice(0, 90) + '…';
    showDiag('数据任务异常：' + reason);
  });

  /* ===== 通用格式化与安全转义（纯 ES5，零高版本 Intl/String 依赖） ===== */
  function pad2(n) {
    var num = Number(n) || 0;
    return num < 10 ? '0' + num : String(num);
  }

  function isFiniteNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function formatWithCommas(numStr) {
    var parts = String(numStr).split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.length > 1 ? parts[0] + '.' + parts[1] : parts[0];
  }

  function escHtml(value) {
    var str = (value === null || value === undefined) ? '' : String(value);
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtInt(value) {
    var num = Number(value || 0);
    if (!isFiniteNum(num)) return '0';
    return formatWithCommas(String(Math.round(num)));
  }

  function fmtExact(value) {
    var num = Number(value || 0);
    if (!isFiniteNum(num)) return '0';
    var rounded = Math.round(num * 100) / 100;
    if (Math.floor(rounded) === rounded) {
      return formatWithCommas(String(rounded));
    }
    var fixed = rounded.toFixed(2).replace(/0$/, '');
    return formatWithCommas(fixed);
  }

  function isTestStaff(row) {
    return Boolean(row && (row.is_test === true || row.source === 'test' || row.attribute === '测试单'));
  }

  function compareZh(a, b) {
    var sa = String(a || '');
    var sb = String(b || '');
    try {
      return sa.localeCompare(sb, 'zh-CN');
    } catch (e) {
      return sa < sb ? -1 : (sa > sb ? 1 : 0);
    }
  }

  /* Asia/Shanghai 固定 UTC+8（无夏令时），直接偏移 8 小时读取 UTC 分量，兼容全版本浏览器 */
  function getShanghaiDateParts(dateInput) {
    var dt = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now());
    if (isNaN(dt.getTime())) dt = new Date();
    var sh = new Date(dt.getTime() + 8 * 3600000);
    return {
      year: String(sh.getUTCFullYear()),
      month: pad2(sh.getUTCMonth() + 1),
      day: pad2(sh.getUTCDate()),
      hour: pad2(sh.getUTCHours()),
      minute: pad2(sh.getUTCMinutes()),
      second: pad2(sh.getUTCSeconds()),
      weekday: sh.getUTCDay()
    };
  }

  function getShanghaiMonthContext(todayStr) {
    var y;
    var m;
    var d;
    if (typeof todayStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todayStr)) {
      var segs = todayStr.split('-');
      y = Number(segs[0]);
      m = Number(segs[1]);
      d = Number(segs[2]);
    } else {
      var p = getShanghaiDateParts(new Date());
      y = Number(p.year);
      m = Number(p.month);
      d = Number(p.day);
    }
    var nextY = m === 12 ? y + 1 : y;
    var nextM = m === 12 ? 1 : m + 1;
    var monthEndUtcMs = Date.UTC(nextY, nextM - 1, 1, 0, 0, 0) - 8 * 3600000;
    var todayUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0) - 8 * 3600000;
    var daysLeft = Math.max(0, Math.round((monthEndUtcMs - todayUtcMs) / 86400000));
    return {
      year: y,
      month: m,
      period: y + '-' + pad2(m),
      today: y + '-' + pad2(m) + '-' + pad2(d),
      monthStart: y + '-' + pad2(m) + '-01',
      monthLabel: m + '月',
      daysLeft: daysLeft,
      monthEndDate: new Date(monthEndUtcMs)
    };
  }

  function toPositiveTarget(value) {
    if (value === null || value === undefined || value === '') return null;
    var num = Number(value);
    return isFiniteNum(num) && num > 0 ? num : null;
  }

  function resolveTvTargets(snap, monthCtx) {
    var policy = (snap && snap.policy) || {};
    var tvTarget = policy.tvTarget && typeof policy.tvTarget === 'object' ? policy.tvTarget : null;
    var monthlyTargets = policy.monthlyTargets && typeof policy.monthlyTargets === 'object' ? policy.monthlyTargets : null;
    var sales = null;
    var coach = null;
    var total = null;
    var configured = false;

    if (monthCtx.year < 2027) {
      var legacy = tvTarget || LEGACY_DECEMBER_TV_TARGET;
      sales = toPositiveTarget(legacy.sprintDeptTarget) || toPositiveTarget(legacy.deptBaseline) || LEGACY_DECEMBER_TV_TARGET.sprintDeptTarget;
      coach = toPositiveTarget(legacy.sprintDeptTarget) || toPositiveTarget(legacy.deptBaseline) || LEGACY_DECEMBER_TV_TARGET.sprintDeptTarget;
      total = toPositiveTarget(legacy.sprintTotalTarget) || toPositiveTarget(legacy.totalBaseline) || LEGACY_DECEMBER_TV_TARGET.sprintTotalTarget;
      return {
        configured: true,
        total: total,
        byRole: { sales: sales, coach: coach }
      };
    }

    if (tvTarget && tvTarget.configured !== false && tvTarget.period === monthCtx.period &&
        tvTarget.departments && typeof tvTarget.departments === 'object') {
      var deptSales = tvTarget.departments.sales;
      var deptCoach = tvTarget.departments.coach;
      if (deptSales && typeof deptSales === 'object') {
        sales = toPositiveTarget(deptSales.sprintTarget);
        if (sales === null && Array.isArray(deptSales.tiers) && deptSales.tiers.length === 5) {
          sales = toPositiveTarget(deptSales.tiers[4]);
        }
      }
      if (deptCoach && typeof deptCoach === 'object') {
        coach = toPositiveTarget(deptCoach.sprintTarget);
        if (coach === null && Array.isArray(deptCoach.tiers) && deptCoach.tiers.length === 5) {
          coach = toPositiveTarget(deptCoach.tiers[4]);
        }
      }
      total = toPositiveTarget(tvTarget.sprintTotalTarget);
      if (total === null && (sales !== null || coach !== null)) {
        total = (sales || 0) + (coach || 0);
      }
      configured = Boolean(total !== null && (sales !== null || coach !== null));
    }

    if (!configured && monthlyTargets && policy.targetPeriod === monthCtx.period) {
      if (Array.isArray(monthlyTargets.sales) && monthlyTargets.sales.length === 5) {
        sales = toPositiveTarget(monthlyTargets.sales[4]);
      }
      if (Array.isArray(monthlyTargets.coach) && monthlyTargets.coach.length === 5) {
        coach = toPositiveTarget(monthlyTargets.coach[4]);
      }
      if (sales !== null || coach !== null) {
        total = (sales || 0) + (coach || 0);
        configured = true;
      }
    }

    if (!configured) {
      return {
        configured: false,
        total: null,
        byRole: { sales: null, coach: null }
      };
    }

    return {
      configured: true,
      total: total,
      byRole: { sales: sales, coach: coach }
    };
  }

  function formatSyncTimestamp(iso) {
    if (!iso) return '工作量同步于 --';
    var dt = new Date(iso);
    if (isNaN(dt.getTime())) return '工作量同步于 --';
    var p = getShanghaiDateParts(dt);
    return '工作量同步于 ' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute;
  }

  function formatDealTime(value) {
    if (!value) return '--';
    var str = String(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str.slice(5);
    var dt = new Date(str);
    if (isNaN(dt.getTime())) return str.slice(5, 16);
    var p = getShanghaiDateParts(dt);
    return p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute;
  }

  /* ===== 原生高锐度满屏适配（优先 rem 满屏原生渲染，强制最小字号浏览器自动退回满宽缩放） ===== */
  var renderMode = 'native';
  var currentRemScale = 1;
  var forcedMinFontCache = null;
  var lastFitW = 0;
  var lastFitH = 0;
  var chartResizeTimer = 0;

  function detectForcedMinFont() {
    if (forcedMinFontCache !== null) return forcedMinFontCache;
    try {
      var probe = document.createElement('span');
      probe.textContent = '测';
      probe.style.cssText = 'position:fixed;left:-9999px;top:-9999px;font-size:8px;line-height:1;visibility:hidden;pointer-events:none';
      document.body.appendChild(probe);
      var computed = parseFloat(window.getComputedStyle(probe).fontSize);
      document.body.removeChild(probe);
      forcedMinFontCache = Boolean(isFiniteNum(computed) && computed > 10.5);
    } catch (e) {
      forcedMinFontCache = false;
    }
    return forcedMinFontCache;
  }

  function getRemScale() {
    return currentRemScale > 0 ? currentRemScale : 1;
  }

  function scheduleChartsResize() {
    if (chartResizeTimer) clearTimeout(chartResizeTimer);
    chartResizeTimer = setTimeout(function () {
      chartResizeTimer = 0;
      var charts = [window.trend, window.donutM, window.donutS];
      for (var i = 0; i < charts.length; i++) {
        if (charts[i] && typeof charts[i].resize === 'function') {
          try { charts[i].resize(); } catch (e) {}
        }
      }
      if (lastTrendData) drawTrend(lastTrendData.labels, lastTrendData.data, true);
      if (lastMixM) drawDeptDonut(window.donutM, lastMixM.items, lastMixM.colors, true);
      if (lastMixS) drawDeptDonut(window.donutS, lastMixS.items, lastMixS.colors, true);
      // 仅在视口实际变更后重新测量无缝滚动高度
      var scrollBoxes = ['rankScrollM', 'rankScrollS', 'wlScroll'];
      for (var j = 0; j < scrollBoxes.length; j++) {
        var bx = $(scrollBoxes[j]);
        if (bx) bx.removeAttribute('data-sig');
      }
      if (typeof window.renderRank === 'function' && window.RANK_ALL && window.RANK_ALL.length) {
        lastRankRenderSig = '';
        window.renderRank();
      }
      if (typeof window.renderWlRank === 'function' && WL_ALL && WL_ALL.length) {
        lastWlRankSig = '';
        window.renderWlRank(false);
      }
      if ($('dealScroll') && $('ticker') && typeof window.renderTicker === 'function') {
        $('ticker').removeAttribute('data-ref-sig');
        window.renderTicker();
      }
    }, 80);
  }

  function fitStage() {
    var st = $('stage');
    if (!st) return;
    var vw = window.innerWidth || document.documentElement.clientWidth || BASE_W;
    var vh = window.innerHeight || document.documentElement.clientHeight || BASE_H;
    var s = Math.min(vw / BASE_W, vh / BASE_H);
    if (!isFiniteNum(s) || s <= 0) s = 1;
    var rootPx = 16 * s;
    var mustScale = detectForcedMinFont() && rootPx < 11.5;

    if (mustScale) {
      renderMode = 'scaled';
      currentRemScale = 1;
      document.documentElement.style.fontSize = '16px';
      st.classList.add('stage-scaled');
      var logicalW = Math.max(BASE_W, Math.round(vw / s));
      var logicalH = Math.max(BASE_H, Math.round(vh / s));
      var transformVal = 'scale(' + s + ')';
      st.style.width = logicalW + 'px';
      st.style.height = logicalH + 'px';
      st.style.webkitTransform = transformVal;
      st.style.transform = transformVal;
      st.style.left = Math.round((vw - logicalW * s) / 2) + 'px';
      st.style.top = Math.round((vh - logicalH * s) / 2) + 'px';
    } else {
      renderMode = 'native';
      currentRemScale = s;
      document.documentElement.style.fontSize = rootPx.toFixed(3) + 'px';
      st.classList.remove('stage-scaled');
      st.style.width = '';
      st.style.height = '';
      st.style.webkitTransform = '';
      st.style.transform = '';
      st.style.left = '';
      st.style.top = '';
    }
    document.body.setAttribute('data-render-mode', renderMode);

    if (vw !== lastFitW || vh !== lastFitH) {
      lastFitW = vw;
      lastFitH = vh;
      scheduleChartsResize();
    }
  }

  window.addEventListener('resize', fitStage);
  window.addEventListener('orientationchange', function () {
    fitStage();
    setTimeout(fitStage, 180);
  });
  window.addEventListener('load', fitStage);
  document.addEventListener('fullscreenchange', fitStage);
  document.addEventListener('webkitfullscreenchange', fitStage);
  fitStage();
  setTimeout(fitStage, 150);
  setTimeout(fitStage, 600);

  /* ===== 全局共享状态（dual-skin.js / countdown-motion.js 复用） ===== */
  var CD_TARGET = getShanghaiMonthContext().monthEndDate;
  var wlFilter = '';
  var tkPage = 0;
  window.tkTimer = 0;
  window.RANK_ALL = [];
  var RANK_MAX = 1;
  var RANK_SUM = 1;
  window.TK_ALL = [];
  window.TK_ROLE = {};
  var WL_ALL = [];
  var WL_REPORT_DATE = '';
  var WORKLOAD_METRICS = {
    coach: DEFAULT_WORKLOAD_METRICS.coach.slice(),
    sales: DEFAULT_WORKLOAD_METRICS.sales.slice()
  };

  var lastSeq = 0;
  var eventsInitialized = false;
  var seenEventIds = {};
  var celebrationQueue = [];
  var celebrationPlaying = false;
  var redirectedToPair = false;
  var pollCount = 0;
  var lastSuccessAt = 0;
  var consecutiveTransientErrors = 0;
  var pollTimer = 0;

  var lastDeptHeroSig = '';
  var lastTrendSig = '';
  var lastDonutMSig = '';
  var lastDonutSSig = '';
  var lastRankRenderSig = '';
  var lastWorkloadSig = '';
  var lastWlRankSig = '';
  var lastTrendData = null;
  var lastMixM = null;
  var lastMixS = null;
  var donutMeasureCtx = null;

  function loadSeenEvents() {
    var map = {};
    try {
      var raw = window.localStorage.getItem(SEEN_EVENTS_STORAGE_KEY);
      if (!raw) return map;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return map;
      var ids = parsed.ids && typeof parsed.ids === 'object' ? parsed.ids : parsed;
      var now = Date.now();
      var keys = Object.keys(ids);
      for (var i = 0; i < keys.length; i++) {
        var ts = Number(ids[keys[i]] || 0);
        if (ts > 0 && (now - ts) < SEEN_EVENTS_TTL_MS) {
          map[keys[i]] = ts;
        }
      }
    } catch (e) {}
    return map;
  }

  function persistSeenEvents() {
    try {
      var now = Date.now();
      var entries = [];
      var keys = Object.keys(seenEventIds);
      for (var i = 0; i < keys.length; i++) {
        var ts = Number(seenEventIds[keys[i]] || 0);
        if (ts > 0 && (now - ts) < SEEN_EVENTS_TTL_MS) {
          entries.push([keys[i], ts]);
        }
      }
      entries.sort(function (a, b) { return b[1] - a[1]; });
      var kept = {};
      var limit = Math.min(entries.length, 200);
      for (var j = 0; j < limit; j++) {
        kept[entries[j][0]] = entries[j][1];
      }
      seenEventIds = kept;
      window.localStorage.setItem(SEEN_EVENTS_STORAGE_KEY, JSON.stringify({ ids: kept }));
    } catch (e) {}
  }

  seenEventIds = loadSeenEvents();

  function eventKey(evt) {
    if (!evt) return '';
    if (evt.event_id) return String(evt.event_id);
    return evt.seq ? String(evt.seq) : '';
  }

  function eventTimestamp(evt) {
    var created = Date.parse(String(evt && evt.created_at ? evt.created_at : ''));
    if (isFinite(created) && created > 0) return created;
    var queued = Number(evt && evt.queuedAt ? evt.queuedAt : 0);
    return queued > 0 ? queued : Date.now();
  }

  function isEventExpired(evt) {
    if (!evt) return true;
    var ts = eventTimestamp(evt);
    return ts > 0 && (Date.now() - ts) > REAL_EVENT_QUEUE_MAX_AGE_MS;
  }

  function isEventPending(key) {
    if (!key) return false;
    if (activeCelebration && activeCelebration.id === key) return true;
    for (var i = 0; i < celebrationQueue.length; i++) {
      if (eventKey(celebrationQueue[i]) === key) return true;
    }
    return false;
  }

  function markEventSeen(evt) {
    var key = typeof evt === 'string' ? evt : eventKey(evt);
    if (!key) return;
    seenEventIds[key] = Date.now();
    persistSeenEvents();
  }

  /* ===== 无缝纵向轮播（仅内容或尺寸变化时重算，消除 4 秒轮询卡顿/重跳） ===== */
  function marquee(boxId) {
    var box = document.getElementById(boxId);
    if (!box) return 0;
    var inner = box.firstElementChild;
    if (!inner) return 0;
    var sig = inner.getAttribute('data-raw-sig') || inner.innerHTML;
    if (box.getAttribute('data-sig') === sig && inner.style.animationName === 'marquee') {
      return Number(box.getAttribute('data-scroll-dur-ms') || 0);
    }
    box.setAttribute('data-sig', sig);
    inner.style.animation = 'none';
    var need = inner.scrollHeight;
    var h = box.clientHeight;
    if (need <= h + 2) {
      inner.style.webkitTransform = '';
      inner.style.transform = '';
      box.setAttribute('data-scroll-dur-ms', '0');
      return 0;
    }
    var baseHtml = inner.innerHTML;
    inner.innerHTML = baseHtml + baseHtml;
    var dur = Math.max(18, need / (13 * getRemScale()));
    box.setAttribute('data-scroll-dur-ms', String(Math.round(dur * 1000)));
    void inner.offsetWidth;
    inner.style.animation = 'marquee ' + dur.toFixed(2) + 's linear infinite';
    return Math.round(dur * 1000);
  }

  function bindFilter(id, cb) {
    var box = document.getElementById(id);
    if (!box) return;
    var btns = box.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.onclick = function () {
          for (var j = 0; j < btns.length; j++) btns[j].classList.remove('on');
          b.classList.add('on');
          cb(b.getAttribute('data-d') || '');
        };
      })(btns[i]);
    }
  }

  function setCnt(id, shown, total, unit) {
    var el = document.getElementById(id);
    if (!el) return;
    var html = '<b>' + shown + '</b>/' + total + ' ' + unit;
    if (el.getAttribute('data-count') === html) return;
    el.setAttribute('data-count', html);
    el.className = 'cnt' + (shown >= total ? ' full' : '');
    el.innerHTML = html;
  }

  /* ===== 业绩排行榜（会籍/泳训双栏） ===== */
  var RANK_META = [
    { role: 'sales', el: 'M', label: '会籍部' },
    { role: 'coach', el: 'S', label: '泳训部' }
  ];

  function renderRank() {
    var shown = 0;
    var all = window.RANK_ALL || [];
    for (var mIdx = 0; mIdx < RANK_META.length; mIdx++) {
      var meta = RANK_META[mIdx];
      var list = [];
      var sumAmt = 0;
      for (var i = 0; i < all.length; i++) {
        if (all[i].role === meta.role) {
          list.push(all[i]);
          sumAmt += all[i].amt;
        }
      }
      shown += list.length;
      var mx = list.length && list[0].amt > 0 ? list[0].amt : 1;
      var htmlParts = [];
      for (var j = 0; j < list.length; j++) {
        var r = list[j];
        var cls = j === 0 ? 'top1' : (j === 1 ? 'top2' : (j === 2 ? 'top3' : ''));
        var sub;
        if (r.amt === 0) {
          sub = '暂无成交';
        } else if (r.rp !== null && r.rp !== undefined) {
          sub = '<span>' + fmtExact(r.tgt) + ' · <b class="' + (r.rp < 50 ? 'low' : '') + '">' + r.rp.toFixed(0) + '%</b></span>';
        } else {
          sub = '贡献 ' + ((r.amt / (RANK_SUM || 1)) * 100 || 0).toFixed(1) + '%';
        }
        htmlParts.push(
          '<div class="rk ' + cls + (r.amt === 0 ? ' zero' : '') + '"><div class="no">' + (j + 1) + '</div>' +
          '<div><div class="nm">' + escHtml(r.name) + '</div>' +
          '<div class="bar"><i style="width:' + ((r.amt / mx) * 100).toFixed(1) + '%"></i></div></div>' +
          '<div class="rside"><div class="amt">' + fmtExact(r.amt) + '</div><div class="sub">' + sub + '</div></div></div>'
        );
      }
      var listEl = $('rankList' + meta.el);
      var rawHtml = htmlParts.length ? htmlParts.join('') : '<div class="muted-empty">暂无成交</div>';
      var scrollBox = $('rankScroll' + meta.el);
      var needsWrite = !listEl || listEl.getAttribute('data-raw-sig') !== rawHtml || (scrollBox && scrollBox.getAttribute('data-sig') !== rawHtml);
      if (listEl && needsWrite) {
        listEl.setAttribute('data-raw-sig', rawHtml);
        listEl.innerHTML = rawHtml;
      }
      var rcEl = $('rc' + meta.el);
      var rcText = list.length + ' 人 · 合计 ¥' + fmtInt(sumAmt);
      if (rcEl && rcEl.textContent !== rcText) rcEl.textContent = rcText;
      if (needsWrite) marquee('rankScroll' + meta.el);
    }
    setCnt('rankCnt', shown, all.length, '人');
  }

  /* ===== 工作量分组轮播 ===== */
  var WL_UNIT = { 私教课: '节', 培训班出勤: '次', 资源: '个', 电话: '通', 体验课: '人', 到访: '人', 场地开发: '个', 明日预约: '人' };
  var WL_METRIC_LABEL = {
    coach: { 资源: '新增资源', 体验课: '体验课', 培训班出勤: '培训班出勤', 私教课: '私教课', 电话: '电话', 场地开发: '场地开发', 明日预约: '明日预约' },
    sales: { 资源: '新增资源', 电话: '电话', 到访: '到访' }
  };
  var WL_GROUPS = [
    { id: 'coach-1', role: 'coach', dept: '泳训部', title: '泳训 · 新增资源 / 体验课 / 培训班出勤', metrics: ['资源', '体验课', '培训班出勤'] },
    { id: 'coach-2', role: 'coach', dept: '泳训部', title: '泳训 · 私教课 / 电话 / 场地开发', metrics: ['私教课', '电话', '场地开发'] },
    { id: 'coach-3', role: 'coach', dept: '泳训部', title: '泳训 · 明日预约', metrics: ['明日预约'] },
    { id: 'sales-1', role: 'sales', dept: '会籍部', title: '会籍 · 新增资源 / 电话 / 到访', metrics: ['资源', '电话', '到访'] }
  ];
  var WL_PAGE_MIN_MS = 30000;
  var wlPageIdx = 0;
  var wlPageTimer = 0;
  var wlCurrentPageId = '';

  function activeWlGroups() {
    if (!wlFilter) return WL_GROUPS;
    var out = [];
    for (var i = 0; i < WL_GROUPS.length; i++) {
      if (WL_GROUPS[i].role === wlFilter) out.push(WL_GROUPS[i]);
    }
    return out;
  }

  function highlightWlBriefGroup(group) {
    var nodes = document.querySelectorAll('#wlBrief [data-wl-role][data-wl-metric]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var hit = group && el.getAttribute('data-wl-role') === group.role && group.metrics.indexOf(el.getAttribute('data-wl-metric')) !== -1;
      if (hit) el.classList.add('wl-active-metric');
      else el.classList.remove('wl-active-metric');
    }
  }

  function scheduleWlNext(scrollCycleMs, forceReschedule) {
    var groups = activeWlGroups();
    if (groups.length <= 1) {
      clearTimeout(wlPageTimer);
      wlPageTimer = 0;
      return;
    }
    var page = groups[wlPageIdx % groups.length];
    if (!forceReschedule && wlPageTimer && wlCurrentPageId === page.id) return;
    clearTimeout(wlPageTimer);
    wlCurrentPageId = page.id;
    var holdMs = Math.max(WL_PAGE_MIN_MS, (scrollCycleMs || 0) > 0 ? scrollCycleMs + 1000 : WL_PAGE_MIN_MS);
    wlPageTimer = setTimeout(function () {
      var curGroups = activeWlGroups();
      if (curGroups.length <= 1) return;
      wlPageIdx = (wlPageIdx + 1) % curGroups.length;
      window.renderWlRank(true);
    }, holdMs);
  }

  function renderWlRank(forceReschedule) {
    var groups = activeWlGroups();
    if (wlPageIdx >= groups.length) wlPageIdx = 0;
    var page = groups[wlPageIdx] || WL_GROUPS[0];
    var labels = WL_METRIC_LABEL[page.role] || {};
    var scored = [];
    for (var i = 0; i < WL_ALL.length; i++) {
      var r = WL_ALL[i];
      if (r.role !== page.role) continue;
      var repSum = 0;
      var monSum = 0;
      for (var m = 0; m < page.metrics.length; m++) {
        var mk = page.metrics[m];
        repSum += Number((r.rep && r.rep[mk]) || 0);
        monSum += Number((r.mon && r.mon[mk]) || 0);
      }
      scored.push({
        name: r.name,
        role: r.role,
        rep: r.rep,
        mon: r.mon,
        total: r.total,
        totalMon: r.totalMon,
        rate: r.rate,
        pageRepSum: repSum,
        pageMonSum: monSum
      });
    }
    scored.sort(function (a, b) {
      return (b.pageRepSum - a.pageRepSum) || (b.pageMonSum - a.pageMonSum) || compareZh(a.name, b.name);
    });

    var wlHtml = '';
    if (scored.length) {
      var rowParts = [];
      for (var s = 0; s < scored.length; s++) {
        var row = scored[s];
        var chipParts = [];
        for (var c = 0; c < page.metrics.length; c++) {
          var k = page.metrics[c];
          var rv = Number((row.rep && row.rep[k]) || 0);
          var mv = Number((row.mon && row.mon[k]) || 0);
          var unit = WL_UNIT[k] || '';
          chipParts.push(
            '<span class="wl-chip' + (rv === 0 && mv === 0 ? ' zero' : '') + '">' +
            escHtml(labels[k] || k) + ' <b>' + fmtInt(rv) + '</b><small>' + unit + ' · 月' + fmtInt(mv) + '</small></span>'
          );
        }
        rowParts.push(
          '<div class="wl-row ' + (s === 0 && row.pageRepSum > 0 ? 'top1' : '') + '"><div class="no">' + (s + 1) + '</div>' +
          '<div class="nm">' + escHtml(row.name) + '<span class="role ' + row.role + '">' + (row.role === 'coach' ? '泳训' : '会籍') + '</span></div>' +
          '<div class="det"><div class="wl-chips">' + chipParts.join('') + '</div></div>' +
          '<div class="tot">' + fmtInt(row.pageRepSum) + '<small> 月' + fmtInt(row.pageMonSum) + '</small></div>' +
          '<div class="rate r-lo">—</div></div>'
        );
      }
      wlHtml = rowParts.join('');
    } else {
      wlHtml = '<div class="muted-empty">本月暂无该部门工作量日报…</div>';
    }

    var wlSig = page.id + '|' + wlPageIdx + '|' + WL_REPORT_DATE + '|' + wlHtml;
    var tableEl = $('wlTable');
    var wlScrollBox = $('wlScroll');
    var wlChanged = forceReschedule === true || wlSig !== lastWlRankSig || !wlScrollBox || wlScrollBox.getAttribute('data-sig') !== wlHtml;
    var scrollCycleMs = Number((wlScrollBox && wlScrollBox.getAttribute('data-scroll-dur-ms')) || 0);
    if (wlChanged) {
      lastWlRankSig = wlSig;
      setCnt('wlCnt', scored.length, WL_ALL.length, '人');
      var titleEl = $('wlPageTitle');
      if (titleEl) {
        titleEl.className = 'wl-pager-title ' + page.role;
        titleEl.innerHTML = '<b>[' + (wlPageIdx + 1) + '/' + groups.length + ']</b>' + escHtml(page.title);
      }
      var dotsEl = $('wlPageDots');
      if (dotsEl) {
        var dotParts = [];
        for (var d = 0; d < groups.length; d++) {
          dotParts.push('<button type="button" class="' + (d === wlPageIdx ? 'on' : '') + '" title="' + escHtml(groups[d].title) + '" data-wl-idx="' + d + '"></button>');
        }
        dotsEl.innerHTML = dotParts.join('') + '<span>' + (WL_REPORT_DATE ? ('截止 ' + WL_REPORT_DATE.slice(5)) : '暂无日报') + '</span>';
        var dotBtns = dotsEl.querySelectorAll('button');
        for (var b = 0; b < dotBtns.length; b++) {
          (function (btn) {
            btn.onclick = function () {
              wlPageIdx = Number(btn.getAttribute('data-wl-idx') || 0);
              window.renderWlRank(true);
            };
          })(dotBtns[b]);
        }
      }
      highlightWlBriefGroup(page);
      if (tableEl) {
        tableEl.setAttribute('data-raw-sig', wlHtml);
        tableEl.innerHTML = wlHtml;
      }
      scrollCycleMs = marquee('wlScroll');
    }
    scheduleWlNext(scrollCycleMs, forceReschedule);
  }

  /* ===== 实时成交流（严禁展示客户姓名，仅展示客户属性：新客/老客） ===== */
  function renderTicker() {
    var all = window.TK_ALL || [];
    var roles = window.TK_ROLE || {};
    var pages = Math.max(1, Math.ceil(all.length / TK_PER_PAGE));
    if (tkPage >= pages) tkPage = 0;
    var view = all.slice(tkPage * TK_PER_PAGE, (tkPage + 1) * TK_PER_PAGE);
    setCnt('tkCnt', all.length, all.length, '单');

    var dotsEl = $('tkDots');
    if (dotsEl) {
      if (pages > 1) {
        var dotHtml = '';
        var dotCount = Math.min(pages, 10);
        for (var d = 0; d < dotCount; d++) {
          dotHtml += '<i class="' + (d === tkPage ? 'on' : '') + '"></i>';
        }
        dotsEl.innerHTML = dotHtml + '<span style="font-size:9px;color:var(--dim);margin-left:3px">' + (tkPage + 1) + '/' + pages + '</span>';
      } else {
        dotsEl.innerHTML = '';
      }
    }

    var el = $('ticker');
    if (!el) return;
    var html;
    if (view.length) {
      var cards = [];
      for (var i = 0; i < view.length; i++) {
        var r = view[i];
        var dt = formatDealTime(r.created_at || r.deal_date);
        var role = r.dept === '泳训部' ? 'coach' : (r.dept === '会籍部' ? 'sales' : (roles[r.staff_name] || 'sales'));
        var deptText = r.dept || (role === 'coach' ? '泳训部' : '会籍部');
        cards.push(
          '<div class="tk2 ' + (role === 'coach' ? 's' : 'm') + (view.length === 1 ? ' solo' : '') + '">' +
          '<div class="r1"><span class="dot"></span><span class="dept">' + escHtml(deptText) + '</span>' +
          '<span class="who">' + escHtml(r.staff_name || '未署名') + '</span>' +
          '<span class="amt">¥' + fmtExact(r.amount) + '<small>元</small></span></div>' +
          '<div class="r2"><span class="what">' + escHtml(r.product_name || '') + '</span>' +
          '<span class="sep">|</span>' +
          '<span>属性 <b class="cust">' + escHtml(r.attribute || '—') + '</b></span>' +
          '<span class="tm">' + escHtml(dt) + '</span></div>' +
          '</div>'
        );
      }
      html = cards.join('');
    } else {
      html = '<div class="muted-empty">还没有成交，第一单马上来！</div>';
    }
    if (el.getAttribute('data-sig') === html) return;
    el.setAttribute('data-sig', html);
    el.innerHTML = html;
    if (pages > 1) {
      el.classList.remove('pageflip');
      void el.offsetWidth;
      el.classList.add('pageflip');
    }
  }

  function tkInterval() {
    var pages = Math.max(1, Math.ceil((window.TK_ALL || []).length / TK_PER_PAGE));
    return pages <= 1 ? 0 : 5000;
  }

  function scheduleFlip() {
    var d = tkInterval();
    if (!d) {
      clearInterval(window.tkTimer);
      window.tkTimer = 0;
      return;
    }
    if (window.tkTimer) return;
    window.tkTimer = setInterval(function () {
      var pages = Math.max(1, Math.ceil((window.TK_ALL || []).length / TK_PER_PAGE));
      tkPage = (tkPage + 1) % pages;
      window.renderTicker();
    }, d);
  }

  /* ===== 轻量星空背景（低功耗 12fps、无 O(N^2) 连线，支持 ?shader=0 关闭） ===== */
  (function initStars() {
    try {
      var cv = $('stars');
      if (!cv || typeof cv.getContext !== 'function') return;
      var ctx = cv.getContext('2d');
      if (!ctx) return;
      var W = 0;
      var H = 0;
      var pts = [];
      function resize() {
        W = cv.width = window.innerWidth || BASE_W;
        H = cv.height = window.innerHeight || BASE_H;
        var n = Math.min(20, Math.max(10, Math.floor((W * H) / 48000)));
        pts = [];
        for (var i = 0; i < n; i++) {
          pts.push({
            x: Math.random() * W, y: Math.random() * H,
            vx: (Math.random() - 0.5) * 0.45, vy: (Math.random() - 0.5) * 0.45,
            r: Math.random() * 1.3 + 0.6
          });
        }
      }
      resize();
      window.addEventListener('resize', resize);
      setInterval(function () {
        if (document.body.getAttribute('data-shader-enabled') === '0' || document.hidden || celebrationPlaying) return;
        ctx.clearRect(0, 0, W, H);
        ctx.fillStyle = 'rgba(125,211,252,.42)';
        ctx.beginPath();
        for (var i = 0; i < pts.length; i++) {
          var p = pts[i];
          p.x += p.vx;
          p.y += p.vy;
          if (p.x < 0 || p.x > W) p.vx *= -1;
          if (p.y < 0 || p.y > H) p.vy *= -1;
          ctx.moveTo(p.x + p.r, p.y);
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        }
        ctx.fill();
      }, 90);
    } catch (e) {}
  })();

  /* ===== 时钟 + 倒计时 ===== */
  function tickClock() {
    var n = new Date();
    var sh = getShanghaiDateParts(n);
    var clockEl = $('clock');
    if (clockEl) clockEl.textContent = sh.hour + ':' + sh.minute + ':' + sh.second;
    var week = '日一二三四五六'.charAt(sh.weekday);
    var dateEl = $('dateLine');
    if (dateEl) dateEl.textContent = sh.year + '年' + sh.month + '月' + sh.day + '日 星期' + week;
    var ms = CD_TARGET.getTime() - n.getTime();
    if (ms < 0) ms = 0;
    var d = Math.floor(ms / 86400000);
    var h = Math.floor(ms / 3600000) % 24;
    var m = Math.floor(ms / 60000) % 60;
    var s = Math.floor(ms / 1000) % 60;
    if ($('cdD')) $('cdD').textContent = String(d);
    if ($('cdH')) $('cdH').textContent = pad2(h);
    if ($('cdM')) $('cdM').textContent = pad2(m);
    if ($('cdS')) $('cdS').textContent = pad2(s);
    var cd = $('countdown');
    if (cd) {
      if (d <= 3) cd.classList.add('u-critical'); else cd.classList.remove('u-critical');
      if (d > 3 && d <= 7) cd.classList.add('u-urgent'); else cd.classList.remove('u-urgent');
      if (d > 7) cd.classList.add('u-normal'); else cd.classList.remove('u-normal');
    }
  }
  setInterval(tickClock, 1000);
  tickClock();

  /* ===== 数字滚动与 SVG 环 ===== */
  function countUp(el, to, format) {
    if (!el) return;
    var formatter = typeof format === 'function' ? format : fmtInt;
    var dur = 900;
    var from = Number(el.getAttribute('data-v') || 0);
    el.setAttribute('data-v', String(to));
    if (from === to) {
      el.textContent = formatter(to);
      return;
    }
    var nowFn = (window.performance && typeof window.performance.now === 'function')
      ? function () { return window.performance.now(); }
      : function () { return Date.now(); };
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(function () { fn(nowFn()); }, 16); };
    var t0 = nowFn();
    (function step(t) {
      var k = Math.min(1, (t - t0) / dur);
      var e = 1 - Math.pow(1 - k, 3);
      el.textContent = formatter(from + (to - from) * e);
      if (k < 1) raf(step);
    })(t0);
  }

  function setRing(el, pct) {
    if (!el) return;
    var p = Math.max(0, Math.min(100, pct || 0));
    el.style.strokeDasharray = String(RING_C);
    el.style.strokeDashoffset = String(RING_C * (1 - p / 100));
  }

  /* ===== ECharts（按真实 DPR 渲染提高锐度，数据不变时不重绘） ===== */
  function initChart(id) {
    try {
      var el = $(id);
      if (!el || !window.echarts || typeof window.echarts.init !== 'function') return null;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      return window.echarts.init(el, null, { renderer: 'canvas', devicePixelRatio: dpr });
    } catch (e) {
      return null;
    }
  }
  window.trend = initChart('trend');
  window.donutM = initChart('donutM');
  window.donutS = initChart('donutS');

  function drawTrend(labels, data, forceRedraw) {
    lastTrendData = { labels: labels, data: data };
    if (!window.trend) return;
    var sig = JSON.stringify([labels, data]);
    if (!forceRedraw && sig === lastTrendSig) return;
    lastTrendSig = sig;
    try {
      var labelFs = Math.max(8, Math.round(9 * getRemScale()));
      window.trend.setOption({
        animation: false,
        grid: { left: labelFs * 2, right: labelFs * 2, top: 4, bottom: labelFs + 7 },
        tooltip: { trigger: 'axis', axisPointer: { lineStyle: { color: 'rgba(34,211,238,.4)' } } },
        xAxis: {
          type: 'category', data: labels, boundaryGap: false,
          axisLine: { lineStyle: { color: '#274b7d' } },
          axisLabel: { color: '#9ab6df', fontSize: labelFs, margin: 4, interval: 'auto' },
          axisTick: { show: false }, splitLine: { show: false }
        },
        yAxis: {
          type: 'value', axisLine: { show: false }, axisTick: { show: false },
          axisLabel: { show: false }, splitLine: { lineStyle: { color: 'rgba(56,150,255,.10)' } }
        },
        series: [{
          type: 'line', data: data, smooth: true, symbol: 'circle', symbolSize: 4,
          lineStyle: { width: 2, color: '#22d3ee' },
          areaStyle: {
            color: new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(34,211,238,.36)' },
              { offset: 1, color: 'rgba(34,211,238,0)' }
            ])
          },
          itemStyle: { color: '#22d3ee', borderColor: '#e0f2fe', borderWidth: 1 }
        }]
      });
    } catch (e) {}
  }

  function drawDeptDonut(inst, items, color, forceRedraw) {
    if (!inst) return;
    var isM = inst === window.donutM;
    var sig = JSON.stringify([items, color]);
    if (isM) {
      lastMixM = { items: items, colors: color };
      if (!forceRedraw && sig === lastDonutMSig) return;
      lastDonutMSig = sig;
    } else {
      lastMixS = { items: items, colors: color };
      if (!forceRedraw && sig === lastDonutSSig) return;
      lastDonutSSig = sig;
    }
    try {
      var sum = 0;
      for (var i = 0; i < items.length; i++) sum += items[i].value;
      var txt = sum ? fmtExact(sum) : '0';
      var side = Math.min(inst.getWidth(), inst.getHeight()) || 80;
      var holeW = side * 0.60 - 4;
      if (!donutMeasureCtx) {
        try { donutMeasureCtx = document.createElement('canvas').getContext('2d'); } catch (e) { donutMeasureCtx = null; }
      }
      var maxFs = Math.max(9, Math.min(16, Math.round(side * 0.16)));
      var minFs = Math.max(7, Math.round(side * 0.10));
      var fs = maxFs;
      while (fs > minFs && donutMeasureCtx) {
        donutMeasureCtx.font = '800 ' + fs + 'px "PingFang SC",sans-serif';
        if (donutMeasureCtx.measureText(txt).width <= holeW) break;
        fs -= 0.5;
      }
      var subFs = Math.max(7, Math.min(10, Math.round(side * 0.10)));
      inst.setOption({
        animation: false,
        tooltip: { trigger: 'item', valueFormatter: function (v) { return '¥' + fmtInt(v); } },
        graphic: [
          { type: 'text', left: 'center', top: '38%', z: 10, style: { text: txt, textAlign: 'center', fill: '#eef6ff', fontSize: fs, fontWeight: 800 } },
          { type: 'text', left: 'center', top: '56%', z: 10, style: { text: '部门合计', textAlign: 'center', fill: '#9ab6df', fontSize: subFs } }
        ],
        series: [{
          type: 'pie', radius: ['62%', '78%'], center: ['50%', '48%'],
          itemStyle: { borderColor: '#020617', borderWidth: 1.5 },
          label: { show: false }, labelLine: { show: false },
          data: items.length ? items : [{ name: '暂无成交', value: 0 }]
        }],
        color: color
      });
    } catch (e) {}
  }

  function renderMixList(id, items, colors) {
    var box = $(id);
    if (!box) return;
    var sum = 0;
    for (var i = 0; i < items.length; i++) sum += items[i].value;
    var top = items.slice().sort(function (a, b) { return b.value - a.value; });
    var parts = [];
    for (var j = 0; j < top.length; j++) {
      var item = top[j];
      var pct = sum ? (item.value / sum) * 100 : 0;
      var c = colors[j % colors.length];
      parts.push(
        '<div class="mix-li" style="border-left-color:' + c + '" title="' + escHtml(item.name) + '"><div class="n">' + escHtml(item.name) + '</div>' +
        '<div class="v">¥' + fmtInt(item.value) + '<small>' + pct.toFixed(0) + '%</small></div></div>'
      );
    }
    box.innerHTML = parts.join('') || '<div class="muted-empty">暂无数据</div>';
  }

  /* ===== 6 版随机庆祝灯光与礼炮编排 ===== */
  var celebToken = 0;
  var lastCelebIdx = -1;

  function fireConfettiSafe(token, base, opts) {
    if (token !== celebToken || !launchConfetti) return;
    var merged = {};
    var k;
    for (k in base) { if (Object.prototype.hasOwnProperty.call(base, k)) merged[k] = base[k]; }
    for (k in opts) { if (Object.prototype.hasOwnProperty.call(opts, k)) merged[k] = opts[k]; }
    merged.particleCount = Math.min(64, Math.round(merged.particleCount * 0.45));
    merged.ticks = Math.min(130, merged.ticks || 130);
    try { launchConfetti(merged); } catch (e) {}
  }

  var CELEB_VARIANTS = [
    {
      theme: 'th-gold', enter: 'in-pop',
      fire: function (g, token) {
        var base = { colors: ['#fbbf24', '#fde68a', '#ffffff', '#f59e0b'], disableForReducedMotion: true };
        var PC = function (n) { return g ? Math.round(n * 1.6) : n; };
        fireConfettiSafe(token, base, { particleCount: PC(180), spread: 85, origin: { y: 0.3 }, startVelocity: 55 });
        setTimeout(function () { fireConfettiSafe(token, base, { particleCount: PC(90), angle: 60, spread: 65, origin: { x: 0 }, startVelocity: 50 }); }, 300);
        setTimeout(function () { fireConfettiSafe(token, base, { particleCount: PC(90), angle: 120, spread: 65, origin: { x: 1 }, startVelocity: 50 }); }, 550);
        for (var t = 3200; t <= 9000; t += 3200) {
          (function (side) {
            setTimeout(function () {
              fireConfettiSafe(token, base, { particleCount: PC(55), angle: side ? 115 : 65, spread: 70, scalar: 1.2, origin: { x: side ? 1 : 0, y: 0.55 }, startVelocity: 42 });
            }, t);
          })(Math.round(t / 3200) % 2);
        }
      }
    },
    {
      theme: 'th-neon', enter: 'in-rise',
      fire: function (g, token) {
        var base = { colors: ['#f472b6', '#22d3ee', '#a78bfa', '#ffffff'], disableForReducedMotion: true };
        var PC = function (n) { return g ? Math.round(n * 1.6) : n; };
        fireConfettiSafe(token, base, { particleCount: PC(120), angle: 60, spread: 70, origin: { x: 0, y: 0.75 }, startVelocity: 60 });
        setTimeout(function () { fireConfettiSafe(token, base, { particleCount: PC(120), angle: 120, spread: 70, origin: { x: 1, y: 0.75 }, startVelocity: 60 }); }, 240);
        setTimeout(function () { fireConfettiSafe(token, base, { particleCount: PC(160), spread: 120, origin: { y: 0.45 }, startVelocity: 45, flat: true }); }, 520);
        for (var t = 2800; t <= 9000; t += 2800) {
          (function (side) {
            setTimeout(function () {
              fireConfettiSafe(token, base, { particleCount: PC(50), angle: side ? 115 : 65, spread: 80, origin: { x: side ? 1 : 0, y: 0.7 }, startVelocity: 55, ticks: 220 });
            }, t);
          })(Math.round(t / 2800) % 2);
        }
      }
    },
    {
      theme: 'th-star', enter: 'in-fall',
      fire: function (g, token) {
        var base = { colors: ['#34d399', '#fcd34d', '#ffffff', '#6ee7b7'], shapes: ['star', 'circle'], disableForReducedMotion: true };
        var PC = function (n) { return g ? Math.round(n * 1.6) : n; };
        for (var k = 0; k < 5; k++) {
          (function (idx) {
            setTimeout(function () {
              fireConfettiSafe(token, base, { particleCount: PC(70), spread: 160, gravity: 0.5, ticks: 260, origin: { x: (idx % 3) * 0.5, y: 0.9 }, startVelocity: 26 });
            }, idx * 420);
          })(k);
        }
        for (var t = 4200; t <= 9000; t += 4200) {
          (function (side) {
            setTimeout(function () {
              fireConfettiSafe(token, base, { particleCount: PC(40), angle: side ? 110 : 70, spread: 120, gravity: 0.45, ticks: 240, origin: { x: side ? 1 : 0, y: 0.95 }, startVelocity: 30 });
            }, t);
          })(Math.round(t / 4200) % 2);
        }
      }
    },
    {
      theme: 'th-disco', enter: 'in-flip',
      fire: function (g, token) {
        var base = { colors: ['#ff2fd6', '#22d3ee', '#ffd166', '#a78bfa', '#ffffff'], disableForReducedMotion: true };
        var PC = function (n) { return g ? Math.round(n * 1.6) : n; };
        var sideBurst = function (k) {
          var side = k % 2;
          fireConfettiSafe(token, base, { particleCount: PC(70), angle: side ? 115 : 65, spread: 90, origin: { x: side ? 1 : 0, y: 0.85 }, startVelocity: 62, ticks: 240 });
        };
        for (var k = 0; k < 6; k++) {
          (function (idx) { setTimeout(function () { sideBurst(idx); }, idx * 230); })(k);
        }
        for (var t = 2600; t <= 9000; t += 2600) {
          (function (idx) {
            setTimeout(function () {
              sideBurst(idx);
              fireConfettiSafe(token, base, { particleCount: PC(80), spread: 130, origin: { y: 0.28 }, startVelocity: 48, flat: true, ticks: 220 });
            }, t);
          })(Math.round(t / 2600));
        }
      }
    },
    {
      theme: 'th-bar', enter: 'in-neon',
      fire: function (g, token) {
        var base = { colors: ['#e879f9', '#22d3ee', '#a3e635', '#ffffff'], disableForReducedMotion: true };
        var PC = function (n) { return g ? Math.round(n * 1.6) : n; };
        fireConfettiSafe(token, base, { particleCount: PC(150), spread: 90, origin: { y: 0.4 }, startVelocity: 50, flat: true });
        setTimeout(function () { fireConfettiSafe(token, base, { particleCount: PC(110), angle: 70, spread: 75, origin: { x: 0, y: 0.95 }, startVelocity: 58, ticks: 230 }); }, 280);
        setTimeout(function () { fireConfettiSafe(token, base, { particleCount: PC(110), angle: 110, spread: 75, origin: { x: 1, y: 0.95 }, startVelocity: 58, ticks: 230 }); }, 560);
        for (var t = 3000; t <= 9000; t += 3000) {
          (function (side) {
            setTimeout(function () {
              fireConfettiSafe(token, base, { particleCount: PC(55), angle: side ? 112 : 68, spread: 80, origin: { x: side ? 1 : 0, y: 0.95 }, startVelocity: 60, ticks: 210 });
            }, t);
          })(Math.round(t / 3000) % 2);
        }
      }
    },
    {
      theme: 'th-ktv', enter: 'in-drop',
      fire: function (g, token) {
        var base = { colors: ['#f0abfc', '#fcd34d', '#fb7185', '#ffffff', '#c4b5fd'], shapes: ['star', 'circle'], disableForReducedMotion: true };
        var PC = function (n) { return g ? Math.round(n * 1.6) : n; };
        for (var k = 0; k < 5; k++) {
          (function (idx) {
            setTimeout(function () {
              fireConfettiSafe(token, base, { particleCount: PC(90), spread: 170, gravity: 0.55, ticks: 300, origin: { x: 0.2 + (idx % 3) * 0.3, y: 0.75 }, startVelocity: 34, scalar: 1.1 });
            }, idx * 320);
          })(k);
        }
        for (var t = 3800; t <= 9000; t += 3800) {
          (function (side) {
            setTimeout(function () {
              fireConfettiSafe(token, base, { particleCount: PC(45), angle: side ? 105 : 75, spread: 130, gravity: 0.42, ticks: 250, origin: { x: side ? 1 : 0, y: 0.95 }, startVelocity: 32 });
            }, t);
          })(Math.round(t / 3800) % 2);
        }
      }
    }
  ];

  function pickCeleb() {
    if (CELEB_VARIANTS.length <= 1) return 0;
    var i;
    do { i = Math.floor(Math.random() * CELEB_VARIANTS.length); } while (i === lastCelebIdx);
    lastCelebIdx = i;
    return i;
  }

  function fireCelebration(grand) {
    var token = ++celebToken;
    var v = CELEB_VARIANTS[pickCeleb()];
    v.fire(grand, token);
    return v;
  }

  /* ===== 喜报音效（取消常驻背景乐与解锁即播；真实/测试喜报统一 16–30 秒标准时长、音画同步起止、支持按键补播） ===== */
  var BGM_LIST = [
    { file: 'assets/bgm-0.mp3', name: '好日子', dur: 25.00, startOffset: 1.48 },
    { file: 'assets/bgm-1.mp3', name: '红日', dur: 20.00, startOffset: 0 },
    { file: 'assets/bgm-3.mp3', name: '不再犹豫', dur: 29.02, startOffset: 0 },
    { file: 'assets/bgm-4.mp3', name: '爱拼才会赢', dur: 23.01, startOffset: 0 },
    { file: 'assets/bgm-5.mp3', name: '倍儿爽+江南Style', dur: 32.03, startOffset: 1.56 },
    { file: 'assets/bgm-6.mp3', name: '倍儿爽+小苹果+最炫民族风', dur: 29.58, startOffset: 0 },
    { file: 'assets/bgm-7.mp3', name: '潇洒走一回(DJ版)', dur: 31.00, startOffset: 0 },
    { file: 'assets/bgm-8.mp3', name: '野狼Disco', dur: 36.71, startOffset: 0 }
  ];
  var players = {};
  var activeAudio = null;
  var currentBgmIdx = -1;
  var nextPrewarmIdx = 0;
  var audioUnlocked = false;
  var audioBlocked = false;
  var bgmPlayGeneration = 0;
  var historyLog = [];

  function trace(kind, start, detail) {
    historyLog.push({ at: Date.now(), kind: kind, ms: Date.now() - start, detail: detail });
    if (historyLog.length > 80) historyLog.shift();
  }

  function hideAutoplayPrompt() {
    $('audioPrompt').classList.remove('show');
  }

  // Each element owns a single URL. Keep the current and next decoder only.
  function getBgmAudio(index) {
    if (players[index]) return players[index];
    var audio = new Audio();
    var start = Date.now();
    audio.preload = 'auto';
    audio.loop = false;
    audio.onloadedmetadata = function () {
      if (BGM_LIST[index].startOffset && audio.paused) {
        try { audio.currentTime = BGM_LIST[index].startOffset; } catch (e) {}
      }
    };
    audio.oncanplay = function () {
      trace('canplay', start, index);
      audio.oncanplay = null;
    };
    audio.src = TV_ASSET_BASE + BGM_LIST[index].file + '?v=20261219tv1';
    players[index] = audio;
    return audio;
  }

  function releaseTrack(index) {
    var audio = players[index];
    if (!audio) return;
    delete players[index];
    audio.onloadedmetadata = audio.onplaying = audio.onerror = audio.onended = audio.oncanplay = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }

  function pickCelebrationBgmIndex() {
    var idx = ((nextPrewarmIdx % BGM_LIST.length) + BGM_LIST.length) % BGM_LIST.length;
    currentBgmIdx = idx;
    nextPrewarmIdx = (idx + 1) % BGM_LIST.length;
    return idx;
  }

  function stopAllBgm() {
    bgmPlayGeneration++;
    if (activeAudio) releaseTrack(currentBgmIdx);
    activeAudio = null;
  }

  var leaving = false;
  window.addEventListener('pagehide', function () {
    leaving = true;
    if (activeCelebration) activeCelebration.finish();
    stopAllBgm();
    releaseTrack(nextPrewarmIdx);
    if (fanfareUrl) URL.revokeObjectURL(fanfareUrl);
    fanfareUrl = '';
  });
  window.addEventListener('pageshow', function (ev) {
    if (ev.persisted) { leaving = false; refresh(); }
  });

  function isAutoplayRejection(err) {
    if (!err) return false;
    var name = String(err.name || '');
    var msg = String(err.message || '');
    return name === 'NotAllowedError' || /notallowed|autoplay|user.*gesture|interact/i.test(name + ' ' + msg);
  }

  function seekToOffset(audio, offset) {
    if (!offset || offset <= 0) {
      try { audio.currentTime = 0; } catch (e) {}
      return;
    }
    if (audio.readyState >= 1) {
      try { audio.currentTime = offset; } catch (e) {}
      return;
    }
    var generation = bgmPlayGeneration;
    var onCanSeek = function () {
      audio.removeEventListener('loadedmetadata', onCanSeek);
      try {
        if (generation === bgmPlayGeneration && activeAudio === audio) audio.currentTime = offset;
      } catch (e) {}
    };
    audio.addEventListener('loadedmetadata', onCanSeek);
  }

  // Original 16 s pentatonic fanfare. Generate once in memory so even a cold
  // cache needs no additional request. The same HTMLAudio policy still applies.
  var fanfareUrl = '';
  function getFanfareUrl() {
    if (fanfareUrl) return fanfareUrl;
    var rate = 16000;
    var samples = 16 * rate;
    var data = new ArrayBuffer(44 + samples * 2);
    var header = new DataView(data);
    function tag(pos, str) {
      for (var j = 0; j < str.length; j++) header.setUint8(pos + j, str.charCodeAt(j));
    }
    tag(0, 'RIFF');
    header.setUint32(4, data.byteLength - 8, true);
    tag(8, 'WAVEfmt ');
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true);
    header.setUint16(22, 1, true);
    header.setUint32(24, rate, true);
    header.setUint32(28, rate * 2, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    tag(36, 'data');
    header.setUint32(40, samples * 2, true);
    var notes = [
      0,4,7,9,12,9,7,4, 2,4,7,9,7,4,2,0,
      4,7,9,12,14,12,9,7, 9,7,4,2,4,7,9,12,
      12,14,16,14,12,9,7,9, 7,4,2,4,7,9,12,14,
      16,14,12,9,7,9,12,16, 14,12,9,7,12,7,4,12
    ];
    var bass = [0,-5,-3,-5,0,-3,-5,0];
    var beat = rate / 4;
    var root = 2 * Math.PI * 261.626 / rate;
    for (var n = 0; n < notes.length; n++) {
      var pitch = root * Math.pow(2, notes[n] / 12);
      var low = root * Math.pow(2, bass[Math.floor(n / 8)] / 12) / 2;
      for (var i = 0; i < beat; i++) {
        var k = n * beat + i;
        var envelope = Math.min(1, i / 80, (beat - i) / 400, (samples - k) / rate);
        var chord = Math.sin(i * pitch) + 0.2 * Math.sin(2 * i * pitch) + 0.55 * Math.sin(i * low);
        header.setInt16(44 + k * 2, 15000 * envelope * chord * (1 - 0.6 * i / beat), true);
      }
    }
    fanfareUrl = URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
    return fanfareUrl;
  }

  function startCelebrationTrack(item) {
    var index = currentBgmIdx;
    var start = Date.now();
    var gen = ++bgmPlayGeneration;
    var audio = activeAudio = players[index] || (item.fallback ? new Audio() : getBgmAudio(index));
    players[index] = audio;
    audioBlocked = false;
    hideAutoplayPrompt();
    function current() { return activeCelebration === item && gen === bgmPlayGeneration; }
    function fail(reason) {
      if (!current()) return;
      clearTimeout(item.watchdog);
      trace(reason, start, index);
      if (item.audioStarted) { item.finish(); return; }
      audioBlocked = reason === 'blocked';
      audioUnlocked = false;
      if (!audioBlocked) {
        stopAllBgm();
        if (!item.fallback) {
          item.fallback = true;
          trace('fallback', start, index);
          startCelebrationTrack(item);
          return;
        }
      } else {
        // An error from the still-loading network resource cannot authorize a retry.
        audio.onerror = audio.onplaying = audio.onended = null;
      }
      item.show();
      $('audioPrompt').textContent = audioBlocked ? '按确定键或点击启用本次喜报音效' : '音频加载失败，本次静音';
      $('audioPrompt').classList.add('show');
    }
    function rejected(err) { fail(isAutoplayRejection(err) ? 'blocked' : 'play-error'); }
    audio.onplaying = function () {
      if (!current() || item.audioStarted) return;
      clearTimeout(item.watchdog);
      trace('playing', start, index);
      audioUnlocked = item.audioStarted = true;
      item.show();
    };
    audio.onended = function () { if (current()) item.finish(); };
    audio.onerror = function () { fail('media-error'); };
    item.watchdog = setTimeout(function () { fail('start-timeout'); }, item.fallback ? 1500 : 700);
    try {
      audio.muted = false;
      audio.volume = item.grand ? 0.85 : 0.72;
      if (item.fallback) {
        if (!audio.src) audio.src = getFanfareUrl();
        audio.loop = false;
      } else {
        seekToOffset(audio, BGM_LIST[index].startOffset);
      }
      var promise = audio.play();
      if (promise && promise.then) promise.then(null, rejected);
    } catch (err) { rejected(err); }
  }

  function unlockAudioFromGesture() {
    if (audioBlocked && activeCelebration && !activeCelebration.audioStarted) {
      startCelebrationTrack(activeCelebration);
    }
  }

  function toggleFullscreenControl() {
    var doc = document;
    var rootEl = doc.documentElement;
    var isFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
    try {
      if (!isFs) {
        if (rootEl.requestFullscreen) {
          var p1 = rootEl.requestFullscreen();
          if (p1 && typeof p1.catch === 'function') p1.catch(function () {});
        } else if (rootEl.webkitRequestFullscreen) {
          rootEl.webkitRequestFullscreen();
        }
      } else {
        if (doc.exitFullscreen) {
          var p2 = doc.exitFullscreen();
          if (p2 && typeof p2.catch === 'function') p2.catch(function () {});
        } else if (doc.webkitExitFullscreen) {
          doc.webkitExitFullscreen();
        }
      }
    } catch (e) {}
    setTimeout(fitStage, 120);
  }

  function syncFullscreenUi() {
    var btn = $('fullscreenToggle');
    if (!btn) return;
    var isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    btn.textContent = isFs ? '⛶ 退出全屏' : '⛶ 全屏';
    btn.setAttribute('aria-pressed', isFs ? 'true' : 'false');
  }

  function getControlButtons() {
    var bar = $('tvControls');
    if (!bar) return [];
    var list = bar.querySelectorAll('button');
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (!list[i].disabled) out.push(list[i]);
    }
    return out;
  }

  function isInsideControls(node) {
    var bar = $('tvControls');
    return Boolean(bar && node && (node === bar || bar.contains(node)));
  }

  function bindAudioAndRemoteControls() {

    var promptBtn = $('audioPrompt');
    if (promptBtn) {
      promptBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        unlockAudioFromGesture();
      });
    }

    var fsBtn = $('fullscreenToggle');
    if (fsBtn) {
      fsBtn.addEventListener('click', function () {
        toggleFullscreenControl();
      });
    }
    document.addEventListener('fullscreenchange', syncFullscreenUi);
    document.addEventListener('webkitfullscreenchange', syncFullscreenUi);
    syncFullscreenUi();

    var testBtn = $('testCelebBtn');
    if (testBtn) {
      testBtn.addEventListener('click', function () {
        triggerLocalTestCelebration();
      });
    }

    // 首次点击任意区域：静默解锁音频权限（绝不自动起播常驻音乐；仅当前展示喜报且被拦截时补播）
    document.addEventListener('click', function (ev) {
        var target = ev.target;
      if (target && target.id === 'audioPrompt') return;
      if (audioBlocked || !audioUnlocked) {
        unlockAudioFromGesture();
      }
    });

    // 电视遥控器全局按键：拦截时任意按键解锁音效权限；方向键在底部控制栏内稳定切换焦点
    document.addEventListener('keydown', function (ev) {
      var key = ev.key || '';
      var code = ev.keyCode || 0;
      var isModifier = key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta';

      if (!isModifier) {
        if (audioBlocked) {
          unlockAudioFromGesture();
          if (key === 'Enter' || key === ' ' || key === 'Spacebar' || code === 13 || code === 23 || code === 32) {
            ev.preventDefault();
            return;
          }
        } else if (!audioUnlocked) {
          unlockAudioFromGesture();
        }
      }

      var btns = getControlButtons();
      if (!btns.length) return;
      var curIdx = -1;
      for (var i = 0; i < btns.length; i++) {
        if (btns[i] === document.activeElement) { curIdx = i; break; }
      }

      if (key === 'ArrowRight' || code === 39) {
        if (curIdx >= 0) {
          ev.preventDefault();
          btns[(curIdx + 1) % btns.length].focus();
        } else {
          ev.preventDefault();
          btns[0].focus();
        }
      } else if (key === 'ArrowLeft' || code === 37) {
        if (curIdx >= 0) {
          ev.preventDefault();
          btns[(curIdx - 1 + btns.length) % btns.length].focus();
        } else {
          ev.preventDefault();
          btns[btns.length - 1].focus();
        }
      } else if ((key === 'ArrowDown' || code === 40) && !isInsideControls(document.activeElement)) {
        ev.preventDefault();
        btns[0].focus();
      } else if (code === 23 && isInsideControls(document.activeElement)) {
        // Android TV 遥控器 DPAD_CENTER (keyCode 23) 触发当前聚焦按钮
        ev.preventDefault();
        document.activeElement.click();
      }
    });

  }
  bindAudioAndRemoteControls();

  /* ===== 3 张占位海报 ===== */
  var PLACEHOLDER_PHOTOS = [
    { file: 'assets/ph-0.jpg', name: '恭喜开单' },
    { file: 'assets/ph-1.jpg', name: '开单捷报' },
    { file: 'assets/ph-2.jpg', name: '签单成功' }
  ];
  var lastPhIdx = -1;

  function pickPlaceholder() {
    if (PLACEHOLDER_PHOTOS.length <= 1) return 0;
    var i;
    do { i = Math.floor(Math.random() * PLACEHOLDER_PHOTOS.length); } while (i === lastPhIdx);
    lastPhIdx = i;
    return i;
  }

  function renderPopupPoster(evt) {
    var box = $('popShot');
    if (!box) return;
    var p = PLACEHOLDER_PHOTOS[pickPlaceholder()];
    var src = TV_ASSET_BASE + p.file + '?v=' + BUILD_VER;
    if (evt && evt.media_url && evt.media_type === 'image' && String(evt.media_url).charAt(0) === '/') {
      box.innerHTML = '<img class="shot-ph" src="' + escHtml(evt.media_url) + '" alt="成交画面"><div class="shot-cap">📷 成交瞬间</div>';
      return;
    }
    box.innerHTML = '<img class="shot-ph" src="' + src + '" alt="恭喜开单海报"><div class="shot-cap">🎉 ' + escHtml(p.name) + '</div>';
  }

  /* ===== 喜报弹窗与顺序队列 ===== */
  var activeCelebration = null;

  function popDeal(evt, onDone) {
    var who = evt.staff_name || '未署名';
    var isTest = isTestStaff(evt);
    if ($('popWho')) $('popWho').textContent = who;
    if ($('popTest')) $('popTest').className = 'tst' + (isTest ? ' on' : '');
    if ($('popWhat')) $('popWhat').textContent = (evt.product_name || evt.category || '') + (evt.deal_type === 'renewal' ? '（续费）' : '');
    if ($('popAmt')) $('popAmt').innerHTML = '¥' + fmtExact(evt.amount) + ' <small>元</small>';
    if ($('popAva')) $('popAva').innerHTML = '<div class="ava-fb">' + escHtml(who.slice(0, 1)) + '</div>';
    if ($('popAttr')) $('popAttr').textContent = isTest ? '测试单' : (evt.attribute || '—');
    if ($('popTime')) $('popTime').textContent = formatDealTime(evt.created_at);
    renderPopupPoster(evt);

    var pop = $('pop');
    if (!pop) {
      if (typeof onDone === 'function') onDone();
      return;
    }
    var card = pop.querySelector('.card');
    var index = nextPrewarmIdx;
    var meta = BGM_LIST[index];
    var holdMs = Math.min(30000, Math.max(16000, (meta.dur - meta.startOffset) * 1000));
    pop.setAttribute('data-hold-ms', String(holdMs));
    pickCelebrationBgmIndex();
    var item = activeCelebration = {
      id: eventKey(evt), grand: Number(evt.amount) >= 3880, audioStarted: false,
      show: function () {
        if (activeCelebration !== item || item.shown) return;
        item.shown = true;
        item.shownAt = Date.now();
        trace('show', item.shownAt, index);
        if (item.fallback) {
          holdMs = 16000;
          pop.setAttribute('data-hold-ms', String(holdMs));
        }
        item.timer = setTimeout(item.finish, holdMs);
        pop.classList.add('show');
        markEventSeen(evt);
        try {
          var cel = fireCelebration(item.grand);
          pop.classList.remove('th-gold', 'th-neon', 'th-star', 'th-disco', 'th-bar', 'th-ktv');
          pop.classList.add(cel.theme);
          if (card) {
            void card.offsetWidth;
            card.classList.add('flash', cel.enter);
          }
        } catch (err) { trace('effects-error', Date.now(), index); }
      },
      finish: function () {
        if (activeCelebration !== item) return;
        if (item.shown) trace('finish', item.shownAt, index);
        clearTimeout(item.timer);
        clearTimeout(item.watchdog);
        activeCelebration = null;
        audioBlocked = false;
        stopAllBgm();
        hideAutoplayPrompt();
        celebToken++;
        if (launchConfetti && launchConfetti.reset) {
          try { launchConfetti.reset(); } catch (e) {}
        }
        pop.classList.remove('show');
        if (card) card.classList.remove('flash', 'in-pop', 'in-rise', 'in-fall', 'in-flip', 'in-neon', 'in-drop');
        onDone(!leaving || item.shown);
      }
    };
    startCelebrationTrack(item);
    getBgmAudio(nextPrewarmIdx);
  }

  function drainCelebrationQueue() {
    if (leaving || celebrationPlaying || !celebrationQueue.length) return;
    var next = null;
    while (celebrationQueue.length) {
      var candidate = celebrationQueue.shift();
      if (!candidate) continue;
      if (!candidate.accepted && isEventExpired(candidate)) {
        markEventSeen(candidate);
        continue;
      }
      next = candidate;
      break;
    }
    if (!next) return;
    celebrationPlaying = true;
    var settled = false;
    var finishOnce = function (success) {
      if (settled) return;
      settled = true;
      if (success !== false) markEventSeen(next);
      celebrationPlaying = false;
      drainCelebrationQueue();
    };
    try {
      popDeal(next, finishOnce);
    } catch (err) {
      celebrationPlaying = false;
      if (activeCelebration && activeCelebration.id === eventKey(next)) activeCelebration = null;
      stopAllBgm();
      celebrationQueue.unshift(next);
      throw err;
    }
  }

  function triggerLocalTestCelebration() {
    var evt = {
      event_id: 'local-preview-' + Date.now(),
      source: 'test',
      is_test: true,
      dept: '会籍部',
      staff_name: '大屏演练',
      product_name: '音画喜报演练（测试单）',
      category: '会籍卡',
      deal_type: 'new',
      attribute: '测试单',
      amount: 6688,
      created_at: new Date().toISOString()
    };
    celebrationQueue.push(evt);
    drainCelebrationQueue();
  }

  /* ===== 渲染工作量（沿用 manager 口径 + 同步时间戳徽标） ===== */
  function renderWorkload(monthCtx, staff, logs, syncedAt) {
    var signature = JSON.stringify([monthCtx.monthStart, staff, logs, syncedAt]);
    if (signature === lastWorkloadSig) return;
    var roleOf = {};
    var staffList = staff || [];
    for (var sIdx = 0; sIdx < staffList.length; sIdx++) {
      roleOf[staffList[sIdx].name] = staffList[sIdx].role;
    }
    var metricsOf = function (name) {
      return WORKLOAD_METRICS[roleOf[name]] || WORKLOAD_METRICS.sales;
    };

    var reportDate = '';
    var logList = logs || [];
    for (var lIdx = 0; lIdx < logList.length; lIdx++) {
      var d = String(logList[lIdx].log_date || '').slice(0, 10);
      if (d > reportDate) reportDate = d;
    }
    WL_REPORT_DATE = reportDate;

    var ySum = { sales: {}, coach: {} };
    var mSum = { sales: {}, coach: {} };
    var perStaffR = {};
    var perStaffM = {};

    for (var i = 0; i < logList.length; i++) {
      var w = logList[i];
      var name = w.staff_name || '未署名';
      var mObj = w.metrics || {};
      var ld = String(w.log_date || '').slice(0, 10);
      var isRep = Boolean(reportDate && ld === reportDate);
      var isMonth = ld >= monthCtx.monthStart && (!reportDate || ld <= reportDate);
      var role = roleOf[name];
      if (!role || !ySum[role]) continue;
      var allow = WORKLOAD_METRICS[role] || [];
      perStaffR[name] = perStaffR[name] || {};
      perStaffM[name] = perStaffM[name] || {};
      for (var kIdx = 0; kIdx < allow.length; kIdx++) {
        var k = allow[kIdx];
        var v = Number(mObj[k] || 0);
        if (!v) continue;
        if (isRep) {
          ySum[role][k] = (ySum[role][k] || 0) + v;
          perStaffR[name][k] = (perStaffR[name][k] || 0) + v;
        }
        if (isMonth) {
          mSum[role][k] = (mSum[role][k] || 0) + v;
          perStaffM[name][k] = (perStaffM[name][k] || 0) + v;
        }
      }
    }

    var wlCols = [
      { role: 'coach', icon: '🏊', name: '泳训部', metrics: WORKLOAD_METRICS.coach || DEFAULT_WORKLOAD_METRICS.coach },
      { role: 'sales', icon: '🎫', name: '会籍部', metrics: WORKLOAD_METRICS.sales || DEFAULT_WORKLOAD_METRICS.sales }
    ];
    var labelOf = function (rKey, mk) {
      return (WL_METRIC_LABEL[rKey] && WL_METRIC_LABEL[rKey][mk]) || mk;
    };
    var deptCard = function (c, sumObj) {
      var itemsHtml = [];
      for (var cIdx = 0; cIdx < c.metrics.length; cIdx++) {
        var mk = c.metrics[cIdx];
        var val = sumObj[mk] || 0;
        itemsHtml.push(
          '<div class="wlb' + (val ? '' : ' zero') + '" data-wl-role="' + c.role + '" data-wl-metric="' + escHtml(mk) + '">' +
          '<div class="m">' + escHtml(labelOf(c.role, mk)) + '</div>' +
          '<div class="v">' + fmtInt(val) + '<small>' + (WL_UNIT[mk] || '') + '</small></div></div>'
        );
      }
      return '<div class="wlb-col"><div class="hd"><span class="ic">' + c.icon + '</span>' + c.name + '</div>' +
        '<div class="wlb-list">' + itemsHtml.join('') + '</div></div>';
    };

    if ($('wlbCnt')) $('wlbCnt').textContent = reportDate ? ('日报截止 ' + reportDate) : '本月暂无日报';
    var syncEl = $('wlSyncBadge');
    if (syncEl) syncEl.textContent = formatSyncTimestamp(syncedAt);

    var wk = '--';
    if (reportDate) {
      var rpParts = reportDate.split('-');
      var repUtc = new Date(Date.UTC(Number(rpParts[0]), Number(rpParts[1]) - 1, Number(rpParts[2]), 12, 0, 0));
      wk = '日一二三四五六'.charAt(repUtc.getUTCDay());
    }

    var yCards = [];
    var mCards = [];
    var modernCols = [];
    for (var colIdx = 0; colIdx < wlCols.length; colIdx++) {
      var col = wlCols[colIdx];
      yCards.push(deptCard(col, ySum[col.role]));
      mCards.push(deptCard(col, mSum[col.role]));
      var mRows = [];
      for (var mm = 0; mm < col.metrics.length; mm++) {
        var mKey = col.metrics[mm];
        mRows.push(
          '<div class="wl-modern-row" data-wl-role="' + col.role + '" data-wl-metric="' + escHtml(mKey) + '"><span>' + escHtml(labelOf(col.role, mKey)) + '</span>' +
          '<b>' + fmtInt(ySum[col.role][mKey] || 0) + '<small>' + (WL_UNIT[mKey] || '') + '</small></b>' +
          '<b>' + fmtInt(mSum[col.role][mKey] || 0) + '<small>' + (WL_UNIT[mKey] || '') + '</small></b></div>'
        );
      }
      modernCols.push(
        '<div class="wl-modern-dept">' +
        '<div class="wl-modern-title">' + col.icon + ' ' + col.name + '</div>' +
        '<div class="wl-modern-row wl-modern-head"><span>指标</span><span>' + (reportDate ? reportDate.slice(5) : '最新') + '</span><span>本月累计</span></div>' +
        '<div class="wl-modern-rows">' + mRows.join('') + '</div></div>'
      );
    }

    if ($('wlBrief')) {
      $('wlBrief').innerHTML =
        '<div class="wl-legacy-summary"><div class="wl-sec"><div class="wl-sec-hd y"><span class="dot"></span>最新日报' +
        '<span class="dt">' + (reportDate ? ('截止 ' + reportDate + ' 周' + wk) : '--') + '</span></div>' +
        '<div class="wl-sec-body">' + yCards.join('') + '</div></div>' +
        '<div class="wl-sec"><div class="wl-sec-hd m"><span class="dot"></span>本月累计' +
        '<span class="dt">' + monthCtx.monthStart.slice(5) + ' ~ ' + (reportDate ? reportDate.slice(5) : '--') + '</span></div>' +
        '<div class="wl-sec-body">' + mCards.join('') + '</div></div></div>' +
        '<div class="wl-modern-summary">' + modernCols.join('') + '</div>';
    }

    if ($('wlDate')) $('wlDate').textContent = reportDate ? ('截止 ' + reportDate) : '暂无日报';

    var rowsM = [];
    for (var j = 0; j < staffList.length; j++) {
      var st = staffList[j];
      var rep = perStaffR[st.name] || {};
      var mon = perStaffM[st.name] || {};
      var ms = metricsOf(st.name);
      var totalRep = 0;
      var totalMon = 0;
      for (var m2 = 0; m2 < ms.length; m2++) {
        totalRep += Number(rep[ms[m2]] || 0);
        totalMon += Number(mon[ms[m2]] || 0);
      }
      if (totalRep > 0 || totalMon > 0) {
        rowsM.push({ name: st.name, role: st.role, rep: rep, mon: mon, total: totalRep, totalMon: totalMon, rate: null });
      }
    }

    WL_ALL = rowsM;
    window.renderWlRank(false);
    lastWorkloadSig = signature;
  }

  /* ===== 渲染整屏经理口径快照 ===== */
  function applySnapshot(snap) {
    var monthCtx = getShanghaiMonthContext(snap.today);
    var title = '28度活水馆 · ' + monthCtx.monthLabel + '实时业绩大屏';
    if ($('actName')) $('actName').textContent = title;
    document.title = title;
    if ($('themeTitle')) $('themeTitle').textContent = monthCtx.monthLabel + '业绩与工作量实时监控';
    CD_TARGET = monthCtx.monthEndDate;
    tickClock();

    var policy = snap.policy || {};
    var targets = resolveTvTargets(snap, monthCtx);
    var totalTarget = targets.total;
    var hasTotalTarget = totalTarget !== null && totalTarget > 0;
    var totalTargetText = hasTotalTarget ? ('业绩目标 ' + fmtInt(totalTarget)) : '业绩目标 待配置';

    var badgeEl = $('sprintBadge');
    if (badgeEl) {
      badgeEl.textContent = totalTargetText;
    }

    if (policy.workloadMetrics) {
      WORKLOAD_METRICS = {
        coach: (Array.isArray(policy.workloadMetrics.coach) && policy.workloadMetrics.coach.length)
          ? policy.workloadMetrics.coach : DEFAULT_WORKLOAD_METRICS.coach,
        sales: (Array.isArray(policy.workloadMetrics.sales) && policy.workloadMetrics.sales.length)
          ? policy.workloadMetrics.sales : DEFAULT_WORKLOAD_METRICS.sales
      };
    }

    // 所有统计数据仅来自正式成交 snap.deals（定金实收计入总额；测试单绝不混入）
    var rawDeals = snap.deals || [];
    var salesRows = [];
    var total = 0;
    var today = monthCtx.today;
    var todayCount = 0;
    var todayAmt = 0;
    var uniqueStaffMap = {};
    var avgN = 0;
    var depositCount = 0;

    for (var i = 0; i < rawDeals.length; i++) {
      var dItem = rawDeals[i];
      var amtVal = Number(dItem.amount || 0);
      if (amtVal <= 0) continue;
      salesRows.push(dItem);
      total += amtVal;
      if (String(dItem.deal_date || '').slice(0, 10) === today) {
        todayCount++;
        todayAmt += amtVal;
      }
      if (dItem.staff_name && !uniqueStaffMap[dItem.staff_name]) {
        uniqueStaffMap[dItem.staff_name] = true;
        avgN++;
      }
      if (dItem.dept === '定金') depositCount++;
    }

    window.countUp($('totalSales'), total, fmtExact);
    var pendingLabel = policy.reportPending ? ' · 含待核对快报' : '';
    if ($('totalFoot')) $('totalFoot').textContent = totalTargetText + pendingLabel;
    window.countUp($('todaySales'), todayAmt, fmtExact);
    if ($('todayCount')) $('todayCount').textContent = String(todayCount);
    if ($('todayReportStatus')) $('todayReportStatus').hidden = !policy.reportLive;
    window.countUp($('dealCount'), salesRows.length);

    var pct = hasTotalTarget ? Math.min(100, (total / totalTarget) * 100) : 0;
    if ($('totalPct')) $('totalPct').textContent = hasTotalTarget ? (((total / totalTarget) * 100).toFixed(1) + '%') : '--';
    setRing($('ring'), pct);
    if ($('totalBar')) $('totalBar').style.width = pct.toFixed(1) + '%';
    if ($('gap')) $('gap').textContent = hasTotalTarget ? fmtExact(Math.max(0, totalTarget - total)) : '--';
    var daysLeft = monthCtx.daysLeft;
    if ($('daysLeft')) $('daysLeft').textContent = String(daysLeft);

    var rawStaff = snap.staff || [];
    var realStaff = [];
    var roleOf = {};
    for (var s = 0; s < rawStaff.length; s++) {
      if (!rawStaff[s].is_test) {
        realStaff.push(rawStaff[s]);
        roleOf[rawStaff[s].name] = rawStaff[s].role;
      }
    }

    if ($('avgBase')) $('avgBase').textContent = String(avgN);
    window.countUp($('avgSales'), avgN ? Math.round(total / avgN) : 0);

    // 部门聚合
    var dept = [];
    for (var di = 0; di < DEPT_META.length; di++) {
      var dm = DEPT_META[di];
      var dAmt = 0;
      var dCnt = 0;
      var dToday = 0;
      for (var si = 0; si < salesRows.length; si++) {
        if (salesRows[si].dept === dm.key) {
          var aVal = Number(salesRows[si].amount || 0);
          dAmt += aVal;
          dCnt++;
          if (String(salesRows[si].deal_date || '').slice(0, 10) === today) dToday += aVal;
        }
      }
      var dTarget = targets.byRole[dm.role];
      var hasDeptTarget = dTarget !== null && dTarget > 0;
      var dGap = hasDeptTarget ? Math.max(0, dTarget - dAmt) : null;
      var dPct = hasDeptTarget ? (dAmt / dTarget) * 100 : null;
      dept.push({
        key: dm.key, role: dm.role, cls: dm.cls, label: dm.label, c0: dm.c0, c1: dm.c1,
        amt: dAmt, cnt: dCnt, tgt: dTarget, sprint: dTarget,
        hasTarget: hasDeptTarget,
        p: dPct,
        todayAmt: dToday,
        gap: dGap,
        perDay: hasDeptTarget ? (daysLeft > 0 ? Math.round(dGap / daysLeft) : dGap) : null
      });
    }
    var mD = dept[0];
    var sD = dept[1];
    if ($('dealFoot')) {
      $('dealFoot').textContent = depositCount > 0
        ? ('会籍 ' + mD.cnt + ' 单 · 泳训 ' + sD.cnt + ' 单 · 定金 ' + depositCount + ' 单')
        : ('会籍 ' + mD.cnt + ' 单 · 泳训 ' + sD.cnt + ' 单');
    }

    var heroCards = [];
    for (var hi = 0; hi < dept.length; hi++) {
      var hd = dept[hi];
      var hdBadge = hd.hasTarget ? ('业绩目标 ' + fmtInt(hd.sprint)) : '目标待配置';
      var hdPctRound = hd.hasTarget ? (hd.p.toFixed(0) + '%') : '--';
      var hdPctExact = hd.hasTarget ? (hd.p.toFixed(1) + '%') : '--';
      var hdBarW = hd.hasTarget ? Math.min(100, hd.p) : 0;
      var hdPerDay = hd.hasTarget ? fmtExact(Math.round(hd.perDay)) : '--';
      heroCards.push(
        '<div class="dcard ' + hd.cls + '">' +
        '<div class="dc-top">' +
        '<div class="dc-name">' + hd.key + '</div>' +
        '<div class="dc-badge">' + hdBadge + '</div>' +
        '</div>' +
        '<div class="dc-main">' +
        '<div class="dc-amt"><div class="lab">' + hd.label + '</div><span class="n">' + fmtExact(hd.amt) + '</span><span class="u">元</span></div>' +
        '<div class="ringwrap"><svg viewBox="0 0 100 100">' +
        '<defs><linearGradient id="dg' + hi + '" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="' + hd.c0 + '"/><stop offset="1" stop-color="' + hd.c1 + '"/></linearGradient></defs>' +
        '<circle class="bg" cx="50" cy="50" r="42"/>' +
        '<circle class="fg" id="dring' + hi + '" cx="50" cy="50" r="42" stroke="url(#dg' + hi + ')"/></svg>' +
        '<div class="pv">' + hdPctRound + '</div></div>' +
        '</div>' +
        '<div class="dc-bar"><i style="width:' + hdBarW + '%"></i></div>' +
        '<div class="dc-stats">' +
        '<div><b class="hi">' + hdPctExact + '</b><span>完成率</span></div>' +
        '<div><b class="gd">' + fmtExact(hd.todayAmt) + '</b><span>今日</span></div>' +
        '<div><b>' + hd.cnt + '</b><span>成交单</span></div>' +
        '<div><b>' + hdPerDay + '</b><span>日均需完成</span></div>' +
        '</div></div>'
      );
    }
    var heroHtml = heroCards.join('');
    var hero = $('deptHero');
    if (hero && heroHtml !== lastDeptHeroSig) {
      hero.innerHTML = heroHtml;
      setRing($('dring0'), mD.hasTarget ? mD.p : 0);
      setRing($('dring1'), sD.hasTarget ? sD.p : 0);
      lastDeptHeroSig = heroHtml;
    }

    if ($('dpBarM')) $('dpBarM').style.width = (mD.hasTarget ? Math.min(100, mD.p) : 0).toFixed(1) + '%';
    if ($('dpBarS')) $('dpBarS').style.width = (sD.hasTarget ? Math.min(100, sD.p) : 0).toFixed(1) + '%';
    if ($('dpPctM')) $('dpPctM').textContent = mD.hasTarget ? (mD.p.toFixed(1) + '%') : '--';
    if ($('dpPctS')) $('dpPctS').textContent = sD.hasTarget ? (sD.p.toFixed(1) + '%') : '--';
    if ($('dpGapM')) $('dpGapM').textContent = mD.hasTarget ? ('差 ' + fmtExact(mD.gap)) : '待配置';
    if ($('dpGapS')) $('dpGapS').textContent = sD.hasTarget ? ('差 ' + fmtExact(sD.gap)) : '待配置';

    // 趋势（按 deal_date 累计）
    var byDay = {};
    for (var ti = 0; ti < salesRows.length; ti++) {
      var dk = String(salesRows[ti].deal_date || '').slice(0, 10);
      if (dk) byDay[dk] = (byDay[dk] || 0) + Number(salesRows[ti].amount || 0);
    }
    var days = Object.keys(byDay).sort();
    var run = 0;
    var cum = [];
    var dayLabels = [];
    for (var dy = 0; dy < days.length; dy++) {
      run += byDay[days[dy]];
      cum.push(Math.round(run * 100) / 100);
      dayLabels.push(days[dy].slice(5));
    }
    window.drawTrend(dayLabels, cum);
    if ($('trendNow')) $('trendNow').textContent = days.length + ' 天 · 累计 ¥' + fmtExact(run);

    // 占比（按部门分产品聚合）
    var PAL_M = ['#22d3ee', '#38bdf8', '#818cf8', '#2dd4bf', '#a78bfa'];
    var PAL_S = ['#a78bfa', '#c4b5fd', '#818cf8', '#38bdf8', '#2dd4bf'];
    function mixOf(deptKey) {
      var acc = {};
      for (var x = 0; x < salesRows.length; x++) {
        if (salesRows[x].dept !== deptKey) continue;
        var pk = salesRows[x].product || salesRows[x].card_type || '其他';
        acc[pk] = (acc[pk] || 0) + Number(salesRows[x].amount || 0);
      }
      var keys = Object.keys(acc);
      var out = [];
      for (var y = 0; y < keys.length; y++) {
        out.push({ name: keys[y], value: Math.round(acc[keys[y]]) });
      }
      return out;
    }

    var mixM = mixOf('会籍部');
    var mixS = mixOf('泳训部');
    drawDeptDonut(window.donutM, mixM, PAL_M);
    window.renderMixList('listM', mixM, PAL_M);
    drawDeptDonut(window.donutS, mixS, PAL_S);
    window.renderMixList('listS', mixS, PAL_S);

    // 排行榜
    var rawRank = snap.ranking || [];
    var rank = [];
    for (var ri = 0; ri < rawRank.length; ri++) {
      var rk = rawRank[ri];
      rank.push({
        name: rk.name,
        role: rk.role,
        amt: rk.actual,
        tgt: rk.goal,
        rp: rk.goal > 0 ? (rk.actual / rk.goal) * 100 : null
      });
    }
    window.RANK_ALL = rank;
    RANK_MAX = rank.length && rank[0].amt > 0 ? rank[0].amt : 1;
    RANK_SUM = total;
    window.renderRank();

    // 工作量
    renderWorkload(monthCtx, realStaff, snap.logs || [], snap.meta ? (snap.meta.synced_at || '') : '');

    // 成交流（最新在前，仅展示客户属性，绝不含客户姓名）
    var recent = [];
    for (var ci = 0; ci < salesRows.length; ci++) {
      var rRow = salesRows[ci];
      recent.push({
        idx: ci,
        dept: rRow.dept,
        staff_name: rRow.staff_name,
        product_name: rRow.product || rRow.card_type || '',
        attribute: rRow.attribute || '—',
        amount: Number(rRow.amount || 0),
        deal_date: rRow.deal_date,
        created_at: rRow.deal_date,
        deal_type: 'new',
        is_test: false
      });
    }
    recent.sort(function (a, b) {
      var cmp = String(b.deal_date).localeCompare(String(a.deal_date));
      return cmp !== 0 ? cmp : (b.idx - a.idx);
    });

    window.TK_ALL = recent;
    window.TK_ROLE = roleOf;
    if (tkPage > Math.max(0, Math.ceil(recent.length / TK_PER_PAGE) - 1)) tkPage = 0;
    window.renderTicker();
    window.scheduleFlip();

    // 喜报事件流：首次处理服务端最近窗口事件并建立基线；后续按 seq 去重顺序排队播放
    var tvData = snap.tv || { latest_seq: 0, events: [] };
    var latestSeq = Number(tvData.latest_seq || 0);
    var firstSnapshot = !eventsInitialized;
    var revokedMap = {};
    var revokedList = tvData.revoked_event_ids || [];
    for (var rv = 0; rv < revokedList.length; rv++) revokedMap[revokedList[rv]] = true;
    for (var qi = celebrationQueue.length - 1; qi >= 0; qi--) {
      if (revokedMap[eventKey(celebrationQueue[qi])]) {
        if (!seenEventIds[eventKey(celebrationQueue[qi])]) markEventSeen(celebrationQueue[qi]);
        celebrationQueue.splice(qi, 1);
      }
    }
    if (activeCelebration && revokedMap[activeCelebration.id]) {
      activeCelebration.finish();
    }
    var incoming = Array.isArray(tvData.events) ? tvData.events.slice() : [];
    incoming.sort(function (a, b) { return Number(a.seq) - Number(b.seq); });
    if (firstSnapshot && !incoming.length) {
      // 最近窗口无可见事件时用服务端 latest_seq 建立基线，避免后续增量轮询回放历史旧单。
      lastSeq = Math.max(lastSeq, latestSeq);
    }
    for (var ei = 0; ei < incoming.length; ei++) {
      var evt = incoming[ei];
      var seq = Number(evt.seq || 0);
      if (!seq || seq <= lastSeq) continue;
      lastSeq = seq;
      var dedupeKey = eventKey(evt);
      if (!dedupeKey) continue;
      if (revokedMap[dedupeKey]) {
        if (!seenEventIds[dedupeKey]) markEventSeen(dedupeKey);
        continue;
      }
      if (seenEventIds[dedupeKey] || isEventPending(dedupeKey)) continue;
      evt.queuedAt = Date.now();
      evt.accepted = !isEventExpired(evt);
      celebrationQueue.push(evt);
    }
    if (firstSnapshot) eventsInitialized = true;
    drainCelebrationQueue();
  }

  /* ===== 4 秒轮询同源 BFF 快照（传统 setTimeout + 可选 AbortController 兜底） ===== */
  var pollInFlight = false;

  function fetchJsonWithTimeout(url, timeoutMs, cb) {
    var settled = false;
    var timer = null;

    function done(err, status, body) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cb(err, status, body);
    }

    if (typeof window.fetch === 'function' && typeof window.AbortController === 'function') {
      var controller = typeof window.AbortController === 'function' ? new window.AbortController() : null;
      timer = setTimeout(function () {
        if (controller) {
          try { controller.abort(); } catch (e) {}
        }
        done({ code: 'TIMEOUT', message: '请求超时' }, 0, null);
      }, timeoutMs);

      var opts = {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store'
      };
      if (controller) opts.signal = controller.signal;

      window.fetch(url, opts).then(function (response) {
        if (response.status === 401) {
          done(null, 401, null);
          return;
        }
        return response.text().then(function (text) {
          var parsed = null;
          if (text) {
            try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
          }
          done(null, response.status, parsed);
        }, function (err) { done(err, 0, null); });
      }, function (err) {
        done(err || { code: 'NETWORK', message: '网络异常' }, 0, null);
      });
      return;
    }

    var xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.withCredentials = true;
    xhr.timeout = timeoutMs;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || xhr.status === 0) return;
      var parsed = null;
      if (xhr.responseText) {
        try { parsed = JSON.parse(xhr.responseText); } catch (e) { parsed = null; }
      }
      done(null, xhr.status, parsed);
    };
    xhr.onerror = function () { done({ code: 'NETWORK', message: '网络异常' }, 0, null); };
    xhr.ontimeout = function () { done({ code: 'TIMEOUT', message: '请求超时' }, 0, null); };
    xhr.send();
  }

  function schedulePoll(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(refresh, delay);
  }

  function retryPoll(message) {
    consecutiveTransientErrors++;
    showDiag(message);
    schedulePoll(Math.min(12000, POLL_RETRY_MS * Math.pow(2, consecutiveTransientErrors - 1)));
  }

  function refresh() {
    if (leaving || pollInFlight || redirectedToPair) return;
    clearTimeout(pollTimer);
    pollTimer = 0;
    pollInFlight = true;
    pollCount++;
    var started = Date.now();
    var url = API_BASE + '/snapshot?afterSeq=' + encodeURIComponent(String(lastSeq));
    if (!eventsInitialized) url += '&initial=1';

    fetchJsonWithTimeout(url, SNAPSHOT_TIMEOUT_MS, function (err, status, body) {
      pollInFlight = false;
      trace('snapshot', started, err ? (err.code === 'TIMEOUT' ? 'timeout' : 'network') : status);
      if (navigator.onLine === false) { retryPoll('设备已离线，等待恢复…'); return; }
      if (leaving || redirectedToPair) return;
      if (err) {
        var isTimeout = err.code === 'TIMEOUT' || err.name === 'AbortError';
        retryPoll(isTimeout ? '数据接口请求超时，正在自动重连…' : '网络连接异常，正在自动重连…');
        return;
      }
      if (status === 401) {
        redirectedToPair = true;
        window.location.replace(TV_PAIR_URL);
        return;
      }
      if (status < 200 || status >= 300) {
        var category = status === 504 ? '上游超时' : status === 403 ? '访问受限' :
          status === 429 ? '请求限流' : status >= 500 ? '数据服务异常' : '请求异常';
        retryPoll(category + '（HTTP ' + status + '），正在自动重试…');
        return;
      }
      if (!body || body.success !== true || !body.data || !body.data.tv || !Array.isArray(body.data.tv.events)) {
        retryPoll('数据响应格式异常（HTTP ' + status + '），正在自动重试…');
        return;
      }
      try {
        applySnapshot(body.data);
        lastSuccessAt = Date.now();
        consecutiveTransientErrors = 0;
        clearDiag();
        if (!celebrationPlaying) {
          try { getBgmAudio(nextPrewarmIdx); } catch (e) {}
        }
        schedulePoll(POLL_INTERVAL_MS);
      } catch (renderErr) {
        var msg = renderErr && renderErr.message ? String(renderErr.message) : '页面渲染异常';
        retryPoll('渲染异常：' + msg);
      }
    });
  }

  window.addEventListener('offline', function () { showDiag('设备已离线，等待恢复…'); });
  window.addEventListener('online', refresh);
  bindFilter('wlFilter', function (d) {
    wlFilter = d;
    wlPageIdx = 0;
    window.renderWlRank(true);
  });

  // 暴露给 dual-skin.js / countdown-motion.js 的公共函数
  window.escHtml = escHtml;
  window.fmtInt = fmtInt;
  window.isTestStaff = isTestStaff;
  window.formatDealTime = formatDealTime;
  window.setCnt = setCnt;
  window.marquee = marquee;
  window.renderRank = renderRank;
  window.renderWlRank = renderWlRank;
  window.renderTicker = renderTicker;
  window.scheduleFlip = scheduleFlip;
  window.drawTrend = drawTrend;
  window.renderMixList = renderMixList;
  window.countUp = countUp;

  window.TV_DASHBOARD = {
    refresh: refresh,
    fitStage: fitStage,
    getLastSeq: function () { return lastSeq; },
    diagnostics: function () { return historyLog.slice(); },
    getPollCount: function () { return pollCount; },
    getLastSuccessAt: function () { return lastSuccessAt; },
    getDiagMessage: function () { return lastDiagMessage; },
    isAudioUnlocked: function () { return audioUnlocked; },
    isAudioBlocked: function () { return audioBlocked; },
    getCurrentTrack: function () { return currentBgmIdx >= 0 && BGM_LIST[currentBgmIdx] ? BGM_LIST[currentBgmIdx].name : null; },
    triggerLocalTestCelebration: triggerLocalTestCelebration
  };

  getBgmAudio(0);
  refresh();
})();
