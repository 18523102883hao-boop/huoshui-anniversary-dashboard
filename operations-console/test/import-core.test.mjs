import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDelimited, validateRows, summarize, toCsv, normalizeDate } from '../src/import-core.mjs';

test('解析 Excel 制表符并保留馆内编号前导零', () => {
  const parsed = parseDelimited('学员匹配码\t测评日期\t项目代码\t测次序号\t状态\t数值\t单位\n0007\t2026/11/21\tswim.freestyle.50m\t1\t有效\t45.2\t秒\n');
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].student_code, '0007');
  assert.equal(parsed.rows[0].unit, '秒');
});

test('有效记录必须有数值和单位；肩柔度用优中差且不需要单位', () => {
  const rows = validateRows([
    { student_code: '0001', measured_date: '2026-11-21', project_code: 'swim.freestyle.50m', attempt_no: '1', status: '有效', value: '45', unit: '秒' },
    { student_code: '0002', measured_date: '2026-11-21', project_code: 'swim.freestyle.50m', attempt_no: '1', status: '有效', value: '', unit: '秒' },
    { student_code: '0003', measured_date: '2026-11-21', project_code: 'fitness.shoulder_flexibility', attempt_no: '1', status: '有效', value: '优', unit: '' }
  ], { today: '2026-11-21' });
  assert.equal(rows[0].errors.length, 0);
  assert(rows[1].errors.some(error => error.field === 'value'));
  assert.equal(rows[2].errors.length, 0);
});

test('重复的学员/日期/项目/测次被定位；缺测保留原因', () => {
  const rows = validateRows([
    { student_code: '0001', measured_date: '2026-11-21', project_code: 'swim.freestyle.50m', attempt_no: '1', status: '有效', value: '45', unit: '秒' },
    { student_code: '0001', measured_date: '2026-11-21', project_code: 'swim.freestyle.50m', attempt_no: '1', status: '有效', value: '44', unit: '秒' },
    { student_code: '0002', measured_date: '2026-11-21', project_code: 'swim.freestyle.50m', attempt_no: '1', status: '无法完成', invalid_reason: '临时不适' }
  ], { today: '2026-11-21' });
  assert(rows[1].errors.some(error => error.message.includes('重复')));
  assert.equal(rows[2].errors.length, 0);
  assert.deepEqual(summarize(rows), { total: 3, complete: 1, explained: 1, errors: 1, pending: 0 });
});

test('日期支持 Excel 序号/斜杠，导出保持标准表头', () => {
  assert.equal(normalizeDate('46300'), '2026-10-05');
  assert.equal(normalizeDate('2026/11/02'), '2026-11-02');
  const csv = toCsv([{ student_code: '0001', measured_date: '2026-11-21', package_code: '', project_code: 'swim.freestyle.50m', attempt_no: '1', status: '有效', value: '45.2', unit: '秒', student_name: '小林', guardian_phone: '', invalid_reason: '' }]);
  assert(csv.startsWith('学员匹配码,测评日期,包代码,项目代码'));
  assert(csv.includes('0001,2026-11-21'));
});
