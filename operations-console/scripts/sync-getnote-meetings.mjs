#!/usr/bin/env node
/**
 * 事项 86 · GetNote（得到大脑）会议纪要同步脚本：
 *   --note-id <note_id>   单场同步（供每小时 GetNote 会议秘书自动化直接调用）
 *   --since <YYYY-MM-DD>  批量回填（如 --since 2026-12-21）
 *   --dry-run             仅调用本机 getnote CLI 拉取并打印分诊分类与图片/字数摘要，不写数据库
 *   --force-visibility    已废弃：仅兼容旧自动化参数，不改变可见范围（所有同步默认仅总监可见）
 *   --env <path>          任务写入上游 env 文件（默认读 TASK_INGEST_ENV 或 $HOME/.config/coachmate/task-ingester.env）
 *
 * 约束：
 *   - 仅调用本机 getnote CLI 读取笔记与逐字稿；不直接连接生产 Supabase 控制台；
 *   - 写入只走 assessment_ingest_meeting_note RPC（最小权限 assessment_task_ingester 令牌）；
 *   - 绝不打印/落盘任何 API Key、JWT 令牌或私密录音内容；私人内容（skip）只输出脱敏占位。
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  prepareMeetingNote, triageMeetingNote, finalizeMeetingIngestPayload,
  collectMeetingReviewText, extractOwnershipMetadata, buildMeetingSubjectSources,
  fetchMeetingImage, sinceDateToCreatedFrom
} from '../src/meeting-notes-core.mjs';

const DEFAULT_ENV_RELATIVE = ['.config', 'coachmate', 'task-ingester.env'];
const MAX_GETNOTE_BUFFER = 32 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

export const USAGE = `用法：
  node operations-console/scripts/sync-getnote-meetings.mjs --note-id <note_id> [--dry-run] [--env <path>]
  node operations-console/scripts/sync-getnote-meetings.mjs --since <YYYY-MM-DD> [--dry-run] [--env <path>]

选项：
  --note-id <id>      仅同步单场会议（供每小时自动化调用）
  --since <date>      批量回填某日（含）之后的 GetNote 会议（YYYY-MM-DD，Asia/Shanghai）
  --dry-run           仅拉取并打印分类提示与图片/字数摘要，不写数据库；所有会议默认仅总监可见、publishable=no
  --env <path>        指定 TASK_INGEST_BASE / TASK_INGEST_API_KEY / TASK_INGEST_TOKEN 所在 env 文件
  --help              显示本帮助

说明：所有新会与历史回填自动同步一律默认仅总监可见，分类结果仅作提示，绝不按文本、元数据或同步载荷自动公开；
      --force-visibility 仅为兼容旧自动化保留，已忽略，不会覆盖总监逐场人工决定。`;

export function parseCliArgs(argv = []) {
  const out = { noteId: '', since: '', dryRun: false, forceVisibility: false, envPath: '', help: false };
  const args = Array.isArray(argv) ? [...argv] : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? '');
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--dry-run') { out.dryRun = true; continue; }
    if (arg === '--force-visibility') { out.forceVisibility = true; continue; }
    if (arg === '--note-id' || arg === '--since' || arg === '--env') {
      const value = args[i + 1];
      if (value === undefined || String(value).startsWith('--')) throw new Error(`${arg} 缺少参数值`);
      i += 1;
      if (arg === '--note-id') out.noteId = String(value).trim();
      else if (arg === '--since') out.since = String(value).trim();
      else out.envPath = String(value).trim();
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  if (!out.help) {
    if (out.noteId && out.since) throw new Error('--note-id 与 --since 不能同时使用');
    if (!out.noteId && !out.since) throw new Error('请指定 --note-id <note_id> 或 --since <YYYY-MM-DD>');
    if (out.noteId && !/^[A-Za-z0-9_-]{4,80}$/.test(out.noteId)) throw new Error('--note-id 格式无效');
    if (out.since) sinceDateToCreatedFrom(out.since);
  }
  return out;
}

/** 解析 KEY=VALUE 形式 env 文件（忽略注释与空行；兼容 export 前缀与成对引号） */
export function parseEnvContent(text) {
  const map = {};
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    let value = cleaned.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    map[key] = value;
  }
  return map;
}

export function defaultIngestEnvPath(env = process.env) {
  const fromEnv = String(env.TASK_INGEST_ENV || '').trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), ...DEFAULT_ENV_RELATIVE);
}

export async function loadIngestConfig({ envPath = '', env = process.env, readFileImpl = readFile } = {}) {
  const target = envPath || defaultIngestEnvPath(env);
  let content;
  try {
    content = await readFileImpl(target, 'utf8');
  } catch {
    throw new Error('无法读取任务写入上游配置文件（请通过 --env 或 TASK_INGEST_ENV 指定）');
  }
  const parsed = parseEnvContent(content);
  const baseUrl = String(parsed.TASK_INGEST_BASE || '').trim();
  const apiKey = String(parsed.TASK_INGEST_API_KEY || '').trim();
  const token = String(parsed.TASK_INGEST_TOKEN || '').trim();
  if (!baseUrl || !apiKey || !token) {
    throw new Error('任务写入上游配置不完整（缺少 TASK_INGEST_BASE / TASK_INGEST_API_KEY / TASK_INGEST_TOKEN）');
  }
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('TASK_INGEST_BASE 不是有效 URL'); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('TASK_INGEST_BASE 必须为不含账号密码的 HTTPS 地址');
  }
  return { baseUrl: url.origin, apiKey, token };
}

/** 写入上游客户端：只向 assessment_ingest_meeting_note 发送 payload，错误信息绝不回显令牌或完整响应体 */
export function createIngestPoster({ baseUrl, apiKey, token, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
  const endpoint = new URL('/rest/v1/rpc/assessment_ingest_meeting_note', baseUrl);
  return async function post(payload) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          apikey: apiKey,
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ p_payload: payload }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new Error('会议纪要写入上游失败（网络异常或超时）');
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      let code = '';
      let message = '';
      try {
        const parsed = JSON.parse(text);
        code = String(parsed?.code || '').slice(0, 20);
        message = String(parsed?.message || '').slice(0, 160);
      } catch { /* ignore */ }
      const suffix = [code, message].filter(Boolean).join(' ');
      throw new Error(`会议纪要写入上游失败（HTTP ${response.status}${suffix ? `：${suffix}` : ''}）`);
    }
    if (text.length > MAX_ERROR_BODY_BYTES) throw new Error('会议纪要写入上游响应异常');
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new Error('会议纪要写入上游响应不是有效 JSON'); }
  };
}

function defaultExecGetnote(args, { timeoutMs = 45000 } = {}) {
  const bin = String(process.env.GETNOTE_BIN || 'getnote');
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: MAX_GETNOTE_BUFFER, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        rejectPromise(new Error(`getnote CLI 调用失败（${error.code || 'ERROR'}）`));
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout || ''));
        if (parsed && parsed.success === false) {
          rejectPromise(new Error(`getnote CLI 返回失败：${String(parsed?.error?.message || parsed?.error?.code || 'UNKNOWN').slice(0, 120)}`));
          return;
        }
        resolvePromise(parsed);
      } catch {
        rejectPromise(new Error('getnote CLI 输出不是有效 JSON'));
      }
    });
  });
}

/** 逐页拉取指定日期之后的 GetNote 会议笔记摘要列表 */
export async function fetchMeetingNotesSince(since, { execGetnote = defaultExecGetnote } = {}) {
  const createdFrom = sinceDateToCreatedFrom(since);
  const notes = [];
  const seen = new Set();
  let cursor = '';
  for (let page = 0; page < 50; page += 1) {
    const args = ['notes', '--note-type', 'meeting', '--created-from', createdFrom, '--limit', '50', '-o', 'json'];
    if (cursor) args.push('--cursor', cursor);
    const parsed = await execGetnote(args);
    const data = parsed?.data || {};
    for (const item of Array.isArray(data.notes) ? data.notes : []) {
      const id = String(item?.note_id || item?.id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      notes.push(item);
    }
    const nextCursor = String(data.next_cursor || '');
    if (!data.has_more || !nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return notes;
}

/**
 * 拉取单条会议详情（含正文、音频逐字稿与章节时间线）；audio.original 缺失时回退 transcript 子命令。
 * transcript 子命令失败/超时绝不静默当作「无逐字稿」：返回 transcriptFailed=true，由同步流程按不完整处理（失败关闭）。
 */
export async function fetchMeetingNoteDetail(noteId, { execGetnote = defaultExecGetnote } = {}) {
  const parsed = await execGetnote(['note', String(noteId), '-o', 'json']);
  const note = parsed?.data?.note;
  if (!note || typeof note !== 'object') throw new Error(`未找到 GetNote 笔记 ${noteId}`);
  let transcript = '';
  let transcriptFailed = false;
  let transcriptFailureReason = '';
  const audioOriginal = typeof note.audio?.original === 'string' ? note.audio.original : '';
  if (audioOriginal.trim()) {
    transcript = audioOriginal;
  } else {
    try {
      const transcriptParsed = await execGetnote(['note', 'transcript', String(noteId), '-o', 'json']);
      const rawData = transcriptParsed?.data;
      const transcriptValue = typeof rawData === 'string'
        ? rawData
        : (rawData && typeof rawData === 'object' ? rawData.transcript : undefined);
      if (transcriptParsed?.success === false) {
        transcriptFailed = true;
        transcriptFailureReason = 'transcript_fetch_failed';
        transcript = '';
      } else if (typeof transcriptValue !== 'string' || transcriptValue.trim() === '') {
        // success=true 但 data={} / 空串 / 纯空白文稿：绝不静默当作完整，按不完整失败关闭
        transcriptFailed = true;
        transcriptFailureReason = 'transcript_empty';
        transcript = '';
      } else {
        transcript = transcriptValue;
      }
    } catch {
      transcriptFailed = true;
      transcriptFailureReason = 'transcript_fetch_failed';
      transcript = '';
    }
  }
  return { note, transcript, transcriptFailed, transcriptFailureReason };
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return 'invalid-url'; }
}

function safePreviewLine(preview) {
  const base = [
    `note_id=${preview.noteId}`,
    `recorded_at=${preview.recordedAt || '-'}`,
    `title=${preview.title}`,
    `triage=${preview.triageStatus}`,
    `visibility=${preview.visibility || '-'}`,
    `reason=${preview.triageReason}`
  ];
  if (preview.action === 'skip') {
    return `note_id=****${String(preview.noteId || '').slice(-4)} triage=skip visibility=- reason=私人内容（已跳过，不落库） title=<已隐藏> images=0 summary_chars=0 transcript_chars=0 todo_stripped=false`;
  }
  const imagesToken = preview.dryRun && preview.imagesAllowed > 0
    ? `images=allowed:${preview.imagesAllowed}/rejected:${preview.imagesRejected}/unverified:${preview.imagesUnverified ?? preview.imagesAllowed}`
    : `images=allowed:${preview.imagesAllowed}/rejected:${preview.imagesRejected}`;
  base.push(
    imagesToken,
    `summary_chars=${preview.summaryChars}`,
    `transcript_chars=${preview.transcriptChars}`,
    `todo_stripped=${preview.todoStripped ? 'yes' : 'no'}`
  );
  if (preview.dryRun && preview.incomplete === true) base.push(`incomplete_preview=${preview.incompleteReasons?.join(';') || 'sync_incomplete'}`);
  if (typeof preview.publishable === 'string') base.push(`publishable=${preview.publishable}`);
  if (preview.stored) base.push(`stored=${preview.stored}`);
  if (typeof preview.applied === 'boolean') base.push(`applied=${preview.applied ? 'yes' : 'no'}`);
  if (typeof preview.incomplete === 'boolean') base.push(`incomplete=${preview.incomplete ? 'yes' : 'no'}`);
  if (preview.preservedExisting) base.push('preserved_existing=yes');
  if (preview.imagesStored !== undefined && !preview.dryRun) base.push(`images_stored=${preview.imagesStored}`);
  if (preview.warnings?.length) base.push(`warnings=${preview.warnings.join('|')}`);
  return base.join(' ');
}

/**
 * 同步核心：处理单条 GetNote 详情，按 dryRun / 写入分流。
 * deps 可注入 fetchImpl / poster / execGetnote，便于单测与隔离验证。
 */
function collectPrecheckIncompleteReasons(prepared, transcriptFailed, transcriptFailureReason) {
  const reasons = [];
  const transcriptText = String(prepared.transcriptText ?? '');
  const summaryText = String(prepared.summaryMd ?? '');
  if (transcriptFailed === true) reasons.push(transcriptFailureReason || 'transcript_fetch_failed');
  else if (!transcriptText.trim()) reasons.push('transcript_empty');
  if (!summaryText.trim()) reasons.push('summary_empty');
  return [...new Set(reasons)];
}

export async function processMeetingNote(note, {
  transcriptText = '',
  transcriptFailed = false,
  transcriptFailureReason = '',
  dryRun = false,
  forceVisibility = false,
  fetchImpl = globalThis.fetch,
  poster = null
} = {}) {
  const prepared = prepareMeetingNote(note, { transcriptText });
  const rawContent = String(note?.content ?? '');
  // 分诊审查覆盖所有展示文本：标题、正文/摘要、逐字稿、chapter_timeline、章节/金句/录音信息/配图替代文本；
  // 可靠归属元数据字段单独作为正向主体证据输入（不混入正文关键词匹配）。
  const triage = triageMeetingNote({
    title: prepared.title,
    content: rawContent || prepared.summaryMd,
    transcript: prepared.transcriptText,
    extraText: collectMeetingReviewText(note, prepared),
    ownershipMetadata: extractOwnershipMetadata(note),
    // 元数据 / 标题 / 摘要 / 章节 / 文稿 分别独立提取主办方证据并双向判冲突
    subjectSources: buildMeetingSubjectSources(note, prepared)
  });
  if (triage.action === 'skip') {
    return {
      action: 'skip',
      noteId: prepared.noteId,
      triageStatus: 'skip',
      visibility: null,
      triageReason: '私人内容（已跳过，不落库）'
    };
  }
  const imagesAllowed = prepared.imagePlan.allowed.length;
  const imagesRejected = prepared.imagePlan.rejected.length;
  const precheckReasons = collectPrecheckIncompleteReasons(prepared, transcriptFailed === true, transcriptFailureReason);
  if (dryRun) {
    // 预检与真实入库策略一致：所有会议默认 director_only，publishable 恒为 no；分类仅作提示。
    // 含白名单配图时预检不下载图片 → 仍标记 images=.../unverified:N，但不会改变默认仅总监可见的结论。
    const previewIncomplete = precheckReasons.length > 0;
    const imagesUnverified = imagesAllowed > 0;
    const previewTriageStatus = previewIncomplete && triage.triageStatus === 'auto_team' ? 'unclear' : triage.triageStatus;
    const previewVisibility = 'director_only';
    const previewPublishable = 'no';
    const previewTriageReason = previewIncomplete
      ? (triage.triageStatus === 'auto_team'
        ? `同步内容不完整（${precheckReasons.join(';')}），默认仅总监可见`
        : `${triage.triageReason}；同步内容不完整（${precheckReasons.join(';')}）`)
      : triage.triageReason;
    return {
      action: 'store',
      dryRun: true,
      noteId: prepared.noteId,
      title: prepared.title,
      recordedAt: prepared.recordedAt,
      triageStatus: previewTriageStatus,
      visibility: previewVisibility,
      publishable: previewPublishable,
      triageReason: previewTriageReason,
      requestedTriageStatus: triage.triageStatus,
      requestedVisibility: triage.visibility,
      incomplete: previewIncomplete,
      incompleteReasons: precheckReasons,
      imagesAllowed,
      imagesRejected,
      imagesVerified: false,
      imagesUnverified: imagesUnverified ? imagesAllowed : 0,
      imagesStatus: imagesAllowed > 0 ? 'unverified' : 'none',
      summaryChars: prepared.summaryMd.length,
      transcriptChars: prepared.transcriptText.length,
      todoStripped: prepared.todoStripped,
      chapters: prepared.chapters.length,
      quotes: prepared.quotes.length,
      transcriptFailed: transcriptFailed === true,
      transcriptFailureReason
    };
  }
  if (typeof poster !== 'function') throw new Error('缺少写入上游客户端');
  const downloadedAssets = [];
  const warnings = [];
  const incompleteReasons = [...precheckReasons];
  for (const image of prepared.imagePlan.allowed) {
    try {
      const downloaded = await fetchMeetingImage(image.sourceUrl, { fetchImpl });
      downloadedAssets.push({ ...image, ...downloaded });
    } catch (error) {
      const reason = `image_fetch_failed:${image.sortOrder}:${error?.code || 'FAILED'}`;
      incompleteReasons.push(reason);
      warnings.push(`配图未持久化(${hostOf(image.sourceUrl)}:${error?.code || 'FAILED'})`);
    }
  }
  if (downloadedAssets.length !== prepared.imagePlan.allowed.length && incompleteReasons.length === 0) {
    incompleteReasons.push('image_count_mismatch');
  }
  if (prepared.imagePlan.rejected.length > 0) {
    warnings.push(`忽略非白名单图片${prepared.imagePlan.rejected.length}张`);
  }
  const contentComplete = incompleteReasons.length === 0;
  // forceVisibility 已废弃：所有同步载荷一律 director_only，公开只能由总监逐场人工确认
  const finalized = finalizeMeetingIngestPayload(prepared, {
    downloadedAssets, triage, contentComplete,
    incompleteReason: incompleteReasons.join(';')
  });
  const result = await poster(finalized.payload);
  const applied = result?.applied !== false;
  const incomplete = result?.incomplete === true || !contentComplete;
  const effectiveReasons = incompleteReasons.length > 0
    ? incompleteReasons
    : (incomplete ? [String(result?.incompleteReason || 'sync_incomplete')] : []);
  const effectiveVisibility = result?.visibility || 'director_only';
  return {
    action: 'store',
    dryRun: false,
    noteId: prepared.noteId,
    title: prepared.title,
    recordedAt: prepared.recordedAt,
    triageStatus: triage.triageStatus,
    visibility: effectiveVisibility,
    publishable: 'no',
    requestedVisibility: triage.visibility,
    contentChanged: result?.contentChanged === true,
    decisionPreserved: result?.decisionPreserved === true,
    requiresDirectorReview: result?.requiresDirectorReview === true,
    forceVisibilityIgnored: forceVisibility === true || result?.forceVisibilityIgnored === true,
    applied,
    incomplete,
    preservedExisting: result?.preservedExisting === true || applied === false,
    incompleteReasons: effectiveReasons,
    visibilityLockedByDirector: result?.visibilityLockedByDirector === true,
    visibilityOverrideBlocked: result?.visibilityOverrideBlocked === true,
    triageReason: triage.triageReason,
    imagesAllowed,
    imagesRejected,
    imagesStored: finalized.assets.length,
    summaryChars: finalized.payload.summaryMd.length,
    transcriptChars: result?.transcriptChars !== undefined && applied === false
      ? Number(result.transcriptChars)
      : finalized.payload.transcriptChars,
    todoStripped: prepared.todoStripped,
    stored: applied ? (incomplete ? 'incomplete' : (result?.ok === true ? 'ok' : 'unexpected')) : 'preserved_existing',
    warnings: [...warnings, ...(forceVisibility === true ? ['force_visibility_ignored'] : []), ...(incomplete ? [`incomplete(${effectiveReasons.join(';')})`] : [])]
  };
}

export async function runSync(argv = process.argv.slice(2), deps = {}) {
  const options = parseCliArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return { exitCode: 0, results: [] };
  }
  const execGetnote = deps.execGetnote || defaultExecGetnote;
  const log = deps.log || ((line) => console.log(line));
  let poster = null;
  if (!options.dryRun) {
    if (typeof deps.poster === 'function') {
      poster = deps.poster;
    } else {
      const config = await loadIngestConfig({ envPath: options.envPath, readFileImpl: deps.readFileImpl });
      poster = createIngestPoster({
        baseUrl: config.baseUrl, apiKey: config.apiKey, token: config.token, fetchImpl: deps.fetchImpl
      });
    }
  }
  const results = [];
  let failed = 0;
  async function handleDetail(note, transcriptText, { transcriptFailed = false, transcriptFailureReason = '' } = {}) {
    if (options.dryRun) {
      const preview = await processMeetingNote(note, { transcriptText, transcriptFailed, transcriptFailureReason, dryRun: true });
      results.push(preview);
      log(safePreviewLine(preview));
      return;
    }
    try {
      const outcome = await processMeetingNote(note, {
        transcriptText, transcriptFailed, transcriptFailureReason, dryRun: false,
        fetchImpl: deps.fetchImpl, poster
      });
      results.push(outcome);
      log(safePreviewLine(outcome));
    } catch (error) {
      failed += 1;
      const noteId = String(note?.note_id || note?.id || '').slice(0, 80);
      const message = String(error?.message || '同步失败').slice(0, 200);
      log(`note_id=${noteId} stored=error reason=${message}`);
    }
  }
  if (options.noteId) {
    const { note, transcript, transcriptFailed, transcriptFailureReason } = await fetchMeetingNoteDetail(options.noteId, { execGetnote });
    const noteType = String(note?.note_type || 'meeting');
    if (noteType !== 'meeting') {
      const skipped = {
        action: 'skip', noteId: String(note?.note_id || note?.id || options.noteId), triageStatus: 'skip',
        visibility: null, triageReason: `非会议笔记类型（${noteType.slice(0, 20)}），已跳过`
      };
      results.push(skipped);
      log(safePreviewLine(skipped));
    } else {
      await handleDetail(note, transcript, { transcriptFailed, transcriptFailureReason });
    }
  } else {
    const list = await fetchMeetingNotesSince(options.since, { execGetnote });
    log(`${options.dryRun ? '[dry-run] ' : ''}GetNote 会议列表：since=${options.since} 共 ${list.length} 条`);
    for (const item of list) {
      try {
        const noteId = String(item?.note_id || item?.id || '');
        const { note, transcript, transcriptFailed, transcriptFailureReason } = await fetchMeetingNoteDetail(noteId, { execGetnote });
        await handleDetail(note, transcript, { transcriptFailed, transcriptFailureReason });
      } catch (error) {
        failed += 1;
        const noteId = String(item?.note_id || item?.id || '').slice(0, 80);
        log(`note_id=${noteId} stored=error reason=${String(error?.message || '拉取失败').slice(0, 160)}`);
      }
    }
  }
  const counts = { store: 0, skip: 0, auto_team: 0, sensitive: 0, external: 0, unclear: 0, incomplete: 0 };
  for (const item of results) {
    if (item.action === 'skip') counts.skip += 1;
    else {
      counts.store += 1;
      if (Object.hasOwn(counts, item.triageStatus)) counts[item.triageStatus] += 1;
      if (item.incomplete === true) counts.incomplete += 1;
    }
  }
  log(`${options.dryRun ? '[dry-run] 未写入数据库 · ' : ''}汇总：total=${results.length} auto_team=${counts.auto_team} sensitive=${counts.sensitive} external=${counts.external} unclear=${counts.unclear} skip=${counts.skip} incomplete=${counts.incomplete} failed=${failed}`);
  return { exitCode: failed > 0 || counts.incomplete > 0 ? 1 : 0, results, counts, failed, incomplete: counts.incomplete };
}

async function main() {
  try {
    const { exitCode } = await runSync(process.argv.slice(2));
    process.exitCode = exitCode;
  } catch (error) {
    console.error(String(error?.message || '同步失败'));
    process.exitCode = 2;
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) await main();
