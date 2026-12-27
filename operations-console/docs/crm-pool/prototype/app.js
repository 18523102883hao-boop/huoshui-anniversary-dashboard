/* 28度活水 · 企微员工客户跟进隔离原型（纯前端内存状态 + 合成数据，不连接任何后端、不发起真实外呼/网络请求） */
(() => {
  'use strict';

  const TODAY = '2026-12-26';
  const NOW_TEXT = '2026-12-26 10:08';
  const maskPhone = (phone) => String(phone).replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');

  function seedState() {
    return {
      tab: 'today',
      view: 'home',
      detailId: null,
      held: 18,
      limit: 20,
      followDraft: { result: '', intent: '', note: '', next: `${TODAY}T16:00` },
      appointmentDraft: { time: '', note: '' },
      overlay: null,
      customers: [
        {
          id: 'mine-1', name: '王小雨', phone: '13800006821', source: '抖音单次票 · 3单合并', ticket: '单次体验票 ×3', lastVisit: '2026-12-18',
          owner: 'me', status: 'active', claimedAt: '2026-12-24 10:12', intent: '中', nextFollow: `${TODAY}T15:00`, appointment: null,
          timeline: [
            { at: '2026-12-24 10:12', title: '领取客户', detail: '从公海领取，解锁完整手机号' },
            { at: '2026-12-24 11:05', title: '已接通 · 意向中', detail: '客户问亲子体验课时间，约今天下午再确认' }
          ]
        },
        {
          id: 'mine-2', name: '陈思远', phone: '13800007355', source: '抖音单次票 · 2单合并', ticket: '亲子单次票 ×2', lastVisit: '2026-12-20',
          owner: 'me', status: 'active', claimedAt: '2026-12-25 09:40', intent: '低', nextFollow: `${TODAY}T11:30`, appointment: `${TODAY}T17:00`,
          timeline: [
            { at: '2026-12-25 09:40', title: '领取客户', detail: '从公海领取，解锁完整手机号' },
            { at: '2026-12-25 16:20', title: '已接通 · 预约到店', detail: '预约 12-26 17:00 到店参观，提醒带泳衣' }
          ]
        },
        { id: 'pool-1', name: '周*航', phone: '13800009001', source: '抖音单次票 · 3单合并', ticket: '单次票 ×3', lastVisit: '2026-12-21', owner: null, status: 'pool', cooldownUntil: null, claimedByOther: false },
        { id: 'pool-2', name: '赵*宁', phone: '13800009002', source: '抖音单次票 · 1单', ticket: '单次票 ×1', lastVisit: '2026-12-22', owner: null, status: 'pool', cooldownUntil: null, claimedByOther: false },
        { id: 'pool-3', name: '孙*悦', phone: '13800009003', source: '抖音单次票 · 2单合并', ticket: '单次票 ×2', lastVisit: '2026-12-22', owner: null, status: 'pool', cooldownUntil: null, claimedByOther: true },
        { id: 'pool-4', name: '吴*凯', phone: '13800009004', source: '抖音单次票 · 1单', ticket: '单次票 ×1', lastVisit: '2026-12-23', owner: null, status: 'pool', cooldownUntil: null, claimedByOther: false },
        { id: 'pool-5', name: '郑*琳', phone: '13800009005', source: '抖音单次票 · 4单合并', ticket: '单次票 ×4', lastVisit: '2026-12-23', owner: null, status: 'pool', cooldownUntil: null, claimedByOther: false },
        { id: 'pool-6', name: '冯*博', phone: '13800009006', source: '抖音单次票 · 1单', ticket: '单次票 ×1', lastVisit: '2026-12-24', owner: null, status: 'pool', cooldownUntil: null, claimedByOther: false }
      ]
    };
  }

  let state = seedState();
  let toastTimer = null;
  let dialTimer = null;

  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const byId = (id) => state.customers.find((item) => item.id === id);
  const mine = () => state.customers.filter((item) => item.owner === 'me' && item.status !== 'returned');
  const pool = () => state.customers.filter((item) => item.status === 'pool');
  const dateOf = (text) => String(text || '').slice(0, 10);
  const timeOf = (text) => String(text || '').slice(11, 16);
  const dueToday = () => mine().filter((item) => item.status === 'active' && dateOf(item.nextFollow) === TODAY);
  const appointmentsToday = () => mine().filter((item) => item.status === 'active' && dateOf(item.appointment) === TODAY);

  function toast(text) {
    const el = $('#toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function statNumbers() {
    $('#cap-held').textContent = String(state.held);
    $('#stat-due').textContent = String(dueToday().length);
    $('#stat-appt').textContent = String(appointmentsToday().length);
  }

  function headerTitle() {
    if (state.view === 'detail') {
      const c = byId(state.detailId);
      return { title: c ? (c.status === 'pool' ? '公海客户' : c.name) : '客户详情', subtitle: c ? (c.status === 'pool' ? '领取前仅显示脱敏信息' : `来源：${c.source}`) : '' };
    }
    if (state.tab === 'today') return { title: '今日跟进', subtitle: '演示员工 · 会籍一组' };
    if (state.tab === 'pool') return { title: '客户公海', subtitle: '领取前脱敏 · 在库上限 20' };
    return { title: '我的客户', subtitle: '已领取客户与跟进状态' };
  }

  /* ------------------------------ 视图渲染 ------------------------------ */

  function render() {
    const root = $('#view-root');
    const title = headerTitle();
    $('#page-title').textContent = title.title;
    $('#page-subtitle').textContent = title.subtitle;
    document.querySelectorAll('.tabbar button').forEach((btn) => btn.classList.toggle('is-active', state.view === 'home' && btn.dataset.tab === state.tab));
    $('#back-btn').style.visibility = state.view === 'detail' ? 'visible' : 'hidden';
    statNumbers();
    if (state.view === 'detail') {
      const c = byId(state.detailId);
      root.innerHTML = c ? customerDetailHtml(c) : '<div class="empty">客户不存在</div>';
    } else if (state.tab === 'today') {
      root.innerHTML = todayHtml();
    } else if (state.tab === 'pool') {
      root.innerHTML = poolHtml();
    } else {
      root.innerHTML = mineHtml();
    }
    renderOverlay();
  }

  function statusBadge(c) {
    if (c.status === 'invalid') return '<span class="badge badge-red">无效停联 · 不再分配</span>';
    if (c.status === 'pool' && c.cooldownUntil) return '<span class="badge badge-amber">退回冷却中</span>';
    if (c.status === 'pool') return '<span class="badge badge-blue">公海 · 脱敏</span>';
    if (c.appointment && dateOf(c.appointment) === TODAY) return '<span class="badge badge-green">今日预约</span>';
    return '<span class="badge badge-green">跟进中</span>';
  }

  function todayHtml() {
    const due = dueToday();
    const appts = appointmentsToday();
    const rows = due.map((c) => `
      <button type="button" class="card is-clickable" data-testid="today-item" data-open="${c.id}">
        <div class="row">
          <div class="person">
            <span class="avatar">${esc(c.name.slice(0, 1))}</span>
            <div class="person-main">
              <div class="person-name">${esc(c.name)} ${statusBadge(c)}</div>
              <div class="person-sub">下次跟进 ${esc(timeOf(c.nextFollow) || '待定')} · 意向${esc(c.intent || '待判断')} · ${esc(c.ticket)}</div>
            </div>
          </div>
          <span class="muted">›</span>
        </div>
        ${c.appointment ? `<div class="banner banner-green" style="margin:10px 0 0">预约到店 ${esc(dateOf(c.appointment))} ${esc(timeOf(c.appointment))} · 提前 10 分钟提醒</div>` : ''}
      </button>`).join('');
    const apptRows = appts.map((c) => `
      <button type="button" class="card is-clickable" data-open="${c.id}" data-testid="today-appointment">
        <div class="row">
          <div><strong>${esc(c.name)}</strong><div class="muted">预约到店 ${esc(timeOf(c.appointment))} · ${esc(c.source)}</div></div>
          <span class="badge badge-green">${esc(timeOf(c.appointment))}</span>
        </div>
      </button>`).join('');
    return `
      <div class="banner banner-info">今日跟进来自你名下的在库客户与预约；超过 24 小时未首跟或连续 7 天未跟进会自动回收（原型只展示提示，不跑真实定时任务）。</div>
      <div class="section-title"><h2>待跟进（${due.length}）</h2><span class="hint">按下次跟进时间排序</span></div>
      <div class="list-stack" data-testid="today-list">${rows || '<div class="empty">今日暂无待跟进客户，可去「公海」领取新客户。</div>'}</div>
      <div class="section-title"><h2>今日预约到店（${appts.length}）</h2></div>
      <div class="list-stack">${apptRows || '<div class="empty">今日暂无预约到店。</div>'}</div>`;
  }

  function poolHtml() {
    const items = pool();
    const full = state.held >= state.limit;
    const rows = items.map((c) => {
      const cooling = Boolean(c.cooldownUntil);
      return `
      <article class="card" data-testid="pool-item" data-pool-id="${c.id}">
        <div class="row">
          <div class="person">
            <span class="avatar blue">${esc(c.name.slice(0, 1))}</span>
            <div class="person-main">
              <div class="person-name">${esc(c.name)} ${statusBadge(c)}</div>
              <div class="person-sub">手机 <span class="phone-masked" data-testid="pool-phone">${maskPhone(c.phone)}</span> · ${esc(c.source)}</div>
            </div>
          </div>
          ${cooling
            ? '<button type="button" class="btn btn-secondary btn-sm" disabled data-testid="claim-btn">冷却中</button>'
            : `<button type="button" class="btn btn-primary btn-sm" data-testid="claim-btn" data-claim="${c.id}" ${full ? 'disabled' : ''}>${c.claimedByOther ? '领取（模拟并发）' : '领取'}</button>`}
        </div>
        <div class="meta-grid">
          <div><span>合并订单</span><strong>${esc(c.ticket)}</strong></div>
          <div><span>最近到店</span><strong>${esc(c.lastVisit)}</strong></div>
        </div>
        ${cooling ? `<div class="banner banner-warn" style="margin:10px 0 0">退回冷却至 ${esc(c.cooldownUntil)}（全局 3 天）；你作为原领取人 7 天内不可再次领取。</div>` : ''}
        ${c.claimedByOther ? '<div class="banner banner-warn" style="margin:10px 0 0">此条用于模拟并发：点击领取会被提示「已被其他同事领取」，不会泄露完整手机号。</div>' : ''}
      </article>`;
    }).join('');
    return `
      <div class="banner ${full ? 'banner-warn' : 'banner-info'}" data-testid="pool-capacity-banner">
        在库 <strong>${state.held}/${state.limit}</strong>${full ? ' · 已达保留上限 20 人，请先跟进、退回或成交后再领取。' : ' · 领取前仅显示脱敏信息，领取成功后才解锁完整手机号。'}
      </div>
      <div class="section-title"><h2>可领取公海客户（${items.filter((c) => !c.cooldownUntil).length}）</h2><span class="hint">来源：抖音单次票按手机号合并</span></div>
      <div class="list-stack" data-testid="pool-list">${rows || '<div class="empty">公海暂无客户。</div>'}</div>`;
  }

  function mineHtml() {
    const list = mine();
    const active = list.filter((c) => c.status === 'active');
    const invalid = list.filter((c) => c.status === 'invalid');
    const renderItem = (c) => `
      <button type="button" class="card is-clickable" data-open="${c.id}" data-testid="mine-item">
        <div class="row">
          <div class="person">
            <span class="avatar ${c.status === 'invalid' ? 'gray' : ''}">${esc(c.name.slice(0, 1))}</span>
            <div class="person-main">
              <div class="person-name">${esc(c.name)} ${statusBadge(c)}</div>
              <div class="person-sub">${esc(c.source)} · 下次跟进 ${esc(c.nextFollow ? `${dateOf(c.nextFollow)} ${timeOf(c.nextFollow)}` : '—')}</div>
            </div>
          </div>
          <span class="muted">›</span>
        </div>
      </button>`;
    return `
      <div class="section-title"><h2>跟进中（${active.length}）</h2><span class="hint">在库 ${state.held}/${state.limit}</span></div>
      <div class="list-stack" data-testid="mine-list">${active.map(renderItem).join('') || '<div class="empty">暂无在库客户，去公海领取一位吧。</div>'}</div>
      <div class="section-title"><h2>无效停联（${invalid.length}）</h2><span class="hint">空号/拒联永不再分配</span></div>
      <div class="list-stack">${invalid.map(renderItem).join('') || '<div class="empty">暂无停联客户。</div>'}</div>`;
  }

  function timelineHtml(c) {
    return `<div class="timeline" data-testid="timeline">${(c.timeline || []).slice().reverse().map((item) => `
      <div class="timeline-item"><time>${esc(item.at)}</time><strong>${esc(item.title)}</strong><div>${esc(item.detail)}</div></div>`).join('')}</div>`;
  }

  function customerDetailHtml(c) {
    if (c.status === 'pool') {
      return `
        <div class="banner banner-warn">公海客户领取前仅显示脱敏信息；领取并成功后才解锁完整手机号与跟进记录。</div>
        <section class="card">
          <div class="person"><span class="avatar blue">${esc(c.name.slice(0, 1))}</span><div class="person-main">
            <div class="person-name">${esc(c.name)} ${statusBadge(c)}</div>
            <div class="person-sub">手机 <span class="phone-masked" data-testid="customer-phone">${maskPhone(c.phone)}</span></div>
          </div></div>
          <div class="meta-grid">
            <div><span>合并订单</span><strong>${esc(c.ticket)}</strong></div>
            <div><span>最近到店</span><strong>${esc(c.lastVisit)}</strong></div>
            <div><span>来源</span><strong>${esc(c.source)}</strong></div>
            <div><span>手机状态</span><strong>领取后可一键拨号</strong></div>
          </div>
          <div style="margin-top:12px"><button type="button" class="btn btn-primary btn-block" data-testid="claim-btn" data-claim="${c.id}">领取该客户</button></div>
        </section>
        <button type="button" class="btn btn-secondary btn-block" data-back="1">返回公海</button>`;
    }
    const isInvalid = c.status === 'invalid';
    const isActive = c.status === 'active';
    return `
      <section class="card" data-testid="customer-card">
        <div class="row">
          <div class="person">
            <span class="avatar ${isInvalid ? 'gray' : ''}">${esc(c.name.slice(0, 1))}</span>
            <div class="person-main">
              <div class="person-name">${esc(c.name)} ${statusBadge(c)}</div>
              <div class="person-sub">${esc(c.source)} · ${esc(c.ticket)}</div>
            </div>
          </div>
        </div>
        <div class="meta-grid">
          <div><span>手机号（领取后可见）</span><strong class="phone-full" data-testid="customer-phone">${esc(c.phone)}</strong></div>
          <div><span>最近到店</span><strong>${esc(c.lastVisit)}</strong></div>
          <div><span>领取时间</span><strong>${esc(c.claimedAt)}</strong></div>
          <div><span>意向 / 下次跟进</span><strong>${esc(c.intent || '待判断')} · ${esc(c.nextFollow ? `${dateOf(c.nextFollow)} ${timeOf(c.nextFollow)}` : '—')}</strong></div>
        </div>
        <div style="margin-top:12px" class="btn-row">
          <button type="button" class="btn btn-blue btn-block" data-testid="dial-btn" data-dial="${c.id}" ${isActive ? '' : 'disabled'}>📞 一键拨号（模拟）</button>
        </div>
      </section>
      ${isInvalid ? `<div class="banner banner-warn" data-testid="invalid-banner">该客户已标记「${esc(c.invalidReason || '无效/拒联')}」并停止联系：不占在库名额、退回/回收时不再重新分配，防止反复打扰。</div>` : ''}
      ${isActive ? `
      <section class="card" data-testid="followup-card">
        <div class="section-title" style="margin:0 0 4px"><h2 style="color:var(--text);font-size:16px">记录本次跟进</h2><span class="hint">必填：拨打结果</span></div>
        <div class="field">
          <label>拨打结果</label>
          <div class="chips" data-testid="followup-result">
            ${['已接通', '未接通', '空号', '明确拒联'].map((v) => `<button type="button" class="chip ${v === '空号' || v === '明确拒联' ? 'is-danger' : ''} ${state.followDraft.result === v ? 'is-selected' : ''}" data-result="${v}">${v}</button>`).join('')}
          </div>
        </div>
        <div class="field">
          <label>意向等级</label>
          <div class="chips">
            ${['高', '中', '低', '无意向'].map((v) => `<button type="button" class="chip ${state.followDraft.intent === v ? 'is-selected' : ''}" data-intent="${v}">${v}</button>`).join('')}
          </div>
        </div>
        <div class="field"><label for="followup-note">跟进记录</label><textarea id="followup-note" class="input" data-testid="followup-note" placeholder="例如：客户想了解亲子体验课，约周六上午到店">${esc(state.followDraft.note)}</textarea></div>
        <div class="field"><label for="followup-next">下次跟进时间</label><input id="followup-next" class="input" type="datetime-local" data-testid="followup-next" value="${esc(state.followDraft.next || `${TODAY}T16:00`)}" /></div>
        <div style="margin-top:12px" class="btn-row">
          <button type="button" class="btn btn-primary btn-block" data-testid="save-followup">保存跟进</button>
        </div>
        <p class="muted" style="margin:8px 0 0">选择「空号」或「明确拒联」保存后，客户自动进入无效停联且不再分配。</p>
      </section>
      <section class="card" data-testid="appointment-card">
        <div class="section-title" style="margin:0 0 4px"><h2 style="color:var(--text);font-size:16px">预约到店</h2><span class="hint">${c.appointment ? `已预约 ${esc(dateOf(c.appointment))} ${esc(timeOf(c.appointment))}` : '未预约'}</span></div>
        <div class="field"><label for="appt-time">到店时间</label><input id="appt-time" class="input" type="datetime-local" data-testid="appointment-time" value="${esc(state.appointmentDraft.time || c.appointment || `${TODAY}T17:00`)}" /></div>
        <div class="field"><label for="appt-note">预约备注</label><input id="appt-note" class="input" data-testid="appointment-note" value="${esc(state.appointmentDraft.note || '')}" placeholder="例如：亲子体验课，提前 10 分钟到前台" /></div>
        <div style="margin-top:12px" class="btn-row">
          <button type="button" class="btn btn-blue btn-block" data-testid="save-appointment">保存预约</button>
        </div>
      </section>
      <section class="card">
        <div class="section-title" style="margin:0 0 6px"><h2 style="color:var(--text);font-size:16px">流转操作</h2></div>
        <div class="btn-row">
          <button type="button" class="btn btn-secondary btn-block" data-testid="return-pool-btn">退回公海（选原因）</button>
          <button type="button" class="btn btn-danger-ghost btn-block" data-testid="invalid-btn">空号 / 拒联 · 停联</button>
        </div>
        <p class="muted" style="margin:8px 0 0">退回后全局冷却 3 天，原领取人 7 天内不可再领；退回/回收保留全部历史记录。停联客户不再流出。</p>
      </section>` : ''}
      <section class="card">
        <div class="section-title" style="margin:0 0 6px"><h2 style="color:var(--text);font-size:16px">历史记录（${(c.timeline || []).length}）</h2><span class="hint">退出/退回/回收均留痕</span></div>
        ${timelineHtml(c)}
      </section>`;
  }

  /* ------------------------------ 弹层：拨号 / 退回原因 ------------------------------ */

  function renderOverlay() {
    const overlay = $('#sheet-overlay');
    if (!state.overlay) { overlay.hidden = true; overlay.innerHTML = ''; return; }
    overlay.hidden = false;
    if (state.overlay.type === 'dialer') {
      const c = byId(state.overlay.id);
      overlay.innerHTML = `
        <div class="sheet dialer ${state.overlay.stage === 'talking' ? 'pulse' : ''}" data-testid="dialer">
          <h3>模拟拨号</h3>
          <p class="sub">演示号段 1380000xxxx，仅界面模拟，不发起真实外呼、不产生话费。</p>
          <div class="dial-number" data-testid="dialer-number">${esc(c ? c.phone : '')}</div>
          <div class="dial-state" data-testid="dialer-state">${state.overlay.stage === 'talking' ? '通话中 00:01 · 模拟（可随时挂断）' : '拨号中…'}</div>
          <button type="button" class="btn btn-danger-ghost btn-block" data-testid="dial-end">${state.overlay.stage === 'talking' ? '挂断并返回记录' : '取消拨号'}</button>
        </div>`;
      return;
    }
    if (state.overlay.type === 'return-reason') {
      const reasons = ['暂无意向', '未接通', '预算不符', '其他'];
      overlay.innerHTML = `
        <div class="sheet" data-testid="return-sheet">
          <h3>退回公海</h3>
          <p class="sub">请选择退回原因（必填）。退回后全局冷却 3 天，原领取人 7 天内不可再领；历史跟进保留。</p>
          <div class="radio-list">
            ${reasons.map((r) => `<button type="button" class="radio-item ${state.overlay.reason === r ? 'is-selected' : ''}" data-reason="${r}">${r}</button>`).join('')}
          </div>
          <div class="btn-row" style="margin-top:14px">
            <button type="button" class="btn btn-secondary btn-block" data-close-overlay="1">取消</button>
            <button type="button" class="btn btn-primary btn-block" data-testid="confirm-return" ${state.overlay.reason ? '' : 'disabled'}>确认退回</button>
          </div>
        </div>`;
      return;
    }
    if (state.overlay.type === 'invalid-confirm') {
      overlay.innerHTML = `
        <div class="sheet" data-testid="invalid-sheet">
          <h3>标记空号 / 明确拒联</h3>
          <p class="sub">标记后客户停止联系且不再退回公海或重新分配（等同永久冻结），并释放 1 个在库名额。</p>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary btn-block" data-close-overlay="1">取消</button>
            <button type="button" class="btn btn-danger-ghost btn-block" data-testid="confirm-invalid">确认停联</button>
          </div>
        </div>`;
    }
  }

  function closeOverlay() {
    clearTimeout(dialTimer);
    state.overlay = null;
    renderOverlay();
  }

  /* ------------------------------ 交互动作 ------------------------------ */

  function openCustomer(id) {
    state.detailId = id;
    state.view = 'detail';
    state.followDraft = { result: '', intent: '', note: '', next: `${TODAY}T16:00` };
    state.appointmentDraft = { time: '', note: '' };
    render();
    $('#view-root').scrollTop = 0;
  }

  function claim(id) {
    const c = byId(id);
    if (!c || c.status !== 'pool') return;
    if (c.cooldownUntil) { toast('该客户仍在退回冷却期，暂不可领取'); return; }
    if (c.claimedByOther) {
      state.customers = state.customers.filter((item) => item.id !== id);
      toast('已被其他同事领取（并发唯一），列表已刷新，未解锁手机号');
      if (state.view === 'detail') { state.view = 'home'; state.detailId = null; }
      render();
      return;
    }
    if (state.held >= state.limit) { toast('在库已达上限 20 人，请先跟进、退回或成交后再领取'); return; }
    state.held += 1;
    Object.assign(c, {
      owner: 'me', status: 'active', claimedAt: NOW_TEXT, intent: '待判断',
      nextFollow: `${TODAY}T16:00`, appointment: null, claimedByOther: false,
      timeline: [{ at: NOW_TEXT, title: '领取客户', detail: '从公海领取成功，解锁完整手机号（并发唯一）' }]
    });
    toast('领取成功：已解锁完整手机号，24 小时内请完成首次跟进');
    openCustomer(id);
  }

  function dial(id) {
    const c = byId(id);
    if (!c || c.status !== 'active') return;
    state.overlay = { type: 'dialer', id, stage: 'calling' };
    renderOverlay();
    clearTimeout(dialTimer);
    dialTimer = setTimeout(() => {
      if (state.overlay?.type === 'dialer' && state.overlay.id === id) { state.overlay.stage = 'talking'; renderOverlay(); }
    }, 700);
  }

  function endDial() {
    clearTimeout(dialTimer);
    state.overlay = null;
    renderOverlay();
    toast('通话已结束（模拟），请记录本次跟进结果');
    const card = $('[data-testid="followup-card"]');
    if (card) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  function saveFollowup(id) {
    const c = byId(id);
    const draft = state.followDraft;
    if (!c || c.status !== 'active') return;
    if (!draft.result) { toast('请先选择拨打结果'); return; }
    const stop = draft.result === '空号' || draft.result === '明确拒联';
    if (stop) {
      c.status = 'invalid';
      c.invalidReason = draft.result;
      c.nextFollow = null;
      c.intent = '无意向';
      c.appointment = null;
      state.held = Math.max(0, state.held - 1);
      c.timeline.push({ at: NOW_TEXT, title: `已标记「${draft.result}」· 无效停联`, detail: `${draft.note ? draft.note + '；' : ''}永不再分配公海` });
      toast(`已保存：${draft.result}，客户停止联系且不再分配（释放 1 个在库名额）`);
    } else {
      const next = draft.next || `${TODAY}T16:00`;
      c.nextFollow = next;
      if (draft.intent) c.intent = draft.intent;
      c.timeline.push({ at: NOW_TEXT, title: `${draft.result}${draft.intent ? ` · 意向${draft.intent}` : ''}`, detail: `${draft.note || '已跟进'}；下次跟进 ${dateOf(next)} ${timeOf(next)}` });
      toast('跟进已保存，历史记录已留痕');
    }
    state.followDraft = { result: '', intent: '', note: '', next: `${TODAY}T16:00` };
    render();
  }

  function saveAppointment(id) {
    const c = byId(id);
    if (!c || c.status !== 'active') return;
    const time = state.appointmentDraft.time || c.appointment || `${TODAY}T17:00`;
    const note = state.appointmentDraft.note;
    c.appointment = time;
    c.timeline.push({ at: NOW_TEXT, title: `预约到店 · ${dateOf(time)} ${timeOf(time)}`, detail: note || '已预约到店，到店前提醒客户' });
    state.appointmentDraft = { time: '', note: '' };
    toast(`预约已保存：${dateOf(time)} ${timeOf(time)}，已加入今日/后续跟进提醒`);
    render();
  }

  function confirmReturn(id) {
    const c = byId(id);
    const reason = state.overlay?.reason;
    if (!c || !reason) return;
    c.status = 'pool';
    c.owner = null;
    c.poolReason = reason;
    c.claimedAt = null;
    c.nextFollow = null;
    c.appointment = null;
    c.cooldownUntil = '2026-12-29 10:08';
    c.originalOwner = 'me';
    c.timeline.push({ at: NOW_TEXT, title: `退回公海 · ${reason}`, detail: '全局冷却 3 天；原领取人 7 天内不可再领；历史记录保留' });
    state.held = Math.max(0, state.held - 1);
    state.overlay = null;
    state.view = 'home';
    state.tab = 'mine';
    state.detailId = null;
    toast(`已退回公海（${reason}）：全局冷却 3 天，你 7 天内不可再领`);
    render();
  }

  function confirmInvalid(id) {
    const c = byId(id);
    if (!c || c.status !== 'active') return;
    c.status = 'invalid';
    c.invalidReason = '空号/拒联';
    c.nextFollow = null;
    c.appointment = null;
    c.timeline.push({ at: NOW_TEXT, title: '标记无效 / 停止联系', detail: '空号或明确拒联，永不再分配公海' });
    state.held = Math.max(0, state.held - 1);
    state.overlay = null;
    toast('已标记无效停联：不再分配公海，释放 1 个在库名额');
    render();
  }

  /* ------------------------------ 事件绑定 ------------------------------ */

  document.addEventListener('click', (event) => {
    const target = event.target.closest('button, [data-open]');
    if (!target) return;
    if (target.dataset.tab) {
      state.tab = target.dataset.tab;
      state.view = 'home';
      state.detailId = null;
      render();
      $('#view-root').scrollTop = 0;
      return;
    }
    if (target.id === 'back-btn') {
      state.view = 'home';
      state.detailId = null;
      render();
      return;
    }
    if (target.dataset.open) { openCustomer(target.dataset.open); return; }
    if (target.dataset.claim) { claim(target.dataset.claim); return; }
    if (target.dataset.dial) { dial(target.dataset.dial); return; }
    if (target.dataset.result !== undefined) { state.followDraft.result = target.dataset.result; render(); return; }
    if (target.dataset.intent !== undefined) { state.followDraft.intent = target.dataset.intent; render(); return; }
    if (target.dataset.reason !== undefined) { state.overlay.reason = target.dataset.reason; renderOverlay(); return; }
    if (target.dataset.closeOverlay) { closeOverlay(); return; }
    if (target.dataset.back) { state.view = 'home'; state.detailId = null; render(); return; }
    if (target.dataset.testid === 'save-followup') { saveFollowup(state.detailId); return; }
    if (target.dataset.testid === 'save-appointment') { saveAppointment(state.detailId); return; }
    if (target.dataset.testid === 'return-pool-btn') { state.overlay = { type: 'return-reason', id: state.detailId, reason: '' }; renderOverlay(); return; }
    if (target.dataset.testid === 'confirm-return') { confirmReturn(state.overlay.id); return; }
    if (target.dataset.testid === 'invalid-btn') { state.overlay = { type: 'invalid-confirm', id: state.detailId }; renderOverlay(); return; }
    if (target.dataset.testid === 'confirm-invalid') { confirmInvalid(state.overlay.id); return; }
    if (target.dataset.testid === 'dial-end') { endDial(); return; }
  });

  document.addEventListener('input', (event) => {
    const el = event.target;
    if (el.dataset.testid === 'followup-note') state.followDraft.note = el.value;
    if (el.dataset.testid === 'followup-next') state.followDraft.next = el.value;
    if (el.dataset.testid === 'appointment-time') state.appointmentDraft.time = el.value;
    if (el.dataset.testid === 'appointment-note') state.appointmentDraft.note = el.value;
  });

  $('#sheet-overlay').addEventListener('click', (event) => {
    if (event.target.id === 'sheet-overlay') closeOverlay();
  });

  render();
})();
