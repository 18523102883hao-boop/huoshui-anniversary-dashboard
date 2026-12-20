import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkStudents,
  parseSyncMarker,
  serializeSyncMarker,
  studentsNeedingSync,
  syncMarkerKey,
  syncProgressText,
  SYNC_CHUNK_SIZE
} from '../web/src/lib/sync-plan.ts';

test('studentsNeedingSync 求差集、去重并保持原顺序', () => {
  assert.deepEqual(studentsNeedingSync(['s3', 's1', 's2', 's1', 's3'], ['s1']), ['s3', 's2']);
  assert.deepEqual(studentsNeedingSync(['a', 'b', 'c'], []), ['a', 'b', 'c']);
  assert.deepEqual(studentsNeedingSync(['a', 'b'], ['a', 'b']), []);
  assert.deepEqual(studentsNeedingSync([], ['a']), []);
  assert.deepEqual(studentsNeedingSync(['b', 'a'], ['a', 'b', 'a']), []);
  // 空串 / 首尾空白 / 重复的已同步项都不影响结果
  assert.deepEqual(studentsNeedingSync([' a ', '', 'b', 'a'], [' a ']), ['b']);
});

test('chunkStudents 每块 12 人，最后一块收尾', () => {
  assert.equal(SYNC_CHUNK_SIZE, 12);
  const ids = Array.from({ length: 25 }, (_, index) => `s${index}`);
  const chunks = chunkStudents(ids);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [12, 12, 1]);
  assert.deepEqual(chunks[0], ids.slice(0, 12));
  assert.deepEqual(chunks[2], ['s24']);
  // 恰好整除时不留空块
  assert.deepEqual(chunkStudents(ids.slice(0, 12)).map((chunk) => chunk.length), [12]);
  assert.deepEqual(chunkStudents(ids.slice(0, 24)).map((chunk) => chunk.length), [12, 12]);
  assert.deepEqual(chunkStudents([]), []);
  // 自定义大小与非法大小（回落到 12）
  assert.deepEqual(chunkStudents(['a', 'b', 'c'], 2).map((chunk) => chunk.length), [2, 1]);
  assert.deepEqual(chunkStudents(ids, 0).map((chunk) => chunk.length), [12, 12, 1]);
  assert.deepEqual(chunkStudents(ids, -3).map((chunk) => chunk.length), [12, 12, 1]);
  // 分块不改变原数组
  assert.equal(ids.length, 25);
});

test('marker 序列化 / 反序列化往返一致', () => {
  const marker = { batchId: 'batch_1', studentIds: ['s2', 's1'], startedAt: '2026-11-30T09:00:00.000Z' };
  const raw = serializeSyncMarker(marker);
  assert.deepEqual(parseSyncMarker(raw), marker);
  // 二次往返仍然稳定
  assert.deepEqual(parseSyncMarker(serializeSyncMarker(parseSyncMarker(raw))), marker);
  // 键顺序固定，不受对象字面量顺序影响
  assert.equal(
    serializeSyncMarker({ startedAt: marker.startedAt, studentIds: marker.studentIds, batchId: marker.batchId }),
    '{"batchId":"batch_1","studentIds":["s2","s1"],"startedAt":"2026-11-30T09:00:00.000Z"}'
  );
});

test('parseSyncMarker 对非法数据一律返回 null，且绝不抛错', () => {
  const broken = [
    null,
    '',
    '   ',
    '{',
    'not json',
    '[]',
    '"text"',
    'null',
    '42',
    JSON.stringify({}),
    JSON.stringify({ batchId: 'batch_1' }),
    JSON.stringify({ batchId: 'batch_1', studentIds: ['s1'] }),
    JSON.stringify({ batchId: 'batch_1', studentIds: [], startedAt: '2026-11-30T09:00:00.000Z' }),
    JSON.stringify({ batchId: '', studentIds: ['s1'], startedAt: '2026-11-30T09:00:00.000Z' }),
    JSON.stringify({ batchId: 123, studentIds: ['s1'], startedAt: '2026-11-30T09:00:00.000Z' }),
    JSON.stringify({ batchId: 'batch_1', studentIds: 's1', startedAt: '2026-11-30T09:00:00.000Z' }),
    JSON.stringify({ batchId: 'batch_1', studentIds: [null, ''], startedAt: '2026-11-30T09:00:00.000Z' }),
    JSON.stringify({ batchId: 'batch_1', studentIds: ['s1'], startedAt: '' })
  ];
  for (const raw of broken) assert.equal(parseSyncMarker(raw), null, `应拒绝：${String(raw)}`);

  // 合法但带冗余数据时，收敛成规范结构
  assert.deepEqual(
    parseSyncMarker(JSON.stringify({ batchId: ' batch_1 ', studentIds: ['s1', 's1', ''], startedAt: ' 2026-11-30 ', extra: true })),
    { batchId: 'batch_1', studentIds: ['s1'], startedAt: '2026-11-30' }
  );
});

test('syncMarkerKey 按批次生成独立的本地键', () => {
  assert.equal(syncMarkerKey('batch_1'), 'coachmate:sync-pending:batch_1');
  assert.equal(syncMarkerKey('batch_2'), 'coachmate:sync-pending:batch_2');
  assert.notEqual(syncMarkerKey('batch_1'), syncMarkerKey('batch_2'));
});

test('syncProgressText 覆盖未同步 / 同步中 / 已同步 / 部分失败四种状态', () => {
  assert.equal(syncProgressText({ done: 12, total: 40, state: 'syncing' }), '正在同步 12/40');
  assert.equal(syncProgressText({ done: 40, total: 40, state: 'done' }), '已同步 40 人');
  assert.equal(syncProgressText({ done: 32, total: 40, state: 'partial' }), '部分失败：8 人未同步，可点重新同步');
  assert.equal(syncProgressText({ done: 0, total: 40, state: 'idle' }), '待同步 40 人');
  assert.match(syncProgressText({ done: 0, total: 0, state: 'idle' }), /尚未同步/);

  // 空数据 / 异常数值也要给出可读中文，不出现 NaN、负数或英文枚举
  assert.equal(syncProgressText({ done: 0, total: 0, state: 'done' }), '已同步完成');
  assert.equal(syncProgressText({ done: 0, total: 0, state: 'partial' }), '部分失败：有学员未同步，可点重新同步');
  for (const text of [
    syncProgressText({ done: Number.NaN, total: Number.NaN, state: 'syncing' }),
    syncProgressText({ done: -5, total: -1, state: 'partial' }),
    syncProgressText({ done: 999, total: 10, state: 'syncing' })
  ]) {
    assert.doesNotMatch(text, /NaN|-|undefined|syncing|partial|done|idle/);
  }
  assert.equal(syncProgressText({ done: 999, total: 10, state: 'syncing' }), '正在同步 10/10');
});
