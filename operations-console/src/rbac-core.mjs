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

/**
 * 网页端角色判定（与微信小程序 users 文档彻底解耦）：
 * 1. 命中 WEB_ADMIN_PHONES → 'admin'
 * 2. 否则若命中 WEB_MANAGER_PHONES 或 auth.webRole === 'manager' 或 user.role === 'manager' → 'manager'
 *    （即使 CloudBase users 文档里 isAdmin === true 也不提升为 admin，避免改动小程序身份）
 * 3. 否则按原逻辑：user.isAdmin === true || user.role === 'admin' → 'admin'，其余 → 'coach'
 */
export function resolveWebRole({ user = null, auth = null, adminPhones = null, managerPhones = null } = {}) {
  const phone = normalizePhone(user?.phone || auth?.phone || '');
  const adminSet = adminPhones instanceof Set
    ? adminPhones
    : new Set((Array.isArray(adminPhones) ? adminPhones : []).map(normalizePhone).filter(Boolean));
  const managerSet = managerPhones instanceof Set
    ? managerPhones
    : new Set((Array.isArray(managerPhones) ? managerPhones : []).map(normalizePhone).filter(Boolean));

  if (phone && adminSet.has(phone)) return 'admin';
  const authWebRole = String(auth?.webRole || user?.webRole || '').trim().toLowerCase();
  if ((phone && managerSet.has(phone)) || authWebRole === 'manager' || user?.role === 'manager') {
    return 'manager';
  }
  if (user?.isAdmin === true || user?.role === 'admin') return 'admin';
  return 'coach';
}

/** 归一化业务角色：admin / manager / coach */
export function normalizeActorRole(actor) {
  if (isAdminActor(actor)) return 'admin';
  if (isManagerActor(actor)) return 'manager';
  return 'coach';
}

/** 业务模块（体测总览 / 体测中心 / 学员名册）允许馆长、经理与教练使用（教练严格行级隔离） */
export function canUseBusinessModules(actor) {
  return Boolean(actor) && (isAdminActor(actor) || isManagerActor(actor) || actor.role === 'coach');
}

/** 教练团队模块允许馆长与经理使用（但经理禁止操作馆长账号） */
export function canManageCoaches(actor) {
  return isVenueManagerActor(actor);
}

/** 业绩看板与社媒管理只允许馆长（总监口径）与经理（经理口径），教练一律 403 */
export function canUsePerformanceBoard(actor) {
  return isAdminActor(actor) || isManagerActor(actor);
}

/** 经理使用初始密码时必须先改密（强制首改），馆长/教练保持原有体验 */
export function mustChangePasswordBeforeUse(actor) {
  return isManagerActor(actor) && actor?.isDefaultPassword === true;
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
