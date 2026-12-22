#!/usr/bin/env node
/**
 * 同步最小权限迁移 + 匿名读权限精准收回 PGlite 隔离实测（不连接任何线上库）：
 *   PGLITE_MODULE=/tmp/s4-pglite/node_modules/@electric-sql/pglite/dist/index.js node test/sync-least-privilege-db.mjs
 * 覆盖：迁移幂等、最小权限 RPC 授权矩阵（ingester/service_role）、事实表返回字段、
 *       workload upsert 幂等与整批拒绝、五张同步源表的 anon SELECT 收回、
 *       收权后 ingester RPC 仍可用且 匿名读取拒绝。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE) throw new Error('请设置 PGLITE_MODULE 指向本地 @electric-sql/pglite 入口文件');
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
const sql = (statement, params) => db.query(statement, params).then((result) => result.rows);
const one = async (statement, params) => (await sql(statement, params))[0];
let passed = 0;
function check(name, cond, detail = '') {
  if (!cond) throw new Error(`FAIL ${name} ${detail}`);
  passed += 1;
  console.log(`PASS ${name}${detail ? ' :: ' + detail : ''}`);
}

try {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE authenticator; CREATE ROLE service_role;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit int, allowed_mime_types text[]);
    CREATE TABLE storage.objects (bucket_id text, name text);
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    CREATE TABLE public.staff (id text PRIMARY KEY, name text, role text, sort int, active boolean, avatar text, is_test boolean);
    CREATE TABLE public.targets (id serial PRIMARY KEY, scope text, dept text, staff_id text, metric text, period text, target_value numeric);
    CREATE TABLE public.worklogs (id serial PRIMARY KEY, staff_name text, log_date date, metrics jsonb, created_at timestamptz DEFAULT now());
    CREATE TABLE public.settings (key text PRIMARY KEY, value text);
    CREATE TABLE public.deals (id serial PRIMARY KEY, staff_name text, amount numeric, voided boolean, created_at timestamptz DEFAULT now());
    CREATE TABLE public.products (id serial PRIMARY KEY, category text, name text, price numeric, active boolean);
    CREATE TABLE public.wecom_deals (
      id serial PRIMARY KEY, dept text, staff_name text, staff_raw text, deal_date date, slot integer,
      product text, attribute text, source text, card_type text, amount numeric,
      raw jsonb, synced_at timestamptz, UNIQUE (dept, staff_raw, deal_date, slot)
    );
    CREATE TABLE public.wecom_sync_meta (key text PRIMARY KEY, value jsonb, updated_at timestamptz);
    CREATE VIEW public.staff_public_view AS SELECT id, name FROM public.staff;
    INSERT INTO public.staff (id, name, role, sort, active, avatar, is_test) VALUES
      ('1', '合成员工甲', 'sales', 1, true, NULL, false),
      ('2', '合成员工乙', 'coach', 2, true, NULL, false),
      ('3', '停用员工', 'sales', 3, false, NULL, false),
      ('4', '测试', 'coach', 4, true, NULL, true);
    INSERT INTO public.targets (scope, dept, staff_id, metric, period, target_value) VALUES
      ('person', NULL, '1', '业绩', '2026-12', 30000);
    INSERT INTO public.worklogs (staff_name, log_date, metrics) VALUES
      ('合成员工甲', '2026-12-19', '{"电话":3}'::jsonb);
    INSERT INTO public.settings (key, value) VALUES ('show_deposit', '0');
    INSERT INTO public.wecom_deals (dept, staff_name, staff_raw, deal_date, slot, product, attribute, source, card_type, amount, raw, synced_at) VALUES
      ('会籍部', '合成员工甲', '合成员工甲', '2026-12-19', 1, '年卡', '新客', 'direct', '年卡', 2898.5, '{}'::jsonb, '2026-12-19T01:00:00Z');
    INSERT INTO public.wecom_sync_meta (key, value, updated_at) VALUES ('deals_last_sync', '{"rows":1}'::jsonb, '2026-12-19T01:00:00Z');
    INSERT INTO public.deals (staff_name, amount, voided) VALUES ('合成员工甲', 100, false);
    INSERT INTO public.products (category, name, price, active) VALUES ('会籍卡', '年卡', 2898.5, true);
  `);

  const runSqlFile = async (relative) => db.exec(await readFile(new URL(relative, import.meta.url), 'utf8'));
  const baseMigrations = [
    '../deploy/performance-upstream.sql', '../deploy/tv-upstream.sql', '../deploy/report-upstream.sql',
    '../deploy/report-products.sql', '../deploy/deals-reconcile.sql', '../deploy/tasks-upstream.sql',
    '../sql/20261221_manager_daily_reports.sql', '../sql/20261221_sales28_local_automation_grants.sql',
    '../sql/20261222_advisor_bridge_and_task_idempotency.sql'
  ];
  for (const file of baseMigrations) await runSqlFile(file);

  // 模拟生产遗留状态：8 张公开表与依赖视图仍对 anon/authenticated 授权，并残留 anon 策略与 deal-media 匿名存储策略
  const publicTables = ['deals', 'staff', 'products', 'targets', 'worklogs', 'settings', 'wecom_deals', 'wecom_sync_meta'];
  for (const table of publicTables) {
    await db.exec(`GRANT ALL ON TABLE public.${table} TO anon, authenticated;`);
    await db.exec(`DROP POLICY IF EXISTS ${table}_anon_all ON public.${table};`);
    await db.exec(`CREATE POLICY ${table}_anon_all ON public.${table} FOR ALL TO anon USING (true) WITH CHECK (true);`);
  }
  await db.exec('GRANT SELECT ON TABLE public.staff_public_view TO anon, authenticated;');
  await db.exec('GRANT SELECT (name) ON TABLE public.staff TO anon;');
  await db.exec(`CREATE POLICY deal_media_anon_insert ON storage.objects FOR INSERT TO anon WITH CHECK (bucket_id='deal-media' AND name LIKE 'deals/%');`);
  await db.exec(`CREATE POLICY deal_media_anon_select ON storage.objects FOR SELECT TO anon USING (bucket_id='deal-media' AND name LIKE 'deals/%');`);
  await db.exec('GRANT SELECT, INSERT ON TABLE storage.objects TO anon;');

  // 1) 最小权限 RPC 迁移：可执行两次（幂等），且此时不收回匿名权限
  const syncSql = await readFile(new URL('../sql/20261223_sync_least_privilege.sql', import.meta.url), 'utf8');
  await db.exec(syncSql);
  await db.exec(syncSql);
  check('sync_migration_idempotent_twice', true);
  for (const [role, fn] of [
    ['anon', 'public.assessment_sync_staff_roster()'],
    ['anon', 'public.assessment_sync_facts_tables(date,date)'],
    ['anon', 'public.assessment_sync_workload_upsert(jsonb)'],
    ['authenticated', 'public.assessment_sync_facts_tables(date,date)'],
    ['assessment_director_reader', 'public.assessment_sync_facts_tables(date,date)'],
    ['assessment_manager_reader', 'public.assessment_sync_workload_upsert(jsonb)'],
    ['assessment_advisor_bridge', 'public.assessment_sync_facts_tables(date,date)']
  ]) {
    const row = await one('SELECT has_function_privilege($1, $2, $3) AS allowed', [role, fn, 'EXECUTE']);
    check(`deny_${role}_${fn.split('.').pop().split('(')[0]}`, row.allowed === false);
  }
  for (const fn of [
    'public.assessment_sync_staff_roster()',
    'public.assessment_sync_facts_tables(date,date)',
    'public.assessment_sync_workload_upsert(jsonb)'
  ]) {
    for (const role of ['assessment_task_ingester', 'service_role']) {
      const row = await one('SELECT has_function_privilege($1, $2, $3) AS allowed', [role, fn, 'EXECUTE']);
      check(`allow_${role}_${fn.split('.').pop().split('(')[0]}`, row.allowed === true);
    }
  }
  check('anon_still_has_legacy_access_before_revoke', (await one(`SELECT has_table_privilege('anon', 'public.staff', 'SELECT') AS ok`)).ok === true);

  // 2) 以 assessment_task_ingester 角色实际调用最小权限 RPC
  await db.exec('SET ROLE assessment_task_ingester');
  const roster = (await one('SELECT public.assessment_sync_staff_roster() AS r')).r;
  check('ingester_roster_fields', Array.isArray(roster) && roster.length === 4 && roster[0].name === '合成员工甲'
    && Object.keys(roster[0]).sort().join(',') === 'active,id,is_test,name,role');
  const facts = (await one(`SELECT public.assessment_sync_facts_tables(DATE '2026-12-01', DATE '2027-01-01') AS r`)).r;
  check('ingester_facts_tables_fields',
    facts.staff.length === 4 && facts.wecom_deals.length === 1 && facts.wecom_deals[0].product === '年卡'
    && facts.worklogs.length === 1 && facts.worklogs[0].metrics['电话'] === 3
    && facts.targets.length === 1 && facts.targets[0].dept === null && facts.settings.length === 1
    && facts.wecom_sync_meta.length === 1 && facts.wecom_sync_meta[0].key === 'deals_last_sync');
  check('ingester_facts_no_raw_or_secret_fields',
    !('raw' in facts.wecom_deals[0]) && !('staff_raw' in facts.wecom_deals[0]) && !('avatar' in facts.staff[0]));
  await assert.rejects(() => sql(`SELECT public.assessment_sync_facts_tables(DATE '2026-12-01', DATE '2027-04-01')`), /无效的日期区间/);
  check('facts_range_guard', true);

  const upsert1 = (await one('SELECT public.assessment_sync_workload_upsert($1::jsonb) AS r', [JSON.stringify([
    { staff_name: '合成员工甲', log_date: '2026-12-20', role: 'sales', metrics: { 电话: 7, 到访: 2 } },
    { staff_name: '合成员工乙', log_date: '2026-12-20', role: 'coach', metrics: { 私教课: 1 } }
  ])])).r;
  check('ingester_upsert_count', upsert1.count === 2);
  const upsert2 = (await one('SELECT public.assessment_sync_workload_upsert($1::jsonb) AS r', [JSON.stringify([
    { staff_name: '合成员工甲', log_date: '2026-12-20', role: 'sales', metrics: { 电话: 9 } }
  ])])).r;
  await db.exec('RESET ROLE');
  const rowAfter = await one(`SELECT metrics FROM public.worklogs WHERE staff_name='合成员工甲' AND log_date='2026-12-20'`);
  const totalRows = await one(`SELECT count(*)::int AS c FROM public.worklogs WHERE log_date='2026-12-20'`);
  check('ingester_upsert_idempotent_update', upsert2.count === 1 && rowAfter.metrics['电话'] === 9 && totalRows.c === 2);
  await db.exec('SET ROLE assessment_task_ingester');
  await assert.rejects(() => sql('SELECT public.assessment_sync_workload_upsert($1::jsonb)', [JSON.stringify([
    { staff_name: '合成员工甲', log_date: '2026-12-21', role: 'sales', metrics: { 电话: 5 } },
    { staff_name: '测试', log_date: '2026-12-21', role: 'coach', metrics: { 私教课: 1 } }
  ])]), /员工或部门映射不匹配/);
  await assert.rejects(() => sql('SELECT public.assessment_sync_workload_upsert($1::jsonb)', [JSON.stringify([
    { staff_name: '停用员工', log_date: '2026-12-21', role: 'sales', metrics: {} }
  ])]), /员工或部门映射不匹配/);
  await assert.rejects(() => sql('SELECT public.assessment_sync_workload_upsert($1::jsonb)', [JSON.stringify([
    { staff_name: '合成员工甲', log_date: '2026-12-21', role: 'coach', metrics: {} }
  ])]), /员工或部门映射不匹配/);
  await db.exec('RESET ROLE');
  const noPartial = await one(`SELECT count(*)::int AS c FROM public.worklogs WHERE log_date='2026-12-21'`);
  check('ingester_upsert_batch_reject_no_partial_write', noPartial.c === 0);
  check('ingester_upsert_rejects_test_inactive_role_mismatch', true);

  // 3) 生产逐单 RPC：验证权限、原键幂等、无隐式删除及整批拒绝。
  const dealsMigration = '../sql/20261225_sync_deals_upsert.sql';
  await runSqlFile(dealsMigration);
  await runSqlFile(dealsMigration);
  const dealsSignature = 'public.assessment_sync_deals_upsert(date,date,jsonb,jsonb)';
  for (const role of ['anon', 'authenticated', 'service_role', 'assessment_task_ingester']) {
    const { allowed } = await one('SELECT has_function_privilege($1, $2, $3) AS allowed', [role, dealsSignature, 'EXECUTE']);
    check(`deals_upsert_${role}`, allowed === (role === 'assessment_task_ingester'));
  }
  const deal = { deal_date: '2026-12-19', dept: '会籍部', staff_name: '合成员工甲',
    staff_raw: '合成员工甲', slot: 2, product: '年卡', amount: 100, raw: {} };
  const writeDeals = rows => one(`SELECT public.assessment_sync_deals_upsert(
    DATE '2026-12-19', DATE '2026-12-19', $1::jsonb, '{}'::jsonb) AS result`, [JSON.stringify(rows)]);
  await db.exec('SET ROLE assessment_task_ingester');
  check('deals_upsert_first_receipt', (await writeDeals([deal])).result.rows === 1);
  const receipt = (await writeDeals([{ ...deal, amount: 120 }])).result;
  await assert.rejects(() => writeDeals([{ ...deal, amount: 130 }, { ...deal, slot: 3, staff_name: '测试' }]), /校验失败/);
  await assert.rejects(() => writeDeals([]), /无有效数据/);
  await db.exec('RESET ROLE');
  const dealRows = await sql('SELECT slot, amount FROM public.wecom_deals ORDER BY slot');
  const watermark = await one(`SELECT value FROM public.wecom_sync_meta WHERE key = 'deals_last_sync'`);
  check('deals_upsert_keeps_unsubmitted_rows_and_ignores_invalid_batch',
    dealRows.length === 2 && Number(dealRows[0].amount) === 2898.5 && Number(dealRows[1].amount) === 120);
  check('deals_upsert_watermark_matches_receipt', watermark.value.synced_at === receipt.synced_at && receipt.rows === 1);

  // 4) 精准收回五张同步源表的匿名读权限。
  const revokeMigration = '../sql/20261224_revoke_anon_public_reads.sql';
  await runSqlFile(revokeMigration);
  await runSqlFile(revokeMigration);
  const syncTables = ['staff', 'targets', 'worklogs', 'wecom_deals', 'wecom_sync_meta'];
  for (const table of publicTables) {
    const grants = await one(`SELECT has_any_column_privilege('anon', $1, 'SELECT') AS anon_read,
      has_table_privilege('anon', $1, 'INSERT') AS anon_insert,
      has_table_privilege('authenticated', $1, 'SELECT') AS authenticated_read`, [`public.${table}`]);
    check(`table_privileges_${table}`, grants.anon_read === !syncTables.includes(table)
      && grants.anon_insert && grants.authenticated_read);
    const policies = await sql(`SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename=$1`, [table]);
    check(`preserved_anon_policy_${table}`, policies.some(({ policyname }) => policyname === `${table}_anon_all`));
  }
  const storagePolicies = await sql(`SELECT policyname FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname LIKE 'deal_media_anon_%'`);
  check('preserved_storage_anon_policies', storagePolicies.length === 2);
  await db.exec('SET ROLE anon');
  await assert.rejects(() => sql('SELECT * FROM public.staff LIMIT 1'), /permission denied/i);
  await assert.rejects(() => sql('SELECT * FROM public.wecom_deals LIMIT 1'), /permission denied/i);
  await assert.rejects(() => sql(`SELECT public.assessment_sync_facts_tables(DATE '2026-12-01', DATE '2027-01-01')`), /permission denied/i);
  await db.exec('RESET ROLE');
  check('anon_direct_read_denied_after_revoke', true);

  await db.exec('SET ROLE assessment_task_ingester');
  const factsAfter = (await one(`SELECT public.assessment_sync_facts_tables(DATE '2026-12-01', DATE '2027-01-01') AS r`)).r;
  check('ingester_facts_works_after_revoke', factsAfter.wecom_deals.length === 2 && factsAfter.staff.length === 4);
  const upsertAfter = (await one('SELECT public.assessment_sync_workload_upsert($1::jsonb) AS r', [JSON.stringify([
    { staff_name: '合成员工乙', log_date: '2026-12-20', role: 'coach', metrics: { 私教课: 2 } }
  ])])).r;
  check('ingester_upsert_works_after_revoke', upsertAfter.count === 1);
  await db.exec('RESET ROLE');

  console.log(JSON.stringify({ passed, ok: true }));
} finally {
  await db.close();
}
