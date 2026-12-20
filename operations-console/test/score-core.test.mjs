import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScore, validateStatus } from '../src/score-core.mjs';

test('parses swim seconds and minute notation into canonical seconds', () => {
  assert.deepEqual(parseScore('swim.freestyle.50m', '45.2'), { value: 45.2, displayValue: '45.2秒', unit: 's', inputUnit: 's', valueType: 'time' });
  assert.equal(parseScore('swim.freestyle.100m', '1:02.35').value, 62.35);
});

test('keeps choice projects as catalog choices without a unit', () => {
  const parsed = parseScore('fitness.shoulder_flexibility', '优');
  assert.equal(parsed.value, '优');
  assert.equal(parsed.unit, null);
  assert.throws(() => parseScore('fitness.shoulder_flexibility', '优秀'), /优、中、差/);
});

test('rejects missing, non-numeric, zero and negative scores according to the catalog', () => {
  assert.throws(() => parseScore('fitness.height', ''), /请填写/);
  assert.throws(() => parseScore('fitness.height', 'abc'), /十进制/);
  assert.throws(() => parseScore('fitness.height', '0'), /不允许 0/);
  assert.throws(() => parseScore('fitness.height', '-1'), /负值/);
  assert.throws(() => parseScore('fitness.height', '172.34'), /最多允许 1 位小数/);
});

test('requires a reason when a project is not measured', () => {
  assert.equal(validateStatus('measured', ''), 'measured');
  assert.throws(() => validateStatus('unable', ''), /原因/);
  assert.equal(validateStatus('skipped', '伤病'), 'skipped');
});
