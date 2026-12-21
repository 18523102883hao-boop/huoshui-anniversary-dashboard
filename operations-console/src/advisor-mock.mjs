import { randomUUID } from 'node:crypto';
import { StoreError } from './store-utils.mjs';
import {
  ADVISOR_LIMITS,
  buildAdvisorFactPack,
  buildDeterministicAdvisorReply,
  buildEffectTracking,
  buildJobView,
  buildSnapshotRef,
  containsFalseGreenClaim,
  evaluateJobTimeout,
  isTerminalJobStatus,
  nextJobStatus,
  normalizeSnapshotMeta,
  redactPhones,
  sanitizeEvidenceRef,
  validateAskPayload,
  validateBriefPut,
  validateEffectObservation,
  validateJobResult
} from './advisor-core.mjs';

/**
 * 隔离环境专用「Sales 28 参谋」内存 Mock 上游（仅由 scripts/mock-server.mjs 等本地合成入口装配）。
 * 正式 server.mjs 只允许真实 Supabase 上游，绝不会引用本模块，杜绝模拟数据进入正式逻辑。
 *
 * 复刻正式上游的契约：
 * - fetchLatestBrief / ask / getJob / claimNext / completeJob / failJob / putBrief / putEffect；
 * - 状态机 queued → leased → running → succeeded | failed | timed_out | canceled；
 * - 租约到期自动重排一次（attempt<=2），总过期时间到达后 timed_out；
 * - 幂等键 + 上下文哈希防重；快照绑定与 is_green=false 禁全绿。
 */

export const ADVISOR_MOCK_DEFAULT_TTL_MS = 60 * 1000;
export const ADVISOR_MOCK_DEFAULT_LEASE_MS = ADVISOR_LIMITS.leaseTtlMs;

const MORNING_SNAPSHOT = Object.freeze({
  asOfDate: '2026-12-16',
  generatedAt: '2026-12-16T01:00:00Z',
  schemaVersion: 'sales28.daily_facts.v2',
  overallStatus: '需核对',
  isGreen: false,
  managerSyncStatus: 'ok',
  sourceErrors: ['经理日报核账：1 条日报差额待核对']
});

const WEEKLY_SNAPSHOT = Object.freeze({
  asOfDate: '2026-12-13',
  generatedAt: '2026-12-13T01:10:00Z',
  schemaVersion: 'sales28.weekly_facts.v1',
  overallStatus: '正常',
  isGreen: true,
  managerSyncStatus: 'ok',
  sourceErrors: []
});

function buildSeedBriefs(nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const morning = validateBriefPut({
    briefKind: 'morning',
    runKey: 'sales28:morning:2026-12-16',
    automationId: '29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94',
    headline: '先核对 1 条逐单与日报差额，再按最大欠额、最低完成率双线跟进未开单人员。',
    snapshot: MORNING_SNAPSHOT,
    bullets: [
      {
        tag: '核账优先', tone: 'warn',
        text: '逐单高于日报 ¥400 的差额待核对，系统只标方向不推断原因；核账未核平前不以全绿口径汇报。',
        evidence: { kind: 'audit', label: '查看核账与差额明细' }
      },
      {
        tag: '双线关注', tone: 'info',
        text: '最大欠额与最低完成率并非同一对象，需分别安排欠额冲刺与转化节奏辅导。',
        evidence: { kind: 'tier', pct: 100, label: '查看 100% 基准档位缺口' }
      },
      {
        tag: '昨日对照', tone: 'info',
        text: '昨日成交与未开单预警已绑定当前快照，可下钻核对逐单证据。',
        evidence: { kind: 'day', label: '查看昨日成交明细', day: '2026-12-15' }
      }
    ],
    evidenceRefs: [{ kind: 'nodays', label: '连续未开单预警名单' }],
    previewActions: [{
      suggestedDraftKey: 'advisor:brief:morning:2026-12-16',
      title: '【参谋建议】今日晨会双线跟进：先核账、再盘点未开单',
      detail: '先生成 12-16 差额逐单与日报核对记录（只标方向），再分别与最大欠额、最低完成率人员完成 1v1 节奏盘点；经理同步异常需复核。',
      department: '跨部门',
      assignee: '泳训主管 / 会籍主管',
      visibility: 'team',
      evidenceRef: { kind: 'audit', label: '核账与差额明细' }
    }],
    generatedAt: nowIso
  });
  const weekly = validateBriefPut({
    briefKind: 'weekly',
    runKey: 'sales28:weekly:2026-12-13',
    automationId: '943aac4e-128c-4639-8ae7-c82fb82eaa72',
    headline: '时间进度与目标完成率分列展示，五档缺口按剩余天数线型折算，优先补齐工作量填报。',
    snapshot: WEEKLY_SNAPSHOT,
    bullets: [
      {
        tag: '时间对比', tone: 'info',
        text: '时间进度与目标完成率独立展示，100% 基准与高档目标缺口按剩余天数线性折算。',
        evidence: { kind: 'tier', pct: 100, label: '查看五档目标缺口' }
      },
      {
        tag: '工作量补录', tone: 'info',
        text: '未填报工作量人员已纳入待办提醒，请先补齐过程数据再复核转化漏斗。',
        evidence: { kind: 'nodays', label: '查看未开单与未填报名单' }
      }
    ],
    evidenceRefs: [{ kind: 'day', label: '查看昨日成交明细', day: '2026-12-13' }],
    previewActions: [{
      suggestedDraftKey: 'advisor:brief:weekly:2026-12-13',
      title: '【参谋建议】本周复盘：补齐工作量填报与次周邀约排班',
      detail: '请两位主管整理本周未填报工作量名单并完成补录，同时提交下周重点产品的体验邀约排班。',
      department: '跨部门',
      assignee: '两部门主管',
      visibility: 'team',
      evidenceRef: { kind: 'nodays', label: '未填报工作量名单' }
    }],
    generatedAt: nowIso
  });
  return [morning, weekly];
}

function buildSeedEffects() {
  return [
    validateEffectObservation({
      taskId: 'effect_seed_01',
      title: '连续未开单人员 1v1 节奏盘点草稿（合成对照）',
      department: '会籍部',
      issuedDate: '2026-12-09',
      windowDays: 7,
      beforeAmount: 2480, beforeCount: 1,
      afterAmount: 9640, afterCount: 3,
      evidenceRef: { kind: 'nodays', label: '未开单预警对照证据' }
    }),
    validateEffectObservation({
      taskId: 'effect_seed_02',
      title: '泳训体验转正包跟进提醒草稿（合成对照）',
      department: '泳训部',
      issuedDate: '2026-12-12',
      windowDays: 3,
      beforeAmount: 1800, beforeCount: 1,
      afterAmount: 7400, afterCount: 2,
      evidenceRef: { kind: 'tier', pct: 100, label: '五档缺口对照证据' }
    })
  ];
}

export function createAdvisorMock({
  snapshotFor = null,
  now = () => Date.now(),
  jobTtlMs = ADVISOR_MOCK_DEFAULT_TTL_MS,
  leaseTtlMs = ADVISOR_MOCK_DEFAULT_LEASE_MS,
  maxAttempts = 2,
  seed = true
} = {}) {
  const briefs = new Map(); // runKey -> brief
  const jobs = new Map(); // id -> job
  const idempotency = new Map(); // actorId:key -> { jobId, contextHash }
  const effects = [];
  let failNextCount = 0;

  if (seed) {
    for (const brief of buildSeedBriefs(now())) {
      briefs.set(brief.runKey, {
        ...brief,
        id: `brief_${brief.briefKind}_${Date.now()}`,
        storedAt: new Date(now()).toISOString()
      });
    }
    effects.push(...buildSeedEffects());
  }

  function expireAndRequeue() {
    const nowMs = now();
    for (const job of jobs.values()) {
      if (isTerminalJobStatus(job.status)) continue;
      const expiredAt = job.expiresAt && Date.parse(job.expiresAt) <= nowMs;
      const leaseExpired = (job.status === 'leased' || job.status === 'running') && job.leaseUntil && Date.parse(job.leaseUntil) <= nowMs;
      if (!expiredAt && !leaseExpired) continue;
      if (!expiredAt && leaseExpired && job.attempt < maxAttempts) {
        job.status = 'queued';
        job.leasedBy = null;
        job.leaseUntil = null;
        job.attempt += 1;
        job.updatedAt = new Date(nowMs).toISOString();
        continue;
      }
      job.status = 'timed_out';
      job.leasedBy = null;
      job.leaseUntil = null;
      job.error = '参谋响应超时，请保留原问题与上下文重试';
      job.updatedAt = new Date(nowMs).toISOString();
    }
  }

  function buildBriefView(brief) {
    if (!brief) return null;
    const snapshotRef = buildSnapshotRef(brief.snapshot);
    return {
      id: brief.id,
      briefKind: brief.briefKind,
      runKey: brief.runKey,
      automationId: brief.automationId,
      headline: brief.headline,
      bullets: brief.bullets.map((b) => ({
        tag: b.tag, tone: b.tone, text: b.text,
        evidence: { ...b.evidence, id: `ev_${b.evidence.kind}` }
      })),
      evidenceRefs: brief.evidenceRefs.map((e, i) => ({ ...e, id: `ev_ref_${i}_${e.kind}` })),
      previewActions: brief.previewActions.map((a, i) => ({ ...a, id: `action_${brief.briefKind}_${i}` })),
      previewMode: 'read_only',
      snapshotRef,
      needsVerification: !brief.snapshot.isGreen,
      isGreen: brief.snapshot.isGreen,
      overallStatus: brief.snapshot.overallStatus,
      storedAt: brief.storedAt
    };
  }

  async function fetchLatestBrief({ kind = 'morning' } = {}) {
    if (!['morning', 'weekly'].includes(kind)) {
      throw new StoreError('INVALID_INPUT', '简报类型仅支持 morning 或 weekly', 400, 'kind');
    }
    const matches = [...briefs.values()]
      .filter((b) => b.briefKind === kind)
      .sort((a, b) => String(b.snapshot.generatedAt).localeCompare(String(a.snapshot.generatedAt)));
    const brief = matches[0] || null;
    return {
      configured: true,
      kind,
      brief: buildBriefView(brief),
      effectTracking: buildEffectTracking(effects),
      automation: {
        morning: { id: '29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94', label: 'Sales 28 每日作战简报（周二至周日 08:30）' },
        weekly: { id: '943aac4e-128c-4639-8ae7-c82fb82eaa72', label: 'Sales 28 每周经营复盘（周一 09:00）' }
      }[kind],
      generatedAt: new Date(now()).toISOString()
    };
  }

  async function putBrief(payload) {
    const validated = validateBriefPut(payload);
    const existing = briefs.get(validated.runKey);
    if (existing) {
      return { inserted: false, duplicate: true, runKey: validated.runKey, brief: buildBriefView(existing) };
    }
    const stored = {
      ...validated,
      id: `brief_${validated.briefKind}_${randomUUID()}`,
      storedAt: new Date(now()).toISOString()
    };
    briefs.set(validated.runKey, stored);
    return { inserted: true, duplicate: false, runKey: validated.runKey, brief: buildBriefView(stored) };
  }

  async function putEffect(payload) {
    const validated = validateEffectObservation(payload);
    if (validated.taskId) {
      const dup = effects.find((e) => e.taskId === validated.taskId && e.issuedDate === validated.issuedDate);
      if (dup) return { inserted: false, duplicate: true, id: dup.id, taskId: dup.taskId, effect: buildEffectTracking([dup])[0] };
    }
    const stored = { ...validated, id: `effect_${randomUUID()}` };
    effects.push(stored);
    return { inserted: true, duplicate: false, id: stored.id, taskId: stored.taskId, effect: buildEffectTracking([stored])[0] };
  }

  async function ask(actor, payload, options = {}) {
    const validated = validateAskPayload(payload, actor);
    const actorId = String(actor?.id || '');
    const idemKey = `${actorId}:${validated.idempotencyKey}`;
    const existingRef = idempotency.get(idemKey);
    if (existingRef) {
      if (existingRef.contextHash !== validated.contextHash) {
        throw new StoreError('CONFLICT', '同一幂等键不能用于不同问题或上下文', 409, 'idempotencyKey');
      }
      const existing = jobs.get(existingRef.jobId);
      return { jobId: existing.id, status: existing.status, idempotentReplay: true, needsVerification: !existing.snapshotRef.isGreen, expiresAt: existing.expiresAt };
    }

    const nowMs = now();
    const snapshotRef = buildSnapshotRef(validated.context.snapshot);
    const selection = validated.context;
    let factPack = options.factPack && options.factPack.kind === 'sales28.advisor_fact_pack.v1' ? options.factPack : null;
    if (!factPack && typeof snapshotFor === 'function') {
      try {
        const snapshot = await snapshotFor({ scope: 'director', view: selection.view, range: selection.range });
        factPack = buildAdvisorFactPack(snapshot, {
          view: selection.view, range: selection.range, deptFilter: selection.deptFilter,
          periodLabel: selection.periodLabel, deptLabel: selection.deptLabel, snapshotRef
        });
      } catch {
        factPack = null;
      }
    }
    const id = randomUUID();
    const timestamp = new Date(nowMs).toISOString();
    const job = {
      id, actorId,
      question: validated.question,
      context: {
        view: selection.view, range: selection.range, deptFilter: selection.deptFilter,
        periodLabel: selection.periodLabel, deptLabel: selection.deptLabel
      },
      contextHash: validated.contextHash,
      idempotencyKey: validated.idempotencyKey,
      snapshotRef,
      factPack,
      status: 'queued',
      attempt: 1,
      maxAttempts,
      leasedBy: null,
      leaseUntil: null,
      expiresAt: new Date(nowMs + jobTtlMs).toISOString(),
      answer: null, evidenceRefs: [], previewActions: [], error: null, errorCode: null,
      createdAt: timestamp, updatedAt: timestamp, completedAt: null
    };
    jobs.set(id, job);
    idempotency.set(idemKey, { jobId: id, contextHash: validated.contextHash });
    return { jobId: id, status: 'queued', idempotentReplay: false, needsVerification: !snapshotRef.isGreen, expiresAt: job.expiresAt };
  }

  async function getJob(actor, jobId) {
    expireAndRequeue();
    const job = jobs.get(jobId);
    if (!job) throw new StoreError('NOT_FOUND', '追问任务不存在或已过期', 404, 'jobId');
    if (String(job.actorId) !== String(actor?.id || '')) throw new StoreError('FORBIDDEN', '无权查看该追问任务', 403);
    return buildJobView(job);
  }

  async function claimNext(workerId = 'local-bridge') {
    expireAndRequeue();
    const job = [...jobs.values()]
      .filter((j) => j.status === 'queued')
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
    if (!job) return null;
    const nowMs = now();
    job.status = nextJobStatus(job.status, 'claim');
    job.leasedBy = String(workerId || 'local-bridge').slice(0, 80);
    job.leaseUntil = new Date(nowMs + leaseTtlMs).toISOString();
    job.updatedAt = new Date(nowMs).toISOString();
    return {
      jobId: job.id,
      attempt: job.attempt,
      leaseUntil: job.leaseUntil,
      expiresAt: job.expiresAt,
      question: job.question,
      context: job.context,
      snapshotRef: job.snapshotRef,
      factPack: job.factPack
    };
  }

  async function completeJob({ jobId, workerId = 'local-bridge', result }) {
    const job = jobs.get(jobId);
    if (!job) throw new StoreError('NOT_FOUND', '追问任务不存在', 404, 'jobId');
    if (!['leased', 'running'].includes(job.status)) {
      if (job.status === 'succeeded' && job.answer) return buildJobView(job);
      throw new StoreError('CONFLICT', `任务状态 ${job.status} 不能回写结果`, 409);
    }
    if (job.leasedBy && job.leasedBy !== workerId) {
      throw new StoreError('CONFLICT', '任务租约已属于其他工作进程', 409);
    }
    const validated = validateJobResult(result);
    if (containsFalseGreenClaim(validated.answer, job.snapshotRef.isGreen)) {
      throw new StoreError('INVALID_INPUT', '快照未全绿时答复不得宣称全绿，请核对后重写', 400, 'answer');
    }
    if (validated.snapshot) {
      const s = validated.snapshot;
      const ref = job.snapshotRef;
      if (s.asOfDate !== ref.asOfDate || s.schemaVersion !== ref.schemaVersion || s.isGreen !== ref.isGreen || s.overallStatus !== ref.overallStatus) {
        throw new StoreError('CONFLICT', '回写结果绑定的快照与追问不一致，已拒绝写入', 409);
      }
    }
    if (failNextCount > 0) {
      failNextCount -= 1;
      job.status = nextJobStatus(job.status, 'fail');
      job.error = '参谋服务瞬时不可用（隔离模拟失败）';
      job.errorCode = 'UPSTREAM_UNAVAILABLE';
      job.updatedAt = new Date(now()).toISOString();
      return buildJobView(job);
    }
    job.status = nextJobStatus(job.status, 'succeed');
    job.answer = validated.answer;
    job.evidenceRefs = validated.evidenceRefs;
    job.previewActions = validated.previewActions;
    job.error = null;
    job.leaseUntil = null;
    job.completedAt = new Date(now()).toISOString();
    job.updatedAt = job.completedAt;
    return buildJobView(job);
  }

  async function failJob({ jobId, workerId = 'local-bridge', error = '参谋服务暂不可用，请稍后重试', code = 'UPSTREAM_UNAVAILABLE' }) {
    const job = jobs.get(jobId);
    if (!job) throw new StoreError('NOT_FOUND', '追问任务不存在', 404, 'jobId');
    if (job.status === 'succeeded') return buildJobView(job);
    if (!['leased', 'running'].includes(job.status)) {
      throw new StoreError('CONFLICT', `任务状态 ${job.status} 不能标记失败`, 409);
    }
    if (job.leasedBy && job.leasedBy !== workerId) {
      throw new StoreError('CONFLICT', '任务租约已属于其他工作进程', 409);
    }
    job.status = nextJobStatus(job.status, 'fail');
    job.error = redactPhones(String(error || '').slice(0, 180)) || '参谋服务暂不可用，请稍后重试';
    job.errorCode = String(code || 'UPSTREAM_UNAVAILABLE').slice(0, 60);
    job.leaseUntil = null;
    job.updatedAt = new Date(now()).toISOString();
    return buildJobView(job);
  }

  async function runDeterministicOnce(workerId = 'local-bridge') {
    const claimed = await claimNext(workerId);
    if (!claimed) return null;
    if (!claimed.factPack) {
      return failJob({ jobId: claimed.jobId, workerId, error: '快照事实包准备失败，请核对业绩数据源后重试' });
    }
    const reply = buildDeterministicAdvisorReply({
      question: claimed.question,
      context: claimed.context,
      factPack: claimed.factPack,
      snapshotRef: claimed.snapshotRef
    });
    return completeJob({ jobId: claimed.jobId, workerId, result: reply });
  }

  function debugSnapshot() {
    return {
      briefs: briefs.size,
      jobs: [...jobs.values()].map((j) => ({ id: j.id, status: j.status, attempt: j.attempt })),
      effects: effects.length
    };
  }

  return {
    mock: true,
    fetchLatestBrief,
    putBrief,
    putEffect,
    ask,
    getJob,
    claimNext,
    completeJob,
    failJob,
    runDeterministicOnce,
    expireAndRequeue,
    failNext(n = 1) { failNextCount = Math.max(0, Number(n) || 0); },
    debugSnapshot,
    limits: { ...ADVISOR_LIMITS, jobTtlMs, leaseTtlMs }
  };
}

/** 判断上游对象是否符合 http-app 期望的参谋存储接口 */
export function isAdvisorUpstream(value) {
  return Boolean(value && typeof value.fetchLatestBrief === 'function' && typeof value.ask === 'function'
    && typeof value.getJob === 'function' && typeof value.claimNext === 'function'
    && typeof value.completeJob === 'function' && typeof value.failJob === 'function' && typeof value.putBrief === 'function');
}

export { sanitizeEvidenceRef, evaluateJobTimeout, normalizeSnapshotMeta };
