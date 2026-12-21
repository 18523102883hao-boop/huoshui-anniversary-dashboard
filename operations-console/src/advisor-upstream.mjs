import { StoreError } from './store-utils.mjs';
import { buildEffectTracking, validateJobResult } from './advisor-core.mjs';

const RPC = Object.freeze({
  briefLatest: 'assessment_director_advisor_brief_latest',
  jobSubmit: 'assessment_director_advisor_job_submit',
  jobStatus: 'assessment_director_advisor_job_status',
  bridgeClaim: 'assessment_advisor_bridge_claim',
  bridgeComplete: 'assessment_advisor_bridge_complete',
  bridgeFail: 'assessment_advisor_bridge_fail',
  bridgePutBrief: 'assessment_advisor_bridge_put_brief',
  bridgePutEffect: 'assessment_advisor_bridge_put_effect'
});

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 32 * 1024;

function mapAdvisorRpcError(errorBody, httpStatus) {
  const code = String(errorBody?.code ?? '').trim();
  const message = String(errorBody?.message ?? '').trim();
  const safeChinese = /^[\u4e00-\u9fa5][\u4e00-\u9fa5\w，。、：；（）()·\s\-¥%]{2,160}$/.test(message) && !/[;{}\n\r]/.test(message);
  if (code === '23505') return new StoreError('CONFLICT', safeChinese ? message : '同一幂等键不能用于不同问题或上下文', 409, 'idempotencyKey');
  if (code === '23514') {
    if (/advisor_snapshot_green_consistency/.test(message)) {
      return new StoreError('INVALID_INPUT', '快照状态与 is_green 不一致（需核对/待补数不得标记为全绿）', 400, 'snapshot');
    }
    return new StoreError('CONSTRAINT_VIOLATION', '参谋数据不符合业务约束，请检查后重试', 400);
  }
  if (code === '22023') return new StoreError('INVALID_INPUT', safeChinese ? message : '参谋参数不符合要求', 400);
  if (code === 'P0002') return new StoreError('NOT_FOUND', safeChinese ? message : '追问任务不存在或已过期', 404, 'jobId');
  if (code === '42501' || httpStatus === 401 || httpStatus === 403) return new StoreError('FORBIDDEN', '无权访问经营参谋数据', 403);
  return new StoreError('UPSTREAM_UNAVAILABLE', '经营参谋数据服务暂不可用，请稍后再试', 502);
}

/**
 * Sales 28 经营参谋 Supabase RPC 上游：
 * - 总监读写（简报读取 / 提交追问 / 查询进度）仅持 directorToken（assessment_director_reader）；
 * - 本机 Pull Worker 的领取与回写仅持 bridgeToken（assessment_advisor_bridge），与总监 token 严格分离；
 * - 复用 HTTPS / redirect:error / 超时 / 响应体积熔断。
 */
export function createAdvisorUpstream({
  baseUrl, apiKey, directorToken, bridgeToken, fetchImpl = globalThis.fetch, timeoutMs = 8000
}) {
  const configError = () => new StoreError('NOT_CONFIGURED', '经营参谋数据服务尚未配置', 503);
  let base;
  try { base = new URL(baseUrl); } catch { throw configError(); }
  const dir = String(directorToken || '').trim();
  const bridge = String(bridgeToken || '').trim();
  if (
    base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
    !apiKey || !dir || (bridge && (bridge === dir || apiKey === bridge)) || apiKey === dir
  ) {
    throw configError();
  }
  let configuredBridgeToken = bridge;

  async function readLimitedJson(response, maxBytes) {
    if (!response.body) return null;
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new StoreError('UPSTREAM_UNAVAILABLE', '经营参谋数据服务响应异常', 502);
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : null;
  }

  async function callRpc(rpcName, scope, payload) {
    const token = scope === 'director' ? dir : configuredBridgeToken;
    if (!token) throw new StoreError('NOT_CONFIGURED', '本机参谋桥令牌尚未配置', 503);
    let response;
    try {
      response = await fetchImpl(new URL('/rest/v1/rpc/' + rpcName, base), {
        method: 'POST',
        headers: {
          Accept: 'application/json', 'Content-Type': 'application/json',
          apikey: apiKey, Authorization: 'Bearer ' + token
        },
        body: JSON.stringify(payload ?? {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new StoreError('UPSTREAM_UNAVAILABLE', '经营参谋数据服务暂不可用，请稍后再试', 502);
    }
    if (!response.ok) {
      let errorBody = null;
      try { errorBody = await readLimitedJson(response, MAX_ERROR_BYTES); } catch { errorBody = null; }
      throw mapAdvisorRpcError(errorBody, response.status);
    }
    try {
      return await readLimitedJson(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof StoreError) throw error;
      throw new StoreError('UPSTREAM_UNAVAILABLE', '经营参谋数据服务暂不可用，请稍后再试', 502);
    }
  }

  function normalizeEffectRow(row) {
    if (!row || typeof row !== 'object') return null;
    const cents = (value) => (value === null || value === undefined ? null : String(Number(value) / 100));
    return {
      id: row.id ?? null,
      taskId: row.taskId ?? row.task_id ?? null,
      title: row.title ?? '',
      department: row.department ?? '',
      issuedDate: row.issuedDate ?? row.issued_date ?? '',
      windowDays: Number(row.windowDays ?? row.window_days ?? 7),
      beforeAmount: cents(row.beforeAmountCents ?? row.before_amount_cents),
      beforeCount: Number(row.beforeCount ?? row.before_count ?? 0),
      afterAmount: cents(row.afterAmountCents ?? row.after_amount_cents),
      afterCount: Number(row.afterCount ?? row.after_count ?? 0),
      evidenceRef: row.evidenceRef ?? row.evidence_ref ?? null
    };
  }

  async function fetchLatestBrief({ kind = 'morning' } = {}) {
    const data = await callRpc(RPC.briefLatest, 'director', { p_kind: kind });
    const effectsRaw = Array.isArray(data?.effects) ? data.effects.map(normalizeEffectRow).filter(Boolean) : [];
    const rawBrief = data?.brief ?? null;
    const brief = rawBrief ? {
      ...rawBrief,
      bullets: Array.isArray(rawBrief.bullets)
        ? rawBrief.bullets.map((b) => ({
            ...b,
            evidence: b?.evidence ? { ...b.evidence, id: `ev_${b.evidence.kind}` } : b?.evidence
          }))
        : [],
      evidenceRefs: Array.isArray(rawBrief.evidenceRefs)
        ? rawBrief.evidenceRefs.map((e, i) => ({ ...e, id: `ev_ref_${i}_${e.kind}` }))
        : [],
      previewActions: Array.isArray(rawBrief.previewActions)
        ? rawBrief.previewActions.map((a, i) => ({ ...a, id: `action_${rawBrief.briefKind}_${i}` }))
        : []
    } : null;
    return {
      configured: true,
      kind,
      brief,
      effectTracking: buildEffectTracking(effectsRaw),
      automation: data?.automation ?? null,
      generatedAt: data?.generatedAt ?? new Date().toISOString()
    };
  }

  async function ask(actor, validatedPayload, { factPack = null } = {}) {
    const context = validatedPayload.context;
    return callRpc(RPC.jobSubmit, 'director', {
      p_actor_id: String(actor?.id ?? ''),
      p_idempotency_key: validatedPayload.idempotencyKey,
      p_context_hash: validatedPayload.contextHash,
      p_question: validatedPayload.question,
      p_context: {
        view: context.view, range: context.range, deptFilter: context.deptFilter,
        periodLabel: context.periodLabel, deptLabel: context.deptLabel
      },
      p_snapshot_ref: {
        asOfDate: context.snapshot.asOfDate,
        generatedAt: context.snapshot.generatedAt,
        schemaVersion: context.snapshot.schemaVersion,
        overallStatus: context.snapshot.overallStatus,
        isGreen: context.snapshot.isGreen,
        managerSyncStatus: context.snapshot.managerSyncStatus,
        sourceErrors: context.snapshot.sourceErrors,
        needsVerification: context.snapshot.needsVerification
      },
      p_fact_pack: factPack,
      p_ttl_ms: Number(validatedPayload.ttlMs) || 15 * 60 * 1000
    });
  }

  async function getJob(actor, jobId) {
    return callRpc(RPC.jobStatus, 'director', { p_job_id: jobId, p_actor_id: String(actor?.id ?? '') });
  }

  async function claimNext(workerId = 'local-bridge') {
    return callRpc(RPC.bridgeClaim, 'bridge', { p_worker_id: String(workerId || 'local-bridge').slice(0, 80) });
  }

  async function completeJob({ jobId, workerId = 'local-bridge', result }) {
    const validated = validateJobResult(result);
    return callRpc(RPC.bridgeComplete, 'bridge', {
      p_job_id: jobId,
      p_worker_id: String(workerId || 'local-bridge').slice(0, 80),
      p_result: validated
    });
  }

  async function failJob({ jobId, workerId = 'local-bridge', error, code = 'UPSTREAM_UNAVAILABLE' }) {
    return callRpc(RPC.bridgeFail, 'bridge', {
      p_job_id: jobId,
      p_worker_id: String(workerId || 'local-bridge').slice(0, 80),
      p_error: String(error || '参谋服务暂不可用，请稍后重试').slice(0, 180),
      p_code: String(code || 'UPSTREAM_UNAVAILABLE').slice(0, 60)
    });
  }

  async function putBrief(payload) {
    const snap = payload?.snapshot || {};
    return callRpc(RPC.bridgePutBrief, 'bridge', {
      p_brief: {
        briefKind: payload.briefKind,
        runKey: payload.runKey,
        automationId: payload.automationId,
        headline: payload.headline,
        bullets: payload.bullets,
        evidenceRefs: payload.evidenceRefs,
        previewActions: payload.previewActions,
        snapshotRef: {
          asOfDate: snap.asOfDate,
          generatedAt: snap.generatedAt,
          schemaVersion: snap.schemaVersion,
          overallStatus: snap.overallStatus,
          isGreen: snap.isGreen,
          managerSyncStatus: snap.managerSyncStatus,
          sourceErrors: snap.sourceErrors,
          needsVerification: snap.needsVerification
        },
        generatedAt: payload.generatedAt
      }
    });
  }

  async function putEffect(payload) {
    return callRpc(RPC.bridgePutEffect, 'bridge', {
      p_effect: {
        taskId: payload.taskId,
        title: payload.title,
        department: payload.department,
        issuedDate: payload.issuedDate,
        windowDays: payload.windowDays,
        beforeAmount: String(payload.beforeAmount),
        beforeCount: payload.beforeCount,
        afterAmount: String(payload.afterAmount),
        afterCount: payload.afterCount,
        evidenceRef: payload.evidenceRef
      }
    });
  }

  /** 仅测试/运维用于注入隔离桥令牌；正式进程通过环境变量一次性装配 */
  function configureBridgeToken(token) {
    const next = String(token || '').trim();
    if (!next || next === dir || next === apiKey) throw configError();
    configuredBridgeToken = next;
  }

  return {
    fetchLatestBrief, ask, getJob, claimNext, completeJob, failJob, putBrief, putEffect,
    hasBridgeToken: () => Boolean(configuredBridgeToken),
    configureBridgeToken
  };
}
