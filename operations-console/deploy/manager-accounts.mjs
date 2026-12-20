import { normalizePhone, isValidPhone } from '../src/auth-core.mjs';

const STAFF_ROLES = new Set(['coach', 'manager', 'admin']);
const OPERATIONS = new Set(['preserve-admin', 'set-web-role', 'convert', 'create']);

function invalid() {
  return new Error('账号清单无效或与现有账号冲突');
}

function normalizeStaffMatches(matches) {
  if (!Array.isArray(matches)) return [];
  const ids = [];
  for (const item of matches) {
    if (typeof item === 'string') {
      ids.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    if (item.isTestData === true) continue;
    const role = String(item.role || '');
    if (!STAFF_ROLES.has(role) && item.isAdmin !== true) continue;
    const id = String(item.id || item._id || '');
    if (id) ids.push(id);
  }
  return ids;
}

/** Input contains approved account identifiers and metadata only. Never log the input or any update payload. */
export function validateManagerManifest(input) {
  if (!Array.isArray(input) || !input.length || input.length > 100) throw invalid();
  const ids = new Set();
  const phones = new Set();
  return input.map((row) => {
    if (!row || !OPERATIONS.has(row.operation) ||
        typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(row.id) ||
        typeof row.phone !== 'string' || row.phone !== normalizePhone(row.phone) || !isValidPhone(row.phone) ||
        ids.has(row.id) || phones.has(row.phone) ||
        Object.keys(row).some((key) => !['operation', 'id', 'phone', 'name'].includes(key))) throw invalid();
    if (row.operation === 'create' ? !row.name?.trim() || typeof row.name !== 'string' || row.name.length > 50
      : row.name !== undefined) throw invalid();
    ids.add(row.id);
    phones.add(row.phone);
    return { ...row };
  });
}

export async function provisionManagerAccounts(input, adapter, adminPhones, clock = () => new Date().toISOString()) {
  const manifest = validateManagerManifest(input);
  const allowlist = new Set((adminPhones || []).map(normalizePhone).filter(Boolean));
  const counts = { preserved: 0, converted: 0, created: 0, webRoleBound: 0, unchanged: 0 };
  for (const desired of manifest) {
    // 仅检查员工账号是否冲突；同手机号若仅有 parent 家长文档，允许独立新建 manager 员工文档且不触碰家长文档。
    const staffMatches = normalizeStaffMatches(await adapter.usersByPhone(desired.phone));
    if (staffMatches.some((id) => id !== desired.id)) throw invalid();
    const action = await adapter.transaction(async (tx) => {
      const user = await tx.getUser(desired.id);
      const isAllowlistedAdmin = allowlist.has(desired.phone) || (user ? allowlist.has(normalizePhone(user.phone)) : false);
      const isDbAdmin = Boolean(user && (user.role === 'admin' || user.isAdmin === true));
      const admin = isAllowlistedAdmin || isDbAdmin;
      if (user && (normalizePhone(user.phone) !== desired.phone || user.isTestData === true)) throw invalid();
      if (desired.operation === 'preserve-admin') {
        if (!admin) throw invalid();
        return 'preserved';
      }
      if (isAllowlistedAdmin) throw invalid();

      const auth = await tx.getAuthState(desired.id);

      // 解耦模式：仅写 web_console_auth.webRole = 'manager'，绝不修改 CloudBase users 文档（保护小程序原身份）
      if (desired.operation === 'set-web-role') {
        const isStaff = Boolean(user && (STAFF_ROLES.has(String(user.role || '')) || user.isAdmin === true));
        if (!isStaff) throw invalid();
        if (auth?.webRole === 'manager' && auth?.managerProvisioned === true) return 'unchanged';
        const now = clock();
        const hasCustomPassword = Boolean(auth?.passwordHash && auth?.isDefaultPassword === false);
        await tx.putAuth(desired.id, {
          ...(auth || {}),
          userId: desired.id,
          phone: desired.phone,
          webRole: 'manager',
          isDefaultPassword: hasCustomPassword ? false : true,
          disabled: auth?.disabled === true,
          tokenVersion: (Number(auth?.tokenVersion) || 0) + 1,
          failedAttempts: 0,
          lockedUntil: null,
          managerProvisioned: true,
          createdAt: auth?.createdAt || now,
          updatedAt: now
        });
        return 'webRoleBound';
      }

      if (admin) throw invalid();
      if (user?.role === 'manager' && auth?.managerProvisioned === true && auth?.webRole === 'manager') return 'unchanged';
      if (desired.operation === 'convert' ? user?.role !== 'coach' && user?.role !== 'manager' : user || auth) throw invalid();
      const now = clock();
      const hasCustomPassword = Boolean(auth?.passwordHash && auth?.isDefaultPassword === false);
      // 首次转经理或新建经理会递增 tokenVersion 使旧会话失效，未改密账号走首登强制改密流程
      await tx.putAuth(desired.id, {
        ...(auth || {}),
        userId: desired.id,
        phone: desired.phone,
        webRole: 'manager',
        isDefaultPassword: hasCustomPassword ? false : true,
        disabled: auth?.disabled === true,
        tokenVersion: (Number(auth?.tokenVersion) || 0) + 1,
        failedAttempts: 0,
        lockedUntil: null,
        managerProvisioned: true,
        createdAt: auth?.createdAt || now,
        updatedAt: now
      });
      if (user) {
        if (user.role !== 'manager') await tx.updateUser(desired.id, { role: 'manager' });
        return 'converted';
      }
      await tx.createUser(desired.id, { role: 'manager', phone: desired.phone, name: desired.name.trim(), createdAt: now });
      return 'created';
    });
    counts[action]++;
  }
  return counts;
}
