#!/usr/bin/env node
/**
 * Sales 28 经营参谋 · 真实 Orca/Claude responder（本机 Pull Worker 专用）
 *
 * 设计目标：
 * - 通过本机 Orca 托管的 Claude Code CLI（`claude -p --bare --tools ""`）生成真实答复；
 *   不开放任何工具、不写会话历史、不读取 MCP/项目配置，仅把脱敏事实包与问题交给模型；
 * - 严格 JSON 输出（answer / evidenceRefs / previewActions），本地再次套用 advisor-core 的
 *   脱敏、证据白名单、预览建议校验与 is_green=false 禁全绿门禁；
 * - 任何超时/解析失败/越过门禁都会抛出明确错误，由 bridge 标记任务失败并保留原问题供总监重试；
 * - 永不打印事实包、答复、提示词或令牌；仅返回结构化对象与错误码。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { containsPhone, containsFalseGreenClaim, validateJobResult, redactPhones } from '../src/advisor-core.mjs';

export const ORCA_REPLY_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'evidenceRefs', 'previewActions'],
  properties: {
    answer: { type: 'string', minLength: 2, maxLength: 1800 },
    evidenceRefs: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          kind: { type: 'string', enum: ['audit', 'staff', 'dept', 'day', 'product', 'tier', 'nodays'] },
          label: { type: 'string' },
          name: { type: 'string' },
          dept: { type: 'string' },
          day: { type: 'string' },
          pct: { type: 'number' }
        }
      }
    },
    previewActions: {
      type: 'array',
      maxItems: 2,
      items: {
        type: 'object',
        additionalProperties: true,
        required: ['suggestedDraftKey', 'title', 'detail'],
        properties: {
          suggestedDraftKey: { type: 'string' },
          title: { type: 'string' },
          detail: { type: 'string' },
          department: { type: 'string' },
          assignee: { type: 'string' },
          visibility: { type: 'string', enum: ['team', 'director_only'] },
          dueDate: { type: ['string', 'null'] }
        }
      }
    }
  }
});

export const ORCA_RESPONDER_SYSTEM_PROMPT = `你是「Sales 28」经营参谋，服务重庆 28 度活水馆销售总监。你只能依据用户消息中提供的脱敏聚合事实包（factPack）、问题、上下文与快照引用作答，不得编造事实包之外的数字、姓名、手机号、原始成交行或凭据。
硬性要求：
1. 只输出一个严格 JSON 对象，不要 markdown 代码块或任何解释文字；字段固定为 answer、evidenceRefs、previewActions。
2. answer：中文、结论先行、≤900 字；只引用 factPack 中存在的数字。
3. 当 snapshot.isGreen 为 false 时，answer 必须以「【需核对 · 数据未全绿（<overallStatus>）】」开头，严禁声称数据全绿/核平/正常通过，也不得输出 is_green=true。
4. evidenceRefs：只能从 factPack.evidence 中挑选（最多 5 条），原样保留其 kind/label/name/dept/day/pct 等允许字段；不得发明新证据。
5. previewActions：0–2 条可执行建议；每条包含 suggestedDraftKey（匹配 ^[A-Za-z0-9:_.-]{6,160}$，建议以 advisor:ask: 开头）、title（≤100 字）、detail（≤500 字，说明依据与待核对项）、department、assignee、visibility（team 或 director_only）、dueDate（YYYY-MM-DD 或 null）。预览建议仅作人工确认前的预览，绝不自动下发。
6. 不输出手机号、令牌、密钥、原始记录字段名（raw_record/actor_id/input/password/token/secret）。`;

/**
 * 构造发给真实 responder 的用户消息（含脱敏事实包）。在任何外部调用前再次断言不含 11 位手机号。
 */
export function buildOrcaResponderPrompt({ question, context, factPack, snapshotRef }) {
  const payload = {
    question: redactPhones(String(question ?? '')),
    context: {
      view: context?.view ?? 'month',
      range: context?.range ?? 'month',
      deptFilter: context?.deptFilter ?? 'all',
      periodLabel: context?.periodLabel ?? '',
      deptLabel: context?.deptLabel ?? ''
    },
    snapshot: snapshotRef,
    factPack
  };
  const serialized = JSON.stringify(payload);
  if (containsPhone(serialized)) {
    throw Object.assign(new Error('事实包含 11 位手机号，已拒绝调用真实 responder'), { code: 'FACT_PACK_PII' });
  }
  return `以下为经营参谋请求，请严格按系统要求输出 JSON：\n${serialized}`;
}

function extractJsonCandidate(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  let envelope;
  try { envelope = JSON.parse(text); } catch { envelope = null; }
  if (envelope && typeof envelope === 'object') {
    if (envelope.structured_output && typeof envelope.structured_output === 'object') return envelope.structured_output;
    if (typeof envelope.result === 'string') {
      const inner = envelope.result.trim();
      try { return JSON.parse(inner); } catch { /* fall through to fenced extraction */ }
      const stripped = inner.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      try { return JSON.parse(stripped); } catch { /* fall through */ }
    }
    if ('answer' in envelope) return envelope;
  }
  const stripped = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try { return JSON.parse(stripped); } catch { /* fall through */ }
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(stripped.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return null;
}

function allowedEvidenceKey(ref) {
  if (!ref || typeof ref !== 'object') return null;
  return JSON.stringify([ref.kind ?? null, ref.label ?? null, ref.name ?? null, ref.dept ?? null, ref.day ?? null, ref.pct ?? null]);
}

function filterAllowedEvidence(refs, factPack) {
  const allowed = new Map((Array.isArray(factPack?.evidence) ? factPack.evidence : []).map((e) => [allowedEvidenceKey(e), e]));
  const out = [];
  const seen = new Set();
  for (const ref of Array.isArray(refs) ? refs : []) {
    const key = allowedEvidenceKey(ref);
    if (!key || !allowed.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    const original = allowed.get(key);
    const cleaned = { kind: original.kind, label: original.label };
    for (const field of ['name', 'dept', 'day', 'pct']) {
      if (original[field] !== undefined && original[field] !== null) cleaned[field] = original[field];
    }
    if (typeof ref.id === 'string' && ref.id.length <= 80) cleaned.id = ref.id;
    out.push(cleaned);
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * 解析并校验真实 responder 输出（独立导出便于单测，不触发任何子进程）。
 */
export function parseOrcaResponderOutput(stdout, { factPack, snapshotRef }) {
  const candidate = extractJsonCandidate(stdout);
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw Object.assign(new Error('Orca responder 未返回有效 JSON'), { code: 'RESPONDER_BAD_JSON' });
  }
  if (typeof candidate.answer !== 'string' || !candidate.answer.trim()) {
    throw Object.assign(new Error('Orca responder 缺少 answer'), { code: 'RESPONDER_EMPTY_ANSWER' });
  }
  const evidenceRefs = filterAllowedEvidence(candidate.evidenceRefs, factPack);
  const previewActions = Array.isArray(candidate.previewActions) ? candidate.previewActions : [];
  const isGreen = snapshotRef?.isGreen === true;
  if (containsFalseGreenClaim(candidate.answer, isGreen)) {
    throw Object.assign(new Error('Orca responder 在快照未全绿时宣称全绿，已拦截'), { code: 'FALSE_GREEN_CLAIM' });
  }
  const validated = validateJobResult({
    answer: candidate.answer,
    evidenceRefs,
    previewActions,
    snapshot: snapshotRef
  });
  if (containsFalseGreenClaim(validated.answer, isGreen)) {
    throw Object.assign(new Error('Orca responder 在快照未全绿时宣称全绿，已拦截'), { code: 'FALSE_GREEN_CLAIM' });
  }
  return {
    answer: validated.answer,
    evidenceRefs: validated.evidenceRefs,
    previewActions: validated.previewActions
  };
}

/**
 * 创建真实 Orca/Claude responder。
 * 可通过 command/args/spawnImpl 注入测试替身；生产默认调用本机 `claude -p --bare --tools ""`。
 */
export function createOrcaResponder({
  command = process.env.ADVISOR_RESPONDER_COMMAND || 'claude',
  timeoutMs = Number(process.env.ADVISOR_RESPONDER_TIMEOUT_MS) || 120000,
  maxBudgetUsd = Number(process.env.ADVISOR_RESPONDER_MAX_BUDGET_USD) || 0.25,
  model = process.env.ADVISOR_RESPONDER_MODEL || '',
  spawnImpl = nodeSpawn,
  cwd = undefined,
  env = process.env
} = {}) {
  const maxOutputBytes = 512 * 1024;
  return async function respond({ question, context, factPack, snapshotRef }) {
    const prompt = buildOrcaResponderPrompt({ question, context, factPack, snapshotRef });
    const args = [
      '-p', '--bare', '--no-session-persistence',
      '--tools', '',
      '--output-format', 'json',
      '--json-schema', JSON.stringify(ORCA_REPLY_JSON_SCHEMA),
      '--system-prompt', ORCA_RESPONDER_SYSTEM_PROMPT,
      '--max-budget-usd', String(maxBudgetUsd)
    ];
    if (model) args.push('--model', model);

    const stdout = await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch {
        reject(Object.assign(new Error('无法启动 Orca responder 进程'), { code: 'RESPONDER_SPAWN_FAILED' }));
        return;
      }
      let out = '';
      let outBytes = 0;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        fn(value);
      };
      const timer = setTimeout(() => {
        finish(reject, Object.assign(new Error('Orca responder 响应超时'), { code: 'RESPONDER_TIMEOUT' }));
      }, Math.max(1000, timeoutMs));
      child.stdout?.on('data', (chunk) => {
        outBytes += chunk.length;
        if (outBytes > maxOutputBytes) {
          finish(reject, Object.assign(new Error('Orca responder 输出超出上限'), { code: 'RESPONDER_OUTPUT_TOO_LARGE' }));
          return;
        }
        out += chunk.toString('utf8');
      });
      child.stderr?.on('data', () => { /* 丢弃原始 stderr，避免凭据/路径进入日志 */ });
      child.on('error', () => {
        finish(reject, Object.assign(new Error('Orca responder 进程启动失败'), { code: 'RESPONDER_SPAWN_FAILED' }));
      });
      child.on('close', (code) => {
        if (code !== 0) {
          finish(reject, Object.assign(new Error(`Orca responder 调用失败（退出码 ${code}）`), { code: 'RESPONDER_EXIT_NONZERO' }));
          return;
        }
        finish(resolve, out);
      });
      try {
        child.stdin?.on('error', () => {});
        child.stdin?.end(prompt, 'utf8');
      } catch { /* child may exit early */ }
    });

    return parseOrcaResponderOutput(stdout, { factPack, snapshotRef });
  };
}

export function createResponderFromOptions(options = {}) {
  const mode = String(options.responder || process.env.ADVISOR_RESPONDER || 'deterministic').trim().toLowerCase();
  if (mode === 'deterministic' || mode === 'none') return null;
  if (mode === 'orca' || mode === 'claude') {
    return createOrcaResponder({
      command: options.responderCommand || process.env.ADVISOR_RESPONDER_COMMAND || 'claude',
      timeoutMs: options.responderTimeoutMs,
      maxBudgetUsd: options.responderMaxBudgetUsd,
      model: options.responderModel
    });
  }
  throw new Error(`未知 responder 模式：${mode}（支持 deterministic | orca | claude）`);
}
