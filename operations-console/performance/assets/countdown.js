/* 业绩看板四端共享倒计时模块（严格基于 Asia/Shanghai UTC+8，总监与经理目录字节一致） */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.performanceCountdown = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  const BJ_OFFSET_MS = 8 * 3600 * 1000;
  const DAY_MS = 86400000;
  const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const DEFAULT_PERIODS = {
    month: { start: '2026-12-01', end: '2027-01-01' },
    year: { start: '2027-01-01', end: '2028-01-01' },
  };

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  /** 将 YYYY-MM-DD 按北京时间（UTC+8）零点转为 UTC 毫秒时间戳 */
  function parseBeijingMidnight(dateKey) {
    const [year, month, day] = dateKey.split('-').map(Number);
    return Date.UTC(year, month - 1, day) - BJ_OFFSET_MS;
  }

  /** 将 UTC 毫秒时间戳转为北京时间日历日期 YYYY-MM-DD（不依赖宿主时区） */
  function toBeijingDateKey(ms) {
    return new Date(ms + BJ_OFFSET_MS).toISOString().slice(0, 10);
  }

  /** 对 YYYY-MM-DD 做纯公历天数偏移 */
  function shiftDateKey(dateKey, days) {
    const [year, month, day] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day) + days * DAY_MS).toISOString().slice(0, 10);
  }

  function resolvePeriod(view, period) {
    const fallback = DEFAULT_PERIODS[view] || DEFAULT_PERIODS.month;
    const start = period && DATE_KEY_RE.test(period.start) ? period.start : fallback.start;
    const end = period && DATE_KEY_RE.test(period.end) ? period.end : fallback.end;
    return { start, end };
  }

  /**
   * 纯函数：计算倒计时状态（文案、截止时刻、剩余天时分秒、三档紧迫类名）。
   * 仅基于 Asia/Shanghai (UTC+8)，绝不依赖客户端系统本地时区。
   */
  function computeCountdownState(nowMs, context) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const ctx = context || {};
    const view = ctx.view === 'year' ? 'year' : 'month';
    const range = ctx.range === 'week' ? 'week' : ctx.range === 'yesterday' ? 'yesterday' : 'month';
    const period = resolvePeriod(view, ctx.period);
    const startMs = parseBeijingMidnight(period.start);
    const endMs = parseBeijingMidnight(period.end);

    let label = '距本月收官';
    let targetMs = endMs;

    if (view === 'year') {
      const yearLabel = period.start.slice(0, 4);
      if (now < startMs) {
        label = `距 ${yearLabel} 开局`;
        targetMs = startMs;
      } else if (now < endMs) {
        label = '距全年收官';
        targetMs = endMs;
      } else {
        label = '本年已收官';
        targetMs = endMs;
      }
    } else if (range === 'week') {
      // 与四端 rangeBounds 口径一致：周一至周日为一周，若超出当期 period.end 则截断至 period.end
      const todayKey = toBeijingDateKey(now);
      const baseKey = todayKey < period.start ? period.start : todayKey;
      const dow = (new Date(baseKey + 'T00:00:00Z').getUTCDay() + 6) % 7;
      const nextMondayKey = shiftDateKey(baseKey, 7 - dow);
      const weekEndKey = nextMondayKey > period.end ? period.end : nextMondayKey;
      targetMs = parseBeijingMidnight(weekEndKey);
      label = now >= targetMs ? '本周已收官' : '距本周收官';
    } else {
      targetMs = endMs;
      label = now >= targetMs ? '本月已收官' : '距本月收官';
    }

    const remainingMs = Math.max(0, targetMs - now);
    const expired = remainingMs <= 0;
    const totalSeconds = Math.floor(remainingMs / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const urgency = days <= 3 ? 'u-critical' : days <= 7 ? 'u-urgent' : 'u-normal';

    return {
      label,
      targetMs,
      remainingMs,
      days,
      hours,
      minutes,
      seconds,
      daysText: String(days),
      hoursText: pad2(hours),
      minutesText: pad2(minutes),
      secondsText: pad2(seconds),
      urgency,
      expired,
    };
  }

  let activeController = null;

  function prefersReducedMotion() {
    return typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function triggerDigitTurn(el) {
    if (!el || prefersReducedMotion()) return;
    el.classList.remove('digit-turn');
    void el.offsetWidth;
    el.classList.add('digit-turn');
  }

  function mount(el, initialContext) {
    const rootEl = el || (typeof document !== 'undefined' ? document.getElementById('countdown') : null);
    if (!rootEl) return null;

    if (activeController && activeController.el === rootEl) {
      activeController.destroy();
    }

    const labelEl = rootEl.querySelector('#cdLabel');
    const dayEl = rootEl.querySelector('#cdD');
    const hourEl = rootEl.querySelector('#cdH');
    const minEl = rootEl.querySelector('#cdM');
    const secEl = rootEl.querySelector('#cdS');

    let context = {
      view: 'month',
      range: 'month',
      period: DEFAULT_PERIODS.month,
      ...(initialContext || {}),
    };
    let prev = null;
    let timer = null;

    function applyDigit(node, value, prevValue) {
      if (!node) return;
      if (node.textContent !== value) {
        node.textContent = value;
      }
      if (prevValue !== null && prevValue !== value) {
        triggerDigitTurn(node);
      }
    }

    function render(nowMs) {
      const state = computeCountdownState(nowMs, context);
      if (labelEl && labelEl.textContent !== state.label) {
        labelEl.textContent = state.label;
      }
      applyDigit(dayEl, state.daysText, prev ? prev.daysText : null);
      applyDigit(hourEl, state.hoursText, prev ? prev.hoursText : null);
      applyDigit(minEl, state.minutesText, prev ? prev.minutesText : null);
      applyDigit(secEl, state.secondsText, prev ? prev.secondsText : null);

      rootEl.classList.toggle('u-normal', state.urgency === 'u-normal');
      rootEl.classList.toggle('u-urgent', state.urgency === 'u-urgent');
      rootEl.classList.toggle('u-critical', state.urgency === 'u-critical');
      rootEl.dataset.urgency = state.urgency;
      rootEl.dataset.expired = state.expired ? 'true' : 'false';

      prev = {
        daysText: state.daysText,
        hoursText: state.hoursText,
        minutesText: state.minutesText,
        secondsText: state.secondsText,
      };
      return state;
    }

    function onVisibilityChange() {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        render(Date.now());
      }
    }

    render(Date.now());
    timer = setInterval(() => render(Date.now()), 1000);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const controller = {
      el: rootEl,
      updateContext(nextContext) {
        if (!nextContext) return render(Date.now());
        const nextView = nextContext.view || context.view;
        context = {
          ...context,
          ...nextContext,
          period: nextContext.period || DEFAULT_PERIODS[nextView] || context.period,
        };
        return render(Date.now());
      },
      refresh() {
        return render(Date.now());
      },
      destroy() {
        if (timer != null) {
          clearInterval(timer);
          timer = null;
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
        if (activeController === controller) {
          activeController = null;
        }
      },
    };

    activeController = controller;
    return controller;
  }

  function updateContext(nextContext) {
    return activeController ? activeController.updateContext(nextContext) : null;
  }

  return {
    DEFAULT_PERIODS,
    parseBeijingMidnight,
    toBeijingDateKey,
    shiftDateKey,
    computeCountdownState,
    mount,
    updateContext,
  };
});
