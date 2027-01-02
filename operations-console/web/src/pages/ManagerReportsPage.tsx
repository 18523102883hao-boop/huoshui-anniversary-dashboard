import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, Lock, RefreshCw, ArrowRight, FilePlus2 } from 'lucide-react';
import { ApiError, managerReportsApi, tasksApi } from '../lib/api';
import {
  MANAGER_DRAFT_WARNING, alertsTotal, buildAlertsDraft, buildBannerDraft, buildManagerDraftCreatePayload,
  draftNoticeText, validateManagerDraft
} from '../lib/manager-report-draft';
import type { ManagerDraftVisibility } from '../lib/manager-report-draft';
import type { ManagerCardItem, ManagerReportRedBanner, ManagerReportsOverview } from '../lib/types';
import { ModalDialog } from '../components/ModalDialog';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { EmptyState, SkeletonCards, SkeletonRows } from '../components/Skeleton';
import { useToast } from '../components/Toast';

type DrawerState =
  | { kind: 'banner'; banner: ManagerReportRedBanner }
  | { kind: 'more_banners'; banners: ManagerReportRedBanner[] }
  | { kind: 'tdl'; manager: ManagerCardItem }
  | { kind: 'full_report'; manager: ManagerCardItem }
  | { kind: 'alerts'; manager: ManagerCardItem }
  | null;

type DraftSource =
  | { kind: 'banner'; banner: ManagerReportRedBanner }
  | { kind: 'alerts'; manager: ManagerCardItem };

interface DraftFormState {
  source: DraftSource;
  title: string;
  detail: string;
  dueDate: string;
  visibility: ManagerDraftVisibility;
}

const RED_TAG_LABEL: Record<ManagerReportRedBanner['kind'], string> = {
  cross_day_shift: '跨日疑似错位',
  daily_diff: '凭证待核',
  mtd_diff: '月累待核',
  target_diff: '重复模板目标差',
  report_unmatched: '快报跨日差异',
  daily_variance: '同步日差额'
};

const TASK_CATEGORY_LABEL: Record<'overdue' | 'due_today' | 'pending_review', string> = {
  overdue: '已逾期',
  due_today: '今日到期',
  pending_review: '待验收'
};

function formatSyncTime(iso: string | null): string {
  if (!iso) return '同步时间待确认';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '同步时间待确认';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(ts));
}

function deptTheme(dept: string): 'swim' | 'sales' | 'market' {
  if (dept.includes('市场')) return 'market';
  return dept.includes('泳训') ? 'swim' : 'sales';
}

function shortDate(iso: string): string {
  return iso.length >= 10 ? iso.slice(5, 10) : iso;
}

/**
 * 总监专属「经理日报 & 管理动作」只读看盘页：
 * - 桌面 4 块：置顶核账红条（最多 3 条）/ 三位经理（泳训/会籍/市场）5 格对照 / 一线异常归口 / 问经理 1 句话术 + 28 度追办
 * - 手机 390/360px：顶部总入口 + 竖排 3 张 3 行卡 + 红条列表（点击底部 Sheet 展开明细）
 * - 市场部日报仅做提交/TDL/内容展示，不参与销售业绩核账，空销售额字段不误报 0/NaN
 * - 严禁出现趋势图、总分/红黑榜、评论区/已读回执、首屏长文、自动对齐/自动扣分、筛选器/导出模板
 */
function reportSourceNotice(health: ManagerCardItem['sourceHealth']) {
  if (!health) return '未同步 · 同步状态待核';
  const label = { fresh: '同步正常', stale: '同步数据陈旧', degraded: '同步失败',
    not_configured: '同步源未接续', unknown: '未同步 · 同步状态待核' }[health.status];
  return `${label} · 最近成功同步 ${health.syncedAt ? formatSyncTime(health.syncedAt) : '暂无记录'}`;
}

function sourceHealthClass(health: ManagerCardItem['sourceHealth']): string {
  if (!health || health.status === 'unknown' || health.status === 'not_configured') return 'mgr-source-note is-unknown';
  if (health.status === 'fresh') return 'mgr-source-note is-fresh';
  if (health.status === 'stale') return 'mgr-source-note is-stale';
  return 'mgr-source-note is-degraded';
}

export default function ManagerReportsPage() {
  const toast = useToast();
  const [data, setData] = useState<ManagerReportsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [drawer, setDrawer] = useState<DrawerState>(null);
  // P2-1：红条 / 一线异常 → 追办草稿三段式人工确认门禁（未确认零写入，确认后仅入待审草稿箱）
  const [draft, setDraft] = useState<DraftFormState | null>(null);
  const [draftSaving, setDraftSaving] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [draftNotice, setDraftNotice] = useState<{ deduped: boolean; text: string } | null>(null);
  const draftBusyRef = useRef(false);

  const loadData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const result = await managerReportsApi.overview();
      setData(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '加载经理日报失败，请稍后重试';
      setError(message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const handleCopyPrompt = useCallback(async (managerName: string, text: string) => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
      } else {
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.setAttribute('readonly', 'true');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        document.execCommand('copy');
        document.body.removeChild(helper);
      }
      toast(`已复制问${managerName}话术，可直接粘贴到企微发送`, 'success');
    } catch {
      toast('当前浏览器受限，请长按文字手动复制', 'error');
    }
  }, [toast]);

  function openBannerDraft(banner: ManagerReportRedBanner) {
    if (!data) return;
    const next = buildBannerDraft(data, banner);
    setDraft({ source: { kind: 'banner', banner }, title: next.title, detail: next.detail, dueDate: next.dueDate, visibility: next.visibility });
    setDraftError('');
    setDrawer(null);
  }

  function openAlertsDraft(manager: ManagerCardItem) {
    if (!data) return;
    const next = buildAlertsDraft(data.asOfDate, manager);
    setDraft({ source: { kind: 'alerts', manager }, title: next.title, detail: next.detail, dueDate: next.dueDate, visibility: next.visibility });
    setDraftError('');
    setDrawer(null);
  }

  function closeDraft() {
    if (draftSaving || draftBusyRef.current) return;
    setDraft(null);
    setDraftError('');
  }

  async function confirmDraft() {
    if (!draft || !data || draftBusyRef.current) return;
    const validation = validateManagerDraft(draft);
    if (validation) {
      setDraftError(validation);
      return;
    }
    draftBusyRef.current = true;
    setDraftSaving(true);
    setDraftError('');
    try {
      const preset = draft.source.kind === 'banner'
        ? buildBannerDraft(data, draft.source.banner)
        : buildAlertsDraft(data.asOfDate, draft.source.manager);
      const payload = buildManagerDraftCreatePayload({
        title: draft.title,
        detail: draft.detail,
        dueDate: draft.dueDate,
        visibility: draft.visibility,
        sourceDedupeKey: preset.sourceDedupeKey
      });
      const result = await tasksApi.create(payload);
      const deduped = Boolean((result as unknown as { deduped?: boolean }).deduped) || result.count === 0;
      setDraft(null);
      setDraftError('');
      setDraftNotice({ deduped, text: draftNoticeText(deduped, payload.title) });
      void loadData(true);
    } catch (requestError) {
      setDraftError(requestError instanceof ApiError
        ? `${requestError.message}（请重试）`
        : '确认入草稿失败，请重试（未写入任何内容）');
    } finally {
      draftBusyRef.current = false;
      setDraftSaving(false);
    }
  }

  if (loading) {
    return (
      <section className="mgr-page">
        <SkeletonCards count={3} />
        <div className="card" style={{ marginTop: 14 }}>
          <SkeletonRows rows={4} />
        </div>
      </section>
    );
  }

  if (error || !data) {
    return (
      <section className="mgr-page">
        <div className="card">
          <EmptyState
            icon={<AlertTriangle size={24} />}
            title="经理日报暂不可用"
            description={error || '未能获取到聚合核账数据，请稍后重试。'}
            action={
              <button type="button" className="btn btn-primary" onClick={() => void loadData(false)}>
                <RefreshCw size={15} />
                重新加载
              </button>
            }
          />
        </div>
      </section>
    );
  }

  const topBanners = data.reconciliation.redBanners.slice(0, 3);
  const extraBannerCount = Math.max(0, data.reconciliation.redBanners.length - topBanners.length);
  const latestSyncLabel = formatSyncTime(data.freshness.sources.managerReports.syncedAt || data.freshness.sources.snapshot.syncedAt);
  const degradedNames = Object.entries(data.freshness.sources)
    .filter(([, meta]) => meta.status === 'degraded')
    .map(([key]) => ({ snapshot: '业绩明细', managerReports: '经理日报', reportDeals: '快报明细', tasks: '28度任务' }[key] || key));

  return (
    <section className="mgr-page" data-testid="manager-reports-page">
      {/* 桌面端顶部标题与状态条 */}
      <header className="mgr-header mgr-desktop-only">
        <div className="mgr-title-wrap">
          <span className="mgr-role-pill">
            <Lock size={12} />
            仅总监可见
          </span>
          <h1 className="mgr-title">经理日报 &amp; 管理动作</h1>
        </div>
        <div className="mgr-meta">
          <span className={`mgr-status-chip ${data.reconciliation.discrepancyCount > 0 ? 'warn' : 'ok'}`}>
            <span className="mgr-status-dot" />
            {data.reconciliation.discrepancyCount > 0
              ? `需核对 · ${data.reconciliation.discrepancyCount} 条日报有差额`
              : '双向核对一致'}
          </span>
          <span>截点：{data.asOfDate}（{latestSyncLabel} 同步）</span>
          <button
            type="button"
            className="btn btn-secondary mgr-refresh-btn"
            disabled={refreshing}
            onClick={() => void loadData(true)}
          >
            <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
            刷新
          </button>
        </div>
      </header>

      {/* 手机端顶部一行总入口 */}
      <div className="mgr-mobile-only mgr-mobile-entry" data-testid="mgr-mobile-entry">
        <div className="mgr-mobile-entry-text">
          <strong>今天要问 {data.managers.length} 句</strong>
          <span className="tabular">
            {data.reconciliation.redBanners.length > 0
              ? `${data.reconciliation.redBanners.length} 条核账红条待核`
              : '双向核对一致'}
          </span>
          <span className="mgr-mobile-entry-meta tabular">截点 {data.asOfDate} · {latestSyncLabel} 同步</span>
        </div>
        <button
          type="button"
          className="btn btn-secondary mgr-refresh-btn"
          aria-label="刷新经理日报"
          disabled={refreshing}
          onClick={() => void loadData(true)}
        >
          <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
        </button>
      </div>

      {/* P2-1：人工确认入草稿 / 幂等去重后的顶部状态条（仅提示已入待审草稿箱，不自动下发） */}
      {draftNotice ? (
        <div className="mgr-draft-notice" role="status" data-testid="mgr-draft-notice">
          <CheckCircle2 size={15} />
          <span>{draftNotice.text}</span>
          <a className="mgr-draft-notice-link" href="/assessment/tasks?focus=drafts">前往任务盯办审核并下发 ›</a>
          <button type="button" className="mgr-draft-notice-close" aria-label="关闭草稿提示" onClick={() => setDraftNotice(null)}>关闭</button>
        </div>
      ) : null}

      {/* 部分数据源降级提示 */}
      {degradedNames.length > 0 ? (
        <div className="mgr-degraded-note" role="status">
          <AlertTriangle size={14} />
          <span>部分数据源暂不可用（{degradedNames.join('、')}），已降级展示其余核账信息。</span>
        </div>
      ) : null}

      {/* 桌面端 ① 置顶核账红条 */}
      <div className="mgr-desktop-only">
        <div className="mgr-section-label">
          <span>置顶核账红条（仅显示差额 ≠ 0 · 最多 3 条 · 严禁自动覆盖任何一方）</span>
          {data.reconciliation.excludedDeposits.count > 0 ? (
            <span className="tabular">
              已剔除普通定金 {data.reconciliation.excludedDeposits.count} 笔（{data.reconciliation.excludedDeposits.totalAmount} 元）
            </span>
          ) : (
            <span>点击单条查看凭证线索 ›</span>
          )}
        </div>
        {topBanners.length === 0 ? (
          <div className="mgr-clean-bar">
            <CheckCircle2 size={15} />
            <span>当日、月累与目标字段双向核对一致，暂无差额红条。</span>
          </div>
        ) : (
          <div className="mgr-red-banners" data-testid="mgr-red-banners">
            {topBanners.map((banner) => (
              <button
                key={banner.id}
                type="button"
                className="mgr-red-banner"
                data-testid="mgr-red-banner-item"
                onClick={() => setDrawer({ kind: 'banner', banner })}
              >
                <span className={`mgr-red-tag ${banner.severity === 'warning' ? 'amber' : ''}`}>
                  {RED_TAG_LABEL[banner.kind]}
                </span>
                <span className="mgr-red-text">{banner.headline}</span>
                {banner.diffAmount ? <span className="mgr-red-diff tabular">{banner.diffAmount}</span> : null}
                <span className="mgr-red-arrow">查看 ›</span>
              </button>
            ))}
            {extraBannerCount > 0 ? (
              <button
                type="button"
                className="mgr-more-banners-btn"
                onClick={() => setDrawer({ kind: 'more_banners', banners: data.reconciliation.redBanners })}
              >
                查看其余 {extraBannerCount} 条核账线索 ›
              </button>
            ) : null}
          </div>
        )}
      </div>

      {/* 桌面端 ② 三位经理 5 格对照 + ③ 一线异常归口 + ④a 问经理话术 */}
      <div className="mgr-desktop-only">
        <div className="mgr-section-label">
          <span>三位经理状态对照（泳训 / 会籍 / 市场）· 一线异常归口（已排除经理本人） · 问经理 1 句话术</span>
          <span>计划已按日期对照</span>
        </div>
        <div className="mgr-grid">
          {data.managers.map((mgr) => {
            const theme = deptTheme(mgr.dept);
            const missingLabel = mgr.submission.missingRecent5d.length > 0
              ? `近 5 日缺 ${mgr.submission.missingRecent5d.map(shortDate).join('/')}`
              : '近 5 日无缺交';
            const sourceFresh = mgr.sourceHealth?.status === 'fresh';
            const submissionText = sourceFresh
              ? (mgr.submission.latestReportDate ? `${shortDate(mgr.submission.latestReportDate)} 已交 · ${missingLabel}` : `暂未交报 · ${missingLabel}`)
              : (mgr.submission.latestReportDate ? `已入库至 ${shortDate(mgr.submission.latestReportDate)}` : '尚无已入库日报');
            return (
              <article key={mgr.dept} className={`mgr-card ${theme}`} data-testid={`mgr-card-${theme}`}>
                <div className="mgr-head">
                  <div className="mgr-name-row">
                    <span className={`mgr-dept-chip ${theme}`}>{mgr.dept}</span>
                    <span className="mgr-name">{mgr.managerName}</span>
                  </div>
                  <span className={`mgr-sub-badge ${!sourceFresh || !mgr.submission.submittedYesterday || mgr.submission.missingRecent5d.length > 0 ? 'warn' : ''}`}>
                    {submissionText}
                  </span>
                </div>

                <p className={sourceHealthClass(mgr.sourceHealth)}>{reportSourceNotice(mgr.sourceHealth)}</p>
                <div className="mgr-slot-list">
                  <div className="mgr-slot-k">近 3 天工作类型</div>
                  <div className="mgr-slot-v mgr-wt-pills">
                    {mgr.workTypes3d.length > 0
                      ? mgr.workTypes3d.map((wt) => (
                        <span key={wt.label} className="mgr-wt-pill tabular">{wt.label} {wt.count}</span>
                      ))
                      : <span className="muted">近 3 天暂无分类</span>}
                  </div>

                  <div className="mgr-slot-k">TDL 五格命中</div>
                  <div className="mgr-slot-v mgr-tdl-row">
                    {mgr.tdlFiveGrid.slots.map((slot) => (
                      <button
                        key={slot.key}
                        type="button"
                        className={`mgr-tdl-chip ${slot.status}`}
                        onClick={() => setDrawer({ kind: 'tdl', manager: mgr })}
                      >
                        {slot.label}
                      </button>
                    ))}
                  </div>

                  <div className="mgr-slot-k">日历锚定计划</div>
                  <div className="mgr-slot-v mgr-plan-box">
                    <span className="mgr-plan-anchor">{mgr.anchoredPlan.anchorLabel}</span>
                    <span>{mgr.anchoredPlan.summary}</span>
                    <button
                      type="button"
                      className="mgr-link-inline"
                      onClick={() => setDrawer({ kind: 'full_report', manager: mgr })}
                    >
                      看昨日全文 ›
                    </button>
                  </div>

                  <div className="mgr-slot-k">工时 / 饱和度</div>
                  <div className="mgr-slot-v tabular">
                    预计工时：
                    <span className={mgr.effort.hoursFilled ? '' : 'mgr-warn-text'}>
                      {mgr.effort.hoursFilled ? `${mgr.effort.estimatedHours} 小时` : '未填'}
                    </span>
                    {' ｜ '}饱和度：{mgr.effort.saturationFilled ? mgr.effort.saturation : '未填'}
                  </div>
                </div>

                {mgr.salesReconciled ? (
                  <div className="mgr-alerts-strip">
                    <button
                      type="button"
                      className={`mgr-alert-btn ${mgr.frontlineAlerts.missedYesterday.length > 0 ? 'warm' : ''}`}
                      onClick={() => setDrawer({ kind: 'alerts', manager: mgr })}
                    >
                      一线昨日漏报 <strong className="tabular">{mgr.frontlineAlerts.missedYesterday.length} 人</strong> ›
                    </button>
                    <button
                      type="button"
                      className={`mgr-alert-btn ${mgr.frontlineAlerts.zeroDealStreak3d.length > 0 ? 'hot' : ''}`}
                      onClick={() => setDrawer({ kind: 'alerts', manager: mgr })}
                    >
                      连续 0 单 ≥3 天 <strong className="tabular">{mgr.frontlineAlerts.zeroDealStreak3d.length} 人</strong> ›
                    </button>
                    <button
                      type="button"
                      className={`mgr-alert-btn ${mgr.frontlineAlerts.highActivityLowSales.length > 0 ? 'warm' : ''}`}
                      onClick={() => setDrawer({ kind: 'alerts', manager: mgr })}
                    >
                      高过程低成交 <strong className="tabular">{mgr.frontlineAlerts.highActivityLowSales.length} 人</strong> ›
                    </button>
                  </div>
                ) : (
                  <div className="mgr-slot-v muted mgr-non-sales-note">
                    市场部日报仅做提交 / TDL / 项目内容跟踪，不参与销售业绩与一线漏斗核账。
                  </div>
                )}

                {mgr.selfReportSummary ? (
                  <div className="mgr-self-line tabular">
                    经理本人自报（{shortDate(mgr.selfReportSummary.reportDate)}，不计入一线名单）：当日 {mgr.selfReportSummary.dailyReported} / 月累 {mgr.selfReportSummary.mtdReported}（系统 {mgr.selfReportSummary.mtdSystem}，差 {mgr.selfReportSummary.mtdDiff ?? '—'}）
                  </div>
                ) : null}

                {sourceFresh ? <div className="mgr-ask-box">
                  <div className="mgr-ask-quote">{mgr.copyablePrompt}</div>
                  <button
                    type="button"
                    className="mgr-copy-btn"
                    onClick={() => void handleCopyPrompt(mgr.managerName, mgr.copyablePrompt)}
                  >
                    <Copy size={13} />
                    复制问话
                  </button>
                </div> : (
                  <div className="mgr-ask-stale" data-testid={`mgr-ask-stale-${theme}`} role="status">
                    <div className="mgr-ask-stale-title">
                      <AlertTriangle size={14} />
                      同步未更新，暂不可核对问话
                    </div>
                    <div>{reportSourceNotice(mgr.sourceHealth)}；先补同步后再核对问话。</div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </div>

      {/* 手机端：竖排 2 张 3 行卡 + 核账红条列表 */}
      <div className="mgr-mobile-only mgr-mobile-stack">
        {data.managers.map((mgr) => {
          const theme = deptTheme(mgr.dept);
          const sourceFresh = mgr.sourceHealth?.status === 'fresh';
          const submitShort = sourceFresh
            ? (mgr.submission.missingRecent5d.length ? `缺 ${mgr.submission.missingRecent5d.map(shortDate).join('/')}`
              : (mgr.submission.latestReportDate ? `${shortDate(mgr.submission.latestReportDate)} 已交` : '待交'))
            : (mgr.submission.latestReportDate ? `已入库至 ${shortDate(mgr.submission.latestReportDate)}` : '尚无已入库日报');
          const primaryBanner = mgr.primaryBannerId
            ? data.reconciliation.redBanners.find((b) => b.id === mgr.primaryBannerId) || null
            : null;
          return (
            <article key={mgr.dept} className={`mgr-m-card3 ${theme}`} data-testid={`mgr-mobile-card-${theme}`}>
              <div className="mgr-m-line1">
                <span>{mgr.dept.replace('部', '')} · {mgr.managerName} <span className="mgr-m-muted">｜ {submitShort}</span></span>
                <span className="mgr-m-muted mgr-m-plan-chip">计划：{mgr.anchoredPlan.summary.slice(0, 8)}</span>
              </div>
              <p className={sourceHealthClass(mgr.sourceHealth)}>{reportSourceNotice(mgr.sourceHealth)}</p>
              <button
                type="button"
                className={`mgr-m-line2 ${mgr.topAlertTone}`}
                onClick={() => {
                  if (primaryBanner) setDrawer({ kind: 'banner', banner: primaryBanner });
                  else if (mgr.salesReconciled) setDrawer({ kind: 'alerts', manager: mgr });
                  else setDrawer({ kind: 'tdl', manager: mgr });
                }}
              >
                <span>{sourceFresh || mgr.salesReconciled ? mgr.topAlertText : '查看已入库日报'}</span>
                <span>›</span>
              </button>
              <div className="mgr-m-actions-row">
                <button type="button" className="mgr-m-detail-btn" onClick={() => setDrawer({ kind: 'tdl', manager: mgr })}>
                  TDL 五格
                </button>
                <button type="button" className="mgr-m-detail-btn" onClick={() => setDrawer({ kind: 'full_report', manager: mgr })}>
                  展开昨日全文
                </button>
                {mgr.salesReconciled ? (
                  <button type="button" className="mgr-m-detail-btn" onClick={() => setDrawer({ kind: 'alerts', manager: mgr })}>
                    一线异常
                  </button>
                ) : null}
              </div>
              {sourceFresh ? <div className="mgr-m-line3">
                <div>{mgr.copyablePrompt}</div>
                <button
                  type="button"
                  className="mgr-m-copy-full"
                  onClick={() => void handleCopyPrompt(mgr.managerName, mgr.copyablePrompt)}
                >
                  一键复制问{mgr.managerName}
                </button>
              </div> : (
                <div className="mgr-m-line3 mgr-m-line3-stale" data-testid={`mgr-mobile-ask-stale-${theme}`} role="status">
                  <strong>同步未更新，暂不可核对问话</strong>
                  <div>{reportSourceNotice(mgr.sourceHealth)}；先补同步后再核对问话。</div>
                </div>
              )}
            </article>
          );
        })}

        <div className="mgr-section-label" style={{ marginTop: 2 }}>
          <span>核账红条（点开底部抽屉）</span>
          <span className="tabular">共 {data.reconciliation.redBanners.length} 条</span>
        </div>
        {topBanners.length === 0 ? (
          <div className="mgr-clean-bar">
            <CheckCircle2 size={15} />
            <span>双向核对一致，暂无差额红条。</span>
          </div>
        ) : (
          <div className="mgr-red-banners">
            {topBanners.map((banner) => (
              <button
                key={banner.id}
                type="button"
                className="mgr-red-banner mgr-red-banner-compact"
                onClick={() => setDrawer({ kind: 'banner', banner })}
              >
                <span className="mgr-red-text">
                  <strong>{banner.date} {banner.managerName}</strong> · {RED_TAG_LABEL[banner.kind]}
                </span>
                <span className="mgr-red-diff tabular">{banner.diffAmount ?? '待核'} ›</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ④b 28 度追办只读摘要（跳转 /assessment/tasks） */}
      <div className="mgr-tasks-bar" data-testid="mgr-tasks-bar">
        <div className="mgr-tasks-metrics tabular">
          <strong>28 度追办</strong>
          {data.tasks28deg.degraded ? (
            <span className="mgr-warn-text">任务源暂不可用</span>
          ) : (
            <>
              <span>今日到期 <strong>{data.tasks28deg.counts.dueToday}</strong></span>
              <span>已逾期 <strong>{data.tasks28deg.counts.overdue}</strong></span>
              <span>待验收 <strong>{data.tasks28deg.counts.pendingReview}</strong></span>
              <span className="mgr-warn-text">高优待审草稿 <strong>{data.tasks28deg.counts.urgentDrafts}</strong></span>
              {data.tasks28deg.excludedNon28degCount > 0 ? (
                <span className="muted">（已自动隔离非 28 度私密项 {data.tasks28deg.excludedNon28degCount} 条，不在此页露出）</span>
              ) : null}
            </>
          )}
        </div>
        <a href="/assessment/tasks" className="mgr-tasks-jump">
          前往任务盯办
          <ArrowRight size={14} />
        </a>
      </div>

      {!data.tasks28deg.degraded && data.tasks28deg.items.length > 0 ? (
        <div className="mgr-task-preview mgr-desktop-only">
          {data.tasks28deg.items.slice(0, 3).map((item) => (
            <a key={item.id} href="/assessment/tasks" className="mgr-task-preview-row">
              <span className={`mgr-red-tag ${item.category === 'overdue' ? '' : 'amber'}`}>
                {TASK_CATEGORY_LABEL[item.category]}
              </span>
              <span className="mgr-task-preview-title">{item.title}</span>
              <span className="muted tabular">{item.assigneeName}{item.dueDate ? ` · ${shortDate(item.dueDate)}` : ''}</span>
            </a>
          ))}
        </div>
      ) : null}

      <footer className="mgr-foot-note mgr-desktop-only">
        <span>只读核对 · 差额核清前严禁自动覆盖任何一方数据</span>
        <span>
          {data.referenceTargets
            ? `${data.referenceTargets.period || '2026-12'} 已锁部门 140%：${data.referenceTargets.locked140}（总监参考线 ${data.referenceTargets.directorRef140} 分列）`
            : '跨月自动切换口径'}
        </span>
      </footer>

      {/* 明细抽屉（桌面右侧滑出 / 手机端自动底部 Sheet） */}
      <SlideOverDrawer
        open={drawer !== null}
        title={
          drawer?.kind === 'banner'
            ? `${RED_TAG_LABEL[drawer.banner.kind]}｜${drawer.banner.dept}·${drawer.banner.managerName}`
            : drawer?.kind === 'more_banners'
              ? `全部核账红条（共 ${drawer.banners.length} 条）`
              : drawer?.kind === 'tdl'
                ? `TDL 五格判定依据｜${drawer.manager.managerName}`
                : drawer?.kind === 'full_report'
                  ? `昨日日报全文｜${drawer.manager.dept}·${drawer.manager.managerName}`
                  : drawer?.kind === 'alerts'
                    ? `一线异常归口｜${drawer.manager.dept}（已排除${drawer.manager.managerName}）`
                    : '明细'
        }
        subtitle={
          drawer?.kind === 'full_report' && drawer.manager.submission.latestReportDate
            ? `汇报日期：${drawer.manager.submission.latestReportDate}`
            : undefined
        }
        onClose={() => setDrawer(null)}
        footer={
          <div className="mgr-drawer-warn">
            只读核对说明：本页面不提供“自动对齐 / 自动改目标 / 自动扣分”。差额核清前严禁覆盖任何一方数据。
          </div>
        }
      >
        {drawer?.kind === 'banner' ? (
          <div className="mgr-drawer-body">
            <div className="mgr-drawer-row">
              <strong>摘要：</strong>{drawer.banner.headline}
              {drawer.banner.diffAmount ? <div className="mgr-red-diff tabular" style={{ marginTop: 4 }}>差额：{drawer.banner.diffAmount} 元</div> : null}
            </div>
            {drawer.banner.details.managerReported ? (
              <div className="mgr-drawer-row"><strong>经理/快报口径：</strong>{drawer.banner.details.managerReported}</div>
            ) : null}
            {drawer.banner.details.systemCalculated ? (
              <div className="mgr-drawer-row"><strong>系统口径：</strong>{drawer.banner.details.systemCalculated}</div>
            ) : null}
            {drawer.banner.details.dealClues.length > 0 ? (
              <div className="mgr-drawer-row">
                <strong>逐单与核对线索：</strong>
                <ul className="mgr-drawer-list">
                  {drawer.banner.details.dealClues.map((clue, index) => (
                    <li key={index}>{clue}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="mgr-drawer-actions">
              <button
                type="button"
                className="btn btn-primary mgr-draft-trigger"
                data-testid="mgr-banner-create-draft"
                onClick={() => openBannerDraft(drawer.banner)}
              >
                <FilePlus2 size={14} />
                生成追办草稿
              </button>
            </div>
          </div>
        ) : null}

        {drawer?.kind === 'more_banners' ? (
          <div className="mgr-drawer-body">
            {drawer.banners.map((banner) => (
              <button
                key={banner.id}
                type="button"
                className="mgr-red-banner mgr-red-banner-compact"
                onClick={() => setDrawer({ kind: 'banner', banner })}
              >
                <span className="mgr-red-text">{banner.headline}</span>
                <span className="mgr-red-diff tabular">{banner.diffAmount ?? '待核'} ›</span>
              </button>
            ))}
          </div>
        ) : null}

        {drawer?.kind === 'tdl' ? (
          <div className="mgr-drawer-body">
            <div className="mgr-drawer-row muted">确定性轻量规则判定（仅标绿/黄/红，不打总分、不排序、不搞红黑榜）。</div>
            {drawer.manager.tdlFiveGrid.slots.map((slot) => (
              <div key={slot.key} className="mgr-drawer-row">
                <span className={`mgr-tdl-chip ${slot.status}`} style={{ marginRight: 8 }}>
                  {slot.label}
                </span>
                <span>{slot.reason}</span>
              </div>
            ))}
          </div>
        ) : null}

        {drawer?.kind === 'full_report' ? (
          <div className="mgr-drawer-body">
            <div className="mgr-drawer-row">
              <strong>当日工作：</strong>
              <div className="mgr-drawer-pre">{drawer.manager.latestTodayWork || '未填报'}</div>
            </div>
            <div className="mgr-drawer-row">
              <strong>{drawer.manager.anchoredPlan.anchorLabel}：</strong>
              <div className="mgr-drawer-pre">{drawer.manager.anchoredPlan.fullText || '未填报'}</div>
            </div>
            <div className="mgr-drawer-row tabular">
              <strong>预计工时 / 饱和度：</strong>
              {drawer.manager.effort.hoursFilled ? `${drawer.manager.effort.estimatedHours} 小时` : '未填'}
              {' / '}
              {drawer.manager.effort.saturationFilled ? drawer.manager.effort.saturation : '未填'}
            </div>
          </div>
        ) : null}

        {drawer?.kind === 'alerts' ? (
          <div className="mgr-drawer-body">
            <div className="mgr-drawer-row">
              <strong>昨日漏报日报（{drawer.manager.frontlineAlerts.missedYesterday.length} 人）：</strong>
              <div>{drawer.manager.frontlineAlerts.missedYesterday.join('、') || '无'}</div>
            </div>
            <div className="mgr-drawer-row">
              <strong>连续 0 单 ≥3 完整日（{drawer.manager.frontlineAlerts.zeroDealStreak3d.length} 人）：</strong>
              <div>
                {drawer.manager.frontlineAlerts.zeroDealStreak3d.length > 0
                  ? drawer.manager.frontlineAlerts.zeroDealStreak3d.map((item) => `${item.name}（${item.days} 天）`).join('、')
                  : '无'}
              </div>
            </div>
            <div className="mgr-drawer-row">
              <strong>高过程低成交（{drawer.manager.frontlineAlerts.highActivityLowSales.length} 人）：</strong>
              {drawer.manager.frontlineAlerts.highActivityLowSales.length > 0 ? (
                <ul className="mgr-drawer-list">
                  {drawer.manager.frontlineAlerts.highActivityLowSales.map((item) => (
                    <li key={item.name}>
                      {item.name}（{item.highlightMetric} · 月累 {item.mtdSalesDisplay} 元）
                    </li>
                  ))}
                </ul>
              ) : <div>无</div>}
            </div>
            {alertsTotal(drawer.manager) > 0 ? (
              <div className="mgr-drawer-actions">
                <button
                  type="button"
                  className="btn btn-primary mgr-draft-trigger"
                  data-testid="mgr-alerts-create-draft"
                  onClick={() => openAlertsDraft(drawer.manager)}
                >
                  <FilePlus2 size={14} />
                  生成追办草稿
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* P2-1：追办草稿三段式人工确认弹窗（取消零写入 / 人工确认后才写入待审草稿箱） */}
      <ModalDialog
        open={draft !== null}
        title="生成追办草稿（需人工确认）"
        description="三段式门禁：核对依据 → 人工确认入草稿 → 任务盯办审核并下发"
        onClose={closeDraft}
        width={640}
        testId="mgr-draft-modal"
        footer={draft ? (
          <>
            <button
              type="button"
              className="btn btn-secondary mgr-draft-cancel-btn"
              data-testid="mgr-draft-cancel"
              disabled={draftSaving}
              onClick={closeDraft}
            >
              取消（零写入）
            </button>
            <button
              type="button"
              className="btn btn-primary mgr-draft-confirm-btn"
              data-testid="mgr-draft-confirm"
              disabled={draftSaving}
              onClick={() => void confirmDraft()}
            >
              {draftSaving ? '写入中…' : '人工确认入草稿'}
            </button>
          </>
        ) : null}
      >
        {draft ? (
          <div className="mgr-draft-form">
            <div className="mgr-draft-warning" role="note">{MANAGER_DRAFT_WARNING}</div>
            <div className="mgr-draft-field">
              <label className="field-label" htmlFor="mgr-draft-title">草稿标题 *</label>
              <input
                id="mgr-draft-title"
                className="input"
                data-testid="mgr-draft-title"
                value={draft.title}
                maxLength={160}
                onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                placeholder="例如：核账追办｜泳训部·周经理跨日差额"
              />
            </div>
            <div className="mgr-draft-field">
              <label className="field-label" htmlFor="mgr-draft-detail">依据明细</label>
              <textarea
                id="mgr-draft-detail"
                className="input mgr-draft-textarea"
                data-testid="mgr-draft-detail"
                rows={9}
                maxLength={1000}
                value={draft.detail}
                onChange={(event) => setDraft({ ...draft, detail: event.target.value })}
              />
            </div>
            <div className="mgr-draft-row">
              <div className="mgr-draft-field">
                <label className="field-label" htmlFor="mgr-draft-due">截止日（默认次日，可清空）</label>
                <input
                  id="mgr-draft-due"
                  className="input"
                  type="date"
                  data-testid="mgr-draft-due"
                  value={draft.dueDate}
                  onChange={(event) => setDraft({ ...draft, dueDate: event.target.value })}
                />
              </div>
              <div className="mgr-draft-field">
                <label className="field-label" htmlFor="mgr-draft-visibility">可见范围</label>
                <select
                  id="mgr-draft-visibility"
                  className="input"
                  data-testid="mgr-draft-visibility"
                  value={draft.visibility}
                  onChange={(event) => setDraft({ ...draft, visibility: event.target.value as ManagerDraftVisibility })}
                >
                  <option value="team">团队公开</option>
                  <option value="director_only">仅总监可见</option>
                </select>
              </div>
            </div>
            {draftError ? (
              <div className="field-error mgr-draft-error" role="alert" data-testid="mgr-draft-error">
                <AlertTriangle size={14} /> {draftError}
              </div>
            ) : null}
          </div>
        ) : null}
      </ModalDialog>
    </section>
  );
}
