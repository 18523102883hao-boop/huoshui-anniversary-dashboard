import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE) {
  throw new Error('请设置 PGLITE_MODULE 指向本地 @electric-sql/pglite 入口文件');
}

const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
const sql = (statement, params) => db.query(statement, params).then((result) => result.rows);

try {
  // 1. 初始化与生产一致的基础角色及上游合成表
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE authenticator;
    CREATE ROLE service_role;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit int, allowed_mime_types text[]);
    CREATE TABLE storage.objects (bucket_id text, name text);
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    CREATE TABLE public.staff (id text PRIMARY KEY, name text, active boolean, role text, is_test boolean);
    CREATE TABLE public.targets (id serial, staff_id text, period text, metric text, scope text, target_value numeric);
    CREATE TABLE public.worklogs (id serial, log_date date, staff_name text, metrics jsonb);
    CREATE TABLE public.wecom_deals (
      id serial, dept text, staff_name text, staff_raw text, deal_date date, slot integer,
      product text, attribute text, source text, card_type text, amount numeric,
      raw jsonb, synced_at timestamptz, UNIQUE (dept, staff_raw, deal_date, slot)
    );
    CREATE TABLE public.wecom_sync_meta (key text PRIMARY KEY, value jsonb, updated_at timestamptz);
  `);

  const runDeploy = async (name) => {
    await db.exec(await readFile(new URL('../deploy/' + name + '.sql', import.meta.url), 'utf8'));
  };
  const managerMigrationSql = await readFile(
    new URL('../sql/20261221_manager_daily_reports.sql', import.meta.url),
    'utf8'
  );

  // 2. 顺序执行全部 6 个既有迁移
  const existing = ['performance-upstream', 'tv-upstream', 'report-upstream', 'report-products', 'deals-reconcile', 'tasks-upstream'];
  for (const name of existing) {
    await runDeploy(name);
  }

  // 3. 首次执行并二次重放经理日报迁移，验证 100% 幂等
  await db.exec(managerMigrationSql);
  await db.exec(managerMigrationSql);

  // 4. 运行原有 deals-reconcile 门禁检查，确认与现有 16 个 RPC 零冲突
  await runDeploy('deals-reconcile-check');

  // 5. 校验 RLS 开启且无放开策略
  const rel = await sql(`
    SELECT c.relrowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'assessment_private' AND c.relname = 'manager_daily_reports'
  `);
  assert.deepEqual(rel, [{ relrowsecurity: true }], '必须启用 RLS');

  const policies = await sql(`
    SELECT policyname, roles::text[] AS roles
      FROM pg_policies
     WHERE schemaname = 'assessment_private' AND tablename = 'manager_daily_reports'
  `);
  assert.deepEqual(policies, [], '默认不得存在放开给 anon/manager/PUBLIC 的 policy');

  // 6. 校验既有 16 个 RPC 仍在且无冲突
  const existingRpcCount = await sql(`
    SELECT count(*)::int AS n
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'assessment_%'
  `);
  assert.ok(existingRpcCount[0].n >= 16, '现有 assessment_* RPC 不得减少');

  // 7. 验证写入角色 service_role 与 assessment_manager_reports_writer 的幂等 upsert
  const initialRows = [
    {
      manager_wecom_id: 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w',
      manager_name: '冯迪',
      dept: '泳训部',
      report_date: '2026-12-20',
      self_daily_sales: 2250,
      self_mtd_sales: 80000,
      self_monthly_target: 172300,
      today_work: '1.带领打电话给家长',
      tomorrow_plan: '休息',
      work_types: ['业绩追踪', '客户跟进', '学习'],
      estimated_hours: null,
      item_count: 3,
      saturation: '中',
      raw_record: { record_index: 1, had_fractional_time: false }
    },
    {
      manager_wecom_id: 'wo028pEAAAjtVMIIFREOFM-shnpSGfZg',
      manager_name: '傅岩珂',
      dept: '会籍部',
      report_date: '2026-12-20',
      self_daily_sales: 2898,
      self_mtd_sales: 111825,
      self_monthly_target: 170000,
      today_work: '今天休息',
      tomorrow_plan: '冲刺第三阶段目标',
      work_types: null,
      estimated_hours: null,
      item_count: 1,
      saturation: '低',
      raw_record: { record_index: 0, had_fractional_time: true }
    }
  ];

  await db.exec('SET ROLE service_role');
  const firstWrite = await sql(
    'SELECT public.assessment_upsert_manager_daily_reports($1::jsonb) AS result',
    [JSON.stringify(initialRows)]
  );
  assert.deepEqual(firstWrite[0].result, { upserted: 2, inserted: 2, updated: 0 });
  await db.exec('RESET ROLE');

  const beforeUpdate = await sql(`
    SELECT manager_wecom_id, created_at, updated_at
      FROM assessment_private.manager_daily_reports
     WHERE manager_wecom_id = 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w' AND report_date = '2026-12-20'
  `);

  // 专用写入角色重放并更新其中一条
  await db.exec('SET ROLE assessment_manager_reports_writer');
  const updatedRow = [{
    ...initialRows[0],
    self_daily_sales: 2300,
    today_work: '1.带领打电话给家长（更正）',
    work_types: ['业绩追踪']
  }];
  const secondWrite = await sql(
    'SELECT public.assessment_upsert_manager_daily_reports($1::jsonb) AS result',
    [JSON.stringify(updatedRow)]
  );
  assert.deepEqual(secondWrite[0].result, { upserted: 1, inserted: 0, updated: 1 });
  // 专用写入角色不能直读表，也不能调总监读 RPC
  await assert.rejects(sql('SELECT * FROM assessment_private.manager_daily_reports'), { code: '42501' });
  await assert.rejects(
    sql("SELECT public.assessment_director_manager_reports('2026-12-01', '2026-12-31')"),
    { code: '42501' }
  );
  await db.exec('RESET ROLE');

  const afterUpdate = await sql(`
    SELECT count(*)::int AS total,
           max(self_daily_sales)::text AS latest_sales,
           max(work_types) AS latest_types
      FROM assessment_private.manager_daily_reports
     WHERE manager_wecom_id = 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w' AND report_date = '2026-12-20'
  `);
  assert.equal(afterUpdate[0].total, 1);
  assert.equal(afterUpdate[0].latest_sales, '2300.00');
  assert.deepEqual(afterUpdate[0].latest_types, ['业绩追踪']);

  const totalCount = await sql('SELECT count(*)::int AS total FROM assessment_private.manager_daily_reports');
  assert.equal(totalCount[0].total, 2);

  const afterTimestamps = await sql(`
    SELECT created_at, updated_at
      FROM assessment_private.manager_daily_reports
     WHERE manager_wecom_id = 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w' AND report_date = '2026-12-20'
  `);
  assert.equal(afterTimestamps[0].created_at.toISOString(), beforeUpdate[0].created_at.toISOString());
  assert.ok(afterTimestamps[0].updated_at >= beforeUpdate[0].updated_at);

  // 8. 校验无权限角色全部被拒（anon / authenticated / assessment_manager_reader）
  for (const deniedRole of ['anon', 'authenticated', 'assessment_manager_reader']) {
    await db.exec(`SET ROLE ${deniedRole}`);
    await assert.rejects(sql('SELECT * FROM assessment_private.manager_daily_reports'), { code: '42501' });
    await assert.rejects(sql("SELECT public.assessment_upsert_manager_daily_reports('[]'::jsonb)"), { code: '42501' });
    await assert.rejects(sql("SELECT public.assessment_director_manager_reports('2026-12-01', '2026-12-31')"), { code: '42501' });
    await db.exec('RESET ROLE');
  }

  // 9. 校验总监只读角色仅可调用 read RPC，不可直查表或写入
  await db.exec('SET ROLE assessment_director_reader');
  await assert.rejects(sql('SELECT * FROM assessment_private.manager_daily_reports'), { code: '42501' });
  await assert.rejects(sql("SELECT public.assessment_upsert_manager_daily_reports('[]'::jsonb)"), { code: '42501' });
  const directorRead = await sql(
    "SELECT public.assessment_director_manager_reports('2026-12-01'::date, '2026-12-31'::date) AS result"
  );
  assert.equal(directorRead[0].result.count, 2);
  assert.equal(directorRead[0].result.rows[0].dept, '会籍部');
  assert.deepEqual(directorRead[0].result.rows[0].work_types, []);
  assert.equal(directorRead[0].result.rows[1].dept, '泳训部');
  assert.equal(directorRead[0].result.rows[1].self_daily_sales, 2300);

  // 无效日期区间报错 22023
  await assert.rejects(
    sql("SELECT public.assessment_director_manager_reports('2026-12-31'::date, '2026-12-01'::date)"),
    { code: '22023' }
  );
  await db.exec('RESET ROLE');

  // 10. 校验写入 RPC 非法输入报错 22023
  await db.exec('SET ROLE service_role');
  await assert.rejects(sql("SELECT public.assessment_upsert_manager_daily_reports('{}'::jsonb)"), { code: '22023' });
  await assert.rejects(
    sql('SELECT public.assessment_upsert_manager_daily_reports($1::jsonb)', [JSON.stringify([initialRows[0], initialRows[0]])]),
    { code: '22023' }
  );
  await assert.rejects(
    sql('SELECT public.assessment_upsert_manager_daily_reports($1::jsonb)', [JSON.stringify([{ ...initialRows[0], work_types: '业绩追踪' }])]),
    { code: '22023' }
  );
  await db.exec('RESET ROLE');

  // 11. 验证现有核心 RPC（snapshot 与 tasks_list）不受影响
  await db.exec('SET ROLE assessment_director_reader');
  const snap = await sql("SELECT public.assessment_director_snapshot('month', 'month') AS snap");
  assert.equal(snap[0].snap.scope, 'director');
  const tasks = await sql('SELECT public.assessment_director_tasks_list() AS tasks');
  assert.ok(tasks[0].tasks.counts !== undefined);
  await db.exec('RESET ROLE');

  console.log('manager_daily_reports PGlite verification passed (idempotent replay, RLS, RBAC, upsert, validation, zero regression)');
} finally {
  await db.close();
}
