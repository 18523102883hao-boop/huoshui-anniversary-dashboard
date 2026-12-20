import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSheetCsv } from '../web/src/lib/csv.ts';

const projects = [{ code: 'fitness.shoulder_flexibility', name: '肩柔度', inputFormat: 'choice' }];
const students = [{ id: 'one', name: '李同学' }, { id: 'two', name: '吴同学' }, { id: 'three', name: '吴同学' }];
const head = '学员姓名,肩柔度（优/中/差）';

test('accepts a name-only CSV and defers ambiguous names for explicit selection', () => {
  const result = parseSheetCsv(head + '\n李同学,优\n吴同学,中\n空行,', 'batch', projects, students);
  assert.deepEqual(result.entries.map(row => row.studentId), ['one']);
  assert.deepEqual(result.conflicts.map(({row,candidates}) => [row,candidates.map(item => item.id)]), [[3,['two','three']]]);
  assert.equal(result.errors.length, 0);
  const resolved = parseSheetCsv(head + '\n李同学,优\n吴同学,中', 'batch', projects, students, {3:'three'});
  assert.deepEqual(resolved.entries.map(row => row.studentId), ['one','three']);
});

test('accepts old templates, rejects mismatches, and detects duplicate writes', () => {
  const old = '学员编号,学员姓名,批次编号,肩柔度（优/中/差）';
  assert.equal(parseSheetCsv(old + '\nID-two,吴同学,batch,中','batch',projects,students).entries[0].studentId,'two');
  assert.equal(parseSheetCsv(old + '\n,李同学,batch,优','batch',projects,students).entries[0].studentId,'one');
  for (const row of ['ID-two,李同学,batch,优',',李同学,other,优','ID-foreign,李同学,batch,优']) {
    assert.equal(parseSheetCsv(old + '\n' + row,'batch',projects,students).errors.length,1);
  }
  const result = parseSheetCsv(head + '\n李同学,优\n李同学,差\n不存在,中','batch',projects,students);
  assert.deepEqual(result.errors.map(row => row.row),[3,4]);
});

test('mini-program export includes the resolved ID and canonical value, without requiring a code in the input', async () => {
  const { buildImportVolumes } = await import('../web/src/lib/csv.ts');
  const project = { code:'swim.freestyle.50m', unit:'s', unitLabel:'秒' };
  const detail = {
    batch: { businessDate:'2026-11-30', name:'测试' },
    stats: {
      students:[{studentId:'002', studentName:'吴同学'}],
      latestEntries:[{studentId:'002',projectId:project.code,attemptNo:1,status:'measured',value:62.35,displayValue:'1分02.4秒'}]
    }
  };
  const [volume] = buildImportVolumes(detail, new Map([[project.code,project]]));
  assert.match(volume.content, /\r\n002,2026-11-30,,swim.freestyle.50m,1,有效,62.35,秒,吴同学/);
});

test('template includes birthDate/age columns and safely parses flexible backfill without clearing existing data', async () => {
  const { buildTemplateCsv } = await import('../web/src/lib/csv.ts');
  const richStudents = [
    { id: 's1', name: '张一', birthDate: '2018-05-01', age: 8 },
    { id: 's2', name: '李二', birthDate: '', age: null },
    { id: 's3', name: '王三', birthDate: '', age: null }
  ];
  const tpl = buildTemplateCsv('b1', projects, richStudents);
  assert.match(tpl, /学员姓名,出生日期（如2018-05-01）,年龄（岁）,批次编号,肩柔度（优\/中\/差）/);
  assert.match(tpl, /张一,2018-05-01,8,b1,/);
  assert.match(tpl, /李二,,,b1,/);

  // 1) 张一留空不清空已有资料；2) 李二用斜杠日期 + 无成绩也能识别为资料补全；3) 王三只填年龄「9岁」+ 成绩
  const csv = [
    '学员姓名,出生日期（如2018-05-01）,年龄（岁）,批次编号,肩柔度（优/中/差）',
    '张一,,,b1,优',
    '李二,2017/9/5,,b1,',
    '王三,,9岁,b1,中'
  ].join('\n');
  const parsed = parseSheetCsv(csv, 'b1', projects, richStudents);
  assert.equal(parsed.errors.length, 0);
  assert.deepEqual(parsed.entries.map((row) => [row.studentId, row.score]), [['s1', '优'], ['s3', '中']]);
  assert.deepEqual(
    parsed.profileUpdates.map((row) => ({ studentId: row.studentId, birthDate: row.birthDate, age: row.age })),
    [
      { studentId: 's2', birthDate: '2017-09-05', age: undefined },
      { studentId: 's3', birthDate: undefined, age: 9 }
    ]
  );

  // 4) 8位紧凑数字日期与非法日期报错
  const compact = parseSheetCsv(
    '学员姓名,出生日期,年龄,肩柔度（优/中/差）\n李二,20180501,,\n王三,2018-02-30,,',
    'b1', projects, richStudents
  );
  assert.equal(compact.profileUpdates.length, 1);
  assert.equal(compact.profileUpdates[0].birthDate, '2018-05-01');
  assert.equal(compact.errors.length, 1);
  assert.match(compact.errors[0].message, /第 3 行/);
});

test('roster profile CSV export/import supports missing-profile template and name-only sheets, plus score plausibility checks', async () => {
  const { buildMissingProfileTemplateCsv, parseRosterProfileCsv } = await import('../web/src/lib/csv.ts');
  const { checkScorePlausibility } = await import('../web/src/lib/plausibility.ts');

  const roster = [
    { id: 's1', name: '张一', coachName: '陈教练', gender: 'male', birthDate: '', age: null },
    { id: 's2', name: '李二', coachName: '陈教练', gender: '', birthDate: '2018-05-01', age: 8 },
    { id: 's3', name: '王重名', coachName: '陈教练', gender: 'female', birthDate: '', age: null },
    { id: 's4', name: '王重名', coachName: '林教练', gender: 'male', birthDate: '', age: null }
  ];
  const tpl = buildMissingProfileTemplateCsv([roster[0]]);
  assert.match(tpl, /学员编号,学员姓名,归属教练,性别（男\/女）,出生日期（如2018-05-01）,年龄（岁）/);
  assert.match(tpl, /ID-s1,张一,陈教练,男,,/);

  // 教务花名册（纯姓名 + 出生日期）：张一补生日、李二留空不清空、王重名进重名确认
  const parsed = parseRosterProfileCsv(
    '学员姓名,出生日期,性别\n张一,2017/8/9,\n李二,,女\n王重名,20190304,',
    roster
  );
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.updates.length, 2);
  assert.deepEqual(parsed.updates.map((u) => [u.studentId, u.birthDate || '', u.gender || '']), [
    ['s1', '2017-08-09', ''],
    ['s2', '', 'female']
  ]);
  assert.equal(parsed.conflicts.length, 1);
  assert.equal(parsed.conflicts[0].name, '王重名');

  const resolved = parseRosterProfileCsv(
    '学员姓名,出生日期\n王重名,20190304',
    roster,
    { 2: 's4' }
  );
  assert.equal(resolved.conflicts.length, 0);
  assert.equal(resolved.updates[0].studentId, 's4');
  assert.equal(resolved.updates[0].birthDate, '2019-03-04');

  // 体测数值防呆
  assert.equal(checkScorePlausibility('fitness.height', '135').unusual, false);
  assert.equal(checkScorePlausibility('fitness.height', '1750').unusual, true);
  assert.match(checkScorePlausibility('fitness.height', '1750').message, /肺活量/);
  assert.equal(checkScorePlausibility('fitness.vital_capacity', '135').unusual, true);
});
