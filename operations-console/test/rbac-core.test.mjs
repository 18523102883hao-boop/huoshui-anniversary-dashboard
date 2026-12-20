import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isStudentOwnedByCoach, isStudentOwnedByAnyCoach, ownedStudentIdSet,
  canActorViewBatch, sliceBatchForActor, assertStudentOwnedByActor, isAdminActor
} from '../src/rbac-core.mjs';

const admin = { id: 'u_admin', role: 'admin', isAdmin: true };
const coach = { id: 'c1', role: 'coach', isAdmin: false };

test('学员归属兼容 coachId 与 coachIds', () => {
  assert.equal(isStudentOwnedByCoach({ coachId: 'c1' }, 'c1'), true);
  assert.equal(isStudentOwnedByCoach({ coachIds: ['c2', 'c1'] }, 'c1'), true);
  assert.equal(isStudentOwnedByCoach({ coachId: 'c2', coachIds: ['c2'] }, 'c1'), false);
  assert.equal(isStudentOwnedByCoach(null, 'c1'), false);
  assert.equal(isStudentOwnedByCoach({ coachId: 'c1' }, ''), false);
  assert.equal(isStudentOwnedByAnyCoach({ coachIds: ['c9', 'c1'] }, ['c2', 'c1']), true);
  assert.equal(ownedStudentIdSet([{ id: 's1', coachId: 'c1' }, { id: 's2', coachId: 'c2' }], 'c1').has('s1'), true);
});

test('批次可见性四类分支', () => {
  const owned = new Set(['s1']);
  assert.equal(canActorViewBatch(admin, { studentIds: ['s9'], scope: { type: 'all' } }, new Set()), true);
  assert.equal(canActorViewBatch(coach, { ownerCoachId: 'c1', studentIds: [] }, new Set()), true);
  assert.equal(canActorViewBatch(coach, { ownerCoachId: 'admin', scope: { type: 'all' }, studentIds: ['s1', 's9'] }, owned), true);
  assert.equal(canActorViewBatch(coach, { ownerCoachId: 'admin', scope: { type: 'all' }, studentIds: ['s9'] }, owned), false);
  assert.equal(canActorViewBatch(coach, { ownerCoachId: 'admin', scope: { type: 'coaches', coachIds: ['c1'] }, studentIds: [] }, new Set()), true);
  assert.equal(canActorViewBatch(coach, { ownerCoachId: 'admin', scope: { type: 'coaches', coachIds: ['c2'] }, studentIds: ['s9'] }, owned), false);
  assert.equal(canActorViewBatch(null, {}, new Set()), false);
});

test('管理员切片保留全量并包含教练分工', () => {
  const batch = { studentIds: ['s1', 's2'], scope: { type: 'all' } };
  const rows = [{ id: 's1', coachId: 'c1' }, { id: 's2', coachId: 'c2' }];
  const entries = [{ studentId: 's1' }, { studentId: 's2' }];
  const sliced = sliceBatchForActor({ actor: admin, batch, studentRows: rows, entries });
  assert.deepEqual(sliced.studentIds, ['s1', 's2']);
  assert.equal(sliced.entries.length, 2);
  assert.equal(sliced.includeCoachBreakdown, true);
});

test('教练切片只留本人学员，统计口径不暴露教练分工', () => {
  const batch = { studentIds: ['s1', 's2', 's3'], scope: { type: 'all' } };
  const rows = [{ id: 's1', coachId: 'c1' }, { id: 's2', coachId: 'c2' }, { id: 's3', coachIds: ['c1'] }];
  const entries = [{ studentId: 's1' }, { studentId: 's2' }, { studentId: 's3' }, { studentId: 's3' }];
  const sliced = sliceBatchForActor({ actor: coach, batch, studentRows: rows, entries });
  assert.deepEqual(sliced.studentIds, ['s1', 's3']);
  assert.deepEqual(sliced.entries.map((entry) => entry.studentId), ['s1', 's3', 's3']);
  assert.equal(sliced.includeCoachBreakdown, false);
});

test('写操作归属断言：教练只能操作本人学员，管理员放行', () => {
  assert.equal(assertStudentOwnedByActor({ coachId: 'c1' }, coach), true);
  assert.throws(() => assertStudentOwnedByActor({ coachId: 'c2' }, coach), (error) => error.status === 403 && error.code === 'FORBIDDEN');
  assert.equal(assertStudentOwnedByActor({ coachId: 'c2' }, admin), true);
  assert.equal(isAdminActor({ role: 'admin' }), true);
  assert.equal(isAdminActor({ role: 'coach', isAdmin: true }), true);
  assert.equal(isAdminActor({ role: 'coach' }), false);
});
