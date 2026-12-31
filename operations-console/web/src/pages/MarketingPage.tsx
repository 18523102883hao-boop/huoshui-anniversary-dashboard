import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AlertTriangle, BadgeCheck, BookOpen, Check, CheckCircle2, Clock, Copy, Download, ExternalLink, FileText, Lightbulb,
  Megaphone, MessageSquare, Monitor, Pencil, Plus, QrCode, RefreshCw, Send, Share2, SlidersHorizontal, Sparkles, Target, XCircle
} from 'lucide-react';
import { PageHeader } from '../components/AppLayout';
import { ModalDialog } from '../components/ModalDialog';
import { EmptyState, SkeletonRows } from '../components/Skeleton';
import { useToast } from '../components/Toast';
import { ApiError, douyinApi, marketingApi } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type {
  MarketingAiBreakdown, MarketingAiBreakdownMeta, MarketingAiDouyinScript, MarketingSourceMaterial, MarketingShootSpec,
  MarketingBenchmark, MarketingBootstrap, MarketingBusinessLine, MarketingChannel, MarketingComment, MarketingDouyinStatus,
  MarketingDouyinSyncResult, MarketingKnowledge, MarketingTask, MarketingTaskStatus, MarketingTemplate, MarketingTopic
} from '../lib/types';

type TabKey = 'workbench' | 'topics' | 'benchmarks' | 'templates' | 'tasks' | 'knowledge';
type ToastFn = (message: string, kind?: 'info' | 'success' | 'error') => void;

const TAB_DEFS: { key: TabKey; label: string; icon: ReactNode }[] = [
  { key: 'workbench', label: '工作台', icon: <Target size={15} /> },
  { key: 'topics', label: '选题库', icon: <Lightbulb size={15} /> },
  { key: 'benchmarks', label: '对标账号', icon: <Megaphone size={15} /> },
  { key: 'templates', label: '内容模板', icon: <FileText size={15} /> },
  { key: 'tasks', label: '宣传任务', icon: <CheckCircle2 size={15} /> },
  { key: 'knowledge', label: '业务知识', icon: <BookOpen size={15} /> }
];

const LINE_LABELS: Record<string, string> = { huiji: '会籍部', yongxun: '泳训部', general: '通用' };
const PLATFORM_LABELS: Record<string, string> = { douyin: '抖音', xhs: '小红书', pyq: '朋友圈', shipinhao: '视频号', other: '其他' };
const SOURCE_LABELS: Record<string, string> = { manual: '手动选题', hotspot: '热点', collection: '收藏/采集', benchmark: '对标作品', customer_question: '客户问题' };
const TOPIC_STATUS_LABELS: Record<string, string> = { idea: '灵感', selected: '已选题', scripting: '写脚本中', reviewing: '审核中', publishing: '准备发布', published: '已发布', archived: '已归档' };
const TASK_STATUS_LABELS: Record<MarketingTaskStatus, string> = { draft: '待审草稿', open: '进行中', pending_review: '待验收', done: '已完成', canceled: '已取消', discarded: '已丢弃' };
const REASON_LABELS: Record<string, string> = {
  missing_fans: '粉丝数缺失，待人工核实（永不判低粉）',
  approximate_fans: '粉丝数为约数/区间，跨门槛待核',
  missing_likes: '点赞数缺失，待核',
  approximate_likes: '点赞数为约数，待核',
  missing_publish_date: '缺少发布日期，待核',
  invalid_publish_date: '发布日期无效，待核',
  fans_above_max: '粉丝数达到/超过上限',
  likes_below_min: '点赞数低于门槛',
  outside_window: '发布时间超出近30天窗口'
};
const ROLE_LABELS: Record<string, string> = { admin: '总监', manager: '经理', marketing: '市场部同事', coach: '教练' };
const WORKFLOW_STEPS = ['同步我的收藏', 'AI 拆解可拍脚本', '分享团队选题', '宣传任务验收'];
const WORKFLOW_NUMS = ['①', '②', '③', '④'];

/** 手机端（<=767px）响应式断点：用于选题卡默认折叠与工作台参考区收起（与 CSS 767/768 断点一致） */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

function lineLabel(value: string) { return LINE_LABELS[value] || '通用'; }
function platformLabel(value: string) { return PLATFORM_LABELS[value] || value || '—'; }
function displayMetric(value: number | string | null | undefined) {
  if (value === null || value === undefined || value === '') return '—';
  return typeof value === 'number' ? value.toLocaleString('zh-CN') : String(value);
}
function localToday() {
  return new Date().toLocaleDateString('en-CA');
}
function errorText(error: unknown, fallback: string) {
  return error instanceof ApiError ? error.message : fallback;
}
function numberOrNull(value: string): number | string | null {
  const text = value.trim();
  if (!text) return null;
  if (/^\d+$/.test(text.replace(/[,，\s]/g, ''))) return Number(text.replace(/[,，\s]/g, ''));
  return text;
}
function dateAfterDays(days: number) {
  const base = new Date();
  base.setDate(base.getDate() + days);
  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, '0');
  const d = String(base.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 降级到 execCommand */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch { return false; }
}

function Badge({ tone = 'neutral', children }: { tone?: 'neutral' | 'ok' | 'warn' | 'danger' | 'info'; children: ReactNode }) {
  const cls = tone === 'ok' ? 'badge badge-success' : tone === 'warn' ? 'badge badge-warning' : tone === 'danger' ? 'badge badge-danger' : tone === 'info' ? 'badge badge-info' : 'badge badge-neutral';
  return <span className={cls}>{children}</span>;
}

function LowFanBadge({ topic }: { topic: MarketingTopic }) {
  if (topic.low_fan_status === 'low_fan_verified') {
    return (
      <span className="mkt-badges">
        <Badge tone="ok"><BadgeCheck size={12} />{topic.low_fan_label || '已核实低粉高赞'}</Badge>
        {topic.is_preferred ? <Badge tone="info">优先关注 · 粉丝&lt;3000</Badge> : null}
        {topic.is_zero_fans ? <Badge tone="info">零粉 · 按点赞门槛入选</Badge> : null}
      </span>
    );
  }
  if (topic.low_fan_status === 'pending_verify') {
    return (
      <span className="mkt-badges">
        <Badge tone="warn"><AlertTriangle size={12} />{topic.low_fan_label || '优秀内容候选·粉丝待核'}</Badge>
      </span>
    );
  }
  return <Badge tone="neutral">未达低粉门槛</Badge>;
}

function TaskStatusBadge({ status }: { status: MarketingTaskStatus }) {
  const tone = status === 'done' ? 'ok' : status === 'pending_review' ? 'warn' : status === 'open' ? 'info' : status === 'canceled' || status === 'discarded' ? 'neutral' : 'neutral';
  return <Badge tone={tone}>{TASK_STATUS_LABELS[status] || status}</Badge>;
}

function ExportLinks({ resources }: { resources: { resource: string; label: string }[] }) {
  return (
    <span className="mkt-export-links">
      {resources.map((item) => (
        <a key={item.resource} className="btn btn-secondary mkt-btn-sm" href={marketingApi.exportUrl(item.resource, 'csv')} download>
          <Download size={13} />{item.label} CSV
        </a>
      ))}
      <a className="btn btn-secondary mkt-btn-sm" href={marketingApi.exportUrl(resources[0].resource, 'json')} download>
        <Download size={13} />JSON
      </a>
    </span>
  );
}

/* ------------------------------ 点评串 ------------------------------ */

function CommentThread({ data, targetType, targetId, onChanged, toast, defaultOpen = false }: {
  data: MarketingBootstrap; targetType: 'topic' | 'task' | 'template' | 'benchmark'; targetId: string;
  onChanged: () => Promise<void> | void; toast: ToastFn; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const comments = useMemo(
    () => data.comments.filter((item) => item.target_type === targetType && item.target_id === targetId)
      .slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
    [data.comments, targetType, targetId]
  );
  async function submit() {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      await marketingApi.addComment({ target_type: targetType, target_id: targetId, body: text.trim() });
      setText('');
      await onChanged();
      toast('点评已发布', 'success');
    } catch (error) {
      toast(errorText(error, '点评发布失败'), 'error');
    } finally { setSending(false); }
  }
  return (
    <div className="mkt-comments">
      <button type="button" className="mkt-link-btn" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <MessageSquare size={14} />点评 {comments.length ? `(${comments.length})` : ''}
      </button>
      {open ? (
        <div className="mkt-comment-body">
          {comments.length === 0 ? <div className="mkt-caption">暂无点评。{data.actor.role === 'manager' ? '经理点评仅本部门可见。' : '总监、经理与市场部同事均可点评。'}</div> : null}
          {comments.map((comment: MarketingComment) => (
            <div className="mkt-comment-item" key={comment.id}>
              <div className="mkt-comment-head">
                <strong>{comment.author_name || '成员'}</strong>
                <span className="mkt-caption">{ROLE_LABELS[comment.author_role] || comment.author_role} · {lineLabel(comment.department)} · {formatDateTime(comment.created_at)}</span>
              </div>
              <div className="mkt-comment-text">{comment.body}</div>
            </div>
          ))}
          <div className="mkt-comment-input-row">
            <input
              className="input"
              placeholder={data.actor.role === 'manager' ? `以${data.actor.departmentLabel}身份点评（本部门仅自己可见）` : '填写点评或补充备注'}
              value={text}
              maxLength={500}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void submit(); }}
            />
            <button type="button" className="btn btn-primary mkt-btn-sm" disabled={!text.trim() || sending} onClick={() => void submit()}>
              <Send size={13} />{sending ? '发送中' : '发送'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 选题表单 ------------------------------ */

interface TopicFormState {
  title: string; source_type: string; source_url: string; platform: string; platform_item_id: string;
  author_name: string; author_fans: string; likes: string; collects: string; comments_count: string;
  publish_date: string; captured_at: string; evidence_note: string; notes: string; business_line: string; status: string;
  scores: Record<string, string>;
}

function initialTopicForm(topic: MarketingTopic | null, meta: MarketingBootstrap['meta']): TopicFormState {
  const metric = (value: number | string | null | undefined) => (value === null || value === undefined ? '' : String(value));
  const scores: Record<string, string> = {};
  for (const dim of meta.scoreDimensions) scores[dim.key] = topic?.scores?.[dim.key] !== undefined ? String(topic.scores[dim.key]) : '';
  return {
    title: topic?.title || '', source_type: topic?.source_type || 'collection', source_url: topic?.source_url || '',
    platform: topic?.platform || 'douyin', platform_item_id: topic?.platform_item_id || '', author_name: topic?.author_name || '',
    author_fans: metric(topic?.author_fans), likes: metric(topic?.likes), collects: metric(topic?.collects),
    comments_count: metric(topic?.comments_count), publish_date: topic?.publish_date || (topic ? '' : localToday()),
    captured_at: '', evidence_note: topic?.evidence_note || '', notes: topic?.notes || '',
    business_line: topic?.business_line || 'general', status: topic?.status || 'idea', scores
  };
}

function TopicFormModal({ data, topic, onClose, onChanged, toast }: {
  data: MarketingBootstrap; topic: MarketingTopic | null; onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const [form, setForm] = useState<TopicFormState>(() => initialTopicForm(topic, data.meta));
  const [showScores, setShowScores] = useState(Boolean(topic?.scores));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (key: keyof TopicFormState, value: string) => setForm((prev) => ({ ...prev, [key]: value }));
  const setScore = (key: string, value: string) => setForm((prev) => ({ ...prev, scores: { ...prev.scores, [key]: value } }));
  const thresholds = data.config.thresholds;

  async function submit() {
    if (saving) return;
    setError('');
    if (!form.title.trim()) { setError('请填写选题标题'); return; }
    const payload: Record<string, unknown> = {
      title: form.title, source_type: form.source_type, source_url: form.source_url, platform: form.platform,
      platform_item_id: form.platform_item_id, author_name: form.author_name,
      author_fans: numberOrNull(form.author_fans), likes: numberOrNull(form.likes), collects: numberOrNull(form.collects),
      comments_count: numberOrNull(form.comments_count), publish_date: form.publish_date, evidence_note: form.evidence_note,
      notes: form.notes, business_line: form.business_line, status: form.status
    };
    if (form.captured_at.trim()) payload.captured_at = form.captured_at.trim();
    const scores: Record<string, number> = {};
    let hasScore = false;
    for (const dim of data.meta.scoreDimensions) {
      const raw = form.scores[dim.key]?.trim();
      if (raw !== undefined && raw !== '') { const num = Number(raw); if (!Number.isFinite(num)) { setError(`${dim.label}评分须为 0–100`); return; } scores[dim.key] = num; hasScore = true; }
    }
    payload.scores = hasScore ? scores : (topic ? null : undefined);
    setSaving(true);
    try {
      if (topic) {
        const result = await marketingApi.updateTopic(topic.id, payload);
        toast(`已更新：${result.topic.low_fan_label}`, 'success');
      } else {
        const result = await marketingApi.createTopic(payload);
        toast(result.deduped ? `同作品已去重并更新：${result.topic.low_fan_label}` : `已入库：${result.topic.low_fan_label}`, 'success');
      }
      await onChanged();
      onClose();
    } catch (err) {
      setError(errorText(err, '保存选题失败'));
    } finally { setSaving(false); }
  }

  return (
    <ModalDialog
      open
      title={topic ? '编辑选题' : '新建选题'}
      description="粘贴来源链接、填粉丝/点赞/发布日期即可；缺粉丝数或约数粉丝将自动进入「优秀内容候选·粉丝待核」，永不判低粉。"
      onClose={onClose}
      width={720}
      footer={<>
        <button type="button" className="btn btn-secondary" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void submit()}>{saving ? '保存中…' : (topic ? '保存修改' : '保存入库')}</button>
      </>}
    >
      <div className="mkt-form-grid">
        <div className="mkt-form-full">
          <label className="field-label" htmlFor="mkt-topic-title">选题标题 *</label>
          <input id="mkt-topic-title" className="input" value={form.title} maxLength={160} onChange={(e) => set('title', e.target.value)} placeholder="例如：孩子第一次下水怕水，教练用这3步安抚" />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-source">来源类型</label>
          <select id="mkt-topic-source" className="input" value={form.source_type} onChange={(e) => set('source_type', e.target.value)}>
            <option value="collection">收藏/采集作品</option>
            <option value="benchmark">对标作品</option>
            <option value="hotspot">热点</option>
            <option value="customer_question">客户问题（脱敏）</option>
            <option value="manual">手动选题</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-line">业务线</label>
          <select id="mkt-topic-line" className="input" value={form.business_line} onChange={(e) => set('business_line', e.target.value)}>
            {data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </div>
        <div className="mkt-form-full">
          <label className="field-label" htmlFor="mkt-topic-url">来源链接 source_url {form.likes || form.author_fans ? '*' : ''}</label>
          <input id="mkt-topic-url" className="input" value={form.source_url} maxLength={500} onChange={(e) => set('source_url', e.target.value)} placeholder="https://..." />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-platform">平台</label>
          <select id="mkt-topic-platform" className="input" value={form.platform} onChange={(e) => set('platform', e.target.value)}>
            {data.meta.platforms.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-item">平台作品 ID（同作品去重键）</label>
          <input id="mkt-topic-item" className="input" value={form.platform_item_id} maxLength={120} onChange={(e) => set('platform_item_id', e.target.value)} placeholder="平台作品/笔记 ID" />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-author">作者名称</label>
          <input id="mkt-topic-author" className="input" value={form.author_name} maxLength={80} onChange={(e) => set('author_name', e.target.value)} placeholder="公开账号名" />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-fans">作者粉丝数（留空=待核；约数如“1.2万”=待核）</label>
          <input id="mkt-topic-fans" className="input" value={form.author_fans} maxLength={40} inputMode="numeric" onChange={(e) => set('author_fans', e.target.value)} placeholder="精确数字，如 1800；未知请留空" />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-likes">点赞数</label>
          <input id="mkt-topic-likes" className="input" value={form.likes} maxLength={40} inputMode="numeric" onChange={(e) => set('likes', e.target.value)} placeholder="如 860" />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-publish">发布日期</label>
          <input id="mkt-topic-publish" className="input" type="date" value={form.publish_date} onChange={(e) => set('publish_date', e.target.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-status">选题状态</label>
          <select id="mkt-topic-status" className="input" value={form.status} onChange={(e) => set('status', e.target.value)}>
            {Object.entries(TOPIC_STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-collects">收藏数（可选）</label>
          <input id="mkt-topic-collects" className="input" value={form.collects} maxLength={40} onChange={(e) => set('collects', e.target.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-comments">评论数（可选）</label>
          <input id="mkt-topic-comments" className="input" value={form.comments_count} maxLength={40} onChange={(e) => set('comments_count', e.target.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor="mkt-topic-captured">采集时点（留空=当前时间）</label>
          <input id="mkt-topic-captured" className="input" type="datetime-local" value={form.captured_at} onChange={(e) => set('captured_at', e.target.value)} />
        </div>
        <div className="mkt-form-full">
          <label className="field-label" htmlFor="mkt-topic-evidence">证据备注（截图/链接/核实说明）</label>
          <input id="mkt-topic-evidence" className="input" value={form.evidence_note} maxLength={500} onChange={(e) => set('evidence_note', e.target.value)} placeholder="如：已截图主页粉丝数，采集于 12-23" />
        </div>
        <div className="mkt-form-full">
          <label className="field-label" htmlFor="mkt-topic-notes">拆解 / 改编要点（可选）</label>
          <textarea id="mkt-topic-notes" className="input mkt-textarea" rows={3} value={form.notes} maxLength={2000} onChange={(e) => set('notes', e.target.value)} placeholder="前3秒开场、痛点、可复用的卖点与 CTA" />
        </div>
        <div className="mkt-form-full">
          <button type="button" className="mkt-link-btn" onClick={() => setShowScores((v) => !v)}>
            <SlidersHorizontal size={14} />六维评分（可选）
          </button>
          {showScores ? (
            <div className="mkt-score-grid">
              {data.config.dimensions.map((dim) => (
                <div key={dim.key}>
                  <label className="field-label" htmlFor={`mkt-score-${dim.key}`}>{dim.label}（权重 {dim.weight}%）</label>
                  <input id={`mkt-score-${dim.key}`} className="input" inputMode="numeric" value={form.scores[dim.key] || ''} onChange={(e) => setScore(dim.key, e.target.value)} placeholder="0–100" />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      <div className="mkt-gate-tip">
        <strong>低粉高赞硬门禁：</strong>粉丝 &lt; {thresholds.fansMax}（优先 &lt; {thresholds.fansPreferredMax}）· 点赞 ≥ {thresholds.likesMin} · 近 {thresholds.withinDays} 天；
        缺粉丝数或约数粉丝 → 待核，永不判低粉；零粉按点赞门槛入选但不计算赞粉比。
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </ModalDialog>
  );
}

/* ------------------------------ 对标表单 ------------------------------ */

function BenchmarkFormModal({ data, benchmark, onClose, onChanged, toast }: {
  data: MarketingBootstrap; benchmark: MarketingBenchmark | null; onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const [form, setForm] = useState(() => ({
    platform: benchmark?.platform || 'douyin', account_name: benchmark?.account_name || '', account_id: benchmark?.account_id || '',
    url: benchmark?.url || '', followers: benchmark?.followers === null || benchmark?.followers === undefined ? '' : String(benchmark.followers),
    likes_total: benchmark?.likes_total === null || benchmark?.likes_total === undefined ? '' : String(benchmark.likes_total),
    category: benchmark?.category || '', business_line: benchmark?.business_line || 'general', notes: benchmark?.notes || '',
    source: benchmark?.source || 'manual', evidence_url: benchmark?.evidence_url || ''
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));
  async function submit() {
    if (saving) return;
    setError('');
    if (!form.account_name.trim()) { setError('请填写账号名称'); return; }
    if (!form.url.trim()) { setError('请填写公开主页链接'); return; }
    setSaving(true);
    try {
      const payload = { ...form, followers: numberOrNull(form.followers), likes_total: numberOrNull(form.likes_total) };
      if (benchmark) await marketingApi.updateBenchmark(benchmark.id, payload);
      else await marketingApi.createBenchmark(payload);
      toast(benchmark ? '对标账号已更新' : '对标账号已登记', 'success');
      await onChanged();
      onClose();
    } catch (err) { setError(errorText(err, '保存对标账号失败')); }
    finally { setSaving(false); }
  }
  return (
    <ModalDialog open title={benchmark ? '编辑对标账号' : '登记对标账号'} description="人工登记公开主页链接与核对时点；缺粉丝数自动标注「粉丝待核」。" onClose={onClose} width={640}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => void submit()}>{saving ? '保存中…' : '保存'}</button></>}>
      <div className="mkt-form-grid">
        <div><label className="field-label" htmlFor="mkt-bm-name">账号名称 *</label><input id="mkt-bm-name" className="input" value={form.account_name} maxLength={80} onChange={(e) => set('account_name', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-bm-platform">平台</label><select id="mkt-bm-platform" className="input" value={form.platform} onChange={(e) => set('platform', e.target.value)}>{data.meta.platforms.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-bm-url">公开主页链接 *</label><input id="mkt-bm-url" className="input" value={form.url} maxLength={500} onChange={(e) => set('url', e.target.value)} placeholder="https://..." /></div>
        <div><label className="field-label" htmlFor="mkt-bm-id">平台账号 ID（可选）</label><input id="mkt-bm-id" className="input" value={form.account_id} maxLength={120} onChange={(e) => set('account_id', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-bm-fans">粉丝数（留空=待核）</label><input id="mkt-bm-fans" className="input" value={form.followers} maxLength={40} inputMode="numeric" onChange={(e) => set('followers', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-bm-likes">获赞总数（可选）</label><input id="mkt-bm-likes" className="input" value={form.likes_total} maxLength={40} onChange={(e) => set('likes_total', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-bm-cat">类目</label><input id="mkt-bm-cat" className="input" value={form.category} maxLength={60} onChange={(e) => set('category', e.target.value)} placeholder="如 亲子泳训 / 会籍获客" /></div>
        <div><label className="field-label" htmlFor="mkt-bm-line">业务线</label><select id="mkt-bm-line" className="input" value={form.business_line} onChange={(e) => set('business_line', e.target.value)}>{data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-bm-source">来源</label><select id="mkt-bm-source" className="input" value={form.source} onChange={(e) => set('source', e.target.value)}><option value="manual">人工登记</option><option value="official_cli">官方 CLI（预留）</option><option value="meabot">Meabot（预留）</option><option value="redfox">RedFox（预留）</option></select></div>
        <div><label className="field-label" htmlFor="mkt-bm-evidence">证据链接（截图/主页存档）</label><input id="mkt-bm-evidence" className="input" value={form.evidence_url} maxLength={500} onChange={(e) => set('evidence_url', e.target.value)} /></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-bm-notes">拆解与参考要点</label><textarea id="mkt-bm-notes" className="input mkt-textarea" rows={3} maxLength={1000} value={form.notes} onChange={(e) => set('notes', e.target.value)} /></div>
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </ModalDialog>
  );
}

/* ------------------------------ 内容模板表单 ------------------------------ */

function TemplateFormModal({ data, template, onClose, onChanged, toast }: {
  data: MarketingBootstrap; template: MarketingTemplate | null; onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const initialStructure = template?.structure ? JSON.stringify(template.structure, null, 2) : '';
  const [form, setForm] = useState({
    name: template?.name || '', platform: template?.platform || 'douyin', format: template?.format || '口播',
    business_line: template?.business_line || 'general', body_md: template?.body_md || '',
    source_asset: template?.source_asset || '', structureText: initialStructure, status: template?.status || 'active'
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));
  async function submit() {
    if (saving) return;
    setError('');
    if (!form.name.trim()) { setError('请填写模板名称'); return; }
    let structure: unknown = {};
    if (form.structureText.trim()) {
      try { structure = JSON.parse(form.structureText); } catch { setError('结构须为有效 JSON（如 {"gold3s":"...","painPoint":"..."}）'); return; }
    }
    setSaving(true);
    try {
      const payload = { name: form.name, platform: form.platform, format: form.format, business_line: form.business_line, body_md: form.body_md, source_asset: form.source_asset, structure, status: form.status };
      if (template) await marketingApi.updateTemplate(template.id, payload);
      else await marketingApi.createTemplate(payload);
      toast(template ? '内容模板已更新' : '内容模板已创建', 'success');
      await onChanged();
      onClose();
    } catch (err) { setError(errorText(err, '保存内容模板失败')); }
    finally { setSaving(false); }
  }
  return (
    <ModalDialog open title={template ? '编辑内容模板' : '新建内容模板'} description="结构 JSON 可包含黄金3秒/痛点/卖点/CTA/分镜等段落；禁止使用绝对化承诺用语。" onClose={onClose} width={720}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => void submit()}>{saving ? '保存中…' : '保存'}</button></>}>
      <div className="mkt-form-grid">
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-tpl-name">模板名称 *</label><input id="mkt-tpl-name" className="input" value={form.name} maxLength={120} onChange={(e) => set('name', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-tpl-platform">平台</label><select id="mkt-tpl-platform" className="input" value={form.platform} onChange={(e) => set('platform', e.target.value)}>{data.meta.templatePlatforms.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-tpl-format">形式</label><select id="mkt-tpl-format" className="input" value={form.format} onChange={(e) => set('format', e.target.value)}>{data.meta.templateFormats.map((item) => <option key={item} value={item}>{item}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-tpl-line">业务线</label><select id="mkt-tpl-line" className="input" value={form.business_line} onChange={(e) => set('business_line', e.target.value)}>{data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-tpl-status">状态</label><select id="mkt-tpl-status" className="input" value={form.status} onChange={(e) => set('status', e.target.value)}><option value="active">启用</option><option value="draft">草稿</option><option value="archived">归档</option></select></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-tpl-structure">结构 JSON（黄金3秒/痛点/卖点/CTA/分镜）</label><textarea id="mkt-tpl-structure" className="input mkt-textarea mono" rows={5} value={form.structureText} onChange={(e) => set('structureText', e.target.value)} placeholder={'{\n  "gold3s": "开场钩子",\n  "painPoint": "痛点",\n  "sellingPoint": "卖点",\n  "cta": "行动引导",\n  "storyboard": []\n}'} /></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-tpl-body">模板正文 Markdown</label><textarea id="mkt-tpl-body" className="input mkt-textarea" rows={6} maxLength={8000} value={form.body_md} onChange={(e) => set('body_md', e.target.value)} /></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-tpl-source">来源资产</label><input id="mkt-tpl-source" className="input" value={form.source_asset} maxLength={200} onChange={(e) => set('source_asset', e.target.value)} /></div>
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </ModalDialog>
  );
}

/* ------------------------------ 业务知识表单 ------------------------------ */

function KnowledgeFormModal({ data, item, onClose, onChanged, toast }: {
  data: MarketingBootstrap; item: MarketingKnowledge | null; onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const [form, setForm] = useState({
    category: item?.category || '常见问题', title: item?.title || '', content: item?.content || '',
    source: item?.source || '', business_line: item?.business_line || 'general', status: item?.status || 'active'
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));
  async function submit() {
    if (saving) return;
    setError('');
    if (!form.title.trim() || !form.content.trim()) { setError('请填写标题与内容'); return; }
    setSaving(true);
    try {
      if (item) await marketingApi.updateKnowledge(item.id, form);
      else await marketingApi.createKnowledge(form);
      toast(item ? '业务知识已更新' : '业务知识已新增', 'success');
      await onChanged();
      onClose();
    } catch (err) { setError(errorText(err, '保存业务知识失败')); }
    finally { setSaving(false); }
  }
  return (
    <ModalDialog open title={item ? '编辑业务知识' : '新增业务知识'} description="客户问题请手工脱敏录入（只记问题与出现次数，不含姓名/联系方式）。" onClose={onClose} width={640}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => void submit()}>{saving ? '保存中…' : '保存'}</button></>}>
      <div className="mkt-form-grid">
        <div><label className="field-label" htmlFor="mkt-kn-cat">分类</label><select id="mkt-kn-cat" className="input" value={form.category} onChange={(e) => set('category', e.target.value)}>{data.meta.knowledgeCategories.map((cat) => <option key={cat} value={cat}>{cat}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-kn-line">业务线</label><select id="mkt-kn-line" className="input" value={form.business_line} onChange={(e) => set('business_line', e.target.value)}>{data.meta.businessLines.map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}</select></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-kn-title">标题 *</label><input id="mkt-kn-title" className="input" value={form.title} maxLength={120} onChange={(e) => set('title', e.target.value)} /></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-kn-content">内容 *</label><textarea id="mkt-kn-content" className="input mkt-textarea" rows={7} maxLength={5000} value={form.content} onChange={(e) => set('content', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-kn-source">资料来源</label><input id="mkt-kn-source" className="input" value={form.source} maxLength={200} onChange={(e) => set('source', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-kn-status">状态</label><select id="mkt-kn-status" className="input" value={form.status} onChange={(e) => set('status', e.target.value)}><option value="active">启用</option><option value="draft">草稿</option><option value="archived">归档</option></select></div>
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </ModalDialog>
  );
}

/* ------------------------------ 宣传任务表单/提交/验收 ------------------------------ */

function TaskFormModal({ data, task, presetTemplateId, presetTopic, onClose, onChanged, toast }: {
  data: MarketingBootstrap; task: MarketingTask | null; presetTemplateId?: string; presetTopic?: MarketingTopic | null;
  onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const [form, setForm] = useState({
    title: task?.title || (presetTopic ? `拍摄宣传任务：${presetTopic.title}` : ''), detail: task?.detail || '',
    status: (task?.status === 'open' ? 'open' : 'draft'),
    department: task?.department || (presetTopic && presetTopic.business_line !== 'general' ? presetTopic.business_line : 'general'),
    due_date: task?.due_date || '', topic_id: task?.topic_id || presetTopic?.id || '',
    template_id: task?.template_id || presetTemplateId || '', channel_code: task?.channel_code || '',
    visibility: task?.visibility || 'team', assignee_user_id: task?.assignee_user_id || ''
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));
  const channelHint = form.channel_code ? data.channels.find((item) => item.code === form.channel_code) : null;
  async function submit() {
    if (saving) return;
    setError('');
    if (!form.title.trim()) { setError('请填写任务标题'); return; }
    if (!task && form.status === 'open' && !form.department) { setError('下发宣传任务须指定部门'); return; }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        title: form.title, detail: form.detail, department: form.department, due_date: form.due_date || null,
        topic_id: form.topic_id, template_id: form.template_id, channel_code: form.channel_code,
        visibility: form.visibility, assignee_user_id: form.assignee_user_id
      };
      if (task) {
        await marketingApi.updateTask(task.id, { action: 'update', ...payload });
        toast('宣传任务已更新', 'success');
      } else {
        await marketingApi.createTask({ ...payload, status: form.status });
        toast(form.status === 'open' ? '宣传任务已下发' : '宣传任务草稿已保存', 'success');
      }
      await onChanged();
      onClose();
    } catch (err) { setError(errorText(err, '保存宣传任务失败')); }
    finally { setSaving(false); }
  }
  return (
    <ModalDialog open title={task ? '编辑宣传任务' : '新建宣传任务'} description="复用任务盯办状态机：草稿→下发→经理提交验收→总监验收。" onClose={onClose} width={680}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => void submit()}>{saving ? '保存中…' : (task ? '保存修改' : (form.status === 'open' ? '直接下发' : '保存草稿'))}</button></>}>
      <div className="mkt-form-grid">
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-task-title">任务标题 *</label><input id="mkt-task-title" className="input" value={form.title} maxLength={160} onChange={(e) => set('title', e.target.value)} placeholder="例如：泳训部口播：孩子怕水先做这3步" /></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-task-detail">任务说明</label><textarea id="mkt-task-detail" className="input mkt-textarea" rows={3} maxLength={1000} value={form.detail} onChange={(e) => set('detail', e.target.value)} placeholder="拍摄要求、发布平台、审核提示" /></div>
        <div><label className="field-label" htmlFor="mkt-task-dept">负责部门 *</label><select id="mkt-task-dept" className="input" value={form.department} onChange={(e) => set('department', e.target.value)}>{data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-task-due">截止日</label><input id="mkt-task-due" className="input" type="date" value={form.due_date} onChange={(e) => set('due_date', e.target.value)} /></div>
        <div><label className="field-label" htmlFor="mkt-task-topic">关联选题</label><select id="mkt-task-topic" className="input" value={form.topic_id} onChange={(e) => set('topic_id', e.target.value)}><option value="">不关联</option>{data.topics.map((topic) => <option key={topic.id} value={topic.id}>{topic.title}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-task-template">关联内容模板</label><select id="mkt-task-template" className="input" value={form.template_id} onChange={(e) => set('template_id', e.target.value)}><option value="">不关联</option>{data.templates.map((tpl) => <option key={tpl.id} value={tpl.id}>{tpl.name}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-task-channel">渠道码</label><select id="mkt-task-channel" className="input" value={form.channel_code} onChange={(e) => set('channel_code', e.target.value)}><option value="">不指定</option>{data.channels.filter((ch) => ch.active || ch.code === form.channel_code).map((ch) => <option key={ch.code} value={ch.code}>{ch.code} · {ch.campaign}</option>)}</select>{channelHint ? <div className="mkt-caption">渠道归属：{lineLabel(channelHint.department)}（CRM 来源字段对齐预留）</div> : null}</div>
        <div><label className="field-label" htmlFor="mkt-task-visibility">可见范围</label><select id="mkt-task-visibility" className="input" value={form.visibility} onChange={(e) => set('visibility', e.target.value)}><option value="team">团队公开</option>{data.actor.isAdmin ? <option value="director_only">仅总监可见</option> : null}</select></div>
        {!task ? (
          <div><label className="field-label" htmlFor="mkt-task-status">创建后</label><select id="mkt-task-status" className="input" value={form.status} onChange={(e) => set('status', e.target.value)}><option value="draft">保存为草稿</option><option value="open">直接下发</option></select></div>
        ) : null}
        <div><label className="field-label" htmlFor="mkt-task-assignee">责任人 ID（可选）</label><input id="mkt-task-assignee" className="input" value={form.assignee_user_id} maxLength={80} onChange={(e) => set('assignee_user_id', e.target.value)} placeholder="留空=部门负责人跟进" /></div>
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </ModalDialog>
  );
}

function SubmitModal({ data, task, onClose, onChanged, toast }: {
  data: MarketingBootstrap; task: MarketingTask; onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const [submitNote, setSubmitNote] = useState(task.submit_note || '');
  const [evidence, setEvidence] = useState(task.evidence || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    if (saving) return;
    setError('');
    setSaving(true);
    try {
      await marketingApi.submitTask(task.id, { submitNote, evidence });
      toast('已提交验收，等待总监审核', 'success');
      await onChanged();
      onClose();
    } catch (err) { setError(errorText(err, '提交验收失败')); }
    finally { setSaving(false); }
  }
  return (
    <ModalDialog open title="提交宣传任务验收" description={`${task.title} · ${task.department_label}`} onClose={onClose} width={560}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => void submit()}>{saving ? '提交中…' : '提交验收'}</button></>}>
      <div className="mkt-form-grid">
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-submit-note">完成成果说明（2–500 字）*</label><textarea id="mkt-submit-note" className="input mkt-textarea" rows={3} maxLength={500} value={submitNote} onChange={(e) => setSubmitNote(e.target.value)} placeholder="已完成的拍摄/发布内容与链接" /></div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-submit-evidence">可核查凭据（2–500 字）*</label><textarea id="mkt-submit-evidence" className="input mkt-textarea" rows={3} maxLength={500} value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder="素材链接 / 发布链接 / 飞书文档" /></div>
      </div>
      <div className="mkt-caption">当前：{data.actor.name} · {data.actor.departmentLabel}；总监验收通过后任务关闭。</div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </ModalDialog>
  );
}

function ReviewModal({ task, onClose, onChanged, toast }: {
  task: MarketingTask; onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [reviewNote, setReviewNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    if (saving) return;
    setError('');
    setSaving(true);
    try {
      await marketingApi.reviewTask(task.id, { decision, reviewNote });
      toast(decision === 'approve' ? '已验收通过' : '已退回重做', 'success');
      await onChanged();
      onClose();
    } catch (err) { setError(errorText(err, '验收失败')); }
    finally { setSaving(false); }
  }
  return (
    <ModalDialog open title="总监验收宣传任务" description={`${task.title} · 提交人 ${task.submitted_by_name || task.submitted_by || '—'}`} onClose={onClose} width={580}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button><button type="button" className={`btn ${decision === 'approve' ? 'btn-primary' : 'btn-danger'}`} disabled={saving} onClick={() => void submit()}>{saving ? '提交中…' : (decision === 'approve' ? '确认通过' : '确认退回')}</button></>}>
      <div className="mkt-submit-box">
        <div><strong>成果说明：</strong>{task.submit_note || '—'}</div>
        <div><strong>核查凭据：</strong>{task.evidence || '—'}</div>
      </div>
      <div className="mkt-form-grid" style={{ marginTop: 12 }}>
        <div className="mkt-form-full">
          <label className="field-label">验收决定</label>
          <div className="mkt-radio-row">
            <label><input type="radio" name="mkt-review-decision" checked={decision === 'approve'} onChange={() => setDecision('approve')} />确认通过并关闭</label>
            <label><input type="radio" name="mkt-review-decision" checked={decision === 'reject'} onChange={() => setDecision('reject')} />退回重做（必填原因 2–500 字）</label>
          </div>
        </div>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-review-note">验收意见</label><textarea id="mkt-review-note" className="input mkt-textarea" rows={3} maxLength={500} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} placeholder={decision === 'reject' ? '退回重做必须填写原因' : '可选备注'} /></div>
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
    </ModalDialog>
  );
}

/* ------------------------------ 配置弹窗（仅总监） ------------------------------ */

function ConfigModal({ data, onClose, onChanged, toast }: {
  data: MarketingBootstrap; onClose: () => void; onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const [thresholds, setThresholds] = useState({ ...data.config.thresholds });
  const [weights, setWeights] = useState({ ...data.config.weights });
  const [weightLabel, setWeightLabel] = useState(data.config.weightLabel);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [channel, setChannel] = useState({ code: '', campaign: '', platform: 'douyin', department: 'general', notes: '' });
  const [channelError, setChannelError] = useState('');
  const sumWeights = Object.values(weights).reduce((sum, value) => sum + Number(value || 0), 0);

  async function saveConfig() {
    if (saving) return;
    setError('');
    if (Math.abs(sumWeights - 100) > 0.01) { setError(`六维权重合计必须为 100（当前 ${sumWeights}）`); return; }
    setSaving(true);
    try {
      await marketingApi.updateScoringConfig({ thresholds, weights, weightLabel });
      toast('评分与阈值配置已保存', 'success');
      await onChanged();
    } catch (err) { setError(errorText(err, '保存配置失败')); }
    finally { setSaving(false); }
  }
  async function createChannel() {
    setChannelError('');
    if (!channel.code.trim() || !channel.campaign.trim()) { setChannelError('请填写渠道码与活动名称'); return; }
    try {
      await marketingApi.createChannel(channel);
      setChannel({ code: '', campaign: '', platform: 'douyin', department: 'general', notes: '' });
      toast('渠道码已新增', 'success');
      await onChanged();
    } catch (err) { setChannelError(errorText(err, '新增渠道码失败')); }
  }
  async function toggleChannel(item: MarketingChannel) {
    try {
      await marketingApi.updateChannel(item.code, { active: !item.active });
      toast(item.active ? `渠道码 ${item.code} 已停用` : `渠道码 ${item.code} 已启用`, 'success');
      await onChanged();
    } catch (err) { toast(errorText(err, '更新渠道码失败'), 'error'); }
  }
  return (
    <ModalDialog open title="评分权重与渠道码配置" description="仅总监可配置；修改后低粉高赞门禁即时生效。" onClose={onClose} width={760}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => void saveConfig()}>{saving ? '保存中…' : '保存评分配置'}</button></>}>
      <h3 className="mkt-section-title">低粉高赞硬门禁阈值</h3>
      <div className="mkt-form-grid mkt-form-grid-4">
        <div><label className="field-label" htmlFor="mkt-cfg-fansmax">粉丝上限（&lt;）</label><input id="mkt-cfg-fansmax" className="input" inputMode="numeric" value={thresholds.fansMax} onChange={(e) => setThresholds({ ...thresholds, fansMax: Number(e.target.value) || 0 })} /></div>
        <div><label className="field-label" htmlFor="mkt-cfg-pref">优先粉丝（&lt;）</label><input id="mkt-cfg-pref" className="input" inputMode="numeric" value={thresholds.fansPreferredMax} onChange={(e) => setThresholds({ ...thresholds, fansPreferredMax: Number(e.target.value) || 0 })} /></div>
        <div><label className="field-label" htmlFor="mkt-cfg-likes">点赞下限（≥）</label><input id="mkt-cfg-likes" className="input" inputMode="numeric" value={thresholds.likesMin} onChange={(e) => setThresholds({ ...thresholds, likesMin: Number(e.target.value) || 0 })} /></div>
        <div><label className="field-label" htmlFor="mkt-cfg-days">时间窗口（天）</label><input id="mkt-cfg-days" className="input" inputMode="numeric" value={thresholds.withinDays} onChange={(e) => setThresholds({ ...thresholds, withinDays: Number(e.target.value) || 0 })} /></div>
      </div>
      <h3 className="mkt-section-title">六维评分权重（合计 {sumWeights} / 100）</h3>
      <div className="mkt-form-grid mkt-form-grid-3">
        {data.meta.scoreDimensions.map((dim) => (
          <div key={dim.key}>
            <label className="field-label" htmlFor={`mkt-cfg-w-${dim.key}`}>{dim.label}</label>
            <input id={`mkt-cfg-w-${dim.key}`} className="input" inputMode="numeric" value={weights[dim.key as keyof typeof weights]} onChange={(e) => setWeights({ ...weights, [dim.key]: Number(e.target.value) || 0 })} />
          </div>
        ))}
      </div>
      <div className="mkt-form-grid" style={{ marginTop: 10 }}>
        <div className="mkt-form-full"><label className="field-label" htmlFor="mkt-cfg-label">权重口径标注</label><input id="mkt-cfg-label" className="input" value={weightLabel} maxLength={80} onChange={(e) => setWeightLabel(e.target.value)} /></div>
      </div>
      {error ? <div className="field-error" role="alert">{error}</div> : null}
      <h3 className="mkt-section-title" style={{ marginTop: 20 }}>渠道码字典（{data.channels.length}）</h3>
      <div className="mkt-channel-list">
        {data.channels.map((item) => (
          <div className="mkt-channel-row" key={item.code}>
            <div><strong className="mono">{item.code}</strong> <span className="mkt-caption">{item.campaign} · {platformLabel(item.platform)} · {lineLabel(item.department)}</span></div>
            <button type="button" className={`btn mkt-btn-sm ${item.active ? 'btn-secondary' : 'btn-soft'}`} onClick={() => void toggleChannel(item)}>{item.active ? '停用' : '启用'}</button>
          </div>
        ))}
      </div>
      <div className="mkt-form-grid mkt-form-grid-4" style={{ marginTop: 10 }}>
        <div><label className="field-label" htmlFor="mkt-ch-code">新渠道码</label><input id="mkt-ch-code" className="input" value={channel.code} maxLength={24} onChange={(e) => setChannel({ ...channel, code: e.target.value.toUpperCase() })} placeholder="如 DY-HJ02" /></div>
        <div><label className="field-label" htmlFor="mkt-ch-campaign">活动名称</label><input id="mkt-ch-campaign" className="input" value={channel.campaign} maxLength={80} onChange={(e) => setChannel({ ...channel, campaign: e.target.value })} /></div>
        <div><label className="field-label" htmlFor="mkt-ch-platform">平台</label><select id="mkt-ch-platform" className="input" value={channel.platform} onChange={(e) => setChannel({ ...channel, platform: e.target.value })}>{data.meta.platforms.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}</select></div>
        <div><label className="field-label" htmlFor="mkt-ch-dept">部门</label><select id="mkt-ch-dept" className="input" value={channel.department} onChange={(e) => setChannel({ ...channel, department: e.target.value })}>{data.meta.businessLines.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}</select></div>
      </div>
      <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-soft mkt-btn-sm" onClick={() => void createChannel()}><Plus size={13} />新增渠道码</button>
        {channelError ? <span className="field-error">{channelError}</span> : null}
      </div>
    </ModalDialog>
  );
}

/* ------------------------------ 我的抖音收藏（手动绑定 / 手动同步） ------------------------------ */

function douyinErrorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.code === 'DOUYIN_NOT_BOUND') return '尚未绑定抖音账号，请先点击「绑定我的抖音」扫码绑定';
    if (error.code === 'DOUYIN_AUTH_EXPIRED') return '抖音授权已过期，请重新扫码绑定';
    if (error.code === 'DOUYIN_LOGIN_EXPIRED') return '二维码已过期，请重新生成';
    if (error.code === 'DOUYIN_SLOT_NOT_MAPPED') return '当前账号尚未配置抖音绑定名额，请联系管理员';
    if (error.code === 'DOUYIN_CLI_ERROR') return '抖音授权服务暂时异常，请稍后再试';
    if (error.code === 'DOUYIN_BRIDGE_UNAVAILABLE' || error.code === 'DOUYIN_BRIDGE_TIMEOUT' || error.code === 'DOUYIN_BRIDGE_ERROR') return '抖音桥暂不可用，请稍后再试';
  }
  return errorText(error, fallback);
}

function DouyinFavoritesCard({ onChanged, onOpenTopic, toast }: {
  onChanged: () => Promise<void> | void; onOpenTopic: (id: string) => void; toast: ToastFn;
}) {
  const [status, setStatus] = useState<MarketingDouyinStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusError, setStatusError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [lastResult, setLastResult] = useState<MarketingDouyinSyncResult | null>(null);
  const [bindOpen, setBindOpen] = useState(false);
  const [bindQr, setBindQr] = useState('');
  const [verificationUrl, setVerificationUrl] = useState('');
  const [bindExpiresAt, setBindExpiresAt] = useState<string | null>(null);
  const [bindState, setBindState] = useState<'idle' | 'loading' | 'pending' | 'success' | 'expired' | 'error'>('idle');
  const [bindError, setBindError] = useState('');
  const [bindSuccessMessage, setBindSuccessMessage] = useState('');
  const pollTimer = useRef<number | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const result = await douyinApi.status();
      setStatus(result);
      setStatusError('');
    } catch (error) {
      setStatusError(douyinErrorText(error, '抖音绑定状态加载失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current !== null) {
      window.clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);
  useEffect(() => () => stopPolling(), [stopPolling]);

  const startBind = useCallback(async () => {
    stopPolling();
    setBindState('loading');
    setBindError('');
    setBindSuccessMessage('');
    setBindQr('');
    setVerificationUrl('');
    setBindExpiresAt(null);
    try {
      const result = await douyinApi.bindBegin();
      setBindQr(result.qrImageDataUrl);
      setVerificationUrl(/^https?:\/\//i.test(result.verificationUrl) ? result.verificationUrl : '');
      setBindExpiresAt(result.expiresAt);
      setBindState('pending');
    } catch (error) {
      setBindState('error');
      setBindError(douyinErrorText(error, '生成绑定二维码失败，请重试'));
    }
  }, [stopPolling]);

  useEffect(() => {
    if (!bindOpen || bindState !== 'pending' || (!bindQr && !verificationUrl)) return;
    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      if (bindExpiresAt && Date.parse(bindExpiresAt) <= Date.now()) {
        setBindState('expired');
        return;
      }
      try {
        const result = await douyinApi.bindComplete();
        if (cancelled) return;
        if (result.status === 'success') {
          setBindState('success');
          setBindSuccessMessage(result.message || '抖音绑定成功');
          setStatus((prev) => ({
            ...(prev || { mapped: true, slot: null, bridgeAvailable: true, reauthorizationRequired: false }),
            mapped: true, bridgeAvailable: true, bound: true, status: 'bound', expiresAt: result.expiresAt || prev?.expiresAt || null
          }));
          toast('抖音绑定成功', 'success');
          void loadStatus();
          void onChanged();
          return;
        }
        if (result.status === 'expired') {
          setBindState('expired');
          return;
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && ['DOUYIN_BRIDGE_UNAVAILABLE', 'DOUYIN_BRIDGE_TIMEOUT', 'DOUYIN_BRIDGE_ERROR', 'DOUYIN_SLOT_NOT_MAPPED', 'FORBIDDEN'].includes(error.code)) {
          setBindState('error');
          setBindError(douyinErrorText(error, '抖音桥暂不可用，请稍后再试'));
          return;
        }
        if (error instanceof ApiError && error.code === 'DOUYIN_CLI_ERROR') {
          setBindState('error');
          setBindError(douyinErrorText(error, '抖音授权服务暂时异常，请稍后再试'));
          return;
        }
      }
      if (!cancelled) pollTimer.current = window.setTimeout(() => void poll(), 2000);
    };
    pollTimer.current = window.setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [bindOpen, bindState, bindQr, verificationUrl, bindExpiresAt, loadStatus, onChanged, stopPolling, toast]);

  const openBind = () => {
    setBindOpen(true);
    setLastResult(null);
    void startBind();
  };
  const closeBind = () => {
    stopPolling();
    setBindOpen(false);
  };

  const syncFavorites = async () => {
    if (syncing) return;
    setSyncing(true);
    setLastResult(null);
    try {
      const result = await douyinApi.syncFavorites();
      setLastResult(result);
      if (result.expiresAt) setStatus(current => current && ({ ...current, expiresAt: result.expiresAt!, autoRenewable: false }));
      toast(`同步完成：新增 ${result.imported} 条 · 待核 ${result.pendingVerify} 条 · 已存在 ${result.existing} 条`, 'success');
      await onChanged();
      void loadStatus();
    } catch (error) {
      toast(douyinErrorText(error, '同步抖音收藏失败，请稍后再试'), 'error');
      if (error instanceof ApiError && ['DOUYIN_NOT_BOUND', 'DOUYIN_AUTH_EXPIRED', 'DOUYIN_SCOPE_REQUIRED', 'DOUYIN_BRIDGE_UNAVAILABLE', 'DOUYIN_BRIDGE_TIMEOUT', 'DOUYIN_BRIDGE_ERROR', 'DOUYIN_CLI_ERROR'].includes(error.code)) {
        void loadStatus();
      }
    } finally {
      setSyncing(false);
    }
  };

  const currentStatus = status?.status || 'unavailable';
  const isBound = status?.bound === true && !statusError;
  const boundExpiry = status?.expiresAt ? formatDateTime(status.expiresAt) : '';
  // P0-6：已绑定且无错误/无待展示同步结果时收起为大段规则说明，改为紧凑单行状态条
  const compactBound = !loading && !statusError && status?.mapped === true && isBound && !lastResult;
  const boundBadge = (
    <span className="mkt-douyin-badge is-bound"><CheckCircle2 size={13} />已绑定{status?.autoRenewable ? ' · 短令牌已到期，点击同步将自动续期' : boundExpiry ? ` · 有效期至 ${boundExpiry}` : ''}</span>
  );
  const compactBoundBadge = (
    <span className="mkt-douyin-badge is-bound"><CheckCircle2 size={13} />已绑定{status?.autoRenewable ? ' · 需同步续期' : boundExpiry ? ` · 有效期至 ${boundExpiry.slice(0, 10)}` : ''}</span>
  );
  const syncButton = (
    <button type="button" className="btn btn-primary mkt-btn-sm mkt-douyin-sync-btn" disabled={syncing} onClick={() => void syncFavorites()} data-testid="douyin-sync-btn">
      <RefreshCw size={14} className={syncing ? 'spin' : undefined} />{syncing ? '正在同步收藏…' : '同步我的抖音收藏'}
    </button>
  );
  const rebindButton = (
    <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={openBind}>重新绑定</button>
  );

  return (
    <>
      {compactBound ? (
        <section className="card mkt-douyin-card is-compact" data-testid="douyin-favorites-card">
          <div className="mkt-douyin-compact-row">
            <div className="mkt-douyin-compact-title">
              <span className="mkt-douyin-icon"><QrCode size={15} /></span>
              <strong>我的抖音收藏</strong>
              {compactBoundBadge}
            </div>
            <div className="mkt-douyin-actions">
              {syncButton}
              {rebindButton}
            </div>
          </div>
        </section>
      ) : (
      <section className="card mkt-douyin-card" data-testid="douyin-favorites-card">
        <div className="mkt-douyin-head">
          <div className="mkt-douyin-title">
            <span className="mkt-douyin-icon"><QrCode size={17} /></span>
            <div>
              <h2 className="h2">我的抖音收藏</h2>
              <p className="mkt-caption">手动同步本人的抖音收藏（最新 30 条）；新同步默认仅自己和总监可见，分享后才进团队库，导入的粉丝数标为待核。</p>
            </div>
          </div>
          <div className="mkt-douyin-actions">
            {loading ? <span className="mkt-caption">正在检查绑定状态…</span> : null}
            {!loading && statusError ? <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => void loadStatus()}><RefreshCw size={14} />重试</button> : null}
            {!loading && !statusError && status?.mapped && isBound ? (
              <>
                {syncButton}
                {rebindButton}
              </>
            ) : null}
            {!loading && !statusError && status?.mapped && !isBound ? (
              <button type="button" className="btn btn-primary mkt-btn-sm" onClick={openBind} data-testid="douyin-bind-btn">
                <QrCode size={14} />{currentStatus === 'expired' ? '重新绑定我的抖音' : '绑定我的抖音'}
              </button>
            ) : null}
          </div>
        </div>
        <div className="mkt-douyin-meta">
          {!loading && !statusError && status ? (
            status.mapped === false ? <span className="mkt-caption">当前账号尚未配置抖音绑定名额，请联系管理员。</span>
              : status.status === 'unavailable' || status.bridgeAvailable === false ? <span className="mkt-caption mkt-douyin-warn">抖音桥暂不可用，请稍后再试。</span>
                : status.status === 'bound' ? boundBadge
                : status.status === 'expired' ? (
                  <span className="mkt-douyin-badge is-warn"><AlertTriangle size={13} />{status.scopeInsufficient ? '授权缺少读取收藏权限，请重新授权' : '授权已过期，请重新扫码绑定'}</span>
                ) : (
                  <span className="mkt-douyin-badge is-idle">未绑定抖音账号</span>
                )
          ) : null}
          {statusError ? <span className="mkt-caption mkt-douyin-warn">{statusError}</span> : null}
        </div>
        {lastResult ? (
          <div className="mkt-douyin-result" data-testid="douyin-sync-result">
            <strong>同步完成：新增 {lastResult.imported} 条 · 待核 {lastResult.pendingVerify} 条 · 已存在 {lastResult.existing} 条</strong>
            {lastResult.items.length ? (
              <div className="mkt-douyin-result-list">
                {lastResult.items.slice(0, 6).map((item) => (
                  <span key={item.itemId} className="mkt-douyin-result-item">
                    <span>{item.action === 'imported' ? '新增' : '已存在'} · {item.title} · {item.lowFanLabel}{item.visibility === 'team' ? ' · 团队选题' : ' · 私有'}</span>
                    {item.topicId && item.lowFanStatus === 'pending_verify'
                      ? <button type="button" className="mkt-link-btn" onClick={() => onOpenTopic(item.topicId)}>查看待核选题</button> : null}
                  </span>
                ))}
              </div>
            ) : null}
            <span className="mkt-caption">待核表示本次处理后仍需人工核对。已有人工核验保留；新同步默认私有，需本人主动分享才进入团队选题。</span>
          </div>
        ) : null}
      </section>
      )}
      {bindOpen ? (
        <ModalDialog
          open
          title="绑定我的抖音"
          description="用抖音 App 扫码授权，或在当前手机打开授权链接。仅本人操作，勿转发他人。"
          onClose={closeBind}
          width={460}
          footer={<button type="button" className="btn btn-secondary" onClick={closeBind}>关闭</button>}
        >
          <div className="mkt-douyin-bind-body">
            {bindState === 'loading' ? <div className="mkt-empty-inline">正在生成二维码…</div> : null}
            {bindState === 'error' ? (
              <div className="mkt-douyin-bind-error">
                <div className="field-error">{bindError || '生成绑定二维码失败，请重试'}</div>
                <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => void startBind()}><RefreshCw size={14} />重新生成</button>
              </div>
            ) : null}
            {bindState === 'success' ? (
              <div className="mkt-douyin-bind-success">
                <CheckCircle2 size={24} />
                <strong>已绑定{boundExpiry ? ` · 有效期至 ${boundExpiry}` : ''}</strong>
                <span className="mkt-caption">{bindSuccessMessage || '抖音绑定成功'}</span>
              </div>
            ) : null}
            {(bindState === 'pending' || bindState === 'expired') && (bindQr || verificationUrl) ? (
              <>
                {bindQr ? <div className={`mkt-douyin-qr${bindState === 'expired' ? ' is-expired' : ''}`}>
                  <img src={bindQr} alt="抖音扫码登录二维码" data-testid="douyin-qr-image" />
                  {bindState === 'expired' ? <span className="mkt-douyin-qr-mask">二维码已过期</span> : null}
                </div> : null}
                {bindState === 'pending' && verificationUrl ? (
                  <div className="mkt-douyin-actions">
                    <a className="btn btn-primary mkt-btn-sm" href={verificationUrl} target="_blank" rel="noopener noreferrer">
                      <ExternalLink size={14} />在本机直接打开授权
                    </a>
                    <CopyButton text={verificationUrl} label="复制授权链接" testId="douyin-copy-authorization" toast={toast} />
                  </div>
                ) : null}
                {bindState === 'pending' ? (
                  <div className="mkt-douyin-bind-status">
                    <span className="mkt-douyin-pulse" />等待扫码确认中…{bindExpiresAt ? `（有效期至 ${formatDateTime(bindExpiresAt)}）` : ''}
                  </div>
                ) : null}
                {bindState === 'expired' ? (
                  <div className="mkt-douyin-bind-error">
                    <span className="mkt-caption">二维码已过期，请重新生成后再扫码。</span>
                    <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => void startBind()}><RefreshCw size={14} />重新生成二维码</button>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </>
  );
}

/* ------------------------------ 工作台 ------------------------------ */

function WorkbenchTab({ data, onOpenTab, onOpenTopic, onNewTopic, onNewTask, onOpenConfig, onChanged, toast }: {
  data: MarketingBootstrap; onOpenTab: (tab: TabKey) => void; onOpenTopic: (id: string) => void; onNewTopic: () => void; onNewTask: () => void; onOpenConfig: () => void;
  onChanged: () => Promise<void> | void; toast: ToastFn;
}) {
  const { actor, overview, config, meta } = data;
  const counts = overview.counts;
  const isMobile = useMediaQuery('(max-width: 767px)');
  return (
    <div className="mkt-tab-body">
      {actor.role === 'manager' ? (
        <div className="mkt-banner mkt-banner-info">
          <Monitor size={15} />
          <span>当前为{actor.departmentLabel}经理视角：仅显示本部门（{lineLabel(actor.department)}）与通用内容；可对可见的选题/模板/对标/宣传任务点评，不可修改公共库。</span>
        </div>
      ) : null}
      <DouyinFavoritesCard onChanged={onChanged} onOpenTopic={onOpenTopic} toast={toast} />
      {/* P2-3：工作台闭环 4 步引导条（纯文字 + 细箭头 + 四边 1px 细框，零左粗竖条） */}
      <div className="mkt-workflow-guide" data-testid="mkt-workflow-guide" role="note" aria-label="营销闭环四步">
        {WORKFLOW_STEPS.map((step, index) => (
          <span className="mkt-workflow-step" key={step}>
            <span className="mkt-workflow-no">{WORKFLOW_NUMS[index]}</span>
            <span>{step}</span>
            {index < WORKFLOW_STEPS.length - 1 ? <span className="mkt-workflow-arrow" aria-hidden="true">→</span> : null}
          </span>
        ))}
      </div>
      <div className="mkt-kpi-grid">
        <button type="button" className="mkt-kpi-card" onClick={() => onOpenTab('topics')}>
          <span>已核实低粉高赞</span>
          <strong>{counts.lowFanVerified}</strong>
          <em>其中优先关注 {counts.preferred} 条</em>
        </button>
        <button type="button" className="mkt-kpi-card is-warn" onClick={() => onOpenTab('topics')}>
          <span>优秀内容候选 · 粉丝待核</span>
          <strong>{counts.pendingVerify}</strong>
          <em>缺粉丝数/约数永不判低粉</em>
        </button>
        <button type="button" className="mkt-kpi-card" onClick={() => onOpenTab('topics')}>
          <span>选题库总数</span>
          <strong>{counts.topics}</strong>
          <em>未达门槛 {counts.notQualified} 条</em>
        </button>
        <button type="button" className="mkt-kpi-card" onClick={() => onOpenTab('tasks')}>
          <span>进行中宣传任务</span>
          <strong>{counts.open}</strong>
          <em>草稿 {counts.draft} · 逾期 {counts.overdue}</em>
        </button>
        <button type="button" className="mkt-kpi-card" onClick={() => onOpenTab('tasks')}>
          <span>待验收宣传任务</span>
          <strong>{counts.pendingReview}</strong>
          <em>经理提交 · 总监验收</em>
        </button>
      </div>

      {/* P0-6：工作台信息顺序前置——推荐选题与待核提醒紧跟紧凑抖音条与 KPI 卡，规则/发布台后置 */}
      <div className="mkt-card-grid-2">
        <section className="card mkt-panel">
          <div className="mkt-panel-head"><h2 className="h2">今日推荐选题</h2><button type="button" className="mkt-link-btn" onClick={() => onOpenTab('topics')}>进入选题库</button></div>
          {overview.recommended.length === 0 ? <div className="mkt-empty-inline">暂无推荐选题，先到选题库录入样本。</div> : (
            <div className="mkt-list">
              {overview.recommended.map((topic) => (
                <div className="mkt-list-row" key={topic.id}>
                  <div className="mkt-list-main">
                    <strong>{topic.title}</strong>
                    <div className="mkt-badges">
                      <LowFanBadge topic={topic} />
                      <Badge tone="neutral">{lineLabel(topic.business_line)}</Badge>
                      <Badge tone="info">评分 {topic.score_total || 0}</Badge>
                    </div>
                    <div className="mkt-caption">粉丝 {displayMetric(topic.author_fans)} · 点赞 {displayMetric(topic.likes)} · {platformLabel(topic.platform)} · {topic.captured_by_name || topic.captured_by}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
        <section className="card mkt-panel">
          <div className="mkt-panel-head"><h2 className="h2">待核提醒 · 待验收</h2></div>
          {overview.pendingVerifyTopics.length === 0 ? <div className="mkt-empty-inline">暂无待核选题。</div> : (
            <div className="mkt-list">
              {overview.pendingVerifyTopics.slice(0, 5).map((topic) => (
                <div className="mkt-list-row" key={topic.id}>
                  <div className="mkt-list-main">
                    <strong>{topic.title}</strong>
                    <div className="mkt-caption">{topic.low_fan_label} · 粉丝 {displayMetric(topic.author_fans)} · 点赞 {displayMetric(topic.likes)}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="mkt-task-brief">
            <strong>待验收宣传任务 {overview.pendingReviewTasks.length} 条</strong>
            {overview.pendingReviewTasks.length === 0 ? <div className="mkt-caption">暂无待验收任务。</div> : overview.pendingReviewTasks.map((task) => (
              <button type="button" key={task.id} className="mkt-link-btn" onClick={() => onOpenTab('tasks')}>
                <Clock size={13} />{task.title} · {task.department_label} · 提交人 {task.submitted_by_name || '—'}
              </button>
            ))}
          </div>
        </section>
      </div>

      {/* P2-3：手机端默认收起底部两张参考大卡；桌面端（>=768px）保持默认展开、隐藏 summary */}
      <details className="mkt-workbench-ref" data-testid="mkt-workbench-ref" open={!isMobile}>
        <summary>门禁规则与麦田发布台（点击展开）</summary>
        <div className="mkt-card-grid-2">
        <section className="card mkt-panel">
          <div className="mkt-panel-head">
            <h2 className="h2">低粉高赞硬门禁</h2>
          </div>
          <div className="mkt-threshold-row">
            <div><span>作者粉丝</span><strong>&lt; {config.thresholds.fansMax.toLocaleString('zh-CN')}</strong><em>优先 &lt; {config.thresholds.fansPreferredMax.toLocaleString('zh-CN')}</em></div>
            <div><span>点赞数</span><strong>≥ {config.thresholds.likesMin.toLocaleString('zh-CN')}</strong><em>精确数字才过关</em></div>
            <div><span>发布时间</span><strong>近 {config.thresholds.withinDays} 天</strong><em>超窗不判低粉</em></div>
          </div>
          <p className="mkt-caption" style={{ marginTop: 10 }}>
            缺粉丝数 → 待核（优秀内容候选·粉丝待核）；约数/区间粉丝跨门槛保留待核；零粉按点赞门槛入选但不除比值；同作品按平台 item id 去重并保留计数历史。每条计数记录来源链接、采集人与采集时点。
          </p>
          <div className="mkt-action-row">
            {actor.canEdit ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={onNewTopic}><Plus size={14} />新建选题</button> : null}
            {actor.canEdit ? <button type="button" className="btn btn-soft mkt-btn-sm" onClick={onNewTask}><Plus size={14} />新建宣传任务</button> : null}
            {actor.canManageConfig ? <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={onOpenConfig}><SlidersHorizontal size={14} />配置权重 / 阈值 / 渠道码</button> : null}
          </div>
        </section>

        <section className="card mkt-panel">
          <div className="mkt-panel-head">
            <h2 className="h2">发布闭环 · 麦田发布台</h2>
            <Badge tone="info">/social-media</Badge>
          </div>
          <p className="mkt-caption">
            人工审核后的内容统一在电脑端 Chrome 打开「麦田发布」：桌面端保留内嵌本机 127.0.0.1:8787 视图（密钥只存浏览器）；手机端只显示引导卡，不加载本机服务。
          </p>
          <div className="mkt-action-row">
            <a className="btn btn-primary mkt-btn-sm" href="/assessment/social-media"><Share2 size={14} />打开麦田发布台</a>
            <span className="mkt-caption">{isMobile ? '手机端：打开后将显示「请在电脑端 Chrome 查看」引导卡' : '桌面端：全宽内嵌麦田（如已保存本机链接）'}</span>
          </div>
          <div className="mkt-quick-links">
            <button type="button" className="mkt-link-btn" onClick={() => onOpenTab('benchmarks')}><Megaphone size={14} />对标账号（{counts.benchmarks}）</button>
            <button type="button" className="mkt-link-btn" onClick={() => onOpenTab('templates')}><FileText size={14} />内容模板（{counts.templates}）</button>
            <button type="button" className="mkt-link-btn" onClick={() => onOpenTab('knowledge')}><BookOpen size={14} />业务知识（{counts.knowledge}）</button>
          </div>
          <div className="mkt-caption">评分口径：{meta.scoreDimensions.map((d) => `${d.label} ${config.weights[d.key as keyof typeof config.weights]}%`).join(' · ')}</div>
        </section>
        </div>
      </details>
    </div>
  );
}

/* ------------------------------ AI 拆解（拆解 + 口播/分镜脚本 + 宣传任务草稿） ------------------------------ */

interface AiTemplateView {
  template: MarketingTemplate;
  breakdown: MarketingAiBreakdown;
  script: MarketingAiDouyinScript;
  meta: MarketingAiBreakdownMeta;
  sourceMaterial?: MarketingSourceMaterial;
  shootSpec?: MarketingShootSpec;
  complianceChecklist?: string[];
}

function findAiTemplateForTopic(templates: MarketingTemplate[], topicId: string): MarketingTemplate | null {
  return templates.find((item) => String(item.name || '').startsWith('AI拆解·') && item.source_asset === `topic:${topicId}`) || null;
}

function parseAiTemplate(template: MarketingTemplate | null): AiTemplateView | null {
  if (!template) return null;
  const structure = (template.structure || {}) as Record<string, unknown>;
  const breakdown = structure.breakdown as MarketingAiBreakdown | undefined;
  const script = structure.script as MarketingAiDouyinScript | undefined;
  if (!breakdown || !script) return null;
  const meta = (structure.meta || {}) as MarketingAiBreakdownMeta;
  return {
    template,
    breakdown: {
      hook3s: Array.isArray(breakdown.hook3s) ? breakdown.hook3s : [],
      structure: Array.isArray(breakdown.structure) ? breakdown.structure : [],
      whyItWorks: Array.isArray(breakdown.whyItWorks) ? breakdown.whyItWorks : [],
      copyablePoints: Array.isArray(breakdown.copyablePoints) ? breakdown.copyablePoints : [],
      fit28du: String(breakdown.fit28du || ''),
      complianceNotes: Array.isArray(breakdown.complianceNotes) ? breakdown.complianceNotes : [],
      xhsRewrite: String(breakdown.xhsRewrite || ''),
      pyqCopy: String(breakdown.pyqCopy || '')
    },
    script: {
      title: String(script.title || ''),
      oralScript: String(script.oralScript || ''),
      storyboard: Array.isArray(script.storyboard) ? script.storyboard : [],
      cta: String(script.cta || '')
    },
    meta,
    sourceMaterial: structure.sourceMaterial as MarketingSourceMaterial | undefined,
    shootSpec: structure.shootSpec as MarketingShootSpec | undefined,
    complianceChecklist: Array.isArray(structure.complianceChecklist) ? structure.complianceChecklist : []
  };
}

function aiListText(items: string[]) {
  return (items || []).map((item, index) => `${index + 1}. ${item}`).join('\n');
}
function aiStoryboardText(shots: MarketingAiDouyinScript['storyboard']) {
  return (shots || []).map((shot) => `镜${shot.shot}｜画面：${shot.visual}｜口播：${shot.voiceover}｜字幕：${shot.subtitle}`).join('\n');
}
function aiOralText(script: MarketingAiDouyinScript) {
  return [`标题：${script.title}`, '', '口播稿：', script.oralScript, '', `CTA：${script.cta}`].join('\n');
}

const AI_SOURCE_LABELS = {
  audio_asr: '已提取视频口播', meta_caption: '仅官方文案', manual: '手动口播', title_only: '仅标题'
};

function shootSpecText(spec: MarketingShootSpec) {
  return [
    `时长 ${spec.durationSeconds ?? '待确认'} 秒`, `出镜 ${spec.persona}`, `场景 ${spec.setting}`,
    `封面 ${spec.coverText}`, spec.hashtags.join(' '), `道具 ${spec.props.join('、')}`,
    `禁拍 ${spec.avoidFilming.join('、')}`, `授权 ${spec.permissions.join('、')}`
  ].join('\n');
}

function fullShootText({ shootSpec, script, complianceChecklist }: AiTemplateView) {
  return [
    shootSpec ? shootSpecText(shootSpec) : '', aiOralText(script), '分镜表', aiStoryboardText(script.storyboard),
    complianceChecklist?.length ? `发布前合规自查\n${aiListText(complianceChecklist)}` : ''
  ].filter(Boolean).join('\n\n');
}

function CopyButton({ text, label = '复制', testId, toast }: { text: string; label?: string; testId: string; toast: ToastFn }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopied(true);
      toast('已复制到剪贴板', 'success');
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast('复制失败，请手动选择文本复制', 'error');
    }
  }
  return (
    <button type="button" className="btn btn-secondary mkt-btn-sm mkt-ai-copy" data-testid={testId} onClick={() => void handleCopy()} aria-label={label}>
      {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? '已复制' : label}
    </button>
  );
}

function AiSection({ title, copyText, testId, toast, children }: {
  title: string; copyText: string; testId: string; toast: ToastFn; children: ReactNode;
}) {
  return (
    <section className="mkt-ai-section" data-testid={`ai-section-${testId}`}>
      <div className="mkt-ai-section-head">
        <h4>{title}</h4>
        <CopyButton text={copyText} testId={`ai-copy-${testId}`} toast={toast} />
      </div>
      <div className="mkt-ai-section-body">{children}</div>
    </section>
  );
}

function AiBreakdownModal({ data, topic, existing, onClose, onChanged, onOpenTasks, toast }: {
  data: MarketingBootstrap;
  topic: MarketingTopic;
  existing: MarketingTemplate | null;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  onOpenTasks: () => void;
  toast: ToastFn;
}) {
  const liveTopic = data.topics.find((item) => item.id === topic.id) || topic;
  const readOnly = !data.actor.canAiBreakdown;
  const isPrivate = liveTopic.visibility === 'private';
  const canDraft = data.actor.canEdit && !isPrivate;
  const [sharing, setSharing] = useState(false);
  const initialView = useMemo(() => parseAiTemplate(existing), [existing]);
  const [view, setView] = useState<AiTemplateView | null>(initialView);
  const [target, setTarget] = useState<MarketingBusinessLine>(initialView?.meta.targetBusinessLine || topic.business_line);
  const [manualTranscript, setManualTranscript] = useState<string | undefined>();
  const source = view?.sourceMaterial;
  const transcript = manualTranscript ?? source?.transcript ?? '';
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draftOpen, setDraftOpen] = useState(false);
  const [draftForm, setDraftForm] = useState<{ department: MarketingBusinessLine; due_date: string; channel_code: string }>({
    department: topic.business_line || 'general',
    due_date: dateAfterDays(7),
    channel_code: ''
  });
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState('');
  const startedRef = useRef(false);
  const draftAttempt = useRef<{ fingerprint: string; requestId: string } | null>(null);
  const draftInFlight = useRef(false);

  const failedRegenerate = useRef(false);

  async function generate(fallback = false, regenerate = false) {
    if (readOnly || loading) return;
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const result = await marketingApi.aiBreakdown(topic.id, {
        ...(fallback ? { fallback: true } : {}),
        ...(regenerate ? { regenerate: true } : {}),
        ...(target !== (view?.meta.targetBusinessLine || topic.business_line) ? { targetBusinessLine: target } : {}),
        ...(manualTranscript !== undefined ? { manualTranscript } : {})
      });
      const nextView: AiTemplateView = {
        template: result.template,
        breakdown: result.breakdown,
        script: result.script,
        meta: result.meta, sourceMaterial: result.sourceMaterial, shootSpec: result.shootSpec,
        complianceChecklist: result.complianceChecklist
      };
      setView(nextView);
      setManualTranscript(undefined);
      if (result.degraded || result.meta?.degraded) {
        setNotice(result.warning || `AI 通道暂不可用，本次为${result.meta?.degradedLabel || '模板降级（非AI）'}结果，可稍后重新生成`);
      }
      toast(result.updated ? 'AI 拆解已更新' : (result.degraded ? '已生成模板降级结果（非AI）' : 'AI 拆解已生成'), result.degraded ? 'info' : 'success');
      await onChanged();
    } catch (requestError) {
      failedRegenerate.current = regenerate;
      setError(errorText(requestError, 'AI 拆解失败，请稍后重试'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    if (!readOnly && !initialView) void generate(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function shareToTeam() {
    if (sharing || !liveTopic.can_share) return;
    setSharing(true);
    setError('');
    try {
      await marketingApi.shareTopic(liveTopic.id, true);
      toast('已分享到团队选题', 'success');
      await onChanged();
    } catch (requestError) {
      setError(errorText(requestError, '分享到团队选题失败，请稍后重试'));
    } finally {
      setSharing(false);
    }
  }

  async function submitDraft() {
    if (draftInFlight.current) return;
    if (isPrivate) { setDraftError('该收藏为私有内容，请先主动分享到团队选题后再生成宣传任务草稿'); return; }
    if (!draftForm.channel_code) { setDraftError('请选择渠道码'); return; }
    draftInFlight.current = true;
    setDraftBusy(true);
    setDraftError('');
    const payload = {
      department: draftForm.department,
      ...(draftForm.due_date ? { due_date: draftForm.due_date } : {}),
      channel_code: draftForm.channel_code,
      ...(view ? { template_id: view.template.id } : {})
    };
    const fingerprint = JSON.stringify(payload);
    const storageKey = `marketing-draft:${data.actor.id}:${topic.id}:${fingerprint}`;
    try {
      let requestId = draftAttempt.current?.fingerprint === fingerprint ? draftAttempt.current.requestId : '';
      try { requestId ||= sessionStorage.getItem(storageKey) || ''; } catch { /* session storage unavailable */ }
      requestId ||= crypto.randomUUID();
      draftAttempt.current = { fingerprint, requestId };
      try { sessionStorage.setItem(storageKey, requestId); } catch { /* use the in-memory attempt */ }
      await marketingApi.generateTaskDraft(topic.id, { ...payload, request_id: requestId });
      try { sessionStorage.removeItem(storageKey); } catch { /* request already succeeded */ }
      draftAttempt.current = null;
      toast('宣传任务草稿已生成（待审草稿，未自动下发）', 'success');
      await onChanged();
      onOpenTasks();
      onClose();
    } catch (requestError) {
      const uncertain = requestError instanceof ApiError && (requestError.status === 0 || requestError.status >= 500);
      setDraftError(uncertain ? '保存结果待确认，请保持当前表单重试。' : errorText(requestError, '生成宣传任务草稿失败'));
    } finally {
      draftInFlight.current = false;
      setDraftBusy(false);
    }
  }

  const channels = data.channels.filter((channel) => channel.active !== false);
  const meta = view?.meta || initialView?.meta || null;
  const activeView = view || (readOnly ? initialView : null);
  const sourceDetails = (
    <details className="mkt-ai-section mkt-ai-source">
      <summary>
        素材来源 <Badge tone={source?.mode === 'audio_asr' || source?.mode === 'manual' ? 'ok' : 'neutral'}>
          {source ? AI_SOURCE_LABELS[source.mode] : topic.notes ? '仅官方文案' : '仅标题'}
        </Badge>
        {source?.durationSeconds ? <span className="mkt-caption">原视频 {source.durationSeconds} 秒</span> : null}
        {source?.transcriptTruncated ? <span className="mkt-caption">口播节选</span> : null}
      </summary>
      {source?.officialCaption || topic.notes ? (
        <div><strong>官方文案</strong><p className="mkt-ai-pre">{source?.officialCaption || topic.notes}</p></div>
      ) : null}
      {readOnly ? (
        transcript ? <pre className="mkt-ai-pre">{transcript}</pre> : null
      ) : (
        <div className="mkt-ai-source-fields">
          <label>
            口播原文
            <textarea className="input" rows={5} maxLength={2600} disabled={loading} value={transcript}
              placeholder="可粘贴口播原文，或校对提取结果"
              onChange={event => setManualTranscript(event.target.value)} />
          </label>
          <label>
            改写目标赛道
            <select className="input" disabled={loading} value={target} onChange={event => setTarget(event.target.value as MarketingBusinessLine)}>
              <option value="yongxun">泳训</option>
              <option value="huiji">会籍</option>
              <option value="general">通用</option>
            </select>
          </label>
          <button type="button" className="btn btn-secondary mkt-btn-sm" disabled={loading}
            onClick={() => void generate(false, true)}>按当前素材和赛道生成</button>
        </div>
      )}
    </details>
  );

  return (
    <ModalDialog
      open
      title={`AI 拆解 · ${topic.title}`}
      description="根据选题素材和门店知识生成口播与分镜，发布前请核对现场与合规要求。"
      onClose={onClose}
      width={1080}
      footer={<>
        <button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>
        {activeView && !readOnly && !loading ? (
          <button type="button" className="btn btn-secondary" data-testid="ai-regenerate-btn" disabled={loading} onClick={() => void generate(false, true)}>
            <RefreshCw size={14} />重新生成
          </button>
        ) : null}
        {activeView && !readOnly && data.actor.canEdit ? (
          <button type="button" className="btn btn-primary" disabled={loading || !canDraft} data-testid="ai-draft-open-btn" title={isPrivate ? '请先分享到团队选题' : ''} onClick={() => { setDraftOpen(true); setDraftError(''); }}>
            <Send size={14} />生成宣传任务草稿
          </button>
        ) : null}
      </>}
    >
      <div className="mkt-ai-body">
        <div className="mkt-ai-topic-facts">
          <span><strong>平台</strong> {platformLabel(topic.platform)}</span>
          <span><strong>业务线</strong> {lineLabel(topic.business_line)}</span>
          <span><strong>作者</strong> {topic.author_name || '—'}</span>
          <span className="tabular"><strong>点赞</strong> {displayMetric(topic.likes)}</span>
          <span data-testid="ai-visibility-fact"><strong>可见范围</strong> {isPrivate ? '私有（仅本人与张浩）' : '团队选题'}</span>
          {topic.source_url ? <a href={topic.source_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={12} />原始来源</a> : null}
        </div>
        {isPrivate ? (
          <div className="mkt-banner mkt-banner-info" data-testid="ai-private-notice">
            <AlertTriangle size={15} />
            <span>该收藏及其 AI 拆解默认私有，仅归属人（{liveTopic.owner_name || liveTopic.created_by_name || '本人'}）与张浩可见。主动分享到团队选题后才能分配给部门并生成宣传任务草稿。</span>
            {liveTopic.can_share ? (
              <button type="button" className="btn btn-primary mkt-btn-sm" disabled={sharing} onClick={() => void shareToTeam()} data-testid="ai-share-topic-btn">
                <Share2 size={13} />{sharing ? '分享中…' : '分享到团队选题'}
              </button>
            ) : null}
          </div>
        ) : null}

        {!activeView ? sourceDetails : null}

        {loading ? (
          <div className="mkt-ai-loading" data-testid="ai-loading">
            <RefreshCw size={18} className="spin" />
            <div>
              <strong>AI 正在拆解选题并生成口播/分镜脚本…</strong>
              <p className="mkt-caption">提取视频口播与生成脚本可能需要数分钟。</p>
            </div>
          </div>
        ) : null}

        {error && !loading ? (
          <div className="mkt-ai-error" role="alert" data-testid="ai-error">
            <div className="mkt-ai-error-head"><AlertTriangle size={16} /><strong>AI 拆解未完成</strong></div>
            <p>{error}</p>
            <div className="mkt-ai-error-actions">
              <button type="button" className="btn btn-primary mkt-btn-sm" data-testid="ai-retry-btn" onClick={() => void generate(false, failedRegenerate.current)}>
                <RefreshCw size={13} />重试
              </button>
              {!readOnly ? (
                <button type="button" className="btn btn-secondary mkt-btn-sm" data-testid="ai-fallback-btn" onClick={() => void generate(true, failedRegenerate.current)}>
                  使用本地模板继续（非AI）
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {notice ? (
          <div className="mkt-ai-warn" role="status" data-testid="ai-degraded-notice">
            <AlertTriangle size={14} /><span>{notice}</span>
            {!readOnly ? (
              <button type="button" className="mkt-link-btn" disabled={loading} onClick={() => void generate(false, true)}>重试 AI 生成</button>
            ) : null}
          </div>
        ) : null}

        {!loading && !activeView && !error && readOnly ? (
          <div className="mkt-ai-empty">该选题暂无 AI 拆解结果。</div>
        ) : null}

        {activeView ? (
          <>
            <div className="mkt-ai-meta" data-testid="ai-meta">
              {meta?.degraded ? (
                <Badge tone="warn">{meta.degradedLabel || '模板降级（非AI）'}</Badge>
              ) : (
                <Badge tone="ok">AI 可拍脚本{meta?.model ? ` · ${meta.model}` : ''}</Badge>
              )}
              {meta?.referenceTemplateName ? <Badge tone="neutral">参考模板：{meta.referenceTemplateName}</Badge> : null}
              {typeof meta?.elapsedMs === 'number' && meta.elapsedMs > 0 && !meta.degraded ? <Badge tone="neutral">耗时 {(meta.elapsedMs / 1000).toFixed(1)}s</Badge> : null}
              <span className="mkt-caption tabular">
                {meta?.generatedByName || meta?.generatedBy || '—'} · {meta?.generatedAt ? formatDateTime(meta.generatedAt) : '—'} · 已存为内容模板「{activeView.template.name}」
              </span>
            </div>

            <div className="mkt-ai-compare" data-testid="ai-compare-layout">
              <div className="mkt-ai-col mkt-ai-col-material">
                {sourceDetails}
                <div className="mkt-ai-group-title">一、选题拆解</div>
                <AiSection title="黄金 3 秒钩子（hook3s）" testId="hook3s" toast={toast} copyText={aiListText(activeView.breakdown.hook3s)}>
                  <ol className="mkt-ai-list">{activeView.breakdown.hook3s.map((item, index) => <li key={index}>{item}</li>)}</ol>
                </AiSection>
                <AiSection title="内容结构（structure）" testId="structure" toast={toast} copyText={aiListText(activeView.breakdown.structure)}>
                  <ol className="mkt-ai-list">{activeView.breakdown.structure.map((item, index) => <li key={index}>{item}</li>)}</ol>
                </AiSection>
                <div className="mkt-ai-grid-2">
                  <AiSection title="为什么有效（whyItWorks）" testId="whyItWorks" toast={toast} copyText={aiListText(activeView.breakdown.whyItWorks)}>
                    <ul className="mkt-ai-list">{activeView.breakdown.whyItWorks.map((item, index) => <li key={index}>{item}</li>)}</ul>
                  </AiSection>
                  <AiSection title="可复制要点（copyablePoints）" testId="copyablePoints" toast={toast} copyText={aiListText(activeView.breakdown.copyablePoints)}>
                    <ul className="mkt-ai-list">{activeView.breakdown.copyablePoints.map((item, index) => <li key={index}>{item}</li>)}</ul>
                  </AiSection>
                </div>
                <AiSection title="契合 28 度业务（fit28du）" testId="fit28du" toast={toast} copyText={activeView.breakdown.fit28du}>
                  {activeView.breakdown.fit28du || '—'}
                </AiSection>
                <AiSection title="合规与隐私提醒（complianceNotes）" testId="complianceNotes" toast={toast} copyText={aiListText(activeView.breakdown.complianceNotes)}>
                  <ul className="mkt-ai-list">{activeView.breakdown.complianceNotes.map((item, index) => <li key={index}>{item}</li>)}</ul>
                </AiSection>
              </div>

              <div className="mkt-ai-col mkt-ai-col-script">
                <div className="mkt-ai-group-title">二、口播 / 分镜脚本与多平台改写</div>
                <div className="mkt-ai-section-head">
                  <strong>拍摄执行稿</strong>
                  <CopyButton text={fullShootText(activeView)} label="复制整份可拍脚本" testId="ai-copy-full-shoot" toast={toast} />
                </div>
                {activeView.shootSpec ? (
                  <AiSection title="拍摄信息" testId="shootSpec" toast={toast} copyText={shootSpecText(activeView.shootSpec)}>
                    <pre className="mkt-ai-pre">{shootSpecText(activeView.shootSpec)}</pre>
                  </AiSection>
                ) : null}
                <AiSection title="抖音口播脚本" testId="oralScript" toast={toast} copyText={aiOralText(activeView.script)}>
                  <div className="mkt-ai-script-title"><strong>标题：</strong>{activeView.script.title || '—'}</div>
                  <pre className="mkt-ai-pre">{activeView.script.oralScript || '—'}</pre>
                  <div><strong>CTA：</strong>{activeView.script.cta || '—'}</div>
                </AiSection>
                <AiSection title="抖音分镜表（storyboard）" testId="storyboard" toast={toast} copyText={aiStoryboardText(activeView.script.storyboard)}>
                  <div className="mkt-ai-shots">
                    {activeView.script.storyboard.map((shot, index) => (
                      <div className="mkt-ai-shot" key={`${shot.shot}-${index}`}>
                        <div className="mkt-ai-shot-no">镜 {shot.shot || index + 1}</div>
                        <div className="mkt-ai-shot-body">
                          <div><span>画面</span>{shot.visual || '—'}</div>
                          <div><span>口播/音效</span>{shot.voiceover || '—'}</div>
                          <div><span>字幕</span>{shot.subtitle || '—'}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </AiSection>
                <div className="mkt-ai-grid-2">
                  {activeView.complianceChecklist?.length ? (
                    <AiSection title="发布前合规自查" testId="complianceChecklist" toast={toast} copyText={aiListText(activeView.complianceChecklist)}>
                      <ul className="mkt-ai-list">{activeView.complianceChecklist.map(item => <li key={item}>{item}</li>)}</ul>
                    </AiSection>
                  ) : null}
                  <AiSection title="小红书改写（xhsRewrite）" testId="xhsRewrite" toast={toast} copyText={activeView.breakdown.xhsRewrite}>
                    <pre className="mkt-ai-pre">{activeView.breakdown.xhsRewrite || '—'}</pre>
                  </AiSection>
                  <AiSection title="朋友圈文案（pyqCopy）" testId="pyqCopy" toast={toast} copyText={activeView.breakdown.pyqCopy}>
                    <pre className="mkt-ai-pre">{activeView.breakdown.pyqCopy || '—'}</pre>
                  </AiSection>
                </div>
              </div>
            </div>
          </>
        ) : null}

        {draftOpen && activeView && !readOnly && data.actor.canEdit && !isPrivate ? (
          <div className="mkt-ai-draft" data-testid="ai-draft-form">
            <div className="mkt-ai-draft-head">
              <strong>生成宣传任务草稿</strong>
              <span className="mkt-caption">仅创建待审草稿（status=draft），不会自动下发；可在「宣传任务」中编辑后下发。</span>
            </div>
            <div className="mkt-ai-draft-form">
              <div>
                <label className="field-label" htmlFor="mkt-ai-draft-dept">部门 *</label>
                <select id="mkt-ai-draft-dept" className="input" data-testid="ai-draft-department" value={draftForm.department} onChange={(e) => setDraftForm((prev) => ({ ...prev, department: e.target.value as MarketingBusinessLine }))}>
                  {data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                </select>
              </div>
              <div>
                <label className="field-label" htmlFor="mkt-ai-draft-due">截止日</label>
                <input id="mkt-ai-draft-due" type="date" className="input" data-testid="ai-draft-due" value={draftForm.due_date} onChange={(e) => setDraftForm((prev) => ({ ...prev, due_date: e.target.value }))} />
              </div>
              <div>
                <label className="field-label" htmlFor="mkt-ai-draft-channel">渠道码 *</label>
                <select id="mkt-ai-draft-channel" className="input" data-testid="ai-draft-channel" value={draftForm.channel_code} onChange={(e) => setDraftForm((prev) => ({ ...prev, channel_code: e.target.value }))}>
                  <option value="">请选择渠道码</option>
                  {channels.map((channel) => (
                    <option key={channel.code} value={channel.code}>{channel.code} · {channel.campaign || lineLabel(channel.department)}</option>
                  ))}
                </select>
              </div>
            </div>
            {draftError ? <div className="field-error" role="alert" data-testid="ai-draft-error">{draftError}</div> : null}
            <div className="mkt-ai-draft-actions">
              <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => setDraftOpen(false)}>收起</button>
              <button type="button" className="btn btn-primary mkt-btn-sm" data-testid="ai-draft-submit-btn" disabled={draftBusy} onClick={() => void submitDraft()}>
                {draftBusy ? '生成中…' : '确认生成草稿'}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}

/* ------------------------------ 选题库 Tab ------------------------------ */

function TopicsTab({ data, onChanged, onOpenTasks, selectedTopic, onOpenTopic, toast }: {
  data: MarketingBootstrap; onChanged: () => Promise<void> | void; onOpenTasks: () => void;
  selectedTopic: string | null; onOpenTopic: (id: string | null) => void; toast: ToastFn;
}) {
  const isMobile = useMediaQuery('(max-width: 767px)');
  const toolbarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selectedTopic) toolbarRef.current?.scrollIntoView({ block: 'center' });
  }, [selectedTopic]);
  const [search, setSearch] = useState('');
  const [gate, setGate] = useState('all');
  const [line, setLine] = useState('all');
  const [status, setStatus] = useState('all');
  const [visibility, setVisibility] = useState('all');
  const [sharingId, setSharingId] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MarketingTopic | null>(null);
  const [aiTopic, setAiTopic] = useState<MarketingTopic | null>(null);
  const [assignTopic, setAssignTopic] = useState<MarketingTopic | null>(null);
  const topics = data.topics.filter((topic) => {
    if (selectedTopic) return topic.id === selectedTopic;
    if (gate !== 'all' && topic.low_fan_status !== gate) return false;
    if (line !== 'all' && topic.business_line !== line) return false;
    if (status !== 'all' && topic.status !== status) return false;
    if (visibility === 'team' && (topic.visibility || 'team') !== 'team') return false;
    if (visibility === 'private' && topic.visibility !== 'private') return false;
    if (search.trim() && !`${topic.title} ${topic.author_name} ${topic.evidence_note} ${topic.notes}`.toLowerCase().includes(search.trim().toLowerCase())) return false;
    return true;
  }).slice().sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));

  async function toggleTopicShare(topic: MarketingTopic) {
    if (sharingId) return;
    const share = topic.visibility === 'private';
    setSharingId(topic.id);
    try {
      const result = await marketingApi.shareTopic(topic.id, share);
      toast(share
        ? `已分享到团队选题${result.templatesUpdated ? `（同步公开 ${result.templatesUpdated} 份 AI 拆解）` : ''}`
        : '已收回为私有，仅本人与张浩可见', 'success');
      await onChanged();
    } catch (error) {
      toast(errorText(error, share ? '分享到团队选题失败' : '收回私有失败'), 'error');
    } finally {
      setSharingId('');
    }
  }

  return (
    <div className="mkt-tab-body">
      <div className="mkt-toolbar" ref={toolbarRef}>
        <div className="mkt-toolbar-left">
          {selectedTopic ? <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => onOpenTopic(null)}>显示全部选题</button> : null}
          <input className="input mkt-search" placeholder="搜索标题 / 作者 / 备注" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select className="input mkt-filter" value={gate} onChange={(e) => setGate(e.target.value)} aria-label="低粉判定筛选">
            <option value="all">全部判定</option>
            <option value="low_fan_verified">已核实低粉高赞</option>
            <option value="pending_verify">优秀内容候选·粉丝待核</option>
            <option value="not_qualified">未达低粉门槛</option>
          </select>
          <select className="input mkt-filter" value={line} onChange={(e) => setLine(e.target.value)} aria-label="业务线筛选">
            <option value="all">全部业务线</option>
            {data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
          <select className="input mkt-filter" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="状态筛选">
            <option value="all">全部状态</option>
            {data.meta.topicStatuses.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
          <select className="input mkt-filter" value={visibility} onChange={(e) => setVisibility(e.target.value)} aria-label="可见范围筛选" data-testid="topic-visibility-filter">
            <option value="all">全部可见范围</option>
            <option value="team">团队选题</option>
            <option value="private">{data.actor.isAdmin ? '私有收藏' : '我的私有收藏'}</option>
          </select>
        </div>
        <div className="mkt-toolbar-right">
          <ExportLinks resources={[{ resource: 'topics', label: '选题库' }]} />
          {data.actor.canEdit ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => { setEditing(null); setFormOpen(true); }}><Plus size={14} />新建选题</button> : null}
        </div>
      </div>
      {topics.length === 0 ? <EmptyState icon={<Lightbulb size={22} />} title="暂无符合条件的选题" description="新建选题时粘贴来源链接即可建选题。粉丝数可稍后补充核验。" /> : (
        <div className="mkt-list">
          {topics.map((topic) => {
            const breakdown = topic.score_breakdown;
            const hasAi = Boolean(findAiTemplateForTopic(data.templates, topic.id));
            const canToggleShare = Boolean(topic.can_share) && (topic.visibility === 'private' || topic.source_type === 'collection' || Boolean(topic.shared_at));
            const isPrivate = topic.visibility === 'private';
            const canEditTopic = data.actor.canEdit || Boolean(topic.is_owner);
            return (
              <article className="card mkt-item-card" key={topic.id} data-testid={`topic-card-${topic.id}`}>
                <div className="mkt-item-head">
                  <div className="mkt-item-title">
                    <h3>{topic.title}</h3>
                    <div className="mkt-badges">
                      <LowFanBadge topic={topic} />
                      <Badge tone="info">{lineLabel(topic.business_line)}</Badge>
                      <Badge tone="neutral">{TOPIC_STATUS_LABELS[topic.status] || topic.status}</Badge>
                      <Badge tone="neutral">{SOURCE_LABELS[topic.source_type] || topic.source_type}</Badge>
                      {isPrivate ? (
                        <Badge tone="warn">{topic.is_owner ? '私有 · 仅本人与张浩可见' : '私有收藏'}</Badge>
                      ) : (topic.source_type === 'collection' && topic.shared_at ? <Badge tone="ok">团队选题 · 已分享</Badge> : null)}
                      {topic.score_total ? <Badge tone="info">评分 {topic.score_total}</Badge> : null}
                      {hasAi ? <Badge tone="ok"><Sparkles size={11} />已有AI拆解</Badge> : null}
                    </div>
                  </div>
                  <div className="mkt-item-actions">
                    {canToggleShare ? (
                      <button type="button" className="btn btn-soft mkt-btn-sm" data-testid="topic-share-btn" disabled={sharingId === topic.id} onClick={() => void toggleTopicShare(topic)}>
                        <Share2 size={13} />{sharingId === topic.id ? '处理中…' : (isPrivate ? '分享到团队选题' : '收回为私有')}
                      </button>
                    ) : null}
                    {data.actor.canEdit && !isPrivate ? (
                      <button type="button" className="btn btn-secondary mkt-btn-sm" data-testid="topic-assign-btn" onClick={() => setAssignTopic(topic)}>
                        <Send size={13} />分配宣传任务
                      </button>
                    ) : null}
                    {data.actor.canAiBreakdown ? (
                      <button type="button" className="btn btn-soft mkt-btn-sm" data-testid="ai-breakdown-btn" onClick={() => setAiTopic(topic)}>
                        <Sparkles size={13} />{hasAi ? 'AI拆解 · 查看' : 'AI拆解'}
                      </button>
                    ) : (hasAi ? (
                      <button type="button" className="btn btn-secondary mkt-btn-sm" data-testid="ai-view-btn" onClick={() => setAiTopic(topic)}>
                        <Sparkles size={13} />查看AI拆解
                      </button>
                    ) : null)}
                    {canEditTopic ? <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => { setEditing(topic); setFormOpen(true); }}><Pencil size={13} />编辑</button> : null}
                  </div>
                </div>
                {/* P2-3：手机端选题卡默认只展示标题 / 核心徽标 / 单行摘要 / 操作按钮；详情与点评收进折叠区 */}
                <div className="mkt-topic-summary" data-testid="mkt-topic-summary">
                  {`${platformLabel(topic.platform)} · ${topic.author_name || '—'} · 粉 ${displayMetric(topic.author_fans)} · 赞 ${displayMetric(topic.likes)} · ${topic.publish_date || '—'}`}
                </div>
                <details className="mkt-topic-more" open={!isMobile}>
                  <summary>展开详情与点评</summary>
                  <div className="mkt-topic-more-body">
                <div className="mkt-meta-grid">
                  <div><span>平台</span><strong>{platformLabel(topic.platform)}</strong></div>
                  <div><span>作者</span><strong>{topic.author_name || '—'}</strong></div>
                  <div><span>粉丝数</span><strong>{displayMetric(topic.author_fans)}</strong></div>
                  <div><span>点赞</span><strong>{displayMetric(topic.likes)}</strong></div>
                  <div><span>赞粉比</span><strong>{topic.low_fan_ratio === null || topic.low_fan_ratio === undefined ? '—' : topic.low_fan_ratio}</strong></div>
                  <div><span>发布日期</span><strong>{topic.publish_date || '—'}</strong></div>
                  <div><span>采集人 / 时点</span><strong>{topic.captured_by_name || topic.captured_by || '—'} · {formatDateTime(topic.captured_at)}</strong></div>
                  <div><span>证据备注</span><strong>{topic.evidence_note || '—'}</strong></div>
                  {isPrivate || topic.shared_at ? <div><span>归属人 / 可见范围</span><strong>{topic.owner_name || '—'} · {isPrivate ? '仅本人与张浩可见' : `团队选题（${topic.shared_at ? formatDateTime(topic.shared_at) : '已分享'}）`}</strong></div> : null}
                </div>
                {topic.low_fan_reasons?.length ? (
                  <div className="mkt-reason-line">
                    <AlertTriangle size={13} />
                    <span>{topic.low_fan_reasons.map((reason) => REASON_LABELS[reason] || reason).join('；')}</span>
                  </div>
                ) : null}
                {topic.source_url ? (
                  <div className="mkt-source-line">
                    <a href={topic.source_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />查看原始来源</a>
                    {topic.platform_item_id ? <span className="mkt-caption mono">作品 ID：{topic.platform_item_id}</span> : null}
                    {topic.count_history?.length ? <span className="mkt-caption">复采记录 {topic.count_history.length} 次（保留历史计数）</span> : null}
                  </div>
                ) : null}
                {topic.notes ? <div className="mkt-notes"><strong>拆解要点：</strong>{topic.notes}</div> : null}
                {breakdown ? (
                  <div className="mkt-score-line">
                    {breakdown.dimensions.map((dim) => <span key={dim.key}>{dim.label} {dim.score}×{dim.weight}%</span>)}
                  </div>
                ) : null}
                <CommentThread data={data} targetType="topic" targetId={topic.id} onChanged={onChanged} toast={toast} />
                  </div>
                </details>
              </article>
            );
          })}
        </div>
      )}
      {formOpen ? <TopicFormModal data={data} topic={editing} onClose={() => setFormOpen(false)} onChanged={onChanged} toast={toast} /> : null}
      {assignTopic ? (
        <TaskFormModal
          data={data}
          task={null}
          presetTopic={assignTopic}
          onClose={() => setAssignTopic(null)}
          onChanged={onChanged}
          toast={toast}
        />
      ) : null}
      {aiTopic ? (
        <AiBreakdownModal
          data={data}
          topic={aiTopic}
          existing={findAiTemplateForTopic(data.templates, aiTopic.id)}
          onClose={() => setAiTopic(null)}
          onChanged={onChanged}
          onOpenTasks={onOpenTasks}
          toast={toast}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------ 对标账号 Tab ------------------------------ */

function BenchmarksTab({ data, onChanged, toast }: { data: MarketingBootstrap; onChanged: () => Promise<void> | void; toast: ToastFn }) {
  const [line, setLine] = useState('all');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MarketingBenchmark | null>(null);
  const items = data.benchmarks.filter((item) => line === 'all' || item.business_line === line);
  return (
    <div className="mkt-tab-body">
      <div className="mkt-toolbar">
        <div className="mkt-toolbar-left">
          <select className="input mkt-filter" value={line} onChange={(e) => setLine(e.target.value)} aria-label="业务线筛选">
            <option value="all">全部业务线</option>
            {data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </div>
        <div className="mkt-toolbar-right">
          <ExportLinks resources={[{ resource: 'benchmarks', label: '对标账号' }]} />
          {data.actor.canEdit ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => { setEditing(null); setFormOpen(true); }}><Plus size={14} />登记对标账号</button> : null}
        </div>
      </div>
      {items.length === 0 ? <EmptyState icon={<Megaphone size={22} />} title="暂无比对账号" description="人工登记公开主页链接、粉丝数与核对时点；缺粉丝数自动标注「粉丝待核」。" /> : (
        <div className="mkt-card-grid-2">
          {items.map((item) => (
            <article className="card mkt-item-card" key={item.id}>
              <div className="mkt-item-head">
                <div className="mkt-item-title">
                  <h3>{item.account_name}</h3>
                  <div className="mkt-badges">
                    <Badge tone={item.followers_status === 'verified' ? 'ok' : 'warn'}>{item.followers_label || (item.followers_status === 'verified' ? '粉丝已核实' : '粉丝待核')}</Badge>
                    <Badge tone="info">{platformLabel(item.platform)}</Badge>
                    <Badge tone="neutral">{lineLabel(item.business_line)}</Badge>
                    {item.category ? <Badge tone="neutral">{item.category}</Badge> : null}
                  </div>
                </div>
                {data.actor.canEdit ? <div className="mkt-item-actions"><button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => { setEditing(item); setFormOpen(true); }}><Pencil size={13} />编辑</button></div> : null}
              </div>
              <div className="mkt-meta-grid">
                <div><span>粉丝数</span><strong>{displayMetric(item.followers)}</strong></div>
                <div><span>获赞总数</span><strong>{displayMetric(item.likes_total)}</strong></div>
                <div><span>账号 ID</span><strong>{item.account_id || '—'}</strong></div>
                <div><span>来源</span><strong>{item.source === 'manual' ? '人工登记' : item.source}</strong></div>
                <div><span>核对人 / 时点</span><strong>{item.captured_by_name || item.captured_by || '—'} · {formatDateTime(item.last_checked_at || item.captured_at)}</strong></div>
              </div>
              {item.notes ? <div className="mkt-notes"><strong>拆解要点：</strong>{item.notes}</div> : null}
              <div className="mkt-source-line">
                <a href={item.url} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />公开主页</a>
                {item.evidence_url ? <a href={item.evidence_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />证据链接</a> : null}
              </div>
              <CommentThread data={data} targetType="benchmark" targetId={item.id} onChanged={onChanged} toast={toast} />
            </article>
          ))}
        </div>
      )}
      {formOpen ? <BenchmarkFormModal data={data} benchmark={editing} onClose={() => setFormOpen(false)} onChanged={onChanged} toast={toast} /> : null}
    </div>
  );
}

/* ------------------------------ 内容模板 Tab ------------------------------ */

function renderStructure(structure: Record<string, unknown>) {
  const entries = Object.entries(structure || {}).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (!entries.length) return null;
  return (
    <div className="mkt-structure">
      {entries.map(([key, value]) => (
        <div key={key} className="mkt-structure-row">
          <span className="mkt-structure-key">{key}</span>
          {Array.isArray(value) ? (
            <div className="mkt-structure-list">
              {value.map((row, index) => (
                <div key={index} className="mkt-caption">{typeof row === 'object' && row ? Object.entries(row as Record<string, unknown>).map(([k, v]) => `${k}: ${String(v)}`).join(' · ') : String(row)}</div>
              ))}
            </div>
          ) : <span>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</span>}
        </div>
      ))}
    </div>
  );
}

function TemplatesTab({ data, onChanged, toast, onUseTemplate }: { data: MarketingBootstrap; onChanged: () => Promise<void> | void; toast: ToastFn; onUseTemplate: (templateId: string) => void }) {
  const [platform, setPlatform] = useState('all');
  const [format, setFormat] = useState('all');
  const [line, setLine] = useState('all');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MarketingTemplate | null>(null);
  const items = data.templates.filter((item) => (
    (platform === 'all' || item.platform === platform) && (format === 'all' || item.format === format) && (line === 'all' || item.business_line === line)
  ));
  return (
    <div className="mkt-tab-body">
      <div className="mkt-toolbar">
        <div className="mkt-toolbar-left">
          <select className="input mkt-filter" value={platform} onChange={(e) => setPlatform(e.target.value)} aria-label="平台筛选">
            <option value="all">全部平台</option>
            {data.meta.templatePlatforms.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
          <select className="input mkt-filter" value={format} onChange={(e) => setFormat(e.target.value)} aria-label="形式筛选">
            <option value="all">全部形式</option>
            {data.meta.templateFormats.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <select className="input mkt-filter" value={line} onChange={(e) => setLine(e.target.value)} aria-label="业务线筛选">
            <option value="all">全部业务线</option>
            {data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </div>
        <div className="mkt-toolbar-right">
          <ExportLinks resources={[{ resource: 'templates', label: '内容模板' }]} />
          {data.actor.canEdit ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => { setEditing(null); setFormOpen(true); }}><Plus size={14} />新建模板</button> : null}
        </div>
      </div>
      {items.length === 0 ? <EmptyState icon={<FileText size={22} />} title="暂无内容模板" description="可新建抖音口播、分镜、小红书图文、朋友圈等模板。" /> : (
        <div className="mkt-list">
          {items.map((item) => (
            <article className="card mkt-item-card" key={item.id}>
              <div className="mkt-item-head">
                <div className="mkt-item-title">
                  <h3>{item.name}</h3>
                  <div className="mkt-badges">
                    <Badge tone="info">{platformLabel(item.platform)}</Badge>
                    <Badge tone="neutral">{item.format}</Badge>
                    <Badge tone="neutral">{lineLabel(item.business_line)}</Badge>
                    {String(item.name || '').startsWith('AI拆解·') ? <Badge tone="ok"><Sparkles size={11} />AI拆解</Badge> : null}
                    {item.is_private ? <Badge tone="warn">私有 · 仅归属人与张浩可见</Badge> : null}
                    {item.status !== 'active' ? <Badge tone="warn">{item.status === 'draft' ? '草稿' : '已归档'}</Badge> : null}
                  </div>
                </div>
                <div className="mkt-item-actions">
                  {data.actor.canEdit && !item.is_private ? <button type="button" className="btn btn-soft mkt-btn-sm" onClick={() => onUseTemplate(item.id)}><Plus size={13} />用此模板建任务</button> : null}
                  {data.actor.canEdit ? <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => { setEditing(item); setFormOpen(true); }}><Pencil size={13} />编辑</button> : null}
                </div>
              </div>
              {renderStructure(item.structure)}
              {item.body_md ? <pre className="mkt-template-body">{item.body_md}</pre> : null}
              <div className="mkt-caption">来源资产：{item.source_asset || '—'} · 更新：{item.updated_by || '—'} · {formatDateTime(item.updated_at)}</div>
              <CommentThread data={data} targetType="template" targetId={item.id} onChanged={onChanged} toast={toast} />
            </article>
          ))}
        </div>
      )}
      {formOpen ? <TemplateFormModal data={data} template={editing} onClose={() => setFormOpen(false)} onChanged={onChanged} toast={toast} /> : null}
    </div>
  );
}

/* ------------------------------ 宣传任务 Tab ------------------------------ */

function TasksTab({ data, onChanged, toast }: { data: MarketingBootstrap; onChanged: () => Promise<void> | void; toast: ToastFn }) {
  const [statusFilter, setStatusFilter] = useState('all');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MarketingTask | null>(null);
  const [submitTask, setSubmitTask] = useState<MarketingTask | null>(null);
  const [reviewTask, setReviewTask] = useState<MarketingTask | null>(null);
  const [busyId, setBusyId] = useState('');
  const [scriptTask, setScriptTask] = useState<{ topic: MarketingTopic; template: MarketingTemplate } | null>(null);
  const tasks = data.tasks.filter((task) => statusFilter === 'all' || task.status === statusFilter)
    .slice().sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));

  async function patchTask(task: MarketingTask, body: Record<string, unknown>, successText: string) {
    if (busyId) return;
    setBusyId(task.id);
    try {
      await marketingApi.updateTask(task.id, body);
      toast(successText, 'success');
      await onChanged();
    } catch (error) { toast(errorText(error, '任务操作失败'), 'error'); }
    finally { setBusyId(''); }
  }

  const isManager = data.actor.role === 'manager';

  return (
    <div className="mkt-tab-body">
      <div className="mkt-toolbar">
        <div className="mkt-toolbar-left">
          <select className="input mkt-filter" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="状态筛选">
            <option value="all">全部状态</option>
            {(Object.keys(TASK_STATUS_LABELS) as MarketingTaskStatus[]).map((status) => <option key={status} value={status}>{TASK_STATUS_LABELS[status]}</option>)}
          </select>
          <span className="mkt-caption">草稿 {data.taskCounts.draft} · 进行中 {data.taskCounts.open} · 待验收 {data.taskCounts.pendingReview} · 已完成 {data.taskCounts.done}{data.taskCounts.overdue ? ` · 逾期 ${data.taskCounts.overdue}` : ''}</span>
        </div>
        <div className="mkt-toolbar-right">
          <ExportLinks resources={[{ resource: 'tasks', label: '宣传任务' }]} />
          {data.actor.canEdit ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => { setEditing(null); setFormOpen(true); }}><Plus size={14} />新建宣传任务</button> : null}
        </div>
      </div>
      {isManager ? <div className="mkt-banner mkt-banner-info"><AlertTriangle size={15} /><span>经理视角：仅显示本部门及通用宣传任务；分配至本部门的进行中任务可提交验收（接收并回传完成成果与凭据），由总监验收。</span></div> : null}
      {!isManager ? <div className="mkt-banner mkt-banner-info"><AlertTriangle size={15} /><span>分配与接收：分享到团队选题后，可将选题「分配宣传任务」到部门/责任人；部门经理在「宣传任务」中接收并提交验收，总监验收关闭。</span></div> : null}
      {tasks.length === 0 ? <EmptyState icon={<CheckCircle2 size={22} />} title="暂无宣传任务" description={data.actor.canEdit ? '点击「新建宣传任务」关联选题、模板、部门、渠道码与截止日。' : '等待市场部同事派发本部门宣传任务。'} /> : (
        <div className="mkt-list">
          {tasks.map((task) => {
            const topic = data.topics.find(item => item.id === task.topic_id);
            const template = data.templates.find(item => item.id === task.template_id);
            const linkedScript = topic && template && parseAiTemplate(template) ? { topic, template } : null;
            const canReview = data.actor.isAdmin && task.status === 'pending_review';
            const canClose = data.actor.isAdmin && (task.status === 'open' || task.status === 'pending_review');
            const canReopen = data.actor.isAdmin && (task.status === 'canceled' || task.status === 'done');
            const canEdit = data.actor.canEdit && (task.status === 'draft' || task.status === 'open');
            const canSubmit = isManager && task.status === 'open';
            const canCancel = data.actor.canEdit && ['draft', 'open', 'pending_review'].includes(task.status);
            return (
              <article className="card mkt-item-card" key={task.id}>
                <div className="mkt-item-head">
                  <div className="mkt-item-title">
                    <h3>{task.title}</h3>
                    <div className="mkt-badges">
                      <TaskStatusBadge status={task.status} />
                      {topic?.low_fan_status === 'pending_verify' ? <Badge tone="warn">粉丝待核</Badge> : null}
                      <Badge tone="info">{task.department_label || lineLabel(task.department)}</Badge>
                      {task.due_date ? <Badge tone={task.is_overdue ? 'danger' : 'neutral'}><Clock size={12} />{task.is_overdue ? `已逾期 ${task.due_date}` : `截止 ${task.due_date}`}</Badge> : null}
                      {task.visibility === 'director_only' ? <Badge tone="warn">仅总监可见</Badge> : null}
                      {task.channel_code ? <Badge tone="ok" >{task.channel_code}</Badge> : null}
                    </div>
                  </div>
                  <div className="mkt-item-actions">
                    {linkedScript ? (
                      <button type="button" className="btn btn-soft mkt-btn-sm" onClick={() => setScriptTask(linkedScript)}>
                        <FileText size={13} />查看可拍脚本
                      </button>
                    ) : null}
                    {canSubmit ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => setSubmitTask(task)}><Send size={13} />提交验收</button> : null}
                    {canReview ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => setReviewTask(task)}><CheckCircle2 size={13} />验收</button> : null}
                    {canEdit ? <button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => { setEditing(task); setFormOpen(true); }}><Pencil size={13} />编辑</button> : null}
                    {data.actor.canEdit && task.status === 'draft' ? <button type="button" className="btn btn-soft mkt-btn-sm" disabled={busyId === task.id} onClick={() => void patchTask(task, { action: 'publish' }, '宣传任务已下发')}><Send size={13} />下发</button> : null}
                    {data.actor.canEdit && task.status === 'draft' ? <button type="button" className="btn btn-secondary mkt-btn-sm" disabled={busyId === task.id} onClick={() => void patchTask(task, { action: 'discard_draft' }, '草稿已丢弃')}>丢弃</button> : null}
                    {canCancel ? <button type="button" className="btn btn-danger-ghost mkt-btn-sm" disabled={busyId === task.id} onClick={() => void patchTask(task, { action: 'cancel' }, '宣传任务已取消')}>取消</button> : null}
                    {canClose ? <button type="button" className="btn btn-secondary mkt-btn-sm" disabled={busyId === task.id} onClick={() => void patchTask(task, { action: 'close' }, '宣传任务已直接关闭')}>直接关闭</button> : null}
                    {canReopen ? <button type="button" className="btn btn-secondary mkt-btn-sm" disabled={busyId === task.id} onClick={() => void patchTask(task, { action: 'reopen' }, '宣传任务已重开')}>重开</button> : null}
                  </div>
                </div>
                {task.detail ? <div className="mkt-notes">{task.detail}</div> : null}
                <div className="mkt-meta-grid">
                  <div><span>关联选题</span><strong>{task.topic_title || '—'}</strong></div>
                  <div><span>关联模板</span><strong>{task.template_name || '—'}</strong></div>
                  <div><span>渠道码</span><strong>{task.channel_code ? `${task.channel_code}${task.channel_campaign ? ` · ${task.channel_campaign}` : ''}` : '—'}</strong></div>
                  <div><span>责任人（分配）</span><strong>{task.assignee_user_id || '部门负责人跟进'}</strong></div>
                  <div><span>创建人 / 时间</span><strong>{task.created_by_name || task.created_by || '—'} · {formatDateTime(task.created_at)}</strong></div>
                </div>
                {task.submit_note || task.evidence ? (
                  <div className="mkt-submit-box">
                    <div><strong>成果说明：</strong>{task.submit_note || '—'}</div>
                    <div><strong>核查凭据：</strong>{task.evidence || '—'}</div>
                    <div className="mkt-caption">提交人：{task.submitted_by_name || task.submitted_by || '—'} · {task.submitted_at ? formatDateTime(task.submitted_at) : '—'}</div>
                  </div>
                ) : null}
                {task.review_note ? (
                  <div className={`mkt-review-box${task.status === 'done' ? ' is-ok' : ' is-returned'}`}>
                    {task.status === 'done' ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                    <div><strong>验收意见：</strong>{task.review_note}{task.reviewed_by_name ? `（${task.reviewed_by_name} · ${task.reviewed_at ? formatDateTime(task.reviewed_at) : ''}）` : ''}</div>
                  </div>
                ) : null}
                {task.review_note && task.status === 'done' ? null : null}
                <CommentThread data={data} targetType="task" targetId={task.id} onChanged={onChanged} toast={toast} />
              </article>
            );
          })}
        </div>
      )}
      {scriptTask ? (
        <AiBreakdownModal data={data} topic={scriptTask.topic} existing={scriptTask.template}
          onClose={() => setScriptTask(null)} onChanged={onChanged} onOpenTasks={() => {}} toast={toast} />
      ) : null}
      {formOpen ? <TaskFormModal data={data} task={editing} onClose={() => setFormOpen(false)} onChanged={onChanged} toast={toast} /> : null}
      {submitTask ? <SubmitModal data={data} task={submitTask} onClose={() => setSubmitTask(null)} onChanged={onChanged} toast={toast} /> : null}
      {reviewTask ? <ReviewModal task={reviewTask} onClose={() => setReviewTask(null)} onChanged={onChanged} toast={toast} /> : null}
    </div>
  );
}

/* ------------------------------ 业务知识 Tab ------------------------------ */

function KnowledgeTab({ data, onChanged, toast }: { data: MarketingBootstrap; onChanged: () => Promise<void> | void; toast: ToastFn }) {
  const [category, setCategory] = useState('all');
  const [line, setLine] = useState('all');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MarketingKnowledge | null>(null);
  const items = data.knowledge.filter((item) => (category === 'all' || item.category === category) && (line === 'all' || item.business_line === line));
  return (
    <div className="mkt-tab-body">
      <div className="mkt-toolbar">
        <div className="mkt-toolbar-left">
          <select className="input mkt-filter" value={category} onChange={(e) => setCategory(e.target.value)} aria-label="知识分类筛选">
            <option value="all">全部分类</option>
            {data.meta.knowledgeCategories.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <select className="input mkt-filter" value={line} onChange={(e) => setLine(e.target.value)} aria-label="业务线筛选">
            <option value="all">全部业务线</option>
            {data.meta.businessLines.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </div>
        <div className="mkt-toolbar-right">
          <ExportLinks resources={[{ resource: 'knowledge', label: '业务知识' }]} />
          {data.actor.canEdit ? <button type="button" className="btn btn-primary mkt-btn-sm" onClick={() => { setEditing(null); setFormOpen(true); }}><Plus size={14} />新增业务知识</button> : null}
        </div>
      </div>
      {items.length === 0 ? <EmptyState icon={<BookOpen size={22} />} title="暂无业务知识" description="业务知识种子含四赛道关键词/痛点/卖点与 28 度产品/课程/水质/师资/常见问题/合规词。" /> : (
        <div className="mkt-card-grid-2">
          {items.map((item) => (
            <article className="card mkt-item-card" key={item.id}>
              <div className="mkt-item-head">
                <div className="mkt-item-title">
                  <h3>{item.title}</h3>
                  <div className="mkt-badges">
                    <Badge tone={item.category === '四赛道' ? 'info' : 'neutral'}>{item.category}</Badge>
                    <Badge tone="neutral">{lineLabel(item.business_line)}</Badge>
                    {item.status !== 'active' ? <Badge tone="warn">{item.status === 'draft' ? '草稿' : '已归档'}</Badge> : null}
                  </div>
                </div>
                {data.actor.canEdit ? <div className="mkt-item-actions"><button type="button" className="btn btn-secondary mkt-btn-sm" onClick={() => { setEditing(item); setFormOpen(true); }}><Pencil size={13} />编辑</button></div> : null}
              </div>
              <div className="mkt-knowledge-content">{item.content}</div>
              <div className="mkt-caption">来源：{item.source || '—'} · 更新：{item.updated_by || '—'} · {formatDateTime(item.updated_at)}</div>
            </article>
          ))}
        </div>
      )}
      {formOpen ? <KnowledgeFormModal data={data} item={editing} onClose={() => setFormOpen(false)} onChanged={onChanged} toast={toast} /> : null}
    </div>
  );
}

/* ------------------------------ 主页面 ------------------------------ */

export default function MarketingPage() {
  const toast = useToast();
  const [data, setData] = useState<MarketingBootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<TabKey>(() => {
    const query = new URLSearchParams(window.location.search).get('tab');
    return TAB_DEFS.some((item) => item.key === query) ? query as TabKey : 'workbench';
  });
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [topicForm, setTopicForm] = useState(false);
  const [taskForm, setTaskForm] = useState<{ presetTemplateId?: string } | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [configVersion, setConfigVersion] = useState(0);

  const load = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true); else setLoading(true);
    try {
      const result = await marketingApi.bootstrap();
      setData(result);
      setError('');
    } catch (requestError) {
      setError(errorText(requestError, '营销增长中心数据加载失败'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(false); }, [load]);

  const onChanged = useCallback(async () => {
    try {
      const result = await marketingApi.bootstrap();
      setData(result);
    } catch { /* 静默刷新失败保留旧数据 */ }
  }, []);

  if (loading && !data) {
    return (
      <div className="mkt-page">
        <PageHeader title="营销增长" subtitle="正在加载选题库、对标账号、内容模板、宣传任务与业务知识…" />
        <div className="card"><SkeletonRows rows={6} /></div>
      </div>
    );
  }
  if (error && !data) {
    return (
      <div className="mkt-page">
        <PageHeader title="营销增长" actions={<button type="button" className="btn btn-secondary" onClick={() => void load(false)}><RefreshCw size={15} />重试</button>} />
        <div className="card"><div className="field-error">{error}</div></div>
      </div>
    );
  }
  if (!data) return null;

  const tabCount = (key: TabKey): number | undefined => {
    if (key === 'topics') return data.topics.length;
    if (key === 'benchmarks') return data.benchmarks.length;
    if (key === 'templates') return data.templates.length;
    if (key === 'tasks') return data.tasks.filter((task) => ['draft', 'open', 'pending_review'].includes(task.status)).length;
    if (key === 'knowledge') return data.knowledge.length;
    return undefined;
  };

  return (
    <div className="mkt-page">
      <PageHeader
        title="营销增长"
        subtitle={<>
          {data.actor.name} · {data.actor.roleLabel}
          {data.actor.role === 'manager' ? ` · ${data.actor.departmentLabel}` : ''}
          {data.actor.isMarketing ? '（可编辑营销公共库）' : ''}
        </>}
        actions={<>
          <button type="button" className="btn btn-secondary" disabled={refreshing} onClick={() => void load(true)}>
            <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />刷新
          </button>
          <a className="btn btn-secondary" href={marketingApi.exportUrl('all', 'json')} download><Download size={15} />导出全部 JSON</a>
        </>}
      />
      <div className="mkt-tabs" role="tablist" aria-label="营销增长中心导航">
        {TAB_DEFS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className={`mkt-tab${tab === item.key ? ' active' : ''}`}
            onClick={() => { setSelectedTopic(null); setTab(item.key); }}
          >
            {item.icon}
            <span>{item.label}</span>
            {typeof tabCount(item.key) === 'number' ? <em>{tabCount(item.key)}</em> : null}
          </button>
        ))}
      </div>

      {tab === 'workbench' ? (
        <WorkbenchTab
          data={data}
          onOpenTab={setTab}
          onOpenTopic={(id) => { setSelectedTopic(id); setTab('topics'); }}
          onNewTopic={() => setTopicForm(true)}
          onNewTask={() => setTaskForm({})}
          onOpenConfig={() => setConfigOpen(true)}
          onChanged={onChanged}
          toast={toast}
        />
      ) : null}
      {tab === 'topics' ? <TopicsTab data={data} selectedTopic={selectedTopic} onOpenTopic={setSelectedTopic} onChanged={onChanged} onOpenTasks={() => setTab('tasks')} toast={toast} /> : null}
      {tab === 'benchmarks' ? <BenchmarksTab data={data} onChanged={onChanged} toast={toast} /> : null}
      {tab === 'templates' ? <TemplatesTab data={data} onChanged={onChanged} toast={toast} onUseTemplate={(templateId) => setTaskForm({ presetTemplateId: templateId })} /> : null}
      {tab === 'tasks' ? <TasksTab data={data} onChanged={onChanged} toast={toast} /> : null}
      {tab === 'knowledge' ? <KnowledgeTab data={data} onChanged={onChanged} toast={toast} /> : null}

      {topicForm ? <TopicFormModal data={data} topic={null} onClose={() => setTopicForm(false)} onChanged={onChanged} toast={toast} /> : null}
      {taskForm ? <TaskFormModal key={configVersion} data={data} task={null} presetTemplateId={taskForm.presetTemplateId} onClose={() => { setTaskForm(null); setConfigVersion((v) => v + 1); }} onChanged={onChanged} toast={toast} /> : null}
      {configOpen ? <ConfigModal data={data} onClose={() => setConfigOpen(false)} onChanged={onChanged} toast={toast} /> : null}
    </div>
  );
}
