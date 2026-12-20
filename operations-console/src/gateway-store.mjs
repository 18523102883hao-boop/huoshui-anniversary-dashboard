import { createHmac } from 'node:crypto';
import { StoreError } from './store-utils.mjs';

/**
 * CVM 端只持有网关 HMAC 密钥，不持有 CloudBase SecretId/SecretKey。
 * 所有数据读写都发往 CloudBase HTTP 访问服务；浏览器永远不接触这个密钥。
 *
 * 红线：这里不再保存任何“当前登录人”状态。每个方法都显式接收本次请求的 actor，
 * 由 server.mjs 从签名 Cookie 解析后传入，天然支持多教练并发。
 */
export function createGatewayStore(config = {}) {
  const baseUrl = String(config.baseUrl || '').replace(/\/+$/, '');
  const secret = String(config.secret || '');
  if (!baseUrl || !secret) throw new StoreError('NOT_CONFIGURED', '体测网关未配置', 503);

  async function call(action, payload = {}, actor = null) {
    const body = JSON.stringify({ action, ...payload, ...(actor ? { actor } : {}) });
    const timestamp = String(Date.now());
    const signature = createHmac('sha256', secret).update(`${timestamp}\n${body}`).digest('hex');
    const response = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Assessment-Gateway-Timestamp': timestamp,
        'X-Assessment-Gateway-Signature': signature
      },
      body,
      signal: AbortSignal.timeout(60000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success !== true) {
      throw new StoreError(data.code || 'GATEWAY_ERROR', data.message || `体测网关请求失败（${response.status}）`, response.status || 502, data.field);
    }
    return data.data;
  }

  return {
    /** 旧版微信身份解析（保留兼容，新版网页端不再使用） */
    async resolveActor(openId) {
      return call('actor.resolve', { openId });
    },
    /** 手机号登录查询：返回 { user, auth } */
    async lookupByPhone(phone) {
      return call('auth.lookupByPhone', { phone });
    },
    /** 写入/更新 web_console_auth（绝不写 users） */
    async upsertCredential(userId, patch) {
      const result = await call('auth.upsertCredential', { userId, patch });
      return result.auth;
    },
    /** 实时会话状态：停用、角色变更、tokenVersion 踢下线依据 */
    async getSessionState(userId) {
      return call('auth.getSessionState', { userId });
    },
    async listCoaches(actor) {
      const result = await call('coaches.list', {}, actor);
      return result.coaches || [];
    },
    async coachSummary(actor) {
      const result = await call('coaches.summary', {}, actor);
      return result.coaches || [];
    },
    async listStudents(actor, options = {}) {
      const result = await call('students.list', { coachId: options.coachId || '' }, actor);
      return result.students || [];
    },
    async listRoster(actor, options = {}) {
      const result = await call('students.roster', { coachIds: options.coachIds || null }, actor);
      return result.students || [];
    },
    async getStudentsByIds(actor, ids) {
      const result = await call('students.byIds', { studentIds: ids || [] }, actor);
      return result.students || [];
    },
    async getStudent(actor, studentId) {
      const result = await call('students.get', { studentId }, actor);
      return result.student || null;
    },
    /** 仅更新出生日期与性别（白名单字段），用于体测国标自动算分 */
    async updateStudentProfile(actor, studentId, patch) {
      const result = await call('students.updateProfile', { studentId, patch }, actor);
      return result.student || null;
    },
    async createBatch(actor, batch) {
      const result = await call('batch.create', { batch }, actor);
      return result.batch;
    },
    async getBatch(actor, batchId) {
      try {
        const result = await call('batch.get', { batchId }, actor);
        return result.batch;
      } catch (error) {
        if (error.code === 'NOT_FOUND') return null;
        throw error;
      }
    },
    async listBatches(actor) {
      const result = await call('batch.listForActor', {}, actor);
      return result.batches || [];
    },
    async deleteBatch(actor, batchId) {
      return call('batch.delete', { batchId }, actor);
    },
    async listEntries(actor, batchId) {
      const result = await call('entries.list', { batchId }, actor);
      return result.entries || [];
    },
    async getEntry(actor, entryId) {
      try {
        const result = await call('entry.get', { entryId }, actor);
        return result.entry;
      } catch (error) {
        if (error.code === 'NOT_FOUND') return null;
        throw error;
      }
    },
    async saveEntry(actor, entry, options = {}) {
      return call('entry.save', { entry, onlyIfEmpty: options.onlyIfEmpty === true }, actor);
    },
    /** 批量写入（单次 ≤ 50 条，幂等跳过已存在记录） */
    async saveEntriesBatch(actor, batchId, entries, options = {}) {
      return call('entries.saveBatch', { batchId, entries, onlyIfEmpty: options.onlyIfEmpty !== false }, actor);
    },
    async submitSync(actor, batchId, studentIds) {
      return call('sync.submit', {batchId, studentIds}, actor);
    },
    async syncStatus(actor, batchId, jobIds) {
      return call('sync.status', {batchId, jobIds}, actor);
    },
    async deleteEntry(actor, entryId) {
      return call('entry.delete', { entryId }, actor);
    },
    async close() {}
  };
}
