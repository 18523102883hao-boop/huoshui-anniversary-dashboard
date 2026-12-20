/* 倒计时 / 数值更新的视觉演示（严格 ES5，兼容 Chrome 55+ Android TV 浏览器），不修改当前截止时间与经营计算。 */
(function () {
  'use strict';

  function findClosestKpi(el) {
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.classList && cur.classList.contains('kpi')) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  if (typeof window.countUp === 'function') {
    var originalCountUp = window.countUp;
    window.countUp = function (el, to, format) {
      try {
        if (el && Number(el.getAttribute('data-v') || 0) !== to) {
          var card = findClosestKpi(el);
          if (card) {
            card.classList.remove('data-updating');
            void card.offsetWidth;
            card.classList.add('data-updating');
            setTimeout(function () { card.classList.remove('data-updating'); }, 1150);
          }
        }
      } catch (e) {}
      return originalCountUp(el, to, format);
    };
  }

  if (typeof window.MutationObserver === 'function') {
    var ids = ['cdD', 'cdH', 'cdM', 'cdS'];
    for (var i = 0; i < ids.length; i++) {
      (function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        var value = el.textContent;
        new window.MutationObserver(function () {
          if (value === el.textContent) return;
          value = el.textContent;
          el.classList.remove('digit-turn');
          void el.offsetWidth;
          el.classList.add('digit-turn');
        }).observe(el, { childList: true, characterData: true, subtree: true });
      })(ids[i]);
    }
  }
})();
