import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Clock, PhoneCall, PhoneOff, RefreshCw, RotateCcw, ShieldAlert, Users
} from 'lucide-react';
import { PageHeader } from '../components/AppLayout';
import { useToast } from '../components/Toast';
import { ApiError, crmPoolApi } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  CRM_MENU_LABEL, CRM_POOL_ENTRY_LABEL, CRM_WECOM_TITLE, CRM_WORKBENCH_TABS, overdueReasonLabel, resolveCrmTab
} from '../lib/crm-workbench';
import type {
  CrmPoolActiveLead, CrmPoolAdminOverview, CrmPoolBootstrap, CrmPoolFollowup, CrmPoolImportCommitResult,
  CrmPoolImportReport, CrmPoolImportRollbackResult, CrmPoolLeadDetail, CrmPoolLeadOwned, CrmPoolLeadPoolItem
} from '../lib/types';

type ToastFn = ReturnType<typeof useToast>;
type TabKey = 'today' | 'overdue' | 'mine' | 'pool';

type SheetState =
  | { type: 'dialer'; phone: string; name: string; stage: 'calling' | 'talking'; hint: string }
  | { type: 'return'; leadId: string; reason: string }
  | { type: 'stop'; leadId: string; reason: string }
  | { type: 'convert'; leadId: string; note: string }
  | { type: 'bulk-return'; ownerId: string; ownerName: string; holdingCount: number }
  | { type: 'bulk-transfer'; ownerId: string; ownerName: string; targetId: string; holdingCount: number }
  | null;

const CRM_SOURCE_FILTERS = ['排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他'];
const POOL_PAGE_SIZE = 30;
const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function pad(n: number) { return String(n).padStart(2, '0'); }
function toLocalInput(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function defaultFutureInput(hoursAhead = 2): string {
  const d = new Date(Date.now() + hoursAhead * 3600000);
  d.setMinutes(0, 0, 0);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function localInputToIso(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function shortTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError ? (error.message || fallback) : fallback;
}
function isOwnedLead(lead: CrmPoolLeadDetail['lead']): lead is CrmPoolLeadOwned {
  return (lead as CrmPoolLeadOwned).phone !== undefined;
}
function statusTone(status: string): 'ok' | 'warn' | 'danger' | 'info' | 'neutral' {
  if (status === 'claimed') return 'info';
  if (status === 'converted') return 'ok';
  if (status === 'invalid_stopped') return 'neutral';
  return 'warn';
}

/** 固定在视口底部的 Sheet：焦点陷阱 + 关闭后焦点归还 + 安全区适配 + 内联错误（不被遮罩覆盖） */
function BottomSheet({ type, title, subtitle, error, onClose, children }: {
  type: string; title: string; subtitle?: string; error?: string; onClose: () => void; children: React.ReactNode;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    // N13：打开弹层即清场旧浮动 toast（错误统一在弹层内展示）
    window.dispatchEvent(new Event('crm-sheet-open'));
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const savedOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const node = sheetRef.current;
    const getFocusable = () => node
      ? Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => !el.hasAttribute('disabled') && (el.offsetParent !== null || el === document.activeElement))
      : [];
    const initial = getFocusable()[0];
    (initial || node)?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCloseRef.current(); return; }
      if (event.key !== 'Tab') return;
      const items = getFocusable();
      if (!items.length) { event.preventDefault(); node?.focus({ preventScroll: true }); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === node)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = savedOverflow;
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [type]);
  return (
    <div className="crm-sheet-overlay" data-testid="crm-sheet-overlay" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="crm-sheet" ref={sheetRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} data-testid={`crm-sheet-${type}`}>
        <div className="crm-sheet-head">
          <div><h3>{title}</h3>{subtitle ? <p>{subtitle}</p> : null}</div>
          <button type="button" className="crm-sheet-x" aria-label="关闭弹层" onClick={onClose}>×</button>
        </div>
        {error ? <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-sheet-error"><AlertTriangle size={15} /><span>{error}</span></div> : null}
        {children}
      </div>
    </div>
  );
}

/* ------------------------------ 员工端：客户详情 ------------------------------ */

function LeadDetail({ detail, data, busy, setSheet, onBack, onReload, toast }: {
  detail: CrmPoolLeadDetail; data: CrmPoolBootstrap; busy: boolean; setSheet: React.Dispatch<React.SetStateAction<SheetState>>;
  onBack: () => void; onReload: () => Promise<void>; toast: ToastFn;
}) {
  const lead = detail.lead;
  const owned = isOwnedLead(lead) ? lead : null;
  const pool = !owned ? (lead as CrmPoolLeadPoolItem) : null;
  const perms = detail.permissions;
  const followupCardRef = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState('');
  const [intent, setIntent] = useState(owned?.intent_level || '');
  const [note, setNote] = useState('');
  const [nextFollowup, setNextFollowup] = useState(() => toLocalInput(owned?.next_followup_at) || defaultFutureInput(3));
  const [apptAt, setApptAt] = useState(() => toLocalInput(owned?.appointment_at) || defaultFutureInput(27));
  const [apptNote, setApptNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [followupError, setFollowupError] = useState('');
  const [claimError, setClaimError] = useState('');
  // R3-04：跟进历史按页读取（每页 50 条），标题展示真实总数；加载更多去重追加且不重置滚动位置
  const [followups, setFollowups] = useState<CrmPoolFollowup[]>(() => detail.followups || []);
  const [followupsTotal, setFollowupsTotal] = useState<number>(() => {
    const list = detail.followups || [];
    return Math.max(list.length, Number.isFinite(Number(detail.followups_total)) ? Number(detail.followups_total) : list.length);
  });
  const [followupsHasMore, setFollowupsHasMore] = useState(detail.followups_has_more === true);
  const [followupsPage, setFollowupsPage] = useState(1);
  const [followupsLoading, setFollowupsLoading] = useState(false);
  // R4-02：跟进分页请求代际号（单调递增）+ AbortController；切换客户/刷新详情/保存跟进或预约时递增并中止旧请求，
  // 任何过期分页响应一律丢弃，绝不覆写 followupsTotal / 游标 / 列表，防止保存与加载更多重叠时漏记录
  const followupGenerationRef = useRef(0);
  const followupAbortRef = useRef<AbortController | null>(null);
  const detailSnapshotRef = useRef(detail);
  detailSnapshotRef.current = detail;
  const invalidateFollowupRequests = useCallback(() => {
    followupGenerationRef.current += 1;
    const controller = followupAbortRef.current;
    followupAbortRef.current = null;
    controller?.abort();
  }, []);

  useEffect(() => () => {
    followupGenerationRef.current += 1;
    followupAbortRef.current?.abort();
    followupAbortRef.current = null;
  }, []);

  useEffect(() => {
    invalidateFollowupRequests();
    const list = detail.followups || [];
    setFollowups(list);
    setFollowupsTotal(Math.max(list.length, Number.isFinite(Number(detail.followups_total)) ? Number(detail.followups_total) : list.length));
    setFollowupsHasMore(detail.followups_has_more === true);
    setFollowupsPage(1);
    setFollowupsLoading(false);
  }, [detail, invalidateFollowupRequests]);

  async function loadMoreFollowups() {
    if (!owned || followupsLoading || !followupsHasMore) return;
    const nextPage = followupsPage + 1;
    const snapshot = detail;
    const generation = followupGenerationRef.current;
    followupAbortRef.current?.abort();
    const controller = new AbortController();
    followupAbortRef.current = controller;
    setFollowupsLoading(true);
    try {
      const next = await crmPoolApi.lead(owned.id, { followupsPage: nextPage, signal: controller.signal });
      // 过期代际/已切换快照/已中止的响应一律丢弃，不覆写总数、游标与列表
      if (generation !== followupGenerationRef.current || detailSnapshotRef.current !== snapshot || controller.signal.aborted) return;
      const incoming = Array.isArray(next.followups) ? next.followups : [];
      setFollowups((current) => {
        const seen = new Set(current.map((item) => item.id));
        const merged = [...current];
        for (const item of incoming) {
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          merged.push(item);
        }
        return merged;
      });
      setFollowupsTotal((currentTotal) => {
        const total = Number(next.followups_total);
        return Number.isFinite(total) ? total : currentTotal;
      });
      setFollowupsHasMore(next.followups_has_more === true);
      setFollowupsPage(nextPage);
    } catch (error) {
      if (generation !== followupGenerationRef.current || controller.signal.aborted) return;
      toast(errorText(error, '历史记录加载失败，请稍后重试'), 'error');
    } finally {
      if (followupAbortRef.current === controller) {
        followupAbortRef.current = null;
        if (generation === followupGenerationRef.current) setFollowupsLoading(false);
      }
    }
  }

  useEffect(() => {
    setResult(''); setIntent(owned?.intent_level || ''); setNote('');
    setFollowupError(''); setClaimError('');
    setNextFollowup(toLocalInput(owned?.next_followup_at) || defaultFutureInput(3));
    setApptAt(toLocalInput(owned?.appointment_at) || defaultFutureInput(27)); setApptNote('');
  }, [detail.lead.id, detail.lead.pool_status, owned?.intent_level, owned?.next_followup_at, owned?.appointment_at]);

  async function saveFollowup() {
    if (!owned || saving) return;
    if (!result) {
      setFollowupError('请先选择拨打结果（填写内容已保留）。');
      toast('请先选择拨打结果', 'error');
      return;
    }
    // R4-02：保存跟进会刷新详情快照，先作废进行中的旧分页请求
    invalidateFollowupRequests();
    setFollowupsLoading(false);
    setFollowupError('');
    setSaving(true);
    try {
      await crmPoolApi.followup(owned.id, {
        result, intentLevel: intent, note,
        ...(result === 'connected' || result === 'no_answer' ? { nextFollowupAt: localInputToIso(nextFollowup) } : {})
      });
      const stopped = result === 'invalid_number' || result === 'refused';
      toast(stopped ? `已保存：${result === 'invalid_number' ? '空号' : '明确拒联'}，客户停止联系且不再分配公海` : '跟进已保存，历史记录已留痕', stopped ? 'info' : 'success');
      setResult(''); setNote(''); setFollowupError('');
      await onReload();
    } catch (error) {
      const msg = errorText(error, '保存跟进失败，已保留输入内容，请检查网络后重试');
      setFollowupError(msg);
      toast(msg, 'error');
    } finally { setSaving(false); }
  }

  async function saveAppointment() {
    if (!owned || saving) return;
    const appointmentAt = localInputToIso(apptAt);
    if (!appointmentAt) { toast('请选择有效的到店时间', 'error'); return; }
    // R4-02：保存预约同样刷新详情快照，先作废进行中的旧分页请求
    invalidateFollowupRequests();
    setFollowupsLoading(false);
    setSaving(true);
    try {
      await crmPoolApi.appointment(owned.id, { appointmentAt, appointmentNote: apptNote, nextFollowupAt: localInputToIso(nextFollowup) });
      toast(`预约已保存：${formatDateTime(appointmentAt)}`, 'success');
      setApptNote('');
      await onReload();
    } catch (error) {
      toast(errorText(error, '保存预约失败，请稍后重试'), 'error');
    } finally { setSaving(false); }
  }

  async function claimFromDetail() {
    if (!pool || busy) return;
    // R4-02：领取后刷新详情，作废旧分页请求
    invalidateFollowupRequests();
    setFollowupsLoading(false);
    setClaimError('');
    try {
      await crmPoolApi.claim(pool.id);
      toast('领取成功：已解锁完整手机号，24 小时内请完成首次跟进', 'success');
      await onReload();
    } catch (error) {
      const msg = errorText(error, '领取失败，请刷新后重试');
      setClaimError(error instanceof ApiError && error.status === 409 ? `领取冲突（409）：${msg}（已刷新当前客户状态）` : msg);
      toast(msg, 'error');
      await onReload();
    }
  }

  return (
    <div className="crm-detail" data-testid="crm-lead-detail">
      <button type="button" className="crm-back-btn" onClick={onBack} data-testid="crm-detail-back">‹ 返回列表</button>
      <section className="card crm-lead-hero" data-testid="crm-lead-card">
        <div className="crm-lead-top">
          <div className="crm-lead-ident">
            <span className={`crm-avatar${owned?.pool_status === 'invalid_stopped' ? ' is-gray' : ''}`}>{String(owned ? owned.name : (pool?.name_masked || '*')).slice(0, 1)}</span>
            <div>
              <h2>{owned ? owned.name : (pool?.name_masked || '—')}
                <span className={`crm-badge crm-badge-${owned ? statusTone(owned.pool_status) : 'info'}`} data-testid="crm-lead-status">
                  {owned ? owned.pool_status_label : '公海 · 脱敏'}
                </span>
                {owned?.overdue ? <span className="crm-badge crm-badge-danger" data-testid="crm-lead-overdue">逾期未跟进</span> : null}
              </h2>
              <div className="crm-lead-sub">{owned ? `${owned.source_channel} · 合并 ${owned.order_count} 笔订单${owned.ticket_types.length ? ` · ${owned.ticket_types.join(' / ')}` : ''}` : `${pool?.source_channel} · 合并 ${pool?.order_count} 笔订单`}</div>
            </div>
          </div>
        </div>
        <div className="crm-phone-box">
          {perms.can_view_phone && owned ? (
            <>
              <div>
                <span>手机号（已解锁）</span>
                <strong className="crm-phone-full" data-testid="crm-lead-phone">{owned.phone}</strong>
              </div>
              <button type="button" className="btn btn-primary crm-btn crm-dial-btn" data-testid="crm-dial-btn" disabled={owned.pool_status !== 'claimed'} onClick={() => {
                // B4：由服务端明确的 dialPolicy + 单条 is_synthetic 决定外呼策略；合成客户/试点模式在任何终端一律仅走模拟拨号弹层
                const dialPolicy = detail.dialPolicy || data.dialPolicy;
                const synthetic = owned.is_synthetic !== false;
                const realDialAllowed = dialPolicy.mode === 'tel' && !synthetic;
                if (realDialAllowed) {
                  window.location.href = `tel:${owned.phone}`;
                  return;
                }
                const hint = synthetic
                  ? '当前为合成数据试点，仅界面模拟拨号，不发起真实外呼、不产生话费。'
                  : '当前为模拟拨号模式，仅界面模拟，不发起真实外呼、不产生话费。';
                setSheet({ type: 'dialer', phone: owned.phone, name: owned.name, stage: 'calling', hint });
                window.setTimeout(() => {
                  setSheet((current) => (current && current.type === 'dialer' ? { ...current, stage: 'talking' } : current));
                }, 700);
              }}><PhoneCall size={16} />一键拨号</button>
            </>
          ) : (
            <div>
              <span>手机号（领取前脱敏）</span>
              <strong className="crm-phone-full" data-testid="crm-lead-phone">{pool?.phone_masked || '—'}</strong>
            </div>
          )}
        </div>
        <div className="crm-meta-grid">
          {owned ? (
            <>
              <div><span>领取时间</span><strong>{formatDateTime(owned.claimed_at)}</strong></div>
              <div><span>最近到店</span><strong>{formatDateTime(owned.last_visit_at)}</strong></div>
              <div><span>意向 / 下次跟进</span><strong>{owned.intent_label} · {shortTime(owned.next_followup_at)}</strong></div>
              <div><span>预约到店</span><strong>{owned.appointment_at ? `${formatDateTime(owned.appointment_at)}${owned.appointment_note ? ` · ${owned.appointment_note}` : ''}` : '未预约'}</strong></div>
              <div><span>最近跟进</span><strong>{formatDateTime(owned.last_followup_at)}</strong></div>
              <div><span>归属人</span><strong>{owned.owner_name || '—'}</strong></div>
            </>
          ) : (
            <>
              <div><span>合并订单</span><strong>{pool?.order_count} 笔{pool?.ticket_types.length ? ` · ${pool.ticket_types.join(' / ')}` : ''}</strong></div>
              <div><span>最近到店</span><strong>{formatDateTime(pool?.last_visit_at)}</strong></div>
              <div><span>冷却状态</span><strong>{pool?.cooldown_until ? `冷却至 ${formatDateTime(pool.cooldown_until)}` : '可领取'}</strong></div>
              <div><span>手机号</span><strong>领取后解锁并支持一键拨号</strong></div>
            </>
          )}
        </div>
        {pool ? (
          <div className="crm-detail-claim">
            <p className="crm-muted">领取后可查看完整手机号并支持一键拨号；每位客户仅可由一位同事领取跟进。{pool.original_claimer_blocked ? '你作为原领取人 7 天内不可重领该客户。' : ''}</p>
            <button type="button" className="btn btn-primary crm-btn crm-btn-block" data-testid="crm-claim-btn" disabled={busy || !pool.claimable} onClick={() => void claimFromDetail()}>
              {busy ? '领取中…' : !pool.claimable
                ? pool.claim_block_reason === 'OVERDUE_CLAIM_BLOCKED' ? '名下有逾期客户，暂不可领取'
                  : pool.claim_block_reason === 'CAPACITY_LIMIT_REACHED' ? '在库已满，暂不可领取'
                    : pool.claim_block_reason === 'COOLDOWN_ACTIVE' ? (pool.original_claimer_blocked ? '原领取人 7 天内不可领' : '冷却中，暂不可领取')
                      : '暂不可领取'
                : '领取该客户'}
            </button>
            {!pool.claimable && pool.claim_block_message ? <p className="crm-muted" data-testid="crm-claim-block-reason">{pool.claim_block_message}</p> : null}
            {claimError ? <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-detail-claim-error"><AlertTriangle size={15} /><span>{claimError}</span></div> : null}
          </div>
        ) : null}
      </section>

      {owned?.pool_status === 'invalid_stopped' ? (
        <div className="crm-banner crm-banner-warn" data-testid="crm-invalid-banner">
          <ShieldAlert size={16} /><span>该客户已标记「{owned.frozen_reason || '无效/拒联'}」并停止联系：不占在库名额、不再退回公海或重新分配，防止反复打扰。</span>
        </div>
      ) : null}
      {owned?.pool_status === 'converted' ? (
        <div className="crm-banner crm-banner-ok" data-testid="crm-converted-banner">
          <CheckCircle2 size={16} /><span>该客户已标记成交：不占在库名额、不再参与自动回收，历史跟进完整保留。</span>
        </div>
      ) : null}

      {owned?.pool_status === 'claimed' && perms.can_followup ? (
        <>
          <section className="card crm-detail-card" ref={followupCardRef} data-testid="crm-followup-card">
            <div className="crm-card-head"><h3>记录本次跟进</h3><span className="crm-muted">拨打结果必填；空号/明确拒联保存后自动停联</span></div>
            <div className="crm-field">
              <label>拨打结果</label>
              <div className="crm-chips" role="group" aria-label="拨打结果">
                {data.dictionaries.followupResults.map((item) => {
                  const danger = item.value === 'invalid_number' || item.value === 'refused';
                  return (
                    <button key={item.value} type="button" data-result={item.value} data-testid={`crm-result-${item.value}`}
                      className={`crm-chip${danger ? ' is-danger' : ''}${result === item.value ? ' is-selected' : ''}`}
                      onClick={() => setResult(item.value)}>{item.label}</button>
                  );
                })}
              </div>
            </div>
            <div className="crm-field">
              <label>意向等级</label>
              <div className="crm-chips" role="group" aria-label="意向等级">
                {data.dictionaries.intentLevels.filter((item) => item.value !== '').map((item) => (
                  <button key={item.value} type="button" data-testid={`crm-intent-${item.value}`}
                    className={`crm-chip${intent === item.value ? ' is-selected' : ''}`} onClick={() => setIntent(item.value)}>{item.label}</button>
                ))}
              </div>
            </div>
            <div className="crm-field">
              <label htmlFor="crm-followup-note">跟进记录</label>
              <textarea id="crm-followup-note" className="input crm-textarea" data-testid="crm-followup-note" rows={3} maxLength={1000}
                placeholder="例如：客户想了解亲子体验课，约周六上午到店" value={note} onChange={(event) => setNote(event.target.value)} />
            </div>
            <div className="crm-field">
              <label htmlFor="crm-followup-next">下次跟进时间</label>
              <input id="crm-followup-next" className="input" type="datetime-local" data-testid="crm-followup-next" value={nextFollowup} onChange={(event) => setNextFollowup(event.target.value)} />
            </div>
            {followupError ? (
              <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-followup-error">
                <AlertTriangle size={15} />
                <div className="crm-followup-error-actions">
                  <span>{followupError}</span>
                  <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-followup-retry" disabled={saving} onClick={() => void saveFollowup()}>重试提交</button>
                </div>
              </div>
            ) : null}
            <button type="button" className="btn btn-primary crm-btn crm-btn-block" data-testid="crm-save-followup" disabled={saving} onClick={() => void saveFollowup()}>{saving ? '保存中…' : '保存跟进'}</button>
          </section>

          <section className="card crm-detail-card" data-testid="crm-appointment-card">
            <div className="crm-card-head"><h3>预约到店</h3><span className="crm-muted">{owned.appointment_at ? `已预约 ${formatDateTime(owned.appointment_at)}` : '未预约'}</span></div>
            <div className="crm-field-row">
              <div className="crm-field"><label htmlFor="crm-appt-at">到店时间</label><input id="crm-appt-at" className="input" type="datetime-local" data-testid="crm-appointment-time" value={apptAt} onChange={(event) => setApptAt(event.target.value)} /></div>
              <div className="crm-field"><label htmlFor="crm-appt-note">预约备注</label><input id="crm-appt-note" className="input" data-testid="crm-appointment-note" maxLength={500} placeholder="例如：亲子体验课，提前 10 分钟到前台" value={apptNote} onChange={(event) => setApptNote(event.target.value)} /></div>
            </div>
            <button type="button" className="btn btn-blue crm-btn crm-btn-block" data-testid="crm-save-appointment" disabled={saving} onClick={() => void saveAppointment()}>{saving ? '保存中…' : '保存预约'}</button>
          </section>

          <section className="card crm-detail-card">
            <div className="crm-card-head"><h3>客户流转</h3><span className="crm-muted">退回冷却 3 天 / 原领取人 7 天；停联客户永不再分配</span></div>
            <div className="crm-action-grid">
              {perms.can_convert ? <button type="button" className="btn btn-primary crm-btn" data-testid="crm-convert-btn" onClick={() => setSheet({ type: 'convert', leadId: owned.id, note: '' })}><CheckCircle2 size={15} />标记已成交</button> : null}
              <button type="button" className="btn btn-secondary crm-btn" data-testid="crm-return-btn" onClick={() => setSheet({ type: 'return', leadId: owned.id, reason: '' })}><RotateCcw size={15} />退回公海</button>
              <button type="button" className="btn btn-danger-ghost crm-btn" data-testid="crm-stop-btn" onClick={() => setSheet({ type: 'stop', leadId: owned.id, reason: '' })}><PhoneOff size={15} />空号 / 拒联停联</button>
            </div>
          </section>
        </>
      ) : null}

      {owned ? (
        <section className="card crm-detail-card" data-testid="crm-timeline">
          <div className="crm-card-head">
            <h3 data-testid="crm-timeline-title">历史记录（{followupsTotal}）</h3>
            <span className="crm-muted" data-testid="crm-timeline-meta">{followups.length < followupsTotal ? `已加载 ${followups.length}/${followupsTotal} 条 · ` : ''}跟进、预约与流转全程留痕</span>
          </div>
          {followups.length === 0 ? <div className="crm-empty">暂无跟进记录。{owned.pool_status === 'claimed' ? '24 小时内请完成首次跟进。' : ''}</div> : (
            <ol className="crm-timeline">
              {followups.map((item) => (
                <li key={item.id} data-testid="crm-timeline-item" className={`crm-timeline-item${item.kind === 'appointment' ? ' is-appt' : ''}${item.result === 'invalid_number' || item.result === 'refused' ? ' is-danger' : ''}`}>
                  <time>{formatDateTime(item.created_at)} · {item.actor_name || item.actor_id}</time>
                  <strong>
                    {item.kind === 'appointment' ? `预约到店 · ${formatDateTime(item.appointment_at)}` : `${item.result_label || item.result}${item.intent_level ? ` · 意向${item.intent_label}` : ''}`}
                  </strong>
                  {item.note ? <div>{item.note}</div> : null}
                  {item.appointment_note ? <div>备注：{item.appointment_note}</div> : null}
                  {item.kind === 'followup' && item.next_followup_at ? <div className="crm-muted">下次跟进：{formatDateTime(item.next_followup_at)}</div> : null}
                </li>
              ))}
            </ol>
          )}
          {followupsHasMore ? (
            <div className="crm-timeline-more">
              <button type="button" className="btn btn-secondary crm-btn crm-btn-block" data-testid="crm-followups-load-more" disabled={followupsLoading} onClick={() => void loadMoreFollowups()}>
                {followupsLoading ? '加载中…' : '加载更多历史记录'}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/* ------------------------------ 员工端主视图 ------------------------------ */

function EmployeeWorkbench({ data, onRefresh, toast }: { data: CrmPoolBootstrap; onRefresh: () => Promise<void>; toast: ToastFn }) {
  // P0：统一工作台默认「今日待跟进」；兼容旧链接 ?crmTab=pool|mine|today（含 hash 深链查询串）
  const [tab, setTab] = useState<TabKey>(() => resolveCrmTab(window.location.search, window.location.hash));
  // 「客户公海」为内部入口：从统一工作台的某个分区进入后，「返回统一工作台」回到进入前的分区（默认今日待跟进）
  const returnTabRef = useRef<TabKey>('today');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CrmPoolLeadDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [sheetError, setSheetError] = useState('');
  const [poolItems, setPoolItems] = useState<CrmPoolLeadPoolItem[]>(data.pool);
  const [poolPaging, setPoolPaging] = useState(data.poolPaging);
  const [poolFilters, setPoolFilters] = useState({ source: data.poolPaging.source || '', search: data.poolPaging.search || '' });
  const [searchInput, setSearchInput] = useState(data.poolPaging.search || '');
  const [sourceInput, setSourceInput] = useState(data.poolPaging.source || '');
  const [poolLoading, setPoolLoading] = useState(false);
  const [poolError, setPoolError] = useState('');
  const [poolConflictMsg, setPoolConflictMsg] = useState('');
  // N7：历史已流转客户独立分页（默认 30 条），与最多 20 条全量在库客户分离
  const [historyItems, setHistoryItems] = useState<CrmPoolLeadOwned[]>(data.myHistory || []);
  const [historyPaging, setHistoryPaging] = useState(data.myHistoryPaging || { page: 1, pageSize: 30, total: (data.myHistory || []).length, hasMore: false });
  const scrollPosRef = useRef(0);
  const restoreScrollRef = useRef<number | null>(null);

  useEffect(() => {
    setHistoryItems(data.myHistory || []);
    setHistoryPaging(data.myHistoryPaging || { page: 1, pageSize: 30, total: (data.myHistory || []).length, hasMore: false });
  }, [data]);

  useEffect(() => { setSheetError(''); }, [sheet?.type]);

  const loadHistory = useCallback(async (page: number) => {
    try {
      const res = await crmPoolApi.pool({ page: Math.max(1, page), pageSize: 30, status: 'history' });
      setHistoryItems(res.items as CrmPoolLeadOwned[]);
      setHistoryPaging({ page: res.page, pageSize: res.pageSize, total: res.total, hasMore: res.hasMore });
    } catch (error) {
      toast(errorText(error, '历史客户加载失败，请稍后重试'), 'error');
    }
  }, [toast]);

  const loadPool = useCallback(async (options: {
    page?: number; source?: string; search?: string; silent?: boolean; restoreY?: number | null;
  } = {}) => {
    const page = Math.max(1, options.page ?? 1);
    const source = options.source ?? '';
    const search = options.search ?? '';
    if (!options.silent) setPoolLoading(true);
    setPoolError('');
    try {
      const res = await crmPoolApi.pool({ page, pageSize: POOL_PAGE_SIZE, source, search, status: 'pool' });
      const nextItems = (res.items as CrmPoolLeadPoolItem[]).filter((item) => item.pool_status === 'pool');
      setPoolItems(nextItems);
      setPoolPaging({ page: res.page, pageSize: res.pageSize, total: res.total, hasMore: res.hasMore, source, search });
      if (options.restoreY != null) {
        const y = options.restoreY;
        requestAnimationFrame(() => { requestAnimationFrame(() => window.scrollTo(0, y)); });
      }
    } catch (error) {
      if (!options.silent) setPoolError(errorText(error, '公海列表加载失败，请稍后重试'));
    } finally {
      if (!options.silent) setPoolLoading(false);
    }
  }, []);

  const activeLeads = useMemo(() => data.myLeads.filter((lead) => lead.pool_status === 'claimed'), [data.myLeads]);
  const todayIds = useMemo(() => new Set([...data.todayFollowupIds, ...data.todayAppointmentIds]), [data.todayFollowupIds, data.todayAppointmentIds]);
  const todayLeads = useMemo(() => activeLeads.filter((lead) => todayIds.has(lead.id)), [activeLeads, todayIds]);
  // P0：逾期视图直接使用服务端已判定的逾期客户（24h 未首跟 / 连续 7 天未跟），不新增后端接口与数据结构
  const overdueLeads = useMemo(() => activeLeads.filter((lead) => lead.overdue), [activeLeads]);
  const closedLeads = historyItems;

  const loadDetail = useCallback(async (id: string, { silent = false } = {}) => {
    if (!silent) { setDetail(null); setDetailLoading(true); }
    try {
      const next = await crmPoolApi.lead(id);
      setDetail(next);
    } catch (error) {
      toast(errorText(error, '客户详情加载失败，可能已被回收或无权查看'), 'error');
      setDetailId(null); setDetail(null);
    } finally { setDetailLoading(false); }
  }, [toast]);

  function openDetail(id: string) {
    if (!detailId) scrollPosRef.current = window.scrollY;
    setDetailId(id);
    void loadDetail(id);
    if (window.innerWidth < 1080) {
      requestAnimationFrame(() => window.scrollTo(0, 0));
    }
  }
  function backToList() {
    const restoreY = scrollPosRef.current;
    restoreScrollRef.current = restoreY;
    setDetailId(null); setDetail(null);
    void onRefresh();
    void loadPool({ page: poolPaging.page, source: poolFilters.source, search: poolFilters.search, silent: true, restoreY });
  }
  useEffect(() => {
    if (detailId !== null || restoreScrollRef.current === null) return;
    const y = restoreScrollRef.current;
    restoreScrollRef.current = null;
    requestAnimationFrame(() => { requestAnimationFrame(() => window.scrollTo(0, y)); });
  }, [detailId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (sheet) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (event.key === 'Escape' && detailId) {
        event.preventDefault();
        backToList();
        return;
      }
      if (window.innerWidth < 1080) return;
      if (event.key !== 'j' && event.key !== 'k' && event.key !== 'J' && event.key !== 'K') return;
      const list = tab === 'today' ? todayLeads : tab === 'overdue' ? overdueLeads : tab === 'mine' ? [...activeLeads, ...closedLeads] : poolItems;
      if (list.length === 0) return;
      event.preventDefault();
      const idx = detailId ? list.findIndex((item) => item.id === detailId) : -1;
      const delta = event.key === 'j' || event.key === 'J' ? 1 : -1;
      const nextIdx = idx < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, idx + delta));
      const nextItem = list[nextIdx];
      if (nextItem && nextItem.id !== detailId) openDetail(nextItem.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
  async function reloadAll() {
    await onRefresh();
    if (detailId) await loadDetail(detailId, { silent: true });
  }

  function applyFilters() {
    const next = { source: sourceInput, search: searchInput.trim() };
    setPoolFilters(next);
    void loadPool({ page: 1, ...next });
  }
  function resetFilters() {
    setSourceInput('');
    setSearchInput('');
    setPoolFilters({ source: '', search: '' });
    void loadPool({ page: 1, source: '', search: '' });
  }
  function openTab(key: TabKey) {
    if (key !== 'pool') returnTabRef.current = key;
    setTab(key);
    setDetailId(null);
    setDetail(null);
    setPoolConflictMsg('');
    if (key === 'pool') {
      void loadPool({ page: poolPaging.page, source: poolFilters.source, search: poolFilters.search, silent: true });
    }
  }
  function leavePool() {
    setDetailId(null);
    setDetail(null);
    setPoolConflictMsg('');
    setTab(returnTabRef.current || 'today');
  }

  async function claim(id: string) {
    if (busy) return;
    setBusy(true);
    setPoolConflictMsg('');
    try {
      await crmPoolApi.claim(id);
      toast('领取成功：已解锁完整手机号，24 小时内请完成首次跟进', 'success');
      await onRefresh();
      await loadPool({ page: poolPaging.page, source: poolFilters.source, search: poolFilters.search, silent: true });
      openDetail(id);
    } catch (error) {
      const msg = errorText(error, '领取失败，请稍后重试');
      const isConflict = error instanceof ApiError && (error.status === 409 || error.code === 'LEAD_ALREADY_CLAIMED');
      setPoolConflictMsg(isConflict ? `领取冲突（409）：${msg}，已刷新当前列表，请改领其他客户。` : msg);
      toast(msg, 'error');
      await onRefresh();
      await loadPool({ page: poolPaging.page, source: poolFilters.source, search: poolFilters.search, silent: true });
    } finally { setBusy(false); }
  }

  function endDial() {
    setSheet(null);
    toast('通话已结束（模拟），请记录本次跟进结果', 'info');
    window.setTimeout(() => {
      const card = document.querySelector('[data-testid="crm-followup-card"]');
      card?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 60);
  }

  async function confirmReturn(sheetState: Extract<SheetState, { type: 'return' }>) {
    if (!sheetState.reason) { setSheetError('请先选择退回原因'); return; }
    if (busy) return;
    setBusy(true);
    setSheetError('');
    try {
      await crmPoolApi.returnLead(sheetState.leadId, sheetState.reason);
      setSheet(null);
      setSheetError('');
      toast(`已退回公海（${sheetState.reason}）：全局冷却 3 天，你 7 天内不可再领`, 'success');
      setDetailId(null); setDetail(null);
      openTab('mine');
      await onRefresh();
    } catch (error) { setSheetError(errorText(error, '退回失败，请稍后重试')); }
    finally { setBusy(false); }
  }
  async function confirmStop(sheetState: Extract<SheetState, { type: 'stop' }>) {
    if (!sheetState.reason) { setSheetError('请先选择停联原因'); return; }
    if (busy) return;
    setBusy(true);
    setSheetError('');
    try {
      await crmPoolApi.stopLead(sheetState.leadId, sheetState.reason);
      setSheet(null);
      setSheetError('');
      toast(`已标记「${sheetState.reason}」：停止联系且不再分配公海`, 'success');
      await reloadAll();
    } catch (error) { setSheetError(errorText(error, '停联操作失败，请稍后重试')); }
    finally { setBusy(false); }
  }
  async function confirmConvert(sheetState: Extract<SheetState, { type: 'convert' }>) {
    if (busy) return;
    setBusy(true);
    setSheetError('');
    try {
      await crmPoolApi.convertLead(sheetState.leadId, sheetState.note);
      setSheet(null);
      setSheetError('');
      toast('已标记成交：释放在库名额，不再自动回收', 'success');
      await reloadAll();
    } catch (error) { setSheetError(errorText(error, '标记成交失败，请稍后重试')); }
    finally { setBusy(false); }
  }

  const poolFull = data.capacity.held >= data.capacity.limit;
  const totalPages = Math.max(1, Math.ceil(poolPaging.total / Math.max(1, poolPaging.pageSize)));

  return (
    <div className="crm-employee" data-testid="crm-employee">
      <div className="crm-strip" aria-label="在库与今日概览">
        <div className="crm-stat"><span>在库</span><strong data-testid="crm-capacity-held">{data.capacity.held}/{data.capacity.limit}</strong></div>
        <div className="crm-stat"><span>今日待跟</span><strong data-testid="crm-today-count">{todayLeads.filter((lead) => data.todayFollowupIds.includes(lead.id)).length}<em>人</em></strong></div>
        <div className="crm-stat"><span>预约到店</span><strong data-testid="crm-appt-count">{activeLeads.filter((lead) => data.todayAppointmentIds.includes(lead.id)).length}<em>个</em></strong></div>
        <div className="crm-stat"><span>逾期</span><strong data-testid="crm-overdue-count" className={data.overdue.blocked ? 'is-danger' : ''}>{data.overdue.total}<em>人</em></strong></div>
      </div>

      {data.overdue.blocked ? (
        <div className="crm-banner crm-banner-danger" data-testid="crm-overdue-banner" role="alert">
          <AlertTriangle size={16} />
          <span>名下有 <strong>{data.overdue.total}</strong> 个逾期未跟进客户（24h 未首跟 {data.overdue.noFirst} · 连续 7 天未跟 {data.overdue.noFollowup}），已暂停领取新客户；请先跟进消化。</span>
          {tab !== 'overdue' && !detailId ? <button type="button" className="crm-link-btn" data-testid="crm-overdue-view-btn" onClick={() => openTab('overdue')}>查看逾期 ›</button> : null}
        </div>
      ) : null}

      <div className={`crm-split-workspace${detailId ? ' has-detail' : ''}`}>
        <div className="crm-split-list">
          <div className="crm-tabs" role="tablist" aria-label="统一工作台分区">
            {CRM_WORKBENCH_TABS.map((item) => {
              const count = item.key === 'today' ? todayLeads.length : item.key === 'overdue' ? overdueLeads.length : activeLeads.length;
              return (
                <button key={item.key} type="button" role="tab" aria-selected={tab === item.key} data-testid={`crm-tab-${item.key}`}
                  className={tab === item.key ? 'is-active' : ''} onClick={() => openTab(item.key)}>
                  <span>{item.label}</span><span className="crm-tab-count" data-testid={`crm-tab-${item.key}-count`}>{count}</span>
                </button>
              );
            })}
          </div>
          {/* P0：「客户公海」收为内部入口（不占一级菜单、不占工作台主分区），旧链接 ?crmTab=pool 仍直接进入此视图 */}
          <button type="button" className={`crm-pool-entry${tab === 'pool' ? ' is-active' : ''}`} data-testid="crm-pool-entry"
            aria-current={tab === 'pool' ? 'page' : undefined} onClick={() => openTab('pool')}>
            <span className="crm-pool-entry-icon"><Users size={16} /></span>
            <span className="crm-pool-entry-text">
              <strong>{CRM_POOL_ENTRY_LABEL} <em>内部入口</em></strong>
              <span>领取前仅显示脱敏信息 · 在库 {data.capacity.held}/{data.capacity.limit}</span>
            </span>
            <span className="crm-chevron">›</span>
          </button>

          {tab === 'today' ? (
            <div data-testid="crm-today-panel">
              <div className="crm-section-title"><h3>今日待跟进（{todayLeads.length}）</h3><span>优先处理 24h 内首跟与今日预约</span></div>
              {todayLeads.length === 0 ? <div className="card crm-empty">今日暂无待跟进客户；可经上方「{CRM_POOL_ENTRY_LABEL}」内部入口领取新客户，或查看「我的客户」中的在库客户。</div> : (
                <div className="crm-list">
                  {todayLeads.map((lead) => {
                    const apptToday = data.todayAppointmentIds.includes(lead.id);
                    return (
                      <button key={lead.id} type="button" className={`card crm-lead-row${detailId === lead.id ? ' is-selected' : ''}`} data-testid="crm-today-item" onClick={() => openDetail(lead.id)}>
                        <div className="crm-lead-main">
                          <strong>{lead.name} {lead.overdue ? <span className="crm-badge crm-badge-danger">逾期</span> : null}{apptToday ? <span className="crm-badge crm-badge-ok">今日预约 {lead.appointment_at ? shortTime(lead.appointment_at).slice(6) : ''}</span> : null}</strong>
                          <span>下次跟进 {shortTime(lead.next_followup_at)} · 意向{lead.intent_label} · {lead.source_channel}</span>
                        </div>
                        <span className="crm-chevron">›</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : tab === 'overdue' ? (
            <div data-testid="crm-overdue-panel">
              <div className="crm-section-title"><h3>逾期未跟进（{overdueLeads.length}）</h3><span>24 小时内未首跟 / 连续 7 天未跟进 · 逾期期间暂停领取新客户</span></div>
              {overdueLeads.length === 0 ? <div className="card crm-empty">暂无逾期客户；请保持 24 小时内完成首次跟进，并及时记录每次跟进。</div> : (
                <div className="crm-list" data-testid="crm-overdue-list">
                  {overdueLeads.map((lead) => (
                    <button key={lead.id} type="button" className={`card crm-lead-row${detailId === lead.id ? ' is-selected' : ''}`} data-testid="crm-overdue-item" onClick={() => openDetail(lead.id)}>
                      <div className="crm-lead-main">
                        <strong>{lead.name} <span className="crm-badge crm-badge-danger">逾期</span><span className="crm-badge crm-badge-warn">{overdueReasonLabel(lead.overdue_kind)}</span></strong>
                        <span>领取 {shortTime(lead.claimed_at)} · 最近跟进 {shortTime(lead.last_followup_at)} · 下次跟进 {shortTime(lead.next_followup_at)}</span>
                        <span className="crm-lead-meta">{lead.phone_masked} · {lead.source_channel} · 意向{lead.intent_label}</span>
                      </div>
                      <span className="crm-chevron">›</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : tab === 'pool' ? (
            <div data-testid="crm-pool-panel">
              <button type="button" className="crm-back-btn" data-testid="crm-pool-back" onClick={leavePool}>‹ 返回统一工作台</button>
              <div className={`crm-banner ${poolFull ? 'crm-banner-warn' : 'crm-banner-info'}`} data-testid="crm-pool-capacity-banner">
                <ShieldAlert size={16} />
                <span>
                  <span className="crm-capacity-pill" data-testid="crm-capacity-inline">在库 {data.capacity.held}/{data.capacity.limit}</span>
                  {poolFull ? ' · 已达保留上限 20 人，请先跟进、成交、停联或退回后再领取。' : ' · 领取前仅显示脱敏信息，领取成功后才解锁完整手机号。'}
                  {data.overdue.blocked ? ' 名下有逾期客户，暂不可领取。' : ''}
                </span>
              </div>
              {poolConflictMsg ? (
                <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-pool-conflict" style={{ marginTop: 8 }}>
                  <AlertTriangle size={15} /><span>{poolConflictMsg}</span>
                </div>
              ) : null}
              <div className="card crm-pool-filters" data-testid="crm-pool-filters" style={{ marginTop: 8 }}>
                <div className="crm-field crm-pool-search-field">
                  <label htmlFor="crm-pool-search">搜索客户</label>
                  <input id="crm-pool-search" className="input" data-testid="crm-pool-search" value={searchInput} maxLength={50}
                    placeholder="脱敏姓名 / 手机号后四位 / 来源" onChange={(event) => setSearchInput(event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); applyFilters(); } }} />
                </div>
                <div className="crm-field crm-pool-source-field">
                  <label htmlFor="crm-pool-source">来源渠道</label>
                  <select id="crm-pool-source" className="input" data-testid="crm-pool-source" value={sourceInput} onChange={(event) => {
                    const value = event.target.value;
                    setSourceInput(value);
                    const next = { source: value, search: searchInput.trim() };
                    setPoolFilters(next);
                    void loadPool({ page: 1, ...next });
                  }}>
                    <option value="">全部来源</option>
                    {CRM_SOURCE_FILTERS.map((source) => <option key={source} value={source}>{source}</option>)}
                  </select>
                </div>
                <div className="crm-btn-row crm-pool-filter-actions">
                  <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-pool-search-btn" disabled={poolLoading} onClick={applyFilters}>筛选</button>
                  <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-reset-btn" disabled={poolLoading} onClick={resetFilters}>重置</button>
                </div>
              </div>
              <div className="crm-section-title">
                <h3>可领取公海客户（<span data-testid="crm-pool-total">{poolPaging.total}</span>）</h3>
                <span>共 {poolPaging.total} 位 · 按手机号去重 · 每页 {poolPaging.pageSize} 位</span>
              </div>
              {poolError ? <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-pool-error"><AlertTriangle size={15} /><span>{poolError}</span></div> : null}
              {poolLoading ? <div className="card crm-empty">正在加载公海客户…</div> : poolItems.length === 0 ? <div className="card crm-empty">公海暂无符合条件的客户。{data.actor.canImport && data.dialPolicy?.syntheticOnly ? '可在「管理看板 → 模拟批次导入」导入合成数据。' : ''}</div> : (
                <div className="crm-list" data-testid="crm-pool-list">
                  {poolItems.map((item) => {
                    const blockReason = item.claim_block_reason || '';
                    const disabled = busy || !item.claimable;
                    const label = busy ? '处理中…'
                      : blockReason === 'COOLDOWN_ACTIVE' ? '冷却中'
                        : blockReason === 'CAPACITY_LIMIT_REACHED' ? '在库已满'
                          : blockReason === 'OVERDUE_CLAIM_BLOCKED' ? '有逾期客户'
                            : '领取';
                    return (
                      <article key={item.id} className={`card crm-lead-row crm-pool-item${detailId === item.id ? ' is-selected' : ''}`} data-testid="crm-pool-item" data-lead-id={item.id}>
                        <div className="crm-lead-main">
                          <strong>{item.name_masked}
                            <span className="crm-badge crm-badge-info">公海 · 脱敏</span>
                            {item.cooldown_active ? <span className="crm-badge crm-badge-warn">冷却至 {shortTime(item.cooldown_until)}</span> : null}
                            {item.original_claimer_blocked ? <span className="crm-badge crm-badge-warn">原领取人 7 天内不可领</span> : null}
                          </strong>
                          <span className="crm-phone-line">手机 <span className="crm-phone-masked" data-testid="crm-pool-phone">{item.phone_masked}</span> · {item.source_channel}</span>
                          <span className="crm-lead-meta">合并 {item.order_count} 笔{item.ticket_types.length ? `（${item.ticket_types.join(' / ')}）` : ''} · 最近到店 {formatDateTime(item.last_visit_at).slice(0, 10)}</span>
                          {disabled && item.claim_block_message && blockReason !== 'COOLDOWN_ACTIVE' ? <span className="crm-lead-warn">{item.claim_block_message}</span> : null}
                        </div>
                        <div className="crm-pool-actions">
                          <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-detail-btn" onClick={() => openDetail(item.id)}>详情</button>
                          <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-claim-btn" disabled={disabled}
                            title={disabled ? (item.claim_block_message || '暂不可领取') : ''} onClick={() => void claim(item.id)}>
                            {label}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
              <div className="crm-pager" data-testid="crm-pool-pager">
                <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-prev"
                  disabled={poolLoading || poolPaging.page <= 1}
                  onClick={() => void loadPool({ page: poolPaging.page - 1, source: poolFilters.source, search: poolFilters.search })}>‹ 上一页</button>
                <span className="crm-pager-info" data-testid="crm-pool-page-info">第 {poolPaging.page} / {totalPages} 页 · 共 {poolPaging.total} 位</span>
                <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-next"
                  disabled={poolLoading || !poolPaging.hasMore}
                  onClick={() => void loadPool({ page: poolPaging.page + 1, source: poolFilters.source, search: poolFilters.search })}>下一页 ›</button>
              </div>
            </div>
          ) : (
            <div data-testid="crm-mine-panel">
              <div className="crm-section-title"><h3>跟进中（{activeLeads.length}）</h3><span>在库 {data.capacity.held}/{data.capacity.limit}</span></div>
              {activeLeads.length === 0 ? <div className="card crm-empty">暂无在库客户，请从上方「{CRM_POOL_ENTRY_LABEL}」内部入口领取一位吧。</div> : (
                <div className="crm-list" data-testid="crm-mine-list">
                  {activeLeads.map((lead) => (
                    <button key={lead.id} type="button" className={`card crm-lead-row${detailId === lead.id ? ' is-selected' : ''}`} data-testid="crm-mine-item" onClick={() => openDetail(lead.id)}>
                      <div className="crm-lead-main">
                        <strong>{lead.name} <span className={`crm-badge crm-badge-${statusTone(lead.pool_status)}`}>{lead.pool_status_label}</span>{lead.overdue ? <span className="crm-badge crm-badge-danger">逾期</span> : null}</strong>
                        <span>{lead.source_channel} · 约 {lead.order_count} 单 · 下次跟进 {shortTime(lead.next_followup_at)}</span>
                        <span className="crm-lead-meta">{lead.phone_masked}{lead.appointment_at ? ` · 已预约 ${shortTime(lead.appointment_at)}` : ''}</span>
                      </div>
                      <span className="crm-chevron">›</span>
                    </button>
                  ))}
                </div>
              )}
              {closedLeads.length > 0 ? (
                <>
                  <div className="crm-section-title"><h3>已成交 / 无效停联（{historyPaging.total}）</h3><span>不占在库名额 · 独立分页每页 {historyPaging.pageSize} 条</span></div>
                  <div className="crm-list">
                    {closedLeads.map((lead) => (
                      <button key={lead.id} type="button" className={`card crm-lead-row${detailId === lead.id ? ' is-selected' : ''}`} data-testid="crm-closed-item" onClick={() => openDetail(lead.id)}>
                        <div className="crm-lead-main">
                          <strong>{lead.name} <span className={`crm-badge crm-badge-${statusTone(lead.pool_status)}`}>{lead.pool_status_label}</span></strong>
                          <span>{lead.pool_status === 'invalid_stopped' ? `停联原因：${lead.frozen_reason || '无效/拒联'}` : `成交于 ${shortTime(lead.updated_at)}`} · {lead.phone_masked}</span>
                        </div>
                        <span className="crm-chevron">›</span>
                      </button>
                    ))}
                  </div>
                  {historyPaging.total > historyPaging.pageSize ? (
                    <div className="crm-pager" data-testid="crm-history-pager">
                      <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-history-prev"
                        disabled={historyPaging.page <= 1} onClick={() => void loadHistory(historyPaging.page - 1)}>‹ 上一页</button>
                      <span className="crm-pager-info" data-testid="crm-history-page-info">第 {historyPaging.page} / {Math.max(1, Math.ceil(historyPaging.total / Math.max(1, historyPaging.pageSize)))} 页 · 共 {historyPaging.total} 位</span>
                      <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-history-next"
                        disabled={!historyPaging.hasMore} onClick={() => void loadHistory(historyPaging.page + 1)}>下一页 ›</button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          )}
        </div>

        <div className="crm-split-detail">
          {detailId ? (
            detailLoading || !detail ? (
              <div className="card crm-empty-card"><div className="s28-skel" style={{ width: '46%', height: 22 }} /><div className="s28-skel" style={{ width: '86%' }} /><div className="s28-skel" style={{ width: '70%' }} /></div>
            ) : (
              <LeadDetail detail={detail} data={data} busy={busy} setSheet={setSheet} onBack={backToList} onReload={reloadAll} toast={toast} />
            )
          ) : (
            <div className="crm-split-placeholder" aria-hidden="true">
              <Users size={24} />
              <strong>从左侧选择一位客户</strong>
              <p>查看完整联系方式（已领取后解锁）、记录跟进结果、预约到店或浏览历史跟进时间线。</p>
            </div>
          )}
        </div>
      </div>

      {sheet ? (
        sheet.type === 'dialer' ? (
          <BottomSheet type="dialer" title="模拟拨号" subtitle={sheet.hint} onClose={() => setSheet(null)}>
            <div className={`crm-dialer${sheet.stage === 'talking' ? ' is-talking' : ''}`} data-testid="crm-dialer">
              <div className="crm-dialer-avatar">{sheet.name.slice(0, 1)}</div>
              <div className="crm-dialer-number" data-testid="crm-dialer-number">{sheet.phone}</div>
              <div className="crm-dialer-state" data-testid="crm-dialer-state">{sheet.stage === 'talking' ? '通话中 00:01 · 模拟（可随时挂断返回）' : '拨号中…'}</div>
            </div>
            <button type="button" className="btn btn-danger-ghost crm-btn crm-btn-block" data-testid="crm-dial-end" onClick={endDial}>{sheet.stage === 'talking' ? '挂断并返回记录' : '取消拨号'}</button>
          </BottomSheet>
        ) : sheet.type === 'return' ? (
          <BottomSheet type="return" title="退回公海" subtitle="请选择退回原因（必填）。退回后全局冷却 3 天，原领取人 7 天内不可再领；历史跟进保留。" error={sheetError} onClose={() => setSheet(null)}>
            <div className="crm-radio-list">
              {data.dictionaries.returnReasons.map((reason) => (
                <button key={reason} type="button" className={`crm-radio${sheet.reason === reason ? ' is-selected' : ''}`} data-reason={reason} onClick={() => { setSheetError(''); setSheet({ ...sheet, reason }); }}>{reason}</button>
              ))}
            </div>
            <div className="crm-sheet-actions">
              <button type="button" className="btn btn-secondary crm-btn crm-btn-block" onClick={() => setSheet(null)}>取消</button>
              <button type="button" className="btn btn-primary crm-btn crm-btn-block" data-testid="crm-confirm-return" disabled={!sheet.reason || busy} onClick={() => void confirmReturn(sheet)}>确认退回</button>
            </div>
          </BottomSheet>
        ) : sheet.type === 'stop' ? (
          <BottomSheet type="stop" title="标记空号 / 拒联停联" subtitle="标记后客户停止联系且不再退回公海或重新分配，并释放 1 个在库名额。" error={sheetError} onClose={() => setSheet(null)}>
            <div className="crm-radio-list">
              {data.dictionaries.stopReasons.map((reason) => (
                <button key={reason} type="button" className={`crm-radio is-danger${sheet.reason === reason ? ' is-selected' : ''}`} data-reason={reason} onClick={() => { setSheetError(''); setSheet({ ...sheet, reason }); }}>{reason}</button>
              ))}
            </div>
            <div className="crm-sheet-actions">
              <button type="button" className="btn btn-secondary crm-btn crm-btn-block" onClick={() => setSheet(null)}>取消</button>
              <button type="button" className="btn btn-danger-ghost crm-btn crm-btn-block" data-testid="crm-confirm-stop" disabled={!sheet.reason || busy} onClick={() => void confirmStop(sheet)}>确认停联</button>
            </div>
          </BottomSheet>
        ) : sheet.type === 'convert' ? (
          <BottomSheet type="convert" title="标记已成交" subtitle="成交后释放 1 个在库名额、不再参与自动回收，历史跟进保留。" error={sheetError} onClose={() => setSheet(null)}>
            <div className="crm-field"><label htmlFor="crm-convert-note">成交备注（可选）</label><input id="crm-convert-note" className="input" data-testid="crm-convert-note" maxLength={500} value={sheet.note} onChange={(event) => setSheet({ ...sheet, note: event.target.value })} placeholder="例如：亲子年卡 / 到店成交" /></div>
            <div className="crm-sheet-actions">
              <button type="button" className="btn btn-secondary crm-btn crm-btn-block" onClick={() => setSheet(null)}>取消</button>
              <button type="button" className="btn btn-primary crm-btn crm-btn-block" data-testid="crm-confirm-convert" disabled={busy} onClick={() => void confirmConvert(sheet)}>确认成交</button>
            </div>
          </BottomSheet>
        ) : null
      ) : null}
    </div>
  );
}

/* ------------------------------ 管理看板 ------------------------------ */

function AdminPanel({ toast, onChanged, syntheticOnly }: { toast: ToastFn; onChanged: () => void; syntheticOnly: boolean }) {
  const [overview, setOverview] = useState<CrmPoolAdminOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [sheet, setSheet] = useState<SheetState>(null);
  const [sheetError, setSheetError] = useState('');
  const [report, setReport] = useState<CrmPoolImportReport | null>(null);
  const [commitResult, setCommitResult] = useState<CrmPoolImportCommitResult | null>(null);
  const [rollbackResult, setRollbackResult] = useState<CrmPoolImportRollbackResult | null>(null);
  const [importError, setImportError] = useState('');
  const [importBusy, setImportBusy] = useState('');

  const loadOverview = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const next = await crmPoolApi.adminOverview();
      setOverview(next);
    } catch (requestError) {
      setError(errorText(requestError, '管理看板加载失败'));
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void loadOverview(); }, [loadOverview]);
  useEffect(() => { setSheetError(''); }, [sheet?.type]);

  async function refreshAll() {
    await loadOverview(true);
    onChanged();
  }

  async function runRecycle() {
    if (busy) return;
    setBusy('recycle');
    try {
      const result = await crmPoolApi.recycle();
      toast(result.recycled > 0 ? `自动回收完成：已回收 ${result.recycled} 个逾期客户，进入 3 天冷却` : '自动回收完成：当前没有需要回收的客户', 'success');
      await refreshAll();
    } catch (requestError) { toast(errorText(requestError, '自动回收执行失败'), 'error'); }
    finally { setBusy(''); }
  }

  async function runImport(kind: 'precheck' | 'commit') {
    if (importBusy) return;
    setImportBusy(kind);
    setImportError('');
    try {
      const fixture = await crmPoolApi.syntheticFixture();
      const payload = { fixtureId: fixture.batchId, batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows };
      if (kind === 'precheck') {
        const next = await crmPoolApi.importPrecheck(payload);
        setReport(next);
        setCommitResult(null);
        toast('合成批次预检完成（未写入任何数据）', 'success');
      } else {
        const next = await crmPoolApi.importCommit(payload);
        setCommitResult(next);
        setReport(next.report);
        setRollbackResult(null);
        toast(next.idempotent ? '批次已导入过：重复提交 0 新增（幂等）' : `批次导入完成：新增主档 ${next.insertedLeads}、订单 ${next.insertedOrders}，对账${next.reconcile.ok ? '通过' : '异常'}`, next.reconcile.ok ? 'success' : 'error');
        await refreshAll();
      }
    } catch (requestError) {
      setImportError(errorText(requestError, kind === 'precheck' ? '预检失败' : '导入失败'));
      toast(errorText(requestError, '合成批次导入失败'), 'error');
    } finally { setImportBusy(''); }
  }

  async function runRollback() {
    if (importBusy) return;
    const batchId = report?.batchId || commitResult?.batchId;
    if (!batchId) { toast('请先预检或导入一个批次', 'error'); return; }
    setImportBusy('rollback');
    setImportError('');
    try {
      const next = await crmPoolApi.importRollback(batchId);
      setRollbackResult(next);
      toast(next.alreadyRolledBack ? '该批次已回滚过（幂等，0 变化）' : `已回滚批次：删除主档 ${next.removedLeads}、订单 ${next.removedOrders}，对账${next.reconcile.ok ? '通过' : '异常'}`, 'success');
      await refreshAll();
    } catch (requestError) {
      setImportError(errorText(requestError, '批次回滚失败（批次内客户已被领取/跟进时不可回滚）'));
      toast(errorText(requestError, '批次回滚失败'), 'error');
    } finally { setImportBusy(''); }
  }

  async function bulkAction(kind: 'bulk-return' | 'bulk-transfer') {
    if (!sheet || (sheet.type !== 'bulk-return' && sheet.type !== 'bulk-transfer') || busy) return;
    if (sheet.type === 'bulk-transfer' && !sheet.targetId) { setSheetError('请选择接收人'); return; }
    setBusy(kind);
    setSheetError('');
    try {
      if (sheet.type === 'bulk-return') {
        const result = await crmPoolApi.ownerReturnAll(sheet.ownerId, '主管一键回池');
        toast(`已将 ${sheet.ownerName} 名下 ${result.affected} 个在库客户一键回池`, 'success');
      } else {
        const target = overview?.staff.find((item) => item.id === sheet.targetId);
        const result = await crmPoolApi.ownerTransferAll(sheet.ownerId, { toOwnerId: sheet.targetId, toOwnerName: target?.name || sheet.targetId, note: '主管批量转交' });
        toast(`已将 ${sheet.ownerName} 名下 ${result.affected} 个在库客户转交给 ${target?.name || sheet.targetId}，旧归属人权限已撤销`, 'success');
      }
      setSheet(null);
      setSheetError('');
      await refreshAll();
    } catch (requestError) { setSheetError(errorText(requestError, '批量操作失败，请稍后重试')); }
    finally { setBusy(''); }
  }

  if (loading && !overview) return <div className="card crm-empty-card"><div className="s28-skel" style={{ width: '40%', height: 22 }} /><div className="s28-skel" style={{ width: '90%' }} /><div className="s28-skel" style={{ width: '72%' }} /></div>;
  if (!overview) return <div className="card crm-empty"><AlertTriangle size={15} /> {error || '管理看板暂不可用'} <button type="button" className="crm-link-btn" onClick={() => void loadOverview()}>重试</button></div>;

  const t = overview.totals;
  const funnel = overview.funnel || {
    current_cycle: { held: t.held, first_followup_24h: t.first_followup_24h, intent: t.intent, appointment: t.appointment, converted: t.converted, overdue: t.overdue },
    cumulative: {
      claimed_total: t.claimed_total, returned_total: t.returned_total,
      recycled_total: t.recycled_total || 0, admin_returned_total: t.admin_returned_total || 0,
      transferred_total: t.transferred_total || 0, converted_events: t.converted_events || 0, followups_total: t.followups_total
    }
  };
  const transferTargets = (ownerId: string) => overview.staff.filter((item) => item.id !== ownerId);
  const activeTotal = overview.activeTotal ?? overview.activeLeads.length;

  return (
    <div className="crm-admin" data-testid="crm-admin-panel">
      <div className="crm-kpi-grid">
        {[
          ['公海剩余', t.pool_remaining, `冷却中 ${t.pool_cooldown}`, 'crm-kpi-pool'],
          ['在库总数', t.held, `上限 ${overview.limits.capacity}/人`, 'crm-kpi-held'],
          ['已成交', t.converted, '释放库容 · 不再回收', 'crm-kpi-converted'],
          ['无效停联', t.invalid_stopped, '空号/拒联永不再分配', 'crm-kpi-invalid'],
          ['逾期客户', t.overdue, '24h 未首跟 / 7 天未跟', 'crm-kpi-overdue'],
          ['预约到店', t.appointment, '跟进中+已成交', 'crm-kpi-appointment'],
          ['累计领取', t.claimed_total, '按流转日志统计', 'crm-kpi-claimed'],
          ['累计退回', t.returned_total, '含退回/回收/主管回池', 'crm-kpi-returned']
        ].map(([label, value, note, testId]) => (
          <div className="card crm-kpi" key={String(testId)} data-testid={String(testId)}>
            <span>{label}</span><strong>{value}</strong><em>{note}</em>
          </div>
        ))}
      </div>

      <section className="card crm-admin-section">
        <div className="crm-card-head">
          <h2>转化漏斗与运维动作</h2>
          <div className="crm-btn-row">
            <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-admin-refresh" onClick={() => void refreshAll()}><RefreshCw size={14} />刷新</button>
            <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-admin-recycle" disabled={busy === 'recycle'} onClick={() => void runRecycle()}><RotateCcw size={14} />{busy === 'recycle' ? '执行中…' : '执行自动回收'}</button>
          </div>
        </div>
        <div className="crm-section-title"><h3>当前周期转化（当前在库 / 当前归属主档）</h3><span>24h 首跟达标按严格 &lt; 24h 统计；恰好 24h 视为逾期可回收</span></div>
        <div className="crm-funnel" aria-label="当前周期转化漏斗" data-testid="crm-funnel-current">
          <div><span>当前在库</span><strong>{funnel.current_cycle.held}</strong></div>
          <i>›</i>
          <div><span>24h 内首跟达标</span><strong>{funnel.current_cycle.first_followup_24h}</strong></div>
          <i>›</i>
          <div><span>有效意向（在库+成交）</span><strong>{funnel.current_cycle.intent}</strong></div>
          <i>›</i>
          <div><span>预约到店（在库+成交）</span><strong>{funnel.current_cycle.appointment}</strong></div>
          <i>›</i>
          <div><span>已成交（当前）</span><strong>{funnel.current_cycle.converted}</strong></div>
          <i>·</i>
          <div><span>逾期未跟（当前在库）</span><strong>{funnel.current_cycle.overdue}</strong></div>
        </div>
        <div className="crm-section-title"><h3>累计流转（历史日志与跟进记录）</h3><span>与当前周期指标分开统计，不混用分母</span></div>
        <div className="crm-funnel crm-funnel-cumulative" aria-label="累计流转指标" data-testid="crm-funnel-cumulative">
          <div><span>累计领取</span><strong>{funnel.cumulative.claimed_total}</strong></div>
          <i>·</i>
          <div><span>累计退回（含回收/回池）</span><strong>{funnel.cumulative.returned_total}</strong></div>
          <i>·</i>
          <div><span>自动回收</span><strong>{funnel.cumulative.recycled_total}</strong></div>
          <i>·</i>
          <div><span>主管回池</span><strong>{funnel.cumulative.admin_returned_total}</strong></div>
          <i>·</i>
          <div><span>主管转交</span><strong>{funnel.cumulative.transferred_total}</strong></div>
          <i>·</i>
          <div><span>成交事件</span><strong>{funnel.cumulative.converted_events}</strong></div>
          <i>·</i>
          <div><span>跟进记录</span><strong>{funnel.cumulative.followups_total}</strong></div>
        </div>
        <p className="crm-muted">自动回收幂等：领取 24 小时未首次跟进或连续 7 天无新跟进自动回池，记录回收日志、保留历史、触发 3 天全局冷却与原领取人 7 天限制。当前门店时间 {overview.today} · 生成于 {formatDateTime(overview.generated_at)}。</p>
      </section>

      {overview.actor.canImport && syntheticOnly ? (
      <section className="card crm-admin-section" data-testid="crm-import-panel">
        <div className="crm-card-head">
          <h2>模拟批次导入（100% 合成夹具，不读取真实 Excel）</h2>
          <span className="crm-muted">689 行 / 排卡课 544 / 有效 518 / 去重候选 325</span>
        </div>
        <div className="crm-btn-row">
          <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-import-precheck" disabled={Boolean(importBusy)} onClick={() => void runImport('precheck')}>{importBusy === 'precheck' ? '预检中…' : '① 合成批次预检'}</button>
          <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-import-commit" disabled={Boolean(importBusy)} onClick={() => void runImport('commit')}>{importBusy === 'commit' ? '导入中…' : '② 幂等导入并对账'}</button>
          <button type="button" className="btn btn-danger-ghost crm-btn crm-btn-sm" data-testid="crm-import-rollback" disabled={Boolean(importBusy)} onClick={() => void runRollback()}>{importBusy === 'rollback' ? '回滚中…' : '③ 按批次一键回滚'}</button>
        </div>
        {importError ? <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-import-error"><AlertTriangle size={15} /><span>{importError}</span></div> : null}
        {report ? (
          <div className="crm-import-report" data-testid="crm-import-report">
            <div className="crm-table-wrap">
              <table className="crm-table">
                <thead><tr><th>预检项</th><th className="num">数量</th><th>预检项</th><th className="num">数量</th></tr></thead>
                <tbody>
                  <tr><td>① 报表总行数</td><td className="num" data-testid="crm-report-total">{report.totalRows}</td><td>② 已使用排卡课行</td><td className="num" data-testid="crm-report-schedule">{report.usedScheduleRows}</td></tr>
                  <tr><td>③ 格式有效</td><td className="num" data-testid="crm-report-valid">{report.validFormatRows}</td><td>④ 格式无效</td><td className="num" data-testid="crm-report-invalid">{report.invalidFormatRows}</td></tr>
                  <tr><td>⑤ 已有会员排除</td><td className="num" data-testid="crm-report-existing">{report.excluded.existing_member}</td><td>⑥ 已有归属排除</td><td className="num" data-testid="crm-report-owner">{report.excluded.has_owner}</td></tr>
                  <tr><td>⑦ 禁联名单排除</td><td className="num" data-testid="crm-report-dnc">{report.excluded.do_not_contact}</td><td>⑧ 授权未核实排除</td><td className="num" data-testid="crm-report-auth">{report.excluded.authorization_unverified}</td></tr>
                  <tr><td>⑨ 有效可导入行</td><td className="num" data-testid="crm-report-eligible">{report.eligibleRows}</td><td>⑩ 按手机号合并客户（去重候选）</td><td className="num" data-testid="crm-report-leads">{report.mergedLeadCount}</td></tr>
                  <tr><td>⑪ 合并订单数</td><td className="num" data-testid="crm-report-orders">{report.mergedOrderCount}</td><td>⑫ 重复手机合并行</td><td className="num" data-testid="crm-report-dup">{report.duplicatePhoneRows}</td></tr>
                  <tr><td>批次状态</td><td className="num" data-testid="crm-report-status">{report.batchStatus}</td><td>已存在跳过（主档 / 订单）</td><td className="num">{report.existingPoolLeadsSkipped} / {report.existingOrdersSkipped}</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        ) : <p className="crm-muted">点击「合成批次预检」查看 689 行合成报表的过滤/合并预检报告；点击「幂等导入并对账」写入合成数据；点击「按批次一键回滚」仅删除未领取、未跟进的批次数据。</p>}
        {commitResult ? (
          <div className={`crm-banner ${commitResult.reconcile.ok ? 'crm-banner-ok' : 'crm-banner-danger'}`} data-testid="crm-import-reconcile">
            <CheckCircle2 size={15} />
            <span>
              {commitResult.idempotent ? '重复提交幂等：新增 0 主档 / 0 订单。' : `本次新增主档 ${commitResult.insertedLeads}、订单 ${commitResult.insertedOrders}。`}
              导入前 {commitResult.before.leads}/{commitResult.before.orders} → 导入后 {commitResult.after.leads}/{commitResult.after.orders}；对账{commitResult.reconcile.ok ? '通过（实际新增=预检预期=返回新增）' : '异常'}。
            </span>
          </div>
        ) : null}
        {rollbackResult ? (
          <div className={`crm-banner ${rollbackResult.reconcile.ok ? 'crm-banner-ok' : 'crm-banner-danger'}`} data-testid="crm-import-rollback-result">
            <RotateCcw size={15} />
            <span>{rollbackResult.alreadyRolledBack ? '该批次已回滚过（幂等，0 变化）。' : `已回滚：删除主档 ${rollbackResult.removedLeads}、订单 ${rollbackResult.removedOrders}。`} 回滚前 {rollbackResult.before.leads}/{rollbackResult.before.orders} → 回滚后 {rollbackResult.after.leads}/{rollbackResult.after.orders}；对账{rollbackResult.reconcile.ok ? '通过' : '异常'}。</span>
          </div>
        ) : null}
      </section>
      ) : null}

      <section className="card crm-admin-section" data-testid="crm-admin-owners">
        <div className="crm-card-head"><h2>每人领取 / 跟进 / 转化明细</h2><span className="crm-muted">一键转交或离职回池：同步转移权限并撤销旧归属人访问，留审计日志</span></div>
        {overview.owners.length === 0 ? <div className="crm-empty">{syntheticOnly ? '暂无人员数据；请先导入合成批次并领取客户。' : '暂无人员数据。'}</div> : (
          <div className="crm-table-wrap">
            <table className="crm-table crm-owners-table">
              <thead><tr><th>员工</th><th className="num">在库(当前)</th><th className="num">领取(累计)</th><th className="num">24h首跟(当前)</th><th className="num">意向(当前)</th><th className="num">预约(当前)</th><th className="num">成交(当前)</th><th className="num">退回(累计)</th><th className="num">逾期(当前)</th><th>主管操作</th></tr></thead>
              <tbody>
                {overview.owners.map((row) => {
                  const targets = transferTargets(row.owner_id);
                  return (
                    <tr key={row.owner_id} data-testid={`crm-owner-row-${row.owner_id}`}>
                      <td><strong>{row.owner_name}</strong><div className="crm-muted crm-mono">{row.owner_id}</div></td>
                      <td className="num">{row.holding}</td><td className="num">{row.claimed_total}</td><td className="num">{row.first_followup_24h}</td>
                      <td className="num">{row.intent_total}</td><td className="num">{row.appointment_total}</td><td className="num">{row.converted_total}</td>
                      <td className="num">{row.returned_total}</td><td className="num">{row.overdue_total}</td>
                      <td>
                        <div className="crm-owner-actions">
                          <select className="input crm-mini-select" aria-label={`转交接收人 ${row.owner_name}`} data-testid={`crm-transfer-target-${row.owner_id}`} defaultValue="" onChange={(event) => {
                            const targetId = event.target.value;
                            if (targetId) { setSheetError(''); setSheet({ type: 'bulk-transfer', ownerId: row.owner_id, ownerName: row.owner_name, targetId, holdingCount: row.holding }); event.target.value = ''; }
                          }}>
                            <option value="">转交给…</option>
                            {targets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                          </select>
                          <button type="button" className="btn btn-danger-ghost crm-btn crm-btn-xs" data-testid={`crm-owner-return-${row.owner_id}`} disabled={row.holding === 0} onClick={() => { setSheetError(''); setSheet({ type: 'bulk-return', ownerId: row.owner_id, ownerName: row.owner_name, holdingCount: row.holding }); }}>一键回池</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card crm-admin-section">
        <div className="crm-card-head"><h2>在库与已流转客户（{activeTotal}）</h2><span className="crm-muted">管理看板仅展示脱敏手机号；解锁明文需进入客户详情（服务端按主管权限放行并留痕）</span></div>
        {overview.activeLeads.length === 0 ? <div className="crm-empty">暂无在库或已流转客户。</div> : (
          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead><tr><th>客户</th><th>手机号</th><th>状态</th><th>归属人</th><th>下次跟进</th><th>预约到店</th><th>订单</th></tr></thead>
              <tbody>
                {overview.activeLeads.map((lead: CrmPoolActiveLead) => (
                  <tr key={lead.id}>
                    <td><strong>{lead.name}</strong>{lead.overdue ? <span className="crm-badge crm-badge-danger">逾期</span> : null}</td>
                    <td className="crm-mono">{lead.phone_masked}</td>
                    <td><span className={`crm-badge crm-badge-${statusTone(lead.pool_status)}`}>{lead.pool_status_label}{lead.pool_status === 'invalid_stopped' && lead.frozen_reason ? ` · ${lead.frozen_reason}` : ''}</span></td>
                    <td>{lead.owner_name || '—'}</td>
                    <td>{shortTime(lead.next_followup_at)}</td>
                    <td>{shortTime(lead.appointment_at)}</td>
                    <td className="num">{lead.order_count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {activeTotal > overview.activeLeads.length ? <div className="crm-muted" style={{ marginTop: 8 }} data-testid="crm-active-leads-more">当前展示最近 {overview.activeLeads.length} 条，共 {activeTotal} 条。</div> : null}
          </div>
        )}
      </section>

      {overview.actor.canImport && syntheticOnly ? (
      <section className="card crm-admin-section" data-testid="crm-import-audit">
        <div className="crm-card-head"><h2>批次审计记录（{overview.batches.length}）</h2><span className="crm-muted">导入 / 回滚均写入流转审计日志（仅总监可查看批次管理明细）</span></div>
        {overview.batches.length === 0 ? <div className="crm-empty">暂无批次导入记录。</div> : (
          <div className="crm-list">
            {overview.batches.map((batch, index) => (
              <div key={`${batch.batch_id}-${batch.action}-${index}`} className="crm-batch-row">
                <strong className="crm-mono">{batch.batch_id}</strong>
                <span className={`crm-badge ${batch.action === 'import_batch' ? 'crm-badge-ok' : 'crm-badge-warn'}`}>{batch.action === 'import_batch' ? `导入 ${batch.detail.leads ?? 0} 主档 / ${batch.detail.orders ?? 0} 订单` : `回滚 ${batch.detail.leads ?? 0} 主档 / ${batch.detail.orders ?? 0} 订单`}</span>
                <span className="crm-muted">{batch.actor_name || '—'} · {formatDateTime(batch.created_at)}</span>
              </div>
            ))}
          </div>
        )}
      </section>
      ) : null}

      {sheet && (sheet.type === 'bulk-return' || sheet.type === 'bulk-transfer') ? (
        <BottomSheet
          type={sheet.type}
          title={sheet.type === 'bulk-return' ? `一键回池：${sheet.ownerName}（涉及 ${sheet.holdingCount} 位客户）` : `批量转交给 ${overview.staff.find((item) => item.id === sheet.targetId)?.name || sheet.targetId}（涉及 ${sheet.holdingCount} 位客户）`}
          subtitle={sheet.type === 'bulk-return' ? `影响范围：${sheet.ownerName} 名下全部 ${sheet.holdingCount} 位在库客户将立即回到公海（主管回池不设冷却），释放其库容并保留历史与审计日志。` : `影响范围：${sheet.ownerName} 名下全部 ${sheet.holdingCount} 位在库客户将转交接收人：接收人立即获得完整权限，旧归属人立即失去访问，领取计时重新开始。`}
          error={sheetError}
          onClose={() => setSheet(null)}
        >
          <div className="crm-sheet-actions">
            <button type="button" className="btn btn-secondary crm-btn crm-btn-block" onClick={() => setSheet(null)}>取消</button>
            <button type="button" className={`btn ${sheet.type === 'bulk-return' ? 'btn-danger-ghost' : 'btn-primary'} crm-btn crm-btn-block`} data-testid="crm-bulk-confirm" disabled={Boolean(busy)} onClick={() => void bulkAction(sheet.type)}>
              {busy ? '处理中…' : sheet.type === 'bulk-return' ? `确认一键回池（${sheet.holdingCount} 人）` : `确认全部转交（${sheet.holdingCount} 人）`}
            </button>
          </div>
        </BottomSheet>
      ) : null}
    </div>
  );
}

/* ------------------------------ 页面入口 ------------------------------ */

export default function CrmPoolPage() {
  const toast = useToast();
  const [data, setData] = useState<CrmPoolBootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [adminMode, setAdminMode] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const refresh = useCallback(async () => {
    setError('');
    try {
      const next = await crmPoolApi.bootstrap();
      setData(next);
      if (adminMode && next.actor.role !== 'admin' && next.actor.role !== 'manager') setAdminMode(false);
    } catch (requestError) {
      setError(errorText(requestError, `${CRM_MENU_LABEL}数据加载失败，请稍后重试`));
      setData(null);
    } finally { setLoading(false); }
  }, [adminMode]);

  useEffect(() => { void refresh(); }, [refresh, refreshToken]);

  // P0-1：跨午夜回前台自动重算上海自然日，若与当前数据门店今日不一致则触发刷新（避免长驻标签停留在昨日）
  const today = data?.today;
  useEffect(() => {
    const shanghaiToday = () => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (shanghaiToday() !== today) setRefreshToken((value) => value + 1);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [today]);

  const canManage = Boolean(data?.actor.canManage);
  if (loading && !data) {
    return (
      <div className="crm-pool-page" data-testid="crm-pool-page">
        <PageHeader title={CRM_MENU_LABEL} subtitle="加载中…" />
        <div className="card crm-empty-card"><div className="s28-skel" style={{ width: '42%', height: 24 }} /><div className="s28-skel" style={{ width: '88%' }} /><div className="s28-skel" style={{ width: '64%' }} /></div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="crm-pool-page" data-testid="crm-pool-page">
        <PageHeader title={CRM_MENU_LABEL} />
        <div className="card crm-empty-card" role="alert">
          <AlertTriangle size={16} /> {error || `${CRM_MENU_LABEL}数据暂不可用`}
          <div style={{ marginTop: 12 }}><button type="button" className="btn btn-primary crm-btn crm-btn-sm" onClick={() => void refresh()}><RefreshCw size={14} />重新加载</button></div>
        </div>
      </div>
    );
  }

  const syntheticOnly = data.dialPolicy?.syntheticOnly === true;

  return (
    <div className="crm-pool-page" data-testid="crm-pool-page">
      <PageHeader
        title={CRM_MENU_LABEL}
        subtitle={syntheticOnly ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span>{CRM_WECOM_TITLE}</span>
            <span className="crm-badge crm-badge-warn" data-testid="crm-synthetic-mode-badge">测试模式</span>
          </span>
        ) : undefined}
        actions={canManage ? (
          <div className="crm-scope-switch" role="tablist" aria-label="视图切换">
            <button type="button" role="tab" aria-selected={!adminMode} data-testid="crm-switch-employee" className={!adminMode ? 'is-active' : ''} onClick={() => setAdminMode(false)}><Users size={14} />统一工作台</button>
            <button type="button" role="tab" aria-selected={adminMode} data-testid="crm-switch-admin" className={adminMode ? 'is-active' : ''} onClick={() => { setAdminMode(true); setRefreshToken((v) => v + 1); }}><Clock size={14} />管理看板</button>
          </div>
        ) : <span className="crm-badge crm-badge-info">{data.actor.roleLabel} · {data.actor.name}</span>}
      />
      {adminMode && canManage ? (
        <AdminPanel toast={toast} onChanged={() => setRefreshToken((v) => v + 1)} syntheticOnly={syntheticOnly} />
      ) : (
        <div className="crm-app-shell">
          <div className="crm-employee-head">
            <div className="crm-employee-id">
              <span className="crm-avatar is-small">{data.actor.name.slice(0, 1)}</span>
              <div><strong>{data.actor.name}</strong><span>{data.actor.roleLabel} · {data.actor.departmentLabel} · 今日 {data.today}</span></div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="ops-shortcut-hint" data-testid="crm-shortcut-hint"><kbd>J</kbd><kbd>K</kbd> 切客户 · <kbd>Esc</kbd> 关闭详情</span>
              <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-refresh-btn" onClick={() => setRefreshToken((v) => v + 1)}><RefreshCw size={14} />刷新</button>
            </div>
          </div>
          <EmployeeWorkbench data={data} onRefresh={refresh} toast={toast} />
        </div>
      )}
    </div>
  );
}
