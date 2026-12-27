import { normalizePhone } from './auth-core.mjs';

/**
 * RBAC 行级数据切片（服务端与网关必须使用同一套判定口径）。
 * 前端隐藏菜单只是体验优化，真正拦截永远发生在 server.mjs 与 gateway/index.js。
 */

/** 判定学员是否归属于指定教练（兼容单字段 coachId 与多教练数组 coachIds） */
export function isStudentOwnedByCoach(student, coachId) {
  if (!student || !coachId) return false;
  if (String(student.coachId || '') === String(coachId)) return true;
  if (Array.isArray(student.coachIds) && student.coachIds.map(String).includes(String(coachId))) return true;
  return false;
}

export function isStudentOwnedByAnyCoach(student, coachIds) {
  const list = Array.isArray(coachIds) ? coachIds : [];
  return list.some((coachId) => isStudentOwnedByCoach(student, coachId));
}

/** 当前教练名下学员 id 集合 */
export function ownedStudentIdSet(students, coachId) {
  return new Set((students || []).filter((student) => isStudentOwnedByCoach(student, coachId)).map((student) => String(student.id)));
}

export function isAdminActor(actor) {
  return Boolean(actor) && (actor.isAdmin === true || actor.role === 'admin');
}

export function isManagerActor(actor) {
  return Boolean(actor) && !isAdminActor(actor) && (actor.role === 'manager' || actor.isManager === true);
}

/** 是否具备全馆业务管理视角（馆长/总监 与 经理 均拥有全馆体测/学员/教练团队业务权限） */
export function isVenueManagerActor(actor) {
  return isAdminActor(actor) || isManagerActor(actor);
}

export function isMarketingActor(actor) {
  return Boolean(actor) && !isAdminActor(actor) && !isManagerActor(actor) && actor.role === 'marketing';
}

/** 业务部门：会籍 huiji / 泳训 yongxun / 通用 general */
export const DEPARTMENTS = Object.freeze(['huiji', 'yongxun', 'general']);
export const DEPARTMENT_LABELS = Object.freeze({ huiji: '会籍部', yongxun: '泳训部', general: '通用' });

/** 归一化部门值（兼容中文与大小写别名）；无法识别时返回 'general' */
export function normalizeDepartment(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (['huiji', '会籍', '会籍部', 'hj'].includes(text)) return 'huiji';
  if (['yongxun', '泳训', '泳训部', 'yx'].includes(text)) return 'yongxun';
  return 'general';
}

export function departmentLabel(value) {
  return DEPARTMENT_LABELS[normalizeDepartment(value)] || DEPARTMENT_LABELS.general;
}

/**
 * 解析经理部门映射配置（WEB_MANAGER_DEPARTMENTS）：
 * 支持 "phone=huiji,phone2=yongxun" 数组/字符串，或 { phone: 'huiji' } 对象。
 * 映射只来自部署环境配置，绝不在代码里硬编码具体人员或手机号。
 */
export function parseManagerDepartments(raw) {
  const entries = new Map();
  const put = (key, value) => {
    const phone = normalizePhone(key);
    if (!phone || !/^\d{6,15}$/.test(phone)) return;
    entries.set(phone, normalizeDepartment(value));
  };
  if (raw instanceof Map) {
    for (const [key, value] of raw) put(key, value);
    return entries;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const text = String(item ?? '').trim();
      const index = text.search(/[=:]/);
      if (index > 0) put(text.slice(0, index), text.slice(index + 1));
    }
    return entries;
  }
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) put(key, value);
    return entries;
  }
  for (const part of String(raw ?? '').split(',')) {
    const text = part.trim();
    const index = text.search(/[=:]/);
    if (index > 0) put(text.slice(0, index), text.slice(index + 1));
  }
  return entries;
}

/** 解析经理所属部门：未配置时默认 general（仅可见通用内容） */
export function resolveManagerDepartment(phone, managerDepartments = null) {
  const normalized = normalizePhone(phone);
  if (!normalized) return 'general';
  let entries = managerDepartments;
  if (!(entries instanceof Map)) entries = parseManagerDepartments(entries);
  return entries.get(normalized) || 'general';
}

/**
 * 网页端角色判定（与微信小程序 users 文档彻底解耦）：
 * 1. 命中 WEB_ADMIN_PHONES → 'admin'
 * 2. 否则若命中 WEB_MANAGER_PHONES 或 auth.webRole === 'manager' 或 user.role === 'manager' → 'manager'
 *    （即使 CloudBase users 文档里 isAdmin === true 也不提升为 admin，避免改动小程序身份）
 * 3. 否则若命中 WEB_MARKETING_PHONES 或 webRole/role === 'marketing' → 'marketing'
 * 4. 否则按原逻辑：user.isAdmin === true || user.role === 'admin' → 'admin'，其余 → 'coach'
 */
export function resolveWebRole({ user = null, auth = null, adminPhones = null, managerPhones = null, marketingPhones = null } = {}) {
  const phone = normalizePhone(user?.phone || auth?.phone || '');
  const toSet = (value, transform) => value instanceof Set
    ? value
    : new Set((Array.isArray(value) ? value : []).map(transform).filter(Boolean));
  const adminSet = toSet(adminPhones, normalizePhone);
  const managerSet = toSet(managerPhones, normalizePhone);
  const marketingSet = toSet(marketingPhones, normalizePhone);

  if (phone && adminSet.has(phone)) return 'admin';
  const webRole = String(auth?.webRole || user?.webRole || '').trim().toLowerCase();
  if ((phone && managerSet.has(phone)) || webRole === 'manager' || user?.role === 'manager') {
    return 'manager';
  }
  if ((phone && marketingSet.has(phone)) || webRole === 'marketing' || user?.role === 'marketing') {
    return 'marketing';
  }
  if (user?.isAdmin === true || user?.role === 'admin') return 'admin';
  return 'coach';
}

/** 归一化业务角色：admin / manager / marketing / coach */
export function normalizeActorRole(actor) {
  if (isAdminActor(actor)) return 'admin';
  if (isManagerActor(actor)) return 'manager';
  if (isMarketingActor(actor)) return 'marketing';
  return 'coach';
}

/** 营销增长中心：总监、经理、市场部同事可用；教练一律 403 */
export function canUseMarketingCenter(actor) {
  return Boolean(actor) && (isAdminActor(actor) || isManagerActor(actor) || isMarketingActor(actor));
}

/** 麦田发布台（/social-media）：为营销闭环允许市场部同事访问；教练仍 403 */
export function canAccessSocialMediaConsole(actor) {
  return canUseMarketingCenter(actor);
}

/** 是否可编辑营销公共库（选题/对标/模板/知识/宣传任务/渠道码）：总监与市场部同事 */
export function canEditMarketingLibrary(actor) {
  return Boolean(actor) && (isAdminActor(actor) || isMarketingActor(actor));
}

/** 非教练类一线业务账号（会籍顾问/销售/前台等）：在能力层与体测教练区分，避免误挂体测入口 */
export function isNonCoachStaffActor(actor) {
  const markers = [actor?.accountRole, actor?.rawRole, actor?.webRole]
    .map((value) => String(value ?? '').trim().toLowerCase())
    .filter(Boolean);
  return markers.some((value) => ['sales', 'advisor', 'adviser', 'staff', 'consultant', 'frontdesk', 'front_desk', '会籍', '顾问', '销售'].includes(value));
}

/**
 * 客户公海访问能力（与体测能力解耦）：馆长、经理、一线员工（教练/会籍顾问/销售等）可用；市场部不可用。
 * 经理的行级部门隔离由 CRM BFF 按 WEB_MANAGER_DEPARTMENTS 二次强制。
 */
export function canAccessCrmPool(actor) {
  if (!actor) return false;
  if (isAdminActor(actor) || isManagerActor(actor)) return true;
  return actor.role === 'coach';
}

/**
 * 体测业务能力：馆长、经理与体测教练可用；会籍顾问/销售等非教练一线账号不可见体测入口（不依赖前端隐藏）。
 */
export function canAccessAssessment(actor) {
  if (!actor) return false;
  if (isAdminActor(actor) || isManagerActor(actor)) return true;
  if (actor.role !== 'coach') return false;
  return !isNonCoachStaffActor(actor);
}

/** 业绩上报能力（与体测能力解耦）：馆长、经理与全部教练口径一线账号（含顾问/销售/前台等非教练员工）可用 */
export function canAccessReport(actor) {
  if (!actor) return false;
  if (isAdminActor(actor) || isManagerActor(actor)) return true;
  return actor.role === 'coach';
}

/** 业务模块（体测总览 / 体测中心 / 学员名册）允许馆长、经理与体测教练使用（教练严格行级隔离） */
export function canUseBusinessModules(actor) {
  return canAccessAssessment(actor);
}

/** 教练团队模块允许馆长与经理使用（但经理禁止操作馆长账号） */
export function canManageCoaches(actor) {
  return isVenueManagerActor(actor);
}

/** 业绩看板与社媒管理只允许馆长（总监口径）与经理（经理口径），教练一律 403 */
export function canUsePerformanceBoard(actor) {
  return isAdminActor(actor) || isManagerActor(actor);
}

/**
 * 解析任务盯办白名单手机号（WEB_TASKS_VIEWER_PHONES）：
 * 仅用于在既有 marketing 角色中额外放行指定市场部负责人（如冉梦婷）查看团队会议纪要并提交指派给本人的任务；
 * 绝不对全部 marketing 角色放开，代码中不硬编码任何手机号，仅来自部署环境变量。
 */
export function parseTasksViewerPhones(raw) {
  const phones = new Set();
  const items = raw instanceof Set ? [...raw] : (Array.isArray(raw) ? raw : String(raw ?? '').split(','));
  for (const item of items) {
    const phone = normalizePhone(item);
    if (phone && /^\d{6,15}$/.test(phone)) phones.add(phone);
  }
  return phones;
}

/**
 * 是否具备任务盯办与团队会议纪要访问权：
 * - 总监（admin）与两位经理（manager）沿用既有权限；
 * - 仅当 marketing 账号手机号命中 WEB_TASKS_VIEWER_PHONES 白名单时才放行（未配置时失败关闭）；
 * - coach / 顾问 / 未命中白名单的 marketing 一律拒绝。
 */
export function isTasksViewerActor(actor, viewerPhones = null) {
  if (!actor) return false;
  if (isAdminActor(actor) || isManagerActor(actor)) return true;
  if (!isMarketingActor(actor)) return false;
  const allowed = viewerPhones instanceof Set ? viewerPhones : parseTasksViewerPhones(viewerPhones);
  if (!allowed.size) return false;
  const phone = normalizePhone(actor.phone || '');
  return Boolean(phone && allowed.has(phone));
}

/** 任务盯办（含会议纪要与配图）访问能力：总监 + 经理 + 白名单市场部负责人 */
export function canAccessTasks(actor, viewerPhones = null) {
  return isTasksViewerActor(actor, viewerPhones);
}

/**
 * 白名单市场部负责人在任务/会议 RPC 中使用的受控责任人档案 ID：
 * 与 sql/20261227_tasks_meeting_notes.sql 在 assessment_private.task_assignees 种子的市场部负责人行一致，
 * 避免依赖 CloudBase 用户 ID 命名；仅对已通过 WEB_TASKS_VIEWER_PHONES 鉴权的 marketing 账号生效。
 */
export const TASKS_MARKETING_VIEWER_ID = 'marketing_ranmengting';

/** 解析任务/会议 RPC 的 p_actor_id：白名单市场部负责人映射到受控责任人档案，其余角色沿用登录账号 ID */
export function resolveTaskActorId(actor) {
  if (isMarketingActor(actor)) return TASKS_MARKETING_VIEWER_ID;
  return String(actor?.id ?? '');
}

/** 经理与市场部同事使用初始密码时必须先改密（强制首改），馆长/教练保持原有体验 */
export function mustChangePasswordBeforeUse(actor) {
  return (isManagerActor(actor) || isMarketingActor(actor)) && actor?.isDefaultPassword === true;
}

/** 判定角色是否可见某体测批次（馆长与经理恒可见，普通教练按归属过滤） */
export function canActorViewBatch(actor, batch, actorStudentIdSet) {
  if (!actor || !batch) return false;
  if (isVenueManagerActor(actor)) return true;
  if (String(batch.ownerCoachId || '') === String(actor.id)) return true;
  const owned = actorStudentIdSet instanceof Set ? actorStudentIdSet : new Set(actorStudentIdSet || []);
  if (batch.scope?.type === 'all') {
    return (batch.studentIds || []).some((id) => owned.has(String(id)));
  }
  if (batch.scope?.type === 'coaches' && Array.isArray(batch.scope.coachIds) && batch.scope.coachIds.map(String).includes(String(actor.id))) {
    return true;
  }
  return (batch.studentIds || []).some((id) => owned.has(String(id)));
}

/** 服务端对批次详情做行级数据切片（严禁在前端做假过滤） */
export function sliceBatchForActor({ actor, batch, studentRows, entries }) {
  if (isVenueManagerActor(actor)) {
    return { studentIds: batch.studentIds || [], studentRows, entries, includeCoachBreakdown: true };
  }
  const ownedRows = (studentRows || []).filter((student) => isStudentOwnedByCoach(student, actor.id));
  const ownedSet = new Set(ownedRows.map((student) => String(student.id)));
  const slicedStudentIds = (batch.studentIds || []).filter((id) => ownedSet.has(String(id)));
  const slicedEntries = (entries || []).filter((entry) => ownedSet.has(String(entry.studentId)));
  return { studentIds: slicedStudentIds, studentRows: ownedRows, entries: slicedEntries, includeCoachBreakdown: false };
}

/** 写操作前的归属断言：馆长与经理放行，教练只能操作本人名下学员 */
export function assertStudentOwnedByActor(student, actor) {
  if (isVenueManagerActor(actor)) return true;
  if (!isStudentOwnedByCoach(student, actor?.id)) {
    throw Object.assign(new Error('只能操作本人名下学员的体测记录'), { code: 'FORBIDDEN', status: 403, field: 'studentId' });
  }
  return true;
}
