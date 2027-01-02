// The production definitions stay in the private fixture directory, never in git.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const { PGLITE_MODULE, TARGETS_JSON, TARGETS_FUNCTION_FIXTURES } = process.env;
if (!PGLITE_MODULE || !TARGETS_JSON || !TARGETS_FUNCTION_FIXTURES) throw new Error('Missing private test fixture configuration');
const { PGlite } = await import(pathToFileURL(PGLITE_MODULE).href);
const db = new PGlite();
const sql = (text, args = []) => db.query(text,args).then((r) => r.rows);
try {
  await db.exec(`
    CREATE SCHEMA assessment_private;
    CREATE TABLE public.staff(id text,name text,role text,active boolean,is_test boolean);
    CREATE TABLE public.targets(id int,staff_id text,period text,metric text,scope text,target_value numeric,dept text);
    CREATE TABLE public.wecom_deals(id int,dept text,staff_name text,deal_date date,slot int,product text,card_type text,attribute text,amount numeric,synced_at timestamptz);
    CREATE TABLE public.worklogs(id int,log_date date,staff_name text,metrics jsonb,created_at timestamptz);
    CREATE TABLE public.wecom_sync_meta(key text,value jsonb,updated_at timestamptz);
    CREATE TABLE public.settings(key text,value text);
    CREATE TABLE assessment_private.staff_scope(scope text,staff_id text,display_label text,exclude_ranking boolean);
    CREATE TABLE assessment_private.annual_targets(scope text,department_role text,tier int,amount numeric);
    CREATE TABLE assessment_private.annual_personal_targets(scope text,staff_id text,amount numeric);
    CREATE TABLE assessment_private.workload_metrics(department_role text,metric text,display_order int);
    CREATE TABLE assessment_private.report_settings(singleton boolean,starts_on date);
    CREATE TABLE assessment_private.report_reconciled_days(day date);
    CREATE TABLE assessment_private.report_deals(dept text,staff_id text,deal_date date,product_name text,category text,attribute text,amount_cents bigint,revoked_at timestamptz,is_test boolean);
    CREATE FUNCTION public.assessment_sync_staff_roster() RETURNS jsonb LANGUAGE sql AS $$ SELECT '[]'::jsonb $$;
    INSERT INTO public.staff VALUES ('one','Synthetic A','sales',true,false),('two','Synthetic B','coach',true,false);
    INSERT INTO assessment_private.staff_scope VALUES ('manager','one',NULL,false);
  `);
  for (const filename of ['snapshot_reconciled.sql','snapshot.sql','assessment_sync_facts_tables.sql']) {
    await db.exec((await readFile(join(TARGETS_FUNCTION_FIXTURES, filename),'utf8'))+';');
  }
  const sourceSql = await readFile(new URL('../sql/20270102_targets_source.sql',import.meta.url),'utf8');
  const readersSql = await readFile(new URL('../sql/20270102_targets_readers.sql',import.meta.url),'utf8');
  const rollbackSql = await readFile(new URL('../sql/20270102_targets_readers_rollback.sql',import.meta.url),'utf8');
  await db.exec(sourceSql);
  const source=JSON.parse(await readFile(TARGETS_JSON,'utf8'));
  await sql('SELECT assessment_private.apply_department_targets_2027($1,$2::jsonb)',[source.source_sha256,JSON.stringify(source.rows)]);
  await db.exec(readersSql);
  await db.exec(readersSql);
  const checkScopeMonth = async (scope, month) => {
    const p = (await sql('SELECT assessment_private.target_policy_2027($1,$2::date) AS value', [scope, `2027-${String(month).padStart(2, '0')}-02`]))[0].value;
    const expectedDepts = scope === 'director' ? ['sales', 'coach', 'market', 'fitness'] : ['sales'];
    assert.deepEqual(Object.keys(p.monthlyTargets).sort(), [...expectedDepts].sort());
    assert.deepEqual(Object.keys(p.annualTargets).sort(), [...expectedDepts].sort());
    for (const dept of expectedDepts) {
      assert.equal(p.monthlyTargets[dept].length, 5);
      assert.equal(p.annualTargets[dept].length, 5);
      for (let i = 0; i < 5; i++) {
        const tier = 100 + i * 10;
        const row = source.rows.find((r) => r.scope === scope && r.department === dept && r.tier === tier && r.month === month);
        assert.equal(Number(p.monthlyTargets[dept][i]), row.amount_yuan);
        const yearSum = source.rows.filter((r) => r.scope === scope && r.department === dept && r.tier === tier).reduce((s, r) => s + r.amount_yuan, 0);
        assert.equal(Number(p.annualTargets[dept][i]), yearSum);
      }
    }
    return p;
  };
  for (const month of [1, 2]) {
    const dirPolicy = await checkScopeMonth('director', month);
    const mgrPolicy = await checkScopeMonth('manager', month);
    assert.equal(Number(dirPolicy.monthlyTargets.sales[4]), Number(dirPolicy.managerMonthlyTargets.sales[3]));
    assert.equal(Number(dirPolicy.monthlyTargets.coach[4]), Number(dirPolicy.managerMonthlyTargets.coach[3]));
    assert.deepEqual(Object.keys(dirPolicy.monthlyTargetsByMonth).length, 12);
    assert.deepEqual(Object.keys(dirPolicy.managerMonthlyTargetsByMonth).length, 12);
    assert.equal(Number(dirPolicy.monthlyTargetsByMonth['2027-02'].fitness[4]) !== Number(dirPolicy.managerMonthlyTargetsByMonth['2027-02'].fitness[4]), true);
    assert.deepEqual(mgrPolicy.managerMonthlyTargets, {});
    assert.deepEqual(mgrPolicy.monthlyTargetsByMonth, {});
    assert.deepEqual(mgrPolicy.managerMonthlyTargetsByMonth, {});
  }
  const factsJan = (await sql("SELECT public.assessment_sync_facts_tables('2027-01-01','2027-02-01') AS value"))[0].value;
  const factsFeb = (await sql("SELECT public.assessment_sync_facts_tables('2027-02-01','2027-03-01') AS value"))[0].value;
  const factsDec = (await sql("SELECT public.assessment_sync_facts_tables('2026-12-01','2027-01-01') AS value"))[0].value;
  assert.equal(factsJan.target_tiers.length, 40);
  assert.equal(factsFeb.target_tiers.length, 40);
  assert.equal(factsDec.target_tiers.length, 0);
  const year = (await sql("SELECT assessment_private.snapshot('director','year','month') AS value"))[0].value;
  assert.equal(year.policy.annualTargets.sales.length, 5);
  assert.equal(Number(year.policy.annualTargets.sales[4]), 3600000);
  assert.equal(Number(year.policy.annualTargets.coach[4]), 4520000);
  assert.equal(Number(year.policy.annualTargets.market[4]), 1400000);
  assert.equal(Number(year.policy.annualTargets.fitness[4]), 300000);
  const managerYear = (await sql("SELECT assessment_private.snapshot('manager','year','month') AS value"))[0].value;
  assert.deepEqual(Object.keys(managerYear.policy.annualTargets), ['sales']);
  assert.deepEqual(managerYear.policy.monthlyTargetsByMonth, {});
  assert.deepEqual(managerYear.policy.managerMonthlyTargetsByMonth, {});
  await db.exec(rollbackSql);
  const restored = await sql("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid='assessment_private.snapshot_reconciled(text,text,text)'::regprocedure");
  assert.equal(restored[0].h, '3c5dd373f51bf398c3e4481311f91e6b');
  const removedHelper = await sql("SELECT to_regprocedure('assessment_private.target_policy_2027(text,date)') AS oid");
  assert.equal(removedHelper[0].oid, null);
  await db.exec(readersSql);
  const replayed = (await sql("SELECT assessment_private.target_policy_2027('director','2027-01-02') AS value"))[0].value;
  assert.equal(Number(replayed.monthlyTargets.sales[4]), 90000);
  console.log('生产定义隔离重放、双角色目标、12月映射隔离、事实读取、回滚清理和二次重放通过');
} finally { await db.close(); }
