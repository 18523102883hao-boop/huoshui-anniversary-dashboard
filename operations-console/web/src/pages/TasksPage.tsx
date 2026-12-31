import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AlertTriangle, Calendar, Check, CheckCircle2, CheckSquare, Clock, FileCheck2, FileText,
  Inbox, Loader2, Lock, Pencil, Plus, RefreshCw, RotateCcw, Send, Trash2, User, Users, XCircle
} from 'lucide-react';
import { PageHeader } from '../components/AppLayout';
import { MeetingNotesSection } from '../components/MeetingNotes';
import { ModalDialog } from '../components/ModalDialog';
import { SegmentedControl } from '../components/SegmentedControl';
import { EmptyState, SkeletonRows } from '../components/Skeleton';
import { useToast } from '../components/Toast';
import { useAuth } from '../context/AuthContext';
import { ApiError, tasksApi } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type {
  DirectorTaskItem, DirectorTasksResponse, ManagerTaskItem, ManagerTasksResponse,
  MeetingNoteItem, MeetingVisibility,
  TaskAssignee, TaskSourceType, TaskStatus, TasksResponse, TaskVisibility
} from '../lib/types';

type DirectorFilter = 'all' | 'open' | 'overdue' | 'done' | 'private';
type ManagerFilter = 'my_open' | 'team' | 'pending_review' | 'done';
type TasksTopTab = 'tasks' | 'meetings';

const FOCUS_QUERY_VALUES = ['drafts', 'pending_review', 'open', 'overdue', 'done', 'my_open'];

/** P0-2：顶层「任务执行｜会议纪要」双 Tab；?focus=... 一律留在任务执行并滚动定位，?tab=meetings 直达会议纪要 */
function resolveInitialTasksTab(focus: string): TasksTopTab {
  if (FOCUS_QUERY_VALUES.includes(focus)) return 'tasks';
  return new URLSearchParams(window.location.search).get('tab') === 'meetings' ? 'meetings' : 'tasks';
}

const SOURCE_LABELS: Record<TaskSourceType, string> = {
  getnote: 'GetNote 会议',
  local_whisper: '本机转写',
  manual: '手动创建',
  chat: '对话提取'
};

const STATUS_META: Record<TaskStatus, { text: string; cls: string }> = {
  draft: { text: '待审草稿', cls: 'badge-info' },
  open: { text: '进行中', cls: 'badge-info' },
  pending_review: { text: '待验收', cls: 'badge-warning' },
  done: { text: '已完成', cls: 'badge-success' },
  canceled: { text: '已取消', cls: 'badge-neutral' },
  discarded: { text: '已丢弃', cls: 'badge-neutral' }
};

interface DraftGroup {
  key: string;
  title: string;
  sourceType: TaskSourceType;
  sourceNoteId: string | null;
  sourceTitle: string;
  items: DirectorTaskItem[];
}

function groupDraftsByMeeting(drafts: DirectorTaskItem[]): DraftGroup[] {
  const map = new Map<string, DraftGroup>();
  for (const item of drafts) {
    const key = item.sourceNoteId
      ? `note:${item.sourceNoteId}`
      : `title:${item.sourceTitle || '__manual__'}`;
    const existing = map.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      map.set(key, {
        key,
        title: item.sourceTitle || '手动草稿',
        sourceType: item.sourceType,
        sourceNoteId: item.sourceNoteId,
        sourceTitle: item.sourceTitle,
        items: [item]
      });
    }
  }
  return [...map.values()];
}

/** 任务盯办主页面：根据当前登录角色渲染「总监视角」或「经理视角」（含会议纪要与文稿整场全貌） */
export function TasksPage() {
  const { user } = useAuth();
  const toast = useToast();
  const [data, setData] = useState<TasksResponse | null>(null);
  const [meetings, setMeetings] = useState<MeetingNoteItem[]>([]);
  const [meetingError, setMeetingError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [togglingMeetingId, setTogglingMeetingId] = useState('');
  const [meetingConflicts, setMeetingConflicts] = useState<Record<string, string>>({});

  const load = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const [tasksResult, meetingsResult] = await Promise.allSettled([
        tasksApi.list(),
        tasksApi.meetings()
      ]);
      if (tasksResult.status === 'fulfilled') {
        setData(tasksResult.value);
        setError('');
      } else {
        setError(tasksResult.reason instanceof ApiError ? tasksResult.reason.message : '任务盯办数据加载失败');
      }
      if (meetingsResult.status === 'fulfilled') {
        setMeetings(meetingsResult.value.meetings || []);
        setMeetingError('');
      } else {
        setMeetingError(meetingsResult.reason instanceof ApiError ? meetingsResult.reason.message : '会议纪要加载失败，请稍后重试');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(false); }, [load]);

  const handleToggleMeetingVisibility = useCallback(async (meeting: MeetingNoteItem, next: MeetingVisibility) => {
    setTogglingMeetingId(meeting.noteId);
    setMeetingConflicts((prev) => {
      if (!(meeting.noteId in prev)) return prev;
      const copy = { ...prev };
      delete copy[meeting.noteId];
      return copy;
    });
    const displayedVersion = String(meeting.version || meeting.contentHash || '');
    try {
      await tasksApi.setMeetingVisibility(meeting.noteId, next, displayedVersion);
      toast(next === 'team' ? '已向经理公开该场会议（纪要、章节、逐字稿与白板图同步生效）' : '已撤回为仅总监可见', 'success');
      await load(true);
    } catch (requestError) {
      if (requestError instanceof ApiError && (requestError.status === 409 || requestError.code === 'CONFLICT')) {
        // 总监查看的版本已过期：仅提示并刷新到最新版本供重新查看确认，绝不自动重试公开
        const message = requestError.message || '会议内容已更新，请重新查看最新版本后再确认公开';
        setMeetingConflicts((prev) => ({ ...prev, [meeting.noteId]: message }));
        toast(message, 'error');
        await load(true);
        return;
      }
      toast(requestError instanceof ApiError ? requestError.message : '切换会议公开范围失败，请稍后重试', 'error');
    } finally {
      setTogglingMeetingId('');
    }
  }, [load, toast]);

  if (loading && !data) {
    return (
      <div className="tasks-page">
        <PageHeader title="任务盯办" subtitle="正在加载任务与会议纪要数据…" />
        <div className="card"><SkeletonRows rows={6} /></div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="tasks-page">
        <PageHeader
          title="任务盯办"
          actions={
            <button type="button" className="btn btn-secondary" onClick={() => void load(false)}>
              <RefreshCw size={15} />重试
            </button>
          }
        />
        <div className="card">
          <div className="field-error">{error}</div>
        </div>
      </div>
    );
  }

  const focus = new URLSearchParams(window.location.search).get('focus') || '';
  const initialTab = resolveInitialTasksTab(focus);
  if (user?.role === 'admin' && data?.role === 'admin') {
    return (
      <DirectorTasksView
        data={data}
        meetings={meetings}
        meetingError={meetingError}
        refreshing={refreshing}
        onRefresh={() => void load(true)}
        onToggleMeetingVisibility={(meeting, next) => void handleToggleMeetingVisibility(meeting, next)}
        togglingMeetingId={togglingMeetingId}
        meetingConflicts={meetingConflicts}
        onDismissMeetingConflict={(noteId) => setMeetingConflicts((prev) => {
          const copy = { ...prev };
          delete copy[noteId];
          return copy;
        })}
        focus={focus}
        initialTab={initialTab}
      />
    );
  }
  if (data?.role === 'manager') {
    return (
      <ManagerTasksView
        data={data}
        meetings={meetings}
        meetingError={meetingError}
        refreshing={refreshing}
        onRefresh={() => void load(true)}
        focus={focus}
        initialTab={initialTab}
      />
    );
  }
  return null;
}

/* ============================================================================
 * 总监视角
 * ============================================================================ */
function DirectorTasksView({
  data,
  meetings,
  meetingError,
  refreshing,
  onRefresh,
  onToggleMeetingVisibility,
  togglingMeetingId,
  meetingConflicts,
  onDismissMeetingConflict,
  focus = '',
  initialTab = 'tasks'
}: {
  data: DirectorTasksResponse;
  meetings: MeetingNoteItem[];
  meetingError: string;
  refreshing: boolean;
  onRefresh: () => void;
  onToggleMeetingVisibility: (meeting: MeetingNoteItem, next: MeetingVisibility) => void;
  togglingMeetingId: string;
  meetingConflicts: Record<string, string>;
  onDismissMeetingConflict: (noteId: string) => void;
  focus?: string;
  initialTab?: TasksTopTab;
}) {
  const toast = useToast();
  const [tab, setTab] = useState<TasksTopTab>(initialTab);
  const [filter, setFilter] = useState<DirectorFilter>(() => (focus === 'overdue' ? 'overdue' : focus === 'done' ? 'done' : 'all'));
  const [meetingFilter, setMeetingFilter] = useState<'all' | 'team' | 'director_only'>('all');
  const [pendingScrollSelector, setPendingScrollSelector] = useState('');
  const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!focus) return undefined;
    const selector = focus === 'drafts'
      ? '[aria-label="待下发草稿区"]'
      : focus === 'pending_review'
        ? '[aria-label="待我验收区"]'
        : focus === 'open' || focus === 'overdue' || focus === 'done'
          ? '[aria-label="全部任务列表"]'
          : '';
    if (!selector) return undefined;
    const timer = window.setTimeout(() => {
      document.querySelector(selector)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [focus]);
  // P0-2：KPI 卡片点击后切回「任务执行」Tab 并滚动到对应区块（等待筛选与 DOM 更新后定位）
  useEffect(() => {
    if (tab !== 'tasks' || !pendingScrollSelector) return undefined;
    const timer = window.setTimeout(() => {
      const target = document.querySelector(pendingScrollSelector) || document.querySelector('[aria-label="全部任务列表"]');
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setPendingScrollSelector('');
    }, 140);
    return () => window.clearTimeout(timer);
  }, [tab, pendingScrollSelector, filter]);
  const [busyId, setBusyId] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [draftTarget, setDraftTarget] = useState<DirectorTaskItem | null>(null);
  const [editTarget, setEditTarget] = useState<DirectorTaskItem | null>(null);
  const [rejectTarget, setRejectTarget] = useState<DirectorTaskItem | null>(null);
  const [discardGroupTarget, setDiscardGroupTarget] = useState<DraftGroup | null>(null);

  const draftTasks = useMemo(() => data.tasks.filter((t) => t.status === 'draft'), [data.tasks]);
  const draftGroups = useMemo(() => groupDraftsByMeeting(draftTasks), [draftTasks]);
  const pendingReviewTasks = useMemo(() => data.tasks.filter((t) => t.status === 'pending_review'), [data.tasks]);
  const nonDraftTasks = useMemo(() => data.tasks.filter((t) => t.status !== 'draft'), [data.tasks]);

  const filteredTasks = useMemo(() => {
    switch (filter) {
      case 'open':
        return nonDraftTasks.filter((t) => t.status === 'open');
      case 'overdue':
        return nonDraftTasks.filter((t) => t.isOverdue);
      case 'done':
        return nonDraftTasks.filter((t) => t.status === 'done');
      case 'private':
        return nonDraftTasks.filter((t) => t.visibility === 'director_only');
      default:
        return nonDraftTasks;
    }
  }, [nonDraftTasks, filter]);

  const filterItems = useMemo(() => ([
    { value: 'all' as const, label: '全部', count: nonDraftTasks.length },
    { value: 'open' as const, label: '进行中', count: nonDraftTasks.filter((t) => t.status === 'open').length },
    { value: 'overdue' as const, label: '已逾期', count: nonDraftTasks.filter((t) => t.isOverdue).length },
    { value: 'done' as const, label: '已完成', count: nonDraftTasks.filter((t) => t.status === 'done').length },
    { value: 'private' as const, label: '仅我可见', count: nonDraftTasks.filter((t) => t.visibility === 'director_only').length }
  ]), [nonDraftTasks]);

  const executeCount = data.counts.draft + data.counts.open + data.counts.pendingReview;
  const backlogMode = draftTasks.length > 10;

  function goToTasksSection(selector: string, nextFilter?: DirectorFilter) {
    setTab('tasks');
    if (nextFilter) setFilter(nextFilter);
    setPendingScrollSelector(selector);
  }

  async function runAction(key: string, fn: () => Promise<unknown>, successMessage: string) {
    setBusyId(key);
    try {
      await fn();
      toast(successMessage, 'success');
      onRefresh();
    } catch (requestError) {
      toast(requestError instanceof ApiError ? requestError.message : '操作失败，请重试', 'error');
    } finally {
      setBusyId('');
    }
  }

  return (
    <div className="tasks-page">
      <PageHeader
        title="任务盯办"
        subtitle="审定会议待办草稿、按人拆单下发、核验经理成果与闭环进度"
        actions={
          <>
            <button type="button" className="btn btn-secondary" onClick={onRefresh} disabled={refreshing}>
              <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />刷新
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              <Plus size={16} />新建任务
            </button>
          </>
        }
      />

      {/* P0-2：顶层「任务执行｜会议纪要」双 Tab，默认任务执行 */}
      <div className="tasks-view-tabs" role="tablist" aria-label="任务盯办视图切换" data-testid="tasks-view-tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`tasks-view-tab${tab === 'tasks' ? ' is-active' : ''}`}
          data-testid="tasks-tab-execute"
          onClick={() => setTab('tasks')}
        >
          <CheckSquare size={15} />
          <span>任务执行</span>
          <span className="tasks-view-tab-count tabular" data-testid="tasks-tab-execute-count">{executeCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'meetings'}
          className={`tasks-view-tab${tab === 'meetings' ? ' is-active' : ''}`}
          data-testid="tasks-tab-meetings"
          onClick={() => setTab('meetings')}
        >
          <FileText size={15} />
          <span>会议纪要</span>
          <span className="tasks-view-tab-count tabular" data-testid="tasks-tab-meetings-count">{meetings.length}</span>
        </button>
      </div>

      {tab === 'tasks' ? (
      <>
      {/* 总监 4 张 KPI 卡片（可点击联动） */}
      <section className="tasks-kpi-grid tasks-kpi-grid-4" aria-label="任务核心指标">
        <KpiCard
          label="待审草稿"
          value={data.counts.draft}
          icon={<Inbox size={15} />}
          tone={data.counts.staleDraft48h > 0 ? 'warning' : 'info'}
          sub={data.counts.staleDraft48h > 0 ? `${data.counts.staleDraft48h} 条超 48h 未处理` : '经审定后才会下发'}
          testId="kpi-draft"
          onClick={() => goToTasksSection('[aria-label="待下发草稿区"]', 'all')}
        />
        <KpiCard
          label="已逾期"
          value={data.counts.overdue}
          icon={<AlertTriangle size={15} />}
          tone={data.counts.overdue > 0 ? 'danger' : undefined}
          sub={data.counts.overdue > 0 ? '需优先跟进督办' : '当前无逾期事项'}
          testId="kpi-overdue"
          onClick={() => goToTasksSection('[aria-label="全部任务列表"]', 'overdue')}
        />
        <KpiCard
          label="待我验收"
          value={data.counts.pendingReview}
          icon={<FileCheck2 size={15} />}
          tone={data.counts.pendingReview > 0 ? 'warning' : undefined}
          sub={data.counts.pendingReview > 0 ? '已提交凭据待核验' : '暂无待核验任务'}
          testId="kpi-pending-review"
          onClick={() => goToTasksSection(pendingReviewTasks.length > 0 ? '[aria-label="待我验收区"]' : '[aria-label="全部任务列表"]')}
        />
        <KpiCard
          label="进行中"
          value={data.counts.open}
          icon={<CheckSquare size={15} />}
          sub={`近 7 天已闭环 ${data.counts.done7d} 项`}
          testId="kpi-open"
          onClick={() => goToTasksSection('[aria-label="全部任务列表"]', 'open')}
        />
      </section>

      {/* 待我验收区：单列置顶 */}
      {pendingReviewTasks.length > 0 ? (
        <section className="card tasks-section tasks-review-panel" aria-label="待我验收区">
          <div className="tasks-section-header">
            <div className="tasks-section-title">
              <FileCheck2 size={18} style={{ color: 'var(--brand-gold)' }} />
              <h2 className="h2">待我验收</h2>
              <span className="badge badge-warning tabular">{pendingReviewTasks.length} 项待核验</span>
            </div>
            <span className="caption">核验经理提交的成果与凭据后，可确认关闭或退回重做（退回保留原截止日）</span>
          </div>

          <div className="tasks-list">
            {pendingReviewTasks.map((task) => (
              <article key={task.id} className="tasks-item-card" data-testid="review-task-card">
                <div className="tasks-item-top">
                  <div className="tasks-item-main">
                    <div className="tasks-item-title-row">
                      <span className="badge badge-warning">待验收</span>
                      <h3 className="tasks-item-title">{task.title}</h3>
                    </div>
                    {task.detail ? <p className="tasks-item-detail">{task.detail}</p> : null}
                    <div className="tasks-meta-row">
                      <span className="tasks-meta-item"><User size={13} />{task.assigneeName || '未指定'}</span>
                      <span className="tasks-meta-item"><Calendar size={13} />截止 {task.dueDate || '未设'}</span>
                      {task.submittedAt ? (
                        <span className="tasks-meta-item"><Clock size={13} />提交于 {formatDateTime(task.submittedAt)}</span>
                      ) : null}
                    </div>
                  </div>
                </div>

                <div className="tasks-proof-box">
                  <div className="tasks-proof-cell">
                    <div className="tasks-proof-label">成果说明</div>
                    <div className="tasks-proof-text">{task.submitNote}</div>
                  </div>
                  <div className="tasks-proof-cell">
                    <div className="tasks-proof-label">可核查凭据</div>
                    <div className="tasks-proof-text">{task.evidence}</div>
                  </div>
                </div>

                <div className="tasks-review-actions">
                  <button
                    type="button"
                    className="btn btn-primary tasks-btn-sm"
                    disabled={busyId === task.id}
                    onClick={() => void runAction(
                      task.id,
                      () => tasksApi.review(task.id, { decision: 'approve', reviewNote: '' }),
                      '已确认验收并关闭任务'
                    )}
                  >
                    {busyId === task.id ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />}
                    确认关闭
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger-ghost tasks-btn-sm"
                    disabled={busyId === task.id}
                    onClick={() => setRejectTarget(task)}
                  >
                    <RotateCcw size={14} />退回重做
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {/* 待下发草稿箱：按来源会议分组 */}
      <section className="card tasks-section" aria-label="待下发草稿区">
        <div className="tasks-section-header">
          <div className="tasks-section-title">
            <Inbox size={18} style={{ color: 'var(--accent-blue)' }} />
            <h2 className="h2">待下发草稿箱</h2>
            <span className="badge badge-info tabular">{draftTasks.length} 条草稿</span>
          </div>
          <span className="caption">支持按整场会议一键下发 / 整场丢弃，或单条拆分为多位经理各自独立跟进</span>
        </div>

        {draftGroups.length === 0 ? (
          <EmptyState
            icon={<Inbox size={22} />}
            title="草稿箱已清空"
            description="GetNote 会议纪要与本机转写提取的待办会自动汇入此处，等待您审核后下发。"
          />
        ) : (
          <div className="tasks-list">
            {draftGroups.map((group, groupIndex) => {
              const allAssigned = group.items.every((item) => Boolean(item.assigneeUserId));
              const assignedNames = [...new Set(group.items.map((item) => item.assigneeName).filter(Boolean))];
              const groupBusy = busyId === `group:${group.key}`;
              // P0-2：积压草稿（>10 条）仅默认展开前 2 场会议分组，其余默认折叠；小规模保持全部展开
              const expanded = groupOverrides[group.key] ?? (!backlogMode || groupIndex < 2);
              return (
                <div key={group.key} className={`tasks-draft-group${expanded ? '' : ' is-collapsed'}`} data-testid="draft-meeting-group" data-expanded={expanded ? 'true' : 'false'}>
                  <div className="tasks-draft-group-head">
                    <div className="tasks-draft-group-title">
                      <span className="badge badge-info">{SOURCE_LABELS[group.sourceType]}</span>
                      <strong style={{ fontSize: 14.5, color: 'var(--text-primary)' }}>{group.title}</strong>
                      <span className="caption tabular">共 {group.items.length} 条</span>
                      <span className="caption">
                        接收范围：{assignedNames.length ? assignedNames.join('、') : '待指定责任人'}
                      </span>
                    </div>
                    <div className="tasks-actions-row">
                      {backlogMode ? (
                        <button
                          type="button"
                          className="btn btn-secondary tasks-btn-sm"
                          data-testid="draft-group-toggle"
                          aria-expanded={expanded}
                          onClick={() => setGroupOverrides((prev) => ({ ...prev, [group.key]: !expanded }))}
                        >
                          {expanded ? '收起' : '展开'}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-soft tasks-btn-sm"
                        disabled={!allAssigned || groupBusy}
                        title={allAssigned ? '一键下发本场会议的全部草稿' : '请先为本场会议每条草稿指定责任人'}
                        onClick={() => void runAction(
                          `group:${group.key}`,
                          () => tasksApi.batch({ action: 'publish', ids: group.items.map((i) => i.id) }),
                          `已一键下发 ${group.items.length} 条任务`
                        )}
                      >
                        {groupBusy ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
                        一键全部下发
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger-ghost tasks-btn-sm"
                        disabled={groupBusy}
                        onClick={() => setDiscardGroupTarget(group)}
                      >
                        <Trash2 size={14} />整场丢弃
                      </button>
                    </div>
                  </div>

                  {expanded ? (
                  <div className="tasks-list">
                    {group.items.map((draft) => (
                      <article key={draft.id} className="tasks-item-card" data-testid="draft-task-card">
                        <div className="tasks-item-top">
                          <div className="tasks-item-main">
                            <div className="tasks-item-title-row">
                              <h3 className="tasks-item-title">{draft.title}</h3>
                              {draft.visibility === 'director_only' ? (
                                <span className="badge badge-neutral"><Lock size={11} />仅总监可见</span>
                              ) : null}
                              {draft.draftAgeHours !== null && draft.draftAgeHours >= 48 ? (
                                <span className="badge badge-warning">积压 {Math.floor(draft.draftAgeHours)}h</span>
                              ) : null}
                            </div>
                            {draft.detail ? <p className="tasks-item-detail">{draft.detail}</p> : null}
                            <div className="tasks-meta-row">
                              <span className="tasks-meta-item">
                                <User size={13} />
                                {draft.assigneeName ? draft.assigneeName : <span style={{ color: 'var(--status-warning)' }}>待指定责任人</span>}
                              </span>
                              <span className="tasks-meta-item">
                                <Calendar size={13} />截止 {draft.dueDate || '未设'}
                              </span>
                            </div>
                          </div>

                          <div className="tasks-actions-row">
                            <button
                              type="button"
                              className="btn btn-soft tasks-btn-sm"
                              disabled={busyId === draft.id}
                              onClick={() => setDraftTarget(draft)}
                            >
                              <Pencil size={13} />编辑 / 拆单
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary tasks-btn-sm"
                              disabled={busyId === draft.id}
                              onClick={() => {
                                if (!draft.assigneeUserId) {
                                  setDraftTarget(draft);
                                  return;
                                }
                                void runAction(
                                  draft.id,
                                  () => tasksApi.patch(draft.id, { action: 'publish' }),
                                  '草稿已下发'
                                );
                              }}
                            >
                              <Send size={13} />下发
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger-ghost tasks-btn-sm"
                              disabled={busyId === draft.id}
                              onClick={() => void runAction(
                                draft.id,
                                () => tasksApi.patch(draft.id, { action: 'discard_draft' }),
                                '已丢弃该条草稿'
                              )}
                            >
                              <Trash2 size={13} />丢弃
                            </button>
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 全部任务列表与筛选 */}
      <section className="card tasks-section" aria-label="全部任务列表">
        <div className="tasks-section-header">
          <div className="tasks-section-title">
            <CheckSquare size={18} style={{ color: 'var(--accent-blue)' }} />
            <h2 className="h2">全部任务</h2>
          </div>
          <SegmentedControl items={filterItems} value={filter} onChange={setFilter} ariaLabel="筛选任务状态" />
        </div>

        {filteredTasks.length === 0 ? (
          <EmptyState
            icon={<CheckSquare size={22} />}
            title="该筛选下暂无任务"
            description="可以切换上方筛选条件，或点击右上角「新建任务」直接下发。"
          />
        ) : (
          <div className="tasks-list">
            {filteredTasks.map((task) => {
              const statusMeta = STATUS_META[task.status];
              return (
                <article
                  key={task.id}
                  className={`tasks-item-card${task.isOverdue ? ' is-overdue' : ''}`}
                  data-testid="director-task-card"
                >
                  <div className="tasks-item-top">
                    <div className="tasks-item-main">
                      <div className="tasks-item-title-row">
                        <span className={`badge ${statusMeta.cls}`}>{statusMeta.text}</span>
                        {task.isOverdue ? <span className="badge badge-danger">已逾期</span> : null}
                        {task.visibility === 'director_only' ? (
                          <span className="badge badge-neutral"><Lock size={11} />仅总监可见</span>
                        ) : null}
                        {task.batchKey ? (
                          <span className="badge badge-info"><Users size={11} />多人拆单</span>
                        ) : null}
                        <h3 className="tasks-item-title">{task.title}</h3>
                      </div>
                      {task.detail ? <p className="tasks-item-detail">{task.detail}</p> : null}
                      <div className="tasks-meta-row">
                        <span className="tasks-meta-item"><User size={13} />{task.assigneeName || '未指定'}</span>
                        <span className="tasks-meta-item"><Calendar size={13} />截止 {task.dueDate || '未设'}</span>
                        {task.sourceTitle ? (
                          <span className="tasks-meta-item">来源：{task.sourceTitle}</span>
                        ) : null}
                        {task.closedAt ? (
                          <span className="tasks-meta-item">闭环于 {formatDateTime(task.closedAt)}</span>
                        ) : null}
                      </div>
                    </div>

                    <div className="tasks-actions-row">
                      {task.status === 'open' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary tasks-btn-sm"
                            disabled={busyId === task.id}
                            onClick={() => setEditTarget(task)}
                          >
                            <Pencil size={13} />编辑
                          </button>
                          <button
                            type="button"
                            className="btn btn-soft tasks-btn-sm"
                            disabled={busyId === task.id}
                            onClick={() => void runAction(
                              task.id,
                              () => tasksApi.patch(task.id, { action: 'close' }),
                              '任务已直接关闭'
                            )}
                          >
                            <CheckCircle2 size={13} />关闭
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-ghost tasks-btn-sm"
                            disabled={busyId === task.id}
                            onClick={() => void runAction(
                              task.id,
                              () => tasksApi.patch(task.id, { action: 'cancel' }),
                              '任务已取消'
                            )}
                          >
                            <XCircle size={13} />取消
                          </button>
                        </>
                      ) : null}

                      {task.status === 'pending_review' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary tasks-btn-sm"
                            disabled={busyId === task.id}
                            onClick={() => void runAction(
                              task.id,
                              () => tasksApi.review(task.id, { decision: 'approve', reviewNote: '' }),
                              '已确认验收并关闭任务'
                            )}
                          >
                            <CheckCircle2 size={13} />确认关闭
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-ghost tasks-btn-sm"
                            disabled={busyId === task.id}
                            onClick={() => setRejectTarget(task)}
                          >
                            <RotateCcw size={13} />退回重做
                          </button>
                        </>
                      ) : null}

                      {task.status === 'done' || task.status === 'canceled' ? (
                        <button
                          type="button"
                          className="btn btn-secondary tasks-btn-sm"
                          disabled={busyId === task.id}
                          onClick={() => void runAction(
                            task.id,
                            () => tasksApi.patch(task.id, { action: 'reopen' }),
                            '任务已重新打开'
                          )}
                        >
                          <RotateCcw size={13} />重开
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {task.reviewNote && task.status === 'open' ? (
                    <div className="tasks-reject-banner">
                      <AlertTriangle size={15} style={{ flex: 'none', marginTop: 2 }} />
                      <span>上次退回重做原因：{task.reviewNote}</span>
                    </div>
                  ) : null}

                  {(task.status === 'pending_review' || task.status === 'done') && (task.submitNote || task.evidence) ? (
                    <div className="tasks-proof-box">
                      <div className="tasks-proof-cell">
                        <div className="tasks-proof-label">成果说明</div>
                        <div className="tasks-proof-text">{task.submitNote || '—'}</div>
                      </div>
                      <div className="tasks-proof-cell">
                        <div className="tasks-proof-label">可核查凭据</div>
                        <div className="tasks-proof-text">{task.evidence || '—'}</div>
                      </div>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </section>
      </>
      ) : (
      /* 会议纪要与文稿：所有新同步默认仅总监可见，分类仅作提示；总监逐场公开/撤回覆盖纪要、章节、逐字稿与白板图 */
      <MeetingNotesSection
        mode="director"
        meetings={meetings}
        filter={meetingFilter}
        onFilterChange={setMeetingFilter}
        onToggleVisibility={onToggleMeetingVisibility}
        togglingNoteId={togglingMeetingId}
        conflictByNoteId={meetingConflicts}
        onDismissConflict={onDismissMeetingConflict}
        error={meetingError}
        renderLinked={(meeting) => {
          const linked = data.tasks.filter((task) => task.sourceNoteId === meeting.noteId);
          return (
            <div className="meeting-linked-tasks" data-testid="meeting-linked-tasks">
              <div className="meeting-subblock-title">本场关联任务草稿与下发（{linked.length}）</div>
              {linked.length === 0 ? (
                <div className="caption">本场暂无关联任务草稿。</div>
              ) : (
                <div className="meeting-linked-list">
                  {linked.map((task) => (
                    <div key={task.id} className="meeting-linked-item" data-testid="meeting-linked-task-card">
                      <span className={`badge ${STATUS_META[task.status].cls}`}>{STATUS_META[task.status].text}</span>
                      <span className="meeting-linked-title">{task.title}</span>
                      <span className="caption">{task.assigneeName || '待指定责任人'}</span>
                      {task.status === 'draft' ? (
                        <button type="button" className="btn btn-soft tasks-btn-sm" onClick={() => setDraftTarget(task)}>
                          <Pencil size={13} />审定 / 拆单
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        }}
      />
      )}

      {/* 新建任务弹窗 */}
      <TaskFormModal
        open={createOpen}
        mode="create"
        assignees={data.assignees}
        onClose={() => setCreateOpen(false)}
        onDone={() => {
          setCreateOpen(false);
          onRefresh();
        }}
      />

      {/* 编辑 / 拆单下发草稿弹窗 */}
      <TaskFormModal
        open={Boolean(draftTarget)}
        mode="publish_draft"
        task={draftTarget}
        assignees={data.assignees}
        onClose={() => setDraftTarget(null)}
        onDone={() => {
          setDraftTarget(null);
          onRefresh();
        }}
      />

      {/* 编辑进行中任务弹窗 */}
      <TaskFormModal
        open={Boolean(editTarget)}
        mode="edit"
        task={editTarget}
        assignees={data.assignees}
        onClose={() => setEditTarget(null)}
        onDone={() => {
          setEditTarget(null);
          onRefresh();
        }}
      />

      {/* 退回重做弹窗 */}
      <RejectTaskModal
        task={rejectTarget}
        onClose={() => setRejectTarget(null)}
        onDone={() => {
          setRejectTarget(null);
          onRefresh();
        }}
      />

      {/* 整场丢弃确认弹窗 */}
      <ModalDialog
        open={Boolean(discardGroupTarget)}
        title="整场丢弃会议草稿"
        description={discardGroupTarget
          ? `确认丢弃「${discardGroupTarget.title}」下的全部 ${discardGroupTarget.items.length} 条未下发草稿？适用于外部或私人会议摘录，丢弃后不会下发给任何经理。`
          : undefined}
        onClose={() => setDiscardGroupTarget(null)}
        width={440}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setDiscardGroupTarget(null)}>取消</button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={Boolean(busyId)}
              onClick={() => {
                if (!discardGroupTarget) return;
                const target = discardGroupTarget;
                setDiscardGroupTarget(null);
                void runAction(
                  `group:${target.key}`,
                  () => tasksApi.batch({
                    action: 'discard_meeting',
                    ...(target.sourceNoteId ? { sourceNoteId: target.sourceNoteId } : { sourceTitle: target.sourceTitle })
                  }),
                  `已整场丢弃 ${target.items.length} 条草稿`
                );
              }}
            >
              <Trash2 size={15} />确认整场丢弃
            </button>
          </>
        }
      />
    </div>
  );
}

/* ============================================================================
 * 经理视角（零草稿、零私密、零建单/删改/验收按钮；他人任务硬脱敏）
 * ============================================================================ */
function ManagerTasksView({
  data,
  meetings,
  meetingError,
  refreshing,
  onRefresh,
  focus = '',
  initialTab = 'tasks'
}: {
  data: ManagerTasksResponse;
  meetings: MeetingNoteItem[];
  meetingError: string;
  refreshing: boolean;
  onRefresh: () => void;
  focus?: string;
  initialTab?: TasksTopTab;
}) {
  const { user } = useAuth();
  const [tab, setTab] = useState<TasksTopTab>(initialTab);
  const [filter, setFilter] = useState<ManagerFilter>(() => (
    ['my_open', 'team', 'pending_review', 'done'].includes(focus) ? focus as ManagerFilter : 'my_open'
  ));
  const [pendingScrollSelector, setPendingScrollSelector] = useState('');
  const [pendingMeetingScroll, setPendingMeetingScroll] = useState<string | null>(null);
  const [submitTarget, setSubmitTarget] = useState<ManagerTaskItem | null>(null);
  const isMarketingViewer = user?.role === 'marketing';

  // P0-2：?focus=... 自动留在任务执行 Tab 并滚动定位到任务列表
  useEffect(() => {
    if (!focus || tab !== 'tasks') return undefined;
    const timer = window.setTimeout(() => {
      document.querySelector('[aria-label="经理任务列表"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 140);
    return () => window.clearTimeout(timer);
  }, [focus, tab, filter]);

  // P0-2：KPI 卡片点击后切回任务执行 Tab 并滚动到对应区块
  useEffect(() => {
    if (tab !== 'tasks' || !pendingScrollSelector) return undefined;
    const timer = window.setTimeout(() => {
      const target = document.querySelector(pendingScrollSelector) || document.querySelector('[aria-label="经理任务列表"]');
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setPendingScrollSelector('');
    }, 140);
    return () => window.clearTimeout(timer);
  }, [tab, pendingScrollSelector, filter]);

  // P0-2：点击「查看来源会议纪要」先切到会议纪要 Tab，待 DOM 渲染后再定位到对应会议卡片
  useEffect(() => {
    if (tab !== 'meetings' || !pendingMeetingScroll) return undefined;
    const noteId = pendingMeetingScroll;
    const timer = window.setTimeout(() => {
      document.getElementById(`meeting-${noteId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setPendingMeetingScroll(null);
    }, 160);
    return () => window.clearTimeout(timer);
  }, [tab, pendingMeetingScroll]);

  const executeCount = data.counts.myOpen + data.counts.myPendingReview;

  function goToManagerSection(selector: string, nextFilter: ManagerFilter) {
    setTab('tasks');
    setFilter(nextFilter);
    setPendingScrollSelector(selector);
  }

  function jumpToMeeting(noteId: string | null | undefined) {
    if (!noteId) return;
    setPendingMeetingScroll(noteId);
    setTab('meetings');
  }

  const filterItems = useMemo(() => ([
    { value: 'my_open' as const, label: '我的待办', count: data.tasks.filter((t) => t.isMine && t.status === 'open').length },
    { value: 'team' as const, label: '团队公开协作', count: data.tasks.filter((t) => t.status === 'open' || t.status === 'pending_review').length },
    { value: 'pending_review' as const, label: '待验收', count: data.tasks.filter((t) => t.status === 'pending_review').length },
    { value: 'done' as const, label: '已完成', count: data.tasks.filter((t) => t.status === 'done').length }
  ]), [data.tasks]);

  const filteredTasks = useMemo(() => {
    switch (filter) {
      case 'my_open':
        return data.tasks.filter((t) => t.isMine && t.status === 'open');
      case 'team':
        return data.tasks.filter((t) => t.status === 'open' || t.status === 'pending_review');
      case 'pending_review':
        return data.tasks.filter((t) => t.status === 'pending_review');
      case 'done':
        return data.tasks.filter((t) => t.status === 'done');
      default:
        return data.tasks;
    }
  }, [data.tasks, filter]);

  return (
    <div className="tasks-page">
      <PageHeader
        title="任务盯办"
        subtitle={isMarketingViewer
          ? '查看总监已公开的整场会议纪要与文稿，推进指派给我的重点事项并提交可核查成果'
          : '查看总监已公开的每日会议纪要与文稿，推进指派给我的重点事项并提交可核查成果'}
        actions={
          <button type="button" className="btn btn-secondary" onClick={onRefresh} disabled={refreshing}>
            <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />刷新
          </button>
        }
      />

      {/* P0-2：顶层「任务执行｜会议纪要」双 Tab，默认任务执行（我的待办置顶） */}
      <div className="tasks-view-tabs" role="tablist" aria-label="任务盯办视图切换" data-testid="tasks-view-tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`tasks-view-tab${tab === 'tasks' ? ' is-active' : ''}`}
          data-testid="tasks-tab-execute"
          onClick={() => setTab('tasks')}
        >
          <CheckSquare size={15} />
          <span>任务执行</span>
          <span className="tasks-view-tab-count tabular" data-testid="tasks-tab-execute-count">{executeCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'meetings'}
          className={`tasks-view-tab${tab === 'meetings' ? ' is-active' : ''}`}
          data-testid="tasks-tab-meetings"
          onClick={() => setTab('meetings')}
        >
          <FileText size={15} />
          <span>会议纪要</span>
          <span className="tasks-view-tab-count tabular" data-testid="tasks-tab-meetings-count">{meetings.length}</span>
        </button>
      </div>

      {tab === 'tasks' ? (
      <>
      {/* 经理 3 张 KPI 卡片（可点击联动） */}
      <section className="tasks-kpi-grid tasks-kpi-grid-3" aria-label="我的任务指标">
        <KpiCard
          label="我的逾期"
          value={data.counts.myOverdue}
          icon={<AlertTriangle size={15} />}
          tone={data.counts.myOverdue > 0 ? 'danger' : undefined}
          testId="kpi-my-overdue"
          onClick={() => goToManagerSection(
            data.tasks.some((task) => task.isMine && task.status === 'open' && task.isOverdue) ? '[data-testid="manager-my-task-card"].is-overdue' : '[aria-label="经理任务列表"]',
            'my_open'
          )}
        />
        <KpiCard
          label="我的待办"
          value={data.counts.myOpen}
          icon={<CheckSquare size={15} />}
          tone="info"
          testId="kpi-my-open"
          onClick={() => goToManagerSection('[aria-label="经理任务列表"]', 'my_open')}
        />
        <KpiCard
          label="待总监验收"
          value={data.counts.myPendingReview}
          icon={<FileCheck2 size={15} />}
          tone={data.counts.myPendingReview > 0 ? 'warning' : undefined}
          testId="kpi-my-pending-review"
          onClick={() => goToManagerSection('[aria-label="经理任务列表"]', 'pending_review')}
        />
      </section>

      {/* 任务列表 */}

      <section className="card tasks-section" aria-label="经理任务列表">
        <div className="tasks-section-header">
          <SegmentedControl items={filterItems} value={filter} onChange={setFilter} ariaLabel="切换经理任务视图" />
        </div>

        {filteredTasks.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 size={22} />}
            title="当前视图下暂无任务"
            description={filter === 'my_open' ? '您的待办已全部提交或完成，可切换到「团队公开协作」查看公开协同事项。' : '暂无对应状态的公开任务。'}
          />
        ) : (
          <div className="tasks-list">
            {filteredTasks.map((task) => {
              const statusMeta = STATUS_META[task.status];
              return (
                <article
                  key={task.id}
                  className={`tasks-item-card${task.isMine ? ' is-mine' : ''}${task.isMine && task.isOverdue ? ' is-overdue' : ''}`}
                  data-testid={task.isMine ? 'manager-my-task-card' : 'manager-peer-task-card'}
                >
                  <div className="tasks-item-top">
                    <div className="tasks-item-main">
                      <div className="tasks-item-title-row">
                        {task.isMine ? <span className="badge badge-info">我的任务</span> : null}
                        <span className={`badge ${statusMeta.cls}`}>{statusMeta.text}</span>
                        {/* 仅本人任务展示逾期红标；他人任务绝不展示逾期红标 */}
                        {task.isMine && task.isOverdue ? <span className="badge badge-danger">已逾期</span> : null}
                        <h3 className="tasks-item-title">{task.title}</h3>
                      </div>
                      {task.detail ? <p className="tasks-item-detail">{task.detail}</p> : null}
                      <div className="tasks-meta-row">
                        <span className="tasks-meta-item"><User size={13} />负责人：{task.assigneeName || '—'}</span>
                        <span className="tasks-meta-item"><Calendar size={13} />截止 {task.dueDate || '未设'}</span>
                        {task.sourceNoteId && meetings.some((meeting) => meeting.noteId === task.sourceNoteId) ? (
                          <button
                            type="button"
                            className="btn btn-soft tasks-btn-sm meeting-jump-btn"
                            data-testid="task-jump-to-meeting"
                            onClick={() => jumpToMeeting(task.sourceNoteId)}
                          >
                            <FileText size={13} />查看来源会议纪要
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {task.isMine && task.status === 'open' ? (
                      <div className="tasks-actions-row">
                        <button
                          type="button"
                          className="btn btn-primary tasks-btn-sm"
                          onClick={() => setSubmitTarget(task)}
                        >
                          <Send size={14} />提交完成
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {/* 仅本人任务展示退回重做原因横幅 */}
                  {task.isMine && task.status === 'open' && task.reviewNote ? (
                    <div className="tasks-reject-banner" data-testid="manager-reject-banner">
                      <AlertTriangle size={15} style={{ flex: 'none', marginTop: 2 }} />
                      <span>总监退回重做：{task.reviewNote}</span>
                    </div>
                  ) : null}

                  {/* 仅本人任务展示已提交成果与凭据 */}
                  {task.isMine && (task.status === 'pending_review' || task.status === 'done') && (task.submitNote || task.evidence) ? (
                    <div className="tasks-proof-box">
                      <div className="tasks-proof-cell">
                        <div className="tasks-proof-label">我提交的成果说明</div>
                        <div className="tasks-proof-text">{task.submitNote}</div>
                      </div>
                      <div className="tasks-proof-cell">
                        <div className="tasks-proof-label">我提交的可核查凭据</div>
                        <div className="tasks-proof-text">{task.evidence}</div>
                      </div>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </section>
      </>
      ) : (
      /* 每日会议纪要与文稿：按会议时间倒序展示已公开（visibility='team'）的整场会议；不泄露任何草稿或 director_only */
      <MeetingNotesSection
        mode="manager"
        meetings={meetings}
        error={meetingError}
        renderLinked={(meeting) => {
          const mine = data.tasks.filter((task) => task.sourceNoteId === meeting.noteId && task.isMine);
          return (
            <div className="meeting-linked-tasks" data-testid="meeting-linked-tasks">
              <div className="meeting-subblock-title">本场下发给我的执行任务</div>
              {mine.length === 0 ? (
                <div className="caption meeting-no-task" data-testid="meeting-no-assigned-tasks">本场暂无下发给本人的专项任务</div>
              ) : (
                <div className="meeting-linked-list">
                  {mine.map((task) => (
                    <div key={task.id} className="meeting-linked-item" data-testid="meeting-my-task-card">
                      <span className={`badge ${STATUS_META[task.status].cls}`}>{STATUS_META[task.status].text}</span>
                      <span className="meeting-linked-title">{task.title}</span>
                      <span className="caption"><Calendar size={12} /> 截止 {task.dueDate || '未设'}</span>
                      {task.status === 'open' ? (
                        <button type="button" className="btn btn-primary tasks-btn-sm" onClick={() => setSubmitTarget(task)}>
                          <Send size={13} />提交完成
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        }}
      />
      )}

      <SubmitProofModal
        task={submitTarget}
        onClose={() => setSubmitTarget(null)}
        onDone={() => {
          setSubmitTarget(null);
          onRefresh();
        }}
      />
    </div>
  );
}

/* ============================================================================
 * 弹窗组件：新建 / 拆单下发草稿 / 编辑任务
 * ============================================================================ */
function TaskFormModal({
  open,
  mode,
  task,
  assignees,
  onClose,
  onDone
}: {
  open: boolean;
  mode: 'create' | 'publish_draft' | 'edit';
  task?: DirectorTaskItem | null;
  assignees: TaskAssignee[];
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [dueDate, setDueDate] = useState('');
  const [visibility, setVisibility] = useState<TaskVisibility>('team');
  const [submitting, setSubmitting] = useState(false);

  const allowMulti = mode === 'create' || mode === 'publish_draft';

  useEffect(() => {
    if (!open) return;
    if (task) {
      setTitle(task.title);
      setDetail(task.detail || '');
      setSelectedIds(task.assigneeUserId ? [task.assigneeUserId] : []);
      setDueDate(task.dueDate || '');
      setVisibility(task.visibility);
    } else {
      setTitle('');
      setDetail('');
      setSelectedIds([]);
      setDueDate('');
      setVisibility('team');
    }
  }, [open, task]);

  const assigneeById = useMemo(() => new Map(assignees.map((a) => [a.userId, a])), [assignees]);
  const hasRestrictedAssigneeSelected = selectedIds.some((id) => assigneeById.get(id)?.role !== 'admin');

  function toggleAssignee(userId: string) {
    const person = assigneeById.get(userId);
    if (!person) return;
    if (visibility === 'director_only' && person.role !== 'admin') return;
    if (!allowMulti) {
      setSelectedIds((prev) => (prev[0] === userId ? [] : [userId]));
      return;
    }
    setSelectedIds((prev) => (prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]));
  }

  function handleVisibilityChange(next: TaskVisibility) {
    setVisibility(next);
    if (next === 'director_only') {
      // 仅总监可见不可指派给经理或市场部负责人，自动移除并优先保留总监
      setSelectedIds((prev) => prev.filter((id) => assigneeById.get(id)?.role === 'admin'));
    }
  }

  const trimmedTitle = title.trim();
  const canPublish = trimmedTitle.length >= 1 && trimmedTitle.length <= 160 && selectedIds.length > 0 && !(visibility === 'director_only' && hasRestrictedAssigneeSelected);
  const canSaveDraft = trimmedTitle.length >= 1 && trimmedTitle.length <= 160 && selectedIds.length <= 1 && !(visibility === 'director_only' && hasRestrictedAssigneeSelected);

  async function handleSubmit(intent: 'open' | 'draft' | 'update') {
    setSubmitting(true);
    try {
      if (mode === 'create') {
        const res = await tasksApi.create({
          title: trimmedTitle,
          detail,
          assigneeUserIds: selectedIds,
          visibility,
          status: intent === 'draft' ? 'draft' : 'open',
          dueDate: dueDate || null,
          sourceType: 'manual'
        });
        if (intent === 'draft') {
          toast('已存为草稿', 'success');
        } else {
          toast(res.count > 1 ? `已拆分为 ${res.count} 条独立任务并下发` : '任务已下发', 'success');
        }
      } else if (mode === 'publish_draft' && task) {
        if (intent === 'draft') {
          await tasksApi.patch(task.id, {
            action: 'update',
            title: trimmedTitle,
            detail,
            assigneeUserId: selectedIds[0] || null,
            visibility,
            dueDate: dueDate || null
          });
          toast('草稿修改已保存', 'success');
        } else {
          const res = await tasksApi.patch(task.id, {
            action: 'publish',
            title: trimmedTitle,
            detail,
            assigneeUserIds: selectedIds,
            visibility,
            dueDate: dueDate || null
          });
          toast(res.count > 1 ? `草稿已拆分为 ${res.count} 条独立任务下发` : '草稿已下发', 'success');
        }
      } else if (mode === 'edit' && task) {
        await tasksApi.patch(task.id, {
          action: 'update',
          title: trimmedTitle,
          detail,
          assigneeUserId: selectedIds[0] || null,
          visibility,
          dueDate: dueDate || null
        });
        toast('任务信息已更新', 'success');
      }
      onDone();
    } catch (requestError) {
      toast(requestError instanceof ApiError ? requestError.message : '提交失败，请重试', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  const dialogTitle = mode === 'create'
    ? '新建任务'
    : mode === 'publish_draft'
      ? '审定草稿 / 拆单下发'
      : '编辑任务';

  const dialogDesc = mode === 'edit'
    ? '更新任务标题、说明、责任人或截止日期。'
    : '可选择单人或同时勾选多位经理——多选时系统将自动拆分为每人 1 条独立任务，各自提交验收互不误消。';

  return (
    <ModalDialog
      open={open}
      title={dialogTitle}
      description={dialogDesc}
      onClose={onClose}
      width={560}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={submitting}>取消</button>
          {mode === 'create' ? (
            <>
              <button
                type="button"
                className="btn btn-soft"
                disabled={submitting || !trimmedTitle}
                onClick={() => void handleSubmit('draft')}
              >
                存为草稿
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting || !canPublish}
                onClick={() => void handleSubmit('open')}
              >
                {submitting ? <Loader2 size={15} className="spin" /> : <Send size={15} />}
                {selectedIds.length > 1 ? `拆分下发（${selectedIds.length} 单）` : '立即下发'}
              </button>
            </>
          ) : null}

          {mode === 'publish_draft' ? (
            <>
              <button
                type="button"
                className="btn btn-soft"
                disabled={submitting || !canSaveDraft}
                title={selectedIds.length > 1 ? '多人拆单请直接点击右侧下发' : undefined}
                onClick={() => void handleSubmit('draft')}
              >
                仅保存草稿
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting || !canPublish}
                onClick={() => void handleSubmit('open')}
              >
                {submitting ? <Loader2 size={15} className="spin" /> : <Send size={15} />}
                {selectedIds.length > 1 ? `拆分下发（${selectedIds.length} 单）` : '确认下发'}
              </button>
            </>
          ) : null}

          {mode === 'edit' ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={submitting || !canPublish}
              onClick={() => void handleSubmit('update')}
            >
              {submitting ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
              保存修改
            </button>
          ) : null}
        </>
      }
    >
      <div className="tasks-form-row">
        <label className="field-label" htmlFor="task-form-title">任务标题（必填，1–160 字）</label>
        <input
          id="task-form-title"
          className="input"
          value={title}
          maxLength={160}
          placeholder="例如：本周五前完成 12 月续费重点学员回访"
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>

      <div className="tasks-form-row">
        <label className="field-label" htmlFor="task-form-detail">详细说明（选填，最多 1000 字）</label>
        <textarea
          id="task-form-detail"
          className="tasks-textarea"
          value={detail}
          maxLength={1000}
          placeholder="补充交付标准、背景上下文或验收口径"
          onChange={(e) => setDetail(e.target.value)}
        />
      </div>

      <div className="tasks-form-grid tasks-form-row">
        <div>
          <label className="field-label" htmlFor="task-form-due">截止日期（选填）</label>
          <input
            id="task-form-due"
            type="date"
            className="input"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
          />
        </div>
        <div>
          <span className="field-label">可见范围</span>
          <div className="segmented segmented-block" role="radiogroup" aria-label="可见范围">
            <button
              type="button"
              role="radio"
              aria-checked={visibility === 'team'}
              className={`segmented-item${visibility === 'team' ? ' active' : ''}`}
              onClick={() => handleVisibilityChange('team')}
            >
              团队公开
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={visibility === 'director_only'}
              className={`segmented-item${visibility === 'director_only' ? ' active' : ''}`}
              onClick={() => handleVisibilityChange('director_only')}
            >
              仅总监可见
            </button>
          </div>
        </div>
      </div>

      <div className="tasks-form-row">
        <span className="field-label">
          指派责任人{allowMulti ? '（可多选拆单）' : ''}
        </span>
        <div className="tasks-assignee-chips">
          {assignees.map((person) => {
            const selected = selectedIds.includes(person.userId);
            const disabled = visibility === 'director_only' && person.role !== 'admin';
            return (
              <button
                key={person.userId}
                type="button"
                className={`tasks-chip${selected ? ' selected' : ''}`}
                disabled={disabled}
                aria-pressed={selected}
                onClick={() => toggleAssignee(person.userId)}
              >
                {selected ? <Check size={14} /> : <User size={14} />}
                <span>{person.name}</span>
                <span className="caption">({person.role === 'admin' ? '总监' : person.role === 'marketing' ? '市场部负责人' : '经理'})</span>
              </button>
            );
          })}
        </div>
        {visibility === 'director_only' ? (
          <div className="caption" style={{ marginTop: 8 }}>「仅总监可见」的私密事项禁止指派给经理或市场部负责人。</div>
        ) : null}
        {allowMulti && selectedIds.length > 1 ? (
          <div className="tasks-info-note" style={{ marginTop: 10 }}>
            已同时选择 {selectedIds.length} 位责任人：下发后将自动拆分为 {selectedIds.length} 条独立任务，每人独立提交完成与验收，避免一人提交误消他人待办。
          </div>
        ) : null}
      </div>

      {allowMulti ? (
        <div className="tasks-dispatch-scope" data-testid="task-dispatch-scope">
          <strong>下发接收范围预览：</strong>
          {selectedIds.length > 0
            ? `将下发给 ${selectedIds.map((id) => assigneeById.get(id)?.name || id).join('、')}（共 ${selectedIds.length} 单）`
            : '尚未指定接收人（仅可保存为草稿，不会下发）'}
          {' · '}可见范围：{visibility === 'director_only' ? '仅总监可见' : '团队公开'}
          {' · '}截止：{dueDate || '未设'}
        </div>
      ) : null}
    </ModalDialog>
  );
}

/* ============================================================================
 * 弹窗组件：总监退回重做（必填原因 2–500 字，提示原截止日不变）
 * ============================================================================ */
function RejectTaskModal({
  task,
  onClose,
  onDone
}: {
  task: DirectorTaskItem | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (task) setReason('');
  }, [task]);

  const trimmed = reason.trim();
  const valid = trimmed.length >= 2 && trimmed.length <= 500;

  async function handleReject() {
    if (!task || !valid) return;
    setSubmitting(true);
    try {
      await tasksApi.review(task.id, { decision: 'reject', reviewNote: trimmed });
      toast('已退回给经理重做（原截止日期不变）', 'success');
      onDone();
    } catch (requestError) {
      toast(requestError instanceof ApiError ? requestError.message : '退回失败，请重试', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalDialog
      open={Boolean(task)}
      title="退回重做"
      description={task ? `任务「${task.title}」将退回给 ${task.assigneeName} 重新处理。` : undefined}
      onClose={onClose}
      width={480}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={submitting}>取消</button>
          <button type="button" className="btn btn-danger" disabled={submitting || !valid} onClick={() => void handleReject()}>
            {submitting ? <Loader2 size={15} className="spin" /> : <RotateCcw size={15} />}
            确认退回
          </button>
        </>
      }
    >
      <div className="tasks-info-note" style={{ marginBottom: 14 }}>
        退回重做后任务恢复为「进行中」，原截止日期（<strong>{task?.dueDate || '未设'}</strong>）保持不变。
      </div>
      <div>
        <label className="field-label" htmlFor="task-reject-reason">退回原因（必填，2–500 字）</label>
        <textarea
          id="task-reject-reason"
          className="tasks-textarea"
          value={reason}
          maxLength={500}
          placeholder="请明确指出缺失项或补充要求（至少 2 字）"
          onChange={(e) => setReason(e.target.value)}
        />
        <div className="tasks-char-count tabular">{trimmed.length} / 500</div>
      </div>
    </ModalDialog>
  );
}

/* ============================================================================
 * 弹窗组件：经理提交完成（强制必填成果说明 + 可核查凭据，各 2–500 字）
 * ============================================================================ */
function SubmitProofModal({
  task,
  onClose,
  onDone
}: {
  task: ManagerTaskItem | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [submitNote, setSubmitNote] = useState('');
  const [evidence, setEvidence] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (task) {
      setSubmitNote('');
      setEvidence('');
    }
  }, [task]);

  const noteLen = submitNote.trim().length;
  const evLen = evidence.trim().length;
  const canSubmit = noteLen >= 2 && noteLen <= 500 && evLen >= 2 && evLen <= 500;

  async function handleSubmit() {
    if (!task || !canSubmit) return;
    setSubmitting(true);
    try {
      await tasksApi.submit(task.id, { submitNote: submitNote.trim(), evidence: evidence.trim() });
      toast('已提交成果与凭据，等待总监验收', 'success');
      onDone();
    } catch (requestError) {
      toast(requestError instanceof ApiError ? requestError.message : '提交失败，请重试', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalDialog
      open={Boolean(task)}
      title="提交完成成果"
      description={task ? `任务「${task.title}」（截止：${task.dueDate || '未设'}）` : undefined}
      onClose={onClose}
      width={520}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={submitting}>取消</button>
          <button type="button" className="btn btn-primary" disabled={submitting || !canSubmit} onClick={() => void handleSubmit()}>
            {submitting ? <Loader2 size={15} className="spin" /> : <Send size={15} />}
            提交总监验收
          </button>
        </>
      }
    >
      <div className="tasks-form-row">
        <label className="field-label" htmlFor="task-submit-note">完成成果说明（必填，2–500 字）</label>
        <textarea
          id="task-submit-note"
          className="tasks-textarea"
          value={submitNote}
          maxLength={500}
          placeholder="请简述关键完成结果与落地进展（至少 2 字）"
          onChange={(e) => setSubmitNote(e.target.value)}
        />
        <div className="tasks-char-count tabular">{noteLen} / 500</div>
      </div>

      <div className="tasks-form-row">
        <label className="field-label" htmlFor="task-submit-evidence">可核查凭据（必填，2–500 字）</label>
        <textarea
          id="task-submit-evidence"
          className="tasks-textarea"
          value={evidence}
          maxLength={500}
          placeholder="如：飞书文档编号、微信群回执记录、台账截图说明或链接（至少 2 字）"
          onChange={(e) => setEvidence(e.target.value)}
        />
        <div className="tasks-char-count tabular">{evLen} / 500</div>
      </div>

      {!canSubmit ? (
        <div className="caption">成果说明与可核查凭据均为必填（各至少 2 字），填齐后方可提交验收。</div>
      ) : null}
    </ModalDialog>
  );
}

function KpiCard({
  label,
  value,
  icon,
  tone,
  sub,
  onClick,
  testId
}: {
  label: string;
  value: number;
  icon: ReactNode;
  tone?: 'danger' | 'warning' | 'info';
  sub?: string;
  onClick?: () => void;
  testId?: string;
}) {
  const color = tone === 'danger'
    ? 'var(--status-danger)'
    : tone === 'warning'
      ? 'var(--status-warning)'
      : tone === 'info'
        ? 'var(--accent-blue)'
        : undefined;
  const inner = (
    <>
      <div className="tasks-kpi-head">
        <span>{label}</span>
        {icon}
      </div>
      <div className="kpi" style={{ marginTop: 8, color }}>{value}</div>
      {sub ? <div className="tasks-kpi-sub">{sub}</div> : null}
    </>
  );
  if (onClick) {
    return (
      <button type="button" className="card tasks-kpi-card tasks-kpi-card-btn" data-testid={testId} onClick={onClick}>
        {inner}
      </button>
    );
  }
  return <div className="card tasks-kpi-card" data-testid={testId}>{inner}</div>;
}
