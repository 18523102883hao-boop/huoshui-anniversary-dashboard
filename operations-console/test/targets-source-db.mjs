// Run against disposable PGlite with PGLITE_MODULE and TARGETS_JSON set.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE || !process.env.TARGETS_JSON) throw new Error('PGLITE_MODULE and TARGETS_JSON are required');
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
try {
  await db.exec('CREATE SCHEMA assessment_private');
  const migration = await readFile(new URL('../sql/20270102_targets_source.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  const source = JSON.parse(await readFile(process.env.TARGETS_JSON, 'utf8'));
  const query = (sql, params = []) => db.query(sql, params).then((result) => result.rows);
  const apply = (rows = source.rows) => query('SELECT assessment_private.apply_department_targets_2027($1,$2::jsonb) AS id', [source.source_sha256, JSON.stringify(rows)]);
  await db.exec("INSERT INTO assessment_private.department_target_tiers VALUES (2026,'director','sales',100,1,123000), (2027,'director','sales',100,1,555000)");
  const first = (await apply())[0].id;
  assert(first != null);
  assert.equal((await apply())[0].id, null);
  assert.equal(Number((await query('SELECT count(*) AS n FROM assessment_private.department_target_tiers WHERE target_year=2027'))[0].n), 480);
  assert.equal(Number((await query('SELECT amount_yuan FROM assessment_private.department_target_tiers WHERE target_year=2026'))[0].amount_yuan), 123000);
  const wrong = source.rows.map((row) => ({ ...row }));
  wrong.find((row) => row.scope === 'director' && row.department === 'sales' && row.tier === 140 && row.month === 1).amount_yuan += 1000;
  await assert.rejects(apply(wrong));
  await db.exec("UPDATE assessment_private.department_target_tiers SET amount_yuan=amount_yuan+1000 WHERE target_year=2027 AND scope='director' AND department='sales' AND tier=100 AND month=1");
  await assert.rejects(query('SELECT assessment_private.rollback_department_targets_2027($1)', [first]), /changed since import/);
  await db.exec("UPDATE assessment_private.department_target_tiers SET amount_yuan=amount_yuan-1000 WHERE target_year=2027 AND scope='director' AND department='sales' AND tier=100 AND month=1");
  await query('SELECT assessment_private.rollback_department_targets_2027($1)', [first]);
  const restored = await query('SELECT target_year,amount_yuan FROM assessment_private.department_target_tiers ORDER BY target_year');
  assert.deepEqual(restored.map((x) => [x.target_year, Number(x.amount_yuan)]), [[2026,123000],[2027,555000]]);
  await assert.rejects(query('SELECT assessment_private.rollback_department_targets_2027($1)', [first]), /already rolled back/);
  console.log('迁移重放、导入幂等、校验失败、冲突拒绝和回滚通过');
} finally {
  await db.close();
}
