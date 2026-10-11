/* 倒计时 / 数值更新的视觉演示，不修改当前截止时间与经营计算。 */
(() => {
  const originalCountUp = countUp;
  countUp = function(el,to,duration) {
    if (Number(el.dataset.v || 0) !== to) {
      const card = el.closest('.kpi');
      if (card) {
        card.classList.remove('data-updating');
        void card.offsetWidth;
        card.classList.add('data-updating');
        setTimeout(() => card.classList.remove('data-updating'),1150);
      }
    }
    return originalCountUp(el,to,duration);
  };
  ['cdD','cdH','cdM','cdS'].forEach(id => {
    const el = document.getElementById(id);
    let value = el.textContent;
    new MutationObserver(() => {
      if (value === el.textContent) return;
      value = el.textContent;
      el.classList.remove('digit-turn');
      void el.offsetWidth;
      el.classList.add('digit-turn');
    }).observe(el,{childList:true,characterData:true,subtree:true});
  });
})();
