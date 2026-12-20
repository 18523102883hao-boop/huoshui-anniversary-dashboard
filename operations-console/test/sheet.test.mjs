import test from 'node:test';
import assert from 'node:assert/strict';
import { sheetTemplate, readSheet } from '../src/sheet.mjs';
import { getProject, projectGroups } from '../src/projects.mjs';
import { normalizeProjectIds } from '../src/batch-core.mjs';
import { parseScore } from '../src/score-core.mjs';
const fitness = projectGroups()[0].projects;
const students = [{studentName:'同名',studentId:'001'}, {studentName:'同名',studentId:'002'}];
test('新批次仅允许现行项目，旧批次仍可读', () => {
  assert.equal(fitness.length,9);
  for (const code of ['fitness.vertical_jump_reach','fitness.shoulder_rotation_gap','fitness.run_50m','fitness.bmi']) {
    assert.ok(getProject(code));
    assert.throws(() => normalizeProjectIds([code]));
  }
  for (const grade of ['优','中','差']) assert.equal(parseScore('fitness.shoulder_flexibility',grade).value,grade);
  assert.throws(() => parseScore('fitness.shoulder_flexibility','40'));
  assert.equal(parseScore('fitness.vital_capacity','2500').displayValue,'2500');
});
test('上传模板按编号和批次匹配，空白跳过，同名和零分分别处理', () => {
  const projects = ['fitness.shoulder_flexibility','fitness.rope_1min'].map(getProject);
  const text = sheetTemplate('b', students, projects).replace('"b","",""', '"b","中","0"');
  const rows = readSheet(text,'b',students,projects);
  assert.deepEqual(rows.map(r => [r.studentId,r.score]), [['001','中'],['001','0']]);
  assert.throws(() => readSheet(text,'other',students,projects));
  assert.throws(() => readSheet(text.replace('ID-002','ID-001'),'b',students,projects));
  assert.throws(() => readSheet(text.replace('肩柔度','摸高'),'b',students,projects));
});
