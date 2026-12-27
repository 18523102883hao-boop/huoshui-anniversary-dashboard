import { createRequire } from 'node:module';
import { StoreError, entryId, newBatchId, newEntryAttemptNo } from './store-utils.mjs';

// @cloudbase/node-sdk 只在“直连 CloudBase 模式”下才需要；
// 生产走 HMAC 网关时不需要任何第三方依赖，因此这里延迟加载，避免部署机无 npm 依赖时启动失败。
const require = createRequire(import.meta.url);
import { isStudentOwnedByCoach, isStudentOwnedByAnyCoach, isAdminActor, isManagerActor, isVenueManagerActor, canActorViewBatch } from './rbac-core.mjs';
import { maskPhone, normalizePhone, isValidPhone } from './auth-core.mjs';

/**
 * 本地直连 CloudBase 模式（未配置网关时使用），与 gateway/index.js 保持同一套动作语义。
 * 生产环境推荐走 HMAC 网关：CVM 不持有 CloudBase SecretKey。
 */
const BATCHES = 'assessment_web_batches';
const ENTRIES = 'assessment_web_entries';
const AUTH = 'web_console_auth';
const STUDENTS = 'students';
const USERS = 'users';
const IDENTITY_FIELDS = ['_openid', 'openId', 'openid'];
const MEMBER_ROLES = ['coach', 'manager', 'admin'];
const MAX_PAGE = 500;
const MAX_BATCH_ENTRIES = 50;

export { StoreError, entryId, newBatchId, newEntryAttemptNo };

export function createCloudbaseStore(config = {}) {
  const env = String(config.env || '').trim();
  const secretId = String(config.secretId || '').trim();
  const secretKey = String(config.secretKey || '').trim();
  const sessionToken = String(config.sessionToken || '').trim();
  const includeTestData = config.includeTestData === true;
  if (!env || !secretId || !secretKey) throw new StoreError('NOT_CONFIGURED', 'CloudBase 凭据未配置', 503);
  let cloudbase;
  try { cloudbase = require('@cloudbase/node-sdk'); }
  catch { throw new StoreError('NOT_CONFIGURED', '直连模式缺少 @cloudbase/node-sdk，请改用体测网关模式', 503); }
  const app = cloudbase.init({ env, secretId, secretKey, ...(sessionToken ? { sessionToken } : {}) });
  const db = app.database();
  const _ = db.command;
  let collectionsReady = null;

  async function ensureCollections() {
    if (!collectionsReady) {
      collectionsReady = (async () => {
        for (const name of [BATCHES, ENTRIES, AUTH]) {
          try { await db.createCollection(name); } catch (error) { if (!isAlreadyExists(error)) throw error; }
        }
      })();
      collectionsReady.catch(() => { collectionsReady = null; });
    }
    return collectionsReady;
  }
  function docOf(result) {
    const data = result?.data;
    if (Array.isArray(data)) return data[0] || null;
    return data || null;
  }

  /* ---------------------------- 员工与账号 ---------------------------- */
  async function scanMemberUsers() {
    const rows = [];
    let lastId = '';
    for (let page = 0; page < 60; page += 1) {
      const where = { role: _.in(MEMBER_ROLES) };
      if (lastId) where._id = _.gt(lastId);
      let result;
      try {
        result = await db.collection(USERS).where(where)
          .field({ _id: true, name: true, phone: true, role: true, isAdmin: true, isTestData: true })
          .orderBy('_id', 'asc').limit(MAX_PAGE).get();
      } catch (error) { if (isNotFound(error)) break; throw error; }
      const data = result.data || [];
      for (const row of data) {
        if (!row?._id || row.isTestData === true) continue;
        rows.push(row);
      }
      if (data.length < MAX_PAGE) break;
      lastId = data[data.length - 1]._id;
    }
    return rows;
  }
  function toMember(row) {
    const role = isAdminActor({ role: row.role, isAdmin: row.isAdmin === true })
      ? 'admin'
      : (isManagerActor({ role: row.role, isAdmin: false }) ? 'manager' : 'coach');
    return { id: String(row._id), name: String(row.name || '').trim() || '未命名教练', role, isAdmin: role === 'admin', isManager: role === 'manager', phone: normalizePhone(row.phone) };
  }
  async function listMemberUsers() {
    const rows = await scanMemberUsers();
    return rows.map(toMember).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }
  async function getAuthRecord(userId) {
    try { return docOf(await db.collection(AUTH).doc(String(userId)).get()); }
    catch (error) { if (isNotFound(error)) return null; throw error; }
  }
  async function lookupByPhone(phone) {
    const normalized = normalizePhone(phone);
    if (!isValidPhone(normalized)) return { user: null, auth: null };
    const matched = (await listMemberUsers()).filter((item) => item.phone === normalized);
    if (matched.length > 1) throw new StoreError('CONFLICT', '该手机号登记了多个员工账号，请联系管理员处理', 409);
    if (!matched.length) return { user: null, auth: null };
    return { user: matched[0], auth: await getAuthRecord(matched[0].id) };
  }
  async function upsertCredential(userId, patch) {
    const id = String(userId || '').trim();
    if (!id) throw new StoreError('INVALID_INPUT', '缺少用户编号', 400, 'userId');
    await ensureCollections();
    const existing = await getAuthRecord(id);
    const now = new Date().toISOString();
    const { _id, ...data } = {
      ...(existing || {}), ...(patch || {}), _id: id, userId: id,
      createdAt: existing?.createdAt || now, updatedAt: now
    };
    await db.collection(AUTH).doc(id).set(data);
    return { ...data, _id: id };
  }
  async function getSessionState(userId) {
    const id = String(userId || '').trim();
    if (!id) return { exists: false };
    let user = null;
    try { user = docOf(await db.collection(USERS).doc(id).field({ _id: true, name: true, phone: true, role: true, isAdmin: true, isTestData: true }).get()); }
    catch (error) { if (!isNotFound(error)) throw error; }
    if (!user || user.isTestData === true) return { exists: false };
    const member = toMember(user);
    const auth = await getAuthRecord(id);
    return {
      exists: true, role: member.role, isAdmin: member.isAdmin, isManager: member.role === 'manager',
      accountRole: String(user.role || member.role || ''),
      webRole: String(auth?.webRole || ''), name: member.name, phone: member.phone,
      disabled: auth?.disabled === true, tokenVersion: Number(auth?.tokenVersion) || 0, isDefaultPassword: auth?.isDefaultPassword === true
    };
  }

  /* ------------------------------ 学员 ------------------------------ */
  async function scanStudents({ coachIds = null } = {}) {
    const coachSet = Array.isArray(coachIds) && coachIds.length ? coachIds.map(String).filter(Boolean) : null;
    const rows = [];
    let lastId = '';
    for (let page = 0; page < 60; page += 1) {
      const where = includeTestData ? { archived: _.neq(true) } : { isTestData: _.neq(true), archived: _.neq(true) };
      if (lastId) where._id = _.gt(lastId);
      let result;
      try {
        result = await db.collection(STUDENTS).where(where)
          .field({ _id: true, name: true, gender: true, age: true, birthDate: true, level: true, coachId: true, coachIds: true, enrollDate: true, archived: true, isTestData: true })
          .orderBy('_id', 'asc').limit(MAX_PAGE).get();
      } catch (error) { if (isNotFound(error)) break; throw error; }
      const data = result.data || [];
      for (const row of data) {
        if (!row?._id) continue;
        if (row.isTestData === true || row.archived === true) continue;
        if (coachSet && !isStudentOwnedByAnyCoach(row, coachSet)) continue;
        rows.push(sanitizeStudent(row));
      }
      if (data.length < MAX_PAGE) break;
      lastId = data[data.length - 1]._id;
    }
    return rows;
  }
  function sanitizeStudent(row) {
    if (!row?._id) return null;
    return {
      id: String(row._id), name: String(row.name || ''),
      gender: row.gender == null ? '' : row.gender,
      age: row.age == null ? null : Number(row.age) || null,
      birthDate: row.birthDate || '', level: row.level || '',
      coachId: row.coachId || '',
      coachIds: Array.isArray(row.coachIds) ? row.coachIds.map(String) : (row.coachIds ? [String(row.coachIds)] : []),
      enrollDate: row.enrollDate || ''
    };
  }
  async function getStudentsByIds(ids) {
    const unique = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
    const rows = [];
    for (let index = 0; index < unique.length; index += 100) {
      const chunk = unique.slice(index, index + 100);
      try {
        const result = await db.collection(STUDENTS).where({ _id: _.in(chunk) }).limit(100).get();
        rows.push(...(result.data || []));
      } catch (error) { if (!isNotFound(error)) throw error; }
    }
    return rows.map(sanitizeStudent).filter(Boolean);
  }
  async function getStudent(studentId) {
    try { return sanitizeStudent(docOf(await db.collection(STUDENTS).doc(String(studentId)).get())); }
    catch (error) { if (isNotFound(error)) return null; throw error; }
  }
  async function updateStudentProfile(actor, studentId, patch = {}) {
    const student = await getStudent(studentId);
    if (!student) throw new StoreError('NOT_FOUND', '学员不存在', 404);
    if (!isVenueManagerActor(actor) && !isStudentOwnedByCoach(student, actor.id)) {
      throw new StoreError('FORBIDDEN', '只能修改本人名下学员的基础资料', 403);
    }
    const update = { updatedAt: new Date().toISOString() };
    let derivedAge = null;
    if (Object.prototype.hasOwnProperty.call(patch, 'birthDate')) {
      update.birthDate = String(patch.birthDate || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(update.birthDate)) {
        const [y, m, d] = update.birthDate.split('-').map(Number);
        const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
        let age = now.getUTCFullYear() - y;
        if (now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d)) age -= 1;
        if (age >= 0 && age < 100) {
          derivedAge = age;
          update.age = age;
        }
      }
    }
    if (derivedAge === null && Object.prototype.hasOwnProperty.call(patch, 'age')) {
      const parsed = Number(patch.age);
      if (Number.isInteger(parsed) && parsed >= 2 && parsed <= 95) {
        update.age = parsed;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'gender')) {
      update.gender = String(patch.gender || '').trim();
    }
    await db.collection(STUDENTS).doc(String(studentId)).update(update);
    return getStudent(studentId);
  }
  async function actorStudentIdSet(actor) {
    if (isVenueManagerActor(actor)) return null;
    return new Set((await scanStudents({ coachIds: [actor.id] })).map((student) => student.id));
  }

  /* ------------------------------ 批次 ------------------------------ */
  async function getBatch(batchId) {
    try { return docOf(await db.collection(BATCHES).doc(String(batchId)).get()); }
    catch (error) { if (isNotFound(error)) return null; throw error; }
  }
  async function requireBatchView(actor, batchId) {
    const batch = await getBatch(batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    const owned = await actorStudentIdSet(actor);
    if (!canActorViewBatch(actor, batch, owned)) throw new StoreError('FORBIDDEN', '无权访问该批次', 403);
    return { batch, owned };
  }
  async function createBatch(actor, batch) {
    if (!batch?.id) throw new StoreError('INVALID_INPUT', '批次编号为空');
    if (!isVenueManagerActor(actor) && String(batch.ownerCoachId || '') !== String(actor.id)) throw new StoreError('FORBIDDEN', '批次归属不匹配', 403);
    await ensureCollections();
    const { _id, ...document } = batch;
    await db.collection(BATCHES).doc(String(batch.id)).set(document);
    return batch;
  }
  async function listBatches(actor) {
    let rows = [];
    try {
      const result = await db.collection(BATCHES).orderBy('createdAt', 'desc').limit(isVenueManagerActor(actor) ? 50 : 200).get();
      rows = result.data || [];
    } catch (error) { if (!isNotFound(error)) throw error; }
    if (isVenueManagerActor(actor)) return rows.slice(0, 50);
    const owned = await actorStudentIdSet(actor);
    return rows.filter((batch) => canActorViewBatch(actor, batch, owned)).slice(0, 50);
  }
  async function listEntriesRaw(batchId) {
    const rows = [];
    let lastId = '';
    for (let page = 0; page < 60; page += 1) {
      const where = { batchId: String(batchId) };
      if (lastId) where._id = _.gt(lastId);
      let result;
      try { result = await db.collection(ENTRIES).where(where).orderBy('_id', 'asc').limit(MAX_PAGE).get(); }
      catch (error) { if (isNotFound(error)) return rows; throw error; }
      const data = result.data || [];
      rows.push(...data);
      if (data.length < MAX_PAGE) break;
      lastId = data[data.length - 1]._id;
    }
    return rows;
  }
  async function listEntries(actor, batchId) {
    const { owned } = await requireBatchView(actor, batchId);
    const rows = await listEntriesRaw(batchId);
    if (!owned) return rows;
    return rows.filter((entry) => owned.has(String(entry.studentId)));
  }
  async function deleteBatch(actor, batchId) {
    const batch = await getBatch(batchId);
    if (!batch) throw new StoreError('NOT_FOUND', '批次不存在', 404);
    if (!isVenueManagerActor(actor) && String(batch.ownerCoachId || '') !== String(actor.id)) throw new StoreError('FORBIDDEN', '无权删除该批次', 403);
    const entries = await listEntriesRaw(batch.id);
    if (entries.length) throw new StoreError('CONFLICT', '该批次已有录入成绩，不能删除', 409);
    await ensureCollections();
    await db.collection(BATCHES).doc(String(batch.id)).remove();
    return { deleted: true, entriesRemoved: 0 };
  }

  /* ------------------------------ 录入 ------------------------------ */
  function normalizeEntry(entry, batch, owned) {
    if (!entry || typeof entry !== 'object') throw new StoreError('INVALID_INPUT', '录入数据不完整');
    const studentId = String(entry.studentId || '');
    const projectId = String(entry.projectId || '');
    const attemptNo = newEntryAttemptNo(entry.attemptNo);
    if (!studentId || !(batch.studentIds || []).map(String).includes(studentId)) throw new StoreError('INVALID_INPUT', '该学员不在当前批次', 400, 'studentId');
    if (!projectId || !(batch.projectIds || []).map(String).includes(projectId)) throw new StoreError('INVALID_INPUT', '该项目不在当前批次', 400, 'projectId');
    if (owned && !owned.has(studentId)) throw new StoreError('FORBIDDEN', '只能录入本人名下学员的成绩', 403, 'studentId');
    return { ...entry, id: entryId(batch.id, studentId, projectId, attemptNo), batchId: batch.id, studentId, projectId, attemptNo };
  }
  async function writeEntry(document, { onlyIfEmpty = false } = {}) {
    const previous = await getEntryRaw(document.id);
    if (previous && onlyIfEmpty) return { skipped: true };
    const { _id, ...rest } = document;
    const data = { ...rest, createdAt: previous?.createdAt || document.createdAt, revision: (Number(previous?.revision) || 0) + 1 };
    await db.collection(ENTRIES).doc(String(document.id)).set(data);
    return { entry: { _id: String(document.id), ...data } };
  }
  async function getEntryRaw(entryIdValue) {
    try { return docOf(await db.collection(ENTRIES).doc(String(entryIdValue)).get()); }
    catch (error) { if (isNotFound(error)) return null; throw error; }
  }
  async function saveEntry(actor, entry, options = {}) {
    const { batch, owned } = await requireBatchView(actor, entry?.batchId);
    await ensureCollections();
    return writeEntry(normalizeEntry(entry, batch, owned), { onlyIfEmpty: options.onlyIfEmpty === true });
  }
  async function saveEntriesBatch(actor, batchId, entries, options = {}) {
    if (!Array.isArray(entries)) throw new StoreError('INVALID_INPUT', '缺少成绩行');
    if (entries.length > MAX_BATCH_ENTRIES) throw new StoreError('INVALID_INPUT', `单次最多写入 ${MAX_BATCH_ENTRIES} 条成绩`);
    const { batch, owned } = await requireBatchView(actor, batchId);
    await ensureCollections();
    const onlyIfEmpty = options.onlyIfEmpty !== false;
    let saved = 0; let skipped = 0;
    const failed = [];
    const queue = [];
    for (const raw of entries) {
      try { queue.push(normalizeEntry(raw, batch, owned)); }
      catch (error) { failed.push({ studentId: raw?.studentId || '', projectId: raw?.projectId || '', message: error.message }); }
    }
    let cursor = 0;
    async function worker() {
      while (cursor < queue.length) {
        const document = queue[cursor]; cursor += 1;
        try {
          const result = await writeEntry(document, { onlyIfEmpty });
          if (result.skipped) skipped += 1; else saved += 1;
        } catch (error) { failed.push({ studentId: document.studentId, projectId: document.projectId, message: error?.message || '写入失败' }); }
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));
    return { saved, skipped, failed };
  }
  async function getEntry(actor, entryIdValue) {
    const entry = await getEntryRaw(entryIdValue);
    if (!entry) return null;
    const { owned } = await requireBatchView(actor, entry.batchId);
    if (owned && !owned.has(String(entry.studentId))) throw new StoreError('FORBIDDEN', '无权查看该记录', 403);
    return entry;
  }
  async function deleteEntry(actor, entryIdValue) {
    const entry = await getEntryRaw(entryIdValue);
    if (!entry) throw new StoreError('NOT_FOUND', '录入记录不存在', 404);
    const { owned } = await requireBatchView(actor, entry.batchId);
    if (owned && !owned.has(String(entry.studentId))) throw new StoreError('FORBIDDEN', '只能删除本人名下学员的记录', 403);
    await ensureCollections();
    await db.collection(ENTRIES).doc(String(entryIdValue)).remove();
    return { deleted: true };
  }

  /* --------------------------- 旧微信身份 --------------------------- */
  async function resolveActor(openId) {
    const id = String(openId || '').trim();
    if (!id) throw new StoreError('AUTH_REQUIRED', '登录状态无效', 401);
    const found = [];
    for (const field of IDENTITY_FIELDS) {
      try {
        const result = await db.collection(USERS).where({ [field]: id }).field({ _id: true, role: true, isAdmin: true, name: true }).limit(20).get();
        found.push(...(result.data || []));
      } catch (error) { if (!isNotFound(error)) throw error; }
    }
    const unique = [...new Map(found.map((item) => [item._id, item])).values()];
    if (!unique.length) throw new StoreError('FORBIDDEN', '当前微信账号没有可用的业务身份', 403);
    if (unique.length > 1) throw new StoreError('CONFLICT', '账号身份冲突，请联系管理员', 409);
    const member = toMember(unique[0]);
    return { id: member.id, name: member.name, role: member.role, isAdmin: member.isAdmin };
  }
  async function listAuthRecords() {
    try { return (await db.collection(AUTH).limit(1000).get()).data || []; }
    catch (error) { if (isNotFound(error)) return []; throw error; }
  }
  /** 与网关保持一致的网页账号状态口径 */
  function webStatusOf(auth) {
    if (!auth) return 'never_logged_in';
    if (auth.disabled === true) return 'disabled';
    if (auth.isDefaultPassword === true) return 'default_password';
    if (!auth.lastLoginAt) return 'never_logged_in';
    return 'active';
  }
  async function coachSummary(actor) {
    if (!isVenueManagerActor(actor)) throw new StoreError('FORBIDDEN', '只有馆长或经理可以查看教练团队', 403);
    const members = (await listMemberUsers()).filter((member) => member.role !== 'manager');
    const counts = new Map();
    for (const student of await scanStudents()) {
      for (const owner of new Set([student.coachId, ...(student.coachIds || [])].filter(Boolean))) counts.set(owner, (counts.get(owner) || 0) + 1);
    }
    const authById = new Map((await listAuthRecords()).map((item) => [String(item._id || item.userId), item]));
    return members.map((member) => {
      const auth = authById.get(member.id) || null;
      return {
        id: member.id, name: member.name, phoneMask: maskPhone(member.phone), role: member.role, isAdmin: member.isAdmin,
        webRole: String(auth?.webRole || ''),
        studentCount: counts.get(member.id) || 0, webStatus: webStatusOf(auth),
        isDefaultPassword: auth?.isDefaultPassword === true, disabled: auth?.disabled === true, lastLoginAt: auth?.lastLoginAt || null
      };
    });
  }

  return {
    resolveActor, lookupByPhone, upsertCredential, getSessionState,
    listCoaches: async () => (await listMemberUsers())
      .filter((member) => member.role !== 'manager')
      .map(({ id, name, role, isAdmin }) => ({ id, name, role, isAdmin })),
    coachSummary,
    listStudents: async (actor, options = {}) => scanStudents({
      coachIds: isVenueManagerActor(actor) ? (options.coachId ? [options.coachId] : null) : [String(actor.id)]
    }),
    listRoster: async (actor, options = {}) => scanStudents({
      coachIds: isVenueManagerActor(actor) ? (options.coachIds || null) : [String(actor.id)]
    }),
    getStudentsByIds: async (actor, ids) => getStudentsByIds(ids),
    getStudent: async (actor, id) => getStudent(id),
    updateStudentProfile,
    createBatch, getBatch: async (actor, batchId) => {
      try { return await (async () => (await requireBatchView(actor, batchId)).batch)(); }
      catch (error) { if (error.code === 'NOT_FOUND') return null; throw error; }
    },
    listBatches, deleteBatch, listEntries, getEntry, saveEntry, saveEntriesBatch, deleteEntry,
    async close() { /* node-sdk holds no explicit connection */ }
  };
}

function isAlreadyExists(error) { return /already exist|已存在|DATABASE_COLLECTION_EXIST/i.test(String(error?.message || '')) || ['DATABASE_COLLECTION_EXIST', 'DATABASE_COLLECTION_ALREADY_EXIST'].includes(error?.code); }
function isNotFound(error) { return /NOT_EXIST|not exist|ResourceNotFound/i.test(`${error?.code || ''} ${error?.message || ''}`); }

export { isStudentOwnedByCoach };
