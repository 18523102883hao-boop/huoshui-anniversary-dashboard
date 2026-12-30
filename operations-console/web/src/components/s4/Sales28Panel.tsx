import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, Clock3, Database, FileText, Loader2, RefreshCw, ShieldAlert, Sparkles, TriangleAlert } from 'lucide-react';
import { advisorApi, tasksApi } from '../../lib/api';
import type {
  AdvisorAskContext, AdvisorBrief, AdvisorBriefKind, AdvisorEffectTracking, AdvisorEvidenceRef, AdvisorJobView,
  AdvisorLatestResponse, AdvisorPreviewAction, AdvisorSnapshotRef
} from '../../lib/types';
import type { S4Model } from '../../lib/s4-model';
import { getPeriodLabel } from '../../lib/s4-model';

interface Sales28PanelProps {
  model: S4Model;
  snapshotToday: string;
  syncedAt: string | null;
  deptFilter: string;
  onEvidence: (evidence: AdvisorEvidenceRef) => void;
  onOpenDraft: (action: AdvisorPreviewAction, sourceLabel: string) => void;
  refreshToken?: number;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'bot';
  text: string;
  contextTag?: string;
  attempt?: number;
  answer?: string;
  evidenceRefs?: AdvisorEvidenceRef[];
  previewActions?: AdvisorPreviewAction[];
  needsVerification?: boolean;
  isGreen?: boolean;
  jobId?: string;
  question?: string;
  pending?: boolean;
  isSnapshotFromAdapter?: AdvisorSnapshotRef;
}

interface AskErrorState {
  question: string;
  contextTag: string;
  message: string;
  snapshot?: AdvisorSnapshotRef;
  context?: AdvisorAskContext;
}

const POLL_INTERVAL_MS = 700;
const UI_WAIT_TIMEOUT_MS = 45_000;

function buildSnapshotRef(model: S4Model, snapshotToday: string, syncedAt: string | null): AdvisorSnapshotRef {
  const hasGoal = model.allGoal != null;
  const isGreen = model.isGreen && hasGoal;
  const overallStatus: AdvisorSnapshotRef['overallStatus'] = isGreen ? '正常' : (hasGoal ? '需核对' : '待补数');
  const sourceErrors: string[] = [];
  if (model.variances.length > 0) sourceErrors.push(`核账差额 ${model.variances.length} 条待核对（只读标方向）`);
  if (model.policy.reportLive) sourceErrors.push('今日快报待与日报核对');
  if (model.policy.reportPending) sourceErrors.push('含待核对快报');
  if (!hasGoal) sourceErrors.push('本期目标待配置');
  const generatedAt = syncedAt && Number.isFinite(Date.parse(syncedAt)) ? new Date(syncedAt).toISOString() : new Date().toISOString();
  return {
    asOfDate: snapshotToday,
    generatedAt,
    schemaVersion: 'operations.performance_snapshot.v1',
    overallStatus,
    isGreen,
    managerSyncStatus: model.variances.length > 0 || model.policy.reportLive ? 'needs_review' : 'ok',
    sourceErrors,
    needsVerification: !isGreen
  };
}

function makeIdempotencyKey(): string {
  const rand = typeof crypto !== 'undefined' && 'getRandomValues' in crypto
    ? Array.from(crypto.getRandomValues(new Uint8Array(6))).map((b) => b.toString(16).padStart(2, '0')).join('')
    : Math.random().toString(36).slice(2, 14);
  return `ask-${Date.now().toString(36)}-${rand}`;
}

function briefEvidence(bullet: { evidence: AdvisorEvidenceRef }): AdvisorEvidenceRef {
  return bullet.evidence;
}

function toneClass(tone: string): string {
  if (tone === 'ok') return 's4-badge s4-badge-ok';
  if (tone === 'warn') return 's4-badge s4-badge-warn';
  if (tone === 'danger') return 's4-badge s4-badge-danger';
  return 's4-badge s4-badge-info';
}

export default function Sales28Panel({ model, snapshotToday, syncedAt, deptFilter, onEvidence, onOpenDraft, refreshToken = 0 }: Sales28PanelProps) {
  const [tab, setTab] = useState<AdvisorBriefKind>('morning');
  const [latest, setLatest] = useState<AdvisorLatestResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notConfigured, setNotConfigured] = useState(false);
  const [taskDraftCount, setTaskDraftCount] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [pending, setPending] = useState(false);
  const [askError, setAskError] = useState<AskErrorState | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const aliveRef = useRef(true);

  const deptLabel = deptFilter === 'all' ? '全部部门' : deptFilter;
  const periodLabel = getPeriodLabel(model);
  const contextTag = `${periodLabel} · ${deptLabel} · 截至 ${syncedAt ? syncedAt.slice(0, 16).replace('T', ' ') : snapshotToday}`;

  const snapshotRef = useMemo(() => buildSnapshotRef(model, snapshotToday, syncedAt), [model, snapshotToday, syncedAt]);

  const loadBrief = useCallback(async (kind: AdvisorBriefKind) => {
    setLoading(true);
    setError('');
    setNotConfigured(false);
    try {
      const data = await advisorApi.latest(kind);
      if (!aliveRef.current) return;
      setLatest(data);
    } catch (err) {
      if (!aliveRef.current) return;
      const status = (err as { status?: number }).status;
      if (status === 503) {
        setNotConfigured(true);
        setLatest(null);
      } else {
        setError(err instanceof Error ? err.message : '简报读取失败，请稍后重试');
      }
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  const loadDraftCount = useCallback(async () => {
    try {
      const data = await tasksApi.list();
      if (data.role === 'admin') setTaskDraftCount(data.counts.draft);
    } catch {
      setTaskDraftCount(null);
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    void loadBrief(tab);
  }, [tab, loadBrief, refreshToken]);

  useEffect(() => {
    void loadDraftCount();
  }, [loadDraftCount, refreshToken]);

  useEffect(() => {
    if (messages.length === 0 && !pending) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages.length, pending]);

  const brief: AdvisorBrief | null = latest?.brief ?? null;
  const effects: AdvisorEffectTracking[] = latest?.effectTracking ?? [];

  const quickQuestions = useMemo(() => {
    const maxDef = model.maxGaps.staffDeficit;
    const minRate = model.maxGaps.minRateStaff;
    const idle = model.maxGaps.longestIdle;
    const vars = model.variances;
    return [
      vars.length > 0
        ? `核账差额 ${vars.length} 条优先核对哪一天？`
        : '当前快照核验通过后，下一步先盯什么？',
      maxDef && minRate && maxDef.name !== minRate.name
        ? `${maxDef.name} 欠额最大、${minRate.name} 完成率最低，怎么分开跟进？`
        : `${idle?.name || '未开单员工'} 连续未开单，本周怎么跟进？`,
      `按${deptLabel}当前进度，下周优先跟进谁？`
    ];
  }, [model, deptLabel]);

  async function submitAsk(questionText: string, retryState?: AskErrorState) {
    const clean = String(questionText || '').trim();
    if (clean.length < 2 || pending) return;
    const tag = retryState?.contextTag || contextTag;
    if (!retryState) {
      setMessages((prev) => [...prev, { id: `u_${Date.now()}`, role: 'user', text: clean }]);
    }
    setInputText('');
    setAskError(null);
    setPending(true);
    const messageId = `b_${Date.now()}`;
    setMessages((prev) => [...prev, {
      id: messageId, role: 'bot', text: '', pending: true, contextTag: tag, question: clean
    }]);

    const boundSnapshot = retryState?.snapshot || snapshotRef;
    const context: AdvisorAskContext = retryState?.context || {
      view: model.view,
      range: model.range,
      deptFilter: (deptFilter === 'all' ? 'all' : deptFilter) as 'all' | '泳训部' | '会籍部',
      periodLabel,
      deptLabel,
      snapshot: {
        asOfDate: boundSnapshot.asOfDate,
        generatedAt: boundSnapshot.generatedAt,
        schemaVersion: boundSnapshot.schemaVersion,
        overallStatus: boundSnapshot.overallStatus,
        isGreen: boundSnapshot.isGreen,
        managerSyncStatus: boundSnapshot.managerSyncStatus,
        sourceErrors: boundSnapshot.sourceErrors
      }
    };

    let jobId: string | null = null;
    const startedAt = Date.now();
    try {
      const accepted = await advisorApi.ask({ question: clean, context, idempotencyKey: makeIdempotencyKey() });
      jobId = accepted.jobId;
      if (!aliveRef.current) return;

      const poll = async (): Promise<void> => {
        if (!aliveRef.current || !jobId) return;
        try {
          const job: AdvisorJobView = await advisorApi.job(jobId);
          if (!aliveRef.current) return;
          if (job.status === 'succeeded') {
            setPending(false);
            setMessages((prev) => prev.map((m) => (m.id === messageId ? {
              ...m,
              pending: false,
              answer: job.answer || '',
              text: job.answer || '',
              evidenceRefs: job.evidenceRefs || [],
              previewActions: job.previewActions || [],
              needsVerification: job.needsVerification,
              isGreen: job.snapshotRef?.isGreen === true,
              isSnapshotFromAdapter: job.snapshotRef,
              attempt: job.attempt,
              jobId: job.id
            } : m)));
            void loadDraftCount();
            return;
          }
          if (job.status === 'failed' || job.status === 'timed_out' || job.status === 'canceled') {
            setPending(false);
            setMessages((prev) => prev.filter((m) => m.id !== messageId));
            setAskError({
              question: job.question || clean,
              contextTag: tag,
              message: job.error || (job.status === 'timed_out' ? '参谋响应超时，已完整保留原问题与上下文' : '参谋暂不可用，请稍后重试'),
              snapshot: boundSnapshot,
              context
            });
            return;
          }
          if (Date.now() - startedAt > UI_WAIT_TIMEOUT_MS) {
            setPending(false);
            setMessages((prev) => prev.filter((m) => m.id !== messageId));
            setAskError({
              question: clean, contextTag: tag,
              message: '等待参谋响应超时，已完整保留原问题与上下文，可一键重试',
              snapshot: boundSnapshot, context
            });
            return;
          }
          pollTimerRef.current = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
        } catch (pollError) {
          if (!aliveRef.current) return;
          if (Date.now() - startedAt > UI_WAIT_TIMEOUT_MS) {
            setPending(false);
            setMessages((prev) => prev.filter((m) => m.id !== messageId));
            setAskError({
              question: clean, contextTag: tag,
              message: pollError instanceof Error ? pollError.message : '查询追问进度失败，请重试',
              snapshot: boundSnapshot, context
            });
            return;
          }
          pollTimerRef.current = window.setTimeout(() => void poll(), POLL_INTERVAL_MS * 2);
        }
      };
      void poll();
    } catch (askFailure) {
      if (!aliveRef.current) return;
      setPending(false);
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      const status = (askFailure as { status?: number }).status;
      setAskError({
        question: clean, contextTag: tag,
        message: status === 503
          ? '经营参谋数据源尚未配置（需先应用隔离迁移并启用上游），原问题已保留。'
          : (askFailure instanceof Error ? askFailure.message : '提交追问失败，请重试'),
        snapshot: boundSnapshot, context
      });
    }
  }

  function retryWithOriginal() {
    if (!askError) return;
    const err = askError;
    setAskError(null);
    void submitAsk(err.question, err);
  }

  if (notConfigured) {
    return (
      <section className="s4-card s28-shell" aria-label="Sales 28 经营参谋">
        <div className="s28-head">
          <div className="s28-title-row">
            <h2>Sales 28 经营参谋</h2>
            <span className="s28-sim-pill">仅总监 · 待接入</span>
          </div>
        </div>
        <div className="s28-brief-card">
          <p className="s28-headline">经营参谋数据源尚未配置</p>
          <p className="s4-muted">正式环境不展示模拟简报或模拟答复；应用隔离迁移并配置参谋上游（与既有晨报/周复盘自动化共用产出）后自动启用。</p>
          <div className="s28-chips">
            <span className="s4-badge s4-badge-neutral"><Database size={12} />受限简报存取 · advisor_briefs</span>
            <span className="s4-badge s4-badge-neutral"><Database size={12} />追问队列 · advisor_jobs</span>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="s4-card s28-shell" aria-label="Sales 28 经营参谋" data-testid="sales28-panel">
      <div className="s28-head">
        <div>
          <div className="s28-title-row">
            <h2>Sales 28 经营参谋</h2>
            <span className="s28-sim-pill">仅总监 · 复用既有晨报/周复盘</span>
          </div>
          <div className="s4-caption" style={{ marginTop: 4 }}>
            只读预览 → 人工确认入草稿 → 任务盯办另行下发 ·{' '}
            <a className="s4-link" href="/assessment/tasks?focus=drafts" data-testid="sales28-inbox-link">
              待审草稿箱{taskDraftCount == null ? '' : ` ${taskDraftCount}`} 条 ›
            </a>
          </div>
        </div>
        <div className="s4-seg" role="tablist" aria-label="晨报周复盘切换">
          <button type="button" role="tab" aria-selected={tab === 'morning'} className={tab === 'morning' ? 'is-active' : ''} onClick={() => setTab('morning')}>今日晨报</button>
          <button type="button" role="tab" aria-selected={tab === 'weekly'} className={tab === 'weekly' ? 'is-active' : ''} onClick={() => setTab('weekly')}>本周复盘</button>
        </div>
      </div>

      {loading && !latest ? (
        <div className="s28-brief-card">
          <div className="s28-skel" style={{ width: '72%' }} />
          <div className="s28-skel" style={{ width: '92%' }} />
          <div className="s28-skel" style={{ width: '58%' }} />
          <span className="s4-caption">正在读取受限简报（绑定当前快照）…</span>
        </div>
      ) : error ? (
        <div className="s28-brief-card">
          <div className="s28-error-inline" role="alert"><TriangleAlert size={15} /> {error}</div>
          <button type="button" className="s4-btn s4-btn-secondary s4-btn-sm" onClick={() => void loadBrief(tab)}>
            <RefreshCw size={13} />重试
          </button>
        </div>
      ) : !brief ? (
        <div className="s28-brief-card">
          <p className="s28-headline">本期简报尚未接入</p>
          <p className="s4-muted">
            {latest?.automation?.label || (tab === 'weekly' ? '周复盘自动化' : '每日晨报自动化')} 运行后通过受限写入端点存入，网页端不伪造简报。
          </p>
        </div>
      ) : (
        <>
          <div
            className={`s28-snapshot-bar${brief.needsVerification ? ' is-not-green' : ''}`}
            data-testid="s28-snapshot-bar"
            data-is-green={String(brief.isGreen)}
            data-needs-verification={String(brief.needsVerification)}
          >
            <span className={`s4-badge ${brief.isGreen ? 's4-badge-ok' : 's4-badge-warn'}`}>
              {brief.isGreen ? '已核平 · 数据正常' : '待核对 · 数据未全绿'}
            </span>
            <span>截至 {brief.snapshotRef.asOfDate} · {brief.snapshotRef.overallStatus} · 同步 {brief.snapshotRef.managerSyncStatus}</span>
          </div>
          {brief.needsVerification ? (
            <div className="s28-warn-banner" role="alert" data-testid="s28-needs-verification">
              <ShieldAlert size={15} />
              <div>
                <strong>需核对 · 快照数据未全绿</strong>
                <div>{brief.snapshotRef.sourceErrors.length ? brief.snapshotRef.sourceErrors.join('；') : '快照存在需核对或待补数来源，请勿按全绿口径决策。'}</div>
              </div>
            </div>
          ) : null}

          <div className="s28-brief-card">
            <p className="s28-headline">{brief.headline}</p>
            <ul className="s28-bullets">
              {brief.bullets.map((bullet, index) => (
                <li key={`${bullet.tag}-${index}`}>
                  <div><span className={toneClass(bullet.tone)}>{bullet.tag}</span>{bullet.text}</div>
                  <div className="s28-bullet-foot">
                    <span className="s4-caption">证据绑定快照 {brief.snapshotRef.asOfDate}</span>
                    <button type="button" className="s4-link" onClick={() => onEvidence(briefEvidence(bullet))}>{bullet.evidence.label} ›</button>
                  </div>
                </li>
              ))}
            </ul>
            {brief.previewActions.length > 0 ? (
              <div className="s28-action-row">
                <button
                  type="button"
                  className="s4-btn s4-btn-primary"
                  data-testid="s28-preview-brief-draft"
                  onClick={() => onOpenDraft(brief.previewActions[0], `${tab === 'weekly' ? '周复盘' : '晨报'}简报`)}
                >
                  <FileText size={14} />预览建议草稿 → 人工确认入草稿
                </button>
                <span className="s4-caption">确认前零写入；确认后仅入草稿箱（draft），不自动下发</span>
              </div>
            ) : null}
          </div>
        </>
      )}

      <div className="s28-chat-stream" data-testid="s28-chat-stream">
        {messages.map((message) => {
          if (message.role === 'user') {
            return <div key={message.id} className="s28-bubble is-user">{message.text}</div>;
          }
          if (message.pending) {
            return (
              <div key={message.id} className="s28-bubble is-bot" data-adv-state="loading">
                <div className="s28-skel" style={{ width: '82%' }} />
                <div className="s28-skel" style={{ width: '58%' }} />
                <div className="s4-caption">异步队列处理中 · {message.contextTag} · 已离开页面也可继续查询</div>
              </div>
            );
          }
          const snapRef = message.isSnapshotFromAdapter;
          return (
            <div key={message.id} className="s28-bubble is-bot" data-adv-state="done" data-testid="s28-bot-reply">
              <div className="s4-caption" style={{ marginBottom: 4 }}>
                Sales 28 参谋 · 第 {message.attempt ?? 1} 次 · {message.contextTag}
              </div>
              {message.needsVerification ? (
                <div className="s28-reply-flag is-warn">
                  <ShieldAlert size={13} /> 需核对 · 数据未全绿
                  {snapRef?.sourceErrors?.length ? ` · ${snapRef.sourceErrors.join('；')}` : ''}
                </div>
              ) : (
                <div className="s28-reply-flag is-ok"><CheckCircle2 size={13} /> 快照已核平</div>
              )}
              <div>{message.answer || message.text}</div>
              <div className="s28-reply-actions">
                {(message.evidenceRefs || []).map((ev, index) => (
                  <button key={`${ev.kind}-${ev.label}-${index}`} type="button" className="s4-link" onClick={() => onEvidence(ev)}>
                    {ev.label} ›
                  </button>
                ))}
                {(message.previewActions || []).map((action, index) => (
                  <button
                    key={`${action.suggestedDraftKey}-${index}`}
                    type="button"
                    className="s4-btn s4-btn-primary s4-btn-sm"
                    data-testid="s28-preview-reply-draft"
                    onClick={() => onOpenDraft(action, '追问答复')}
                  >
                    预览草稿 →
                  </button>
                ))}
              </div>
            </div>
          );
        })}

        {askError ? (
          <div className="s28-bubble is-error" data-adv-state="error" role="alert" data-testid="s28-ask-error">
            <strong><Clock3 size={14} /> {askError.message}</strong>
            <div style={{ margin: '4px 0 8px' }}>原问题：「{askError.question}」（{askError.contextTag}）</div>
            <button type="button" className="s4-btn s4-btn-secondary s4-btn-sm" data-testid="s28-retry" onClick={retryWithOriginal}>
              <RefreshCw size={13} />保留原问题与上下文重试
            </button>
          </div>
        ) : null}
        <div ref={messagesEndRef} />
      </div>

      <div className="s28-brief-card s28-ask-card">
        <div className="s28-fail-row">
          <span className="s4-caption">{contextTag}</span>
          <span className="s4-caption">队列异步 · 刷新不断链</span>
        </div>
        <div className="s28-chips">
          {quickQuestions.map((q) => (
            <button key={q} type="button" className="s28-chip" onClick={() => setInputText(q)}>{q}</button>
          ))}
        </div>
        <form className="s28-ask-form" onSubmit={(event) => { event.preventDefault(); void submitAsk(inputText); }}>
          <input
            className="s28-input"
            name="question"
            value={inputText}
            onChange={(event) => setInputText(event.target.value)}
            placeholder="向 Sales 28 追问（携带当前快照与部门上下文）…"
            maxLength={500}
            autoComplete="off"
            disabled={pending}
            aria-label="向 Sales 28 追问"
          />
          <button type="submit" className="s4-btn s4-btn-primary" disabled={pending || inputText.trim().length < 2}>
            {pending ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
            {pending ? '处理中' : '发送'}
          </button>
        </form>
        <div className="s4-caption">仅提交脱敏聚合事实与证据 ID 至本机参谋；11 位手机号、原始行与凭据绝不入队。</div>
      </div>

      <div className="s28-effects">
        <div className="s4-section-label">回访验收效果（对照观察，非因果归因）</div>
        {effects.length === 0 ? (
          <div className="s4-empty">暂无回访对照记录；仅对已确认并另行下发、已产生前后快照的任务展示对照观察。</div>
        ) : (
          <div className="s4-list-stack">
            {effects.map((effect) => (
              <div key={effect.id || `${effect.taskId}-${effect.issuedDate}`} className="s28-fu-card" data-testid="s28-effect-card">
                <div className="s28-fu-top">
                  <strong>{effect.title}</strong>
                  <span className="s28-fu-delta">{effect.delta.amount} · {effect.delta.count >= 0 ? '+' : ''}{effect.delta.count} 笔</span>
                </div>
                <div className="s4-secondary">
                  下发前 {effect.windowDays} 天窗口 {effect.before.amount}（{effect.before.count} 笔） → 下发后 {effect.after.amount}（{effect.after.count} 笔）
                </div>
                <div className="s28-fu-foot">
                  <span className="s4-caption">{effect.issuedDate} · {effect.department} · {effect.caveat}</span>
                  {effect.evidenceRef ? (
                    <button type="button" className="s4-link" onClick={() => onEvidence(effect.evidenceRef as AdvisorEvidenceRef)}>
                      {effect.evidenceRef.label} ›
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="s28-footnote">
        <ArrowRight size={12} /> 效果对照基于确定性 BigInt 前后快照差值，仅作观察记录，不构成因果归因；全程不自动外发企微/飞书。
      </div>
    </section>
  );
}

export type { AskErrorState };
