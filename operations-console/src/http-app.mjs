import { reportId, reportInput } from './report-upstream.mjs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import {
  SESSION_COOKIE, SESSION_TTL_MS, PERSISTENT_REPORT_COOKIE_SECONDS, makeSessionV2, verifySessionV2, parseCookies, sessionCookie, clearedSessionCookie,
  isSecureRequest, requestIp
} from './server-core.mjs';
import {
  normalizePhone, isValidPhone, maskPhone, initialPasswordFor, validateNewPassword,
  hashPassword, verifyPassword, verifyInitialPassword, createLoginLimiter, createSessionStateCache, LOGIN_LIMITS
} from './auth-core.mjs';
import {
  isStudentOwnedByCoach, assertStudentOwnedByActor, sliceBatchForActor, canActorViewBatch,
  canUseBusinessModules, canManageCoaches, canUsePerformanceBoard, isVenueManagerActor, isAdminActor,
  resolveWebRole, mustChangePasswordBeforeUse, canUseMarketingCenter, canAccessSocialMediaConsole, canEditMarketingLibrary,
  resolveManagerDepartment, parseManagerDepartments, departmentLabel, isMarketingActor,
  canAccessCrmPool, canAccessAssessment, canAccessReport, isManagerActor,
  parseTasksViewerPhones, isTasksViewerActor, canAccessTasks, resolveTaskActorId
} from './rbac-core.mjs';
import { createMarketingStore } from './marketing-store.mjs';
import {
  evaluateLowFan, validateTopicPayload, validateBenchmarkPayload, validateTemplatePayload, validateKnowledgePayload,
  validateChannelPayload, validateMarketingTaskPayload, validateMarketingTaskPatchPayload, validateMarketingCommentPayload,
  validateScoringConfig, validateManagerSubmit, validateDirectorReview, canActorViewMarketingItem, sliceMarketingItems,
  parseMarketingAiPhones, canUseMarketingAiBreakdown, isMarketingAdmin, isMarketingItemOwner, marketingItemOwnerId,
  canActorViewTemplate, sliceMarketingTemplates, canActorManageTopicShare, topicIdFromTemplate, decorateTopicForActor,
  decorateTemplateForActor, isPrivateMarketingItem, templateReferenceMeta, isTemplateReferenceTeamValid,
  preserveHiddenTemplateReference,
  TOPIC_VISIBILITIES, VISIBILITY_LABELS,
  exportRowsFor, toCsv, EXPORT_COLUMNS, BUSINESS_LINES, BUSINESS_LINE_LABELS, PLATFORMS, PLATFORM_LABELS,
  TEMPLATE_PLATFORMS, TEMPLATE_FORMATS, KNOWLEDGE_CATEGORIES, TOPIC_SOURCE_TYPES, TOPIC_STATUSES, TOPIC_STATUS_LABELS,
  SCORE_DIMENSIONS, WEIGHT_LABEL, DEFAULT_THRESHOLDS, DEFAULT_WEIGHTS, BENCHMARK_SOURCES, COMMENT_TARGET_TYPES, isValidHttpUrl
} from './marketing-core.mjs';
import { createCrmPoolMemoryStore } from './crm-pool-store.mjs';
import {
  CRM_POOL_LIMIT, CRM_MAX_BATCH_ROWS, CRM_BATCH_ID_PATTERN, CRM_POOL_ERRORS, CRM_RETURN_REASONS, CRM_STOP_REASONS,
  CRM_INTENT_LABELS, CRM_FOLLOWUP_RESULTS, CRM_FOLLOWUP_RESULT_LABELS, CRM_POOL_STATUS_LABELS,
  crmPoolError, overdueKindOf, ownerOverdueStats, countClaimedForOwner, toPoolLeadDto, toOwnedLeadDto, toFollowupDto,
  validateFollowupPayload, validateReturnReason, validateStopReason, validateTransferPayload,
  buildCrmPoolOverview, processImportRows, buildSyntheticImportFixture, toMs, isoFromMs,
  computeCrmImportFingerprint, parseCrmStaffDepartments, normalizeCrmStaffDirectory, globalCooldownActive,
  normalizeCrmPhone
} from './crm-pool-core.mjs';
import {
  parseDouyinAccountMap, resolveActorDouyinSlot, createDouyinBridgeClient, DOUYIN_EVIDENCE_NOTE, DOUYIN_BRIDGE_TIMEOUT_MS
} from './douyin-core.mjs';
import {
  createMarketingAiBridgeClient, buildBreakdownPrompt, normalizeBreakdownResult, normalizeSourceMaterial, playableScriptIssues, isPlayableVoiceover, generateTemplateFallback,
  buildTemplateStructure, buildBreakdownBodyMd, buildTaskDraftDetail, findAiTemplateForTopic,
  clipText, MARKETING_AI_BRIDGE_TIMEOUT_MS, MARKETING_AI_STRUCTURE_BUDGET, MARKETING_AI_BODY_MD_MAX,
  MARKETING_AI_DETAIL_MAX, MARKETING_AI_TEMPLATE_PREFIX, MARKETING_AI_FALLBACK_LABEL
} from './marketing-ai-core.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { buildBatchDocument, buildStats, normalizeBusinessDate, normalizeProjectIds, visibleBatchProjectIds } from './batch-core.mjs';
import { parseScore, ScoreError, validateStatus } from './score-core.mjs';
import { PROJECTS, getProject, isProjectHidden, projectGroups, unitLabel } from './projects.mjs';
import { studentLevelText, studentLevelStyle, normalizeStudentLevel, studentLevelOptions } from './student-levels.mjs';
import { StoreError, entryId, newBatchId, newEntryAttemptNo } from './store-utils.mjs';
import { performanceScopeFor, readPerformanceSelection, sanitizePerformanceSnapshot } from './performance-core.mjs';
import { isPerformanceStaticPath, parsePerformanceRelative, canRoleAccessPerformanceAsset } from './performance-static.mjs';
import {
  validateCreateTaskPayload, validateDirectorPatchPayload, validateManagerSubmitPayload,
  validateReviewTaskPayload, validateTaskId
} from './tasks-core.mjs';
import {
  validateMeetingNoteId, validateMeetingAssetId, validateMeetingFilter, validateMeetingLimit,
  validateMeetingVisibilityPayload, decodeMeetingAsset
} from './meeting-notes-core.mjs';
import {
  ADVISOR_BRIEF_KINDS, ADVISOR_LIMITS, buildAdvisorFactPack,
  validateAskPayload, validateBriefPut, validateBridgeSignature, validateEffectObservation, validateJobId
} from './advisor-core.mjs';
import {
  TV_DEVICE_COOKIE, TV_PAIR_LIMITS, TV_PAIR_TTL_MS,
  clearedTvDeviceCookie, generateDeviceToken, generatePairCode,
  makeTvDeviceToken, readAfterSeq, readInitialSnapshot, readSnapshotSince, sha256Hex, tvDeviceCookie,
  validateDeviceId, validateDeviceLabel, validatePairCode,
  validateTestCelebrationPayload, verifyTvDeviceToken
} from './tv-core.mjs';
import {
  isTvMainPagePath, isTvPairPagePath, isTvPath, parseTvPublicAsset
} from './tv-static.mjs';
import {
  WECOM_STATE_COOKIE, WECOM_REPORT_SESSION_TTL_MS, WECOM_AUTH_SCOPE_REPORT_ONLY,
  isWecomUserAgent, wecomStateCookie, clearedWecomStateCookie
} from './wecom-sso.mjs';

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.mp3': 'audio/mpeg'
});
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; img-src 'self' data:; font-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
/** 业绩看板四端页面：只允许同源嵌入、只允许同源脚本/样式/接口，禁止任何外链或公开只读 key 直连 */
const PERFORMANCE_CSP = "default-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";
/** 办公室实时电视大屏：全站零内联脚本，仅允许同源样式/脚本/媒体/图片与接口 */
const TV_CSP = "default-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** 下发给前端的学员字段白名单：家长手机号等隐私字段永远不出现在响应里 */
const STUDENT_ROW_FIELDS = Object.freeze(['id', 'name', 'gender', 'age', 'birthDate', 'level', 'coachId', 'coachIds', 'enrollDate']);
function pickStudentRow(row) {
  const picked = {};
  for (const field of STUDENT_ROW_FIELDS) if (row && row[field] !== undefined) picked[field] = row[field];
  return picked;
}
const BATCH_ENTRY_CHUNK = 50;

function send(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  response.end(body);
}
function ok(response, data, headers = {}) { return send(response, 200, { success: true, data }, headers); }
function fail(response, error) {
  const status = Number(error?.status) || (error instanceof ScoreError ? 400 : 500);
  const code = error?.code || (error instanceof ScoreError ? 'INVALID_INPUT' : 'SERVER_ERROR');
  const message = error?.status || error instanceof ScoreError ? error.message : '服务器开小差了，请稍后再试';
  return send(response, status, { success: false, code, message, ...(error?.field ? { field: error.field } : {}) });
}
function perfFailText(response, status, text) {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': PERFORMANCE_CSP,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'same-origin'
  });
  return response.end(text);
}
function badRequest(message, field) { return new StoreError('INVALID_INPUT', message, 400, field); }
/** 会议白板配图二进制输出：强制 nosniff / default-src 'none' / 仅私有缓存，杜绝匿名外链与 MIME 嗅探 */
function writeMeetingAsset(response, asset) {
  const { buffer, mimeType } = decodeMeetingAsset(asset);
  response.writeHead(200, {
    'Content-Type': mimeType,
    'Content-Length': String(buffer.length),
    'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer'
  });
  return response.end(buffer);
}

/**
 * 创建网页中枢的 HTTP 处理器。
 * @param {{ store: object|null, initError?: Error|null, config: object }} options
 */
export function createHandler({ store, initError = null, config = {} }) {
  const secret = String(config.secret || '');
  const pepper = String(config.pepper || '');
  const adminPhones = new Set((config.adminPhones || []).map(normalizePhone).filter(Boolean));
  const managerPhones = new Set((config.managerPhones || []).map(normalizePhone).filter(Boolean));
  const marketingPhones = new Set((config.marketingPhones || []).map(normalizePhone).filter(Boolean));
  // 任务盯办白名单（WEB_TASKS_VIEWER_PHONES）：仅对命中手机号的市场部负责人放行，绝不对全部 marketing 放开
  const tasksViewerPhones = parseTasksViewerPhones(config.tasksViewerPhones || []);
  const managerDepartments = parseManagerDepartments(config.managerDepartments || []);
  const crmStaffDepartments = parseCrmStaffDepartments(config.crmStaffDepartments || '');
  const crmStaffDirectory = normalizeCrmStaffDirectory(config.crmStaffDirectory || []);
  const staticDir = String(config.staticDir || '');
  const performanceDir = String(config.performanceDir || '');
  const tvDir = String(config.tvDir || '');
  const performanceUpstream = config.performanceUpstream && typeof config.performanceUpstream.fetchSnapshot === 'function'
    ? config.performanceUpstream
    : null;
  const tasksUpstream = config.tasksUpstream && typeof config.tasksUpstream.listForActor === 'function'
    ? config.tasksUpstream
    : (config.tasksMock && typeof config.tasksMock.listForActor === 'function' ? config.tasksMock : null);
  const managerReportsUpstream = config.managerReportsUpstream && typeof config.managerReportsUpstream.fetchOverview === 'function'
    ? config.managerReportsUpstream
    : (config.managerReportsMock && typeof config.managerReportsMock.fetchOverview === 'function' ? config.managerReportsMock : null);
  const tvUpstream = config.tvUpstream && typeof config.tvUpstream.fetchSnapshot === 'function'
    ? config.tvUpstream
    : (config.tvMock && typeof config.tvMock.fetchSnapshot === 'function' ? config.tvMock : null);
  const wecomSso = config.wecomSso && typeof config.wecomSso.issueState === 'function' ? config.wecomSso : null;
  const wecomEnabled = Boolean(wecomSso && typeof config.reportUpstream?.resolveWecomActor === 'function');
  const advisorUpstream = config.advisorUpstream && typeof config.advisorUpstream.ask === 'function'
    ? config.advisorUpstream
    : (config.advisorMock && typeof config.advisorMock.ask === 'function' ? config.advisorMock : null);
  const advisorBridgeSecret = String(config.advisorBridgeSecret || '').trim();
  const wecomCookiePath = wecomSso?.cookiePath || '/assessment';
  const wecomMountPath = wecomSso?.mountPath ?? '/assessment';
  const limiter = createLoginLimiter({ limits: config.loginLimits || LOGIN_LIMITS });
  const nowFn = typeof config.now === 'function' ? config.now : () => Date.now();
  const marketingStore = config.marketingStore && typeof config.marketingStore.listTopics === 'function'
    ? config.marketingStore
    : createMarketingStore({ now: nowFn });
  const tvPairLimiter = createLoginLimiter({ limits: config.tvPairLimits || TV_PAIR_LIMITS, now: nowFn });
  // 抖音收藏同步：手机号→slot 映射仅来自环境变量；桥客户端默认 60s 超时（≥45s）
  const douyinAccountMap = parseDouyinAccountMap(config.douyinAccountMap || []);
  // 模块 4 · CRM 客户公海：直接装配测试/本地默认内存 store；server.mjs 按失败关闭口径装配持久化适配器
  const crmPoolStore = config.crmPoolStore && typeof config.crmPoolStore.listPage === 'function'
    && typeof config.crmPoolStore.getLeadDetail === 'function'
    ? config.crmPoolStore
    : createCrmPoolMemoryStore();
  // 营销 AI 拆解白名单：仅部署环境配置的手机号可用（张浩/傅岩珂/冯迪/冉梦婷/湛娟）；未配置时失败关闭
  const marketingAiPhones = parseMarketingAiPhones(config.marketingAiPhones || []);
  const douyinBridge = config.douyinBridge && typeof config.douyinBridge.status === 'function'
    ? config.douyinBridge
    : (String(config.douyinBridgeUrl || '').trim()
      ? createDouyinBridgeClient({ baseUrl: config.douyinBridgeUrl, timeoutMs: config.douyinBridgeTimeoutMs || DOUYIN_BRIDGE_TIMEOUT_MS })
      : null);
  // 营销 AI 拆解：经本机 AI 桥（127.0.0.1:18883）调用既有模型通道；默认超时 120s（≥90s）
  const marketingAiBridge = config.marketingAiDisabled === true ? null
    : (typeof config.marketingAiBridge?.generate === 'function' ? config.marketingAiBridge
      : createMarketingAiBridgeClient({
        baseUrl: config.marketingAiBridgeUrl, token: config.marketingAiBridgeToken,
        timeoutMs: config.marketingAiBridgeTimeoutMs || MARKETING_AI_BRIDGE_TIMEOUT_MS
      }));
  const sessionCache = createSessionStateCache({ ttlMs: config.sessionCacheTtlMs ?? 30000 });
  const tvDeviceCache = createSessionStateCache({ ttlMs: config.tvDeviceCacheTtlMs ?? 30000, now: nowFn });

  function requireStore() {
    if (!store) throw new StoreError(initError?.code || 'NOT_CONFIGURED', initError?.message || '服务尚未就绪，请稍后再试', 503);
    return store;
  }
  function requireAdvisorUpstream() {
    if (!advisorUpstream) throw new StoreError('NOT_CONFIGURED', '经营参谋数据源尚未配置，请先应用隔离迁移并配置参谋上游', 503);
    return advisorUpstream;
  }
  async function rawBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new StoreError('PAYLOAD_TOO_LARGE', '上传内容过大，请分批上传', 413);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  function parseBridgeJson(raw) {
    if (!raw) return {};
    try { return JSON.parse(raw); }
    catch { throw badRequest('请求格式不是有效 JSON'); }
  }
  /** 由规范化业绩快照生成脱敏聚合事实包（仅总监口径；失败时返回 null，由 Worker 标记失败并保留原问题） */
  async function buildDirectorFactPack(context) {
    try {
      const selection = { scope: 'director', view: context.view, range: context.range };
      let snapshot;
      if (performanceUpstream) snapshot = await performanceUpstream.fetchSnapshot(selection);
      else if (typeof config.performanceMock === 'function') snapshot = sanitizePerformanceSnapshot(await config.performanceMock(selection), 'director');
      else return null;
      const s = context.snapshot;
      return buildAdvisorFactPack(snapshot, {
        view: context.view, range: context.range, deptFilter: context.deptFilter,
        periodLabel: context.periodLabel, deptLabel: context.deptLabel,
        snapshotRef: {
          asOfDate: s.asOfDate, generatedAt: s.generatedAt, schemaVersion: s.schemaVersion,
          overallStatus: s.overallStatus, isGreen: s.isGreen, managerSyncStatus: s.managerSyncStatus,
          sourceErrors: s.sourceErrors, needsVerification: s.needsVerification
        }
      });
    } catch {
      return null;
    }
  }
  function resolveRoleFor(user, auth = null) {
    return resolveWebRole({ user, auth, adminPhones, managerPhones, marketingPhones });
  }

  /** 计算角色所属部门：经理读取环境映射配置，其余角色为通用 */
  function actorDepartmentFor(role, phone) {
    return role === 'manager' ? resolveManagerDepartment(phone, managerDepartments) : 'general';
  }

  async function body(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new StoreError('PAYLOAD_TOO_LARGE', '上传内容过大，请分批上传', 413);
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return {};
    try { return JSON.parse(raw); }
    catch { throw badRequest('请求格式不是有效 JSON'); }
  }

  function clearAllSessionCookies(request) {
    const secure = isSecureRequest(request);
    if (wecomCookiePath && wecomCookiePath !== '/') {
      return [
        clearedSessionCookie({ secure, path: '/' }),
        clearedSessionCookie({ secure, path: wecomCookiePath })
      ];
    }
    return clearedSessionCookie({ secure, path: '/' });
  }

  async function verifyWecomBinding(payload) {
    if (!config.revocations) return;
    if (!payload.wecomUserId || !config.reportUpstream?.resolveWecomActor) {
      throw new StoreError('AUTH_REQUIRED', '企微授权已失效，请重新登录', 401);
    }
    const actor = await config.reportUpstream.resolveWecomActor({ wecomUserId: payload.wecomUserId });
    if (String(actor.actorId) !== payload.uid) {
      throw new StoreError('AUTH_REQUIRED', '企微授权已失效，请重新登录', 401);
    }
  }

  /**
   * 仅检查请求是否已携带有效报单会话（不修改响应头，用于决定企微入口是否触发 OAuth 跳转）。
   */
  async function hasValidReportSession(request) {
    const token = parseCookies(request.headers.cookie || '')[SESSION_COOKIE];
    const verified = verifySessionV2(token, secret, nowFn());
    if (!verified.valid || await config.revocations?.has(token)) return false;
    const payload = verified.payload;
    if (payload.authScope === WECOM_AUTH_SCOPE_REPORT_ONLY && payload.exp !== null) {
      try {
        await verifyWecomBinding(payload);
        return true;
      } catch {
        return false;
      }
    }
    if (!store) return false;
    try {
      let state = sessionCache.get(payload.uid);
      if (!state) {
        state = await store.getSessionState(payload.uid);
        sessionCache.set(payload.uid, state);
      }
      return state?.exists === true && state.disabled !== true && Number(state.tokenVersion) === Number(payload.tv);
    } catch {
      return false;
    }
  }

  function startWecomOAuth(request, response) {
    const { state } = wecomSso.issueState();
    const location = wecomSso.buildAuthorizeUrl(state);
    response.writeHead(302, {
      Location: location,
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Set-Cookie': wecomStateCookie(state, { secure: isSecureRequest(request), path: wecomCookiePath })
    });
    return response.end();
  }

  function redirectWecomReportError(request, response, errorCode) {
    const secure = isSecureRequest(request);
    response.writeHead(302, {
      Location: `${wecomMountPath}/report?sso_error=${encodeURIComponent(errorCode)}`,
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Set-Cookie': clearedWecomStateCookie({ secure, path: wecomCookiePath })
    });
    return response.end();
  }

  async function handleWecomCallback(request, response, url) {
    if (!wecomEnabled) throw new StoreError('NOT_FOUND', '接口不存在', 404);
    const cookies = parseCookies(request.headers.cookie || '');
    const queryState = url.searchParams.get('state') || '';
    const cookieState = cookies[WECOM_STATE_COOKIE] || '';
    const checked = wecomSso.verifyState({ queryState, cookieState });
    if (!checked.valid) {
      return redirectWecomReportError(request, response, 'state_invalid');
    }

    const code = url.searchParams.get('code') || '';
    if (!code) {
      return redirectWecomReportError(request, response, 'code_invalid');
    }

    const member = await wecomSso.exchangeCodeForUser(code);
    if (!member.ok) {
      return redirectWecomReportError(request, response, member.errorCode || 'wecom_unavailable');
    }

    let resolved;
    try {
      resolved = await config.reportUpstream.resolveWecomActor({
        wecomUserId: member.userid,
        wecomName: member.name
      });
    } catch (error) {
      if (error?.code === 'REPORT_ACCESS' || error?.status === 403) {
        return redirectWecomReportError(request, response, 'staff_unmatched');
      }
      return redirectWecomReportError(request, response, 'service_unavailable');
    }

    const ttlMs = config.wecomSessionTtlMs ?? WECOM_REPORT_SESSION_TTL_MS;
    const token = makeSessionV2({
      user: {
        id: resolved.actorId,
        name: resolved.staffName,
        role: 'coach',
        isAdmin: false,
        isManager: false,
        phoneMask: ''
      },
      tokenVersion: 0,
      wecomUserId: member.userid,
      isDefaultPassword: false,
      authScope: WECOM_AUTH_SCOPE_REPORT_ONLY,
      secret,
      now: nowFn(),
      ttlMs
    });

    const secure = isSecureRequest(request);
    const setCookies = [
      clearedWecomStateCookie({ secure, path: wecomCookiePath })
    ];
    if (wecomCookiePath !== '/') {
      setCookies.push(clearedSessionCookie({ secure, path: '/' }));
    }
    setCookies.push(sessionCookie(token, { maxAgeSeconds: Math.floor(ttlMs / 1000), secure, path: wecomCookiePath }));

    console.log(JSON.stringify({
      event: 'wecom.sso.login_ok',
      actorId: resolved.actorId,
      matchedBy: resolved.matchedBy,
      isTest: resolved.isTest === true
    }));

    response.writeHead(302, {
      Location: `${wecomMountPath}/report`,
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Set-Cookie': setCookies
    });
    return response.end();
  }

  /**
   * 解析本次请求的身份。绝不存在进程级“当前登录人”：
   * 每个请求都从签名 Cookie 独立解析，写操作强制实时查库。
   * 最小权限约束：authScope === 'report_only' 的企微免登会话默认一律 403，
   * 仅显式传入 allowReportOnly=true 的报单相关接口允许通过。
   */
  async function resolveActor(request, response, { fresh = false, allowReportOnly = false } = {}) {
    const token = parseCookies(request.headers.cookie || '')[SESSION_COOKIE];
    const verified = verifySessionV2(token, secret, nowFn());
    if (!verified.valid || await config.revocations?.has(token)) {
      response.setHeader('Set-Cookie', clearAllSessionCookies(request));
      throw new StoreError('AUTH_REQUIRED', '请先登录后再操作', 401);
    }
    const payload = verified.payload;
    const reportOnly = payload.authScope === WECOM_AUTH_SCOPE_REPORT_ONLY;
    const persistentReport = reportOnly && payload.exp === null;
    if (reportOnly) {
      if (!allowReportOnly) {
        throw new StoreError('FORBIDDEN', '企业微信快捷报单会话仅限访问业绩上报，请使用账号密码登录管理中枢', 403);
      }
      if (!persistentReport) {
        await verifyWecomBinding(payload);
        return {
          id: String(payload.uid),
          name: String(payload.name || '未命名'),
          role: 'coach',
          isAdmin: false,
          isManager: false,
          webRole: '',
          phone: '',
          phoneMask: '',
          isDefaultPassword: false,
          tokenVersion: 0,
          authScope: WECOM_AUTH_SCOPE_REPORT_ONLY
        };
      }
    }
    let state = fresh ? null : sessionCache.get(payload.uid);
    if (!state) {
      state = await requireStore().getSessionState(payload.uid);
      sessionCache.set(payload.uid, state);
    }
    const valid = state?.exists === true && state.disabled !== true && Number(state.tokenVersion) === Number(payload.tv);
    if (!valid) {
      sessionCache.clear(payload.uid);
      response.setHeader('Set-Cookie', clearAllSessionCookies(request));
      throw new StoreError('AUTH_REQUIRED', '登录状态已失效，请重新登录', 401);
    }
    const role = resolveRoleFor(state, { webRole: state.webRole, phone: state.phone });
    const department = actorDepartmentFor(role, state.phone);
    if (persistentReport) {
      // R3-05：持久报单会话的签发与复验统一走 canAccessReport（与业绩上报权限同口径，不再依赖体测能力）
      const actor = {
        role, webRole: state.webRole, isAdmin: role === 'admin', isManager: role === 'manager',
        isDefaultPassword: state.isDefaultPassword === true,
        accountRole: String(state.accountRole || state.role || ''), rawRole: String(state.accountRole || state.role || '')
      };
      if (!canAccessReport(actor) || mustChangePasswordBeforeUse(actor)) {
        response.setHeader('Set-Cookie', clearAllSessionCookies(request));
        throw new StoreError('AUTH_REQUIRED', '登录状态已失效，请重新登录', 401);
      }
      response.setHeader('Set-Cookie', sessionCookie(token, {
        secure: isSecureRequest(request), path: wecomCookiePath,
        maxAgeSeconds: PERSISTENT_REPORT_COOKIE_SECONDS
      }));
      return { id: String(payload.uid), name: state.name || payload.name, role: 'coach', authScope: WECOM_AUTH_SCOPE_REPORT_ONLY };
    }
    return {
      id: String(payload.uid),
      name: state.name || payload.name || '未命名',
      role,
      isAdmin: role === 'admin',
      isManager: role === 'manager',
      isMarketing: role === 'marketing',
      department,
      departmentLabel: departmentLabel(department),
      webRole: String(state.webRole || ''),
      accountRole: String(state.accountRole || state.role || ''),
      phone: normalizePhone(state.phone),
      phoneMask: maskPhone(state.phone),
      isDefaultPassword: state.isDefaultPassword === true,
      tokenVersion: Number(state.tokenVersion) || 0,
      authScope: 'full'
    };
  }
  function requireVenueManager(actor) {
    if (!canManageCoaches(actor)) throw new StoreError('FORBIDDEN', '只有总监或经理可以访问该功能', 403);
    return actor;
  }
  /** 业务模块（体测总览/体测中心/学员名册/教练团队）允许馆长、经理与教练使用；经理初始密码须先改密 */
  async function resolveBusinessActor(request, response, options = {}) {
    const actor = await resolveActor(request, response, { ...options, fresh: true });
    if (!canUseBusinessModules(actor)) {
      throw new StoreError('FORBIDDEN', '当前账号无权访问该业务模块', 403);
    }
    if (mustChangePasswordBeforeUse(actor)) {
      throw new StoreError('PASSWORD_CHANGE_REQUIRED', '首次登录请先修改初始密码', 403);
    }
    return actor;
  }
  /** 业绩上报接口允许完整业务会话或企微免登 report_only 会话访问（N9：独立 canAccessReport，不被体测能力连带拒绝） */
  async function resolveReportActor(request, response) {
    const actor = await resolveActor(request, response, { fresh: true, allowReportOnly: true });
    if (actor.authScope === WECOM_AUTH_SCOPE_REPORT_ONLY) {
      return actor;
    }
    if (!canAccessReport(actor)) {
      throw new StoreError('FORBIDDEN', '当前账号无权访问业绩上报', 403);
    }
    if (mustChangePasswordBeforeUse(actor)) {
      throw new StoreError('PASSWORD_CHANGE_REQUIRED', '首次登录请先修改初始密码', 403);
    }
    return actor;
  }
  /** 业绩看板仅馆长（总监口径）与经理（经理口径）可用；经理初始密码必须先改密 */
  async function resolvePerformanceActor(request, response, options = {}) {
    const actor = await resolveActor(request, response, options);
    if (!canUsePerformanceBoard(actor)) {
      throw new StoreError('FORBIDDEN', '当前账号无权访问业绩看板', 403);
    }
    if (mustChangePasswordBeforeUse(actor)) {
      throw new StoreError('PASSWORD_CHANGE_REQUIRED', '首次登录请先修改初始密码', 403);
    }
    return actor;
  }
  /** 任务盯办仅总监、经理与命中 WEB_TASKS_VIEWER_PHONES 的市场部负责人可用（教练与其余市场部一律 403；首登须先改密） */
  async function resolveTasksActor(request, response) {
    const actor = await resolveActor(request, response, { fresh: true });
    if (!canAccessTasks(actor, tasksViewerPhones)) {
      throw new StoreError('FORBIDDEN', '当前账号无权访问任务盯办', 403);
    }
    if (mustChangePasswordBeforeUse(actor)) {
      throw new StoreError('PASSWORD_CHANGE_REQUIRED', '首次登录请先修改初始密码', 403);
    }
    return { ...actor, tasksViewer: true, taskActorId: resolveTaskActorId(actor) };
  }
  /** 营销增长中心：总监/经理/市场部同事可用，教练一律 403；市场部同事同样强制首改密码 */
  async function resolveMarketingActor(request, response, options = {}) {
    const actor = await resolveActor(request, response, { fresh: true, ...options });
    if (!canUseMarketingCenter(actor)) {
      throw new StoreError('FORBIDDEN', '当前账号无权访问营销增长中心', 403);
    }
    if (mustChangePasswordBeforeUse(actor)) {
      throw new StoreError('PASSWORD_CHANGE_REQUIRED', '首次登录请先修改初始密码', 403);
    }
    return actor;
  }
  /** 麦田发布台：为营销闭环允许市场部同事访问；教练仍 403 */
  async function resolveSocialMediaActor(request, response, options = {}) {
    const actor = await resolveActor(request, response, { fresh: true, ...options });
    if (!canAccessSocialMediaConsole(actor)) {
      throw new StoreError('FORBIDDEN', '当前账号无权访问麦田发布台', 403);
    }
    if (mustChangePasswordBeforeUse(actor)) {
      throw new StoreError('PASSWORD_CHANGE_REQUIRED', '首次登录请先修改初始密码', 403);
    }
    return actor;
  }
  /** 经理日报仅总监可用：严格校验 fresh 会话与 isAdminActor，严禁复用放行经理的 resolvePerformanceActor，严禁凭 webRole 缺失推定总监 */
  async function resolveDirectorActor(request, response) {
    const actor = await resolveActor(request, response, { fresh: true });
    if (!isAdminActor(actor)) {
      throw new StoreError('FORBIDDEN', '仅总监可访问该模块', 403);
    }
    return actor;
  }
  function requireManagerReportsUpstream() {
    if (!managerReportsUpstream) throw new StoreError('NOT_CONFIGURED', '经理日报数据源尚未配置', 503);
    return managerReportsUpstream;
  }
  function requireTasksUpstream() {
    if (!tasksUpstream) throw new StoreError('NOT_CONFIGURED', '任务盯办数据源尚未配置', 503);
    return tasksUpstream;
  }
  function requireTvUpstream() {
    if (!tvUpstream) throw new StoreError('NOT_CONFIGURED', '电视大屏数据源尚未配置', 503);
    return tvUpstream;
  }

  /**
   * 校验电视大屏设备 Cookie（ac_tv_device）：
   * - 30 秒短缓存（按 deviceId 索引），撤销时立刻清除缓存实时踢出；
   * - 校验失败或已被撤销时自动清理 Cookie，返回 null。
   */
  async function verifyTvDeviceCookie(request, response, { fresh = false } = {}) {
    const cookies = parseCookies(request.headers.cookie || '');
    const raw = cookies[TV_DEVICE_COOKIE];
    if (!raw) return null;
    const verified = verifyTvDeviceToken(raw, secret, nowFn());
    if (!verified.valid) {
      response.setHeader('Set-Cookie', clearedTvDeviceCookie({ secure: isSecureRequest(request) }));
      return null;
    }
    const { did, th } = verified.payload;
    const cached = fresh ? null : tvDeviceCache.get(did);
    if (cached && cached.tokenHash === th && cached.valid === true) {
      return { kind: 'device', id: cached.id, label: cached.label };
    }
    const check = await requireTvUpstream().verifyDevice({ tokenHash: th });
    if (typeof check?.valid !== 'boolean') throw new StoreError('INVALID_UPSTREAM', '设备校验响应异常', 502);
    if (check?.valid === true) {
      tvDeviceCache.set(did, { tokenHash: th, valid: true, id: String(check.id || did), label: String(check.label || '') });
      return { kind: 'device', id: String(check.id || did), label: String(check.label || '') };
    }
    tvDeviceCache.clear(did);
    response.setHeader('Set-Cookie', clearedTvDeviceCookie({ secure: isSecureRequest(request) }));
    return null;
  }

  /** 电视大屏读取身份：有效电视设备 Cookie，或已登录的总监/经理会话（教练 403，未授权 401） */
  async function resolveTvViewer(request, response, { fresh = false } = {}) {
    const device = await verifyTvDeviceCookie(request, response, { fresh });
    if (device) return device;
    const cookies = parseCookies(request.headers.cookie || '');
    if (cookies[SESSION_COOKIE]) {
      const actor = await resolvePerformanceActor(request, response, { fresh: true });
      return { kind: 'user', actor };
    }
    throw new StoreError('AUTH_REQUIRED', '电视尚未配对或授权已失效，请先完成配对', 401);
  }

  function tvFailText(response, status, text) {
    response.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': TV_CSP,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'same-origin'
    });
    return response.end(text);
  }

  function rewriteTvHtmlAssetPrefix(html, pathname) {
    let prefix = '';
    if (pathname === '/tv') prefix = 'tv/';
    else if (pathname === '/tv/pair/') prefix = '../';
    if (!prefix) return html;
    return html
      .replace(/(href|src)="assets\//g, `$1="${prefix}assets/`)
      .replace(/src="logo\.jpg"/g, `src="${prefix}logo.jpg"`);
  }

  async function serveTvHtml(request, response, relativeHtml, pathname) {
    if (!tvDir) return tvFailText(response, 404, '电视大屏页面不存在');
    const rootNormalized = normalize(tvDir);
    const file = normalize(join(tvDir, relativeHtml));
    if (!file.startsWith(rootNormalized + '/') && file !== rootNormalized) return tvFailText(response, 404, '页面不存在');
    let content;
    try { content = await readFile(file, 'utf8'); }
    catch { return tvFailText(response, 404, '页面不存在'); }
    const html = rewriteTvHtmlAssetPrefix(content, pathname);
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': TV_CSP,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
    });
    return response.end(request.method === 'HEAD' ? undefined : html);
  }

  /**
   * 办公室实时电视大屏静态资源服务：
   * - /tv、/tv/、/tv/index.html：有效设备 Cookie 或 admin/manager 会话返回 tv/index.html，否则直接返回 tv/pair.html；
   * - /tv/pair、/tv/pair.html：返回轻量配对页 tv/pair.html；
   * - /tv/assets/* 与 /tv/logo.jpg：严格按白名单放行，.mp3 支持 HTTP Range 206。
   */
  async function serveTvStatic(request, response, pathname) {
    if (isTvPairPagePath(pathname)) {
      return serveTvHtml(request, response, 'pair.html', pathname);
    }
    if (isTvMainPagePath(pathname)) {
      let authorized = false;
      try {
        await resolveTvViewer(request, response);
        authorized = true;
      } catch (error) {
        // Static shell contains no data. Retry via the authenticated snapshot on transient errors.
        authorized = error?.status >= 500;
      }
      return serveTvHtml(request, response, authorized ? 'index.html' : 'pair.html', pathname);
    }
    const relative = parseTvPublicAsset(pathname);
    if (!relative || !tvDir) return tvFailText(response, 404, '资源不存在');
    const rootNormalized = normalize(tvDir);
    const file = normalize(join(tvDir, relative));
    if (!file.startsWith(rootNormalized + '/') && file !== rootNormalized) return tvFailText(response, 404, '资源不存在');
    let content;
    try { content = await readFile(file); }
    catch { return tvFailText(response, 404, '资源不存在'); }
    const ext = extname(file);
    const baseHeaders = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': TV_CSP,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'same-origin'
    };
    if (ext === '.mp3') {
      baseHeaders['Accept-Ranges'] = 'bytes';
      const total = content.byteLength;
      const rangeHeader = String(request.headers.range || '').trim();
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (!match || (match[1] === '' && match[2] === '')) {
          response.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
          return response.end();
        }
        let start;
        let end;
        if (match[1] === '') {
          const suffix = Number(match[2]);
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else {
          start = Number(match[1]);
          end = match[2] === '' ? total - 1 : Math.min(total - 1, Number(match[2]));
        }
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= total) {
          response.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
          return response.end();
        }
        const slice = content.subarray(start, end + 1);
        response.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(slice.byteLength)
        });
        return response.end(request.method === 'HEAD' ? undefined : slice);
      }
      baseHeaders['Content-Length'] = String(total);
    }
    response.writeHead(200, baseHeaders);
    return response.end(request.method === 'HEAD' ? undefined : content);
  }
  function issueSession(response, request, actor) {
    const token = makeSessionV2({
      user: { id: actor.id, name: actor.name, role: actor.role, isAdmin: actor.isAdmin, isManager: actor.isManager === true, phoneMask: actor.phoneMask },
      tokenVersion: actor.tokenVersion,
      isDefaultPassword: actor.isDefaultPassword,
      authScope: 'full',
      secret,
      now: nowFn(),
      ttlMs: config.sessionTtlMs
    });
    const secure = isSecureRequest(request);
    const mainCookie = sessionCookie(token, { secure, path: '/', maxAgeSeconds: Math.floor((config.sessionTtlMs ?? SESSION_TTL_MS) / 1000) });
    const existingSession = parseCookies(request.headers.cookie || '')[SESSION_COOKIE];
    const existingVerified = existingSession ? verifySessionV2(existingSession, secret, nowFn()) : null;
    if (existingVerified?.valid && existingVerified.payload.authScope === WECOM_AUTH_SCOPE_REPORT_ONLY && wecomCookiePath && wecomCookiePath !== '/') {
      response.setHeader('Set-Cookie', [clearedSessionCookie({ secure, path: wecomCookiePath }), mainCookie]);
      return;
    }
    response.setHeader('Set-Cookie', mainCookie);
  }
  function publicUser(actor) {
    return {
      id: actor.id, name: actor.name, role: actor.role, isAdmin: actor.isAdmin, isManager: actor.role === 'manager',
      isMarketing: actor.role === 'marketing', department: actor.department || 'general',
      departmentLabel: actor.departmentLabel || departmentLabel(actor.department || 'general'),
      phoneMask: actor.phoneMask, isDefaultPassword: actor.isDefaultPassword,
      accountRole: actor.accountRole || actor.role || '',
      tasksViewer: isTasksViewerActor(actor, tasksViewerPhones),
      capabilities: {
        crmPool: canAccessCrmPool(actor),
        assessment: canAccessAssessment(actor),
        report: canAccessReport(actor)
      },
      authScope: actor.authScope === WECOM_AUTH_SCOPE_REPORT_ONLY ? WECOM_AUTH_SCOPE_REPORT_ONLY : 'full'
    };
  }

  /* --------------------------- 认证 --------------------------- */
  async function handleLogin(request, response) {
    const payload = await body(request);
    const phone = normalizePhone(payload.phone);
    const password = String(payload.password ?? '');
    if (!isValidPhone(phone)) throw badRequest('请输入正确的 11 位手机号', 'phone');
    if (!password) throw badRequest('请输入密码', 'password');

    const ip = requestIp(request);
    const ipBlock = limiter.checkIp(ip);
    if (ipBlock) throw new StoreError(ipBlock.code, ipBlock.message, 429);
    const phoneBlock = limiter.checkPhone(phone);
    if (phoneBlock) throw new StoreError(phoneBlock.code, phoneBlock.message, 429);

    const data = await requireStore().lookupByPhone(phone);
    const found = data?.user || null;
    if (!found) {
      limiter.failIp(ip); limiter.failPhone(phone);
      throw new StoreError('AUTH_FAILED', '手机号或密码错误', 401);
    }
    const auth = data.auth || null;
    if (auth?.disabled === true) throw new StoreError('ACCOUNT_DISABLED', '该账号的网页端登录权限已停用，请联系总监或经理', 403);
    if (auth?.lockedUntil && new Date(auth.lockedUntil).getTime() > Date.now()) {
      const minutes = Math.max(1, Math.ceil((new Date(auth.lockedUntil).getTime() - Date.now()) / 60000));
      throw new StoreError('PHONE_LOCKED', `密码错误次数过多，该账号已暂时锁定，请 ${minutes} 分钟后再试`, 429);
    }

    const hasHash = Boolean(auth?.passwordSalt && auth?.passwordHash);
    const passed = hasHash ? verifyPassword(password, auth, { pepper }) : verifyInitialPassword(password, found.phone || phone);
    if (!passed) {
      limiter.failIp(ip); limiter.failPhone(phone);
      const failures = (Number(auth?.failedAttempts) || 0) + 1;
      const lockUntil = failures >= LOGIN_LIMITS.phoneMaxFailures ? new Date(Date.now() + LOGIN_LIMITS.phoneLockMs).toISOString() : null;
      await requireStore().upsertCredential(found.id, { failedAttempts: failures, ...(lockUntil ? { lockedUntil: lockUntil } : {}) }).catch(() => {});
      if (lockUntil) throw new StoreError('PHONE_LOCKED', '密码错误次数过多，该账号已暂时锁定，请 15 分钟后再试', 429);
      throw new StoreError('AUTH_FAILED', '手机号或密码错误', 401);
    }

    limiter.reset(phone);
    const now = new Date().toISOString();
    let tokenVersion = Number(auth?.tokenVersion) || 1;
    let isDefaultPassword = auth?.isDefaultPassword === true || !hasHash;
    if (!hasHash) {
      // 首次登录：初始密码校验通过后立刻落库为随机盐哈希，users 集合始终不被写入
      const hashed = hashPassword(password, { pepper });
      await requireStore().upsertCredential(found.id, {
        ...hashed, phone: normalizePhone(found.phone || phone), isDefaultPassword: true,
        tokenVersion, failedAttempts: 0, lockedUntil: null, lastLoginAt: now, passwordUpdatedAt: now
      });
    } else {
      await requireStore().upsertCredential(found.id, { lastLoginAt: now, failedAttempts: 0, lockedUntil: null });
    }
    const normalizedFoundPhone = normalizePhone(found.phone || phone);
    const role = resolveRoleFor({ ...found, phone: normalizedFoundPhone }, auth);
    const department = actorDepartmentFor(role, normalizedFoundPhone);
    const actor = {
      id: found.id, name: found.name, role, isAdmin: role === 'admin', isManager: role === 'manager',
      isMarketing: role === 'marketing', department, departmentLabel: departmentLabel(department),
      webRole: String(auth?.webRole || ''),
      accountRole: String(found.accountRole || found.role || auth?.webRole || ''),
      phone: normalizedFoundPhone, phoneMask: maskPhone(normalizedFoundPhone),
      isDefaultPassword, tokenVersion
    };
    sessionCache.set(actor.id, {
      exists: true, role: actor.role, isAdmin: actor.isAdmin, isManager: actor.isManager,
      webRole: actor.webRole, name: actor.name,
      phone: actor.phone, disabled: false, tokenVersion, isDefaultPassword
    });
    if (payload.report === true && isWecomUserAgent(request.headers['user-agent']) &&
        canAccessReport(actor)) {
      const token = makeSessionV2({
        user: actor, tokenVersion, authScope: WECOM_AUTH_SCOPE_REPORT_ONLY,
        secret, now: nowFn(), persistentReport: true
      });
      response.setHeader('Set-Cookie', sessionCookie(token, {
        secure: isSecureRequest(request), path: wecomCookiePath,
        maxAgeSeconds: PERSISTENT_REPORT_COOKIE_SECONDS
      }));
    } else {
      issueSession(response, request, actor);
    }
    return ok(response, { user: publicUser(actor) });
  }

  async function handleChangePassword(request, response) {
    const actor = await resolveActor(request, response, { fresh: true });
    const payload = await body(request);
    const currentPassword = String(payload.currentPassword ?? '');
    const newPassword = String(payload.newPassword ?? '');
    if (!currentPassword) throw badRequest('请输入当前密码', 'currentPassword');

    const passed = await verifyCurrentPassword(actor.id, actor.phone, currentPassword);
    if (!passed) throw new StoreError('AUTH_FAILED', '当前密码不正确', 401, 'currentPassword');
    validateNewPassword(newPassword, { phone: actor.phone });
    if (newPassword === currentPassword) throw badRequest('新密码不能与当前密码相同', 'newPassword');

    const hashed = hashPassword(newPassword, { pepper });
    const tokenVersion = (Number(actor.tokenVersion) || 0) + 1;
    await requireStore().upsertCredential(actor.id, {
      ...hashed, isDefaultPassword: false, tokenVersion, passwordUpdatedAt: new Date().toISOString(), failedAttempts: 0, lockedUntil: null
    });
    sessionCache.clear(actor.id);
    const next = { ...actor, tokenVersion, isDefaultPassword: false };
    sessionCache.set(actor.id, {
      exists: true, role: next.role, isAdmin: next.isAdmin, isManager: next.isManager,
      webRole: next.webRole || '', name: next.name,
      phone: next.phone, disabled: false, tokenVersion, isDefaultPassword: false
    });
    issueSession(response, request, next);
    return ok(response, { ok: true });
  }


  /** 当前密码校验：已有哈希走 scrypt，首次登录（无哈希）走手机号后 6 位 */
  async function verifyCurrentPassword(userId, phone, currentPassword) {
    const s = requireStore();
    const lookup = await s.lookupByPhone(phone);
    const auth = lookup?.user?.id === userId ? lookup.auth : null;
    if (auth?.passwordSalt && auth?.passwordHash) return verifyPassword(currentPassword, auth, { pepper });
    return verifyInitialPassword(currentPassword, phone);
  }

  async function handleMe(request, response) {
    try {
      const actor = await resolveActor(request, response, { allowReportOnly: true });
      return ok(response, { authenticated: true, user: publicUser(actor) });
    } catch (error) {
      if (error?.status === 401) return ok(response, { authenticated: false, user: null });
      throw error;
    }
  }

  /* --------------------------- 管理中枢 --------------------------- */

  /**
   * 服务端自己的学员范围口径：即使数据层返回全量，也再次按归属过滤。
   * 这是“前端菜单隐藏 ≠ 鉴权”的服务端兜底。
   */
  async function actorStudents(actor, { coachId = '' } = {}) {
    const venue = isVenueManagerActor(actor);
    const rows = await requireStore().listStudents(actor, { coachId: venue ? coachId : '' });
    if (venue) return rows;
    return rows.filter((student) => isStudentOwnedByCoach(student, actor.id));
  }
  async function actorOwnedIdSet(actor) {
    if (isVenueManagerActor(actor)) return null;
    return new Set((await actorStudents(actor)).map((student) => String(student.id)));
  }
  function visibleBatches(actor, batches, ownedIds) {
    if (isVenueManagerActor(actor)) return batches;
    return (batches || []).filter((batch) => canActorViewBatch(actor, batch, ownedIds || new Set()));
  }
  function projectMeta(code) {
    const project = getProject(code);
    return { projectId: code, projectName: project?.name || code, unitLabel: unitLabel(project) };
  }
  function progressPercent(overview) {
    if (!overview?.totalStudents) return 0;
    return Math.round((overview.complete / overview.totalStudents) * 1000) / 10;
  }

  /** 批次详情：服务端切片 + 统计重算（管理员含 byCoach，教练恒为空数组） */
  async function loadBatchDetail(actor, batchId) {
    const s = requireStore();
    const batch = await s.getBatch(actor, batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    const [entries, studentRows] = await Promise.all([
      s.listEntries(actor, batch.id),
      s.getStudentsByIds(actor, batch.studentIds || [])
    ]);
    const venue = isVenueManagerActor(actor);
    const ownedSet = venue ? null : new Set(studentRows.filter((student) => isStudentOwnedByCoach(student, actor.id)).map((student) => String(student.id)));
    if (!canActorViewBatch(actor, batch, ownedSet || new Set())) throw new StoreError('FORBIDDEN', '无权访问该批次', 403);
    const sliced = sliceBatchForActor({ actor, batch, studentRows, entries });
    const coachNames = new Map();
    if (venue) {
      for (const coach of await s.listCoaches(actor)) coachNames.set(coach.id, coach.name);
    } else {
      coachNames.set(actor.id, actor.name);
    }
    const studentsById = new Map(sliced.studentRows.map((student) => [student.id, pickStudentRow(student)]));
    for (const student of studentsById.values()) {
      student.coachName = student.coachId ? (coachNames.get(student.coachId) || '') : '未分配教练';
      student.levelText = studentLevelText(student.level);
    }
    const projectIds = visibleBatchProjectIds(batch.projectIds || [], sliced.entries);
    const stats = buildStats({ studentIds: sliced.studentIds, projectIds, entries: sliced.entries, studentsById, coachNames });
    if (!sliced.includeCoachBreakdown) stats.byCoach = [];
    const hiddenPresent = (batch.projectIds || []).some((code) => isProjectHidden(code));
    const latestEntries = stats.latestEntries.map((entry) => ({
      id: entry.id || entry._id, studentId: entry.studentId, projectId: entry.projectId, attemptNo: entry.attemptNo || 1,
      status: entry.status, value: entry.value ?? null, displayValue: entry.displayValue || '', note: entry.note || '',
      measuredBy: entry.measuredBy || '', updatedAt: entry.updatedAt || '', ...projectMeta(entry.projectId)
    }));
    return {
      batch: {
        id: batch.id, name: batch.name, businessDate: batch.businessDate, projectIds, studentIds: sliced.studentIds,
        studentCount: sliced.studentIds.length, totalEntries: sliced.entries.length,
        scope: batch.scope || { type: 'all', coachIds: [] }, ownerCoachId: batch.ownerCoachId || '',
        ownerCoachName: batch.ownerCoachName || '', status: batch.status || 'active', createdAt: batch.createdAt || '',
        canDelete: sliced.entries.length === 0 && (venue || String(batch.ownerCoachId) === actor.id),
        isLegacy: hiddenPresent && sliced.entries.length === 0
      },
      stats: { ...stats, latestEntries, progressPercent: progressPercent(stats.overview) },
      projects: projectIds.map((code) => {
        const project = getProject(code);
        return {
          code, name: project?.name || code, unit: project?.unit ?? null, unitLabel: unitLabel(project),
          inputFormat: project?.inputFormat || 'decimal', choiceOptions: project?.choiceOptions || null,
          instructions: project?.instructions || ''
        };
      }),
      includeCoachBreakdown: sliced.includeCoachBreakdown
    };
  }

  async function hubOverview(actor) {
    const s = requireStore();
    const students = await actorStudents(actor);
    const batches = visibleBatches(actor, await s.listBatches(actor), await actorOwnedIdSet(actor));
    const latest = batches.length ? await loadBatchDetail(actor, batches[0].id) : null;
    const studentName = new Map((latest?.stats.students || []).map((row) => [row.studentId, row.studentName]));
    const recentEntries = (latest?.stats.latestEntries || [])
      .slice()
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, 10)
      .map((entry) => ({ ...entry, studentName: studentName.get(entry.studentId) || '' }));
    const venue = isVenueManagerActor(actor);
    const data = {
      scope: venue ? 'venue' : 'coach',
      totalStudents: students.length,
      activeBatchCount: batches.length,
      latestBatch: latest ? {
        id: latest.batch.id, name: latest.batch.name, businessDate: latest.batch.businessDate,
        totalStudents: latest.stats.overview.totalStudents, tested: latest.stats.overview.tested,
        complete: latest.stats.overview.complete, partial: latest.stats.overview.partial,
        untested: latest.stats.overview.untested, missingWithReason: latest.stats.overview.missingWithReason,
        progressPercent: latest.stats.progressPercent, byProject: latest.stats.byProject
      } : null,
      recentEntries
    };
    if (venue) data.totalCoaches = (await s.listCoaches(actor)).length;
    return data;
  }

  async function hubStudents(actor, url) {
    const s = requireStore();
    const search = String(url.searchParams.get('search') || '').trim();
    const level = String(url.searchParams.get('level') || '').trim();
    const coachId = String(url.searchParams.get('coachId') || '').trim();
    const missingProfile = url.searchParams.get('missingProfile') === '1';
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize')) || 30));

    // 普通教练：忽略前端传入的 coachId，服务端强制锁定本人
    const students = await actorStudents(actor, { coachId });
    const ownedIds = await actorOwnedIdSet(actor);
    const batches = visibleBatches(actor, await s.listBatches(actor), ownedIds);
    let progress = new Map();
    let latestBatchName = '';
    if (batches.length) {
      const detail = await loadBatchDetail(actor, batches[0].id);
      latestBatchName = detail.batch.name;
      progress = new Map(detail.stats.students.map((row) => [row.studentId, row]));
    }
    const venue = isVenueManagerActor(actor);
    const coaches = venue ? await s.listCoaches(actor) : [];
    const coachNames = new Map(coaches.map((coach) => [coach.id, coach.name]));
    const wantedLevel = level ? normalizeStudentLevel(level) : '';
    const filtered = students.filter((student) => {
      if (search && !student.name.includes(search)) return false;
      if (wantedLevel && normalizeStudentLevel(student.level) !== wantedLevel) return false;
      if (coachId && venue && !isStudentOwnedByCoach(student, coachId)) return false;
      if (missingProfile && student.birthDate && student.gender) return false;
      return true;
    });
    const total = filtered.length;
    const items = filtered.slice((page - 1) * pageSize, page * pageSize).map((student) => {
      const row = progress.get(student.id);
      return {
        id: student.id, name: student.name, gender: student.gender, age: student.age, birthDate: student.birthDate || '',
        level: student.level, levelText: studentLevelText(student.level), levelStyle: studentLevelStyle(student.level),
        coachId: student.coachId, coachName: coachNames.get(student.coachId) || (venue ? '未分配教练' : actor.name),
        latestBatchProgress: row ? { measured: row.measuredProjects, total: row.totalProjects, status: row.status } : null
      };
    });
    const data = { items, total, page, pageSize, latestBatchName };
    if (venue) data.coaches = coaches;
    return data;
  }

  async function hubStudentDetail(actor, studentId) {
    const s = requireStore();
    const student = await s.getStudent(actor, studentId);
    if (!student) throw new StoreError('NOT_FOUND', '学员不存在', 404);
    if (!isVenueManagerActor(actor) && !isStudentOwnedByCoach(student, actor.id)) {
      throw new StoreError('FORBIDDEN', '只能查看本人名下学员的档案', 403);
    }
    const coaches = await s.listCoaches(actor).catch(() => []);
    const coachNames = new Map(coaches.map((coach) => [coach.id, coach.name]));
    const batches = visibleBatches(actor, await s.listBatches(actor), await actorOwnedIdSet(actor))
      .filter((batch) => (batch.studentIds || []).map(String).includes(String(student.id)));
    const assessmentHistory = [];
    for (const batch of batches.slice(0, 8)) {
      const entries = (await s.listEntries(actor, batch.id)).filter((entry) => String(entry.studentId) === String(student.id));
      if (!entries.length) continue;
      assessmentHistory.push({
        batchId: batch.id, batchName: batch.name, businessDate: batch.businessDate,
        entries: entries
          .filter((entry) => !isProjectHidden(entry.projectId) || entry.status === 'measured')
          .map((entry) => ({
            projectId: entry.projectId, projectName: getProject(entry.projectId)?.name || entry.projectId,
            displayValue: entry.displayValue || '', unitLabel: unitLabel(getProject(entry.projectId)),
            status: entry.status, note: entry.note || '', updatedAt: entry.updatedAt || ''
          }))
      });
    }
    return {
      student: {
        id: student.id, name: student.name, gender: student.gender, age: student.age,
        birthDate: student.birthDate, level: student.level, levelText: studentLevelText(student.level),
        levelStyle: studentLevelStyle(student.level),
        coachName: coachNames.get(student.coachId) || (student.coachId ? '' : '未分配教练'),
        enrollDate: student.enrollDate
      },
      assessmentHistory
    };
  }

  /** 补录学员出生日期、年龄与性别（用于国标体测自动算分） */
  async function hubUpdateStudentProfile(actor, studentId, payload) {
    const s = requireStore();
    if (typeof s.updateStudentProfile !== 'function') {
      throw new StoreError('NOT_SUPPORTED', '当前存储后端不支持修改学员基础资料', 501);
    }
    const student = await s.getStudent(actor, studentId);
    if (!student) throw new StoreError('NOT_FOUND', '学员不存在', 404);
    if (!isVenueManagerActor(actor) && !isStudentOwnedByCoach(student, actor.id)) {
      throw new StoreError('FORBIDDEN', '只能修改本人名下学员的基础资料', 403);
    }
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(payload || {}, 'birthDate')) {
      const text = String(payload.birthDate ?? '').trim();
      if (text && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw badRequest('出生日期格式须为 YYYY-MM-DD', 'birthDate');
      patch.birthDate = text;
    }
    if (!patch.birthDate && Object.prototype.hasOwnProperty.call(payload || {}, 'age')) {
      const rawAge = payload.age;
      if (rawAge !== '' && rawAge !== null && rawAge !== undefined) {
        const parsedAge = Number(String(rawAge).trim());
        if (!Number.isInteger(parsedAge) || parsedAge < 2 || parsedAge > 95) {
          throw badRequest('年龄须为 2–95 之间的整数', 'age');
        }
        patch.age = parsedAge;
      }
    }
    if (Object.prototype.hasOwnProperty.call(payload || {}, 'gender')) {
      const raw = String(payload.gender ?? '').trim().toLowerCase();
      if (!raw) patch.gender = '';
      else if (['male', 'm', '男', '男生', '1'].includes(raw)) patch.gender = 'male';
      else if (['female', 'f', '女', '女生', '2'].includes(raw)) patch.gender = 'female';
      else throw badRequest('性别仅支持男或女', 'gender');
    }
    if (!Object.keys(patch).length) throw badRequest('请提供需要修改的出生日期、年龄或性别');
    const updated = await s.updateStudentProfile(actor, studentId, patch);
    return { student: updated };
  }

  /** 全量资料名册（用于一键导出缺生日名单与本地批量匹配，严禁下发手机号） */
  async function hubProfileRoster(actor, url) {
    const s = requireStore();
    const coachId = String(url.searchParams.get('coachId') || '').trim();
    const missingOnly = url.searchParams.get('missingOnly') === '1';
    const venue = isVenueManagerActor(actor);
    const students = await actorStudents(actor, { coachId });
    const coaches = venue ? await s.listCoaches(actor) : [];
    const coachNames = new Map(coaches.map((coach) => [coach.id, coach.name]));
    const filtered = students.filter((student) => {
      if (coachId && venue && !isStudentOwnedByCoach(student, coachId)) return false;
      if (missingOnly && student.birthDate && student.gender) return false;
      return true;
    });
    return {
      items: filtered.map((student) => ({
        id: student.id,
        name: student.name,
        coachId: student.coachId || '',
        coachName: coachNames.get(student.coachId) || (venue ? '未分配教练' : actor.name),
        gender: student.gender || '',
        birthDate: student.birthDate || '',
        age: student.age == null ? null : Number(student.age) || null
      }))
    };
  }

  /** 学员名册批量补全出生日期 / 年龄 / 性别（单次最多 100 人，空白绝不清空已有资料） */
  async function hubBatchUpdateStudentProfiles(actor, payload) {
    const s = requireStore();
    if (typeof s.updateStudentProfile !== 'function') {
      throw new StoreError('NOT_SUPPORTED', '当前存储后端不支持修改学员基础资料', 501);
    }
    const rows = Array.isArray(payload?.updates) ? payload.updates : null;
    if (!rows) throw badRequest('缺少待补全学员行');
    if (rows.length > 100) throw badRequest('单次最多批量补全 100 名学员资料');
    const ids = [...new Set(rows.map((row) => String(row?.studentId || '').trim()).filter(Boolean))];
    const existingList = await s.getStudentsByIds(actor, ids);
    const existingMap = new Map(existingList.map((student) => [String(student.id), student]));
    let updated = 0;
    let skipped = 0;
    const failed = [];
    const seen = new Set();
    for (const row of rows) {
      const studentId = String(row?.studentId || '').trim();
      const prefix = row?.row ? `第 ${row.row} 行 · ` : '';
      if (!studentId || !existingMap.has(studentId)) {
        throw new ScoreError(`${prefix}找不到对应学员`);
      }
      const existing = existingMap.get(studentId);
      if (!isVenueManagerActor(actor) && !isStudentOwnedByCoach(existing, actor.id)) {
        throw new StoreError('FORBIDDEN', `${prefix}只能补全本人名下学员的基础资料`, 403);
      }
      if (seen.has(studentId)) { skipped += 1; continue; }
      seen.add(studentId);
      const patch = {};
      if (row?.birthDate !== undefined && row?.birthDate !== null && String(row.birthDate).trim() !== '') {
        const text = String(row.birthDate).trim();
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
        if (!match) throw new ScoreError(`${prefix}出生日期格式须为 YYYY-MM-DD`);
        const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
        const probe = new Date(Date.UTC(y, m - 1, d));
        if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
          throw new ScoreError(`${prefix}出生日期「${text}」不是有效日期`);
        }
        if (text !== String(existing.birthDate || '').trim()) patch.birthDate = text;
      } else if (row?.age !== undefined && row?.age !== null && String(row.age).trim() !== '') {
        const parsedAge = Number(String(row.age).trim());
        if (!Number.isInteger(parsedAge) || parsedAge < 2 || parsedAge > 95) {
          throw new ScoreError(`${prefix}年龄须为 2–95 之间的整数`);
        }
        if (!String(existing.birthDate || '').trim() && Number(existing.age || 0) !== parsedAge) {
          patch.age = parsedAge;
        }
      }
      if (row?.gender !== undefined && row?.gender !== null && String(row.gender).trim() !== '') {
        const raw = String(row.gender).trim().toLowerCase();
        let normalizedGender = '';
        if (['male', 'm', '男', '男生', '1'].includes(raw)) normalizedGender = 'male';
        else if (['female', 'f', '女', '女生', '2'].includes(raw)) normalizedGender = 'female';
        else throw new ScoreError(`${prefix}性别仅支持男或女`);
        const currentGender = ['male', 'm', '男', '男生', '1'].includes(String(existing.gender || '').trim().toLowerCase())
          ? 'male'
          : (['female', 'f', '女', '女生', '2'].includes(String(existing.gender || '').trim().toLowerCase()) ? 'female' : '');
        if (normalizedGender !== currentGender) patch.gender = normalizedGender;
      }
      if (!Object.keys(patch).length) { skipped += 1; continue; }
      try {
        await s.updateStudentProfile(actor, studentId, patch);
        updated += 1;
      } catch (error) {
        failed.push({ row: row?.row || 0, studentId, message: error?.message || '更新学员资料失败' });
      }
    }
    return { updated, skipped, failed };
  }

  /* --------------------------- 教练团队（馆长与经理） --------------------------- */
  async function adminCoaches(actor) {
    requireVenueManager(actor);
    const rows = await requireStore().coachSummary(actor);
    return {
      coaches: rows.map((row) => {
        const effectiveRole = resolveRoleFor({ role: row.role, isAdmin: row.isAdmin === true, webRole: row.webRole });
        return {
          ...row,
          role: effectiveRole,
          isAdmin: effectiveRole === 'admin'
        };
      })
    };
  }
  async function adminResetPassword(actor, coachId) {
    requireVenueManager(actor);
    const s = requireStore();
    const state = await s.getSessionState(coachId);
    if (!state?.exists) throw new StoreError('NOT_FOUND', '该教练不存在或已离职', 404);
    const targetRole = resolveRoleFor(state, { webRole: state.webRole, phone: state.phone });
    if (!actor.isAdmin && targetRole === 'admin') {
      throw new StoreError('FORBIDDEN', '经理无权重置总监账号的密码', 403);
    }
    const initial = initialPasswordFor(state.phone);
    if (!initial) throw badRequest('该教练未登记有效手机号，无法重置为初始密码');
    const hashed = hashPassword(initial, { pepper });
    await s.upsertCredential(coachId, {
      ...hashed, phone: normalizePhone(state.phone), isDefaultPassword: true,
      tokenVersion: (Number(state.tokenVersion) || 0) + 1, failedAttempts: 0, lockedUntil: null,
      passwordUpdatedAt: new Date().toISOString()
    });
    sessionCache.clear(coachId);
    return { reset: true, message: '已重置为手机号后 6 位，下次登录生效' };
  }
  async function adminToggleAccess(actor, coachId, payload) {
    requireVenueManager(actor);
    if (String(coachId) === String(actor.id)) throw badRequest('不能停用当前登录的管理员账号');
    const s = requireStore();
    const state = await s.getSessionState(coachId);
    if (!state?.exists) throw new StoreError('NOT_FOUND', '该教练不存在或已离职', 404);
    const targetRole = resolveRoleFor(state, { webRole: state.webRole, phone: state.phone });
    if (!actor.isAdmin && targetRole === 'admin') {
      throw new StoreError('FORBIDDEN', '经理无权停用或修改总监账号状态', 403);
    }
    const disabled = payload.disabled === true;
    await s.upsertCredential(coachId, {
      disabled,
      ...(disabled ? { tokenVersion: (Number(state.tokenVersion) || 0) + 1 } : {})
    });
    sessionCache.clear(coachId);
    return { disabled };
  }

  /* --------------------------- 体测中心 --------------------------- */
  async function bootstrap(actor) {
    const s = requireStore();
    const venue = isVenueManagerActor(actor);
    const [rawBatches, coaches] = await Promise.all([s.listBatches(actor), s.listCoaches(actor).catch(() => [])]);
    const ownedIds = await actorOwnedIdSet(actor);
    const batches = visibleBatches(actor, rawBatches, ownedIds);
    return {
      actor: { id: actor.id, name: actor.name, role: actor.role, isAdmin: actor.isAdmin, isManager: actor.isManager === true },
      projects: PROJECTS.filter((project) => !isProjectHidden(project.code)),
      projectGroups: projectGroups(),
      coaches: venue ? coaches : [],
      batches: batches.map((batch) => ({
        id: batch.id, name: batch.name, businessDate: batch.businessDate,
        projectIds: visibleBatchProjectIds(batch.projectIds || [], []),
        studentCount: venue ? (batch.studentIds || []).length : (batch.studentIds || []).filter((id) => ownedIds.has(String(id))).length,
        scope: batch.scope || { type: 'all', coachIds: [] }, ownerCoachId: batch.ownerCoachId || '',
        ownerCoachName: batch.ownerCoachName || '', status: batch.status || 'active', createdAt: batch.createdAt || ''
      }))
    };
  }

  async function createBatch(actor, payload) {
    const s = requireStore();
    const venue = isVenueManagerActor(actor);
    const name = String(payload.name || '').trim().slice(0, 80);
    if (!name) throw badRequest('请填写批次名称', 'name');
    let businessDate; let projectIds;
    try {
      businessDate = normalizeBusinessDate(payload.businessDate);
      projectIds = normalizeProjectIds(payload.projectIds);
    } catch (error) { throw badRequest(error.message); }
    let scopeCoachIds = null;
    if (venue) {
      const scope = payload.scope && typeof payload.scope === 'object' ? payload.scope : { type: 'all' };
      if (scope.type === 'coaches') {
        const known = new Set((await s.listCoaches(actor)).map((coach) => coach.id));
        scopeCoachIds = [...new Set((Array.isArray(scope.coachIds) ? scope.coachIds : []).map(String).filter((id) => known.has(id)))];
        if (!scopeCoachIds.length) throw badRequest('请选择至少一位教练', 'scope');
      }
    } else {
      // 普通教练：忽略前端传入的任何范围，强制锁定为本人名下学员
      scopeCoachIds = [String(actor.id)];
    }
    const rawRoster = await s.listRoster(actor, { coachIds: scopeCoachIds });
    const roster = venue ? rawRoster : rawRoster.filter((student) => isStudentOwnedByCoach(student, actor.id));
    if (!roster.length) throw badRequest('当前范围内没有可录入的学员');
    const batch = buildBatchDocument({ id: newBatchId(), name, businessDate, projectIds, roster, actor, scopeCoachIds });
    await s.createBatch(actor, batch);
    return { batch: { id: batch.id, name: batch.name, businessDate: batch.businessDate, projectIds: batch.projectIds, studentCount: batch.studentIds.length } };
  }

  async function deleteBatch(actor, batchId) {
    const detail = await loadBatchDetail(actor, batchId);
    if (detail.batch.totalEntries > 0) throw new StoreError('CONFLICT', '该批次已有录入成绩，不能删除', 409);
    if (!isVenueManagerActor(actor) && detail.batch.ownerCoachId !== actor.id) throw new StoreError('FORBIDDEN', '只能删除本人创建的批次', 403);
    await requireStore().deleteBatch(actor, batchId);
    return { deleted: true };
  }

  async function batchStudents(actor, batch) {
    const rows = await requireStore().getStudentsByIds(actor, batch.studentIds || []);
    return new Map(rows.map((row) => [String(row.id), row]));
  }

  /** 单条录入：项目/状态/成绩解析 + 学员归属校验（与网关双重校验） */
  async function saveEntry(actor, batchId, payload) {
    const s = requireStore();
    const batch = await s.getBatch(actor, batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    const studentId = String(payload.studentId || '').trim();
    const projectId = String(payload.projectId || '').trim();
    if (!(batch.studentIds || []).map(String).includes(studentId)) throw badRequest('该学员不在当前批次', 'studentId');
    if (!(batch.projectIds || []).includes(projectId)) throw badRequest('该项目不在当前批次', 'projectId');
    if (isProjectHidden(projectId)) throw badRequest('该项目当前已暂停体测，无需录入', 'projectId');
    const students = await batchStudents(actor, batch);
    assertStudentOwnedByActor(students.get(studentId) || { id: studentId }, actor);
    const status = validateStatus(payload.status, payload.note);
    const attemptNo = newEntryAttemptNo(payload.attemptNo);
    const parsed = status === 'measured' ? parseScore(projectId, payload.score) : null;
    const now = new Date().toISOString();
    const id = entryId(batch.id, studentId, projectId, attemptNo);
    const entry = {
      _id: id, id, batchId: batch.id, studentId, projectId, attemptNo, status,
      rawInput: status === 'measured' ? String(payload.score ?? '').trim() : '',
      value: parsed?.value ?? null, displayValue: parsed?.displayValue ?? '', unit: parsed?.unit ?? null,
      inputUnit: parsed?.inputUnit ?? null, note: String(payload.note || '').trim().slice(0, 300),
      measuredBy: actor.id, measuredAt: status === 'measured' ? now : null,
      schemaVersion: 1, isTestData: false, createdBy: actor.id, createdAt: now, updatedAt: now, revision: 1
    };
    const result = await s.saveEntry(actor, entry, { onlyIfEmpty: payload.onlyIfEmpty === true });
    if (result?.skipped) return { skipped: true };
    return { entry: result?.entry || entry };
  }

  async function deleteEntry(actor, batchId, entryIdValue) {
    const s = requireStore();
    const batch = await s.getBatch(actor, batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    const entry = await s.getEntry(actor, entryIdValue);
    if (!entry || String(entry.batchId) !== String(batch.id)) throw new StoreError('NOT_FOUND', '录入记录不存在', 404);
    const students = await batchStudents(actor, batch);
    assertStudentOwnedByActor(students.get(String(entry.studentId)) || { id: entry.studentId }, actor);
    await s.deleteEntry(actor, entryIdValue);
    return { deleted: true };
  }

  /** 校验并筛出真正需要补全的出生日期/年龄（空白绝不覆盖已有资料） */
  function normalizeBatchProfileUpdates(actor, batch, students, rows) {
    if (!Array.isArray(rows) || !rows.length) return { pending: [], skipped: 0 };
    const batchStudentSet = new Set((batch.studentIds || []).map(String));
    const seen = new Set();
    const pending = [];
    for (const row of rows) {
      const studentId = String(row?.studentId || '').trim();
      const prefix = row?.row ? `第 ${row.row} 行 · ` : '';
      if (!studentId || !batchStudentSet.has(studentId)) throw new ScoreError(`${prefix}学员不属于本批次`);
      const existing = students.get(studentId);
      if (!isStudentOwnedByCoach(existing, actor.id) && !isVenueManagerActor(actor)) {
        throw new ScoreError(`${prefix}只能补全本人名下学员的基础资料`);
      }
      if (seen.has(studentId)) continue;
      seen.add(studentId);
      const patch = {};
      if (row?.birthDate !== undefined && row?.birthDate !== null && String(row.birthDate).trim() !== '') {
        const text = String(row.birthDate).trim();
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
        if (!match) throw new ScoreError(`${prefix}出生日期格式须为 YYYY-MM-DD`);
        const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
        const probe = new Date(Date.UTC(y, m - 1, d));
        if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
          throw new ScoreError(`${prefix}出生日期「${text}」不是有效日期`);
        }
        if (text !== String(existing?.birthDate || '').trim()) {
          patch.birthDate = text;
        }
      } else if (row?.age !== undefined && row?.age !== null && String(row.age).trim() !== '') {
        const parsedAge = Number(String(row.age).trim());
        if (!Number.isInteger(parsedAge) || parsedAge < 2 || parsedAge > 95) {
          throw new ScoreError(`${prefix}年龄须为 2–95 之间的整数`);
        }
        // 已有精确出生日期时，不用粗略年龄反向覆盖
        if (!String(existing?.birthDate || '').trim() && Number(existing?.age || 0) !== parsedAge) {
          patch.age = parsedAge;
        }
      }
      if (Object.keys(patch).length) {
        pending.push({ row: row?.row || 0, studentId, studentName: existing?.name || '', patch });
      }
    }
    return { pending, skipped: rows.length - pending.length };
  }

  /** CSV 预检：逐行校验归属、项目、成绩格式与可选资料补全，返回真正需要写入的行 */
  async function previewSheet(actor, batchId, payload) {
    const s = requireStore();
    const batch = await s.getBatch(actor, batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    const rows = Array.isArray(payload.entries) ? payload.entries : null;
    if (!rows) throw badRequest('缺少成绩行');
    const students = await batchStudents(actor, batch);
    const existing = new Set((await s.listEntries(actor, batch.id)).map((entry) => entryId(batch.id, entry.studentId, entry.projectId, entry.attemptNo || 1)));
    const pending = [];
    for (const row of rows) {
      const studentId = String(row?.studentId || '');
      const projectId = String(row?.projectId || '');
      const project = getProject(projectId);
      const prefix = row?.row ? `第 ${row.row} 行 · ` : '';
      if (!(batch.studentIds || []).map(String).includes(studentId)) throw new ScoreError(`${prefix}学员不属于本批次`);
      if (!isStudentOwnedByCoach(students.get(studentId), actor.id) && !isVenueManagerActor(actor)) throw new ScoreError(`${prefix}只能上传本人名下学员的成绩`);
      if (!(batch.projectIds || []).includes(projectId)) throw new ScoreError(`${prefix}项目不属于本批次`);
      if (isProjectHidden(projectId)) throw new ScoreError(`${prefix}${project?.name || projectId}：该项目当前已暂停体测，无需录入`);
      const id = entryId(batch.id, studentId, projectId, 1);
      if (existing.has(id)) continue;
      try { parseScore(projectId, row.score); }
      catch (error) { throw new ScoreError(`${prefix}${project?.name || projectId}：${error.message}`); }
      existing.add(id);
      pending.push({ row: row.row, studentId, projectId, score: row.score });
    }
    const profileCheck = normalizeBatchProfileUpdates(actor, batch, students, payload.profileUpdates);
    return {
      entries: pending,
      skipped: rows.length - pending.length,
      total: rows.length,
      profileUpdates: profileCheck.pending.map((item) => ({
        row: item.row,
        studentId: item.studentId,
        studentName: item.studentName,
        ...(item.patch.birthDate ? { birthDate: item.patch.birthDate } : {}),
        ...(item.patch.age !== undefined ? { age: item.patch.age } : {})
      })),
      profileSkipped: profileCheck.skipped
    };
  }

  /** 批量补全学员出生日期/年龄（单次最多 100 人，空白不覆盖已有资料） */
  async function saveProfilesBatch(actor, batchId, payload) {
    const s = requireStore();
    if (typeof s.updateStudentProfile !== 'function') {
      throw new StoreError('NOT_SUPPORTED', '当前存储后端不支持修改学员基础资料', 501);
    }
    const rows = Array.isArray(payload.profileUpdates) ? payload.profileUpdates : null;
    if (!rows) throw badRequest('缺少资料补全行');
    if (rows.length > 100) throw badRequest('单次最多批量补全 100 名学员资料');
    const batch = await s.getBatch(actor, batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    const students = await batchStudents(actor, batch);
    const { pending, skipped } = normalizeBatchProfileUpdates(actor, batch, students, rows);
    let updated = 0;
    const failed = [];
    for (const item of pending) {
      try {
        await s.updateStudentProfile(actor, item.studentId, item.patch);
        updated += 1;
      } catch (error) {
        failed.push({ row: item.row, studentId: item.studentId, message: error?.message || '更新学员资料失败' });
      }
    }
    return { updated, skipped, failed };
  }

  /** 批量写入：单次最多 50 条，前端按 50 分块调用 */
  async function saveEntriesBatch(actor, batchId, payload) {
    const s = requireStore();
    const rows = Array.isArray(payload.entries) ? payload.entries : null;
    if (!rows) throw badRequest('缺少成绩行');
    if (rows.length > BATCH_ENTRY_CHUNK) throw badRequest(`单次最多上传 ${BATCH_ENTRY_CHUNK} 条成绩`);
    const batch = await s.getBatch(actor, batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    const students = await batchStudents(actor, batch);
    const now = new Date().toISOString();
    const documents = rows.map((row) => {
      const studentId = String(row.studentId || '');
      const projectId = String(row.projectId || '');
      const prefix = row.row ? `第 ${row.row} 行 · ` : '';
      if (!(batch.studentIds || []).map(String).includes(studentId)) throw new ScoreError(`${prefix}学员不属于本批次`);
      if (!isStudentOwnedByCoach(students.get(studentId), actor.id) && !isVenueManagerActor(actor)) throw new ScoreError(`${prefix}只能上传本人名下学员的成绩`);
      if (!(batch.projectIds || []).includes(projectId)) throw new ScoreError(`${prefix}项目不属于本批次`);
      if (isProjectHidden(projectId)) throw new ScoreError(`${prefix}该项目当前已暂停体测`);
      const parsed = parseScore(projectId, row.score);
      const id = entryId(batch.id, studentId, projectId, 1);
      return {
        _id: id, id, batchId: batch.id, studentId, projectId, attemptNo: 1, status: 'measured',
        rawInput: String(row.score ?? '').trim(), value: parsed.value, displayValue: parsed.displayValue,
        unit: parsed.unit, inputUnit: parsed.inputUnit, note: '', measuredBy: actor.id, measuredAt: now,
        schemaVersion: 1, isTestData: false, createdBy: actor.id, createdAt: now, updatedAt: now, revision: 1
      };
    });
    const result = await s.saveEntriesBatch(actor, batch.id, documents, { onlyIfEmpty: payload.onlyIfEmpty !== false });
    return result;
  }

  /* --------------------------- 业绩看板数据 --------------------------- */
  async function performanceSnapshot(actor, url) {
    const scope = performanceScopeFor(actor);
    if (!scope) throw new StoreError('FORBIDDEN', '当前账号无权访问业绩看板', 403);
    const selection = readPerformanceSelection(url.searchParams);
    if (performanceUpstream) return performanceUpstream.fetchSnapshot({ scope, ...selection });
    if (config.performanceMock) {
      return sanitizePerformanceSnapshot(await config.performanceMock({ scope, ...selection }), scope);
    }
    throw new StoreError('NOT_CONFIGURED', '业绩数据源尚未配置', 503);
  }

  /* --------------------------- 营销增长中心（S7 · P1 MVP） --------------------------- */
  function shanghaiTodayText(nowMs) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
  }
  function requireMarketingEditor(actor) {
    if (!canEditMarketingLibrary(actor)) throw new StoreError('FORBIDDEN', '当前账号无权编辑营销公共库', 403);
  }
  function requireMarketingAdmin(actor) {
    if (!isAdminActor(actor)) throw new StoreError('FORBIDDEN', '仅总监可修改该配置', 403);
  }
  function requireMarketingAiBreakdown(actor) {
    if (!canUseMarketingAiBreakdown(actor, marketingAiPhones)) {
      throw new StoreError('AI_BREAKDOWN_FORBIDDEN', '当前账号未开通 AI 拆解权限，请联系总监加入 AI 拆解白名单', 403);
    }
  }
  function marketingActorDto(actor) {
    const roleLabel = actor.role === 'admin' ? '总监' : actor.role === 'manager' ? '经理' : actor.role === 'marketing' ? '市场部同事' : '教练';
    const department = actor.department || 'general';
    return {
      id: actor.id, name: actor.name, role: actor.role, roleLabel,
      isAdmin: isAdminActor(actor), isManager: actor.role === 'manager', isMarketing: actor.role === 'marketing',
      department, departmentLabel: departmentLabel(department),
      canEdit: canEditMarketingLibrary(actor), canManageConfig: isAdminActor(actor), canReview: isAdminActor(actor),
      canAiBreakdown: canUseMarketingAiBreakdown(actor, marketingAiPhones)
    };
  }
  function marketingMeta() {
    return {
      weightLabel: WEIGHT_LABEL,
      defaultThresholds: { ...DEFAULT_THRESHOLDS },
      defaultWeights: { ...DEFAULT_WEIGHTS },
      businessLines: BUSINESS_LINES.map((value) => ({ value, label: BUSINESS_LINE_LABELS[value] })),
      platforms: PLATFORMS.map((value) => ({ value, label: PLATFORM_LABELS[value] })),
      templatePlatforms: TEMPLATE_PLATFORMS.map((value) => ({ value, label: PLATFORM_LABELS[value] })),
      templateFormats: [...TEMPLATE_FORMATS],
      knowledgeCategories: [...KNOWLEDGE_CATEGORIES],
      topicSourceTypes: [...TOPIC_SOURCE_TYPES],
      topicStatuses: TOPIC_STATUSES.map((value) => ({ value, label: TOPIC_STATUS_LABELS[value] })),
      benchmarkSources: [...BENCHMARK_SOURCES],
      scoreDimensions: SCORE_DIMENSIONS.map((item) => ({ ...item })),
      topicVisibilities: TOPIC_VISIBILITIES.map((value) => ({ value, label: VISIBILITY_LABELS[value] }))
    };
  }
  function stripGateThresholds(gate) {
    const { thresholds, ...rest } = gate;
    void thresholds;
    return rest;
  }
  function marketingLookupCached(lookups, kind, id) {
    if (!id) return null;
    if (lookups && lookups[kind] instanceof Map) return lookups[kind].get(String(id)) || null;
    if (lookups && lookups[kind] && typeof lookups[kind] === 'object') return lookups[kind][String(id)] || null;
    return undefined;
  }
  async function loadMarketingLookup(kind, id, lookups, getter) {
    if (!id) return null;
    const cached = marketingLookupCached(lookups, kind, id);
    if (cached !== undefined) return cached;
    return getter(id);
  }
  /**
   * 任务关联授权统一函数（列表、写响应、点评、任务可见性全部复用）：
   * - 直接关联选题：按选题可见性切片；
   * - 关联模板：必须同时校验模板自身与“模板反查关联选题”的可见性（私有选题的 AI 拆解模板对他人隐藏）；
   * - 任一关联对象不可见即视为 hiddenReference，派生标题/正文/提交证据/验收意见等敏感内容一律隐藏。
   */
  async function resolveMarketingTaskAccess(actor, task, lookups = null) {
    const topic = task.topic_id
      ? await loadMarketingLookup('topics', task.topic_id, lookups, (id) => marketingStore.getTopic(id)) : null;
    const template = task.template_id
      ? await loadMarketingLookup('templates', task.template_id, lookups, (id) => marketingStore.getTemplate(id)) : null;
    const linkedTopicId = template ? String(topicIdFromTemplate(template) || '') : '';
    const linkedTopic = linkedTopicId
      ? await loadMarketingLookup('topics', linkedTopicId, lookups, (id) => marketingStore.getTopic(id)) : null;
    const visibleTopic = Boolean(topic && canActorViewMarketingItem(actor, topic));
    const visibleTemplate = Boolean(template && canActorViewTemplate(actor, template, linkedTopic));
    const hidden = Boolean((task.topic_id && !visibleTopic) || (task.template_id && !visibleTemplate));
    return {
      topic: visibleTopic ? topic : null,
      template: visibleTemplate ? template : null,
      linkedTopic,
      visibleTopic,
      visibleTemplate,
      hidden
    };
  }
  async function canActorViewMarketingTask(actor, task, lookups = null) {
    if (!task) return false;
    if (!canActorViewMarketingItem(actor, task, 'department')) return false;
    const access = await resolveMarketingTaskAccess(actor, task, lookups);
    return !access.hidden;
  }
  async function enrichMarketingTask(actor, task, lookups = null) {
    const access = await resolveMarketingTaskAccess(actor, task, lookups);
    const channel = task.channel_code
      ? (lookups?.channels instanceof Map
          ? lookups.channels.get(String(task.channel_code).toUpperCase()) || null
          : await marketingStore.getChannel(task.channel_code))
      : null;
    const today = shanghaiTodayText(nowFn());
    const isOverdue = task.status === 'open' && Boolean(task.due_date) && task.due_date < today;
    const hiddenPatch = access.hidden
      ? { title: '宣传任务', detail: '', source_title: '', submit_note: '', evidence: '', review_note: '' }
      : {};
    return {
      ...task,
      department_label: departmentLabel(task.department),
      ...hiddenPatch,
      topic_id: access.visibleTopic ? task.topic_id : null,
      template_id: access.visibleTemplate ? task.template_id : null,
      topic_title: access.visibleTopic ? access.topic.title : '',
      template_name: access.visibleTemplate ? access.template.name : '',
      channel_campaign: channel?.campaign || '',
      is_overdue: isOverdue,
      isOverdue
    };
  }
  function taskCounts(tasks) {
    return {
      draft: tasks.filter((item) => item.status === 'draft').length,
      open: tasks.filter((item) => item.status === 'open').length,
      pendingReview: tasks.filter((item) => item.status === 'pending_review').length,
      done: tasks.filter((item) => item.status === 'done').length,
      canceled: tasks.filter((item) => item.status === 'canceled').length,
      overdue: tasks.filter((item) => item.is_overdue).length,
      total: tasks.length
    };
  }
  /** 点评可见性：先按点评部门/角色切片，再按被点评对象的私有/团队/关联授权统一二次校验（派生点评不残留泄露） */
  async function visibleMarketingComments(actor, comments, lookups = null) {
    const base = (isAdminActor(actor) || actor.role === 'marketing')
      ? comments
      : comments.filter((comment) => canActorViewMarketingItem(actor, comment, 'department'));
    if (!lookups) return base;
    const visible = await Promise.all(base.map(async (comment) => {
      const type = String(comment.target_type || '');
      const id = String(comment.target_id || '');
      if (type === 'topic') {
        const target = lookups.topics?.get(id);
        return !target || canActorViewMarketingItem(actor, target, 'business_line');
      }
      if (type === 'template') {
        const target = lookups.templates?.get(id);
        if (!target) return true;
        const linked = lookups.topics?.get(String(topicIdFromTemplate(target))) || null;
        return canActorViewTemplate(actor, target, linked);
      }
      if (type === 'task') {
        const target = lookups.tasks?.get(id);
        return !target || (await canActorViewMarketingTask(actor, target, lookups));
      }
      if (type === 'benchmark') {
        const target = lookups.benchmarks?.get(id);
        return !target || canActorViewMarketingItem(actor, target, 'business_line');
      }
      return true;
    }));
    return base.filter((_, index) => visible[index]);
  }
  async function visibleMarketingTasks(actor) {
    const tasks = sliceMarketingItems(actor, await marketingStore.listTasks(), 'department');
    const [topics, templates, channels] = await Promise.all([
      marketingStore.listTopics(), marketingStore.listTemplates(), marketingStore.listChannels()
    ]);
    const lookups = {
      topics: new Map(topics.map((item) => [String(item.id), item])),
      templates: new Map(templates.map((item) => [String(item.id), item])),
      channels: new Map(channels.map((item) => [String(item.code).toUpperCase(), item]))
    };
    return Promise.all(tasks.map((task) => enrichMarketingTask(actor, task, lookups)));
  }
  function buildMarketingOverview(actor, data) {
    const { topics, benchmarks, templates, tasks, knowledge, comments } = data;
    const pendingVerifyTopics = topics.filter((topic) => topic.low_fan_status === 'pending_verify');
    const recommended = [...topics]
      .filter((topic) => topic.low_fan_status !== 'not_qualified')
      .sort((a, b) => (Number(Boolean(b.low_fan_verified)) - Number(Boolean(a.low_fan_verified))) || (Number(b.score_total || 0) - Number(a.score_total || 0)))
      .slice(0, 5);
    return {
      counts: {
        topics: topics.length,
        lowFanVerified: topics.filter((topic) => topic.low_fan_verified === true).length,
        pendingVerify: pendingVerifyTopics.length,
        preferred: topics.filter((topic) => topic.low_fan_verified === true && topic.is_preferred === true).length,
        notQualified: topics.filter((topic) => topic.low_fan_status === 'not_qualified').length,
        benchmarks: benchmarks.length,
        templates: templates.length,
        knowledge: knowledge.length,
        comments: comments.length,
        ...taskCounts(tasks)
      },
      recommended,
      pendingVerifyTopics: pendingVerifyTopics.slice(0, 10),
      pendingReviewTasks: tasks.filter((task) => task.status === 'pending_review'),
      openTasks: tasks.filter((task) => task.status === 'open')
    };
  }
  async function loadMarketingData() {
    const [config, allTopics, allBenchmarks, allTemplates, allKnowledge, allComments, channels, allTasks] = await Promise.all([
      marketingStore.getScoringConfig(), marketingStore.listTopics(), marketingStore.listBenchmarks(),
      marketingStore.listTemplates(), marketingStore.listKnowledge(), marketingStore.listComments(),
      marketingStore.listChannels(), marketingStore.listTasks()
    ]);
    return { config, allTopics, allBenchmarks, allTemplates, allKnowledge, allComments, channels, allTasks };
  }
  function marketingLookups(allTopics, allTemplates, channels, allTasks = [], allBenchmarks = []) {
    return {
      topics: new Map(allTopics.map((item) => [String(item.id), item])),
      templates: new Map(allTemplates.map((item) => [String(item.id), item])),
      channels: new Map(channels.map((item) => [String(item.code).toUpperCase(), item])),
      tasks: new Map(allTasks.map((item) => [String(item.id), item])),
      benchmarks: new Map(allBenchmarks.map((item) => [String(item.id), item]))
    };
  }
  function visibleTemplatesForActor(actor, allTemplates, allTopics) {
    const topicMap = new Map(allTopics.map((item) => [String(item.id), item]));
    const templateMap = new Map(allTemplates.map((item) => [String(item.id), item]));
    // R5-01：按当前读者权限动态复核 structure.meta.referenceTemplateId，参考模板不可见时实时剥离私有参考元数据/标题标注
    return sliceMarketingTemplates(actor, allTemplates, topicMap)
      .map((template) => decorateTemplateForActor(actor, template, topicMap.get(String(topicIdFromTemplate(template))) || null, {
        templates: templateMap, topics: topicMap
      }));
  }
  function visibleTopicsForActor(actor, allTopics) {
    return sliceMarketingItems(actor, allTopics, 'business_line').map((topic) => decorateTopicForActor(actor, topic));
  }
  async function buildMarketingBootstrap(actor) {
    const { config, allTopics, allBenchmarks, allTemplates, allKnowledge, allComments, channels, allTasks } = await loadMarketingData();
    const lookups = marketingLookups(allTopics, allTemplates, channels, allTasks, allBenchmarks);
    const topics = visibleTopicsForActor(actor, allTopics);
    const benchmarks = sliceMarketingItems(actor, allBenchmarks, 'business_line');
    const templates = visibleTemplatesForActor(actor, allTemplates, allTopics);
    const knowledge = sliceMarketingItems(actor, allKnowledge, 'business_line');
    const tasks = await Promise.all(sliceMarketingItems(actor, allTasks, 'department').map((task) => enrichMarketingTask(actor, task, lookups)));
    const comments = await visibleMarketingComments(actor, allComments, lookups);
    const data = { topics, benchmarks, templates, tasks, knowledge, comments, channels, config };
    return {
      actor: marketingActorDto(actor),
      config,
      meta: marketingMeta(),
      ...data,
      overview: buildMarketingOverview(actor, data),
      taskCounts: taskCounts(tasks)
    };
  }
  async function marketingExportData(actor) {
    const { config, allTopics, allBenchmarks, allTemplates, allKnowledge, allComments, channels, allTasks } = await loadMarketingData();
    const lookups = marketingLookups(allTopics, allTemplates, channels, allTasks, allBenchmarks);
    const topics = visibleTopicsForActor(actor, allTopics);
    const benchmarks = sliceMarketingItems(actor, allBenchmarks, 'business_line');
    const templates = visibleTemplatesForActor(actor, allTemplates, allTopics);
    const knowledge = sliceMarketingItems(actor, allKnowledge, 'business_line');
    const tasks = await Promise.all(sliceMarketingItems(actor, allTasks, 'department').map((task) => enrichMarketingTask(actor, task, lookups)));
    const comments = await visibleMarketingComments(actor, allComments, lookups);
    return { topics, benchmarks, templates, tasks, knowledge, comments, channels, scoringConfig: config };
  }
  function sendDownload(response, { contentType, filename, text }) {
    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    return response.end(text);
  }
  async function validateTaskReferences(fields) {
    const audience = { role: 'manager', department: fields.department };
    if (fields.topic_id) {
      const topic = await marketingStore.getTopic(fields.topic_id);
      if (!topic || !canActorViewMarketingItem(audience, topic)) throw badRequest('关联选题须为已分享的团队选题且对任务部门可见', 'topic_id');
    }
    if (fields.template_id) {
      const template = await marketingStore.getTemplate(fields.template_id);
      const linkedTopic = template && topicIdFromTemplate(template) ? await marketingStore.getTopic(topicIdFromTemplate(template)) : null;
      if (!template || !canActorViewTemplate(audience, template, linkedTopic)) throw badRequest('关联模板须对任务部门可见', 'template_id');
    }
    if (fields.channel_code && !(await marketingStore.getChannel(fields.channel_code))) throw badRequest('渠道码不存在', 'channel_code');
  }
  /**
   * 同平台作品去重：
   * - 手动采集/收藏（ownOnly=true）仅匹配 actor.id 本人名下记录，绝不复用/合并团队行；团队副本只能经显式分享流程产生；
   * - 其他手工选题默认先匹配本人，再匹配对当前账号可见的团队记录（旧行为保留）。
   */
  async function findTopicDuplicateForActor(actor, platform, platformItemId, { ownOnly = false } = {}) {
    const itemId = String(platformItemId || '');
    if (!itemId) return null;
    const all = await marketingStore.listTopics();
    const p = String(platform || '').toLowerCase();
    const matches = all.filter((topic) => String(topic.platform || '').toLowerCase() === p && String(topic.platform_item_id || '') === itemId);
    const own = matches.find((topic) => isMarketingItemOwner(actor, topic));
    if (own) return own;
    if (ownOnly) return null;
    return matches.find((topic) => !isPrivateMarketingItem(topic) && canActorViewMarketingItem(actor, topic, 'business_line')) || null;
  }
  async function marketingTopicCreate(actor, payload, nowMs) {
    requireMarketingEditor(actor);
    const scoring = await marketingStore.getScoringConfig();
    const nowIso = new Date(nowMs).toISOString();
    const input = { ...(payload || {}) };
    if (!input.captured_at) input.captured_at = nowIso;
    const validated = validateTopicPayload(input, { actor, nowMs, scoringConfig: scoring });
    if (validated.platform_item_id) {
      const existing = await findTopicDuplicateForActor(actor, validated.platform, validated.platform_item_id, {
        ownOnly: validated.source_type === 'collection'
      });
      if (existing) {
        if (!canActorViewMarketingItem(actor, existing, 'business_line')) throw new StoreError('FORBIDDEN', '无权更新该选题', 403);
        const history = [...(existing.count_history || [])];
        history.push({
          captured_at: existing.captured_at, captured_by: existing.captured_by, captured_by_name: existing.captured_by_name,
          author_fans: existing.author_fans, likes: existing.likes, collects: existing.collects,
          comments_count: existing.comments_count, evidence_note: existing.evidence_note
        });
        const merged = validateTopicPayload(input, { existing, actor, nowMs, scoringConfig: scoring });
        const gate = stripGateThresholds(evaluateLowFan({ authorFans: merged.author_fans, likes: merged.likes, publishDate: merged.publish_date }, scoring, nowMs));
        const updated = await marketingStore.updateTopic(existing.id, {
          ...merged, ...gate, count_history: history.slice(-20), updated_at: nowIso
        });
        return { topic: decorateTopicForActor(actor, updated), deduped: true };
      }
    }
    const gate = stripGateThresholds(evaluateLowFan({ authorFans: validated.author_fans, likes: validated.likes, publishDate: validated.publish_date }, scoring, nowMs));
    // 收藏/采集类选题默认私有（仅归属人与张浩可见）；手动选题进入公共选题库（团队可见）
    const visibility = validated.source_type === 'collection' ? 'private' : 'team';
    const doc = {
      ...validated, ...gate, count_history: [],
      visibility, owner_id: actor.id, shared_by: '', shared_at: null,
      created_by: actor.id, created_by_name: actor.name, created_at: nowIso, updated_at: nowIso
    };
    return { topic: decorateTopicForActor(actor, await marketingStore.createTopic(doc)), deduped: false };
  }
  async function marketingTopicUpdate(actor, id, payload, nowMs) {
    const existing = await marketingStore.getTopic(id);
    if (!existing) throw new StoreError('NOT_FOUND', '选题不存在', 404);
    // 总监/市场部可编辑公共库；私有收藏的归属人本人也可维护自己的收藏；他人私有收藏一律拒绝
    if (!canEditMarketingLibrary(actor) && !isMarketingItemOwner(actor, existing)) {
      throw new StoreError('FORBIDDEN', '当前账号无权编辑该选题', 403);
    }
    if (!canActorViewMarketingItem(actor, existing, 'business_line')) {
      throw new StoreError('FORBIDDEN', '当前账号无权编辑该选题', 403);
    }
    const input = { ...(payload || {}) };
    const countTouched = ['author_fans', 'likes', 'collects', 'comments_count'].some((key) => Object.prototype.hasOwnProperty.call(input, key));
    if (countTouched && !input.captured_at) input.captured_at = new Date(nowMs).toISOString();
    const scoring = await marketingStore.getScoringConfig();
    const validated = validateTopicPayload(input, { existing, actor: countTouched ? actor : null, nowMs, scoringConfig: scoring });
    if (validated.platform_item_id) {
      const duplicate = await findTopicDuplicateForActor(actor, validated.platform, validated.platform_item_id, {
        ownOnly: validated.source_type === 'collection'
      });
      if (duplicate && String(duplicate.id) !== String(existing.id)) {
        throw new StoreError('CONFLICT', '已存在同一平台作品，请直接编辑原记录（同作品按平台 item id 去重）', 409, 'platform_item_id');
      }
    }
    const gate = stripGateThresholds(evaluateLowFan({ authorFans: validated.author_fans, likes: validated.likes, publishDate: validated.publish_date }, scoring, nowMs));
    const updated = await marketingStore.updateTopic(existing.id, { ...validated, ...gate, updated_at: new Date(nowMs).toISOString() });
    return { topic: decorateTopicForActor(actor, updated) };
  }
  /** 主动分享到团队选题 / 收回为私有：仅归属人或张浩可操作；AI 拆解模板跟随联动 */
  async function marketingTopicShare(actor, id, payload, nowMs) {
    const existing = await marketingStore.getTopic(id);
    if (!existing) throw new StoreError('NOT_FOUND', '选题不存在', 404);
    if (!canActorManageTopicShare(actor, existing)) {
      throw new StoreError('FORBIDDEN', '仅收藏归属人或张浩可分享/收回该选题', 403);
    }
    const input = payload && typeof payload === 'object' ? payload : {};
    let shared;
    if (typeof input.shared === 'boolean') shared = input.shared;
    else if (input.action === 'unshare') shared = false;
    else if (input.action === 'share' || input.action === undefined) shared = true;
    else throw badRequest('分享参数无效', 'shared');
    if (!shared && existing.source_type !== 'collection' && !existing.shared_at && !isPrivateMarketingItem(existing)) {
      throw new StoreError('CONFLICT', '仅个人收藏可收回为私有', 409);
    }
    const nowIso = new Date(nowMs).toISOString();
    const ownerId = marketingItemOwnerId(existing) || actor.id;
    const patch = shared
      ? { visibility: 'team', owner_id: ownerId, shared_by: actor.id, shared_at: nowIso, updated_at: nowIso }
      : { visibility: 'private', owner_id: ownerId, updated_at: nowIso };
    // 选题可见性与关联 AI 拆解模板可见性在同一事务/单 RPC 内原子更新（M13），避免收回瞬间派生数据残留
    const result = await marketingStore.setTopicShare({
      topicId: existing.id, topicPatch: patch, templateOwnerId: ownerId,
      templateVisibility: shared ? 'team' : 'private', nowIso
    });
    if (!result || !result.topic) throw new StoreError('NOT_FOUND', '选题不存在', 404);
    const linked = Array.isArray(result.templates) ? result.templates : [];
    return {
      topic: decorateTopicForActor(actor, result.topic),
      shared: shared,
      templateIds: linked.map((template) => template.id),
      templatesUpdated: linked.length
    };
  }
  async function marketingBenchmarkCreate(actor, payload, nowMs) {
    requireMarketingEditor(actor);
    const nowIso = new Date(nowMs).toISOString();
    const validated = validateBenchmarkPayload({ captured_at: nowIso, ...(payload || {}) }, { actor, nowMs });
    const doc = { ...validated, created_by: actor.id, created_by_name: actor.name, created_at: nowIso, updated_at: nowIso };
    return { benchmark: await marketingStore.createBenchmark(doc) };
  }
  async function marketingBenchmarkUpdate(actor, id, payload, nowMs) {
    requireMarketingEditor(actor);
    const existing = await marketingStore.getBenchmark(id);
    if (!existing) throw new StoreError('NOT_FOUND', '对标账号不存在', 404);
    const validated = validateBenchmarkPayload(payload || {}, { existing, actor, nowMs });
    return { benchmark: await marketingStore.updateBenchmark(existing.id, { ...validated, updated_at: new Date(nowMs).toISOString() }) };
  }
  async function marketingTemplateCreate(actor, payload, nowMs) {
    requireMarketingEditor(actor);
    const nowIso = new Date(nowMs).toISOString();
    const validated = validateTemplatePayload(payload || {}, { actor, nowMs });
    const created = await marketingStore.createTemplate({ ...validated, created_at: nowIso });
    return { template: await decorateTemplateWriteResult(actor, created) };
  }
  async function marketingTemplateUpdate(actor, id, payload, nowMs) {
    requireMarketingEditor(actor);
    const existing = await marketingStore.getTemplate(id);
    if (!existing) throw new StoreError('NOT_FOUND', '内容模板不存在', 404);
    const linkedTopic = topicIdFromTemplate(existing) ? await marketingStore.getTopic(topicIdFromTemplate(existing)) : null;
    if (!canActorViewTemplate(actor, existing, linkedTopic)) {
      throw new StoreError('FORBIDDEN', '当前账号无权编辑该模板', 403);
    }
    const existingReferenceContext = await loadTemplateReferenceContext(existing);
    const validated = validateTemplatePayload(payload || {}, { existing, actor, nowMs });
    // R6-02：对无参考查看权的编辑者保留被隐藏的参考元数据；正文未实质修改时连同既有参考标注一并保留
    const merged = preserveHiddenTemplateReference(validated, existing, actor, existingReferenceContext);
    const saved = await marketingStore.updateTemplate(existing.id, merged);
    // R6-01：写后返回 DTO 与列表/bootstrap/导出/复用使用同一按读者参考权限清洗规则
    return { template: await decorateTemplateWriteResult(actor, saved) };
  }
  async function marketingKnowledgeCreate(actor, payload, nowMs) {
    requireMarketingEditor(actor);
    const nowIso = new Date(nowMs).toISOString();
    const validated = validateKnowledgePayload(payload || {}, { actor, nowMs });
    return { knowledge: await marketingStore.createKnowledge({ ...validated, created_at: nowIso }) };
  }
  async function marketingKnowledgeUpdate(actor, id, payload, nowMs) {
    requireMarketingEditor(actor);
    const existing = await marketingStore.getKnowledge(id);
    if (!existing) throw new StoreError('NOT_FOUND', '业务知识不存在', 404);
    const validated = validateKnowledgePayload(payload || {}, { existing, actor, nowMs });
    return { knowledge: await marketingStore.updateKnowledge(existing.id, validated) };
  }
  async function marketingChannelCreate(actor, payload) {
    requireMarketingAdmin(actor);
    const validated = validateChannelPayload(payload || {});
    if (await marketingStore.getChannel(validated.code)) throw new StoreError('CONFLICT', '渠道码已存在', 409, 'code');
    return { channel: await marketingStore.createChannel({ ...validated, created_by: actor.id, created_by_name: actor.name }) };
  }
  async function marketingChannelUpdate(actor, code, payload) {
    requireMarketingAdmin(actor);
    const existing = await marketingStore.getChannel(decodeURIComponent(code));
    if (!existing) throw new StoreError('NOT_FOUND', '渠道码不存在', 404);
    const validated = validateChannelPayload({ ...(payload || {}), code: existing.code }, { existing });
    return { channel: await marketingStore.updateChannel(existing.code, validated) };
  }
  async function findMarketingCommentTarget(actor, targetType, targetId) {
    const getters = {
      topic: () => marketingStore.getTopic(targetId),
      task: () => marketingStore.getTask(targetId),
      template: () => marketingStore.getTemplate(targetId),
      benchmark: () => marketingStore.getBenchmark(targetId)
    };
    const getter = getters[targetType];
    const target = getter ? await getter() : null;
    if (!target) throw new StoreError('NOT_FOUND', '点评对象不存在', 404);
    const field = targetType === 'task' ? 'department' : 'business_line';
    if (targetType === 'template') {
      const linkedTopic = topicIdFromTemplate(target) ? await marketingStore.getTopic(topicIdFromTemplate(target)) : null;
      if (!canActorViewTemplate(actor, target, linkedTopic)) throw new StoreError('FORBIDDEN', '无权查看或点评该私有内容', 403);
    } else if (targetType === 'task') {
      if (!(await canActorViewMarketingTask(actor, target))) throw new StoreError('FORBIDDEN', '无权查看或点评该宣传任务', 403);
    } else if (!canActorViewMarketingItem(actor, target, field)) {
      throw new StoreError('FORBIDDEN', '无权查看或点评其他部门的对象', 403);
    }
    return { target, field };
  }
  async function marketingCommentCreate(actor, payload) {
    const validated = validateMarketingCommentPayload(payload);
    const { target, field } = await findMarketingCommentTarget(actor, validated.target_type, validated.target_id);
    const department = isAdminActor(actor) || actor.role === 'marketing'
      ? String(target[field] || 'general')
      : String(actor.department || 'general');
    const comment = await marketingStore.addComment({
      ...validated, author_id: actor.id, author_name: actor.name, author_role: actor.role, department
    });
    return { comment };
  }
  async function marketingTaskCreate(actor, payload, nowMs) {
    requireMarketingEditor(actor);
    const raw = payload && typeof payload === 'object' ? payload : {};
    const status = String(raw.status ?? 'draft').trim() || 'draft';
    if (status !== 'draft' && status !== 'open') throw badRequest('宣传任务初始状态仅支持草稿或直接下发', 'status');
    const input = { ...raw };
    if (!String(input.department ?? '').trim() && input.channel_code) {
      const channel = await marketingStore.getChannel(input.channel_code);
      if (channel) input.department = channel.department;
    }
    if (status === 'open' && !String(input.department ?? '').trim()) throw badRequest('下发宣传任务须指定部门', 'department');
    const fields = validateMarketingTaskPayload(input, { actor });
    await validateTaskReferences(fields);
    const nowIso = new Date(nowMs).toISOString();
    const doc = {
      ...fields, id: randomUUID(), status,
      submit_note: '', evidence: '', submitted_by: null, submitted_by_name: '', submitted_at: null,
      review_note: '', reviewed_by: null, reviewed_by_name: '', reviewed_at: null, closed_at: null,
      created_by: actor.id, created_by_name: actor.name, created_at: nowIso, updated_at: nowIso
    };
    return { task: await enrichMarketingTask(actor, await marketingStore.createTask(doc)) };
  }
  async function marketingTaskUpdate(actor, id, payload, nowMs) {
    requireMarketingEditor(actor);
    const existing = await marketingStore.getTask(id);
    if (!existing) throw new StoreError('NOT_FOUND', '宣传任务不存在', 404);
    const { action, fields } = validateMarketingTaskPatchPayload(payload, { existing, actor });
    const nowIso = new Date(nowMs).toISOString();
    let patch;
    if (action === 'update') {
      if (!['draft', 'open'].includes(existing.status)) throw new StoreError('CONFLICT', '当前状态不可编辑，请先退回或重开', 409);
      await validateTaskReferences(fields);
      patch = { ...fields, updated_at: nowIso };
    } else if (action === 'publish') {
      if (existing.status !== 'draft') throw new StoreError('CONFLICT', '仅待审草稿可下发', 409);
      await validateTaskReferences(fields);
      patch = { ...fields, status: 'open', updated_at: nowIso };
    } else if (action === 'discard_draft') {
      if (existing.status !== 'draft') throw new StoreError('CONFLICT', '仅待审草稿可丢弃', 409);
      patch = { status: 'discarded', updated_at: nowIso };
    } else if (action === 'cancel') {
      if (!['draft', 'open', 'pending_review'].includes(existing.status)) throw new StoreError('CONFLICT', '当前状态不可取消', 409);
      patch = { status: 'canceled', updated_at: nowIso };
    } else if (action === 'close' || action === 'reopen') {
      if (!isAdminActor(actor)) throw new StoreError('FORBIDDEN', '仅总监可关闭或重开宣传任务', 403);
      if (action === 'close') {
        if (!['open', 'pending_review'].includes(existing.status)) throw new StoreError('CONFLICT', '仅进行中或待验收任务可关闭', 409);
        patch = { status: 'done', closed_at: nowIso, updated_at: nowIso };
      } else {
        if (!['canceled', 'done'].includes(existing.status)) throw new StoreError('CONFLICT', '仅已取消或已完成任务可重开', 409);
        patch = { status: 'open', closed_at: null, updated_at: nowIso };
      }
    }
    const updated = await marketingStore.updateTask(existing.id, patch);
    return { ok: true, affectedIds: [existing.id], count: 1, task: await enrichMarketingTask(actor, updated) };
  }
  async function marketingTaskSubmit(actor, id, payload, nowMs) {
    if (isAdminActor(actor)) throw new StoreError('FORBIDDEN', '总监请直接使用「确认关闭」或「直接关闭」操作任务', 403);
    if (!(actor.role === 'manager' || actor.isManager === true)) {
      throw new StoreError('FORBIDDEN', '宣传任务由部门经理提交验收，市场部同事请点评或改派', 403);
    }
    const existing = await marketingStore.getTask(id);
    if (!existing) throw new StoreError('NOT_FOUND', '宣传任务不存在', 404);
    if (!(await canActorViewMarketingTask(actor, existing))) throw new StoreError('FORBIDDEN', '无权提交该宣传任务', 403);
    if (existing.status !== 'open') throw new StoreError('CONFLICT', '仅进行中的宣传任务可提交验收', 409);
    const validated = validateManagerSubmit(payload);
    const nowIso = new Date(nowMs).toISOString();
    const updated = await marketingStore.updateTask(existing.id, {
      status: 'pending_review', submit_note: validated.submitNote, evidence: validated.evidence,
      submitted_by: actor.id, submitted_by_name: actor.name, submitted_at: nowIso, updated_at: nowIso
    });
    return { ok: true, id: existing.id, status: 'pending_review', task: await enrichMarketingTask(actor, updated) };
  }
  async function marketingTaskReview(actor, id, payload, nowMs) {
    if (!isAdminActor(actor)) throw new StoreError('FORBIDDEN', '只有总监可以验收宣传任务', 403);
    const existing = await marketingStore.getTask(id);
    if (!existing) throw new StoreError('NOT_FOUND', '宣传任务不存在', 404);
    if (existing.status !== 'pending_review') throw new StoreError('CONFLICT', '仅待验收的宣传任务可验收', 409);
    const validated = validateDirectorReview(payload);
    const nowIso = new Date(nowMs).toISOString();
    const approve = validated.decision === 'approve';
    const updated = await marketingStore.updateTask(existing.id, {
      status: approve ? 'done' : 'open',
      review_note: validated.reviewNote,
      reviewed_by: actor.id, reviewed_by_name: actor.name, reviewed_at: nowIso,
      ...(approve ? { closed_at: nowIso } : {}),
      updated_at: nowIso
    });
    return { ok: true, id: existing.id, status: updated.status, task: await enrichMarketingTask(actor, updated) };
  }
  async function marketingExport(actor, url, response) {
    const resource = String(url.searchParams.get('resource') || 'topics').toLowerCase();
    const format = String(url.searchParams.get('format') || 'csv').toLowerCase();
    if (!['csv', 'json'].includes(format)) throw badRequest('导出格式仅支持 csv 或 json', 'format');
    const data = await marketingExportData(actor);
    const stamp = shanghaiTodayText(nowFn()).replaceAll('-', '');
    if (resource === 'all') {
      if (format !== 'json') throw badRequest('导出全部数据请使用 format=json，或按资源分别导出 CSV', 'resource');
      const bundle = {
        exported_at: new Date(nowFn()).toISOString(),
        exported_by: { id: actor.id, name: actor.name, role: actor.role, department: actor.department || 'general' },
        scoring_config: data.scoringConfig,
        topics: data.topics, benchmarks: data.benchmarks, templates: data.templates, tasks: data.tasks,
        knowledge: data.knowledge, comments: data.comments, channels: data.channels
      };
      return sendDownload(response, {
        contentType: 'application/json; charset=utf-8',
        filename: `marketing-all-${stamp}.json`,
        text: JSON.stringify(bundle, null, 2)
      });
    }
    if (!EXPORT_COLUMNS[resource]) throw badRequest('不支持的导出资源', 'resource');
    const rows = exportRowsFor(resource, data[resource]);
    if (format === 'csv') {
      return sendDownload(response, {
        contentType: 'text/csv; charset=utf-8',
        filename: `marketing-${resource}-${stamp}.csv`,
        text: toCsv(resource, rows)
      });
    }
    return sendDownload(response, {
      contentType: 'application/json; charset=utf-8',
      filename: `marketing-${resource}-${stamp}.json`,
      text: JSON.stringify({
        resource, exported_at: new Date(nowFn()).toISOString(),
        exported_by: { id: actor.id, name: actor.name, role: actor.role, department: actor.department || 'general' },
        count: rows.length, items: rows
      }, null, 2)
    });
  }

  /* --------------------------- 抖音收藏同步（S7 · 手动） --------------------------- */
  function resolveDouyinSlotForActor(actor, payload = {}) {
    const slot = resolveActorDouyinSlot(actor?.phone, douyinAccountMap);
    if (!slot) throw new StoreError('DOUYIN_SLOT_NOT_MAPPED', '当前账号尚未配置抖音绑定名额，请联系管理员', 403);
    if (payload && typeof payload === 'object' && payload.slot !== undefined && payload.slot !== null && String(payload.slot).trim() !== '') {
      const requested = String(payload.slot).trim().toLowerCase();
      if (requested !== slot) throw new StoreError('FORBIDDEN', '只能操作本人的抖音账号', 403);
    }
    return slot;
  }
  function requireDouyinBridge() {
    if (!douyinBridge) throw new StoreError('DOUYIN_BRIDGE_UNAVAILABLE', '抖音桥暂不可用，请稍后再试', 503);
    return douyinBridge;
  }
  async function marketingDouyinStatus(actor) {
    const slot = resolveActorDouyinSlot(actor?.phone, douyinAccountMap);
    if (!slot) {
      return { mapped: false, slot: null, bridgeAvailable: Boolean(douyinBridge), bound: false, status: 'unmapped', expiresAt: null, reauthorizationRequired: false };
    }
    if (!douyinBridge) {
      return { mapped: true, slot, bridgeAvailable: false, bound: false, status: 'unavailable', expiresAt: null, reauthorizationRequired: false };
    }
    try {
      const result = await douyinBridge.status(slot);
      const status = ['bound', 'unbound', 'expired'].includes(result?.status) ? result.status : (result?.bound === true ? 'bound' : 'unbound');
      return {
        mapped: true, slot, bridgeAvailable: true, bound: status === 'bound' && result?.bound !== false,
        status: status === 'bound' && result?.bound === false ? 'unbound' : status,
        credentialStatus: String(result?.credentialStatus || ''), expiresAt: result?.expiresAt || null,
        reauthorizationRequired: result?.reauthorizationRequired === true, autoRenewable: result?.autoRenewable === true, scopeInsufficient: result?.scopeInsufficient === true
      };
    } catch (error) {
      if (['DOUYIN_BRIDGE_UNAVAILABLE', 'DOUYIN_BRIDGE_TIMEOUT', 'DOUYIN_BRIDGE_ERROR', 'DOUYIN_CLI_ERROR'].includes(error?.code)) {
        return { mapped: true, slot, bridgeAvailable: false, bound: false, status: 'unavailable', expiresAt: null, reauthorizationRequired: false };
      }
      throw error;
    }
  }
  function truncateDouyinText(value, max) {
    const text = String(value ?? '').trim();
    return text.length > max ? text.slice(0, max) : text;
  }
  function sanitizeDouyinDate(value) {
    const text = String(value ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
    const [y, m, d] = text.split('-').map(Number);
    const probe = new Date(Date.UTC(y, m - 1, d));
    return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d ? text : '';
  }
  function sanitizeDouyinCount(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) return null;
    return Math.floor(num);
  }
  async function marketingDouyinSync(actor, payload, nowMs) {
    const slot = resolveDouyinSlotForActor(actor, payload);
    const bridge = requireDouyinBridge();
    const result = await bridge.syncFavorites(slot);
    const rawItems = Array.isArray(result?.items) ? result.items : [];
    const scoring = await marketingStore.getScoringConfig();
    const nowIso = new Date(nowMs).toISOString();
    const summaries = [];
    let imported = 0;
    let existingCount = 0;
    const seen = new Set();
    for (const raw of rawItems) {
      const itemId = truncateDouyinText(raw?.itemId ?? raw?.platform_item_id, 120);
      if (!itemId || seen.has(itemId)) continue;
      seen.add(itemId);
      const title = truncateDouyinText(raw?.title || raw?.desc || `抖音收藏 ${itemId}`, 160) || `抖音收藏 ${itemId}`;
      const notes = truncateDouyinText(raw?.desc, 1000);
      const authorName = truncateDouyinText(raw?.authorName, 80);
      const sourceUrl = isValidHttpUrl(raw?.sourceUrl) ? String(raw.sourceUrl).trim().slice(0, 500) : `https://www.douyin.com/video/${itemId}`;
      const publishDate = sanitizeDouyinDate(raw?.publishDate);
      const likes = sanitizeDouyinCount(raw?.likes);
      const collects = sanitizeDouyinCount(raw?.collects);
      const commentsCount = sanitizeDouyinCount(raw?.comments);
      async function resyncExisting(first) {
        let existing = first;
        // The database compares the capture snapshot so resync cannot clobber a concurrent edit.
        for (let attempt = 0; attempt < 4 && existing; attempt += 1) {
          if (!canActorViewMarketingItem(actor, existing, 'business_line')) return;
          const capturedByStaff = existing.author_fans != null || existing.evidence_note !== DOUYIN_EVIDENCE_NOTE;
          const history = [...(existing.count_history || []), {
            captured_at: capturedByStaff ? nowIso : existing.captured_at,
            captured_by: capturedByStaff ? actor.id : existing.captured_by,
            captured_by_name: capturedByStaff ? actor.name : existing.captured_by_name,
            author_fans: capturedByStaff ? null : existing.author_fans,
            likes: capturedByStaff ? likes : existing.likes,
            collects: capturedByStaff ? collects : existing.collects,
            comments_count: capturedByStaff ? commentsCount : existing.comments_count,
            evidence_note: capturedByStaff ? DOUYIN_EVIDENCE_NOTE : existing.evidence_note
          }];
          const nextLikes = likes ?? existing.likes ?? null;
          const nextPublishDate = existing.publish_date || publishDate;
          const patch = capturedByStaff ? {} : {
            likes: nextLikes, collects: collects ?? existing.collects, comments_count: commentsCount ?? existing.comments_count,
            ...(existing.publish_date ? {} : { publish_date: publishDate }),
            ...(existing.source_url ? {} : { source_url: sourceUrl }),
            ...stripGateThresholds(evaluateLowFan({ authorFans: null, likes: nextLikes, publishDate: nextPublishDate }, scoring, nowMs))
          };
          const expected = Object.fromEntries(['author_fans', 'evidence_note', 'business_line', 'count_history', 'updated_at']
            .map((key) => [key, existing[key] ?? null]));
          const updated = await marketingStore.updateTopic(existing.id, {
            ...patch, count_history: history.slice(-20), updated_at: nowIso
          }, expected);
          if (updated) {
            if (!canActorViewMarketingItem(actor, updated, 'business_line')) return;
            existingCount += 1;
            summaries.push({ itemId, title: updated.title || title, action: 'existing', topicId: updated.id,
              lowFanStatus: updated.low_fan_status, lowFanLabel: updated.low_fan_label,
              visibility: isPrivateMarketingItem(updated) ? 'private' : 'team' });
            return;
          }
          existing = await marketingStore.findTopicByPlatformItem('douyin', itemId, actor.id);
        }
        throw new StoreError('CONFLICT', '选题正被更新，请重新同步', 409);
      }
      // 仅匹配本人名下的同名收藏：他人私有收藏互不覆盖、互不可见；本人已分享到团队的收藏继续保留团队状态
      const existing = await marketingStore.findTopicByPlatformItem('douyin', itemId, actor.id);
      if (existing) {
        await resyncExisting(existing);
        continue;
      }
      const input = {
        title, notes, source_type: 'collection', platform: 'douyin', platform_item_id: itemId,
        source_url: sourceUrl, author_name: authorName, author_fans: null,
        likes, collects, comments_count: commentsCount, publish_date: publishDate,
        captured_at: nowIso, evidence_note: DOUYIN_EVIDENCE_NOTE, business_line: 'general', status: 'idea'
      };
      const validated = validateTopicPayload(input, { actor, nowMs, scoringConfig: scoring });
      const gate = stripGateThresholds(evaluateLowFan({ authorFans: validated.author_fans, likes: validated.likes, publishDate: validated.publish_date }, scoring, nowMs));
      // 新旧收藏与拆解默认私有：仅本人与张浩可见，主动分享后才进入团队选题
      const doc = {
        ...validated, ...gate, count_history: [],
        visibility: 'private', owner_id: actor.id, shared_by: '', shared_at: null,
        created_by: actor.id, created_by_name: actor.name, created_at: nowIso, updated_at: nowIso
      };
      let created;
      try {
        created = await marketingStore.createTopic(doc);
      } catch (error) {
        if (error?.code !== 'CONFLICT') throw error;
        const winner = await marketingStore.findTopicByPlatformItem('douyin', itemId, actor.id);
        if (!winner) throw error;
        await resyncExisting(winner);
        continue;
      }
      imported += 1;
      summaries.push({ itemId, title: created?.title || title, action: 'imported', topicId: created?.id || '', lowFanStatus: gate.low_fan_status, lowFanLabel: gate.low_fan_label, visibility: 'private' });
    }
    const pendingVerify = summaries.filter((item) => item.lowFanStatus === 'pending_verify').length;
    return { imported, existing: existingCount, pendingVerify, total: summaries.length, fetchedAt: result?.fetchedAt || nowIso, expiresAt: result?.expiresAt ?? null, items: summaries };
  }

  /* --------------------------- AI 拆解 → 口播/分镜脚本 → 宣传任务草稿 --------------------------- */
  const pendingBreakdowns = new Map();
  function breakdownResponse(template, { updated = false, warning = '' } = {}) {
    const { breakdown, script, meta, sourceMaterial, shootSpec, complianceChecklist } = template.structure;
    const degraded = meta?.degraded === true;
    const notice = warning || (degraded ? `本次为${MARKETING_AI_FALLBACK_LABEL}结果，可稍后重新生成` : '');
    return { template, breakdown, script, meta, sourceMaterial, shootSpec, complianceChecklist, updated, degraded, ...(notice ? { warning: notice } : {}) };
  }

  function marketingAiUnavailableError() {
    return new StoreError('MARKETING_AI_UNAVAILABLE', 'AI 通道暂不可用，请稍后重试，或使用模板降级生成', 503);
  }
  function breakdownAccessRevokedError() {
    return new StoreError('TOPIC_ACCESS_REVOKED', '选题已收回为私有，当前账号无权继续生成 AI 拆解', 403);
  }
  /** R3-01：按选题最新持久化状态（visibility / owner_id）复核当前请求者的可见与拆解权限 */
  async function reviewBreakdownTopicForActor(actor, topicId) {
    const latestTopic = await marketingStore.getTopic(topicId);
    if (!latestTopic || !canActorViewMarketingItem(actor, latestTopic, 'business_line')) throw breakdownAccessRevokedError();
    return latestTopic;
  }
  /** R5-01：按最新持久化状态解析模板参考对象及其关联选题，用于交付/复用边界的逐读者可见性复核 */
  async function loadTemplateReferenceContext(template) {
    const meta = templateReferenceMeta(template);
    if (!meta.id) return null;
    const referenceTemplate = await marketingStore.getTemplate(meta.id);
    const linkedId = referenceTemplate ? topicIdFromTemplate(referenceTemplate) : '';
    const referenceTopic = linkedId ? await marketingStore.getTopic(linkedId) : null;
    return { referenceTemplate, referenceTopic };
  }
  /** R6-01：模板写接口（POST/PATCH）返回 DTO 按当前读者参考权限清洗，与列表/bootstrap/导出/复用同一规则 */
  async function decorateTemplateWriteResult(actor, template) {
    const linkedId = topicIdFromTemplate(template);
    const linkedTopic = linkedId ? await marketingStore.getTopic(linkedId) : null;
    const referenceContext = await loadTemplateReferenceContext(template);
    return decorateTemplateForActor(actor, template, linkedTopic, referenceContext);
  }
  /** R5-03：生成期间参考模板或其关联选题被撤回私有时，BFF 在构建结果前复核并按无参考交付（落库边界另有原子复验） */
  async function isReferenceTemplateStillTeamVisible(referenceTemplate) {
    if (!referenceTemplate?.id) return false;
    const [freshTemplates, freshTopics] = await Promise.all([marketingStore.listTemplates(), marketingStore.listTopics()]);
    return isTemplateReferenceTeamValid({
      structure: { meta: { referenceTemplateId: referenceTemplate.id, referenceTemplateName: referenceTemplate.name || '' } }
    }, { templates: freshTemplates, topics: freshTopics });
  }
  /** R3-01：共享/复用的拆解结果必须对每个独立请求者按最新选题状态重新鉴权后再交付（撤回后非归属人 403 且无正文） */
  async function deliverBreakdownForActor(actor, topicId, result) {
    const latestTopic = await reviewBreakdownTopicForActor(actor, topicId);
    if (!result || !result.template) throw new StoreError('UPSTREAM_UNAVAILABLE', 'AI 拆解保存服务响应异常，请稍后再试', 502);
    if (!canActorViewTemplate(actor, result.template, latestTopic)) throw breakdownAccessRevokedError();
    const referenceContext = await loadTemplateReferenceContext(result.template);
    return breakdownResponse(decorateTemplateForActor(actor, result.template, latestTopic, referenceContext), {
      updated: result.updated === true, warning: result.warning || ''
    });
  }
  /**
   * AI 拆解选题：仅 AI 拆解白名单账号（张浩/傅岩珂/冯迪/冉梦婷/湛娟，可配置；教练与其他账号 403）；
   * 张浩可查看并拆解全部（含他人私有收藏）；其他白名单账号仅可拆解自己可见的选题（含本人私有收藏）。
   * 持久化为 source_asset=`topic:<id>` 的模板记录（不改原模板），私有收藏的拆解默认私有并跟随分享联动。
   * AI 通道失败：默认返回可重试 503/504；body.fallback===true 时使用本地确定性模板降级（标注「模板降级（非AI）」）。
   */
  async function marketingTopicAiBreakdown(actor, id, payload, nowMs) {
    requireMarketingAiBreakdown(actor);
    const topic = await marketingStore.getTopic(id);
    if (!topic) throw new StoreError('NOT_FOUND', '选题不存在', 404);
    if (!canActorViewMarketingItem(actor, topic, 'business_line')) {
      // R3-01：已撤回为私有的选题对非归属人统一 403 TOPIC_ACCESS_REVOKED，不泄露正文或模板
      if (isPrivateMarketingItem(topic)) throw breakdownAccessRevokedError();
      throw new StoreError('FORBIDDEN', '无权拆解该选题', 403);
    }
    const input = payload && typeof payload === 'object' ? payload : {};
    const allowFallback = input.fallback === true;
    if (input.targetBusinessLine !== undefined && !BUSINESS_LINES.includes(input.targetBusinessLine)) {
      throw new StoreError('VALIDATION_ERROR', '改写目标赛道仅支持泳训、会籍和通用', 400);
    }
    if (input.manualTranscript !== undefined && (typeof input.manualTranscript !== 'string' || input.manualTranscript.length > 2600)) {
      throw new StoreError('VALIDATION_ERROR', '手动口播须为不超过 2600 字的文本', 400);
    }
    const targetBusinessLine = input.targetBusinessLine;
    const manualTranscript = input.manualTranscript?.trim();
    const intent = JSON.stringify([targetBusinessLine, manualTranscript]);
    const pending = pendingBreakdowns.get(topic.id);
    if (pending && intent !== pending.intent) {
      await pending.promise.catch(() => {});
      return marketingTopicAiBreakdown(actor, id, input, nowMs);
    }
    if (pending) {
      // R3-01：合并 promise 仅共享执行，不共享鉴权结论——每个等待者按自身账号与最新选题状态复核
      let settled = null;
      let failure = null;
      try { settled = await pending.promise; }
      catch (error) { failure = error; }
      if (!failure) return deliverBreakdownForActor(actor, topic.id, settled);
      const error = failure;
      if (error instanceof StoreError && error.code === 'TOPIC_ACCESS_REVOKED') {
        // 执行者因撤回被拒时，归属人/管理员等仍有权等待者以自身身份重试一次；无权者一律 403
        let latestTopic = null;
        try { latestTopic = await marketingStore.getTopic(topic.id); } catch { latestTopic = null; }
        if (latestTopic && canActorViewMarketingItem(actor, latestTopic, 'business_line')) {
          if (pendingBreakdowns.get(topic.id) === pending) pendingBreakdowns.delete(topic.id);
          return marketingTopicAiBreakdown(actor, id, input, nowMs);
        }
        throw breakdownAccessRevokedError();
      }
      if (!allowFallback || pending.allowFallback) throw error;
      if (pendingBreakdowns.get(topic.id) === pending) pendingBreakdowns.delete(topic.id);
      return marketingTopicAiBreakdown(actor, id, input, nowMs);
    }

    const promise = persistMarketingBreakdown(actor, topic, {
      allowFallback, regenerate: input.regenerate === true || targetBusinessLine !== undefined || manualTranscript !== undefined,
      manualTranscript, targetBusinessLine, nowMs
    });
    const attempt = { promise, allowFallback, intent };
    pendingBreakdowns.set(topic.id, attempt);
    try {
      const result = await promise;
      return await deliverBreakdownForActor(actor, topic.id, result);
    } finally {
      if (pendingBreakdowns.get(topic.id) === attempt) pendingBreakdowns.delete(topic.id);
    }
  }

  async function persistMarketingBreakdown(actor, topic, { allowFallback, regenerate, manualTranscript, targetBusinessLine, nowMs }) {
    const [templatesAll, topicsAll] = await Promise.all([marketingStore.listTemplates(), marketingStore.listTopics()]);
    const existingTemplate = findAiTemplateForTopic(templatesAll, topic.id);
    if (existingTemplate && !regenerate) {
      // R3-01：复用已有拆解同样按最新选题状态复核，撤回为私有后非归属人不得读到旧正文
      const latestTopic = await reviewBreakdownTopicForActor(actor, topic.id);
      if (!canActorViewTemplate(actor, existingTemplate, latestTopic)) throw breakdownAccessRevokedError();
      // R5-01：旧版记录复用出口同样按当前读者权限动态剥离不可见参考模板元数据与正文标题标注
      const referenceContext = await loadTemplateReferenceContext(existingTemplate);
      return breakdownResponse(decorateTemplateForActor(actor, existingTemplate, latestTopic, referenceContext));
    }
    const target = targetBusinessLine || existingTemplate?.structure?.meta?.targetBusinessLine || topic.business_line;
    // R4-03：参考模板严格遵守团队可见边界——仅从 visibility='team' 且未关联私有选题的模板中选取，
    // 绝不混入任何 visibility='private' 手写/拆解模板（即使触发者是归属人或 admin），避免团队拆解公开私有参考标题/ID
    const topicById = new Map((topicsAll || []).map((item) => [String(item.id), item]));
    const visibleTemplates = sliceMarketingTemplates(actor, templatesAll, topicsAll);
    const referencePool = visibleTemplates.filter((item) => {
      if (!item || isPrivateMarketingItem(item)) return false;
      const linkedId = topicIdFromTemplate(item);
      const linkedTopic = linkedId ? topicById.get(String(linkedId)) : null;
      if (linkedTopic && isPrivateMarketingItem(linkedTopic)) return false;
      return [target, 'general'].includes(item.business_line)
        && !String(item.name || '').startsWith(MARKETING_AI_TEMPLATE_PREFIX);
    });
    const sourceKey = createHash('sha256').update(String(topic.source_url || '')).digest('hex');
    const previous = existingTemplate?.structure?.meta?.sourceKey === sourceKey
      ? existingTemplate.structure.sourceMaterial : null;
    const reuse = previous?.mode === 'audio_asr' || (previous?.mode === 'manual' && manualTranscript === undefined);
    let source = reuse ? previous : null;
    if (manualTranscript) {
      source = { ...previous, mode: 'manual', transcript: manualTranscript, transcriptTruncated: false, reason: '' };
    } else if (!source && topic.platform === 'douyin' && topic.source_url && marketingAiBridge?.extractTranscript) {
      try {
        source = await marketingAiBridge.extractTranscript(topic.source_url) || previous;
      } catch {
        source = previous || { reason: 'extraction_unavailable' };
      }
    }
    const sourceMaterial = normalizeSourceMaterial(source, topic.notes);
    const knowledge = await marketingStore.listKnowledge();
    const promptResult = buildBreakdownPrompt({
      topic, templates: referencePool, knowledge, sourceMaterial, targetBusinessLine: target
    });
    const { system, prompt } = promptResult;
    let referenceTemplate = promptResult.referenceTemplate || null;

    let result = null;
    let provider = '';
    let model = '';
    let elapsedMs = null;
    let degraded = false;
    let warning = '';
    let fallbackReason = '';
    if (marketingAiBridge && marketingAiBridge.configured !== false) {
      try {
        const generationStarted = Date.now();
        const data = await marketingAiBridge.generate({ system, prompt, requestId: randomUUID() });
        result = normalizeBreakdownResult(data?.result ?? data);
        const issues = playableScriptIssues(result);
        const voiceIssuesOnly = issues.length && issues.every(issue => issue.includes('口播须为'));
        if (voiceIssuesOnly) {
          const shots = result.douyinScript.storyboard;
          const shortLines = shots.flatMap((shot, index) => isPlayableVoiceover(shot.voiceover) ? []
            : [{ index, visual: shot.visual, voiceover: shot.voiceover }]);
          const corrections = await marketingAiBridge.generate({
            system: [
              '你是中文口播编辑。改写给定镜头的口播，保留原意、场景、人群、动作和反常识反转钩子，不能增添承诺、价格或行动引导。',
              '每镜写1–2句自然口语短句，共12–40字（标点不计），句内逗号停顿、句末句号或问号；0感叹号，不用首先/其次/最后，不写包会、速成等承诺。',
              '每个镜头给3个不同措辞的候选。只返回JSON对象，格式为 {"revisions":[{"index":0,"alternatives":["完整口播","完整口播","完整口播"]}]}。'
            ].join('\n'),
            prompt: JSON.stringify({ title: result.douyinScript.title, shortLines }),
            requestId: randomUUID()
          });
          const revisions = corrections?.result?.revisions ?? corrections?.revisions;
          for (const { index } of shortLines) {
            const options = Array.isArray(revisions) ? revisions.find(row => row?.index === index)?.alternatives : null;
            const revised = Array.isArray(options) ? options.find(isPlayableVoiceover) : null;
            if (revised) shots[index].voiceover = revised;
          }
          result.douyinScript.oralScript = shots.map(shot => shot.voiceover).join('\n');
        } else if (issues.length) {
          const correction = JSON.stringify({ ...JSON.parse(prompt), revise: data.result ?? data, issues });
          const corrected = await marketingAiBridge.generate({ system, prompt: correction, requestId: randomUUID() });
          result = normalizeBreakdownResult(corrected?.result ?? corrected);
          if (!result.shootSpec) throw new Error('INVALID_AI_SHOOT_SCRIPT');
        }
        if (playableScriptIssues(result).length) throw new Error('INVALID_AI_SHOOT_SCRIPT');
        provider = clipText(String(data?.provider || 'opencode-go'), 40);
        model = clipText(String(data?.model || ''), 60);
        elapsedMs = issues.length ? Date.now() - generationStarted
          : Number.isFinite(data?.elapsedMs) ? Math.round(data.elapsedMs) : null;
      } catch (error) {
        if (!allowFallback) {
          if (error instanceof StoreError && error.code === 'MARKETING_AI_TIMEOUT') throw error;
          if (error instanceof StoreError && error.code === 'MARKETING_AI_UNAVAILABLE') throw error;
          throw marketingAiUnavailableError();
        }
        degraded = true;
        fallbackReason = String(error?.code || error?.message || 'AI_UNAVAILABLE').slice(0, 60);
      }
    } else if (!allowFallback) {
      throw marketingAiUnavailableError();
    } else {
      degraded = true;
      fallbackReason = 'AI_BRIDGE_NOT_CONFIGURED';
    }
    if (degraded || !result) {
      result = generateTemplateFallback({ topic: { ...topic, business_line: target }, template: referenceTemplate });
      degraded = true;
      provider = 'local-template';
      model = 'deterministic-fallback';
      elapsedMs = 0;
      warning = `AI 通道暂不可用，本次为${MARKETING_AI_FALLBACK_LABEL}结果，可稍后重新生成`;
    }

    result.sourceMaterial = sourceMaterial;
    // R5-03：生成/降级期间参考模板或其关联选题可能已被撤回为私有；返回与落库前复核最新状态，失效则无参考交付
    if (referenceTemplate && !(await isReferenceTemplateStillTeamVisible(referenceTemplate))) {
      referenceTemplate = null;
    }
    const nowIso = new Date(nowMs).toISOString();
    const meta = {
      mode: degraded ? 'template_fallback' : 'ai',
      degraded,
      ...(degraded ? { degradedLabel: MARKETING_AI_FALLBACK_LABEL, fallbackReason } : {}),
      provider, model, elapsedMs,
      topicId: topic.id, topicTitle: topic.title, targetBusinessLine: target, sourceKey,
      ...(referenceTemplate ? { referenceTemplateId: referenceTemplate.id || '', referenceTemplateName: referenceTemplate.name || '' } : {}),
      generatedAt: nowIso, generatedBy: actor.id, generatedByName: actor.name || actor.id || ''
    };
    const structure = buildTemplateStructure(result, meta, MARKETING_AI_STRUCTURE_BUDGET);
    if (JSON.stringify(structure).length > 12000) throw new Error('STRUCTURE_TOO_LARGE');
    const bodyMd = buildBreakdownBodyMd({ topic, result: { ...structure.breakdown, douyinScript: structure.script, sourceMaterial: structure.sourceMaterial, shootSpec: structure.shootSpec, complianceChecklist: structure.complianceChecklist }, meta, maxChars: MARKETING_AI_BODY_MD_MAX });
    // 拆解可见范围跟随关联选题：私有收藏的拆解默认私有（仅归属人与张浩），团队选题的拆解团队可见；归属人取选题归属人
    const templateVisibility = isPrivateMarketingItem(topic) ? 'private' : 'team';
    const templateOwner = existingTemplate?.owner_id || marketingItemOwnerId(topic) || actor.id;
    const validated = validateTemplatePayload({
      name: `${MARKETING_AI_TEMPLATE_PREFIX}${clipText(topic.title, 48)}`,
      platform: 'douyin',
      format: '分镜',
      business_line: topic.business_line,
      structure,
      body_md: bodyMd,
      source_asset: `topic:${topic.id}`,
      status: 'active'
    }, { existing: existingTemplate || null, actor, nowMs, visibility: templateVisibility, ownerId: templateOwner });

    // N11：在同一事务/存储原子操作内先 FOR UPDATE 锁定关联选题并复核最新 visibility/owner，
    // 撤回为私有后非 admin/归属人直接 403 TOPIC_ACCESS_REVOKED（不写库、不返回生成正文）；
    // 若仍有权且选题当前已私有，则按当前归属人与 visibility='private' 写入，绝不写过期 team。
    const templateId = existingTemplate?.id || `ml_ai_${createHash('sha256').update(String(topic.id)).digest('hex')}`;
    const saved = await marketingStore.saveBreakdownTemplate({
      topicId: topic.id,
      templateId,
      template: { ...validated, created_at: existingTemplate?.created_at || nowIso },
      actor: { id: actor.id, role: actor.role, department: crmActorDepartment(actor) || actor.department || '', isAdmin: isAdminActor(actor), isManager: isManagerActor(actor) }
    });
    if (!saved || !saved.template) {
      throw new StoreError('UPSTREAM_UNAVAILABLE', 'AI 拆解保存服务响应异常，请稍后再试', 502);
    }
    const latestTopic = saved.topic || topic;
    const responseReferenceContext = await loadTemplateReferenceContext(saved.template);
    return breakdownResponse(decorateTemplateForActor(actor, saved.template, latestTopic, responseReferenceContext), { updated: saved.created !== true, warning });
  }

  /**
   * 一键生成宣传任务草稿：仅总监/市场部同事；不自动下发（status=draft）。
   * 需该选题已生成 AI 拆解模板（source_asset=`topic:<id>`），否则 409 提示先生成。
   */
  async function marketingGenerateTaskDraft(actor, id, payload, nowMs) {
    requireMarketingEditor(actor);
    const topic = await marketingStore.getTopic(id);
    if (!topic) throw new StoreError('NOT_FOUND', '选题不存在', 404);
    if (!canActorViewMarketingItem(actor, topic, 'business_line')) throw new StoreError('FORBIDDEN', '无权为该选题生成宣传任务', 403);
    const input = payload && typeof payload === 'object' ? payload : {};
    const requestId = input.request_id;
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId))) {
      throw badRequest('草稿请求标识无效', 'request_id');
    }
    // Derive a stable primary key shared by all BFF instances for a single user action.
    const digest = requestId && createHash('sha256')
      .update(JSON.stringify(['marketing-task-draft', actor.id, topic.id, requestId.toLowerCase()])).digest('hex');
    const draftId = digest
      ? `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
      : randomUUID();
    if (requestId) {
      const saved = await marketingStore.getTask(draftId);
      if (saved) return { task: await enrichMarketingTask(actor, saved) };
    }
    // 私有收藏不可直接分配宣传任务：必须由归属人先「主动分享」到团队选题
    if (isPrivateMarketingItem(topic)) {
      throw new StoreError('TOPIC_NOT_SHARED', '该收藏为私有内容，请先主动分享到团队选题后再分配宣传任务', 409, 'topic_id');
    }
    const department = String(input.department ?? '').trim();
    if (!department) throw badRequest('请选择部门', 'department');
    if (!BUSINESS_LINES.includes(department)) throw badRequest('部门仅支持 huiji / yongxun / general', 'department');

    const templates = await marketingStore.listTemplates();
    const generated = findAiTemplateForTopic(templates, topic.id);
    if (!generated) throw new StoreError('TEMPLATE_REQUIRED', '该选题尚未生成 AI 拆解，请先生成 AI 拆解', 409, 'template_id');
    if (isPrivateMarketingItem(generated)) {
      throw new StoreError('TOPIC_NOT_SHARED', '该选题的 AI 拆解仍为私有，请先分享到团队选题后再分配宣传任务', 409, 'topic_id');
    }
    const requestedTemplateId = String(input.template_id ?? input.templateId ?? '').trim();
    if (requestedTemplateId && requestedTemplateId !== generated.id) {
      throw badRequest('关联模板须为该选题的 AI 拆解模板', 'template_id');
    }
    const channelCode = String(input.channel_code ?? input.channelCode ?? '').trim().toUpperCase();
    if (!channelCode) throw badRequest('请选择渠道码', 'channel_code');
    const channel = await marketingStore.getChannel(channelCode);
    if (!channel) throw badRequest('渠道码不存在', 'channel_code');

    const structure = generated.structure && typeof generated.structure === 'object' ? generated.structure : {};
    const breakdown = structure.breakdown && typeof structure.breakdown === 'object' ? structure.breakdown : {};
    const script = structure.script && typeof structure.script === 'object' ? structure.script : {};
    const meta = structure.meta && typeof structure.meta === 'object' ? structure.meta : {};
    const detail = buildTaskDraftDetail({ topic, breakdown, script, meta, maxChars: MARKETING_AI_DETAIL_MAX });
    const title = clipText(`拍摄宣传任务：${topic.title}`, 160);
    const fields = validateMarketingTaskPayload({
      title,
      detail,
      visibility: 'team',
      due_date: input.due_date ?? input.dueDate ?? null,
      department,
      topic_id: topic.id,
      template_id: generated.id,
      channel_code: channel.code,
      source_title: clipText(`AI 拆解选题：${topic.title}`, 200)
    }, { actor });
    await validateTaskReferences(fields);
    const nowIso = new Date(nowMs).toISOString();
    const doc = {
      ...fields, id: draftId, status: 'draft',
      submit_note: '', evidence: '', submitted_by: null, submitted_by_name: '', submitted_at: null,
      review_note: '', reviewed_by: null, reviewed_by_name: '', reviewed_at: null, closed_at: null,
      created_by: actor.id, created_by_name: actor.name, created_at: nowIso, updated_at: nowIso
    };
    try {
      return { task: await enrichMarketingTask(actor, await marketingStore.createTask(doc)) };
    } catch (error) {
      if (requestId && error?.code === 'CONFLICT') {
        const saved = await marketingStore.getTask(draftId);
        if (saved) return { task: await enrichMarketingTask(actor, saved) };
      }
      throw error;
    }
  }

  /* --------------------------- 模块 4 · CRM 客户公海（方案 A 原生实现） --------------------------- */
  const crmDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
  const crmNowIso = () => isoFromMs(nowFn());
  const crmSyntheticOnly = config.crmPoolSyntheticOnly !== false;
  const crmDialPolicy = Object.freeze({
    mode: (!crmSyntheticOnly && config.crmPoolDialMode === 'tel') ? 'tel' : 'simulated',
    syntheticOnly: crmSyntheticOnly
  });
  function crmShanghaiDate(value) {
    const ms = toMs(value);
    return Number.isFinite(ms) ? crmDateFormatter.format(new Date(ms)) : '';
  }
  function canUseCrmPoolActor(actor) {
    return canAccessCrmPool(actor);
  }
  function canManageCrmPoolActor(actor) {
    return Boolean(actor) && (isAdminActor(actor) || isManagerActor(actor));
  }
  function crmActorPhone(actor) {
    return normalizeCrmPhone(actor?.phone || '');
  }
  function crmManagerDepartmentOfPhone(phone) {
    const mapped = resolveManagerDepartment(phone, managerDepartments);
    return ['huiji', 'yongxun'].includes(mapped) ? mapped : '';
  }
  /** 可信员工目录条目的有效部门：admin=admin；manager 仅按 WEB_MANAGER_DEPARTMENTS；一线员工按 CRM_POOL_STAFF_DEPARTMENTS 或目录显式部门 */
  function crmStaffEntryDepartment(entry) {
    if (!entry) return '';
    if (entry.role === 'admin') return 'admin';
    if (entry.role === 'manager') return crmManagerDepartmentOfPhone(entry.phone);
    const phone = normalizeCrmPhone(entry.phone || '');
    if (phone && crmStaffDepartments.has(phone)) return crmStaffDepartments.get(phone);
    return ['huiji', 'yongxun'].includes(entry.department) ? entry.department : '';
  }
  /**
   * N5：可信员工目录仅作为候选清单；每次构建可转交目录/校验接收人时，必须回到权威登录账号库二次核验：
   * 账号真实存在（exists === true）、未停用（disabled !== true）、当前仍具备 CRM 权限，且经理仅可指向本部门在职员工。
   * 账号库不可用或查无此人均按不可转交处理（失败关闭），拒绝不存在/已停用/无权账号。
   */
  async function crmVerifyStaffEntry(entry) {
    let state = null;
    try {
      state = await requireStore().getSessionState(entry.id);
    } catch (error) {
      if (error instanceof StoreError && error.code === 'NOT_CONFIGURED') throw error;
      return null;
    }
    if (!state || state.exists !== true || state.disabled === true) return null;
    // R3-03：与登录 handleLogin / resolveActor 完全一致的归一化（WEB_ADMIN/MANAGER/MARKETING_PHONES、WEB_MANAGER_DEPARTMENTS、webRole 覆盖）
    const phone = normalizeCrmPhone(state.phone || entry.phone || '');
    const role = resolveRoleFor({ ...state, phone }, { webRole: state.webRole, phone });
    const permissionActor = {
      id: entry.id, name: state.name || entry.name || entry.id,
      role, isAdmin: role === 'admin', isManager: role === 'manager', isMarketing: role === 'marketing',
      department: role === 'manager' ? crmManagerDepartmentOfPhone(phone) : (role === 'admin' ? 'admin' : crmStaffEntryDepartment({ ...entry, phone, role: 'coach' })),
      accountRole: String(state.accountRole || state.role || ''), rawRole: String(state.accountRole || state.role || ''),
      webRole: String(state.webRole || '')
    };
    if (!canAccessCrmPool(permissionActor)) return null;
    const department = role === 'admin' ? 'admin'
      : role === 'manager' ? crmManagerDepartmentOfPhone(phone)
        : crmStaffEntryDepartment({ ...entry, role, phone });
    if (!['huiji', 'yongxun', 'admin'].includes(department)) return null;
    return {
      id: entry.id,
      name: String(state.name || entry.name || entry.id).trim().slice(0, 80) || entry.id,
      phone, role, department, active: true
    };
  }
  async function crmActiveStaffDirectory() {
    const verified = [];
    for (const entry of crmStaffDirectory) {
      const row = await crmVerifyStaffEntry(entry);
      if (row) verified.push(row);
    }
    return verified;
  }
  /** N1：经理限本部门数组；总监/归属人本人不限部门（null）；教练动作由归属人校验约束 */
  function crmAllowedDepartmentsForActor(actor) {
    if (!actor || isAdminActor(actor)) return null;
    if (isManagerActor(actor)) return [crmRequireActorDepartment(actor)];
    return null;
  }
  function crmActorDepartment(actor) {
    if (!actor) return '';
    if (isAdminActor(actor)) return 'admin';
    const phone = crmActorPhone(actor);
    if (isManagerActor(actor)) return crmManagerDepartmentOfPhone(phone);
    if (actor.role !== 'coach') return '';
    if (phone && crmStaffDepartments.has(phone)) return crmStaffDepartments.get(phone);
    const entry = crmStaffDirectory.find((item) => item.id === actor.id || (phone && item.phone === phone));
    if (!entry) return '';
    return crmStaffEntryDepartment(entry);
  }
  function crmRequireActorDepartment(actor) {
    const dept = crmActorDepartment(actor);
    if (!['huiji', 'yongxun', 'admin'].includes(dept)) throw crmPoolError('DEPARTMENT_UNMAPPED');
    return dept;
  }
  async function resolveCrmPoolActor(request, response, { fresh = true, managerOnly = false, adminOnly = false } = {}) {
    const actor = await resolveActor(request, response, { fresh });
    if (!canUseCrmPoolActor(actor)) throw new StoreError('FORBIDDEN', '当前账号无权访问客户公海', 403);
    if (mustChangePasswordBeforeUse(actor)) throw new StoreError('PASSWORD_CHANGE_REQUIRED', '首次登录请先修改初始密码', 403);
    // 经理无部门映射：CRM 全部能力失败关闭，避免误用通用/全馆视角
    if (isManagerActor(actor) && !crmActorDepartment(actor)) throw crmPoolError('DEPARTMENT_UNMAPPED');
    if (managerOnly && !canManageCrmPoolActor(actor)) throw new StoreError('FORBIDDEN', '仅总监或经理可访问客户公海管理看板', 403);
    if (adminOnly && !isAdminActor(actor)) throw new StoreError('FORBIDDEN', '仅总监可执行客户公海批次导入与回滚', 403);
    return actor;
  }
  function crmActorDto(actor) {
    const dept = crmActorDepartment(actor);
    const deptLabel = dept === 'admin' ? '全馆' : ['huiji', 'yongxun'].includes(dept) ? departmentLabel(dept) : '未配置部门';
    return {
      id: actor.id, name: actor.name, role: actor.role,
      roleLabel: actor.role === 'admin' ? '总监' : actor.role === 'manager' ? '经理' : '员工',
      isAdmin: isAdminActor(actor), isManager: isManagerActor(actor),
      canManage: canManageCrmPoolActor(actor), canImport: isAdminActor(actor),
      department: dept || 'general', departmentLabel: deptLabel
    };
  }
  function crmClaimBlockFor(lead, { originalBlocked = false, nowMs = nowFn(), held = 0, overdueBlocked = false } = {}) {
    let block = '';
    if (globalCooldownActive(lead, nowMs) || originalBlocked) block = 'COOLDOWN_ACTIVE';
    else if (overdueBlocked) block = 'OVERDUE_CLAIM_BLOCKED';
    else if (held >= CRM_POOL_LIMIT) block = 'CAPACITY_LIMIT_REACHED';
    return {
      claimable: !block,
      claim_block_reason: block,
      claim_block_message: block ? (CRM_POOL_ERRORS[block]?.[1] || '') : ''
    };
  }
  async function crmActorClaimStats(actor, nowMs = nowFn()) {
    const nowIso = isoFromMs(nowMs);
    const mine = await crmPoolStore.listPage({ status: 'claimed', ownerId: actor.id, pageSize: 50, now: nowIso });
    const overdue = ownerOverdueStats(mine.items, actor.id, nowMs);
    return { held: Number(mine.total) || 0, overdue, overdueBlocked: overdue.blocked };
  }
  function crmPoolItemView(lead, { actorId, nowMs, actorStats }) {
    const dto = toPoolLeadDto(lead, {
      nowMs, actorId,
      originalClaimerBlocked: typeof lead.original_claimer_blocked === 'boolean' ? lead.original_claimer_blocked : undefined
    });
    const block = crmClaimBlockFor(lead, {
      originalBlocked: dto.original_claimer_blocked, nowMs,
      held: actorStats.held, overdueBlocked: actorStats.overdueBlocked
    });
    return { ...dto, ...block };
  }
  function crmPagingFromQuery(searchParams) {
    const pageParam = searchParams.get('page');
    let page = 1;
    if (pageParam !== null && String(pageParam).trim() !== '') {
      const rawPage = Number(pageParam);
      if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > 10000) throw crmPoolError('INVALID_PAGE');
      page = rawPage;
    }
    const rawSize = Number(searchParams.get('pageSize') ?? searchParams.get('page_size'));
    const pageSize = Number.isFinite(rawSize) && rawSize >= 1 ? Math.min(50, Math.floor(rawSize)) : 30;
    const source = String(searchParams.get('source') || '').trim().slice(0, 40);
    const search = String(searchParams.get('search') || '').trim().slice(0, 50);
    const requestedStatus = String(searchParams.get('status') || 'pool').trim().toLowerCase() || 'pool';
    return { page, pageSize, source, search, status: requestedStatus };
  }
  async function crmBuildBootstrap(actor) {
    const nowMs = nowFn();
    const nowIso = isoFromMs(nowMs);
    const today = crmShanghaiDate(nowMs);
    const actorStats = await crmActorClaimStats(actor, nowMs);
    // N7：在库 claimed 与历史已流转（converted/invalid_stopped）分开查询，当前在库最多 20 条全量返回永不截断
    const claimedPage = await crmPoolStore.listPage({ status: 'claimed', ownerId: actor.id, page: 1, pageSize: 100, now: nowIso });
    const myLeads = claimedPage.items
      .filter((lead) => lead.owner_id === actor.id && lead.pool_status === 'claimed')
      .map((lead) => toOwnedLeadDto(lead, { nowMs, followups: [] }))
      .sort((a, b) => String(a.next_followup_at || '9999').localeCompare(String(b.next_followup_at || '9999')));
    const historyPage = await crmPoolStore.listPage({ status: 'history', ownerId: actor.id, page: 1, pageSize: 30, now: nowIso });
    const myHistory = historyPage.items.map((lead) => toOwnedLeadDto(lead, { nowMs, followups: [] }));
    const poolPage = await crmPoolStore.listPage({ status: 'pool', page: 1, pageSize: 30, actorId: actor.id, now: nowIso });
    const poolLeads = poolPage.items.map((lead) => crmPoolItemView(lead, { actorId: actor.id, nowMs, actorStats }));
    const activeMine = myLeads;
    const todayFollowupIds = activeMine.filter((lead) => lead.next_followup_at && crmShanghaiDate(lead.next_followup_at) <= today).map((lead) => lead.id);
    const todayAppointmentIds = activeMine.filter((lead) => lead.appointment_at && crmShanghaiDate(lead.appointment_at) === today).map((lead) => lead.id);
    const overdueLeadIds = activeMine.filter((lead) => overdueKindOf(lead, nowMs)).map((lead) => lead.id);
    return {
      actor: crmActorDto(actor),
      today,
      serverNow: nowIso,
      dialPolicy: { ...crmDialPolicy },
      limits: { capacity: CRM_POOL_LIMIT, globalCooldownDays: 3, originalClaimerDays: 7, firstFollowupHours: 24, staleFollowupDays: 7 },
      capacity: { held: actorStats.held, limit: CRM_POOL_LIMIT, remaining: Math.max(0, CRM_POOL_LIMIT - actorStats.held) },
      overdue: actorStats.overdue,
      pool: poolLeads,
      poolPaging: { page: poolPage.page, pageSize: poolPage.pageSize, total: poolPage.total, hasMore: poolPage.hasMore, source: '', search: '' },
      myLeads,
      myHistory,
      myHistoryPaging: { page: historyPage.page, pageSize: historyPage.pageSize, total: historyPage.total, hasMore: historyPage.hasMore },
      todayFollowupIds,
      todayAppointmentIds,
      overdueLeadIds,
      dictionaries: {
        returnReasons: [...CRM_RETURN_REASONS],
        stopReasons: [...CRM_STOP_REASONS],
        intentLevels: Object.entries(CRM_INTENT_LABELS).map(([value, label]) => ({ value, label })),
        followupResults: CRM_FOLLOWUP_RESULTS.map((value) => ({ value, label: CRM_FOLLOWUP_RESULT_LABELS[value] })),
        poolStatusLabels: { ...CRM_POOL_STATUS_LABELS }
      }
    };
  }
  async function crmBuildPoolResponse(actor, searchParams) {
    const nowMs = nowFn();
    const nowIso = isoFromMs(nowMs);
    const paging = crmPagingFromQuery(searchParams);
    if (!['pool', 'claimed', 'converted', 'invalid_stopped', 'history'].includes(paging.status)) {
      throw crmPoolError('INVALID_RESOURCE', 'status');
    }
    const actorStats = await crmActorClaimStats(actor, nowMs);
    const isPoolStatus = paging.status === 'pool';
    // 非 pool 状态仅允许查看本人名下客户（严禁经公海接口探测他人客户）
    const page = await crmPoolStore.listPage({
      status: paging.status, source: paging.source, search: paging.search,
      page: paging.page, pageSize: paging.pageSize, now: nowIso,
      actorId: isPoolStatus ? actor.id : '', ownerId: isPoolStatus ? '' : actor.id
    });
    const items = isPoolStatus
      ? page.items.map((lead) => crmPoolItemView(lead, { actorId: actor.id, nowMs, actorStats }))
      : page.items.map((lead) => toOwnedLeadDto(lead, { nowMs, followups: [] }));
    return {
      today: crmShanghaiDate(nowMs), serverNow: nowIso,
      dialPolicy: { ...crmDialPolicy },
      limits: { capacity: CRM_POOL_LIMIT, globalCooldownDays: 3, originalClaimerDays: 7, firstFollowupHours: 24, staleFollowupDays: 7 },
      capacity: { held: actorStats.held, limit: CRM_POOL_LIMIT, remaining: Math.max(0, CRM_POOL_LIMIT - actorStats.held) },
      overdue: actorStats.overdue,
      items, total: page.total, page: page.page, pageSize: page.pageSize, hasMore: page.hasMore,
      filters: { status: paging.status, source: paging.source, search: paging.search }
    };
  }
  async function crmBuildAdminOverview(actor) {
    const nowMs = nowFn();
    const nowIso = isoFromMs(nowMs);
    const admin = isAdminActor(actor);
    const canImport = admin;
    const dept = admin ? '' : crmActorDepartment(actor);
    const directory = await crmActiveStaffDirectory();
    const selfEntry = { id: actor.id, name: actor.name, role: actor.role, department: admin ? 'admin' : dept };
    const scopedStaff = (admin ? directory : directory.filter((entry) => entry.department === dept))
      .filter((entry) => entry.id !== actor.id);
    const staffForActor = [selfEntry, ...scopedStaff];
    const ownerIds = admin ? null : [...new Set(staffForActor.map((entry) => entry.id))];
    const aggregate = await crmPoolStore.aggregate({ department: dept, ownerIds, now: nowIso, canImport });
    const activePage = await crmPoolStore.listPage({
      status: 'active', department: dept, page: 1, pageSize: 50, now: nowIso
    });
    const activeLeads = activePage.items.map((lead) => ({
      id: lead.id, name: lead.name, name_masked: lead.name_masked, phone_masked: lead.phone_masked,
      pool_status: lead.pool_status, pool_status_label: CRM_POOL_STATUS_LABELS[lead.pool_status] || lead.pool_status,
      owner_id: lead.owner_id, owner_name: lead.owner_name, department: lead.department || '',
      claimed_at: lead.claimed_at || null, next_followup_at: lead.next_followup_at || null,
      appointment_at: lead.appointment_at || null, intent_level: lead.intent_level || '',
      overdue: Boolean(overdueKindOf(lead, nowMs)), frozen_reason: lead.frozen_reason || '',
      order_count: lead.order_count || 0
    }));
    return {
      actor: crmActorDto(actor), today: crmShanghaiDate(nowMs), serverNow: nowIso,
      dialPolicy: { ...crmDialPolicy },
      limits: { capacity: CRM_POOL_LIMIT, globalCooldownDays: 3, originalClaimerDays: 7, firstFollowupHours: 24, staleFollowupDays: 7 },
      ...aggregate,
      // N6：导入批次明细仅总监（canImport）可见；经理概览彻底剪裁为空数组
      batches: canImport ? (Array.isArray(aggregate.batches) ? aggregate.batches : []) : [],
      generated_at: aggregate.generated_at || nowIso,
      staff: staffForActor.map((entry) => ({ id: entry.id, name: entry.name, department: entry.department, role: entry.role })),
      activeLeads, activeTotal: activePage.total,
      scope: { department: admin ? 'all' : dept, departmentLabel: admin ? '全馆' : departmentLabel(dept), staff_count: staffForActor.length, active_total: activePage.total }
    };
  }
  function crmBoundedDetailPaging(searchParams, name) {
    const raw = searchParams?.get ? searchParams.get(name) : null;
    if (raw === null || raw === undefined || String(raw).trim() === '') return null;
    const num = Number(raw);
    if (!Number.isInteger(num) || num < 0 || num > 100000) return null;
    return num;
  }
  const CRM_FOLLOWUP_PAGE_SIZE = 50;
  async function crmLeadDetailForActor(actor, leadId, { searchParams = null } = {}) {
    const nowMs = nowFn();
    const nowIso = isoFromMs(nowMs);
    // R3-04：详情跟进历史按页读取（followupsPage=1 起，每页固定 50 条，RPC 保持有界）；兼容旧 followupLimit/Offset
    const followupsPage = crmBoundedDetailPaging(searchParams, 'followupsPage');
    const pagedFollowups = followupsPage !== null && followupsPage >= 1;
    const followupLimit = pagedFollowups ? CRM_FOLLOWUP_PAGE_SIZE : (crmBoundedDetailPaging(searchParams, 'followupLimit') ?? CRM_FOLLOWUP_PAGE_SIZE);
    const followupOffset = pagedFollowups ? (followupsPage - 1) * CRM_FOLLOWUP_PAGE_SIZE : (crmBoundedDetailPaging(searchParams, 'followupOffset') ?? 0);
    const logLimit = crmBoundedDetailPaging(searchParams, 'logLimit') ?? 50;
    const logOffset = crmBoundedDetailPaging(searchParams, 'logOffset') ?? 0;
    const detail = await crmPoolStore.getLeadDetail({
      leadId, actorId: actor.id, now: nowIso, followupLimit, followupOffset, logLimit, logOffset
    });
    const lead = detail?.lead;
    if (!lead) throw crmPoolError('LEAD_NOT_FOUND');
    const isOwner = Boolean(lead.owner_id) && String(lead.owner_id) === String(actor.id);
    if (lead.pool_status === 'pool') {
      const actorStats = await crmActorClaimStats(actor, nowMs);
      const originalBlocked = Boolean(detail.original_claimer_blocked);
      const dto = toPoolLeadDto(lead, { nowMs, actorId: actor.id, originalClaimerBlocked: originalBlocked });
      const block = crmClaimBlockFor(lead, { originalBlocked, nowMs, held: actorStats.held, overdueBlocked: actorStats.overdueBlocked });
      return {
        lead: { ...dto, ...block },
        masked: true, followups: [], followups_total: 0, followups_has_more: false,
        logs: [], logs_total: 0, logs_has_more: false,
        dialPolicy: { ...crmDialPolicy },
        permissions: {
          is_owner: false, can_view_phone: false, can_followup: false, can_convert: false, can_manage_lead: false,
          can_claim: block.claimable, claim_block_reason: block.claim_block_reason, claim_block_message: block.claim_block_message
        }
      };
    }
    const manager = canManageCrmPoolActor(actor);
    if (manager && !isAdminActor(actor)) {
      const actorDept = crmActorDepartment(actor);
      if (!actorDept || String(lead.department || '') !== actorDept) throw crmPoolError('CROSS_DEPARTMENT');
    }
    if (!isOwner && !manager) {
      throw new StoreError('NOT_LEAD_OWNER', '无权查看他人名下客户', 403);
    }
    const dto = toOwnedLeadDto(lead, { nowMs, followups: detail.followups || [] });
    const followups = (dto.followups || []).map(toFollowupDto);
    delete dto.followups;
    const logs = Array.isArray(detail.logs) ? detail.logs : [];
    return {
      lead: dto, followups,
      followups_total: Number(detail.followups_total) || followups.length,
      followups_has_more: detail.followups_has_more === true,
      logs, logs_total: Number(detail.logs_total) || logs.length,
      logs_has_more: detail.logs_has_more === true,
      masked: false,
      dialPolicy: { ...crmDialPolicy },
      permissions: {
        is_owner: isOwner, can_view_phone: true,
        can_followup: isOwner && lead.pool_status === 'claimed',
        can_convert: (isOwner || manager) && lead.pool_status === 'claimed',
        can_manage_lead: manager && lead.pool_status === 'claimed',
        can_claim: false, claim_block_reason: '', claim_block_message: ''
      }
    };
  }
  /** N4：全部写动作只返回最小确认载荷（绝不含客户明文姓名/手机号或详情）；前端写成功后经受控 GET 详情刷新 */
  function crmWriteAck(action, leadId, extra = {}) {
    return { ok: true, action, leadId: String(leadId), ...extra };
  }
  async function crmResolveTransferTarget(actor, payload) {
    const { targetOwnerId } = validateTransferPayload(payload, actor);
    const targetId = String(targetOwnerId || '').trim();
    const directory = await crmActiveStaffDirectory();
    const entry = directory.find((item) => item.id === targetId);
    if (!entry) throw crmPoolError('TARGET_NOT_ELIGIBLE', 'toOwnerId');
    if (!isAdminActor(actor)) {
      const actorDept = crmRequireActorDepartment(actor);
      if (entry.department !== actorDept) throw crmPoolError('TARGET_OUT_OF_DEPARTMENT', 'toOwnerId');
    }
    return {
      targetOwnerId: entry.id, targetOwnerName: entry.name, targetOwnerDepartment: entry.department,
      toOwnerId: entry.id, toOwnerName: entry.name, toOwnerDepartment: entry.department
    };
  }
  function parseImportFixtureRequest(payload) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const fixture = buildSyntheticImportFixture();
    const fixtureId = String(body.fixtureId ?? body.fixture_id ?? '').trim();
    const batchId = String(body.batchId ?? body.batch_id ?? '').trim();
    const requested = fixtureId || batchId;
    if (!requested || requested !== fixture.batchId) throw crmPoolError('INVALID_FIXTURE', 'fixtureId');
    if (fixtureId && batchId && fixtureId !== batchId) throw crmPoolError('INVALID_FIXTURE', 'fixtureId');
    // 合成试点/当前版本只受理服务端受控夹具：任何客户端 rows/sourceName 一律忽略，绝不处理任意外部明文行
    return { fixture, batchId: fixture.batchId, sourceName: fixture.sourceName, rows: fixture.rows };
  }
  function crmImportBatchStatusFromBatches(batches, batchId) {
    if ((batches || []).some((batch) => batch.action === 'rollback_batch' && batch.batch_id === batchId)) return 'rolled_back';
    if ((batches || []).some((batch) => batch.action === 'import_batch' && batch.batch_id === batchId)) return 'already_imported';
    return 'new';
  }
  function crmImportReportView(report, batchStatus, tableCounts, { fingerprint = '' } = {}) {
    const counts = tableCounts && (tableCounts.leads ?? tableCounts.leadsAfter ?? tableCounts.leadsBefore) !== undefined
      ? { leads: Number(tableCounts.leads ?? tableCounts.leadsAfter ?? tableCounts.leadsBefore) || 0, orders: Number(tableCounts.orders ?? tableCounts.ordersAfter ?? tableCounts.ordersBefore) || 0 }
      : { leads: 0, orders: 0 };
    return {
      batchId: report.batchId, sourceName: report.sourceName, batchStatus,
      totalRows: report.totalRows, usedScheduleRows: report.usedScheduleRows,
      validFormatRows: report.validFormatRows, invalidFormatRows: report.invalidFormatRows,
      excluded: report.excluded, excludedTotal: report.excludedTotal,
      eligibleRows: report.eligibleRows, mergedLeadCount: report.mergedLeadCount, mergedOrderCount: report.mergedOrderCount,
      duplicatePhoneRows: report.duplicatePhoneRows,
      existingPoolLeadsSkipped: report.existingPoolLeadsSkipped, existingOrdersSkipped: report.existingOrdersSkipped,
      fingerprint,
      tableCounts: counts
    };
  }
  function crmImportCandidates(rawReport) {
    const phones = new Set();
    const orderKeys = new Set();
    for (const lead of (rawReport?.leads || [])) {
      if (lead?.phone) phones.add(String(lead.phone));
      for (const order of (lead?.orders || [])) {
        if (order?.dedupe_key) orderKeys.add(String(order.dedupe_key));
      }
    }
    return { phones: [...phones], orderKeys: [...orderKeys] };
  }
  async function crmImportPrecheck(actor, payload) {
    const { batchId, sourceName, rows } = parseImportFixtureRequest(payload);
    const rawReport = processImportRows(rows, { batchId, sourceName });
    // N7：仅按本批候选手机号/订单去重键做精准定向查询，绝不整表拉取历史订单
    const context = await crmPoolStore.importContext(crmImportCandidates(rawReport));
    const report = processImportRows(rows, {
      batchId, sourceName,
      existingLeadPhones: new Set(context.phones || []),
      existingOrderKeys: new Set(context.orderKeys || [])
    });
    const fingerprint = computeCrmImportFingerprint(rawReport);
    return crmImportReportView(report, crmImportBatchStatusFromBatches(context.batches, batchId), context.counts, { fingerprint });
  }
  async function crmImportCommit(actor, payload) {
    const { fixture, batchId, sourceName, rows } = parseImportFixtureRequest(payload);
    const rawReport = processImportRows(rows, { batchId, sourceName });
    if (!rawReport.leads.length) throw crmPoolError('EMPTY_IMPORT_BATCH');
    const context = await crmPoolStore.importContext(crmImportCandidates(rawReport));
    const status = crmImportBatchStatusFromBatches(context.batches, batchId);
    if (status === 'rolled_back') throw crmPoolError('BATCH_ROLLED_BACK');
    const fingerprint = computeCrmImportFingerprint(rawReport);
    const existingImport = (context.batches || []).find((batch) => batch.action === 'import_batch' && batch.batch_id === batchId);
    if (existingImport) {
      const storedFingerprint = String(existingImport.detail?.fingerprint || '');
      if (!storedFingerprint || storedFingerprint !== fingerprint) throw crmPoolError('BATCH_CONFLICT');
    }
    const report = processImportRows(rows, {
      batchId, sourceName,
      existingLeadPhones: new Set(context.phones || []),
      existingOrderKeys: new Set(context.orderKeys || [])
    });
    if (status === 'new' && !report.leads.length) throw crmPoolError('EMPTY_IMPORT_BATCH');
    const result = await crmPoolStore.importBatch({
      batchId, sourceName, fixtureId: fixture.batchId, fingerprint,
      leads: status === 'already_imported' ? rawReport.leads : report.leads,
      actorId: actor.id, actorName: actor.name, now: crmNowIso()
    });
    const idempotent = result.idempotent === true;
    const insertedLeads = Number(result.insertedLeads) || 0;
    const insertedOrders = Number(result.insertedOrders) || 0;
    const summary = result.summary || {};
    const batchCounts = result.batchCounts || { leads: 0, orders: 0 };
    const batchLeads = Number(batchCounts.leads) || 0;
    const batchOrders = Number(batchCounts.orders) || 0;
    const recordedLeads = Number(summary.leads) || 0;
    const recordedOrders = Number(summary.orders) || 0;
    // N3：纯事务内批次级对账——本批归属记录（batchCounts）对比批次导入记录（summary）与本次实写计数，不做全表跨快照差值
    const expectedLeads = idempotent ? recordedLeads : insertedLeads;
    const expectedOrders = idempotent ? recordedOrders : insertedOrders;
    const reconcileOk = batchLeads === expectedLeads && batchOrders === expectedOrders
      && (idempotent
        ? (insertedLeads === 0 && insertedOrders === 0)
        : (recordedLeads === insertedLeads && recordedOrders === insertedOrders));
    const before = idempotent ? { leads: batchLeads, orders: batchOrders } : { leads: 0, orders: 0 };
    const after = { leads: batchLeads, orders: batchOrders };
    const viewReport = idempotent
      ? {
          ...rawReport, batchId, sourceName,
          mergedLeadCount: recordedLeads, mergedOrderCount: recordedOrders,
          existingPoolLeadsSkipped: 0, existingOrdersSkipped: 0
        }
      : report;
    return {
      batchId, idempotent, insertedLeads, insertedOrders,
      report: crmImportReportView(viewReport, idempotent ? 'already_imported' : status, after, { fingerprint: result.fingerprint || fingerprint }),
      before,
      after,
      reconcile: {
        ok: reconcileOk, idempotent, expectedLeads, expectedOrders,
        batchCounts: { leads: batchLeads, orders: batchOrders },
        recordedCounts: { leads: recordedLeads, orders: recordedOrders }
      },
      summary, fingerprint: result.fingerprint || fingerprint
    };
  }
  async function crmImportRollback(actor, payload) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const batchId = String(body.batchId ?? body.batch_id ?? '').trim();
    if (!CRM_BATCH_ID_PATTERN.test(batchId)) throw crmPoolError('BATCH_NOT_FOUND');
    const result = await crmPoolStore.rollbackBatch({ batchId, actorId: actor.id, actorName: actor.name, now: crmNowIso() });
    const removedLeads = Number(result.removedLeads) || 0;
    const removedOrders = Number(result.removedOrders) || 0;
    const tc = result.tableCounts || {};
    const beforeLeads = Number(tc.leadsBefore) || 0;
    const beforeOrders = Number(tc.ordersBefore) || 0;
    const afterLeads = Number(tc.leadsAfter) || 0;
    const afterOrders = Number(tc.ordersAfter) || 0;
    const summary = result.summary || {};
    const reconcileOk = (beforeLeads - removedLeads === afterLeads)
      && (beforeOrders - removedOrders === afterOrders)
      && (result.idempotent === true || (removedLeads === Number(summary.leads || 0) && removedOrders === Number(summary.orders || 0)));
    return {
      batchId, idempotent: result.idempotent === true, alreadyRolledBack: result.alreadyRolledBack === true,
      removedLeads, removedOrders,
      before: { leads: beforeLeads, orders: beforeOrders },
      after: { leads: afterLeads, orders: afterOrders },
      reconcile: { ok: reconcileOk }
    };
  }
  async function crmOwnersBulkAction(actor, ownerId, action, payload, nowMs) {
    const owner = String(ownerId || '').trim();
    if (!owner || owner === 'system') throw crmPoolError('INVALID_ACTOR');
    const nowIso = isoFromMs(nowMs);
    const note = String(payload?.note ?? (action === 'transfer' ? '主管批量转交' : '离职/调岗批量回池')).trim().slice(0, 500);
    let expectedLeadIds = null;
    if (!isAdminActor(actor)) {
      const actorDept = crmRequireActorDepartment(actor);
      // 经理批量操作仅限本部门客户：先检查源归属人名下全部在库客户部门（只读分页，不越过部门隔离）
      const owned = await crmPoolStore.listPage({ status: 'claimed', ownerId: owner, pageSize: 100, now: nowIso });
      if ((owned.items || []).some((lead) => String(lead.department || '') !== actorDept)) {
        throw crmPoolError('CROSS_DEPARTMENT');
      }
      // N1：把前置检查看到的客户清单带入事务，锁后若任一客户已跨部转出/变更归属立即 403 且整批不落库
      expectedLeadIds = (owned.items || []).map((lead) => String(lead.id));
    }
    if (action === 'transfer') {
      const target = await crmResolveTransferTarget(actor, payload);
      if (target.targetOwnerId === owner) throw crmPoolError('TRANSFER_TO_SELF');
      const result = await crmPoolStore.ownerTransferAll({
        ownerId: owner, toOwnerId: target.targetOwnerId, toOwnerName: target.targetOwnerName,
        toOwnerDepartment: target.targetOwnerDepartment, actorId: actor.id, actorName: actor.name,
        note: note || '主管批量转交', now: nowIso,
        allowedDepartments: crmAllowedDepartmentsForActor(actor), expectedLeadIds
      });
      return { ...result, action: 'transfer' };
    }
    const result = await crmPoolStore.ownerReturnAll({
      ownerId: owner, actorId: actor.id, actorName: actor.name, note, now: nowIso,
      allowedDepartments: crmAllowedDepartmentsForActor(actor), expectedLeadIds
    });
    return { ...result, action: 'admin_return' };
  }
  /* --------------------------- 静态资源 --------------------------- */
  /** 业绩看板四端受保护静态资源：先会话鉴权，再按角色白名单放行，最后设置严格 CSP 与同源嵌入响应头 */
  async function servePerformanceStatic(request, response, pathname) {
    let actor;
    try {
      actor = await resolvePerformanceActor(request, response, { fresh: true });
    } catch (error) {
      if (error?.status === 401) return perfFailText(response, 401, '请先登录后再访问业绩看板');
      if (error?.status === 403) return perfFailText(response, 403, error?.message || '无权访问该页面');
      throw error;
    }
    const relative = parsePerformanceRelative(pathname);
    if (!relative) return perfFailText(response, 404, '页面不存在');
    if (!canRoleAccessPerformanceAsset(relative, actor.role)) return perfFailText(response, 403, '当前角色无权访问该页面');
    if (!performanceDir) return perfFailText(response, 404, '页面不存在');
    const rootNormalized = normalize(performanceDir);
    const file = normalize(join(performanceDir, relative));
    if (!file.startsWith(rootNormalized + '/') && file !== rootNormalized) return perfFailText(response, 404, '页面不存在');
    let content;
    try { content = await readFile(file); }
    catch { return perfFailText(response, 404, '页面不存在'); }
    response.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': PERFORMANCE_CSP,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
    });
    response.end(content);
  }

  async function serveStatic(request, response, pathname, url) {
    if (isPerformanceStaticPath(pathname)) return servePerformanceStatic(request, response, pathname);
    if (isTvPath(pathname)) return serveTvStatic(request, response, pathname);
    // 静态点文件（.env/.git 等）绝不回退 SPA 首页，统一 404
    if (pathname.split('/').some((segment) => segment === '..' || (segment.startsWith('.') && segment.length > 1))) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end('页面不存在');
    }
    if (pathname === '/report/' && config.reportDir) {
      response.writeHead(308, { Location: '../report' + (url?.search || ''), 'Cache-Control': 'no-store' });
      return response.end();
    }
    if (
      request.method === 'GET' &&
      pathname === '/report' &&
      config.reportDir &&
      wecomEnabled &&
      isWecomUserAgent(request.headers['user-agent']) &&
      url?.searchParams?.get('manual') !== '1' &&
      !url?.searchParams?.has('sso_error')
    ) {
      if (!(await hasValidReportSession(request))) {
        return startWecomOAuth(request, response);
      }
    }
    const reportFiles = {
      '/report': 'index.html',
      '/report/report.css': 'report.css', '/report/report.js': 'report.js'
    };
    if (config.reportDir && Object.hasOwn(reportFiles, pathname)) {
      const file = reportFiles[pathname];
      const content = await readFile(join(config.reportDir, file));
      const storage = config.reportUpstream?.storageOrigin;
      response.writeHead(200, {
        'Content-Type': MIME[extname(file)],
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': CSP.replace("connect-src 'self'", storage ? "connect-src 'self' " + storage : "connect-src 'self'")
          .replace("img-src 'self' data:", "img-src 'self' data: blob:; media-src 'self' blob:")
      });
      return response.end(request.method === 'HEAD' ? undefined : content);
    }
    const route = pathname.replace(/\/$/, '');
    const directorOnlyShell = route === '/manager-reports' || route.startsWith('/manager-reports/');
    const tasksShell = route === '/tasks';
    const protectedShell = route === '/performance' || route === '/social-media' || route === '/tv-control' || route === '/marketing' || route === '/crm-pool';
    // Only document navigations may receive the data-free login shell on 401.
    // Authenticated users still pass the same role checks; API and asset requests never bypass them.
    try {
      if (directorOnlyShell) {
        await resolveDirectorActor(request, response);
      } else if (tasksShell) {
        await resolveTasksActor(request, response);
      } else if (route === '/social-media') {
        await resolveSocialMediaActor(request, response);
      } else if (route === '/crm-pool') {
        await resolveCrmPoolActor(request, response, { fresh: true });
      } else if (route === '/marketing') {
        await resolveMarketingActor(request, response);
      } else if (protectedShell) {
        await resolvePerformanceActor(request, response, { fresh: true });
      } else if (/^\/(overview|assessment|students|coaches)(\/|$)/.test(route)) {
        const actor = await resolveBusinessActor(request, response);
        if (/^\/coaches(\/|$)/.test(route)) requireVenueManager(actor);
      }
    } catch (error) {
      const wantsHtml = request.method === 'GET' && (/text\/html/i.test(String(request.headers.accept || '')) || String(request.headers['sec-fetch-mode'] || '').toLowerCase() === 'navigate');
      if (!(wantsHtml && error instanceof StoreError && error.status === 401 && error.code === 'AUTH_REQUIRED')) throw error;
    }
    const indexFile = join(staticDir, 'index.html');
    const relative = pathname === '/' ? '/index.html' : pathname;
    const file = normalize(join(staticDir, relative));
    let content = null;
    let served = file;
    if (staticDir && file.startsWith(normalize(staticDir))) {
      try { content = await readFile(file); }
      catch { content = null; }
    }
    if (!content && !extname(pathname)) {
      try { content = await readFile(indexFile); served = indexFile; }
      catch { content = null; }
    }
    if (!content) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end('页面不存在');
    }
    if ((protectedShell || directorOnlyShell) && served === indexFile) {
      content = content.toString('utf8').replace('<head>', '<head><base href="/assessment/">');
    }
    const immutable = served.includes('/assets/');
    const headers = {
      'Content-Type': MIME[extname(served)] || 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': route === '/social-media'
        ? CSP
          .replace("connect-src 'self'", "connect-src 'self' http://127.0.0.1:8787")
          .replace("frame-src 'self'", "frame-src 'self' http://127.0.0.1:8787")
        : CSP,
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin'
    };
    if (route === '/social-media') {
      headers['Permissions-Policy'] = 'loopback-network=(self "http://127.0.0.1:8787"), local-network-access=(self "http://127.0.0.1:8787")';
    }
    response.writeHead(200, headers);
    response.end(content);
  }

  /* ---------------------------- 路由 ---------------------------- */
  return async function handler(request, response) {
    const url = new URL(request.url || '/', 'http://localhost');
    const path = config.localPublicMount && /^\/assessment(?:\/(?:api|assets|ops-assets|assessment-assets|performance|tasks|manager-reports|social-media|marketing|crm-pool|report|tv-control|tv|overview|assessment|students|coaches)(?:\/|$)|\/?$)/.test(url.pathname)
      ? (url.pathname.slice('/assessment'.length) || '/') : url.pathname;
    const method = request.method || 'GET';
    try {
      if (!path.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') throw new StoreError('METHOD_NOT_ALLOWED', '请求方法无效', 405);
        return await serveStatic(request, response, path, url);
      }

      if (path === '/api/health') return ok(response, { ok: true, configured: Boolean(store), ...(config.release ? { release: config.release } : {}) });

      // 最小权限全局守卫：report_only 免登会话仅允许访问白名单接口，其余一切管理接口一律 403
      const isReportOnlyAllowedApi = (
        path === '/api/auth/login' ||
        path === '/api/auth/logout' ||
        path === '/api/auth/me' ||
        path === '/api/auth/wecom/start' ||
        path === '/api/auth/wecom/callback' ||
        path === '/api/report' ||
        path.startsWith('/api/report/')
      );
      if (!isReportOnlyAllowedApi) {
        const reqCookies = parseCookies(request.headers.cookie || '');
        const isTvDeviceSnapshot = path === '/api/tv/snapshot' && Boolean(reqCookies[TV_DEVICE_COOKIE]);
        if (!isTvDeviceSnapshot && reqCookies[SESSION_COOKIE]) {
          const verified = verifySessionV2(reqCookies[SESSION_COOKIE], secret, nowFn());
          if (verified.valid && verified.payload.authScope === WECOM_AUTH_SCOPE_REPORT_ONLY) {
            throw new StoreError('FORBIDDEN', '企业微信快捷报单会话仅限访问业绩上报，请使用账号密码登录管理中枢', 403);
          }
        }
      }

      if (path === '/api/auth/login' && method === 'POST') return await handleLogin(request, response);
      if (path === '/api/auth/logout' && method === 'POST') {
        for (const cookie of String(request.headers.cookie || '').split(';')) {
          const part = cookie.trim();
          if (!part.startsWith(SESSION_COOKIE + '=')) continue;
          const token = parseCookies(part)[SESSION_COOKIE];
          if (verifySessionV2(token, secret, nowFn()).valid) await config.revocations?.revoke(token);
        }
        response.setHeader('Set-Cookie', clearAllSessionCookies(request));
        return ok(response, { ok: true });
      }
      if (path === '/api/auth/me' && method === 'GET') return await handleMe(request, response);
      if (path === '/api/auth/change-password' && method === 'POST') return await handleChangePassword(request, response);
      if (path === '/api/auth/wecom/start' && method === 'GET') {
        if (!wecomEnabled) throw new StoreError('NOT_FOUND', '接口不存在', 404);
        return startWecomOAuth(request, response);
      }
      if (path === '/api/auth/wecom/callback' && method === 'GET') {
        return await handleWecomCallback(request, response, url);
      }

      // 经理日报 & 管理动作：仅总监只读聚合（严禁接受前端角色/范围参数）
      if (path === '/api/manager-reports/overview' && method === 'GET') {
        await resolveDirectorActor(request, response);
        const dateParams = url.searchParams.getAll('date');
        if (dateParams.length > 1) throw badRequest('日期参数不能重复', 'date');
        const requestedDate = dateParams.length === 1 ? dateParams[0] : null;
        return ok(response, await requireManagerReportsUpstream().fetchOverview({ date: requestedDate }));
      }

      // Sales 28 经营参谋（仅总监；resolveDirectorActor 天然拒绝经理/教练/report_only/过期会话）
      if (path === '/api/advisor/briefs/latest' && method === 'GET') {
        const actor = await resolveDirectorActor(request, response);
        const kindParams = url.searchParams.getAll('kind');
        if (kindParams.length > 1) throw badRequest('kind 参数不能重复', 'kind');
        const kind = kindParams.length === 1 ? kindParams[0] : 'morning';
        if (!ADVISOR_BRIEF_KINDS.includes(kind)) throw badRequest('kind 仅支持 morning 或 weekly', 'kind');
        void actor;
        return ok(response, await requireAdvisorUpstream().fetchLatestBrief({ kind }));
      }
      if (path === '/api/advisor/ask' && method === 'POST') {
        const actor = await resolveDirectorActor(request, response);
        const validated = validateAskPayload(await body(request), actor);
        const factPack = await buildDirectorFactPack(validated.context);
        const result = await requireAdvisorUpstream().ask(actor, { ...validated, ttlMs: ADVISOR_LIMITS.jobTtlMs }, { factPack });
        return send(response, 202, { success: true, data: result });
      }
      const advisorJobMatch = path.match(/^\/api\/advisor\/jobs\/([^/]+)$/);
      if (advisorJobMatch && method === 'GET') {
        const actor = await resolveDirectorActor(request, response);
        const jobId = validateJobId(decodeURIComponent(advisorJobMatch[1]));
        return ok(response, await requireAdvisorUpstream().getJob(actor, jobId));
      }

      // 本机 Pull Worker 专用签名桥（无 Cookie 会话；HMAC-SHA256 短时效 + 时间窗 + 独立桥令牌）
      const advisorBridgeMatch = path.match(/^\/api\/advisor\/bridge\/(claim|complete|fail|briefs|effects)$/);
      if (advisorBridgeMatch && method === 'POST') {
        if (!advisorBridgeSecret) {
          throw new StoreError('NOT_CONFIGURED', '本机参谋桥尚未配置签名密钥', 503);
        }
        const raw = await rawBody(request);
        validateBridgeSignature({
          secret: advisorBridgeSecret,
          headers: request.headers,
          method,
          path: url.pathname,
          bodyText: raw,
          nowMs: nowFn()
        });
        const upstream = requireAdvisorUpstream();
        const bridgeAction = advisorBridgeMatch[1];
        const payload = parseBridgeJson(raw);
        if (bridgeAction === 'claim') {
          const workerId = String(payload?.workerId ?? 'local-bridge').trim().slice(0, 80) || 'local-bridge';
          return ok(response, await upstream.claimNext(workerId));
        }
        if (bridgeAction === 'complete') {
          const jobId = validateJobId(payload?.jobId);
          const workerId = String(payload?.workerId ?? 'local-bridge').trim().slice(0, 80) || 'local-bridge';
          return ok(response, await upstream.completeJob({ jobId, workerId, result: payload?.result }));
        }
        if (bridgeAction === 'fail') {
          const jobId = validateJobId(payload?.jobId);
          const workerId = String(payload?.workerId ?? 'local-bridge').trim().slice(0, 80) || 'local-bridge';
          return ok(response, await upstream.failJob({
            jobId, workerId,
            error: String(payload?.error ?? '').slice(0, 180),
            code: String(payload?.code ?? 'UPSTREAM_UNAVAILABLE').slice(0, 60)
          }));
        }
        if (bridgeAction === 'briefs') {
          const validatedBrief = validateBriefPut(payload?.brief ?? payload);
          return ok(response, await upstream.putBrief(validatedBrief));
        }
        const observation = validateEffectObservation(payload?.effect ?? payload);
        if (!observation.taskId) throw badRequest('回访对照缺少任务标识', 'taskId');
        return ok(response, await upstream.putEffect(observation));
      }

      // 业绩看板：只读同源快照，角色口径由服务端固定映射（admin=director / manager=manager），忽略前端传入的 scope/role
      if (path === '/api/performance/snapshot' && method === 'GET') {
        const actor = await resolvePerformanceActor(request, response, { fresh: true });
        return ok(response, await performanceSnapshot(actor, url));
      }

      if (['/api/report', '/api/report/revoke', '/api/report/proof', '/api/report/proof/view'].includes(path)) {
        const actor = await resolveReportActor(request, response);
        const upstream = config.reportUpstream;
        if (!upstream) throw new StoreError('REPORT_UNAVAILABLE', '业绩上报服务暂不可用', 503);
        if (path === '/api/report' && method === 'GET') return ok(response, await upstream.operate('context', actor.id));
        if (method !== 'POST') throw new StoreError('METHOD_NOT_ALLOWED', '请求方法无效', 405);
        if (request.headers['sec-fetch-site'] === 'cross-site' ||
            !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
          throw new StoreError('FORBIDDEN', '请从本站上报页面提交', 403);
        }
        const input = await body(request);
        if (path === '/api/report/proof/view') return ok(response, await upstream.readProof(actor.id, reportId(input?.id)));
        if (path === '/api/report/proof') return ok(response, await upstream.signProof(actor.id, input));
        if (path === '/api/report/revoke') return ok(response, await upstream.operate('revoke', actor.id, { id: reportId(input?.id) }));
        return ok(response, await upstream.operate('submit', actor.id, reportInput(input, actor.id)));
      }

      // 办公室实时电视大屏：一次性配对、经理口径快照、隔离测试喜报、总监设备授权管理
      if (path === '/api/tv/pair' && method === 'POST') {
        const ip = requestIp(request);
        const blocked = tvPairLimiter.checkIp(ip);
        if (blocked) throw new StoreError(blocked.code, '配对尝试过于频繁，请 10 分钟后再试', 429);
        const payload = await body(request);
        const code = validatePairCode(payload.code);
        const rawToken = generateDeviceToken();
        const tokenHash = sha256Hex(rawToken);
        const pairCodeHash = sha256Hex(code);
        let redeemed;
        try {
          redeemed = await requireTvUpstream().redeemPair({ pairCodeHash, newTokenHash: tokenHash });
        } catch (error) {
          if (error?.status === 401) tvPairLimiter.failIp(ip);
          throw error;
        }
        const cookieToken = makeTvDeviceToken({ deviceId: redeemed.id, tokenHash, secret, now: nowFn() });
        tvDeviceCache.set(redeemed.id, { tokenHash, valid: true, id: String(redeemed.id), label: String(redeemed.label || '') });
        response.setHeader('Set-Cookie', tvDeviceCookie(cookieToken, { secure: isSecureRequest(request) }));
        return ok(response, { device: { id: redeemed.id, label: redeemed.label, paired_at: redeemed.paired_at } });
      }
      if (path === '/api/tv/snapshot' && method === 'GET') {
        await resolveTvViewer(request, response);
        const afterSeq = readAfterSeq(url.searchParams);
        const initial = readInitialSnapshot(url.searchParams);
        const since = readSnapshotSince(url.searchParams);
        if (since && !initial) throw new StoreError('INVALID_INPUT', 'since 参数仅用于首次快照', 400, 'since');
        return ok(response, await requireTvUpstream().fetchSnapshot({ afterSeq, initial, since }));
      }
      if (path === '/api/tv/test-celebration' && method === 'POST') {
        const actor = await resolvePerformanceActor(request, response, { fresh: true });
        const validated = validateTestCelebrationPayload(await body(request), actor);
        return ok(response, await requireTvUpstream().emitTestEvent(validated));
      }
      if (path === '/api/tv/devices' && method === 'GET') {
        const actor = await resolvePerformanceActor(request, response, { fresh: true });
        if (!actor.isAdmin) throw new StoreError('FORBIDDEN', '只有总监可以管理电视设备授权', 403);
        return ok(response, await requireTvUpstream().manageDevices('list', {}));
      }
      if (path === '/api/tv/devices' && method === 'POST') {
        const actor = await resolvePerformanceActor(request, response, { fresh: true });
        if (!actor.isAdmin) throw new StoreError('FORBIDDEN', '只有总监可以生成电视配对码', 403);
        const payload = await body(request);
        const label = validateDeviceLabel(payload.label);
        const pairCode = generatePairCode();
        const pairCodeHash = sha256Hex(pairCode);
        const pairExpiresAt = new Date(nowFn() + (config.tvPairTtlMs ?? TV_PAIR_TTL_MS)).toISOString();
        const created = await requireTvUpstream().manageDevices('create', {
          label,
          pair_code_hash: pairCodeHash,
          pair_expires_at: pairExpiresAt,
          created_by: actor.id
        });
        return ok(response, { device: created.device, pairCode, pairExpiresAt });
      }
      const tvRevokeMatch = path.match(/^\/api\/tv\/devices\/([^/]+)\/revoke$/);
      if (tvRevokeMatch && method === 'POST') {
        const actor = await resolvePerformanceActor(request, response, { fresh: true });
        if (!actor.isAdmin) throw new StoreError('FORBIDDEN', '只有总监可以撤销电视设备授权', 403);
        const id = validateDeviceId(decodeURIComponent(tvRevokeMatch[1]));
        const revoked = await requireTvUpstream().manageDevices('revoke', { id, revoked_by: actor.id });
        tvDeviceCache.clear(id);
        return ok(response, revoked);
      }

      // 模块 4 · CRM 客户公海（员工/经理/admin 分工；硬脱敏、部门隔离、受控枚举与可信员工目录全部在服务端完成）
      if (path.startsWith('/api/crm-pool/')) {
        if (path === '/api/crm-pool/bootstrap' && method === 'GET') {
          const actor = await resolveCrmPoolActor(request, response);
          return ok(response, await crmBuildBootstrap(actor));
        }
        if (path === '/api/crm-pool/pool' && method === 'GET') {
          const actor = await resolveCrmPoolActor(request, response);
          return ok(response, await crmBuildPoolResponse(actor, url.searchParams));
        }
        if (path === '/api/crm-pool/admin/overview' && method === 'GET') {
          const actor = await resolveCrmPoolActor(request, response, { managerOnly: true });
          return ok(response, await crmBuildAdminOverview(actor));
        }
        if (path === '/api/crm-pool/admin/import/synthetic-fixture' && method === 'GET') {
          await resolveCrmPoolActor(request, response, { adminOnly: true });
          return ok(response, buildSyntheticImportFixture());
        }
        if (path === '/api/crm-pool/import/precheck' && method === 'POST') {
          const actor = await resolveCrmPoolActor(request, response, { adminOnly: true });
          return ok(response, await crmImportPrecheck(actor, await body(request)));
        }
        if (path === '/api/crm-pool/import/commit' && method === 'POST') {
          const actor = await resolveCrmPoolActor(request, response, { adminOnly: true });
          return ok(response, await crmImportCommit(actor, await body(request)));
        }
        if (path === '/api/crm-pool/import/rollback' && method === 'POST') {
          const actor = await resolveCrmPoolActor(request, response, { adminOnly: true });
          return ok(response, await crmImportRollback(actor, await body(request)));
        }
        const crmOwnerActionMatch = path.match(/^\/api\/crm-pool\/admin\/owners\/([^/]+)\/(return-all|transfer-all)$/);
        if (crmOwnerActionMatch && method === 'POST') {
          const actor = await resolveCrmPoolActor(request, response, { managerOnly: true });
          const ownerId = decodeURIComponent(crmOwnerActionMatch[1]);
          return ok(response, await crmOwnersBulkAction(
            actor, ownerId, crmOwnerActionMatch[2] === 'transfer-all' ? 'transfer' : 'admin_return',
            await body(request), nowFn()
          ));
        }
        if (path === '/api/crm-pool/admin/recycle' && method === 'POST') {
          const actor = await resolveCrmPoolActor(request, response, { managerOnly: true });
          const department = isAdminActor(actor) ? '' : crmRequireActorDepartment(actor);
          return ok(response, await crmPoolStore.recycleLeads({
            now: crmNowIso(), department, allowedDepartments: crmAllowedDepartmentsForActor(actor)
          }));
        }
        const crmLeadMatch = path.match(/^\/api\/crm-pool\/leads\/([^/]+)(?:\/(claim|followups|appointment|return|stop|convert|transfer|admin-return))?$/);
        if (crmLeadMatch) {
          const leadId = decodeURIComponent(crmLeadMatch[1]);
          const actionPath = crmLeadMatch[2] || '';
          if (!actionPath && method === 'GET') {
            const actor = await resolveCrmPoolActor(request, response);
            return ok(response, await crmLeadDetailForActor(actor, leadId, { searchParams: url.searchParams }));
          }
          if (actionPath === 'claim' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true });
            const department = crmRequireActorDepartment(actor);
            await crmPoolStore.claimLead({
              leadId, actorId: actor.id, actorName: actor.name, department, now: crmNowIso()
            });
            return ok(response, crmWriteAck('claim', leadId, { pool_status: 'claimed' }));
          }
          if (actionPath === 'followups' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true });
            const nowIso = crmNowIso();
            const payload = await body(request);
            const validated = validateFollowupPayload(payload, { nowMs: toMs(nowIso) });
            const followupId = `cpf_${randomUUID().replaceAll('-', '')}`;
            const result = await crmPoolStore.createFollowup({ id: followupId, leadId, actorId: actor.id, actorName: actor.name, ...validated, now: nowIso });
            return ok(response, crmWriteAck('followup', leadId, {
              followupId: result.followup?.id || followupId, kind: result.followup?.kind || 'followup',
              lead: { updated_at: result.lead?.updated_at || null }
            }));
          }
          if (actionPath === 'appointment' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true });
            const nowIso = crmNowIso();
            const payload = await body(request);
            const validated = validateFollowupPayload({ ...(payload && typeof payload === 'object' ? payload : {}), kind: 'appointment', result: '' }, { nowMs: toMs(nowIso) });
            const followupId = `cpf_${randomUUID().replaceAll('-', '')}`;
            const result = await crmPoolStore.createFollowup({ id: followupId, leadId, actorId: actor.id, actorName: actor.name, ...validated, now: nowIso });
            return ok(response, crmWriteAck('appointment', leadId, {
              followupId: result.followup?.id || followupId, kind: 'appointment',
              lead: { updated_at: result.lead?.updated_at || null }
            }));
          }
          if (actionPath === 'return' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true });
            const payload = await body(request);
            const reason = validateReturnReason(payload?.reason);
            await crmPoolStore.leadAction({
              action: 'return', leadId, actorId: actor.id, actorName: actor.name, payload: { reason },
              now: crmNowIso(), allowedDepartments: crmAllowedDepartmentsForActor(actor)
            });
            return ok(response, crmWriteAck('return', leadId, { pool_status: 'pool' }));
          }
          if (actionPath === 'stop' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true });
            const payload = await body(request);
            const reason = validateStopReason(payload?.reason);
            await crmPoolStore.leadAction({
              action: 'stop', leadId, actorId: actor.id, actorName: actor.name, payload: { reason },
              now: crmNowIso(), allowedDepartments: crmAllowedDepartmentsForActor(actor)
            });
            return ok(response, crmWriteAck('stop', leadId, { pool_status: 'invalid_stopped' }));
          }
          if (actionPath === 'convert' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true });
            const payload = await body(request);
            await crmLeadDetailForActor(actor, leadId);
            const note = String(payload?.note ?? '').trim().slice(0, 500);
            await crmPoolStore.leadAction({
              action: 'convert', leadId, actorId: actor.id, actorName: actor.name,
              payload: { note, supervisor: canManageCrmPoolActor(actor) }, now: crmNowIso(),
              allowedDepartments: crmAllowedDepartmentsForActor(actor)
            });
            return ok(response, crmWriteAck('convert', leadId, { pool_status: 'converted' }));
          }
          if (actionPath === 'transfer' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true, managerOnly: true });
            const payload = await body(request);
            // 先校验当前客户可见范围（经理跨部门 403），再校验可信目录内目标员工（权威账号库二次核验）
            await crmLeadDetailForActor(actor, leadId);
            const target = await crmResolveTransferTarget(actor, payload);
            const note = String(payload?.note ?? '').trim().slice(0, 500);
            await crmPoolStore.leadAction({
              action: 'transfer', leadId, actorId: actor.id, actorName: actor.name, payload: { ...target, note },
              now: crmNowIso(), allowedDepartments: crmAllowedDepartmentsForActor(actor)
            });
            return ok(response, crmWriteAck('transfer', leadId, { toOwnerId: target.targetOwnerId }));
          }
          if (actionPath === 'admin-return' && method === 'POST') {
            const actor = await resolveCrmPoolActor(request, response, { fresh: true, managerOnly: true });
            const payload = await body(request);
            await crmLeadDetailForActor(actor, leadId);
            await crmPoolStore.leadAction({
              action: 'admin_return', leadId, actorId: actor.id, actorName: actor.name,
              payload: { reason: '主管回池', note: String(payload?.note ?? '').trim().slice(0, 500) },
              now: crmNowIso(), allowedDepartments: crmAllowedDepartmentsForActor(actor)
            });
            return ok(response, crmWriteAck('admin_return', leadId, { pool_status: 'pool' }));
          }
        }
        throw new StoreError('NOT_FOUND', '接口不存在', 404);
      }

      // 营销增长中心（admin / manager / marketing；教练 403；行级切片全部在服务端完成）
      if (path.startsWith('/api/marketing/')) {
        if (path === '/api/marketing/douyin/status' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingDouyinStatus(actor));
        }
        if (path === '/api/marketing/douyin/bind/begin' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          const payload = await body(request);
          const slot = resolveDouyinSlotForActor(actor, payload);
          const bridge = requireDouyinBridge();
          const result = await bridge.loginBegin(slot);
          return ok(response, {
            slot, status: 'pending',
            qrImageDataUrl: String(result?.qrImageDataUrl || ''),
            verificationUrl: String(result?.verificationUrl || ''),
            expiresAt: result?.expiresAt || null,
            retryAfterSeconds: Number(result?.retryAfterSeconds) || 2
          });
        }
        if (path === '/api/marketing/douyin/bind/complete' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          const payload = await body(request);
          const slot = resolveDouyinSlotForActor(actor, payload);
          const bridge = requireDouyinBridge();
          const result = await bridge.loginComplete(slot);
          const status = ['pending', 'success', 'expired'].includes(result?.status) ? result.status : 'pending';
          return ok(response, { slot, status, expiresAt: result?.expiresAt || null, message: String(result?.message || '') });
        }
        if (path === '/api/marketing/douyin/favorites/sync' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingDouyinSync(actor, await body(request), nowFn()));
        }
        if (path === '/api/marketing/bootstrap' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await buildMarketingBootstrap(actor));
        }
        if (path === '/api/marketing/overview' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          const bootstrap = await buildMarketingBootstrap(actor);
          return ok(response, { actor: bootstrap.actor, config: bootstrap.config, overview: bootstrap.overview, taskCounts: bootstrap.taskCounts });
        }
        if (path === '/api/marketing/export' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          return await marketingExport(actor, url, response);
        }
        if (path === '/api/marketing/scoring-config' && method === 'GET') {
          await resolveMarketingActor(request, response);
          return ok(response, { config: await marketingStore.getScoringConfig(), meta: marketingMeta() });
        }
        if (path === '/api/marketing/scoring-config' && method === 'PATCH') {
          const actor = await resolveMarketingActor(request, response);
          requireMarketingAdmin(actor);
          const current = await marketingStore.getScoringConfig();
          const config = validateScoringConfig(await body(request), current, actor, nowFn());
          const saved = await marketingStore.setScoringConfig(config);
          return ok(response, { config: saved || config, meta: marketingMeta() });
        }
        if (path === '/api/marketing/topics' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          const [allTopics, config] = await Promise.all([marketingStore.listTopics(), marketingStore.getScoringConfig()]);
          const items = visibleTopicsForActor(actor, allTopics);
          return ok(response, { items, total: items.length, config, meta: marketingMeta() });
        }
        if (path === '/api/marketing/topics' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTopicCreate(actor, await body(request), nowFn()));
        }
        const marketingTopicShareMatch = path.match(/^\/api\/marketing\/topics\/([^/]+)\/share$/);
        if (marketingTopicShareMatch && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTopicShare(actor, decodeURIComponent(marketingTopicShareMatch[1]), await body(request), nowFn()));
        }
        const marketingTopicAiBreakdownMatch = path.match(/^\/api\/marketing\/topics\/([^/]+)\/ai-breakdown$/);
        if (marketingTopicAiBreakdownMatch && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTopicAiBreakdown(actor, decodeURIComponent(marketingTopicAiBreakdownMatch[1]), await body(request), nowFn()));
        }
        const marketingTopicTaskDraftMatch = path.match(/^\/api\/marketing\/topics\/([^/]+)\/generate-task-draft$/);
        if (marketingTopicTaskDraftMatch && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingGenerateTaskDraft(actor, decodeURIComponent(marketingTopicTaskDraftMatch[1]), await body(request), nowFn()));
        }
        const marketingTopicMatch = path.match(/^\/api\/marketing\/topics\/([^/]+)$/);
        if (marketingTopicMatch && method === 'PATCH') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTopicUpdate(actor, decodeURIComponent(marketingTopicMatch[1]), await body(request), nowFn()));
        }
        if (path === '/api/marketing/benchmarks' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, { items: sliceMarketingItems(actor, await marketingStore.listBenchmarks(), 'business_line') });
        }
        if (path === '/api/marketing/benchmarks' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingBenchmarkCreate(actor, await body(request), nowFn()));
        }
        const marketingBenchmarkMatch = path.match(/^\/api\/marketing\/benchmarks\/([^/]+)$/);
        if (marketingBenchmarkMatch && method === 'PATCH') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingBenchmarkUpdate(actor, decodeURIComponent(marketingBenchmarkMatch[1]), await body(request), nowFn()));
        }
        if (path === '/api/marketing/templates' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          const [allTemplates, allTopics] = await Promise.all([marketingStore.listTemplates(), marketingStore.listTopics()]);
          return ok(response, { items: visibleTemplatesForActor(actor, allTemplates, allTopics), meta: marketingMeta() });
        }
        if (path === '/api/marketing/templates' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTemplateCreate(actor, await body(request), nowFn()));
        }
        const marketingTemplateMatch = path.match(/^\/api\/marketing\/templates\/([^/]+)$/);
        if (marketingTemplateMatch && method === 'PATCH') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTemplateUpdate(actor, decodeURIComponent(marketingTemplateMatch[1]), await body(request), nowFn()));
        }
        if (path === '/api/marketing/knowledge' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, { items: sliceMarketingItems(actor, await marketingStore.listKnowledge(), 'business_line'), meta: marketingMeta() });
        }
        if (path === '/api/marketing/knowledge' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingKnowledgeCreate(actor, await body(request), nowFn()));
        }
        const marketingKnowledgeMatch = path.match(/^\/api\/marketing\/knowledge\/([^/]+)$/);
        if (marketingKnowledgeMatch && method === 'PATCH') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingKnowledgeUpdate(actor, decodeURIComponent(marketingKnowledgeMatch[1]), await body(request), nowFn()));
        }
        if (path === '/api/marketing/channels' && method === 'GET') {
          await resolveMarketingActor(request, response);
          return ok(response, { items: await marketingStore.listChannels() });
        }
        if (path === '/api/marketing/channels' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingChannelCreate(actor, await body(request)));
        }
        const marketingChannelMatch = path.match(/^\/api\/marketing\/channels\/([^/]+)$/);
        if (marketingChannelMatch && method === 'PATCH') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingChannelUpdate(actor, marketingChannelMatch[1], await body(request)));
        }
        if (path === '/api/marketing/comments' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          const targetType = String(url.searchParams.get('target_type') || '').trim();
          const targetId = String(url.searchParams.get('target_id') || '').trim();
          if (targetId) {
            if (!COMMENT_TARGET_TYPES.includes(targetType)) throw badRequest('点评对象类型无效', 'target_type');
            await findMarketingCommentTarget(actor, targetType, targetId);
          }
          const [comments, allTopics, allTemplates, allTasks, allBenchmarks] = await Promise.all([
            marketingStore.listComments({ targetType, targetId }),
            marketingStore.listTopics(), marketingStore.listTemplates(), marketingStore.listTasks(), marketingStore.listBenchmarks()
          ]);
          const lookups = marketingLookups(allTopics, allTemplates, [], allTasks, allBenchmarks);
          return ok(response, { items: await visibleMarketingComments(actor, comments, lookups) });
        }
        if (path === '/api/marketing/comments' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingCommentCreate(actor, await body(request)));
        }
        if (path === '/api/marketing/tasks' && method === 'GET') {
          const actor = await resolveMarketingActor(request, response);
          const items = await visibleMarketingTasks(actor);
          return ok(response, { items, counts: taskCounts(items), actor: marketingActorDto(actor) });
        }
        if (path === '/api/marketing/tasks' && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTaskCreate(actor, await body(request), nowFn()));
        }
        const marketingTaskPatchMatch = path.match(/^\/api\/marketing\/tasks\/([^/]+)$/);
        if (marketingTaskPatchMatch && method === 'PATCH') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTaskUpdate(actor, decodeURIComponent(marketingTaskPatchMatch[1]), await body(request), nowFn()));
        }
        const marketingTaskSubmitMatch = path.match(/^\/api\/marketing\/tasks\/([^/]+)\/submit$/);
        if (marketingTaskSubmitMatch && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTaskSubmit(actor, decodeURIComponent(marketingTaskSubmitMatch[1]), await body(request), nowFn()));
        }
        const marketingTaskReviewMatch = path.match(/^\/api\/marketing\/tasks\/([^/]+)\/review$/);
        if (marketingTaskReviewMatch && method === 'POST') {
          const actor = await resolveMarketingActor(request, response);
          return ok(response, await marketingTaskReview(actor, decodeURIComponent(marketingTaskReviewMatch[1]), await body(request), nowFn()));
        }
        throw new StoreError('NOT_FOUND', '接口不存在', 404);
      }

      // 任务盯办 · 会议纪要与白板配图（总监/经理/白名单市场部；教练与其余市场部一律 403）
      if (path === '/api/tasks/meetings' && method === 'GET') {
        const actor = await resolveTasksActor(request, response);
        const upstream = requireTasksUpstream();
        if (isAdminActor(actor)) {
          const filter = validateMeetingFilter(url.searchParams.get('filter'));
          const data = await upstream.directorMeetingsList(filter);
          return ok(response, { role: 'admin', ...data });
        }
        const limit = validateMeetingLimit(url.searchParams.get('limit'));
        const data = await upstream.managerMeetingsList(actor, limit);
        return ok(response, { role: 'manager', ...data });
      }
      const meetingAssetMatch = path.match(/^\/api\/tasks\/meetings\/([^/]+)\/assets\/([^/]+)$/);
      if (meetingAssetMatch && method === 'GET') {
        const actor = await resolveTasksActor(request, response);
        const noteId = validateMeetingNoteId(decodeURIComponent(meetingAssetMatch[1]));
        const assetId = validateMeetingAssetId(decodeURIComponent(meetingAssetMatch[2]));
        const upstream = requireTasksUpstream();
        const asset = isAdminActor(actor)
          ? await upstream.directorMeetingAsset(noteId, assetId)
          : await upstream.managerMeetingAsset(noteId, assetId);
        return writeMeetingAsset(response, asset);
      }
      const meetingDetailMatch = path.match(/^\/api\/tasks\/meetings\/([^/]+)$/);
      if (meetingDetailMatch && method === 'GET') {
        const actor = await resolveTasksActor(request, response);
        const noteId = validateMeetingNoteId(decodeURIComponent(meetingDetailMatch[1]));
        const upstream = requireTasksUpstream();
        if (isAdminActor(actor)) {
          const data = await upstream.directorMeetingDetail(noteId);
          return ok(response, { role: 'admin', meeting: data });
        }
        const data = await upstream.managerMeetingDetail(noteId, actor);
        return ok(response, { role: 'manager', meeting: data });
      }
      if (meetingDetailMatch && method === 'PATCH') {
        const actor = await resolveTasksActor(request, response);
        if (!isAdminActor(actor)) throw new StoreError('FORBIDDEN', '只有总监可以切换会议公开范围', 403);
        const validated = validateMeetingVisibilityPayload(decodeURIComponent(meetingDetailMatch[1]), await body(request));
        const data = await requireTasksUpstream().directorMeetingMutate(validated.action, validated.payload);
        return ok(response, data);
      }

      // 任务盯办：全部强制会话鉴权，教练与未授权市场部一律 403，经理严格以服务端 actor.id 为准
      if (path === '/api/tasks' && method === 'GET') {
        const actor = await resolveTasksActor(request, response);
        return ok(response, await requireTasksUpstream().listForActor(actor));
      }
      if (path === '/api/tasks' && method === 'POST') {
        const actor = await resolveTasksActor(request, response);
        if (!actor.isAdmin) throw new StoreError('FORBIDDEN', '只有总监可以新建任务', 403);
        const validated = validateCreateTaskPayload(await body(request), actor);
        return ok(response, await requireTasksUpstream().mutateDirector('create', validated));
      }
      const taskSubmitMatch = path.match(/^\/api\/tasks\/([^/]+)\/submit$/);
      if (taskSubmitMatch && method === 'POST') {
        const actor = await resolveTasksActor(request, response);
        if (actor.isAdmin) {
          throw new StoreError('FORBIDDEN', '总监请直接使用「确认关闭」或「直接关闭」操作任务', 403);
        }
        const taskId = validateTaskId(decodeURIComponent(taskSubmitMatch[1]));
        const validated = validateManagerSubmitPayload(await body(request));
        return ok(response, await requireTasksUpstream().submitManager(taskId, actor, validated));
      }
      const taskReviewMatch = path.match(/^\/api\/tasks\/([^/]+)\/review$/);
      if (taskReviewMatch && method === 'POST') {
        const actor = await resolveTasksActor(request, response);
        if (!actor.isAdmin) throw new StoreError('FORBIDDEN', '只有总监可以验收任务', 403);
        const taskId = validateTaskId(decodeURIComponent(taskReviewMatch[1]));
        const validated = validateReviewTaskPayload(await body(request));
        return ok(response, await requireTasksUpstream().mutateDirector('review', { id: taskId, ...validated }));
      }
      const taskPatchMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskPatchMatch && method === 'PATCH') {
        const actor = await resolveTasksActor(request, response);
        if (!actor.isAdmin) throw new StoreError('FORBIDDEN', '只有总监可以编辑或调度任务', 403);
        const { action, payload: mutatePayload } = validateDirectorPatchPayload(decodeURIComponent(taskPatchMatch[1]), await body(request));
        return ok(response, await requireTasksUpstream().mutateDirector(action, mutatePayload));
      }

      if (path === '/api/hub/overview' && method === 'GET') return ok(response, await hubOverview(await resolveBusinessActor(request, response)));
      if (path === '/api/hub/students' && method === 'GET') return ok(response, await hubStudents(await resolveBusinessActor(request, response), url));
      if (path === '/api/hub/students/profile-roster' && method === 'GET') return ok(response, await hubProfileRoster(await resolveBusinessActor(request, response), url));
      if (path === '/api/hub/students/batch-profile' && method === 'POST') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await hubBatchUpdateStudentProfiles(actor, await body(request)));
      }
      const studentMatch = path.match(/^\/api\/hub\/students\/([^/]+)$/);
      if (studentMatch && method === 'GET') return ok(response, await hubStudentDetail(await resolveBusinessActor(request, response), decodeURIComponent(studentMatch[1])));
      if (studentMatch && method === 'PATCH') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await hubUpdateStudentProfile(actor, decodeURIComponent(studentMatch[1]), await body(request)));
      }

      if (path === '/api/hub/admin/coaches' && method === 'GET') return ok(response, await adminCoaches(await resolveBusinessActor(request, response)));
      const resetMatch = path.match(/^\/api\/hub\/admin\/coaches\/([^/]+)\/reset-password$/);
      if (resetMatch && method === 'POST') return ok(response, await adminResetPassword(await resolveBusinessActor(request, response, { fresh: true }), decodeURIComponent(resetMatch[1])));
      const toggleMatch = path.match(/^\/api\/hub\/admin\/coaches\/([^/]+)\/toggle-web-access$/);
      if (toggleMatch && method === 'POST') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await adminToggleAccess(actor, decodeURIComponent(toggleMatch[1]), await body(request)));
      }

      if (path === '/api/assessment/bootstrap' && method === 'GET') return ok(response, await bootstrap(await resolveBusinessActor(request, response)));
      if (path === '/api/assessment/batches' && method === 'POST') return ok(response, await createBatch(await resolveBusinessActor(request, response, { fresh: true }), await body(request)));
      const batchMatch = path.match(/^\/api\/assessment\/batches\/([^/]+)$/);
      if (batchMatch && method === 'GET') return ok(response, await loadBatchDetail(await resolveBusinessActor(request, response), decodeURIComponent(batchMatch[1])));
      if (batchMatch && method === 'DELETE') return ok(response, await deleteBatch(await resolveBusinessActor(request, response, { fresh: true }), decodeURIComponent(batchMatch[1])));

      const syncMatch = path.match(/^\/api\/assessment\/batches\/([^/]+)\/sync(\/status)?$/);
      if (syncMatch && method === 'POST') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        const batchId = decodeURIComponent(syncMatch[1]);
        const payload = await body(request);
        const s = requireStore();
        if (!s.submitSync || !s.syncStatus) throw new StoreError('SYNC_UNAVAILABLE', '当前环境尚未连接测评同步服务', 503);
        return ok(response, syncMatch[2]
          ? await s.syncStatus(actor, batchId, payload.jobIds)
          : await s.submitSync(actor, batchId, payload.studentIds));
      }

      const entryMatch = path.match(/^\/api\/assessment\/batches\/([^/]+)\/entries$/);
      if (entryMatch && method === 'POST') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await saveEntry(actor, decodeURIComponent(entryMatch[1]), await body(request)));
      }
      const entryDeleteMatch = path.match(/^\/api\/assessment\/batches\/([^/]+)\/entries\/([^/]+)$/);
      if (entryDeleteMatch && method === 'DELETE') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await deleteEntry(actor, decodeURIComponent(entryDeleteMatch[1]), decodeURIComponent(entryDeleteMatch[2])));
      }
      const previewMatch = path.match(/^\/api\/assessment\/batches\/([^/]+)\/preview-sheet$/);
      if (previewMatch && method === 'POST') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await previewSheet(actor, decodeURIComponent(previewMatch[1]), await body(request)));
      }
      const batchUploadMatch = path.match(/^\/api\/assessment\/batches\/([^/]+)\/entries-batch$/);
      if (batchUploadMatch && method === 'POST') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await saveEntriesBatch(actor, decodeURIComponent(batchUploadMatch[1]), await body(request)));
      }
      const profileBatchMatch = path.match(/^\/api\/assessment\/batches\/([^/]+)\/profile-batch$/);
      if (profileBatchMatch && method === 'POST') {
        const actor = await resolveBusinessActor(request, response, { fresh: true });
        return ok(response, await saveProfilesBatch(actor, decodeURIComponent(profileBatchMatch[1]), await body(request)));
      }

      throw new StoreError('NOT_FOUND', '接口不存在', 404);
    } catch (error) {
      if (error?.code === 'ENOENT') return send(response, 404, { success: false, code: 'NOT_FOUND', message: '页面不存在' });
      return fail(response, error);
    }
  };
}

export { studentLevelOptions };
