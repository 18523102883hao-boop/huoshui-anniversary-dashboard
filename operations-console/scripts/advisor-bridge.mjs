#!/usr/bin/env node
/**
 * Sales 28 经营参谋 · 本机 Pull Worker（不暴露任何公网端口，不直连浏览器）
 *
 * 职责：
 * 1. 以 HMAC-SHA256 短时效签名主动轮询 BFF `/api/advisor/bridge/claim` 领取 queued 追问；
 * 2. 仅使用 BFF 下发的脱敏聚合事实包（facts）与证据 ID 生成结构化答复（默认本地确定性参谋引擎，
 *    可通过 --facts-only 严格校验不含手机号/原始行/凭据）；
 * 3. 以同一 HMAC 签名回写 `/api/advisor/bridge/complete`（或 fail）——回写前本地二次校验快照绑定；
 * 4. 可选：将既有定时自动化产出的事实包 JSON 通过 `/api/advisor/bridge/briefs` 写入受限简报表，
 *    或将回访对照观察通过 `/api/advisor/bridge/effects` 写入（两者均需本机桥签名，run_key / task_id 幂等）。
 *
 * 用法：
 *   node scripts/advisor-bridge.mjs --base http://127.0.0.1:45897/assessment --secret <hmac> [--once] [--interval 600] [--responder deterministic|orca]
 *   node scripts/advisor-bridge.mjs --base ... --secret ... --responder orca --responder-command /path/to/claude --responder-timeout 120000
 *   node scripts/advisor-bridge.mjs --base ... --secret ... --ingest-brief /path/facts.json --kind morning --automation-id <id>
 *   node scripts/advisor-bridge.mjs --base ... --secret ... --ingest-effect /path/effect.json
 * 说明：--responder orca 默认调用本机 Orca 托管的 Claude CLI（--bare --tools "" 无工具、无会话落盘、结构化 JSON），
 *       仅发送脱敏事实包；也可用 ADVISOR_RESPONDER=orca 环境变量启用；未指定时保持确定性本地 responder。
 * 安全：密钥只从 CLI/环境变量读取，绝不打印到日志；隔离环境示例密钥仅用于本地合成服务。
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { signBridgeRequest, bridgeBodyHash, buildDeterministicAdvisorReply, validateBriefPut, validateEffectObservation, containsPhone, validateJobResult, containsFalseGreenClaim } from '../src/advisor-core.mjs';
import { createResponderFromOptions } from './advisor-orca-responder.mjs';

const DEFAULT_WORKER_ID = 'local-mac-bridge';

function headerGet(headers, name) {
  if (typeof headers?.get === 'function') return headers.get(name) || '';
  const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : '';
}

export async function signedBridgePost({ base, secret, path, body, fetchImpl = globalThis.fetch, timeoutMs = 8000, nowMs = Date.now() }) {
  const baseUrl = String(base).replace(/\/+$/, '');
  const url = new URL(baseUrl + path);
  const raw = JSON.stringify(body ?? {});
  const timestamp = String(nowMs);
  const nonce = randomBytes(12).toString('base64url');
  const signature = signBridgeRequest({
    secret,
    timestamp,
    nonce,
    method: 'POST',
    path: url.pathname,
    bodyHash: bridgeBodyHash(raw)
  });
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-advisor-timestamp': timestamp,
      'x-advisor-nonce': nonce,
      'x-advisor-signature': signature
    },
    body: raw,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  if (!response.ok || payload?.success !== true) {
    const error = new Error(payload?.message || `本机桥请求失败（HTTP ${response.status}）`);
    error.status = response.status;
    error.code = payload?.code || 'BRIDGE_ERROR';
    throw error;
  }
  return payload.data;
}

/** 校验下发给本机的事实包绝不含 11 位手机号（脱敏防火墙二次确认） */
export function assertFactPackSanitized(job) {
  const serialized = JSON.stringify(job?.factPack ?? {});
  if (containsPhone(serialized)) {
    throw new Error('事实包含 11 位手机号，已拒绝调用参谋：请检查脱敏防火墙');
  }
  return job;
}

export async function runBridgeOnce({ base, secret, workerId = DEFAULT_WORKER_ID, fetchImpl = globalThis.fetch, responder = buildDeterministicAdvisorReply, nowMs = Date.now() }) {
  const claimed = await signedBridgePost({
    base, secret, path: '/api/advisor/bridge/claim', body: { workerId }, fetchImpl, nowMs
  });
  if (!claimed) return { claimed: false };
  const job = assertFactPackSanitized(claimed);
  if (!job.factPack || job.factPack.kind !== 'sales28.advisor_fact_pack.v1') {
    await signedBridgePost({
      base, secret, path: '/api/advisor/bridge/fail',
      body: { jobId: job.jobId, workerId, error: '脱敏事实包缺失或格式无效，请核对业绩快照后重试', code: 'FACT_PACK_INVALID' },
      fetchImpl, nowMs
    });
    return { claimed: true, completed: false, failed: true, jobId: job.jobId };
  }
  try {
    const reply = await responder({
      question: job.question,
      context: job.context || {},
      factPack: job.factPack,
      snapshotRef: job.snapshotRef
    });
    // 快照绑定：回写结果必须原样携带任务绑定的快照引用，并在本机再次通过脱敏/禁全绿校验
    const rawResult = { ...(reply && typeof reply === 'object' ? reply : {}), snapshot: job.snapshotRef };
    const result = validateJobResult(rawResult);
    if (containsFalseGreenClaim(result.answer, job.snapshotRef?.isGreen === true)) {
      throw Object.assign(new Error('答复在快照未全绿时宣称全绿，已拦截'), { code: 'FALSE_GREEN_CLAIM' });
    }
    const view = await signedBridgePost({
      base, secret, path: '/api/advisor/bridge/complete',
      body: { jobId: job.jobId, workerId, result },
      fetchImpl, nowMs
    });
    return { claimed: true, completed: true, jobId: job.jobId, status: view?.status || 'succeeded' };
  } catch (error) {
    await signedBridgePost({
      base, secret, path: '/api/advisor/bridge/fail',
      body: { jobId: job.jobId, workerId, error: String(error?.message || '本机参谋处理失败').slice(0, 160), code: String(error?.code || 'BRIDGE_RESPONDER_FAILED').slice(0, 60) },
      fetchImpl, nowMs
    }).catch(() => {});
    return { claimed: true, completed: false, failed: true, jobId: job.jobId, error: String(error?.message || '') };
  }
}

/**
 * 确定性事实包 → 受限简报（供既有周一/晨间自动化在保留聊天输出的同时调用受限写入端点）。
 * 严格绑定 facts 的 schema_version / as_of_date / generated_at / overall_status / is_green / manager_sync_status。
 */
export function briefFromFacts(facts, { kind = 'morning', automationId = '', runKey = null, headline = null } = {}) {
  if (!facts || typeof facts !== 'object') throw new Error('事实包 JSON 无效');
  const briefKind = kind === 'weekly' ? 'weekly' : 'morning';
  const sources = Array.isArray(facts.sections?.data_freshness?.sources) ? facts.sections.data_freshness.sources : [];
  const sourceErrors = [
    ...(Array.isArray(facts.source_errors) ? facts.source_errors : []),
    ...sources.filter((s) => ['needs_review', 'pending_data', 'stale'].includes(s?.status))
      .map((s) => `${s.name}: ${String(s.note || s.status).slice(0, 90)}`)
  ].map(String).slice(0, 20);
  const asOfDate = String(facts.as_of_date || '').slice(0, 10);
  const isGreen = facts.is_green === true;
  const overallStatus = String(facts.overall_status || '');
  const hasNonFreshSource = sources.some((s) => s?.status && s.status !== 'fresh') || (Array.isArray(facts.source_errors) && facts.source_errors.length > 0);
  if (isGreen && hasNonFreshSource) {
    throw new Error('事实包 is_green=true 与异常源/来源状态不一致，已拒绝写入简报');
  }
  const snapshot = {
    asOfDate,
    generatedAt: String(facts.generated_at || new Date().toISOString()),
    schemaVersion: String(facts.schema_version || (briefKind === 'weekly' ? 'sales28.weekly_facts.v1' : 'sales28.daily_facts.v2')),
    overallStatus,
    isGreen,
    managerSyncStatus: String(facts.manager_sync_status || 'not_run'),
    sourceErrors
  };
  const statusLine = isGreen ? '快照核验通过（is_green=true）' : `需核对 / 数据未全绿（${overallStatus || '需核对'}，is_green=false）`;
  const bullets = [];
  if (!isGreen) {
    bullets.push({
      tag: '核验门禁', tone: 'warn',
      text: `当前总体状态为「${overallStatus || '需核对'}」，存在需核对或待补数来源，汇报前请先核对异常源，不得按全绿口径展示。`,
      evidence: { kind: 'audit', label: '查看核账与差额明细' }
    });
  }
  for (const src of sources.slice(0, isGreen ? 3 : 2)) {
    const tone = src.status === 'fresh' ? 'info' : 'warn';
    bullets.push({
      tag: String(src.name || '数据源').slice(0, 12), tone,
      text: `数据源 ${src.name}：${String(src.note || src.status || '已读取').slice(0, 180)}`.slice(0, 240),
      evidence: { kind: 'audit', label: `核对 ${String(src.name || '数据源')}` }
    });
  }
  if (bullets.length === 0) {
    bullets.push({
      tag: '经营概要', tone: 'info',
      text: `截至 ${asOfDate} 的事实包已生成，可在经营首页核对 F 核账、五档缺口与全员结构。`,
      evidence: { kind: 'tier', pct: 100, label: '查看五档目标缺口' }
    });
  }
  const autoLabel = briefKind === 'weekly' ? '每周经营复盘' : '每日作战简报';
  const payload = validateBriefPut({
    briefKind,
    runKey: runKey || `sales28:${briefKind}:${asOfDate}`,
    automationId: automationId || (briefKind === 'weekly' ? '943aac4e-128c-4639-8ae7-c82fb82eaa72' : '29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94'),
    headline: headline || `${autoLabel}（${asOfDate}）：${statusLine}。`,
    snapshot,
    bullets: bullets.slice(0, 8),
    evidenceRefs: [{ kind: 'audit', label: '核账与差额明细（只读）' }],
    previewActions: [{
      suggestedDraftKey: `advisor:brief:${briefKind}:${asOfDate}`,
      title: `【参谋建议】${asOfDate} ${briefKind === 'weekly' ? '周复盘' : '晨会'}跟进清单`,
      detail: `基于 ${facts.schema_version || 'sales28'} 快照（${statusLine}）：请先核对异常源，再按未开单与五档缺口跟进；本建议仅预览，确认后入草稿箱，需另行下发。`,
      department: '跨部门',
      assignee: '两部门主管',
      visibility: 'team',
      evidenceRef: { kind: 'audit', label: '核账与差额明细' }
    }],
    generatedAt: snapshot.generatedAt
  });
  return payload;
}

export async function ingestBriefFile({ base, secret, file, kind = 'morning', automationId = '', fetchImpl = globalThis.fetch }) {
  const facts = JSON.parse(await readFile(file, 'utf8'));
  const payload = briefFromFacts(facts, { kind, automationId });
  return signedBridgePost({ base, secret, path: '/api/advisor/bridge/briefs', body: { brief: payload }, fetchImpl });
}

export async function ingestEffectFile({ base, secret, file, fetchImpl = globalThis.fetch }) {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const validated = validateEffectObservation(raw);
  if (!validated.taskId) throw new Error('回访对照缺少 taskId');
  return signedBridgePost({ base, secret, path: '/api/advisor/bridge/effects', body: { effect: validated }, fetchImpl });
}

function parseArgs(argv) {
  const args = { once: false, intervalMs: 600, workerId: DEFAULT_WORKER_ID };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--once') { args.once = true; continue; }
    if (!key.startsWith('--')) continue;
    const value = argv[i + 1];
    i += 1;
    if (key === '--base') args.base = value;
    else if (key === '--secret') args.secret = value;
    else if (key === '--worker-id') args.workerId = value;
    else if (key === '--interval') args.intervalMs = Math.max(120, Number(value) || 600);
    else if (key === '--ingest-brief') args.ingestBrief = value;
    else if (key === '--kind') args.kind = value;
    else if (key === '--automation-id') args.automationId = value;
    else if (key === '--ingest-effect') args.ingestEffect = value;
    else if (key === '--responder') args.responder = value;
    else if (key === '--responder-command') args.responderCommand = value;
    else if (key === '--responder-timeout') args.responderTimeoutMs = Number(value) || undefined;
    else if (key === '--responder-model') args.responderModel = value;
    else if (key === '--responder-max-budget') args.responderMaxBudgetUsd = Number(value) || undefined;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = args.base || process.env.ADVISOR_BRIDGE_BASE || '';
  const secret = args.secret || process.env.ADVISOR_BRIDGE_HMAC_SECRET || '';
  if (!base || !secret) {
    console.error('Usage: node scripts/advisor-bridge.mjs --base <http://127.0.0.1:PORT/assessment> --secret <hmac> [--once] [--interval ms]');
    process.exitCode = 2;
    return;
  }
  if (args.ingestBrief) {
    const result = await ingestBriefFile({ base, secret, file: args.ingestBrief, kind: args.kind || 'morning', automationId: args.automationId || '' });
    console.log(JSON.stringify({ event: 'advisor.brief_ingested', ...result }));
    return;
  }
  if (args.ingestEffect) {
    const result = await ingestEffectFile({ base, secret, file: args.ingestEffect });
    console.log(JSON.stringify({ event: 'advisor.effect_ingested', ...result }));
    return;
  }
  const customResponder = createResponderFromOptions(args);
  const responder = customResponder || buildDeterministicAdvisorReply;
  const responderMode = customResponder ? 'orca' : 'deterministic';
  if (args.once) {
    const result = await runBridgeOnce({ base, secret, workerId: args.workerId, responder });
    console.log(JSON.stringify({ event: 'advisor.bridge_poll', responderMode, ...result }));
    return;
  }
  console.log(JSON.stringify({ event: 'advisor.bridge_started', workerId: args.workerId, intervalMs: args.intervalMs, responderMode }));
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  while (!stopping) {
    try {
      const result = await runBridgeOnce({ base, secret, workerId: args.workerId, responder });
      if (result.claimed) console.log(JSON.stringify({ event: 'advisor.bridge_result', ...result }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'advisor.bridge_error', code: error?.code || 'BRIDGE_ERROR', status: error?.status || 0 }));
    }
    await new Promise((resolve) => setTimeout(resolve, args.intervalMs));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ event: 'advisor.bridge_fatal', message: String(error?.message || error) }));
    process.exitCode = 1;
  });
}
