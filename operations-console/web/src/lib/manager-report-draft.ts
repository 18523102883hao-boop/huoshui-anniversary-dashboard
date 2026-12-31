/**
 * 经理日报 · 红条 / 一线异常 → 追办草稿（三段式人工确认门禁）纯函数：
 * - 只负责“预填草稿”与“确认后入待审草稿箱”的纯数据变换，不发起任何网络请求；
 * - 点击「生成追办草稿」仅在浏览器内预填，取消零写入；
 * - 人工确认后才调用既有 POST /api/tasks（status='draft'，不自动下发、不发送消息）；
 * - 去重键确定性生成（同一红条 / 同一截点同一部门恒等），长度 <= 160；
 * - 冻结后端 validateSourceDedupeKey 仅接受 [A-Za-z0-9:_.-] 且 8–160 位，
 *   而真实红条 id 与部门名含中文（如「cross-泳训部-2026-12-18-2026-12-19」「泳训部」），
 *   因此对含非安全字符的片段做确定性、可逆且无冲突的转义（全 ASCII 片段原样保留，键与规格字面一致）。
 */
import type { ManagerCardItem, ManagerReportRedBanner } from './types';

export type ManagerDraftKind = 'banner' | 'alerts';
export type ManagerDraftVisibility = 'team' | 'director_only';

export const MANAGER_DRAFT_SOURCE_TITLE = '经理日报 · 追办草稿';
export const MANAGER_DRAFT_WARNING = '未点击确认前不会写入任何内容；确认后仅存入任务盯办『待审草稿箱』，不会自动下发或发送消息。';
export const MANAGER_DRAFT_KEY_MAX = 160;

const TITLE_MAX = 160;
const DETAIL_MAX = 1000;
const DEDUPE_KEY_RE = /^[A-Za-z0-9:_.-]+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const RED_BANNER_KIND_LABELS: Record<ManagerReportRedBanner['kind'], string> = {
  cross_day_shift: '跨日疑似错位',
  daily_diff: '凭证待核',
  mtd_diff: '月累待核',
  target_diff: '重复模板目标差',
  report_unmatched: '快报跨日差异',
  daily_variance: '同步日差额'
};

export interface ManagerDraftFields {
  title: string;
  detail: string;
  dueDate: string;
  visibility: ManagerDraftVisibility;
}

export interface ManagerDraft extends ManagerDraftFields {
  kind: ManagerDraftKind;
  sourceDedupeKey: string;
  sourceTitle: string;
}

export interface ManagerDraftCreatePayload {
  title: string;
  detail: string;
  assigneeUserIds: string[];
  visibility: ManagerDraftVisibility;
  status: 'draft';
  dueDate: string | null;
  sourceType: 'chat';
  sourceTitle: string;
  sourceDedupeKey: string;
}

export function redBannerLabel(kind: ManagerReportRedBanner['kind']): string {
  return RED_BANNER_KIND_LABELS[kind] || kind;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 截止日默认取截点次日（YYYY-MM-DD，按 UTC 日历做纯日期加法，避免时区偏移） */
export function nextDayDate(asOfDate: string): string {
  const match = DATE_RE.exec(String(asOfDate ?? '').trim());
  if (!match) return '';
  const base = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1));
  if (Number.isNaN(base.getTime())) return '';
  return `${base.getUTCFullYear()}-${pad2(base.getUTCMonth() + 1)}-${pad2(base.getUTCDate())}`;
}

/** 校验 YYYY-MM-DD 是否为真实日历日期（空串表示允许清空截止日） */
export function isValidDateString(value: string): boolean {
  const match = DATE_RE.exec(String(value ?? '').trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** 去重键格式（与冻结后端 validateSourceDedupeKey 完全一致） */
export function isValidDedupeKey(value: string): boolean {
  const text = String(value ?? '');
  return text.length >= 8 && text.length <= MANAGER_DRAFT_KEY_MAX && DEDUPE_KEY_RE.test(text);
}

/**
 * 片段安全转义：仅保留 [A-Za-z0-9.-]，其余字符编码为 `_u<hex>_`，字面下划线转义为 `__`。
 * 该映射对任意字符串单射（解码唯一），全 ASCII 安全片段原样输出。
 */
export function encodeDedupeSegment(value: string): string {
  const text = String(value ?? '');
  let out = '';
  for (const ch of text) {
    if (/^[A-Za-z0-9.-]$/.test(ch)) {
      out += ch;
    } else if (ch === '_') {
      out += '__';
    } else {
      out += `_u${(ch.codePointAt(0) || 0).toString(16)}_`;
    }
  }
  return out;
}

/** FNV-1a 64 位稳定哈希（超长截断时用于防止碰撞，纯确定性实现） */
function stableHash64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** 超长去重键确定性截断：保留前缀 + 稳定哈希后缀，最终长度恰为 160 */
export function capDedupeKey(raw: string): string {
  const text = String(raw ?? '');
  if (text.length <= MANAGER_DRAFT_KEY_MAX) return text;
  const suffix = stableHash64(text);
  return `${text.slice(0, MANAGER_DRAFT_KEY_MAX - suffix.length - 1)}:${suffix}`;
}

/** 核账红条去重键：mgr-report:banner:${banner.id}（含中文 id 做确定性 ASCII 转义） */
export function bannerDedupeKey(banner: Pick<ManagerReportRedBanner, 'id'>): string {
  return capDedupeKey(`mgr-report:banner:${encodeDedupeSegment(banner.id)}`);
}

/** 一线异常去重键：mgr-report:alerts:${asOfDate}:${dept}（含中文部门名做确定性 ASCII 转义） */
export function alertsDedupeKey(asOfDate: string, dept: string): string {
  return capDedupeKey(`mgr-report:alerts:${String(asOfDate ?? '').trim()}:${encodeDedupeSegment(dept)}`);
}

/** 一线三类异常总人数（漏报 + 连续 0 单 + 高过程低成交） */
export function alertsTotal(manager: Pick<ManagerCardItem, 'frontlineAlerts'>): number {
  const alerts = manager?.frontlineAlerts;
  if (!alerts) return 0;
  return (alerts.missedYesterday?.length || 0)
    + (alerts.zeroDealStreak3d?.length || 0)
    + (alerts.highActivityLowSales?.length || 0);
}

/** 红条 → 预填草稿（标题、依据正文、默认次日截止、团队公开、确定性去重键） */
export function buildBannerDraft(overview: { asOfDate: string }, banner: ManagerReportRedBanner): ManagerDraft {
  const label = redBannerLabel(banner.kind);
  const lines: string[] = [
    `汇报日期：${banner.date}`,
    `核账截点：${overview.asOfDate}`,
    `部门：${banner.dept} ｜ 经理：${banner.managerName}`,
    `异常类型：${label}`,
    `差额：${banner.diffAmount || '待核'}`
  ];
  if (banner.headline) lines.push(`摘要：${banner.headline}`);
  if (banner.details?.managerReported) lines.push(`经理/快报口径：${banner.details.managerReported}`);
  if (banner.details?.systemCalculated) lines.push(`系统口径：${banner.details.systemCalculated}`);
  const clues = banner.details?.dealClues || [];
  if (clues.length > 0) {
    lines.push('逐单与核对线索：');
    clues.forEach((clue, index) => lines.push(`${index + 1}. ${clue}`));
  }
  lines.push('备注：差额核清前不自动对齐、不自动改目标、不自动扣分；请经理逐单核实后反馈。');
  const fallbackTitle = `${label}｜${banner.dept}·${banner.managerName}`;
  return {
    kind: 'banner',
    title: clip(`核账追办｜${banner.headline || fallbackTitle}`, TITLE_MAX),
    detail: clip(lines.join('\n'), DETAIL_MAX),
    dueDate: nextDayDate(overview.asOfDate),
    visibility: 'team',
    sourceDedupeKey: bannerDedupeKey(banner),
    sourceTitle: MANAGER_DRAFT_SOURCE_TITLE
  };
}

/** 一线异常 → 预填草稿（汇报日期、部门、经理、漏报 / 连续 0 单 / 高过程低成交名单） */
export function buildAlertsDraft(asOfDate: string, manager: ManagerCardItem): ManagerDraft {
  const alerts = manager.frontlineAlerts;
  const missed = alerts?.missedYesterday || [];
  const zero = alerts?.zeroDealStreak3d || [];
  const high = alerts?.highActivityLowSales || [];
  const lines: string[] = [
    `汇报日期：${manager.submission?.latestReportDate || asOfDate}`,
    `核账截点：${asOfDate}`,
    `部门：${manager.dept} ｜ 经理：${manager.managerName}`,
    `异常汇总：漏报 ${missed.length} 人 / 连续 0 单 ≥3 天 ${zero.length} 人 / 高过程低成交 ${high.length} 人`,
    `一线昨日漏报（${missed.length} 人）：${missed.join('、') || '无'}`,
    `连续 0 单 ≥3 完整日（${zero.length} 人）：${zero.length ? zero.map((item) => `${item.name}（${item.days} 天）`).join('、') : '无'}`,
    `高过程低成交（${high.length} 人）：${high.length ? high.map((item) => `${item.name}（${item.highlightMetric} · 月累 ${item.mtdSalesDisplay} 元）`).join('、') : '无'}`,
    '备注：以上名单已排除经理本人；请经理逐人核实并给出追办安排。'
  ];
  return {
    kind: 'alerts',
    title: clip(`一线异常追办｜${manager.dept}·${manager.managerName}｜${asOfDate}`, TITLE_MAX),
    detail: clip(lines.join('\n'), DETAIL_MAX),
    dueDate: nextDayDate(asOfDate),
    visibility: 'team',
    sourceDedupeKey: alertsDedupeKey(asOfDate, manager.dept),
    sourceTitle: MANAGER_DRAFT_SOURCE_TITLE
  };
}

export function validateDraftTitle(title: string): string {
  const text = String(title ?? '').trim();
  if (!text) return '请填写草稿标题';
  if (text.length > TITLE_MAX) return `草稿标题不能超过 ${TITLE_MAX} 字`;
  return '';
}

export function validateDraftDueDate(value: string): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (!DATE_RE.test(text) || !isValidDateString(text)) return '截止日须为有效日期（YYYY-MM-DD）或留空';
  return '';
}

/** 人工确认前的前端校验：返回空串表示通过，不发任何请求 */
export function validateManagerDraft(draft: { title: string; detail: string; dueDate: string; visibility: string }): string {
  const titleError = validateDraftTitle(draft.title);
  if (titleError) return titleError;
  if (String(draft.detail ?? '').length > DETAIL_MAX) return `依据明细不能超过 ${DETAIL_MAX} 字`;
  const dueError = validateDraftDueDate(draft.dueDate);
  if (dueError) return dueError;
  if (draft.visibility !== 'team' && draft.visibility !== 'director_only') return '可见范围仅支持团队公开或仅总监可见';
  return '';
}

/** 组装 tasksApi.create 入参：仅待审草稿、零责任人、不自动下发 */
export function buildManagerDraftCreatePayload(draft: {
  title: string;
  detail: string;
  dueDate: string;
  visibility: ManagerDraftVisibility;
  sourceDedupeKey: string;
}): ManagerDraftCreatePayload {
  const dueDate = String(draft.dueDate ?? '').trim();
  const sourceDedupeKey = capDedupeKey(String(draft.sourceDedupeKey ?? ''));
  return {
    title: String(draft.title ?? '').trim(),
    detail: String(draft.detail ?? ''),
    assigneeUserIds: [],
    visibility: draft.visibility === 'director_only' ? 'director_only' : 'team',
    status: 'draft',
    dueDate: dueDate || null,
    sourceType: 'chat',
    sourceTitle: MANAGER_DRAFT_SOURCE_TITLE,
    sourceDedupeKey
  };
}

/** 成功或幂等去重（deduped === true || result.count === 0）后的顶部状态条文案 */
export function draftNoticeText(deduped: boolean, title: string): string {
  const name = String(title ?? '').trim();
  return deduped
    ? `「${name}」已在待审草稿箱中（未重复创建）。`
    : `「${name}」已人工确认存入任务盯办待审草稿箱（未自动下发，需审核后再下发）。`;
}
