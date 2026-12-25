/* 电视固定使用新版布局（严格 ES5，兼容 Chrome 55+ Android TV 浏览器）。 */
(function () {
  'use strict';

  var theme = document.getElementById('modernTheme');
  var layout = document.querySelector('.layout');
  var header = document.querySelector('header');
  if (!theme || !layout || !header) return;

  var brand = header.querySelector('.brand');
  var clock = header.querySelector('.clock');
  var kpis = layout.querySelector('.kpis');
  var primary = kpis ? kpis.querySelector('.kpi.big') : null;
  var countdown = document.getElementById('countdown');

  var sections = [];
  for (var i = 0; i < layout.children.length; i++) {
    if (layout.children[i].tagName === 'SECTION') {
      sections.push(layout.children[i]);
    }
  }
  if (sections.length < 8) return;

  var rankPair = sections[4].querySelector('.rank-2col');
  var rankCols = rankPair ? rankPair.querySelectorAll('.rank-col') : [];
  var membershipRank = rankCols[0];
  var swimRank = rankCols[1];
  if (!membershipRank || !swimRank) return;

  membershipRank.classList.add('ref-rank-membership');
  swimRank.classList.add('ref-rank-swim');

  var refPairs = [
    [sections[1], 'ref-dept'],
    [sections[2], 'ref-mix'],
    [sections[3], 'ref-ticker'],
    [sections[5], 'ref-work-brief'],
    [sections[6], 'ref-work-rank']
  ];
  for (var rIdx = 0; rIdx < refPairs.length; rIdx++) {
    refPairs[rIdx][0].classList.add(refPairs[rIdx][1]);
  }

  var top = document.createElement('div');
  top.className = 'ref-top';
  var hero = document.createElement('section');
  hero.className = 'ref-hero panel';
  hero.innerHTML = '<h3>全馆总业绩（元） <span class="en">TOTAL SALES</span></h3>';
  var workloadHub = document.createElement('section');
  workloadHub.className = 'panel ref-work-hub';
  var rightColumn = document.createElement('div');
  rightColumn.className = 'ref-right-column';
  var slogan = document.createElement('div');
  slogan.className = 'ref-slogan';
  slogan.textContent = '健 康 生 活 · 从 2 8 度 开 始';
  if (brand) header.insertBefore(slogan, brand);

  function getRemScale() {
    try {
      var fs = parseFloat(window.getComputedStyle(document.documentElement).fontSize);
      if (fs && isFinite(fs) && fs > 0) return fs / 16;
    } catch (e) {}
    return 1;
  }

  var originalRenderRank = window.renderRank;
  window.renderRank = function () {
    var list = window.RANK_ALL || [];
    var salesCount = 0;
    for (var j = 0; j < list.length; j++) {
      if (list[j].role === 'sales') salesCount++;
    }
    var rs = getRemScale();
    var desired = (82 + Math.max(1, salesCount) * 33) * rs;
    var available = layout.clientHeight - top.offsetHeight - 10 * rs;
    layout.style.setProperty('--sales-rank-height', Math.round(Math.min(desired, Math.max(114 * rs, available * 0.48))) + 'px');
    if (typeof originalRenderRank === 'function') originalRenderRank();
  };

  var originalDrawTrend = window.drawTrend;
  var originalRenderMixList = window.renderMixList;
  var mixData = {};

  function wrapMixScroll(box) {
    if (!box || box.querySelector('.mix-list-in')) return;
    var source = box.innerHTML;
    var inner = document.createElement('div');
    inner.className = 'mix-list-in';
    inner.innerHTML = source;
    box.innerHTML = '';
    box.appendChild(inner);
    var need = inner.scrollHeight;
    if (need <= box.clientHeight + 2) return;
    inner.innerHTML = source + source;
    var rs = getRemScale();
    inner.style.animation = 'marquee ' + Math.max(18, need / (13 * rs)) + 's linear infinite';
  }

  function referenceTicker() {
    var all = window.TK_ALL || [];
    var roles = window.TK_ROLE || {};
    if (typeof window.setCnt === 'function') window.setCnt('tkCnt', all.length, all.length, '单');
    var dots = document.getElementById('tkDots');
    if (dots) dots.textContent = all.length ? '连续滚动' : '';

    var rowsHtml = '';
    if (all.length) {
      var parts = [];
      for (var k = 0; k < all.length; k++) {
        var r = all[k];
        var dt = window.formatDealTime(r.created_at || r.deal_date);
        var role = r.dept === '泳训部' ? 'coach' : (r.dept === '会籍部' ? 'sales' : (roles[r.staff_name] || 'sales'));
        var deptLabel = r.dept === '定金' ? '定金' : (role === 'coach' ? '泳训' : '会籍');
        var testFlag = window.isTestStaff(r);
        parts.push(
          '<div class="ref-deal-row ' + (role === 'coach' ? 's' : 'm') + (testFlag ? ' tstc' : '') + '" title="' + window.escHtml(r.product_name || '') + '">' +
          '<span class="tm">' + window.escHtml(dt) + '</span><span class="dept">' + deptLabel + '</span>' +
          '<span class="who">' + (testFlag ? '<i class="test">测</i>' : '') + window.escHtml(r.staff_name || '未署名') + '</span>' +
          '<span class="what">' + window.escHtml(r.product_name || '') + (r.deal_type === 'renewal' ? '（续费）' : '') + '</span>' +
          '<span class="cust">' + window.escHtml(r.attribute || '—') + '</span><span class="amt">' + window.fmtInt(r.amount) + '</span>' +
          '</div>'
        );
      }
      rowsHtml = parts.join('');
    } else {
      rowsHtml = '<div class="muted-empty">还没有成交，第一单马上来！</div>';
    }

    var html = '<div class="ref-deal-head"><span>时间</span><span>部门</span><span>员工</span><span>项目</span><span>属性</span><span>金额（元）</span></div>' +
      '<div class="scrollbox ref-deal-scroll" id="dealScroll"><div class="scrollbox-in">' + rowsHtml + '</div></div>';
    var el = document.getElementById('ticker');
    if (!el || el.getAttribute('data-ref-sig') === html) return;
    el.setAttribute('data-ref-sig', html);
    el.innerHTML = html;
    el.classList.remove('pageflip');
    if (typeof window.marquee === 'function') window.marquee('dealScroll');
  }

  window.renderTicker = referenceTicker;

  window.scheduleFlip = function () {
    clearInterval(window.tkTimer);
    window.tkTimer = 0;
  };

  window.renderMixList = function (id, items, colors) {
    var box = document.getElementById(id);
    if (!box) return;
    var pairList = [];
    for (var m = 0; m < items.length; m++) {
      pairList.push([items[m].name, items[m].value]);
    }
    var signature = JSON.stringify([pairList, colors]);
    mixData[id] = { items: items, colors: colors };
    if (box.getAttribute('data-mix-sig') === signature) {
      if (box.querySelector('.mix-list-in')) return;
    }
    originalRenderMixList(id, items, colors);
    box.setAttribute('data-mix-sig', signature);
    wrapMixScroll(box);
  };

  if (typeof window.MutationObserver === 'function') {
    var mixIdsWatch = ['listM', 'listS'];
    for (var w = 0; w < mixIdsWatch.length; w++) {
      (function (id) {
        var box = document.getElementById(id);
        if (!box) return;
        new window.MutationObserver(function () {
          if (box.firstElementChild && box.firstElementChild.classList.contains('mix-li')) {
            wrapMixScroll(box);
          }
        }).observe(box, { childList: true });
      })(mixIdsWatch[w]);
    }
  }

  function chartStyle() {
    if (!window.trend) return;
    try {
      var opt = window.trend.getOption();
      if (!opt || !opt.xAxis || !opt.xAxis.length) return;
      window.trend.setOption({
        grid: { top: 4, bottom: Math.max(8, Math.round(9 * getRemScale())) + 7 },
        xAxis: { axisLabel: { fontSize: 10, margin: 5 } }
      });
    } catch (e) {}
  }

  function findMarqueeAnimation(inner) {
    if (!inner || typeof inner.getAnimations !== 'function') return null;
    try {
      var anims = inner.getAnimations();
      for (var a = 0; a < anims.length; a++) {
        if (anims[a] && anims[a].animationName === 'marquee') return anims[a];
      }
    } catch (e) {}
    return null;
  }

  function scrollProgress(id) {
    var box = document.getElementById(id);
    var inner = box ? box.firstElementChild : null;
    var animation = findMarqueeAnimation(inner);
    var timing = animation && animation.effect && typeof animation.effect.getComputedTiming === 'function'
      ? animation.effect.getComputedTiming()
      : null;
    var duration = timing ? timing.duration : 0;
    return typeof duration === 'number' && duration > 0
      ? ((animation.currentTime || 0) % duration) / duration
      : 0;
  }

  function restoreScrollProgress(id, progress) {
    var box = document.getElementById(id);
    var inner = box ? box.firstElementChild : null;
    if (inner) void inner.offsetWidth;
    var animation = findMarqueeAnimation(inner);
    var timing = animation && animation.effect && typeof animation.effect.getComputedTiming === 'function'
      ? animation.effect.getComputedTiming()
      : null;
    var duration = timing ? timing.duration : 0;
    if (animation && typeof duration === 'number' && duration > 0) {
      animation.currentTime = progress * duration;
    }
  }

  window.drawTrend = function (labels, data) {
    if (typeof originalDrawTrend === 'function') originalDrawTrend(labels, data);
    chartStyle();
  };

  function initializeModernLayout() {
    var scrollers = ['rankScrollM', 'rankScrollS', 'wlScroll'];
    var mixIds = ['listM', 'listS'];

    layout.insertBefore(top, layout.firstChild);
    layout.insertBefore(hero, top.nextSibling);
    if (kpis) top.appendChild(kpis);
    if (countdown && clock) header.insertBefore(countdown, clock);
    if (primary) hero.appendChild(primary);
    layout.appendChild(rightColumn);
    rightColumn.appendChild(swimRank);
    rightColumn.appendChild(workloadHub);
    workloadHub.appendChild(sections[5]);
    workloadHub.appendChild(sections[6]);
    document.body.setAttribute('data-skin', 'modern');
    theme.disabled = false;

    var tickerEl = document.getElementById('ticker');
    if (tickerEl) {
      tickerEl.removeAttribute('data-sig');
      tickerEl.removeAttribute('data-ref-sig');
    }
    window.renderTicker();
    window.scheduleFlip();

    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    raf(function () {
      for (var i2 = 0; i2 < scrollers.length; i2++) {
        var el = document.getElementById(scrollers[i2]);
        if (el) el.removeAttribute('data-sig');
      }
      window.renderRank();
      if (typeof window.renderWlRank === 'function') window.renderWlRank();
      for (var i = 0; i < mixIds.length; i++) {
        var id = mixIds[i];
        var cached = mixData[id];
        if (cached) {
          window.renderMixList(id, cached.items, cached.colors);
        } else {
          wrapMixScroll(document.getElementById(id));
        }
      }
      var charts = [window.trend, window.donutM, window.donutS];
      for (var c = 0; c < charts.length; c++) {
        if (charts[c] && typeof charts[c].resize === 'function') {
          try { charts[c].resize(); } catch (e) {}
        }
      }
      chartStyle();
    });
  }

  var resizeFrame = 0;
  var lastLayoutW = 0;
  var lastLayoutH = 0;
  function handleLayoutResize() {
    var cw = layout.clientWidth || 0;
    var ch = layout.clientHeight || 0;
    if (cw === lastLayoutW && ch === lastLayoutH) return;
    lastLayoutW = cw;
    lastLayoutH = ch;
    if (window.cancelAnimationFrame && resizeFrame) window.cancelAnimationFrame(resizeFrame);
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    resizeFrame = raf(function () {
      var progress = document.getElementById('dealScroll') ? scrollProgress('dealScroll') : 0;
      var tickerEl = document.getElementById('ticker');
      if (tickerEl) tickerEl.removeAttribute('data-ref-sig');
      window.renderTicker();
      restoreScrollProgress('dealScroll', progress);
      var rIds = ['rankScrollM', 'rankScrollS'];
      for (var j = 0; j < rIds.length; j++) {
        var box = document.getElementById(rIds[j]);
        if (box) box.removeAttribute('data-sig');
      }
      window.renderRank();
    });
  }

  if (typeof window.ResizeObserver === 'function') {
    new window.ResizeObserver(handleLayoutResize).observe(layout);
  } else {
    window.addEventListener('resize', handleLayoutResize);
  }

  window.DASHBOARD_SKINS = {
    getSkin: function () { return 'modern'; }
  };

  initializeModernLayout();
})();
