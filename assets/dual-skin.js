/* 双皮肤正式逻辑：共用经营 DOM、数据和成交庆祝，每 15 分钟交替。 */
(() => {
  const theme = document.getElementById('modernTheme');
  const pop = document.getElementById('pop');
  const ROTATION_MS = 15 * 60 * 1000;
  const STORAGE_KEY = 'huoshui-dashboard-skin-15m';
  let skin = 'legacy', auto = true, nextRotation = Date.now() + ROTATION_MS;
  const layout = document.querySelector('.layout');
  const header = document.querySelector('header');
  const brand = header.querySelector('.brand');
  const clock = header.querySelector('.clock');
  const kpis = layout.querySelector('.kpis');
  const primary = kpis.querySelector('.kpi.big');
  const countdown = document.getElementById('countdown');
  const sections = [...layout.querySelectorAll(':scope > section')];
  const rankPair = sections[4].querySelector('.rank-2col');
  const [membershipRank, swimRank] = rankPair.querySelectorAll('.rank-col');
  membershipRank.classList.add('ref-rank-membership');
  swimRank.classList.add('ref-rank-swim');
  [sections[1],sections[2],sections[3],sections[5],sections[6]].forEach((el,i) =>
    el.classList.add(['ref-dept','ref-mix','ref-ticker','ref-work-brief','ref-work-rank'][i]));
  const top = document.createElement('div');
  top.className = 'ref-top';
  const hero = document.createElement('section');
  hero.className = 'ref-hero panel';
  hero.innerHTML = '<h3>全馆总业绩（元） <span class="en">TOTAL SALES</span></h3>';
  const workloadHub = document.createElement('section');
  workloadHub.className = 'panel ref-work-hub';
  const rightColumn = document.createElement('div');
  rightColumn.className = 'ref-right-column';
  const slogan = document.createElement('div');
  slogan.className = 'ref-slogan';
  slogan.textContent = '健 康 生 活 · 从 2 8 度 开 始';
  header.insertBefore(slogan,brand);
  const originalRenderRank = renderRank;
  renderRank = function() {
    const desired = 82 + Math.max(1,RANK_ALL.filter(r => r.role === 'sales').length) * 33;
    const available = layout.clientHeight - top.offsetHeight - 10;
    layout.style.setProperty('--sales-rank-height', Math.min(desired,Math.max(114,available * .48)) + 'px');
    originalRenderRank();
  };
  const originalDrawTrend = drawTrend;
  const originalRenderTicker = renderTicker;
  const originalScheduleFlip = scheduleFlip;
  const originalRenderMixList = renderMixList;
  const mixData = new Map();
  function wrapMixScroll(box) {
    if (box.querySelector('.mix-list-in')) return;
    const source = box.innerHTML;
    const inner = document.createElement('div');
    inner.className = 'mix-list-in';
    inner.innerHTML = source;
    box.replaceChildren(inner);
    const need = inner.scrollHeight;
    if (need <= box.clientHeight + 2) return;
    inner.innerHTML = source + source;
    inner.style.animation = `marquee ${Math.max(18,need/13)}s linear infinite`;
  }
  function referenceTicker() {
    setCnt('tkCnt',TK_ALL.length,TK_ALL.length,'单');
    document.getElementById('tkDots').textContent = TK_ALL.length ? '连续滚动' : '';
    const html = '<div class="ref-deal-head"><span>时间</span><span>部门</span><span>姓名</span><span>项目</span><span>客户</span><span>金额（元）</span></div><div class="scrollbox ref-deal-scroll" id="dealScroll"><div class="scrollbox-in">' +
      (TK_ALL.length ? TK_ALL.map(r => {
        const t = new Date(r.created_at),p=x=>String(x).padStart(2,'0');
        const dt=`${p(t.getMonth()+1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
        const role=TK_ROLE[r.staff_name]||'sales';
        return `<div class="ref-deal-row ${role==='coach'?'s':'m'}${isTestStaff(r)?' tstc':''}" title="${escHtml(r.product_name||'')}">
          <span class="tm">${dt}</span><span class="dept">${role==='coach'?'泳训':'会籍'}</span>
          <span class="who">${isTestStaff(r)?'<i class="test">测</i>':''}${escHtml(r.staff_name||'未署名')}</span>
          <span class="what">${escHtml(r.product_name||'')}${r.deal_type==='renewal'?'（续费）':''}</span>
          <span class="cust">${escHtml(r.customer_name||'—')}</span><span class="amt">${fmtInt(r.amount)}</span>
        </div>`;
      }).join('') : '<div class="muted-empty">还没有成交，第一单马上来！</div>') + '</div></div>';
    const el = document.getElementById('ticker');
    if (el.dataset.refSig === html) return;
    el.dataset.refSig = html;
    el.innerHTML = html;
    el.classList.remove('pageflip');
    marquee('dealScroll');
  }
  renderTicker = function() { return skin === 'modern' ? referenceTicker() : originalRenderTicker(); };
  scheduleFlip = function() {
    if (skin === 'modern') {
      clearInterval(tkTimer);
      tkTimer = 0;
    } else {
      originalScheduleFlip();
    }
  };
  renderMixList = function(id,items,colors) {
    const box = document.getElementById(id);
    const signature = JSON.stringify([items.map(item => [item.name,item.value]),colors]);
    mixData.set(id,{items,colors});
    if (skin === 'modern' && box.dataset.mixSig === signature && box.querySelector('.mix-list-in')) return;
    originalRenderMixList(id,items,colors);
    box.dataset.mixSig = signature;
    if (skin === 'modern') wrapMixScroll(box);
  };
  ['listM','listS'].forEach(id => {
    const box = document.getElementById(id);
    new MutationObserver(() => {
      if (skin === 'modern' && box.querySelector(':scope > .mix-li')) wrapMixScroll(box);
    }).observe(box,{childList:true});
  });
  function updateLabels() {
    document.getElementById('skinToggle').textContent = skin === 'modern' ? '当前：新版' : '当前：经典版';
  }
  function chartStyle() {
    if (!trend.getOption()?.xAxis?.length) return;
    trend.setOption({grid:{top:skin === 'modern' ? 3 : 6,bottom:skin === 'modern' ? 14 : 0},xAxis:{axisLabel:{fontSize:skin === 'modern' ? 10 : 9,margin:skin === 'modern' ? 5 : 6}}});
  }
  function scrollProgress(id) {
    const inner = document.getElementById(id).firstElementChild;
    const animation = inner?.getAnimations().find(item => item.animationName === 'marquee');
    const duration = animation?.effect?.getComputedTiming().duration;
    return typeof duration === 'number' && duration > 0
      ? ((animation.currentTime || 0) % duration) / duration : 0;
  }
  function restoreScrollProgress(id, progress) {
    const inner = document.getElementById(id).firstElementChild;
    if (inner) void inner.offsetWidth;
    const animation = inner?.getAnimations().find(item => item.animationName === 'marquee');
    const duration = animation?.effect?.getComputedTiming().duration;
    if (animation && typeof duration === 'number' && duration > 0) animation.currentTime = progress * duration;
  }
  drawTrend = function(labels,data) { originalDrawTrend(labels,data); chartStyle(); };
  function arrange(next) {
    if (next === 'modern') {
      layout.prepend(top,hero);
      top.append(kpis);
      header.insertBefore(countdown,clock);
      hero.append(primary);
      layout.append(rightColumn);
      rightColumn.append(swimRank,workloadHub);
      workloadHub.append(sections[5],sections[6]);
    } else {
      kpis.prepend(primary);
      layout.prepend(kpis);
      header.insertBefore(countdown,clock);
      rankPair.append(swimRank);
      sections[7].before(sections[5],sections[6]);
      workloadHub.remove();
      rightColumn.remove();
      top.remove();
      hero.remove();
    }
  }
  function setSkin(next) {
    if (pop.classList.contains('show') && next !== skin) return;
    const scrollers = ['rankScrollM','rankScrollS','wlScroll'];
    const scrollPositions = scrollers.map(scrollProgress);
    const mixIds = ['listM','listS'];
    const mixPositions = mixIds.map(scrollProgress);
    arrange(next);
    skin = next;
    document.body.dataset.skin = next;
    theme.disabled = next === 'legacy';
    document.getElementById('ticker').removeAttribute('data-sig');
    document.getElementById('ticker').removeAttribute('data-ref-sig');
    renderTicker();
    scheduleFlip();
    try { localStorage.setItem(STORAGE_KEY,JSON.stringify({skin,nextRotation})); } catch (_) {}
    window.DASHBOARD_SHADERS?.onSkin(next);
    requestAnimationFrame(() => {
      scrollers.forEach(id => delete document.getElementById(id).dataset.sig);
      renderRank();
      renderWlRank();
      scrollers.forEach((id,i) => restoreScrollProgress(id,scrollPositions[i]));
      mixIds.forEach((id,i) => {
        const cached = mixData.get(id);
        if (!cached) { if (next === 'modern') wrapMixScroll(document.getElementById(id)); return; }
        renderMixList(id,cached.items,cached.colors);
        restoreScrollProgress(id,mixPositions[i]);
      });
      [trend,donutM,donutS].forEach(inst => inst.resize());
      chartStyle();
      updateLabels();
    });
  }
  let resizeFrame;
  new ResizeObserver(() => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      if (skin !== 'modern') return;
      const progress = document.getElementById('dealScroll') ? scrollProgress('dealScroll') : 0;
      delete document.getElementById('ticker').dataset.refSig;
      renderTicker();
      restoreScrollProgress('dealScroll',progress);
      ['rankScrollM','rankScrollS'].forEach(id => delete document.getElementById(id).dataset.sig);
      renderRank();
    });
  }).observe(layout);
  document.getElementById('skinToggle').onclick = () => {
    if (pop.classList.contains('show')) return;
    nextRotation = Date.now() + ROTATION_MS;
    setSkin(skin === 'modern' ? 'legacy' : 'modern');
  };
  setInterval(() => {
    if (!auto || document.hidden || pop.classList.contains('show')) return;
    if (Date.now() >= nextRotation) { nextRotation = Date.now() + ROTATION_MS; setSkin(skin === 'modern' ? 'legacy' : 'modern'); }
  },1000);
  window.DASHBOARD_SKINS = {setSkin, getSkin: () => skin, toggle: () => document.getElementById('skinToggle').click(), getNextRotation: () => nextRotation};
  let saved;
  try { saved=JSON.parse(localStorage.getItem(STORAGE_KEY)||'null'); } catch (_) {}
  if (saved && ['legacy','modern'].includes(saved.skin) && Number.isFinite(saved.nextRotation)) {
    const elapsed=Math.max(0,Math.floor((Date.now()-saved.nextRotation)/ROTATION_MS)+1);
    nextRotation=saved.nextRotation+elapsed*ROTATION_MS;
    setSkin(elapsed%2 ? (saved.skin==='modern'?'legacy':'modern') : saved.skin);
  } else setSkin('modern');
})();
