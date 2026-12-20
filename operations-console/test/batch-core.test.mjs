import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStats, latestEntries, normalizeBusinessDate, normalizeProjectIds, canAccessBatch, visibleBatchProjectIds } from '../src/batch-core.mjs';
import { isProjectHidden, projectGroups } from '../src/projects.mjs';

const projectIds = ['swim.freestyle.50m', 'fitness.height'];
const students = new Map([
  ['s1', { id: 's1', name: '甲', coachId: 'c1' }],
  ['s2', { id: 's2', name: '乙', coachId: 'c1' }],
  ['s3', { id: 's3', name: '丙', coachId: 'c2' }]
]);
const coachNames = new Map([['c1', '陈教练'], ['c2', '林教练']]);
const base = { studentIds: ['s1', 's2', 's3'], projectIds, studentsById: students, coachNames };

test('counts measured, partial and untested students without treating selection as measurement', () => {
  const stats = buildStats({ ...base, entries: [
    { id: 'e1', studentId: 's1', projectId: 'swim.freestyle.50m', status: 'measured', value: 45.2, updatedAt: '2026-11-14T01:00:00.000Z' },
    { id: 'e2', studentId: 's1', projectId: 'fitness.height', status: 'measured', value: 170, updatedAt: '2026-11-14T01:01:00.000Z' },
    { id: 'e3', studentId: 's2', projectId: 'swim.freestyle.50m', status: 'measured', value: 50, updatedAt: '2026-11-14T01:02:00.000Z' }
  ] });
  assert.equal(stats.overview.totalStudents, 3);
  assert.equal(stats.overview.tested, 2);
  assert.equal(stats.overview.complete, 1);
  assert.equal(stats.overview.partial, 1);
  assert.equal(stats.overview.untested, 1);
  assert.equal(stats.byProject.find((row) => row.projectId === 'fitness.height').measured, 1);
});

test('separates missing with reason from untested and counts latest attempt', () => {
  const stats = buildStats({ ...base, entries: [
    { id: 'e1', studentId: 's2', projectId: 'swim.freestyle.50m', status: 'measured', value: 50, attemptNo: 1, updatedAt: '2026-11-14T01:00:00.000Z' },
    { id: 'e2', studentId: 's2', projectId: 'swim.freestyle.50m', status: 'unable', attemptNo: 2, note: '肩伤', updatedAt: '2026-11-14T01:05:00.000Z' },
    { id: 'e3', studentId: 's3', projectId: 'fitness.height', status: 'skipped', note: '当天请假', updatedAt: '2026-11-14T01:03:00.000Z' }
  ] });
  assert.equal(stats.overview.missingWithReason, 2);
  assert.equal(stats.overview.untested, 1);
  assert.equal(stats.overview.explainedOnly, 2);
  assert.equal(stats.byProject.find((row) => row.projectId === 'swim.freestyle.50m').explained, 1);
});

test('validates dates, project codes and batch access', () => {
  assert.equal(normalizeBusinessDate('2026-11-14'), '2026-11-14');
  assert.throws(() => normalizeBusinessDate('2026-02-30'), /不合法/);
  assert.deepEqual(normalizeProjectIds(['fitness.height', 'fitness.height']), ['fitness.height']);
  assert.throws(() => normalizeProjectIds(['not.a.project']), /未知体测项目/);
  assert.equal(canAccessBatch({ id: 'c1', role: 'coach' }, { ownerCoachId: 'c1' }), true);
  assert.equal(canAccessBatch({ id: 'c2', role: 'coach' }, { ownerCoachId: 'c1' }), false);
  assert.equal(canAccessBatch({ id: 'a', role: 'admin' }, { ownerCoachId: 'c1' }), true);
});

test('deduplicates attempts and ignores malformed rows', () => {
  const latest = latestEntries([
    { studentId: 's1', projectId: 'p', attemptNo: 1, status: 'measured', updatedAt: '2026-11-14T01:00:00.000Z' },
    { studentId: 's1', projectId: 'p', attemptNo: 2, status: 'unable', updatedAt: '2026-11-14T01:01:00.000Z' },
    { studentId: '', projectId: 'p', status: 'measured' }
  ]);
  assert.equal(latest.length, 1);
  assert.equal(latest[0].status, 'unable');
});

test('builds a frozen batch document from the server roster', async () => {
  const { buildBatchDocument } = await import('../src/batch-core.mjs');
  const batch = buildBatchDocument({
    id: 'batch-1', name: '体测', businessDate: '2026-11-22',
    projectIds: ['fitness.height'], roster: [{ id: 's1' }, { id: 's2' }],
    actor: { id: 'coach-1', name: '张教练' }, scopeCoachIds: ['coach-2']
  });
  assert.equal(batch.studentIds.length, 2);
  assert.equal(batch.ownerCoachId, 'coach-1');
  assert.equal(batch.scope.type, 'coaches');
  assert.equal(batch.isTestData, false);
  assert.throws(() => buildBatchDocument({ id: 'x', name: 'x', businessDate: '2026-11-22', projectIds: [], roster: [], actor: { id: 'a', name: 'a' } }), /没有可录入/);
});

test('hides suspended projects in empty batches while preserving recorded history', () => {
  assert.equal(isProjectHidden('fitness.run_50m'), true);
  assert.equal(isProjectHidden('fitness.height'), false);
  assert.equal(projectGroups().flatMap((group) => group.projects).some((item) => item.code === 'fitness.run_50m'), false);
  assert.deepEqual(visibleBatchProjectIds(['fitness.run_50m', 'fitness.height'], []), ['fitness.height']);
  assert.deepEqual(
    visibleBatchProjectIds(['fitness.run_50m', 'fitness.height'], [{ projectId: 'fitness.run_50m', status: 'measured' }]),
    ['fitness.run_50m', 'fitness.height']
  );
});
