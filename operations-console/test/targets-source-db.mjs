// Run against disposable PGlite with PGLITE_MODULE and TARGETS_JSON set.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE || !process.env.TARGETS_JSON) throw new Error('PGLITE_MODULE and TARGETS_JSON are required');
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
try {
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE assessment_director_reader; CREATE ROLE assessment_manager_reader; CREATE SCHEMA assessment_private;');
  const migration = await readFile(new URL('../sql/20270102_targets_source.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  const source = JSON.parse(await readFile(process.env.TARGETS_JSON, 'utf8'));
  const query = (sql, params = []) => db.query(sql, params).then((result) => result.rows);
  const apply = (rows = source.rows) => query('SELECT assessment_private.apply_department_targets_2027($1,$2::jsonb) AS id', [source.source_sha256, JSON.stringify(rows)]);
  // RLS 开启 & 非授权角色无权读写表或执行函数
  const rls = await query("SELECT relname, relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='assessment_private' AND c.relname IN ('department_target_tiers','department_target_imports') ORDER BY relname");
  assert.deepEqual(rls.map((r) => [r.relname, r.relrowsecurity]), [['department_target_imports', true], ['department_target_tiers', true]]);
  for (const role of ['anon', 'authenticated', 'assessment_director_reader', 'assessment_manager_reader']) {
    assert.equal((await query("SELECT has_table_privilege($1,'assessment_private.department_target_tiers','SELECT,INSERT,UPDATE,DELETE') AS ok", [role]))[0].ok, false);
    assert.equal((await query("SELECT has_function_privilege($1,'assessment_private.apply_department_targets_2027(text,jsonb)','EXECUTE') AS ok", [role]))[0].ok, false);
  }
  // 1) 从空 2027 初始态导入 -> 回滚至空 2027 态
  await db.exec("INSERT INTO assessment_private.department_target_tiers VALUES (2026,'director','sales',100,1,123000)");
  const emptyImportId = (await apply())[0].id;
  assert(emptyImportId != null);
  assert.equal((await apply())[0].id, null);
  assert.equal(Number((await query('SELECT count(*) AS n FROM assessment_private.department_target_tiers WHERE target_year=2027'))[0].n), 480);
  await query('SELECT assessment_private.rollback_department_targets_2027($1)', [emptyImportId]);
  assert.equal(Number((await query('SELECT count(*) AS n FROM assessment_private.department_target_tiers WHERE target_year=2027'))[0].n), 0);
  assert.equal(Number((await query('SELECT amount_yuan FROM assessment_private.department_target_tiers WHERE target_year=2026'))[0].amount_yuan), 123000);
  // 2) 既有 2027 行场景：导入幂等、校验失败、单调性拒绝、冲突拒绝和回滚还原
  await db.exec("INSERT INTO assessment_private.department_target_tiers VALUES (2027,'director','sales',100,1,555000)");
  const first = (await apply())[0].id;
  assert(first != null);
  assert.equal((await apply())[0].id, null);
  assert.equal(Number((await query('SELECT count(*) AS n FROM assessment_private.department_target_tiers WHERE target_year=2027'))[0].n), 480);
  assert.equal(Number((await query('SELECT amount_yuan FROM assessment_private.department_target_tiers WHERE target_year=2026'))[0].amount_yuan), 123000);
  const wrong = source.rows.map((row) => ({ ...row }));
  wrong.find((row) => row.scope === 'director' && row.department === 'sales' && row.tier === 140 && row.month === 1).amount_yuan += 1000;
  await assert.rejects(apply(wrong));
  const nonMonotonic = source.rows.map((row) => ({ ...row }));
  const lo = nonMonotonic.find((row) => row.scope === 'director' && row.department === 'fitness' && row.tier === 100 && row.month === 1);
  const hi = nonMonotonic.find((row) => row.scope === 'director' && row.department === 'fitness' && row.tier === 110 && row.month === 1);
  const oldLo = lo.amount_yuan;
  lo.amount_yuan = hi.amount_yuan + 1000;
  await assert.rejects(apply(nonMonotonic), /Target reconciliation failed/);
  lo.amount_yuan = oldLo;
  await db.exec("UPDATE assessment_private.department_target_tiers SET amount_yuan=amount_yuan+1000 WHERE target_year=2027 AND scope='director' AND department='sales' AND tier=100 AND month=1");
  await assert.rejects(query('SELECT assessment_private.rollback_department_targets_2027($1)', [first]), /changed since import/);
  await db.exec("UPDATE assessment_private.department_target_tiers SET amount_yuan=amount_yuan-1000 WHERE target_year=2027 AND scope='director' AND department='sales' AND tier=100 AND month=1");
  await query('SELECT assessment_private.rollback_department_targets_2027($1)', [first]);
  const restored = await query('SELECT target_year,amount_yuan FROM assessment_private.department_target_tiers ORDER BY target_year');
  assert.deepEqual(restored.map((x) => [x.target_year, Number(x.amount_yuan)]), [[2026,123000],[2027,555000]]);
  await assert.rejects(query('SELECT assessment_private.rollback_department_targets_2027($1)', [first]), /already rolled back/);
  console.log('迁移重放、RLS/ACL、空态回滚、导入幂等、单调性校验、冲突拒绝和回滚通过');
} finally {
  await db.close();
}
