import { maskPhone, normalizePhone, isValidPhone, verifyPassword } from '../../src/auth-core.mjs';
import { isStudentOwnedByCoach, isStudentOwnedByAnyCoach, isAdminActor, isVenueManagerActor } from '../../src/rbac-core.mjs';
import { StoreError, entryId } from '../../src/store-utils.mjs';

const MEMBER_ROLES = ['coach', 'manager', 'admin', 'marketing'];
const BUSINESS_ROLES = ['coach', 'admin'];

/**
 * 内存版数据层（本地测试与 E2E 演示后端使用）。
 * 数据层故意“诚实但不设防”：不做行级过滤，把归属判定完全交给 server.mjs，
 * 这样越权测试才能真正验证服务端自身的 RBAC 是否生效。
 */
export function createMemoryStore(seed = {}) {
  const db = {
    users: structuredClone(seed.users || []),
    students: structuredClone(seed.students || []),
    batches: structuredClone(seed.batches || []),
    entries: structuredClone(seed.entries || [])
  };
  const auth = new Map();
  for (const [userId, record] of Object.entries(seed.auth || {})) auth.set(String(userId), { ...record, _id: String(userId), userId: String(userId) });

  const clone = (value) => structuredClone(value);
  function memberRows() {
    return db.users.filter((user) => MEMBER_ROLES.includes(user.role) && user.isTestData !== true);
  }
  function businessRows() {
    return db.users.filter((user) => BUSINESS_ROLES.includes(user.role) && user.isTestData !== true);
  }
  function toMember(user) {
    const isAdmin = user.isAdmin === true || user.role === 'admin';
    const role = isAdmin ? 'admin' : (user.role === 'manager' || user.isManager === true ? 'manager' : (user.role === 'marketing' ? 'marketing' : 'coach'));
    return { id: String(user._id), name: String(user.name || ''), role, isAdmin: role === 'admin', isManager: role === 'manager', phone: normalizePhone(user.phone) };
  }
  function liveStudents() {
    return db.students.filter((student) => student.isTestData !== true && student.archived !== true);
  }
  function webStatusOf(record) {
    if (!record) return 'never_logged_in';
    if (record.disabled === true) return 'disabled';
    if (record.isDefaultPassword === true) return 'default_password';
    if (!record.lastLoginAt) return 'never_logged_in';
    return 'active';
  }

  return {
    _db: db,
    _auth: auth,

    async lookupByPhone(phone) {
      const normalized = normalizePhone(phone);
      if (!isValidPhone(normalized)) return { user: null, auth: null };
      const matched = memberRows().map(toMember).filter((member) => member.phone === normalized);
      if (matched.length > 1) throw new StoreError('CONFLICT', '该手机号登记了多个员工账号，请联系管理员处理', 409);
      if (!matched.length) return { user: null, auth: null };
      return { user: matched[0], auth: auth.get(matched[0].id) ? clone(auth.get(matched[0].id)) : null };
    },
    async upsertCredential(userId, patch) {
      const id = String(userId);
      const now = new Date().toISOString();
      const next = { ...(auth.get(id) || {}), ...(patch || {}), _id: id, userId: id, createdAt: auth.get(id)?.createdAt || now, updatedAt: now };
      auth.set(id, next);
      return clone(next);
    },
    async getSessionState(userId) {
      const id = String(userId);
      const user = db.users.find((item) => String(item._id) === id && item.isTestData !== true);
      if (!user) return { exists: false };
      const member = toMember(user);
      const record = auth.get(id);
      return {
        exists: true, role: member.role, isAdmin: member.isAdmin, isManager: member.role === 'manager',
        accountRole: String(user.role || member.role || ''),
        webRole: String(record?.webRole || ''), name: member.name, phone: member.phone,
        disabled: record?.disabled === true, tokenVersion: Number(record?.tokenVersion) || 0,
        isDefaultPassword: record?.isDefaultPassword === true
      };
    },
    async listCoaches() {
      return businessRows().map(toMember).map(({ id, name, role, isAdmin }) => ({ id, name, role, isAdmin }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    },
    async coachSummary() {
      const counts = new Map();
      for (const student of liveStudents()) {
        for (const owner of new Set([student.coachId, ...(student.coachIds || [])].filter(Boolean))) counts.set(String(owner), (counts.get(String(owner)) || 0) + 1);
      }
      return businessRows().map(toMember).map((member) => {
        const record = auth.get(member.id) || null;
        return {
          id: member.id, name: member.name, phoneMask: maskPhone(member.phone), role: member.role, isAdmin: member.isAdmin,
          webRole: String(record?.webRole || ''),
          studentCount: counts.get(member.id) || 0, webStatus: webStatusOf(record),
          isDefaultPassword: record?.isDefaultPassword === true, disabled: record?.disabled === true, lastLoginAt: record?.lastLoginAt || null
        };
      });
    },
    async listStudents(_actor, options = {}) {
      let rows = liveStudents();
      if (options.coachId) rows = rows.filter((student) => isStudentOwnedByCoach(student, options.coachId));
      return clone(rows.map((student) => ({ ...student, id: String(student._id) })));
    },
    async listRoster(_actor, options = {}) {
      let rows = liveStudents();
      if (Array.isArray(options.coachIds) && options.coachIds.length) rows = rows.filter((student) => isStudentOwnedByAnyCoach(student, options.coachIds));
      return clone(rows.map((student) => ({ id: String(student._id), name: student.name, coachId: student.coachId || '', coachIds: student.coachIds || [], level: student.level || '' })));
    },
    async getStudentsByIds(_actor, ids) {
      const wanted = new Set((ids || []).map(String));
      return clone(db.students.filter((student) => wanted.has(String(student._id))).map((student) => ({ ...student, id: String(student._id) })));
    },
    async getStudent(_actor, id) {
      const student = db.students.find((item) => String(item._id) === String(id));
      return student ? clone({ ...student, id: String(student._id) }) : null;
    },
    async updateStudentProfile(_actor, id, patch = {}) {
      const index = db.students.findIndex((item) => String(item._id) === String(id));
      if (index < 0) throw new StoreError('NOT_FOUND', '学员不存在', 404);
      const next = { ...db.students[index] };
      if (Object.prototype.hasOwnProperty.call(patch, 'birthDate')) {
        next.birthDate = String(patch.birthDate || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(next.birthDate)) {
          const [y, m, d] = next.birthDate.split('-').map(Number);
          const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
          let age = now.getUTCFullYear() - y;
          if (now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d)) age -= 1;
          if (age >= 0 && age < 100) next.age = age;
        }
      } else if (Object.prototype.hasOwnProperty.call(patch, 'age') && patch.age !== undefined) {
        next.age = Number(patch.age);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'gender')) next.gender = String(patch.gender || '').trim();
      db.students[index] = next;
      return clone({ ...next, id: String(next._id) });
    },
    async createBatch(_actor, batch) {
      db.batches.push(clone({ ...batch, _id: batch.id }));
      return clone(batch);
    },
    async getBatch(_actor, batchId) {
      const batch = db.batches.find((item) => String(item.id) === String(batchId));
      return batch ? clone(batch) : null;
    },
    async listBatches() {
      return clone([...db.batches].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 50));
    },
    async deleteBatch(_actor, batchId) {
      db.batches = db.batches.filter((item) => String(item.id) !== String(batchId));
      db.entries = db.entries.filter((item) => String(item.batchId) !== String(batchId));
      return { deleted: true };
    },
    async listEntries(_actor, batchId) {
      return clone(db.entries.filter((entry) => String(entry.batchId) === String(batchId)));
    },
    async getEntry(_actor, entryIdValue) {
      const entry = db.entries.find((item) => String(item.id) === String(entryIdValue));
      return entry ? clone(entry) : null;
    },
    async saveEntry(_actor, entry, options = {}) {
      const id = String(entry.id || entryId(entry.batchId, entry.studentId, entry.projectId, entry.attemptNo || 1));
      const index = db.entries.findIndex((item) => String(item.id) === id);
      if (index >= 0 && options.onlyIfEmpty === true) return { skipped: true };
      const previous = index >= 0 ? db.entries[index] : null;
      const document = { ...clone(entry), id, _id: id, createdAt: previous?.createdAt || entry.createdAt, revision: (Number(previous?.revision) || 0) + 1 };
      if (index >= 0) db.entries[index] = document; else db.entries.push(document);
      return { entry: clone(document) };
    },
    async saveEntriesBatch(_actor, batchId, entries, options = {}) {
      let saved = 0; let skipped = 0;
      const failed = [];
      for (const entry of entries) {
        try {
          const result = await this.saveEntry(null, { ...entry, batchId }, options);
          if (result.skipped) skipped += 1; else saved += 1;
        } catch (error) { failed.push({ studentId: entry.studentId, projectId: entry.projectId, message: error.message }); }
      }
      return { saved, skipped, failed };
    },
    async submitSync(actor, batchId, studentIds) {
      if (!isVenueManagerActor(actor)) throw new StoreError('FORBIDDEN', '测试同步仅馆长与经理', 403);
      const total = db.entries.filter(entry => entry.batchId === batchId && studentIds.includes(entry.studentId)).length;
      return {jobs:[{jobId:'demo-sync',status:'succeeded',counts:{total,committed:total}}],issues:[],alreadySynced:0};
    },
    async syncStatus() { return {jobs:[]}; },
    async deleteEntry(_actor, entryIdValue) {
      db.entries = db.entries.filter((item) => String(item.id) !== String(entryIdValue));
      return { deleted: true };
    },
    async resolveActor() { throw new StoreError('FORBIDDEN', '演示数据层不支持微信身份登录', 403); },
    async close() {}
  };
}

/** 校验散列是否正确落库（测试断言用） */
export function verifyStoredPassword(store, userId, password, pepper = '') {
  const record = store._auth.get(String(userId));
  return Boolean(record?.passwordHash) && verifyPassword(password, record, { pepper });
}

export { isAdminActor };
