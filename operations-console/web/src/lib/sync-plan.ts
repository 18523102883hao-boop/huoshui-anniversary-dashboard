/**
 * 批量导入 → 小程序同步的纯计算层。
 *
 * 这里只做「算」：哪些学员还没同步、按几名学员分块、断点标记怎么读写、状态条说什么。
 * 不依赖 React / DOM / localStorage，Node 原生剥类型即可直接单测（见 test/sync-plan.test.mjs）。
 */

/** 同步状态条要区分的四种状态：未同步 / 同步中 / 已同步 / 部分失败 */
export type SyncState = 'idle' | 'syncing' | 'done' | 'partial';

/** 本地断点标记：记录「哪个批次、哪些学员还没同步完、从什么时候开始」。 */
export interface SyncMarker {
  batchId: string;
  studentIds: string[];
  startedAt: string;
}

/** 网关限制单次同步最多 12 名学员，与后端 SYNC_STUDENTS_PER_REQUEST 保持一致。 */
export const SYNC_CHUNK_SIZE = 12;

/** localStorage 键前缀：一个批次一个键，批次之间互不覆盖。 */
const SYNC_MARKER_PREFIX = 'coachmate:sync-pending:';

/** 去掉首尾空白；非字符串一律视为空。 */
function normalizeId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 去重并保持首次出现的顺序，同时丢掉空串和非字符串。 */
function uniqueIds(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of values) {
    const id = normalizeId(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * 差集：`allStudentIds` 里还没同步过的学员，按首次出现顺序返回，天然去重。
 * 已同步集合里的空白与重复项会被忽略，不改变结果顺序。
 */
export function studentsNeedingSync(allStudentIds: string[], syncedStudentIds: string[]): string[] {
  const synced = new Set(uniqueIds(Array.isArray(syncedStudentIds) ? syncedStudentIds : []));
  return uniqueIds(Array.isArray(allStudentIds) ? allStudentIds : []).filter((id) => !synced.has(id));
}

/**
 * 按 `size` 个学员一组切块（默认 12，与网关单次上限一致）。
 * 只负责切分，不去重、不过滤，原顺序不变；非法分组大小回落到默认值。
 */
export function chunkStudents(ids: string[], size: number = SYNC_CHUNK_SIZE): string[][] {
  const list = Array.isArray(ids) ? ids : [];
  const step = Number.isFinite(size) && size >= 1 ? Math.floor(size) : SYNC_CHUNK_SIZE;
  const chunks: string[][] = [];
  for (let start = 0; start < list.length; start += step) chunks.push(list.slice(start, start + step));
  return chunks;
}

/**
 * 解析 localStorage 里的断点标记。
 * 容错到底：非法 JSON、结构不对、空数组、缺字段一律返回 null，绝不抛错，
 * 这样损坏的本地数据最多丢一次续传，不会把导入页弄崩。
 */
export function parseSyncMarker(raw: string | null): SyncMarker | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const batchId = normalizeId(record.batchId);
  if (!batchId) return null;
  if (!Array.isArray(record.studentIds)) return null;
  const studentIds = uniqueIds(record.studentIds);
  if (!studentIds.length) return null;
  const startedAt = normalizeId(record.startedAt);
  if (!startedAt) return null;
  return { batchId, studentIds, startedAt };
}

/** 序列化断点标记（键顺序固定，便于比对与调试）。 */
export function serializeSyncMarker(marker: SyncMarker): string {
  return JSON.stringify({ batchId: marker.batchId, studentIds: marker.studentIds, startedAt: marker.startedAt });
}

/** 批次的断点标记键名，形如 `coachmate:sync-pending:<batchId>`。 */
export function syncMarkerKey(batchId: string): string {
  return `${SYNC_MARKER_PREFIX}${batchId}`;
}

export interface SyncProgressInput {
  /** 已同步成功的人数（partial 时用来推算「还有几人未同步」）。 */
  done: number;
  /** 本次要同步的总人数。 */
  total: number;
  state: SyncState;
}

/** 计数兜底：NaN / 负数 / 小数一律收敛为非负整数。 */
function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 状态条文案（全中文，不出现英文枚举或错误码）。 */
export function syncProgressText(input: SyncProgressInput): string {
  const total = safeCount(input.total);
  const done = total > 0 ? Math.min(safeCount(input.done), total) : safeCount(input.done);
  switch (input.state) {
    case 'syncing':
      return total > 0 ? `正在同步 ${done}/${total}` : '正在同步，请稍候';
    case 'done':
      return total > 0 ? `已同步 ${total} 人` : '已同步完成';
    case 'partial': {
      const remaining = Math.max(0, total - done);
      return remaining > 0 ? `部分失败：${remaining} 人未同步，可点重新同步` : '部分失败：有学员未同步，可点重新同步';
    }
    case 'idle':
    default:
      return total > 0 ? `待同步 ${total} 人` : '本次尚未同步，上传成功后会自动开始';
  }
}
