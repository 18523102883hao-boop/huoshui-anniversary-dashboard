import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeCloud } from './support/fake-cloudbase.cjs';
import { submitWebAssessmentSync, getWebAssessmentSyncJobs } from '../gateway/lib/sync.cjs';
import { AssessmentImportService } from '../../coachmate-api/dist/src/assessment-import.js';
import { CloudbaseAssessmentImportStore } from '../../coachmate-api/dist/src/assessment-import-store.js';
import { CloudbaseAssessmentStudentReader } from '../../coachmate-api/dist/src/assessment-store.js';
import { CloudbaseAssessmentWorklistStore } from '../../coachmate-api/dist/src/assessment-worklist-store.js';

const actor = {actorId:'admin',role:'admin',authenticated:true,boundStudentIds:[]};
const batch = {id:'batch1',businessDate:'2026-11-28'};
const now = new Date('2026-11-30T07:00:00Z');
const entries = [
  {id:'web-height',studentId:'s1',projectId:'fitness.height',rawInput:'132.5',attemptNo:1,status:'measured'},
  {id:'web-shoulder',studentId:'s1',projectId:'fitness.shoulder_flexibility',rawInput:'中',attemptNo:1,status:'measured'}
];

test('网页保存成绩进入正式导入队列，小程序场次读取器可查到，重试不新增', async () => {
  const fake = createFakeCloud({data:{students:[{_id:'s1',coachId:'coach1',name:'测试'}]}});
  const database = {
    ...fake.db,
    collection(name) {
      const query = fake.db.collection(name);
      return {...query, doc(id) {
        const ref = query.doc(id);
        return {...ref, async get() {
          try { return await ref.get(); }
          catch (error) {
            if (error.code === 'DATABASE_DOCUMENT_NOT_EXIST') return {data:null};
            throw error;
          }
        }};
      }, where: condition => query.where(condition)};
    }
  };
  const input = {database,actor,batch,entries,studentIds:['s1'],now};
  const first = await submitWebAssessmentSync(input);
  assert.equal(first.jobs[0].status, 'ready');
  assert.equal((await submitWebAssessmentSync(input)).jobs[0].jobId,first.jobs[0].jobId);
  const unauthorized = await submitWebAssessmentSync({...input,actor:{...actor,actorId:'coach2',role:'coach'}});
  assert.equal(unauthorized.jobs.length,0);
  const worker = new AssessmentImportService({
    store:new CloudbaseAssessmentImportStore(database),
    students:new CloudbaseAssessmentStudentReader(database),
    clock:{now:()=>now},ownerId:'test-worker'
  });
  assert.equal((await worker.tick()).committed,2);
  const status = await getWebAssessmentSyncJobs(database,actor,batch,[first.jobs[0].jobId]);
  assert.equal(status.jobs[0].status,'succeeded');
  const worklist = new CloudbaseAssessmentWorklistStore(database);
  const {sessions} = await worklist.listSessions({
    studentId:'s1',ownerCoachId:'coach1',statuses:['in_progress'],
    fromBusinessDate:null,toBusinessDateExclusive:null,after:null,limit:10
  });
  assert.equal(sessions.length,1);
  assert.equal(sessions[0].businessDate,batch.businessDate);
  assert.equal(fake.dump('assessment_attempts').find(row=>row.projectId==='fitness.shoulder_flexibility').rawInput,'中');
  assert.equal(fake.dump('assessment_projections').length,2);
  const repeat = await submitWebAssessmentSync(input);
  assert.equal(repeat.alreadySynced,2);
  assert.equal(repeat.jobs.length,0);
  const conflict = await submitWebAssessmentSync({...input,entries:[{...entries[0],rawInput:'140'}]});
  assert.equal(conflict.jobs.length,0);
  assert.equal(conflict.issues.length,1);
  assert.equal(fake.dump('assessment_attempts').length,2);
});
