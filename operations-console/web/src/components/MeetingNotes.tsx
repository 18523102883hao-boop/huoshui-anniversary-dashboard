import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AlertTriangle, Calendar, CheckCircle2, Clock, FileText, Loader2, Lock, Users
} from 'lucide-react';
import { ModalDialog } from './ModalDialog';
import { SegmentedControl } from './SegmentedControl';
import { EmptyState, SkeletonRows } from './Skeleton';
import { ApiError, tasksApi } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type {
  MeetingNoteAssetMeta, MeetingNoteDetail, MeetingNoteItem, MeetingTriageStatus, MeetingVisibility
} from '../lib/types';

/* ----------------------------------------------------------------------------
 * 安全 Markdown 渲染：纯 React 节点白名单渲染，所有文本经由 React 自动转义。
 * - 原始 HTML 标签永远作为普通文本展示（不会变成元素或事件处理器）；
 * - 链接仅允许 https://（javascript: / data:text/html / vbscript: 一律降级为纯文本）；
 * - 图片绝不由 markdown 直接加载，白板图只从受鉴权的持久化资产接口渲染。
 * -------------------------------------------------------------------------- */
const SAFE_LINK_RE = /^https:\/\/[^\s<>"']+$/i;

function isSafeLinkUrl(url: string): boolean {
  return SAFE_LINK_RE.test(String(url ?? '').trim());
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const regex = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${match.index}`;
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link && isSafeLinkUrl(link[2])) {
        nodes.push(<a key={key} href={link[2].trim()} target="_blank" rel="noopener noreferrer">{link[1]}</a>);
      } else {
        nodes.push(link ? link[1] : token);
      }
    }
    last = match.index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function SafeMeetingMarkdown({ text, className }: { text: string; className?: string }) {
  const blocks: ReactNode[] = [];
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let listItems: string[] = [];
  let paraLines: string[] = [];

  const flushList = () => {
    if (!listItems.length) return;
    const index = blocks.length;
    blocks.push(
      <ul key={`ul-${index}`} className="meeting-md-list">
        {listItems.map((item, i) => <li key={i}>{renderInline(item, `li-${index}-${i}`)}</li>)}
      </ul>
    );
    listItems = [];
  };
  const flushPara = () => {
    if (!paraLines.length) return;
    const index = blocks.length;
    blocks.push(<p key={`p-${index}`} className="meeting-md-p">{renderInline(paraLines.join(' '), `p-${index}`)}</p>);
    paraLines = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { flushList(); flushPara(); continue; }
    // 图片行不在此渲染：白板图统一走持久化资产区的 <img src={asset.url}>
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(line)) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushList();
      flushPara();
      const index = blocks.length;
      const content = renderInline(heading[2], `h-${index}`);
      if (heading[1].length <= 3) blocks.push(<h4 key={`h-${index}`} className="meeting-md-h">{content}</h4>);
      else blocks.push(<h5 key={`h-${index}`} className="meeting-md-subh">{content}</h5>);
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet) {
      flushPara();
      listItems.push(bullet[1]);
      continue;
    }
    flushList();
    paraLines.push(line);
  }
  flushList();
  flushPara();
  return <div className={className ? `meeting-md ${className}` : 'meeting-md'}>{blocks}</div>;
}

/** 将整份保存的 summaryMd 按官方小节拆分（录音信息 / 录音总结 / 章节概要 / 金句精选） */
function splitSummarySections(summaryMd: string) {
  const buckets: Record<'intro' | 'recording' | 'summary' | 'chapters' | 'quotes' | 'other', string[]> = {
    intro: [], recording: [], summary: [], chapters: [], quotes: [], other: []
  };
  let section: keyof typeof buckets = 'intro';
  for (const line of String(summaryMd ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    if (heading) {
      const clean = heading[2].replace(/[^\u4e00-\u9fa5A-Za-z]/g, '');
      if (clean.includes('录音信息')) { section = 'recording'; continue; }
      if (clean.includes('录音总结')) { section = 'summary'; continue; }
      if (clean.includes('章节概要')) { section = 'chapters'; continue; }
      if (clean.includes('金句精选')) { section = 'quotes'; continue; }
      if (clean.includes('智能总结')) { section = 'intro'; continue; }
      section = 'other';
    }
    buckets[section].push(line);
  }
  const join = (key: keyof typeof buckets) => buckets[key].join('\n').trim();
  const summary = join('summary');
  const chapters = join('chapters');
  const quotes = join('quotes');
  return {
    recording: join('recording'),
    summary: summary || (chapters || quotes ? '' : join('other')),
    other: join('other'),
    chapters,
    quotes
  };
}

const TRIAGE_LABELS: Record<MeetingTriageStatus, string> = {
  auto_team: '分类提示：常规业务线索 · 待总监公开',
  sensitive: '分类提示：敏感人事/薪酬/架构',
  external: '分类提示：非28度/外部内容',
  unclear: '分类提示：归属不明/待复核'
};

function triageBadgeClass(status?: MeetingTriageStatus): string {
  return status === 'auto_team' ? 'badge-info' : 'badge-warning';
}

function renderHighlighted(text: string, keyword: string): ReactNode {
  const kw = keyword.trim();
  if (!kw) return text;
  const lower = text.toLowerCase();
  const needle = kw.toLowerCase();
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let found = lower.indexOf(needle, cursor);
  let key = 0;
  while (found !== -1) {
    if (found > cursor) nodes.push(text.slice(cursor, found));
    nodes.push(<mark key={`mark-${key}`} className="meeting-mark">{text.slice(found, found + kw.length)}</mark>);
    key += 1;
    cursor = found + kw.length;
    found = lower.indexOf(needle, cursor);
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

/* ----------------------------------------------------------------------------
 * 逐字文稿抽屉：默认折叠，点击后按需拉取详情全文，支持关键词筛选与高亮
 * -------------------------------------------------------------------------- */
function TranscriptDrawer({ meeting }: { meeting: MeetingNoteItem }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<MeetingNoteDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [keyword, setKeyword] = useState('');

  async function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (!detail && !loading) {
      setLoading(true);
      setError('');
      try {
        const result = await tasksApi.meetingDetail(meeting.noteId);
        setDetail(result.meeting);
      } catch (requestError) {
        setError(requestError instanceof ApiError ? requestError.message : '逐字文稿加载失败，请稍后重试');
      } finally {
        setLoading(false);
      }
    }
  }

  const lines = useMemo(() => {
    const transcript = detail?.transcriptText || '';
    return transcript.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }, [detail]);
  const trimmedKeyword = keyword.trim();
  const filteredLines = useMemo(() => (
    trimmedKeyword
      ? lines.filter((line) => line.toLowerCase().includes(trimmedKeyword.toLowerCase()))
      : lines
  ), [lines, trimmedKeyword]);

  return (
    <div className="meeting-transcript">
      <button
        type="button"
        className="btn btn-secondary tasks-btn-sm"
        data-testid="transcript-toggle"
        aria-expanded={open}
        onClick={() => void toggle()}
      >
        <FileText size={14} />
        {open ? '收起完整录音逐字文稿' : '展开完整录音逐字文稿'}
        <span className="caption tabular" style={{ marginLeft: 6 }}>（{meeting.transcriptChars || 0} 字）</span>
      </button>
      {open ? (
        <div className="meeting-transcript-drawer" data-testid="transcript-drawer">
          {loading ? (
            <div className="caption meeting-transcript-status"><Loader2 size={14} className="spin" />正在加载完整录音逐字文稿…</div>
          ) : null}
          {error ? <div className="field-error">{error}</div> : null}
          {detail ? (
            lines.length === 0 ? (
              <div className="caption">本场会议暂无完整录音逐字文稿。</div>
            ) : (
              <>
                <div className="meeting-transcript-toolbar">
                  <input
                    className="input"
                    type="search"
                    aria-label="筛选逐字文稿关键词"
                    data-testid="transcript-keyword-input"
                    placeholder="输入关键词筛选逐字文稿，如：闭馆 / 续费"
                    value={keyword}
                    onChange={(event) => setKeyword(event.target.value)}
                  />
                  <span className="caption tabular" data-testid="transcript-match-count">
                    {trimmedKeyword ? `命中 ${filteredLines.length} / ${lines.length} 段` : `共 ${lines.length} 段`} · {detail.transcriptChars} 字
                  </span>
                </div>
                {filteredLines.length === 0 ? (
                  <div className="caption meeting-transcript-empty">未找到包含「{trimmedKeyword}」的逐字文稿内容。</div>
                ) : (
                  <div className="meeting-transcript-body" data-testid="transcript-body">
                    {filteredLines.map((line, index) => (
                      <p key={index} className="meeting-transcript-line">{renderHighlighted(line, trimmedKeyword)}</p>
                    ))}
                  </div>
                )}
              </>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ----------------------------------------------------------------------------
 * 单场会议卡片：官方智能总结 + 持久化白板配图（点击放大） + 章节时间线 + 金句 + 逐字文稿抽屉 + 关联任务区
 * -------------------------------------------------------------------------- */
function MeetingCard({
  meeting,
  mode,
  onToggleVisibility,
  toggling,
  conflictMessage = '',
  onDismissConflict,
  renderLinked
}: {
  meeting: MeetingNoteItem;
  mode: 'director' | 'manager';
  onToggleVisibility?: (meeting: MeetingNoteItem, next: MeetingVisibility) => void;
  toggling?: boolean;
  conflictMessage?: string;
  onDismissConflict?: (noteId: string) => void;
  renderLinked?: (meeting: MeetingNoteItem) => ReactNode;
}) {
  const [lightbox, setLightbox] = useState<MeetingNoteAssetMeta | null>(null);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const sections = useMemo(() => splitSummarySections(meeting.summaryMd || ''), [meeting.summaryMd]);
  const info = meeting.recordingInfo || {};
  const infoItems = [
    { label: '录音时间', value: info.recordedAtText || (meeting.recordedAt ? formatDateTime(meeting.recordedAt) : '') },
    { label: '时长', value: info.durationText || meeting.durationText || '' },
    { label: '参与人数', value: info.participantsText || meeting.participantsText || '' },
    { label: '内容类型', value: info.contentTypeText || meeting.contentTypeText || '' }
  ].filter((item) => item.value);
  const chapters = Array.isArray(meeting.chapters) ? meeting.chapters : [];
  const quotes = Array.isArray(meeting.quotes) ? meeting.quotes : [];
  const assets = Array.isArray(meeting.assets) ? meeting.assets : [];
  const isTeam = meeting.visibility === 'team';
  const isDirector = mode === 'director';

  return (
    <article
      className={`card tasks-section meeting-card${isDirector && !isTeam ? ' is-blocked' : ''}`}
      id={`meeting-${meeting.noteId}`}
      data-testid="meeting-card"
      data-note-id={meeting.noteId}
      data-visibility={meeting.visibility}
      data-version={meeting.version || meeting.contentHash || ''}
    >
      <header className="meeting-card-head">
        <div className="meeting-card-main">
          <div className="meeting-card-title-row">
            <span className={`badge ${isTeam ? 'badge-success' : 'badge-neutral'}`} data-testid="meeting-visibility-badge">
              {isDirector ? (isTeam ? '已向经理公开' : '仅总监可见·待公开') : '已向经理公开'}
            </span>
            {isDirector && meeting.triageStatus ? (
              <span className={`badge ${triageBadgeClass(meeting.triageStatus)}`} data-testid="meeting-triage-badge">
                {TRIAGE_LABELS[meeting.triageStatus] || meeting.triageStatus}
              </span>
            ) : null}
            {isDirector && meeting.visibilityLockedByDirector ? (
              <span className="badge badge-warning" data-testid="meeting-locked-badge"><Lock size={11} />总监已确认</span>
            ) : null}
            <h3 className="meeting-card-title">{meeting.title}</h3>
          </div>
          <div className="tasks-meta-row meeting-meta">
            <span className="tasks-meta-item"><Calendar size={13} />{meeting.recordedAt ? formatDateTime(meeting.recordedAt) : '录制时间未记录'}</span>
            <span className="tasks-meta-item"><Clock size={13} />{meeting.durationText || (meeting.durationSeconds ? `${Math.max(1, Math.round(meeting.durationSeconds / 60))} 分钟` : '时长未知')}</span>
            {meeting.participantsText ? <span className="tasks-meta-item"><Users size={13} />{meeting.participantsText}</span> : null}
            {meeting.contentTypeText ? <span className="tasks-meta-item">{meeting.contentTypeText}</span> : null}
          </div>
          {isDirector && meeting.triageReason ? (
            <div className="meeting-triage-note" data-testid="meeting-triage-reason">
              <AlertTriangle size={13} />
              <span>分类提示（仅作参考，不自动公开）：{meeting.triageReason}</span>
            </div>
          ) : null}
        </div>
        {isDirector && onToggleVisibility ? (
          <div className="tasks-actions-row meeting-head-actions">
            <button
              type="button"
              className={`btn ${isTeam ? 'btn-danger-ghost' : 'btn-primary'} tasks-btn-sm`}
              data-testid="meeting-visibility-toggle"
              disabled={Boolean(toggling)}
              onClick={() => {
                // P0-2：公开前必须二次确认（清晰列出会议标题与实际受众）；撤回仍可直接执行并保留 409 冲突保护
                if (isTeam) onToggleVisibility(meeting, 'director_only');
                else setPublishConfirmOpen(true);
              }}
            >
              {toggling ? <Loader2 size={14} className="spin" /> : (isTeam ? <Lock size={14} /> : <CheckCircle2 size={14} />)}
              {isTeam ? '撤回为仅总监可见' : '向经理公开'}
            </button>
          </div>
        ) : null}
      </header>

      {conflictMessage ? (
        <div className="meeting-conflict-banner" role="alert" data-testid="meeting-conflict-banner">
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
            <AlertTriangle size={14} style={{ flex: 'none', marginTop: 2 }} />
            <span><strong>操作未生效（409 版本冲突，未自动重试）：</strong>{conflictMessage}</span>
          </div>
          {onDismissConflict ? (
            <button type="button" className="btn btn-secondary tasks-btn-sm" onClick={() => onDismissConflict(meeting.noteId)}>
              知道了
            </button>
          ) : null}
        </div>
      ) : null}

      <section className="meeting-block" aria-label="官方结构化智能总结">
        <div className="meeting-block-title">官方结构化智能总结</div>
        {infoItems.length > 0 ? (
          <div className="meeting-info-grid" data-testid="meeting-recording-info">
            {infoItems.map((item) => (
              <div key={item.label} className="meeting-info-cell">
                <span className="meeting-info-label">{item.label}</span>
                <strong className="meeting-info-value">{item.value}</strong>
              </div>
            ))}
          </div>
        ) : null}

        {sections.summary ? (
          <div className="meeting-summary-body" data-testid="meeting-summary">
            <SafeMeetingMarkdown text={sections.summary} />
          </div>
        ) : (sections.other ? (
          <div className="meeting-summary-body" data-testid="meeting-summary">
            <SafeMeetingMarkdown text={sections.other} />
          </div>
        ) : null)}

        <div className="meeting-chapter-quote-grid">
          <div className="meeting-subblock">
            <div className="meeting-subblock-title">章节时间线</div>
            {chapters.length > 0 ? (
              <ol className="meeting-chapter-list" data-testid="meeting-chapters">
                {chapters.map((chapter, index) => (
                  <li key={`${chapter.startMs}-${index}`} className="meeting-chapter-item">
                    <span className="meeting-time-chip tabular">{chapter.timeText}</span>
                    <span>{chapter.title}</span>
                  </li>
                ))}
              </ol>
            ) : sections.chapters ? (
              <SafeMeetingMarkdown text={sections.chapters} />
            ) : (
              <div className="caption">本场会议暂无章节时间线。</div>
            )}
          </div>
          <div className="meeting-subblock">
            <div className="meeting-subblock-title">金句精选</div>
            {quotes.length > 0 ? (
              <ul className="meeting-quote-list" data-testid="meeting-quotes">
                {quotes.map((quote, index) => (
                  <li key={index} className="meeting-quote-item">
                    <span>{quote.text}</span>
                    {quote.tag ? <span className="badge badge-info meeting-quote-tag">{quote.tag}</span> : null}
                  </li>
                ))}
              </ul>
            ) : sections.quotes ? (
              <SafeMeetingMarkdown text={sections.quotes} />
            ) : (
              <div className="caption">本场会议暂无金句摘录。</div>
            )}
          </div>
        </div>

        {assets.length > 0 ? (
          <div className="meeting-gallery" aria-label="可视化白板图">
            {assets.map((asset) => (
              <button
                key={asset.assetId}
                type="button"
                className="meeting-board-figure"
                data-testid="meeting-board-figure"
                aria-label={`放大查看会议白板图：${asset.altText || '会议白板图'}`}
                onClick={() => setLightbox(asset)}
              >
                <img
                  className="meeting-board-img"
                  src={asset.url}
                  alt={asset.altText || '会议白板图'}
                  data-testid="meeting-board-image"
                />
                <span className="meeting-board-caption">点击放大预览白板图</span>
              </button>
            ))}
          </div>
        ) : null}
      </section>

      <TranscriptDrawer meeting={meeting} />

      {renderLinked ? renderLinked(meeting) : null}

      <ModalDialog
        open={Boolean(lightbox)}
        title="会议白板图预览"
        description={meeting.title}
        onClose={() => setLightbox(null)}
        width={960}
      >
        {lightbox ? (
          <img
            className="meeting-lightbox-img"
            src={lightbox.url}
            alt={lightbox.altText || '会议白板图'}
            data-testid="meeting-lightbox-image"
          />
        ) : null}
      </ModalDialog>

      <ModalDialog
        open={publishConfirmOpen}
        title="确认向经理公开本场会议"
        description={`公开会议：${meeting.title}`}
        onClose={() => setPublishConfirmOpen(false)}
        testId="meeting-publish-confirm-modal"
        width={480}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setPublishConfirmOpen(false)}>取消</button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="meeting-publish-confirm-btn"
              onClick={() => {
                setPublishConfirmOpen(false);
                onToggleVisibility?.(meeting, 'team');
              }}
            >
              <CheckCircle2 size={14} />确认公开
            </button>
          </>
        }
      >
        <div className="meeting-publish-confirm-body">
          <div className="meeting-publish-confirm-row">
            <span>会议标题</span>
            <strong>{meeting.title}</strong>
          </div>
          <div className="meeting-publish-confirm-audience" data-testid="meeting-publish-confirm-audience">
            <div className="meeting-publish-confirm-row">
              <span>可见受众</span>
              <strong>泳训部经理、会籍部经理及白名单市场负责人将可见本场纪要、章节、逐字稿与白板图，可随时撤回</strong>
            </div>
          </div>
          <p className="caption">确认后上述人员立即可以查看本场会议全部内容；如需收回可随时点击「撤回为仅总监可见」。</p>
        </div>
      </ModalDialog>
    </article>
  );
}

/* ----------------------------------------------------------------------------
 * 会议纪要区块（总监端带公开状态筛选与一键切换；经理端仅展示 visibility='team' 会议）
 * -------------------------------------------------------------------------- */
export function MeetingNotesSection({
  mode,
  meetings,
  filter = 'all',
  onFilterChange,
  onToggleVisibility,
  togglingNoteId = '',
  conflictByNoteId,
  onDismissConflict,
  renderLinked,
  loading = false,
  error = ''
}: {
  mode: 'director' | 'manager';
  meetings: MeetingNoteItem[];
  filter?: 'all' | 'team' | 'director_only';
  onFilterChange?: (filter: 'all' | 'team' | 'director_only') => void;
  onToggleVisibility?: (meeting: MeetingNoteItem, next: MeetingVisibility) => void;
  togglingNoteId?: string;
  conflictByNoteId?: Record<string, string>;
  onDismissConflict?: (noteId: string) => void;
  renderLinked?: (meeting: MeetingNoteItem) => ReactNode;
  loading?: boolean;
  error?: string;
}) {
  const isDirector = mode === 'director';
  const teamCount = meetings.filter((item) => item.visibility === 'team').length;
  const blockedCount = meetings.filter((item) => item.visibility === 'director_only').length;
  const visibleMeetings = isDirector && filter !== 'all'
    ? meetings.filter((item) => item.visibility === filter)
    : meetings;

  return (
    <section
      className="card tasks-section meeting-notes-section"
      aria-label={isDirector ? '会议纪要与文稿' : '每日会议纪要与文稿'}
      data-testid="meeting-notes-section"
      data-mode={mode}
    >
      <div className="tasks-section-header meeting-section-head">
        <div className="tasks-section-title">
          <FileText size={18} style={{ color: 'var(--accent-blue)' }} />
          <h2 className="h2">{isDirector ? '会议纪要与文稿' : '每日会议纪要与文稿'}</h2>
          <span className="badge badge-info tabular">{visibleMeetings.length} 场会议</span>
        </div>
        {isDirector && onFilterChange ? (
          <SegmentedControl
            ariaLabel="筛选会议公开状态"
            value={filter}
            onChange={onFilterChange}
            items={[
              { value: 'all', label: '全部', count: meetings.length },
              { value: 'team', label: '已向经理公开', count: teamCount },
              { value: 'director_only', label: '仅总监可见·待公开', count: blockedCount }
            ]}
          />
        ) : null}
      </div>
      <div className="caption meeting-section-subtitle">
        {isDirector
          ? '所有新同步会议默认仅总监可见，分类结果仅作提示、不自动公开；须总监逐场点击「向经理公开」后，经理与白名单市场部才可见纪要、章节、逐字稿与白板图，可随时撤回并对照审定本场关联任务草稿。'
          : '按会议时间倒序展示总监已逐场确认公开的整场会议：官方结构化总结、持久化白板配图、章节时间线与按需拉取的完整逐字文稿。'}
      </div>

      {error ? <div className="meeting-error-note" data-testid="meeting-error"><AlertTriangle size={14} />{error}</div> : null}
      {loading && meetings.length === 0 ? (
        <SkeletonRows rows={3} />
      ) : visibleMeetings.length === 0 ? (
        <EmptyState
          icon={<FileText size={22} />}
          title={isDirector ? (filter === 'director_only' ? '暂无待审会议' : filter === 'team' ? '暂无已公开会议' : '暂无已同步会议纪要') : '暂无已公开的会议纪要'}
          description={isDirector
            ? 'GetNote 会议秘书同步后默认仅总监可见；分类结果（常规业务线索/敏感/外部/归属不明）仅作提示，不会自动公开，须总监逐场确认后经理与白名单市场部才可见。'
            : '总监尚未逐场公开会议纪要，或当前没有已同步的会议。'}
        />
      ) : (
        <div className="meeting-list">
          {visibleMeetings.map((meeting) => (
            <MeetingCard
              key={meeting.noteId}
              meeting={meeting}
              mode={mode}
              onToggleVisibility={isDirector ? onToggleVisibility : undefined}
              toggling={togglingNoteId === meeting.noteId}
              conflictMessage={conflictByNoteId?.[meeting.noteId] || ''}
              onDismissConflict={onDismissConflict}
              renderLinked={renderLinked}
            />
          ))}
        </div>
      )}
    </section>
  );
}
