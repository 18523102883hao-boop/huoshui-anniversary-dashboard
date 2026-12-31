import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, ChevronDown, Clock, Copy, Filter, MoreHorizontal, PhoneCall, PhoneOff, RefreshCw, RotateCcw, Search, ShieldAlert, Users
} from 'lucide-react';
import { PageHeader } from '../components/AppLayout';
import { useToast } from '../components/Toast';
import { ApiError, crmPoolApi } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  CRM_MENU_LABEL, CRM_NEXT_PRESETS, CRM_TODAY_FILTERS, CRM_WECOM_TITLE, CRM_WORKBENCH_TABS,
  buildTodayTodo, filterTodayTodo, nextFollowupPresetValue, overdueReasonLabel, ownerFirstFollowupRate, pickNextLeadId,
  queryClosedLeads, queryMineLeads, resolveCrmTab, resolveCrmTodayFilter, sortOwnerStats
} from '../lib/crm-workbench';
import type {
  CrmNextPresetKey, CrmMineSortKey, CrmMineStatusFilter, CrmOwnerSortKey, CrmTabKey, CrmTodayFilterKey
} from '../lib/crm-workbench';
import type {
  CrmPoolActiveLead, CrmPoolAdminOverview, CrmPoolBootstrap, CrmPoolFollowup, CrmPoolImportCommitResult,
  CrmPoolImportReport, CrmPoolImportRollbackResult, CrmPoolLeadDetail, CrmPoolLeadOwned, CrmPoolLeadPoolItem
} from '../lib/types';

type ToastFn = ReturnType<typeof useToast>;
type DetailSheetMode = null | 'followup' | 'appt' | 'more';
interface RecentSummary { resultLabel: string; note: string }

function persistedSummary(lead: CrmPoolLeadOwned): RecentSummary | undefined {
  if (!lead.last_followup_result_label && !lead.last_followup_note) return;
  return { resultLabel: lead.last_followup_result_label || '已跟进', note: lead.last_followup_note || '' };
}

type SheetState =
  | { type: 'dialer'; phone: string; name: string; stage: 'calling' | 'talking'; hint: string }
  | { type: 'return'; leadId: string; reason: string }
  | { type: 'stop'; leadId: string; reason: string }
  | { type: 'convert'; leadId: string; note: string }
  | { type: 'bulk-return'; ownerId: string; ownerName: string; holdingCount: number }
  | { type: 'bulk-transfer'; ownerId: string; ownerName: string; targetId: string; holdingCount: number }
  | { type: 'single-transfer'; leadId: string; leadName: string; targetId: string; targetName: string }
  | { type: 'single-return'; leadId: string; leadName: string }
  | null;

const CRM_SOURCE_FILTERS = ['排卡课', '其他表', '抖音单次票', '到店登记', '活动报名', '线上咨询', '其他', '抖音团购', '美团大众', '小红书', '转介绍'];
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
function dayText(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError ? (error.message || fallback) : fallback;
}
/** P2-2：成交客户信息复制文案（仅客户名 / 已购票型 / 成交备注，不额外泄露无权限字段） */
function convertCopyText(name?: string | null, tickets?: string | null, note?: string | null): string {
  return `客户：${String(name || '—').trim() || '—'}｜已购：${String(tickets || '—').trim() || '—'}｜备注：${String(note || '—').trim() || '—'}`;
}
/** 从详情日志取最近一次「标记成交」的备注（服务端 convert 日志 detail.note / reason） */
function convertNoteFromLogs(logs?: Record<string, unknown>[]): string {
  if (!Array.isArray(logs)) return '';
  const log = logs.find((item) => item && item.action === 'convert');
  if (!log) return '';
  const detail = log.detail && typeof log.detail === 'object' ? log.detail as Record<string, unknown> : null;
  const note = detail && typeof detail.note === 'string' ? detail.note : '';
  if (note.trim()) return note.trim();
  return typeof log.reason === 'string' ? log.reason.trim() : '';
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
function intentTone(level?: string | null): 'ok' | 'info' | 'warn' | 'neutral' {
  if (level === 'high') return 'ok';
  if (level === 'medium') return 'info';
  if (level === 'low') return 'warn';
  return 'neutral';
}
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false));
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* 降级到 execCommand */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.top = '-999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch { return false; }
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

/* ------------------------------ 员工端：客户详情（紧凑头 + 时间轴置顶 + 合一表单 + 双端分工） ------------------------------ */

interface LeadDetailProps {
  detail: CrmPoolLeadDetail;
  data: CrmPoolBootstrap;
  busy: boolean;
  setSheet: React.Dispatch<React.SetStateAction<SheetState>>;
  onBack: () => void;
  onReload: () => Promise<void>;
  onRefreshConflict?: () => Promise<void>;
  toast: ToastFn;
  variant: 'page' | 'cockpit' | 'drawer';
  isMobile: boolean;
  readOnly?: boolean;
  sheetMode: DetailSheetMode;
  setSheetMode: React.Dispatch<React.SetStateAction<DetailSheetMode>>;
  onDirtyChange?: (dirty: boolean) => void;
  onSavedAndNext?: () => void;
  onFollowupLogged?: (leadId: string, summary: RecentSummary) => void;
  /** P2-2：本次会话内存中最近一次标记成交的备注（详情日志缺失时兜底） */
  recentConvertNote?: string;
}

function LeadDetail({
  detail, data, busy, setSheet, onBack, onReload, onRefreshConflict, toast, variant, isMobile, readOnly = false,
  sheetMode, setSheetMode, onDirtyChange, onSavedAndNext, onFollowupLogged, recentConvertNote = ''
}: LeadDetailProps) {
  const lead = detail.lead;
  const owned = isOwnedLead(lead) ? lead : null;
  const pool = !owned ? (lead as CrmPoolLeadPoolItem) : null;
  const perms = detail.permissions;
  const displayName = owned ? owned.name : (pool?.name_masked || '客户');
  const followupCardRef = useRef<HTMLDivElement>(null);
  const nextInputRef = useRef<HTMLInputElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [result, setResult] = useState('');
  const [intent, setIntent] = useState(owned?.intent_level || '');
  const [note, setNote] = useState('');
  const [nextFollowup, setNextFollowup] = useState(() => toLocalInput(owned?.next_followup_at) || defaultFutureInput(3));
  const [nextPreset, setNextPreset] = useState<CrmNextPresetKey | 'custom' | ''>('');
  const [withAppt, setWithAppt] = useState(false);
  const [apptAt, setApptAt] = useState(() => toLocalInput(owned?.appointment_at) || defaultFutureInput(27));
  const [apptNote, setApptNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [versionConflict, setVersionConflict] = useState('');
  const [followupError, setFollowupError] = useState('');
  const [appointmentError, setAppointmentError] = useState('');
  const [pendingApptRetry, setPendingApptRetry] = useState(false);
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

  // 仅在客户或状态切换时重置表单；同一客户保存后刷新详情（detail 对象更新）时保留输入，避免「跟进已保存，预约未保存」时丢失预约内容
  useEffect(() => {
    setResult('');
    setIntent(owned?.intent_level || '');
    setNote('');
    setFollowupError('');
    setAppointmentError('');
    setVersionConflict('');
    setPendingApptRetry(false);
    setClaimError('');
    setNextPreset('');
    setNextFollowup(toLocalInput(owned?.next_followup_at) || defaultFutureInput(3));
    setWithAppt(false);
    setApptAt(toLocalInput(owned?.appointment_at) || defaultFutureInput(27));
    setApptNote('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.lead.id, detail.lead.pool_status]);

  const dirty = Boolean(note.trim() || (withAppt && apptNote.trim()));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  useEffect(() => {
    if (!moreOpen) return undefined;
    const onDocDown = (event: MouseEvent) => {
      if (!moreRef.current?.contains(event.target as Node)) setMoreOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [moreOpen]);

  function handleBack() {
    if (dirty && !window.confirm('备注尚未保存，确定返回吗？')) return;
    onBack();
  }

  function applyPreset(key: CrmNextPresetKey) {
    setNextFollowup(nextFollowupPresetValue(key));
    setNextPreset(key);
  }

  async function handleCopyPhone() {
    if (!owned) return;
    const ok = await copyText(owned.phone);
    toast(ok ? '手机号已复制' : '复制失败，请长按手机号手动复制', ok ? 'success' : 'error');
  }

  async function handleCopyWecom() {
    if (!owned) return;
    const ok = await copyText(owned.phone);
    toast(ok ? '已复制手机号，请切回企业微信添加好友' : '复制失败，请长按手机号手动复制', ok ? 'success' : 'error');
  }

  /** P2-2：已成交客户详情横幅 → 一键复制成交客户信息（当前客户真实姓名 / 票型 / 成交备注） */
  async function handleCopyConverted() {
    if (!owned) return;
    const note = convertNoteFromLogs(detail.logs) || recentConvertNote || '';
    const text = convertCopyText(owned.name, (owned.ticket_types || []).join(' / '), note);
    const ok = await copyText(text);
    toast(ok ? '已复制成交信息，可直接粘贴到业绩上报备注栏' : `复制失败，请长按手动复制：${text}`, ok ? 'success' : 'error');
  }

  function startDial() {
    if (!owned || owned.pool_status !== 'claimed') return;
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
  }

  function openDetailSheet(mode: 'followup' | 'appt') {
    setWithAppt(mode === 'appt');
    setSheetMode(mode);
  }

  function showVersionConflict(error: unknown, prefix = '') {
    if (!(error instanceof ApiError) || error.status !== 409) return false;
    setVersionConflict(prefix + errorText(error, '客户记录已更新，请刷新最新记录'));
    return true;
  }

  async function refreshVersion() {
    if (!onRefreshConflict || saving) return;
    setSaving(true);
    try {
      await onRefreshConflict();
      setVersionConflict('');
    } catch (error) {
      toast(errorText(error, '刷新失败，草稿已保留，请稍后重试'), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function saveFollowup(options: { andNext?: boolean } = {}) {
    if (!owned || saving || versionConflict) return;
    if (!perms.can_followup || owned.pool_status !== 'claimed') return;
    // 上一次「跟进已保存、预约未保存」：主按钮直接重试预约，保留跟进内容不丢
    if (pendingApptRetry && withAppt) {
      await saveAppointmentOnly();
      return;
    }
    if (!result) {
      setFollowupError('请先选择拨打结果（填写内容已保留）。');
      toast('请先选择拨打结果', 'error');
      return;
    }
    // R4-02：保存跟进会刷新详情快照，先作废进行中的旧分页请求
    invalidateFollowupRequests();
    setFollowupsLoading(false);
    setFollowupError('');
    setAppointmentError('');
    setSaving(true);
    const stopped = result === 'invalid_number' || result === 'refused';
    const resultLabel = data.dictionaries.followupResults.find((item) => item.value === result)?.label || result;
    const wantAppt = withAppt && !stopped;
    try {
      const res = await crmPoolApi.followup(owned.id, {
        result, intentLevel: intent, note, expectedUpdatedAt: owned.updated_at,
        ...(result === 'connected' || result === 'no_answer' ? { nextFollowupAt: localInputToIso(nextFollowup) } : {})
      });
      onFollowupLogged?.(owned.id, { resultLabel, note: Array.from(note.trim()).slice(0, 120).join('') });
      function clearFollowupDraft() {
        setResult('');
        setNote('');
      }
      setFollowupError('');
      if (stopped) {
        clearFollowupDraft();
        setWithAppt(false);
        setPendingApptRetry(false);
        setAppointmentError('');
        setSheetMode((current) => (current === 'followup' || current === 'appt' ? null : current));
        toast(`已保存：${result === 'invalid_number' ? '空号' : '明确拒联'}，客户停止联系且不再分配公海`, 'info');
        await onReload();
        if (options.andNext) onSavedAndNext?.();
        return;
      }
      if (wantAppt) {
        const appointmentAt = localInputToIso(apptAt);
        if (!appointmentAt) {
          clearFollowupDraft();
          const msg = '跟进已保存，预约未保存：请选择有效的到店时间';
          setPendingApptRetry(true);
          setAppointmentError(msg);
          toast(msg, 'error');
          await onReload();
          return;
        }
        try {
          await crmPoolApi.appointment(owned.id, {
            appointmentAt, appointmentNote: apptNote, nextFollowupAt: localInputToIso(nextFollowup),
            expectedUpdatedAt: res.lead.updated_at
          });
          clearFollowupDraft();
          toast(`已保存跟进与预约到店：${formatDateTime(appointmentAt)}`, 'success');
          setWithAppt(false);
          setPendingApptRetry(false);
          setAppointmentError('');
          setApptNote('');
          setSheetMode((current) => (current === 'followup' || current === 'appt' ? null : current));
          await onReload();
          if (options.andNext) onSavedAndNext?.();
          return;
        } catch (error) {
          // 第 1 步成功而第 2 步失败：明确 Toast + 内联提示，完整保留预约输入并允许单独重试预约
          setPendingApptRetry(true);
          if (showVersionConflict(error, '跟进已保存，预约未保存。')) return;
          clearFollowupDraft();
          const detailMsg = errorText(error, '请稍后重试');
          const msg = `跟进已保存，预约未保存：${detailMsg}`;
          setAppointmentError(msg);
          setFollowupError('');
          toast(msg, 'error');
          await onReload();
          return;
        }
      }
      clearFollowupDraft();
      toast('跟进已保存，历史记录已留痕', 'success');
      setWithAppt(false);
      setApptNote('');
      setSheetMode((current) => (current === 'followup' || current === 'appt' ? null : current));
      await onReload();
      if (options.andNext) onSavedAndNext?.();
    } catch (error) {
      // 跟进本身保存失败：保留全部输入并允许重试提交
      if (showVersionConflict(error)) return;
      const msg = errorText(error, '保存跟进失败，已保留输入内容，请检查网络后重试');
      setFollowupError(msg);
      toast(msg, 'error');
    } finally {
      setSaving(false);
    }
  }

  async function saveAppointmentOnly() {
    if (!owned || saving || versionConflict) return;
    const appointmentAt = localInputToIso(apptAt);
    if (!appointmentAt) {
      const msg = pendingApptRetry ? '跟进已保存，预约未保存：请选择有效的到店时间' : '请选择有效的到店时间';
      setAppointmentError(pendingApptRetry ? msg : '');
      toast(msg, 'error');
      return;
    }
    // R4-02：保存预约同样刷新详情快照，先作废进行中的旧分页请求
    invalidateFollowupRequests();
    setFollowupsLoading(false);
    setSaving(true);
    setAppointmentError('');
    try {
      await crmPoolApi.appointment(owned.id, {
        appointmentAt, appointmentNote: apptNote, nextFollowupAt: localInputToIso(nextFollowup),
        expectedUpdatedAt: owned.updated_at
      });
      if (pendingApptRetry) {
        setNote('');
        setResult('');
      }
      toast(`预约已保存：${formatDateTime(appointmentAt)}`, 'success');
      setApptNote('');
      setPendingApptRetry(false);
      setAppointmentError('');
      setWithAppt(false);
      setSheetMode((current) => (current === 'appt' || current === 'followup' ? null : current));
      await onReload();
    } catch (error) {
      if (showVersionConflict(error, pendingApptRetry ? '跟进已保存，预约未保存。' : '')) return;
      const detailMsg = errorText(error, '保存预约失败，请稍后重试');
      const msg = pendingApptRetry ? `跟进已保存，预约未保存：${detailMsg}` : detailMsg;
      setAppointmentError(msg);
      toast(msg, 'error');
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

  const canFollowupNow = Boolean(owned && owned.pool_status === 'claimed' && perms.can_followup);
  const hasMoreActions = Boolean(owned && owned.pool_status === 'claimed' && !readOnly && (perms.can_convert || perms.is_owner));

  // 桌面驾驶舱 ⌘+Enter / Ctrl+Enter 保存并下一位
  const saveRef = useRef(saveFollowup);
  saveRef.current = saveFollowup;
  useEffect(() => {
    if (variant !== 'cockpit' || isMobile) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        void saveRef.current({ andNext: true });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [variant, isMobile]);

  function renderFollowupForm(inSheet: boolean) {
    const idSuffix = inSheet ? 'sheet' : variant;
    const noteId = `crm-followup-note-${idSuffix}`;
    const nextId = `crm-followup-next-${idSuffix}`;
    const apptId = `crm-appt-at-${idSuffix}`;
    const apptNoteId = `crm-appt-note-${idSuffix}`;
    const primaryLabel = saving ? '保存中…' : pendingApptRetry && withAppt ? '重试保存预约' : variant === 'cockpit' ? '保存并下一位' : withAppt ? '保存跟进与预约' : '保存跟进';
    return (
      <section className={inSheet ? 'crm-followup-form crm-followup-form--sheet' : 'card crm-detail-card crm-followup-card'} data-testid="crm-followup-card">
        {inSheet ? null : (
          <div className="crm-card-head">
            <h3>{withAppt ? '记跟进 + 预约到店' : '记跟进'}</h3>
            <span className="crm-muted">拨打结果必填；空号/拒联保存后自动停联</span>
          </div>
        )}
        {versionConflict ? (
          <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-version-conflict-banner">
            <AlertTriangle size={15} />
            <div className="crm-followup-error-actions">
              <span>{versionConflict}</span>
              <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" disabled={saving}
                onClick={() => void refreshVersion()}>刷新最新记录</button>
            </div>
          </div>
        ) : null}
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
          <label htmlFor={noteId}>跟进记录</label>
          <textarea id={noteId} className="input crm-textarea" data-testid="crm-followup-note" rows={inSheet ? 2 : 3} maxLength={1000}
            placeholder="例如：客户想了解亲子体验课，约周六上午到店" value={note} onChange={(event) => setNote(event.target.value)} />
        </div>
        <div className="crm-field">
          <label htmlFor={nextId}>下次跟进时间</label>
          <div className="crm-preset-chips" role="group" aria-label="快捷下次跟进时间">
            {CRM_NEXT_PRESETS.map((preset) => (
              <button key={preset.key} type="button" data-testid={`crm-next-preset-${preset.key}`}
                className={`crm-preset-chip${nextPreset === preset.key ? ' is-selected' : ''}`}
                onClick={() => applyPreset(preset.key)}>{preset.label}</button>
            ))}
            <button type="button" data-testid="crm-next-preset-custom"
              className={`crm-preset-chip${nextPreset === 'custom' ? ' is-selected' : ''}`}
              onClick={() => { setNextPreset('custom'); nextInputRef.current?.focus(); }}>自定义</button>
          </div>
          <input id={nextId} ref={nextInputRef} className="input" type="datetime-local" data-testid="crm-followup-next" value={nextFollowup}
            onChange={(event) => { setNextFollowup(event.target.value); setNextPreset('custom'); }} />
        </div>
        <label className="crm-check-row">
          <input type="checkbox" data-testid="crm-followup-with-appt" checked={withAppt}
            onChange={(event) => { setWithAppt(event.target.checked); if (event.target.checked) setPendingApptRetry(false); }} />
          <span>顺带预约到店（一次提交，同时保存跟进与到店预约）</span>
        </label>
        {withAppt ? (
          <div className="crm-appt-block" data-testid="crm-appointment-card">
            <div className="crm-field-row">
              <div className="crm-field"><label htmlFor={apptId}>到店时间</label><input id={apptId} className="input" type="datetime-local" data-testid="crm-appointment-time" value={apptAt} onChange={(event) => setApptAt(event.target.value)} /></div>
              <div className="crm-field"><label htmlFor={apptNoteId}>预约备注</label><input id={apptNoteId} className="input" data-testid="crm-appointment-note" maxLength={500} placeholder="例如：亲子体验课，提前 10 分钟到前台" value={apptNote} onChange={(event) => setApptNote(event.target.value)} /></div>
            </div>
            <div className="crm-muted crm-appt-status">{owned?.appointment_at ? `当前已预约 ${formatDateTime(owned.appointment_at)}` : '当前未预约'}</div>
            {appointmentError ? (
              <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-appointment-error">
                <AlertTriangle size={15} />
                <div className="crm-followup-error-actions">
                  <span>{appointmentError}</span>
                  <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-appointment-retry" disabled={saving || Boolean(versionConflict)} onClick={() => void saveAppointmentOnly()}>重试预约</button>
                </div>
              </div>
            ) : null}
            <div className="crm-appt-actions">
              <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-save-appointment" disabled={saving || Boolean(versionConflict)} onClick={() => void saveAppointmentOnly()}>{saving ? '保存中…' : '仅保存预约'}</button>
              {pendingApptRetry ? <span className="crm-muted">跟进已保存，仅需重试预约</span> : null}
            </div>
          </div>
        ) : null}
        {followupError ? (
          <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-followup-error">
            <AlertTriangle size={15} />
            <div className="crm-followup-error-actions">
              <span>{followupError}</span>
              <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-followup-retry" disabled={saving || Boolean(versionConflict)} onClick={() => void saveFollowup()}>重试提交</button>
            </div>
          </div>
        ) : null}
        <div className={variant === 'cockpit' && !inSheet ? 'crm-form-actions is-cockpit' : 'crm-form-actions'}>
          {variant === 'cockpit' && !inSheet ? (
            <>
              <button type="button" className="btn btn-primary crm-btn crm-btn-block" data-testid="crm-save-and-next" disabled={saving || Boolean(versionConflict)} onClick={() => void saveFollowup({ andNext: true })}>
                {saving ? '保存中…' : pendingApptRetry && withAppt ? '重试保存预约' : '保存并下一位'}
                <span className="crm-kbd-hint">⌘↵</span>
              </button>
              <button type="button" className="btn btn-secondary crm-btn crm-btn-block" data-testid="crm-save-followup" disabled={saving || Boolean(versionConflict)} onClick={() => void saveFollowup()}>{saving ? '保存中…' : '仅保存'}</button>
            </>
          ) : (
            <button type="button" className="btn btn-primary crm-btn crm-btn-block" data-testid="crm-save-followup" disabled={saving || Boolean(versionConflict)} onClick={() => void saveFollowup()}>{primaryLabel}</button>
          )}
        </div>
      </section>
    );
  }

  return (
    <div className={`crm-detail crm-detail--${variant}${isMobile ? ' is-mobile' : ''}`} data-testid="crm-lead-detail">
      <div className="crm-detail-topbar">
        <button type="button" className="crm-back-btn" onClick={handleBack} data-testid="crm-detail-back">‹ 返回列表</button>
        {!isMobile && hasMoreActions ? (
          <div className="crm-more-wrap" ref={moreRef}>
            <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-more-btn" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>
              更多 <ChevronDown size={14} />
            </button>
            {moreOpen ? (
              <div className="crm-more-menu" role="menu">
                {perms.can_convert ? <button type="button" role="menuitem" data-testid="crm-convert-btn" onClick={() => { setMoreOpen(false); setSheet({ type: 'convert', leadId: owned!.id, note: '' }); }}><CheckCircle2 size={14} />标记已成交</button> : null}
                {perms.is_owner ? <button type="button" role="menuitem" data-testid="crm-return-btn" onClick={() => { setMoreOpen(false); setSheet({ type: 'return', leadId: owned!.id, reason: '' }); }}><RotateCcw size={14} />退回公海</button> : null}
                {perms.is_owner ? <button type="button" role="menuitem" className="is-danger" data-testid="crm-stop-btn" onClick={() => { setMoreOpen(false); setSheet({ type: 'stop', leadId: owned!.id, reason: '' }); }}><PhoneOff size={14} />空号 / 拒联停联</button> : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <section className="card crm-lead-hero crm-lead-hero--compact" data-testid="crm-lead-card">
        <div className="crm-lead-top">
          <div className="crm-lead-ident">
            <span className={`crm-avatar${owned?.pool_status === 'invalid_stopped' ? ' is-gray' : ''}`}>{displayName.slice(0, 1)}</span>
            <div className="crm-lead-title">
              <h2>{displayName}
                <span className={`crm-badge crm-badge-${owned ? statusTone(owned.pool_status) : 'info'}`} data-testid="crm-lead-status">
                  {owned ? owned.pool_status_label : '公海 · 脱敏'}
                </span>
                {owned ? <span className={`crm-badge crm-badge-${intentTone(owned.intent_level)}`} data-testid="crm-lead-intent">{owned.intent_label}意向</span> : null}
                {owned?.overdue ? <span className="crm-badge crm-badge-danger" data-testid="crm-lead-overdue">逾期未跟进</span> : null}
              </h2>
              <div className="crm-lead-sub">{owned ? `${owned.source_channel} · 合并 ${owned.order_count} 笔订单${owned.ticket_types.length ? ` · ${owned.ticket_types.join(' / ')}` : ''}` : `${pool?.source_channel} · 合并 ${pool?.order_count} 笔订单${pool?.ticket_types.length ? ` · ${pool.ticket_types.join(' / ')}` : ''}`}</div>
            </div>
          </div>
        </div>
        <div className="crm-phone-row">
          {perms.can_view_phone && owned ? (
            <>
              <div className="crm-phone-main">
                <strong className="crm-phone-full" data-testid="crm-lead-phone">{owned.phone}</strong>
                <span className="crm-phone-hint">已解锁 · 可复制加企微</span>
              </div>
              <div className="crm-phone-actions">
                <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-copy-phone-btn" onClick={() => void handleCopyPhone()}><Copy size={14} />一键复制手机号</button>
                {!isMobile ? <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-dial-btn" disabled={owned.pool_status !== 'claimed'} onClick={startDial}><PhoneCall size={14} />拨号</button> : null}
              </div>
            </>
          ) : (
            <div className="crm-phone-main">
              <strong className="crm-phone-full" data-testid="crm-lead-phone">{pool?.phone_masked || '—'}</strong>
              <span className="crm-phone-hint">领取后解锁完整手机号</span>
            </div>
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
        <div className="crm-meta-grid">
          {owned ? (
            <>
              <div><span>已购票型</span><strong>{owned.ticket_types.length ? owned.ticket_types.join(' / ') : '—'}</strong></div>
              <div><span>订单 / 来源</span><strong>{owned.order_count} 笔 · {owned.source_channel}</strong></div>
              <div><span>最近到店</span><strong>{formatDateTime(owned.last_visit_at)}</strong></div>
              <div><span>预约到店</span><strong>{owned.appointment_at ? `${shortTime(owned.appointment_at)}${owned.appointment_note ? ` · ${owned.appointment_note}` : ''}` : '未预约'}</strong></div>
            </>
          ) : (
            <>
              <div><span>合并订单</span><strong>{pool?.order_count} 笔</strong></div>
              <div><span>已购票型</span><strong>{pool?.ticket_types.length ? pool.ticket_types.join(' / ') : '—'}</strong></div>
              <div><span>最近到店</span><strong>{formatDateTime(pool?.last_visit_at)}</strong></div>
              <div><span>冷却状态</span><strong>{pool?.cooldown_until ? `冷却至 ${formatDateTime(pool.cooldown_until)}` : '可领取'}</strong></div>
            </>
          )}
        </div>
      </section>

      {owned?.pool_status === 'invalid_stopped' ? (
        <div className="crm-banner crm-banner-warn" data-testid="crm-invalid-banner">
          <ShieldAlert size={16} /><span>该客户已标记「{owned.frozen_reason || '无效/拒联'}」并停止联系：不占在库名额、不再退回公海或重新分配，防止反复打扰。</span>
        </div>
      ) : null}
      {owned?.pool_status === 'converted' ? (
        <div className="crm-banner crm-banner-ok crm-converted-banner" data-testid="crm-converted-banner">
          <CheckCircle2 size={16} />
          <span>该客户已标记成交：不占在库名额、不再参与自动回收，历史跟进完整保留。<a className="crm-inline-link" href="/assessment/report" data-testid="crm-report-link">前往企微业绩上报 ›</a></span>
          <button type="button" className="btn btn-secondary crm-btn crm-btn-sm crm-convert-copy-btn" data-testid="crm-copy-convert-info" onClick={() => void handleCopyConverted()}>
            <Copy size={14} />一键复制成交客户信息
          </button>
        </div>
      ) : null}

      <div className={variant === 'cockpit' && !isMobile ? 'crm-detail-cols is-cockpit' : 'crm-detail-cols'}>
        {owned ? (
          <section className="card crm-detail-card crm-timeline-card" data-testid="crm-timeline">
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

        {canFollowupNow && !isMobile && !readOnly ? (
          <div className="crm-form-col" ref={followupCardRef}>
            {renderFollowupForm(false)}
          </div>
        ) : null}
      </div>

      {/* 手机端固定底部拇指操作栏（>=48px + 安全区） */}
      {isMobile && !readOnly && perms.is_owner && owned ? (
        <div className="crm-thumb-bar" data-testid="crm-thumb-bar" role="toolbar" aria-label="客户快捷操作">
          <button type="button" className="crm-thumb-btn" data-testid="crm-dial-btn" disabled={owned.pool_status !== 'claimed' || !perms.can_view_phone} onClick={startDial}><PhoneCall size={17} /><span>拨号</span></button>
          <button type="button" className="crm-thumb-btn" data-testid="crm-thumb-copy-wecom" onClick={() => void handleCopyWecom()}><Copy size={17} /><span>复制加企微</span></button>
          <button type="button" className="crm-thumb-btn is-primary" data-testid="crm-thumb-followup" disabled={!canFollowupNow} onClick={() => openDetailSheet('followup')}><CheckCircle2 size={17} /><span>记跟进</span></button>
          <button type="button" className="crm-thumb-btn" data-testid="crm-thumb-appt" disabled={!canFollowupNow} onClick={() => openDetailSheet('appt')}><Clock size={17} /><span>约到店</span></button>
          <button type="button" className="crm-thumb-btn" data-testid="crm-thumb-more" onClick={() => setSheetMode('more')}><MoreHorizontal size={17} /><span>更多</span></button>
        </div>
      ) : null}

      {isMobile && (sheetMode === 'followup' || sheetMode === 'appt') ? (
        <BottomSheet
          type={sheetMode}
          title={sheetMode === 'appt' ? `预约到店 · ${displayName}` : `记跟进 · ${displayName}`}
          subtitle="拨打结果必填；勾选「顺带预约到店」可一次保存同时留痕"
          onClose={() => setSheetMode(null)}
        >
          {renderFollowupForm(true)}
        </BottomSheet>
      ) : null}

      {isMobile && sheetMode === 'more' && owned ? (
        <BottomSheet type="more" title={`更多操作 · ${displayName}`} onClose={() => setSheetMode(null)}>
          <div className="crm-more-sheet">
            {perms.can_convert ? (
              <button type="button" className="crm-more-item" data-testid="crm-more-convert" onClick={() => { setSheetMode(null); setSheet({ type: 'convert', leadId: owned.id, note: '' }); }}>
                <strong>标记已成交</strong><span>释放 1 个在库名额，不再自动回收；随后可前往企微业绩上报。</span>
              </button>
            ) : null}
            {perms.is_owner ? (
              <button type="button" className="crm-more-item" data-testid="crm-more-return" onClick={() => { setSheetMode(null); setSheet({ type: 'return', leadId: owned.id, reason: '' }); }}>
                <strong>退回公海</strong><span>退回后 3 天内公海暂不可领，7 天内本人不可重领；历史跟进保留。</span>
              </button>
            ) : null}
            {perms.is_owner ? (
              <button type="button" className="crm-more-item is-danger" data-testid="crm-more-stop" onClick={() => { setSheetMode(null); setSheet({ type: 'stop', leadId: owned.id, reason: '' }); }}>
                <strong>空号 / 拒联停联</strong><span>停止联系且永不再分配公海，并释放 1 个在库名额。</span>
              </button>
            ) : null}
          </div>
        </BottomSheet>
      ) : null}
    </div>
  );
}

/* ------------------------------ 员工端主视图 ------------------------------ */

function EmployeeWorkbench({ data, onRefresh, toast }: { data: CrmPoolBootstrap; onRefresh: () => Promise<void>; toast: ToastFn }) {
  const isMobile = useMediaQuery('(max-width: 767px)');
  const isWide = useMediaQuery('(min-width: 1080px)');
  // P1：一级三栏平铺「今日待办 / 我的客户 / 客户公海」；兼容旧链接 ?crmTab=today|overdue|mine|pool（含 hash 深链查询串）
  const [tab, setTab] = useState<CrmTabKey>(() => resolveCrmTab(window.location.search, window.location.hash));
  const [todayFilter, setTodayFilter] = useState<CrmTodayFilterKey>(() => resolveCrmTodayFilter(window.location.search, window.location.hash));
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CrmPoolLeadDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailSheet, setDetailSheet] = useState<DetailSheetMode>(null);
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [sheetError, setSheetError] = useState('');
  const [convertedNotice, setConvertedNotice] = useState(false);
  // P2-2：最近一次标记成交时缓存在内存的客户名 / 票型 / 成交备注（仅供顶部横幅一键复制，不落库）
  const [lastConverted, setLastConverted] = useState<{ leadId: string; name: string; tickets: string; note: string } | null>(null);
  const [recentSummaries, setRecentSummaries] = useState<Record<string, RecentSummary>>({});
  const [poolItems, setPoolItems] = useState<CrmPoolLeadPoolItem[]>(data.pool);
  const [poolPaging, setPoolPaging] = useState(data.poolPaging);
  const [poolFilters, setPoolFilters] = useState({ source: data.poolPaging.source || '', search: data.poolPaging.search || '' });
  const [searchInput, setSearchInput] = useState(data.poolPaging.search || '');
  const [sourceInput, setSourceInput] = useState(data.poolPaging.source || '');
  const [poolSort, setPoolSort] = useState<'recent' | 'orders'>('recent');
  const [poolOnlyClaimable, setPoolOnlyClaimable] = useState(false);
  const [poolFilterOpen, setPoolFilterOpen] = useState(false);
  const [poolLoading, setPoolLoading] = useState(false);
  const [poolError, setPoolError] = useState('');
  const [poolConflictMsg, setPoolConflictMsg] = useState('');
  // 我的客户：前端搜索 / 意向 / 状态 / 排序
  const [mineSearch, setMineSearch] = useState('');
  const [mineIntent, setMineIntent] = useState('');
  const [mineStatus, setMineStatus] = useState<CrmMineStatusFilter>('');
  const [mineSort, setMineSort] = useState<CrmMineSortKey>('next');
  // N7：历史已流转客户独立分页（默认 30 条），与最多 20 条全量在库客户分离
  const [historyItems, setHistoryItems] = useState<CrmPoolLeadOwned[]>(data.myHistory || []);
  const [historyPaging, setHistoryPaging] = useState(data.myHistoryPaging || { page: 1, pageSize: 30, total: (data.myHistory || []).length, hasMore: false });
  const scrollPosRef = useRef(0);
  const restoreScrollRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const suppressAutoSelectRef = useRef(false);

  useEffect(() => {
    setHistoryItems(data.myHistory || []);
    setHistoryPaging(data.myHistoryPaging || { page: 1, pageSize: 30, total: (data.myHistory || []).length, hasMore: false });
  }, [data]);

  useEffect(() => { setSheetError(''); }, [sheet?.type]);

  const rememberSummary = useCallback((leadId: string, summary: RecentSummary) => {
    setRecentSummaries((prev) => ({ ...prev, [leadId]: summary }));
  }, []);
  const handleDirtyChange = useCallback((dirty: boolean) => { dirtyRef.current = dirty; }, []);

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
  // 今日待办：逾期 ∪ 今日待跟 ∪ 今日预约 ∪ 未来 7 天预约，按客户 id 去重并排序
  const todo = useMemo(() => buildTodayTodo(activeLeads, {
    todayFollowupIds: data.todayFollowupIds,
    todayAppointmentIds: data.todayAppointmentIds,
    today: data.today
  }), [activeLeads, data.todayFollowupIds, data.todayAppointmentIds, data.today]);
  const todayList = useMemo(() => filterTodayTodo(todo, todayFilter), [todo, todayFilter]);
  const mineIntentValue = mineIntent === 'pending' ? 'pending' : mineIntent;
  const mineActive = useMemo(() => queryMineLeads(activeLeads, {
    search: mineSearch, intent: mineIntentValue, status: mineStatus, sort: mineSort
  }), [activeLeads, mineSearch, mineIntentValue, mineStatus, mineSort]);
  const closedVisible = useMemo(() => queryClosedLeads(historyItems, {
    search: mineSearch, intent: mineIntentValue, status: mineStatus
  }), [historyItems, mineSearch, mineIntentValue, mineStatus]);
  const showClosedSection = mineStatus === '' || mineStatus === 'converted' || mineStatus === 'invalid_stopped';
  const poolVisible = useMemo(() => {
    let items = poolItems;
    if (poolOnlyClaimable) items = items.filter((item) => item.claimable);
    if (poolSort === 'orders') {
      items = items.slice().sort((a, b) => (b.order_count - a.order_count)
        || String(b.last_visit_at || '').localeCompare(String(a.last_visit_at || ''))
        || String(a.id).localeCompare(String(b.id)));
    }
    return items;
  }, [poolItems, poolOnlyClaimable, poolSort]);

  const currentListIds = useMemo(() => {
    if (tab === 'today') return todayList.map((lead) => lead.id);
    if (tab === 'mine') {
      return [
        ...mineActive.map((lead) => lead.id),
        ...(showClosedSection ? closedVisible.map((lead) => lead.id) : [])
      ];
    }
    return poolVisible.map((item) => item.id);
  }, [tab, todayList, mineActive, closedVisible, showClosedSection, poolVisible]);
  const currentListIdsRef = useRef<string[]>([]);
  currentListIdsRef.current = currentListIds;
  const detailIdRef = useRef<string | null>(null);
  detailIdRef.current = detailId;

  const loadDetail = useCallback(async (id: string, { silent = false, preserveOnError = false } = {}) => {
    if (!silent) { setDetail(null); setDetailLoading(true); }
    try {
      const next = await crmPoolApi.lead(id);
      setDetail(next);
      if (isOwnedLead(next.lead)) {
        const summary = persistedSummary(next.lead);
        if (summary) rememberSummary(next.lead.id, summary);
      }
    } catch (error) {
      if (preserveOnError) throw error;
      suppressAutoSelectRef.current = true;
      toast(errorText(error, '客户详情加载失败，可能已被回收或无权查看'), 'error');
      setDetailId(null); setDetail(null);
    } finally { setDetailLoading(false); }
  }, [rememberSummary, toast]);

  function openDetail(id: string) {
    if (detailId && id !== detailId && dirtyRef.current && !window.confirm('备注尚未保存，确定切换客户吗？')) return;
    if (!detailId) scrollPosRef.current = window.scrollY;
    suppressAutoSelectRef.current = false;
    setDetailSheet(null);
    setDetailId(id);
    void loadDetail(id);
    if (isMobile) requestAnimationFrame(() => window.scrollTo(0, 0));
  }
  function backToList() {
    suppressAutoSelectRef.current = true;
    const restoreY = scrollPosRef.current;
    restoreScrollRef.current = restoreY;
    setDetailId(null); setDetail(null); setDetailSheet(null);
    if (tab === 'pool') {
      void onRefresh();
      void loadPool({ page: poolPaging.page, source: poolFilters.source, search: poolFilters.search, silent: true, restoreY });
    } else {
      void onRefresh();
    }
  }
  function switchTo(id: string) {
    if (id !== detailId) openDetail(id);
  }
  useEffect(() => {
    if (detailId !== null || restoreScrollRef.current === null) return;
    const y = restoreScrollRef.current;
    restoreScrollRef.current = null;
    requestAnimationFrame(() => { requestAnimationFrame(() => window.scrollTo(0, y)); });
  }, [detailId]);

  // 电脑端双栏驾驶舱：进入「今日待办 / 我的客户」且未选客户时自动选中首位，打开即见时间轴与表单
  useEffect(() => {
    if (!isWide || isMobile || tab === 'pool' || detailId || detailLoading) return;
    if (suppressAutoSelectRef.current) return;
    const first = currentListIds[0];
    if (first) openDetail(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWide, isMobile, tab, detailId, detailLoading, currentListIds]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (sheet || detailSheet) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (event.key === 'Escape' && detailId) {
        if (dirtyRef.current && !window.confirm('备注尚未保存，确定返回吗？')) return;
        event.preventDefault();
        backToList();
        return;
      }
      if (!isWide || isMobile) return;
      if (event.key !== 'j' && event.key !== 'k' && event.key !== 'J' && event.key !== 'K') return;
      const list = currentListIdsRef.current;
      if (list.length === 0) return;
      event.preventDefault();
      const idx = detailIdRef.current ? list.indexOf(detailIdRef.current) : -1;
      const delta = event.key === 'j' || event.key === 'J' ? 1 : -1;
      const nextIdx = idx < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, idx + delta));
      const nextId = list[nextIdx];
      if (nextId && nextId !== detailIdRef.current) switchTo(nextId);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  async function reloadAll() {
    await onRefresh();
    if (detailId) await loadDetail(detailId, { silent: true });
  }

  function handleSavedAndNext() {
    // 修复：当前客户完成跟进后可能已从「今日待办」等列表移出（剩余 1 位也应切换到它），由纯函数统一判断
    const nextId = pickNextLeadId(currentListIdsRef.current, detailIdRef.current);
    if (!nextId) { toast('已是最后一位客户', 'info'); return; }
    suppressAutoSelectRef.current = false;
    setDetailSheet(null);
    setDetailId(nextId);
    void loadDetail(nextId);
  }

  function applyFilters() {
    const next = { source: sourceInput, search: searchInput.trim() };
    setPoolFilters(next);
    void loadPool({ page: 1, ...next });
  }
  function resetFilters() {
    setSourceInput('');
    setSearchInput('');
    setPoolSort('recent');
    setPoolOnlyClaimable(false);
    setPoolFilters({ source: '', search: '' });
    void loadPool({ page: 1, source: '', search: '' });
  }
  function applyTab(key: CrmTabKey) {
    suppressAutoSelectRef.current = false;
    setTab(key);
    setDetailId(null);
    setDetail(null);
    setDetailSheet(null);
    setPoolConflictMsg('');
    setConvertedNotice(false);
    if (key === 'pool') {
      void loadPool({ page: poolPaging.page, source: poolFilters.source, search: poolFilters.search, silent: true });
    }
  }
  function openTab(key: CrmTabKey) {
    if (detailId && dirtyRef.current && !window.confirm('备注尚未保存，确定切换分区吗？')) return;
    applyTab(key);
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
      dirtyRef.current = false;
      suppressAutoSelectRef.current = false;
      setDetailId(null); setDetail(null); setDetailSheet(null);
      setTab('mine');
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
  function leadConvertSummary(leadId: string): { name: string; tickets: string } {
    const fromDetail = detail && detail.lead.id === leadId ? detail.lead : null;
    const ownedLead = fromDetail && isOwnedLead(fromDetail)
      ? fromDetail
      : [...data.myLeads, ...(data.myHistory || [])].find((item) => item.id === leadId) || null;
    const name = ownedLead
      ? ownedLead.name
      : (fromDetail?.name_masked || data.pool.find((item) => item.id === leadId)?.name_masked || '—');
    const tickets = ownedLead ? (ownedLead.ticket_types || []).join(' / ') : '';
    return { name, tickets };
  }

  async function handleCopyLastConverted() {
    const text = convertCopyText(lastConverted?.name || '', lastConverted?.tickets || '', lastConverted?.note || '');
    const ok = await copyText(text);
    toast(ok ? '已复制成交信息，可直接粘贴到业绩上报备注栏' : `复制失败，请长按手动复制：${text}`, ok ? 'success' : 'error');
  }

  async function confirmConvert(sheetState: Extract<SheetState, { type: 'convert' }>) {
    if (busy) return;
    setBusy(true);
    setSheetError('');
    try {
      await crmPoolApi.convertLead(sheetState.leadId, sheetState.note);
      const summary = leadConvertSummary(sheetState.leadId);
      setLastConverted({ leadId: sheetState.leadId, name: summary.name, tickets: summary.tickets, note: String(sheetState.note || '').trim() });
      setSheet(null);
      setSheetError('');
      setConvertedNotice(true);
      toast('已标记成交：释放在库名额，不再自动回收；可前往企微业绩上报', 'success');
      await reloadAll();
    } catch (error) { setSheetError(errorText(error, '标记成交失败，请稍后重试')); }
    finally { setBusy(false); }
  }

  const poolFull = data.capacity.held >= data.capacity.limit;
  const totalPages = Math.max(1, Math.ceil(poolPaging.total / Math.max(1, poolPaging.pageSize)));
  const activeFilterCount = (poolFilters.source ? 1 : 0) + (poolSort !== 'recent' ? 1 : 0) + (poolOnlyClaimable ? 1 : 0);

  function poolActionLabel(item: CrmPoolLeadPoolItem): string {
    if (busy) return '处理中…';
    const blockReason = item.claim_block_reason || '';
    if (blockReason === 'COOLDOWN_ACTIVE') return '冷却中';
    if (blockReason === 'CAPACITY_LIMIT_REACHED') return '在库已满';
    if (blockReason === 'OVERDUE_CLAIM_BLOCKED') return '有逾期客户';
    return '领取';
  }

  function renderPoolCard(item: CrmPoolLeadPoolItem) {
    const disabled = busy || !item.claimable;
    return (
      <article key={item.id} className={`card crm-lead-row crm-pool-item${detailId === item.id ? ' is-selected' : ''}`} data-testid="crm-pool-item" data-lead-id={item.id}>
        <div className="crm-lead-main">
          <strong>{item.name_masked}
            {item.cooldown_active ? <span className="crm-badge crm-badge-warn">冷却至 {shortTime(item.cooldown_until)}</span> : null}
            {item.original_claimer_blocked ? <span className="crm-badge crm-badge-warn">原领取人 7 天内不可领</span> : null}
          </strong>
          <span className="crm-phone-line"><span className="crm-phone-masked" data-testid="crm-pool-phone">{item.phone_masked}</span> · {item.source_channel} · {item.ticket_types.length ? item.ticket_types.join(' / ') : '—'}</span>
          <span className="crm-lead-meta">最近到店 {dayText(item.last_visit_at)} · 合并 {item.order_count} 笔</span>
          {disabled && item.claim_block_message && item.claim_block_reason !== 'COOLDOWN_ACTIVE' ? <span className="crm-lead-warn">{item.claim_block_message}</span> : null}
        </div>
        <div className="crm-pool-actions">
          <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-detail-btn" onClick={() => openDetail(item.id)}>详情</button>
          <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-claim-btn" disabled={disabled}
            title={disabled ? (item.claim_block_message || '暂不可领取') : ''} onClick={() => void claim(item.id)}>
            {poolActionLabel(item)}
          </button>
        </div>
      </article>
    );
  }

  function renderPoolRow(item: CrmPoolLeadPoolItem) {
    const disabled = busy || !item.claimable;
    const statusLabel = item.claimable ? '可领取'
      : item.claim_block_reason === 'COOLDOWN_ACTIVE' ? `冷却至 ${shortTime(item.cooldown_until)}`
        : item.claim_block_reason === 'CAPACITY_LIMIT_REACHED' ? '在库已满'
          : item.claim_block_reason === 'OVERDUE_CLAIM_BLOCKED' ? '有逾期客户' : '暂不可领取';
    return (
      <tr key={item.id} data-testid="crm-pool-item" data-lead-id={item.id} className={`is-clickable${detailId === item.id ? ' is-selected' : ''}`} onClick={() => openDetail(item.id)}>
        <td><strong>{item.name_masked}</strong>{item.cooldown_active ? <div className="crm-muted">冷却至 {shortTime(item.cooldown_until)}</div> : null}{item.original_claimer_blocked ? <div className="crm-muted">原领取人 7 天内不可领</div> : null}</td>
        <td className="crm-mono"><span className="crm-phone-masked" data-testid="crm-pool-phone">{item.phone_masked}</span></td>
        <td>{item.ticket_types.length ? item.ticket_types.join(' / ') : '—'}</td>
        <td className="num">{item.order_count}</td>
        <td>{item.source_channel}</td>
        <td>{dayText(item.last_visit_at)}</td>
        <td><span className={`crm-badge crm-badge-${item.claimable ? 'ok' : 'warn'}`}>{statusLabel}</span></td>
        <td onClick={(event) => event.stopPropagation()}>
          <div className="crm-pool-actions">
            <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-detail-btn" onClick={(event) => { event.stopPropagation(); openDetail(item.id); }}>详情</button>
            <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-claim-btn" disabled={disabled}
              title={disabled ? (item.claim_block_message || '暂不可领取') : ''} onClick={(event) => { event.stopPropagation(); void claim(item.id); }}>
              {poolActionLabel(item)}
            </button>
          </div>
        </td>
      </tr>
    );
  }

  function renderPoolContent() {
    return (
      <div data-testid="crm-pool-panel" className="crm-pool-panel">
        <div className={`crm-banner ${poolFull ? 'crm-banner-warn' : 'crm-banner-info'} crm-pool-capacity-banner`} data-testid="crm-pool-capacity-banner">
          <ShieldAlert size={16} />
          <span>
            <span className="crm-capacity-pill" data-testid="crm-capacity-inline">在库 {data.capacity.held}/{data.capacity.limit}</span>
            {poolFull ? ' · 已达保留上限 20 人，请先消化后再领取。' : ' · 领取前仅显示脱敏信息，领取后解锁全号。'}
            {data.overdue.blocked ? ' · 名下有逾期客户，暂不可领取。' : ''}
          </span>
        </div>
        {poolConflictMsg ? (
          <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-pool-conflict">
            <AlertTriangle size={15} /><span>{poolConflictMsg}</span>
          </div>
        ) : null}
        <div className="crm-pool-toolbar" data-testid="crm-pool-filters">
          <div className="crm-pool-search-row">
            <Search size={15} aria-hidden="true" />
            <input id="crm-pool-search" className="input" data-testid="crm-pool-search" value={searchInput} maxLength={50}
              placeholder="搜脱敏称呼 / 尾号 / 来源" aria-label="搜索公海客户"
              onChange={(event) => setSearchInput(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); applyFilters(); } }} />
            <button type="button" className="btn btn-secondary crm-btn crm-btn-sm crm-pool-search-btn" data-testid="crm-pool-search-btn" disabled={poolLoading} onClick={applyFilters} aria-label="搜索公海客户">搜索</button>
            {isMobile ? (
              <button type="button" className={`btn btn-secondary crm-btn crm-btn-sm crm-pool-filter-toggle${poolFilterOpen ? ' is-open' : ''}`} data-testid="crm-pool-filter-toggle" aria-expanded={poolFilterOpen} onClick={() => setPoolFilterOpen((v) => !v)}>
                <Filter size={14} />筛选{activeFilterCount > 0 ? `(${activeFilterCount})` : ''}
              </button>
            ) : null}
          </div>
          <div className={`crm-pool-filter-panel${isMobile && !poolFilterOpen ? ' is-collapsed' : ''}`} data-testid="crm-pool-filter-panel">
            <select className="input crm-pool-source" data-testid="crm-pool-source" aria-label="来源渠道" value={sourceInput} onChange={(event) => {
              const value = event.target.value;
              setSourceInput(value);
              const next = { source: value, search: searchInput.trim() };
              setPoolFilters(next);
              void loadPool({ page: 1, ...next });
            }}>
              <option value="">全部来源</option>
              {CRM_SOURCE_FILTERS.map((source) => <option key={source} value={source}>{source}</option>)}
            </select>
            <select className="input crm-pool-sort" data-testid="crm-pool-sort" aria-label="排序方式" value={poolSort} onChange={(event) => setPoolSort(event.target.value as 'recent' | 'orders')}>
              <option value="recent">最近到店</option>
              <option value="orders">订单数</option>
            </select>
            <label className="crm-check-row crm-check-inline">
              <input type="checkbox" data-testid="crm-pool-only-claimable" checked={poolOnlyClaimable} onChange={(event) => setPoolOnlyClaimable(event.target.checked)} />
              <span>仅看可领取</span>
            </label>
            {isMobile ? (
              <div className="crm-pool-filter-actions">
                <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-pool-apply-btn" disabled={poolLoading} onClick={() => { applyFilters(); setPoolFilterOpen(false); }}>应用筛选</button>
                <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-reset-btn" disabled={poolLoading} onClick={resetFilters}>重置</button>
              </div>
            ) : (
              <button type="button" className="crm-link-btn crm-pool-reset" data-testid="crm-pool-reset-btn" disabled={poolLoading} onClick={resetFilters}>重置</button>
            )}
          </div>
        </div>
        <div className="crm-pool-list-head">
          <h3>可领取公海客户（<span data-testid="crm-pool-total">{poolPaging.total}</span>）</h3>
          <span>共 {poolPaging.total} 位 · 按手机号去重 · 每页 {poolPaging.pageSize} 位</span>
        </div>
        {poolError ? (
          <div className="crm-banner crm-banner-danger" role="alert" data-testid="crm-pool-error">
            <AlertTriangle size={15} /><span>{poolError}</span>
            <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-pool-retry" onClick={() => void loadPool({ page: poolPaging.page, source: poolFilters.source, search: poolFilters.search })}>重试</button>
          </div>
        ) : null}
        {poolLoading ? <div className="card crm-empty">正在加载公海客户…</div> : poolVisible.length === 0 ? (
          <div className="card crm-empty crm-empty-action" data-testid="crm-pool-empty">
            <p>{poolItems.length > 0 && poolOnlyClaimable ? '当前页没有可领取客户，可关闭「仅看可领取」或翻页查看。' : '公海暂无符合条件的客户。'}</p>
            <div className="crm-empty-btns">
              {poolOnlyClaimable ? <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" onClick={() => setPoolOnlyClaimable(false)}>关闭「仅看可领取」</button> : null}
              <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" onClick={resetFilters}>清除筛选</button>
            </div>
          </div>
        ) : isMobile ? (
          <div className="crm-list" data-testid="crm-pool-list">
            {poolVisible.map(renderPoolCard)}
          </div>
        ) : (
          <div className="crm-pool-table-wrap" data-testid="crm-pool-list">
            <table className="crm-table crm-pool-table">
              <thead>
                <tr><th>脱敏称呼</th><th>手机号</th><th>最近消费与票型</th><th className="num">订单数</th><th>来源</th><th>最近到店</th><th>状态</th><th>操作</th></tr>
              </thead>
              <tbody>{poolVisible.map(renderPoolRow)}</tbody>
            </table>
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
    );
  }

  function renderTodayRow(lead: CrmPoolLeadOwned) {
    const flag = todo.flags[lead.id];
    const summary = recentSummaries[lead.id] ?? persistedSummary(lead);
    return (
      <button key={lead.id} type="button" className={`card crm-lead-row crm-todo-row${detailId === lead.id ? ' is-selected' : ''}`} data-testid="crm-today-item" onClick={() => openDetail(lead.id)}>
        <div className="crm-lead-main">
          <strong>{lead.name}
            {lead.intent_level ? <span className={`crm-badge crm-badge-${intentTone(lead.intent_level)}`}>{lead.intent_label}意向</span> : null}
            {lead.overdue ? <span className="crm-badge crm-badge-danger">逾期 · {overdueReasonLabel(lead.overdue_kind)}</span> : null}
            {flag?.apptToday ? <span className="crm-badge crm-badge-ok">今日预约 {lead.appointment_at ? shortTime(lead.appointment_at).slice(6) : ''}</span> : null}
            {!flag?.apptToday && flag?.weekAppt ? <span className="crm-badge crm-badge-info">预约 {shortTime(lead.appointment_at)}</span> : null}
          </strong>
          <span>{lead.ticket_types.length ? lead.ticket_types.join(' / ') : '—'} · {lead.order_count} 单 · {lead.source_channel} · {lead.phone_masked}</span>
          <span className="crm-lead-meta">
            {flag?.weekAppt && lead.appointment_at ? `到店 ${shortTime(lead.appointment_at)} · ` : ''}
            下次跟进 {shortTime(lead.next_followup_at)} · 领取 {shortTime(lead.claimed_at)}
          </span>
          {summary ? <span className="crm-recent-summary">最近：{summary.resultLabel}{summary.note ? ` · ${summary.note}` : ''}</span>
            : lead.last_followup_at ? <span className="crm-lead-meta">最近跟进 {shortTime(lead.last_followup_at)}</span> : null}
        </div>
        <span className="crm-chevron">›</span>
      </button>
    );
  }

  function renderTodayEmpty() {
    if (activeLeads.length === 0) {
      return (
        <div className="card crm-empty crm-empty-action" data-testid="crm-today-empty">
          <p>名下暂无在库客户。去公海领取第一位客户，24 小时内完成首次跟进。</p>
          <div className="crm-empty-btns">
            <button type="button" className="btn btn-primary crm-btn" data-testid="crm-empty-go-pool" onClick={() => openTab('pool')}>去公海领客户</button>
          </div>
        </div>
      );
    }
    if (todayFilter === 'all' && todo.list.length === 0 && todo.counts.overdue > 0) {
      return (
        <div className="card crm-empty crm-empty-action" data-testid="crm-today-empty">
          <p>名下有 {todo.counts.overdue} 位逾期客户待处理，先处理逾期再联系新客户。</p>
          <div className="crm-empty-btns">
            <button type="button" className="btn btn-primary crm-btn" data-testid="crm-empty-overdue-priority" onClick={() => setTodayFilter('overdue')}>先处理逾期</button>
          </div>
        </div>
      );
    }
    if (todayFilter !== 'all') {
      return (
        <div className="card crm-empty crm-empty-action" data-testid="crm-today-empty">
          <p>当前筛选下暂无客户。</p>
          <div className="crm-empty-btns">
            <button type="button" className="btn btn-secondary crm-btn" data-testid="crm-empty-clear-filter" onClick={() => setTodayFilter('all')}>清除筛选</button>
          </div>
        </div>
      );
    }
    return (
      <div className="card crm-empty crm-empty-action" data-testid="crm-today-empty">
        <p>今日暂无待办客户。可查看「我的客户」继续跟进，或去公海领取新客户。</p>
        <div className="crm-empty-btns">
          <button type="button" className="btn btn-secondary crm-btn" data-testid="crm-empty-clear-filter" onClick={() => setTodayFilter('all')}>清除筛选</button>
          <button type="button" className="btn btn-primary crm-btn" data-testid="crm-empty-go-pool" onClick={() => openTab('pool')}>去公海领客户</button>
        </div>
      </div>
    );
  }

  function renderTodayContent() {
    return (
      <div className="crm-today-panel" data-testid="crm-today-panel">
        <div className="crm-filter-scroll" role="group" aria-label="今日待办快捷筛选">
          {CRM_TODAY_FILTERS.map((item) => (
            <button key={item.key} type="button" data-testid={`crm-filter-${item.key}`} aria-pressed={todayFilter === item.key}
              className={`crm-filter-chip${todayFilter === item.key ? ' is-active' : ''}`}
              onClick={() => setTodayFilter(item.key)}>
              {item.label} <span className="crm-filter-count" data-testid={`crm-filter-${item.key}-count`}>{todo.counts[item.key]}</span>
            </button>
          ))}
        </div>
        {todayList.length === 0 ? renderTodayEmpty() : (
          <div className="crm-list" data-testid="crm-today-list">{todayList.map(renderTodayRow)}</div>
        )}
      </div>
    );
  }

  function renderMineRow(lead: CrmPoolLeadOwned) {
    const summary = recentSummaries[lead.id] ?? persistedSummary(lead);
    return (
      <button key={lead.id} type="button" className={`card crm-lead-row crm-mine-row${detailId === lead.id ? ' is-selected' : ''}`} data-testid="crm-mine-item" onClick={() => openDetail(lead.id)}>
        <div className="crm-lead-main">
          <strong>{lead.name}
            <span className={`crm-badge crm-badge-${statusTone(lead.pool_status)}`}>{lead.pool_status_label}</span>
            {lead.intent_level ? <span className={`crm-badge crm-badge-${intentTone(lead.intent_level)}`}>{lead.intent_label}意向</span> : <span className="crm-badge crm-badge-neutral">待判断</span>}
            {lead.overdue ? <span className="crm-badge crm-badge-danger">逾期</span> : null}
          </strong>
          <span>{lead.ticket_types.length ? lead.ticket_types.join(' / ') : '—'} · {lead.order_count} 单 · {lead.source_channel} · {lead.phone_masked}</span>
          <span className="crm-lead-meta">下次跟进 {shortTime(lead.next_followup_at)}{lead.appointment_at ? ` · 已预约 ${shortTime(lead.appointment_at)}` : ''} · 最近到店 {dayText(lead.last_visit_at)}</span>
          {summary ? <span className="crm-recent-summary">最近：{summary.resultLabel}{summary.note ? ` · ${summary.note}` : ''}</span>
            : <span className="crm-lead-meta">最近跟进 {shortTime(lead.last_followup_at)}</span>}
        </div>
        <span className="crm-chevron">›</span>
      </button>
    );
  }

  function renderClosedRow(lead: CrmPoolLeadOwned) {
    return (
      <button key={lead.id} type="button" className={`card crm-lead-row crm-closed-row${detailId === lead.id ? ' is-selected' : ''}`} data-testid="crm-closed-item" onClick={() => openDetail(lead.id)}>
        <div className="crm-lead-main">
          <strong>{lead.name} <span className={`crm-badge crm-badge-${statusTone(lead.pool_status)}`}>{lead.pool_status_label}</span></strong>
          <span>{lead.pool_status === 'invalid_stopped' ? `停联原因：${lead.frozen_reason || '无效/拒联'}` : `成交于 ${shortTime(lead.updated_at)}`} · {lead.phone_masked}{lead.ticket_types.length ? ` · ${lead.ticket_types.join(' / ')}` : ''}</span>
        </div>
        <span className="crm-chevron">›</span>
      </button>
    );
  }

  function mineHasActiveFilter(): boolean {
    return Boolean(mineSearch.trim() || mineIntent || mineStatus || mineSort !== 'next');
  }
  function resetMineFilters() {
    setMineSearch(''); setMineIntent(''); setMineStatus(''); setMineSort('next');
  }

  function renderMineContent() {
    const nothingAtAll = activeLeads.length === 0 && historyItems.length === 0;
    const showClosed = showClosedSection && closedVisible.length > 0;
    return (
      <div className="crm-mine-panel" data-testid="crm-mine-panel">
        <div className="card crm-mine-filters" data-testid="crm-mine-filters">
          <div className="crm-mine-search-row">
            <Search size={15} aria-hidden="true" />
            <input className="input crm-mine-search" data-testid="crm-mine-search" value={mineSearch} maxLength={50}
              placeholder="搜索姓名 / 手机号或尾号 / 票型 / 来源" aria-label="搜索我的客户"
              onChange={(event) => setMineSearch(event.target.value)} />
          </div>
          <div className="crm-mine-filter-row">
            <select className="input crm-compact-select" data-testid="crm-mine-intent" aria-label="意向筛选" value={mineIntent} onChange={(event) => setMineIntent(event.target.value)}>
              <option value="">全部意向</option>
              <option value="high">高意向</option>
              <option value="medium">中意向</option>
              <option value="low">低意向</option>
              <option value="none">无意向</option>
              <option value="pending">待判断</option>
            </select>
            <select className="input crm-compact-select" data-testid="crm-mine-status" aria-label="状态筛选" value={mineStatus} onChange={(event) => setMineStatus(event.target.value as CrmMineStatusFilter)}>
              <option value="">全部状态</option>
              <option value="claimed">跟进中</option>
              <option value="appointment">已预约</option>
              <option value="converted">已成交</option>
              <option value="invalid_stopped">已停联</option>
            </select>
            <select className="input crm-compact-select" data-testid="crm-mine-sort" aria-label="排序方式" value={mineSort} onChange={(event) => setMineSort(event.target.value as CrmMineSortKey)}>
              <option value="next">下次跟进</option>
              <option value="visit">最近到店</option>
              <option value="intent">高意向</option>
            </select>
            {mineHasActiveFilter() ? <button type="button" className="crm-link-btn crm-mine-reset" data-testid="crm-mine-clear" onClick={resetMineFilters}>重置</button> : null}
          </div>
        </div>
        {nothingAtAll ? (
          <div className="card crm-empty crm-empty-action" data-testid="crm-mine-empty">
            <p>名下暂无在库客户，去公海领取第一位客户吧。</p>
            <div className="crm-empty-btns">
              <button type="button" className="btn btn-primary crm-btn" data-testid="crm-empty-go-pool" onClick={() => openTab('pool')}>去公海领客户</button>
            </div>
          </div>
        ) : mineActive.length === 0 && !showClosed ? (
          <div className="card crm-empty crm-empty-action" data-testid="crm-mine-empty">
            <p>当前筛选下暂无客户。</p>
            <div className="crm-empty-btns">
              <button type="button" className="btn btn-secondary crm-btn" data-testid="crm-empty-clear-filter" onClick={resetMineFilters}>清除筛选</button>
            </div>
          </div>
        ) : (
          <>
            {mineActive.length > 0 ? (
              <div className="crm-list" data-testid="crm-mine-list">{mineActive.map(renderMineRow)}</div>
            ) : (mineStatus === 'claimed' || mineStatus === 'appointment') ? (
              <div className="card crm-empty crm-empty-action" data-testid="crm-mine-empty">
                <p>当前筛选下暂无客户。</p>
                <div className="crm-empty-btns">
                  <button type="button" className="btn btn-secondary crm-btn" data-testid="crm-empty-clear-filter" onClick={resetMineFilters}>清除筛选</button>
                </div>
              </div>
            ) : null}
            {showClosed && closedVisible.length > 0 ? (
              <details className="crm-closed-section" data-testid="crm-mine-closed" open>
                <summary>已成交 / 已停联（{historyPaging.total}）</summary>
                <div className="crm-list">
                  {closedVisible.map(renderClosedRow)}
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
              </details>
            ) : null}
            {showClosed && closedVisible.length === 0 && mineActive.length === 0 ? (
              <div className="card crm-empty crm-empty-action" data-testid="crm-mine-empty">
                <p>当前筛选下暂无客户。</p>
                <div className="crm-empty-btns">
                  <button type="button" className="btn btn-secondary crm-btn" data-testid="crm-empty-clear-filter" onClick={resetMineFilters}>清除筛选</button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    );
  }

  function renderDetailOrLoading(variant: 'page' | 'cockpit' | 'drawer') {
    if (detailLoading || !detail) {
      return (
        <div className="card crm-empty-card" data-testid="crm-detail-loading">
          <div className="s28-skel" style={{ width: '46%', height: 22 }} />
          <div className="s28-skel" style={{ width: '86%' }} />
          <div className="s28-skel" style={{ width: '70%' }} />
        </div>
      );
    }
    return (
      <LeadDetail
        key={detail.lead.id}
        detail={detail}
        data={data}
        busy={busy}
        setSheet={setSheet}
        onBack={backToList}
        onReload={reloadAll}
        onRefreshConflict={() => loadDetail(detail.lead.id, { silent: true, preserveOnError: true })}
        toast={toast}
        variant={variant}
        isMobile={isMobile && variant !== 'cockpit'}
        sheetMode={detailSheet}
        setSheetMode={setDetailSheet}
        onDirtyChange={handleDirtyChange}
        onSavedAndNext={handleSavedAndNext}
        onFollowupLogged={rememberSummary}
        recentConvertNote={lastConverted && lastConverted.leadId === detail.lead.id ? lastConverted.note : ''}
      />
    );
  }

  function renderCockpitMain() {
    if (detailLoading || !detail) {
      if (detailLoading) return renderDetailOrLoading('cockpit');
      return (
        <div className="crm-cockpit-placeholder" data-testid="crm-cockpit-placeholder">
          <Users size={22} aria-hidden="true" />
          <strong>从左侧选择一位客户</strong>
          <p>查看历史跟进时间轴，并在右侧内联表单直接记录跟进或预约到店。</p>
        </div>
      );
    }
    return renderDetailOrLoading('cockpit');
  }

  return (
    <div className="crm-employee" data-testid="crm-employee">
      {data.overdue.blocked ? (
        <div className="crm-banner crm-banner-danger" data-testid="crm-overdue-banner" role="alert">
          <AlertTriangle size={16} />
          <span>名下有 <strong>{data.overdue.total}</strong> 个逾期未跟进客户（24h 未首跟 {data.overdue.noFirst} · 连续 7 天未跟 {data.overdue.noFollowup}），已暂停领取新客户；请先跟进消化。</span>
          {tab !== 'today' || todayFilter !== 'overdue' ? (
            <button type="button" className="crm-link-btn" data-testid="crm-overdue-view-btn" onClick={() => { if (detailId && dirtyRef.current && !window.confirm('备注尚未保存，确定只看逾期客户吗？')) return; suppressAutoSelectRef.current = false; setTab('today'); setTodayFilter('overdue'); setDetailId(null); setDetail(null); setDetailSheet(null); }}>只看逾期</button>
          ) : null}
        </div>
      ) : null}

      {convertedNotice ? (
        <div className="crm-banner crm-banner-ok crm-converted-banner" data-testid="crm-converted-report-banner">
          <CheckCircle2 size={16} />
          <span>已标记成交。请前往企微完成业绩上报：<a className="crm-inline-link" href="/assessment/report">前往企微业绩上报 ›</a></span>
          <button type="button" className="btn btn-secondary crm-btn crm-btn-sm crm-convert-copy-btn" data-testid="crm-copy-convert-info" onClick={() => void handleCopyLastConverted()}>
            <Copy size={14} />一键复制成交客户信息
          </button>
          <button type="button" className="crm-link-btn" aria-label="关闭成交提示" onClick={() => setConvertedNotice(false)}>关闭</button>
        </div>
      ) : null}

      <div className="crm-tabs" role="tablist" aria-label="客户工作台分区">
        {CRM_WORKBENCH_TABS.map((item) => {
          const count = item.key === 'today' ? todo.list.length : item.key === 'mine' ? activeLeads.length : poolPaging.total;
          return (
            <button key={item.key} type="button" role="tab" aria-selected={tab === item.key} data-testid={`crm-tab-${item.key}`}
              className={tab === item.key ? 'is-active' : ''} onClick={() => openTab(item.key)}>
              <span>{item.label}</span><span className="crm-tab-count" data-testid={`crm-tab-${item.key}-count`}>{count}</span>
            </button>
          );
        })}
      </div>

      {tab === 'today' ? (
        isWide && !isMobile ? (
          <div className="crm-cockpit" data-testid="crm-cockpit">
            <aside className="crm-cockpit-list" aria-label="今日待办列表">{renderTodayContent()}</aside>
            <section className="crm-cockpit-main" aria-label="客户驾驶舱">{renderCockpitMain()}</section>
          </div>
        ) : detailId ? (
          <div className="crm-mobile-detail">{renderDetailOrLoading('page')}</div>
        ) : renderTodayContent()
      ) : tab === 'mine' ? (
        isWide && !isMobile ? (
          <div className="crm-cockpit" data-testid="crm-cockpit">
            <aside className="crm-cockpit-list" aria-label="我的客户列表">{renderMineContent()}</aside>
            <section className="crm-cockpit-main" aria-label="客户驾驶舱">{renderCockpitMain()}</section>
          </div>
        ) : detailId ? (
          <div className="crm-mobile-detail">{renderDetailOrLoading('page')}</div>
        ) : renderMineContent()
      ) : detailId && !(isWide && !isMobile) ? (
        <div className="crm-mobile-detail">{renderDetailOrLoading('page')}</div>
      ) : (
        <>
          {renderPoolContent()}
          {detailId && isWide && !isMobile ? (
            <div className="crm-drawer-layer">
              <div className="crm-drawer-backdrop" onClick={backToList} aria-hidden="true" />
              <aside className="crm-drawer" role="dialog" aria-modal="true" aria-label="客户详情" data-testid="crm-detail-drawer">
                {renderDetailOrLoading('drawer')}
              </aside>
            </div>
          ) : null}
        </>
      )}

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
          <BottomSheet type="return" title="退回公海" subtitle="请选择退回原因（必填）。退回后 3 天内公海暂不可领，7 天内本人不可重领；历史跟进保留。" error={sheetError} onClose={() => setSheet(null)}>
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
          <BottomSheet type="convert" title="标记已成交" subtitle="成交后释放 1 个在库名额、不再参与自动回收，历史跟进保留；随后可前往企微业绩上报。" error={sheetError} onClose={() => setSheet(null)}>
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

/* ------------------------------ 团队管理（主管 / 总监看板） ------------------------------ */

function AdminPanel({ data, toast, onChanged, syntheticOnly }: { data: CrmPoolBootstrap; toast: ToastFn; onChanged: () => void; syntheticOnly: boolean }) {
  const isMobile = useMediaQuery('(max-width: 767px)');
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
  const [ownerSort, setOwnerSort] = useState<CrmOwnerSortKey | ''>('');
  const [adminDetailId, setAdminDetailId] = useState<string | null>(null);
  const [adminDetail, setAdminDetail] = useState<CrmPoolLeadDetail | null>(null);
  const [adminDetailLoading, setAdminDetailLoading] = useState(false);
  const [adminDetailSheet, setAdminDetailSheet] = useState<DetailSheetMode>(null);

  const loadOverview = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const next = await crmPoolApi.adminOverview();
      setOverview(next);
    } catch (requestError) {
      setError(errorText(requestError, '团队管理加载失败'));
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void loadOverview(); }, [loadOverview]);
  useEffect(() => { setSheetError(''); }, [sheet?.type]);

  async function refreshAll() {
    await loadOverview(true);
    onChanged();
  }

  async function loadAdminDetail(id: string, silent = false) {
    if (!silent) { setAdminDetail(null); setAdminDetailLoading(true); }
    try {
      const next = await crmPoolApi.lead(id);
      setAdminDetail(next);
    } catch (requestError) {
      toast(errorText(requestError, '客户详情加载失败，可能已无权限查看'), 'error');
      setAdminDetailId(null);
      setAdminDetail(null);
    } finally { setAdminDetailLoading(false); }
  }
  function openAdminDetail(id: string) {
    setAdminDetailSheet(null);
    setAdminDetailId(id);
    void loadAdminDetail(id);
  }
  function closeAdminDetail() {
    setAdminDetailId(null);
    setAdminDetail(null);
    setAdminDetailSheet(null);
  }
  async function reloadAdminDetail() {
    await loadOverview(true);
    if (adminDetailId) await loadAdminDetail(adminDetailId, true);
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
        toast(next.idempotent ? '该批次此前已导入，重复提交新增 0 条' : `批次导入完成：新增客户主档 ${next.insertedLeads}、订单 ${next.insertedOrders}，对账${next.reconcile.ok ? '通过' : '异常'}`, next.reconcile.ok ? 'success' : 'error');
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
      toast(next.alreadyRolledBack ? '该批次此前已回滚，本次无变化' : `已回滚批次：删除客户主档 ${next.removedLeads}、订单 ${next.removedOrders}，对账${next.reconcile.ok ? '通过' : '异常'}`, 'success');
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

  async function singleAction(kind: 'single-transfer' | 'single-return') {
    if (!sheet || (sheet.type !== 'single-transfer' && sheet.type !== 'single-return') || busy) return;
    setBusy(kind);
    setSheetError('');
    try {
      if (sheet.type === 'single-transfer') {
        await crmPoolApi.transferLead(sheet.leadId, { toOwnerId: sheet.targetId, toOwnerName: sheet.targetName, note: '主管单条转交' });
        toast(`已将「${sheet.leadName}」转交给 ${sheet.targetName}，原归属人权限已撤销`, 'success');
      } else {
        await crmPoolApi.adminReturnLead(sheet.leadId, '主管单条回池');
        toast(`已将「${sheet.leadName}」收回公海（保留历史记录，不设冷却）`, 'success');
      }
      setSheet(null);
      setSheetError('');
      await refreshAll();
      if (adminDetailId) await loadAdminDetail(adminDetailId, true);
    } catch (requestError) { setSheetError(errorText(requestError, '单条操作失败，请稍后重试')); }
    finally { setBusy(''); }
  }

  if (loading && !overview) return <div className="card crm-empty-card"><div className="s28-skel" style={{ width: '40%', height: 22 }} /><div className="s28-skel" style={{ width: '90%' }} /><div className="s28-skel" style={{ width: '72%' }} /></div>;
  if (!overview) return <div className="card crm-empty"><AlertTriangle size={15} /> {error || '团队管理暂不可用'} <button type="button" className="crm-link-btn" onClick={() => void loadOverview()}>重试</button></div>;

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
  const sortedOwners = ownerSort ? sortOwnerStats(overview.owners, ownerSort) : overview.owners;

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
        <div className="crm-section-title"><h3>当前在库转化</h3><span>领取后 24 小时内完成首次跟进计为达标；满 24 小时未首跟将进入逾期可回收</span></div>
        <div className="crm-funnel" aria-label="当前在库转化漏斗" data-testid="crm-funnel-current">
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
        <div className="crm-section-title"><h3>累计流转（历史记录与跟进记录）</h3><span>按历史流转记录累计统计，与上方当前在库人数分开计算</span></div>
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
        <p className="crm-muted">一键回收超期未跟进客户（领取 24 小时未首次跟进或连续 7 天无新跟进）：自动回池并保留历史记录，触发 3 天全局冷却与原领取人 7 天限制。当前门店时间 {overview.today} · 生成于 {formatDateTime(overview.generated_at)}。</p>
      </section>

      {overview.actor.canImport && syntheticOnly ? (
      <section className="card crm-admin-section" data-testid="crm-import-panel">
        <div className="crm-card-head">
          <h2>模拟批次导入（100% 合成夹具，不读取真实 Excel）</h2>
          <span className="crm-muted">689 行 / 排卡课 544 / 有效 518 / 去重候选 325</span>
        </div>
        <div className="crm-btn-row">
          <button type="button" className="btn btn-secondary crm-btn crm-btn-sm" data-testid="crm-import-precheck" disabled={Boolean(importBusy)} onClick={() => void runImport('precheck')}>{importBusy === 'precheck' ? '预检中…' : '① 合成批次预检'}</button>
          <button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-import-commit" disabled={Boolean(importBusy)} onClick={() => void runImport('commit')}>{importBusy === 'commit' ? '导入中…' : '② 导入合成批次并对账'}</button>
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
        ) : <p className="crm-muted">点击「合成批次预检」查看 689 行合成报表的过滤/合并预检报告；点击「导入合成批次并对账」写入合成数据；点击「按批次一键回滚」仅删除未领取、未跟进的批次数据。</p>}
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
            <span>{rollbackResult.alreadyRolledBack ? '该批次此前已回滚，本次无变化。' : `已回滚：删除客户主档 ${rollbackResult.removedLeads}、订单 ${rollbackResult.removedOrders}。`} 回滚前 {rollbackResult.before.leads}/{rollbackResult.before.orders} → 回滚后 {rollbackResult.after.leads}/{rollbackResult.after.orders}；对账{rollbackResult.reconcile.ok ? '通过' : '异常'}。</span>
          </div>
        ) : null}
      </section>
      ) : null}

      <section className="card crm-admin-section" data-testid="crm-admin-owners">
        <div className="crm-card-head">
          <h2>每人领取 / 跟进 / 转化明细</h2>
          <div className="crm-owner-sort-row" role="group" aria-label="员工排序">
            <button type="button" className={`btn crm-btn crm-btn-xs ${ownerSort === 'overdue' ? 'btn-primary' : 'btn-secondary'}`} data-testid="crm-owner-sort-overdue" aria-pressed={ownerSort === 'overdue'} onClick={() => setOwnerSort(ownerSort === 'overdue' ? '' : 'overdue')}>按逾期数</button>
            <button type="button" className={`btn crm-btn crm-btn-xs ${ownerSort === 'firstRate' ? 'btn-primary' : 'btn-secondary'}`} data-testid="crm-owner-sort-firstrate" aria-pressed={ownerSort === 'firstRate'} onClick={() => setOwnerSort(ownerSort === 'firstRate' ? '' : 'firstRate')}>按24h首跟率</button>
            <button type="button" className={`btn crm-btn crm-btn-xs ${ownerSort === 'holding' ? 'btn-primary' : 'btn-secondary'}`} data-testid="crm-owner-sort-holding" aria-pressed={ownerSort === 'holding'} onClick={() => setOwnerSort(ownerSort === 'holding' ? '' : 'holding')}>按在库数</button>
          </div>
        </div>
        <p className="crm-muted crm-admin-hint">一键转交或离职回池：同步转移权限并撤销旧归属人访问，留审计日志</p>
        {overview.owners.length === 0 ? <div className="crm-empty">{syntheticOnly ? '暂无人员数据；请先导入合成批次并领取客户。' : '暂无人员数据。'}</div> : (
          <div className="crm-table-wrap">
            <table className="crm-table crm-owners-table crm-card-table">
              <thead><tr><th>员工</th><th className="num">在库(当前)</th><th className="num">领取(累计)</th><th className="num">24h首跟(当前)</th><th className="num">24h首跟率</th><th className="num">意向(当前)</th><th className="num">预约(当前)</th><th className="num">成交(当前)</th><th className="num">退回(累计)</th><th className="num">逾期(当前)</th><th>主管操作</th></tr></thead>
              <tbody>
                {sortedOwners.map((row) => {
                  const targets = transferTargets(row.owner_id);
                  return (
                    <tr key={row.owner_id} data-testid={`crm-owner-row-${row.owner_id}`}>
                      <td data-label="员工"><strong>{row.owner_name}</strong></td>
                      <td className="num" data-label="在库(当前)">{row.holding}</td>
                      <td className="num" data-label="领取(累计)">{row.claimed_total}</td>
                      <td className="num" data-label="24h首跟(当前)">{row.first_followup_24h}</td>
                      <td className="num" data-label="24h首跟率">{Math.round(ownerFirstFollowupRate(row) * 100)}%</td>
                      <td className="num" data-label="意向(当前)">{row.intent_total}</td>
                      <td className="num" data-label="预约(当前)">{row.appointment_total}</td>
                      <td className="num" data-label="成交(当前)">{row.converted_total}</td>
                      <td className="num" data-label="退回(累计)">{row.returned_total}</td>
                      <td className="num" data-label="逾期(当前)">{row.overdue_total}</td>
                      <td data-label="主管操作">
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

      <section className="card crm-admin-section" data-testid="crm-admin-active-leads">
        <div className="crm-card-head">
          <h2>在库与已流转客户（{activeTotal}）</h2>
          <span className="crm-muted">点击姓名或「详情」查看完整档案；在库客户可直接单条转交或回池</span>
        </div>
        <p className="crm-muted crm-admin-hint">列表仅展示脱敏手机号；解锁明文需进入客户详情（服务端按主管权限放行并留痕）</p>
        {overview.activeLeads.length === 0 ? <div className="crm-empty">暂无在库或已流转客户。</div> : (
          <div className="crm-table-wrap">
            <table className="crm-table crm-active-table crm-card-table">
              <thead><tr><th>客户</th><th>手机号</th><th>状态</th><th>归属人</th><th>下次跟进</th><th>预约到店</th><th className="num">订单</th><th>单条操作</th></tr></thead>
              <tbody>
                {overview.activeLeads.map((lead: CrmPoolActiveLead) => {
                  const claimed = lead.pool_status === 'claimed';
                  const targets = overview.staff.filter((item) => item.id !== lead.owner_id);
                  return (
                    <tr key={lead.id} data-testid={`crm-admin-lead-row-${lead.id}`}>
                      <td data-label="客户">
                        <button type="button" className="crm-lead-link" data-testid={`crm-admin-lead-name-${lead.id}`} onClick={() => openAdminDetail(lead.id)}>{lead.name}</button>
                        {lead.overdue ? <span className="crm-badge crm-badge-danger">逾期</span> : null}
                      </td>
                      <td className="crm-mono" data-label="手机号">{lead.phone_masked}</td>
                      <td data-label="状态"><span className={`crm-badge crm-badge-${statusTone(lead.pool_status)}`}>{lead.pool_status_label}{lead.pool_status === 'invalid_stopped' && lead.frozen_reason ? ` · ${lead.frozen_reason}` : ''}</span></td>
                      <td data-label="归属人">{lead.owner_name || '—'}</td>
                      <td data-label="下次跟进">{shortTime(lead.next_followup_at)}</td>
                      <td data-label="预约到店">{shortTime(lead.appointment_at)}</td>
                      <td className="num" data-label="订单">{lead.order_count}</td>
                      <td data-label="单条操作">
                        <div className="crm-lead-row-actions">
                          <button type="button" className="btn btn-secondary crm-btn crm-btn-xs" data-testid={`crm-admin-lead-detail-${lead.id}`} onClick={() => openAdminDetail(lead.id)}>详情</button>
                          {claimed ? (
                            <>
                              <select className="input crm-mini-select" aria-label={`单条转交 ${lead.name}`} data-testid={`crm-admin-transfer-target-${lead.id}`} defaultValue="" onChange={(event) => {
                                const targetId = event.target.value;
                                if (!targetId) return;
                                const target = overview.staff.find((item) => item.id === targetId);
                                setSheetError('');
                                setSheet({ type: 'single-transfer', leadId: lead.id, leadName: lead.name, targetId, targetName: target?.name || targetId });
                                event.target.value = '';
                              }}>
                                <option value="">转交…</option>
                                {targets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                              </select>
                              <button type="button" className="btn btn-danger-ghost crm-btn crm-btn-xs" data-testid={`crm-admin-return-${lead.id}`} onClick={() => { setSheetError(''); setSheet({ type: 'single-return', leadId: lead.id, leadName: lead.name }); }}>回池</button>
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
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

      {adminDetailId ? (
        <div className="crm-drawer-layer">
          <div className="crm-drawer-backdrop" onClick={closeAdminDetail} aria-hidden="true" />
          <aside className="crm-drawer" role="dialog" aria-modal="true" aria-label="客户详情" data-testid="crm-admin-detail-drawer">
            {adminDetailLoading || !adminDetail ? (
              <div className="card crm-empty-card" data-testid="crm-detail-loading">
                <div className="s28-skel" style={{ width: '46%', height: 22 }} />
                <div className="s28-skel" style={{ width: '86%' }} />
                <div className="s28-skel" style={{ width: '70%' }} />
              </div>
            ) : (
              <LeadDetail
                key={adminDetail.lead.id}
                detail={adminDetail}
                data={data}
                busy={false}
                setSheet={setSheet}
                onBack={closeAdminDetail}
                onReload={reloadAdminDetail}
                toast={toast}
                variant="drawer"
                isMobile={isMobile}
                readOnly
                sheetMode={adminDetailSheet}
                setSheetMode={setAdminDetailSheet}
              />
            )}
          </aside>
        </div>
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

      {sheet && (sheet.type === 'single-transfer' || sheet.type === 'single-return') ? (
        <BottomSheet
          type={sheet.type}
          title={sheet.type === 'single-transfer' ? `转交客户「${sheet.leadName}」给 ${sheet.targetName}` : `回收客户「${sheet.leadName}」到公海`}
          subtitle={sheet.type === 'single-transfer'
            ? '转交后：接收人立即获得完整手机号与跟进权限，原归属人立即失去访问；领取计时重新开始，历史跟进与审计日志完整保留。'
            : '回池后：客户立即回到公海可被其他同事领取（主管回池不设冷却），原归属人失去访问权限，历史跟进与审计日志完整保留。'}
          error={sheetError}
          onClose={() => setSheet(null)}
        >
          <div className="crm-sheet-actions">
            <button type="button" className="btn btn-secondary crm-btn crm-btn-block" onClick={() => setSheet(null)}>取消</button>
            <button type="button" className={`btn ${sheet.type === 'single-return' ? 'btn-danger-ghost' : 'btn-primary'} crm-btn crm-btn-block`} data-testid="crm-single-confirm" disabled={Boolean(busy)} onClick={() => void singleAction(sheet.type)}>
              {busy ? '处理中…' : sheet.type === 'single-transfer' ? `确认转交给 ${sheet.targetName}` : '确认回池'}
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
          <div style={{ marginTop: 12 }}><button type="button" className="btn btn-primary crm-btn crm-btn-sm" data-testid="crm-reload-btn" onClick={() => void refresh()}><RefreshCw size={14} />重新加载</button></div>
        </div>
      </div>
    );
  }

  const syntheticOnly = data.dialPolicy?.syntheticOnly === true;
  const capacityFull = data.capacity.held >= data.capacity.limit;
  const capacityAlert = capacityFull || data.overdue.blocked;

  return (
    <div className="crm-pool-page" data-testid="crm-pool-page">
      <PageHeader
        title={CRM_MENU_LABEL}
        subtitle={syntheticOnly ? <span className="crm-badge crm-badge-warn" data-testid="crm-synthetic-mode-badge" title={CRM_WECOM_TITLE}>测试模式</span> : undefined}
        actions={(
          <div className="crm-top-actions">
            <span className={`crm-top-capacity${capacityAlert ? ' is-danger' : ''}`} title={capacityFull ? '在库已满，请先跟进、成交、停联或退回' : data.overdue.blocked ? '名下有逾期客户，暂不可领取新客户' : '当前在库 / 保留上限'} data-testid="crm-top-capacity">
              在库 <strong data-testid="crm-capacity-held">{data.capacity.held}/{data.capacity.limit}</strong>
            </span>
            <button type="button" className="btn btn-secondary crm-btn crm-btn-sm crm-icon-btn" data-testid="crm-refresh-btn" aria-label="刷新客户数据" title="刷新" onClick={() => setRefreshToken((v) => v + 1)}><RefreshCw size={15} /></button>
            {canManage ? (
              <div className="crm-scope-switch" role="tablist" aria-label="视图切换">
                <button type="button" role="tab" aria-selected={!adminMode} data-testid="crm-switch-employee" className={!adminMode ? 'is-active' : ''} onClick={() => setAdminMode(false)}>统一工作台</button>
                <span className="crm-scope-sep" aria-hidden="true">｜</span>
                <button type="button" role="tab" aria-selected={adminMode} data-testid="crm-switch-admin" className={adminMode ? 'is-active' : ''} onClick={() => { setAdminMode(true); setRefreshToken((v) => v + 1); }}>团队管理</button>
              </div>
            ) : null}
          </div>
        )}
      />
      {adminMode && canManage ? (
        <AdminPanel data={data} toast={toast} onChanged={() => setRefreshToken((v) => v + 1)} syntheticOnly={syntheticOnly} />
      ) : (
        <div className="crm-app-shell">
          <EmployeeWorkbench data={data} onRefresh={refresh} toast={toast} />
        </div>
      )}
    </div>
  );
}


