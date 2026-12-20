import { createHash, randomUUID } from 'node:crypto';

/** 统一的业务错误：带 code/status/field，直接映射为 HTTP 响应信封 */
export class StoreError extends Error {
  constructor(code, message, status = 400, field = '') {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

/** 幂等录入主键（与 gateway/lib/pure.js 完全一致的算法） */
export function entryId(batchId, studentId, projectId, attemptNo = 1) {
  const digest = createHash('sha256').update(`${batchId}\u0000${studentId}\u0000${projectId}\u0000${attemptNo}`).digest('hex').slice(0, 32);
  return `awe_${digest}`;
}
export function newBatchId() { return `awb_${randomUUID().replaceAll('-', '')}`; }
export function newEntryAttemptNo(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 1;
}
