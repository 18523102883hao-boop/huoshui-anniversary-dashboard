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

  // 12. 顺序执行并双次幂等重放 Sales 28 本机自动化最小权限迁移
  const localGrantsSql = await readFile(
    new URL('../sql/20261221_sales28_local_automation_grants.sql', import.meta.url),
    'utf8'
  );
  await db.exec(localGrantsSql);
  await db.exec(localGrantsSql);

  // 准备 staff、report_deals 与 report_reconciled_days 夹具
  await db.exec(`
    INSERT INTO public.staff (id, name, active, role, is_test) VALUES
      ('1', '朱宇', true, 'sales', false),
      ('14', '冯迪', true, 'coach', false),
      ('21', '测试账号', true, 'sales', true)
    ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_test = EXCLUDED.is_test;

    INSERT INTO assessment_private.report_reconciled_days (day, synced_at)
    VALUES ('2026-12-19', '2026-12-20T08:00:00+08:00')
    ON CONFLICT (day) DO UPDATE SET synced_at = EXCLUDED.synced_at;

    INSERT INTO assessment_private.report_deals (
      id, actor_id, staff_id, request_id, input, dept, product_name, category,
      amount_cents, quantity, deal_type, attribute, is_test, deal_date, created_at, revoked_at
    ) VALUES
      ('11111111-1111-1111-1111-111111111111', 'actor_secret_1', '1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', '{"secret":"raw1"}'::jsonb,
       '会籍部', '年卡', '会籍卡', 289800, 1, 'new', '新客', false, '2026-12-19', '2026-12-19T10:00:00+08:00', NULL),
      ('22222222-2222-2222-2222-222222222222', 'actor_secret_2', '14', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2', '{"secret":"raw2"}'::jsonb,
       '泳训部', '私教课', '泳训课', 225000, 1, 'renewal', '老客', false, '2026-12-20', '2026-12-20T15:00:00+08:00', NULL),
      ('33333333-3333-3333-3333-333333333333', 'actor_secret_3', '21', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3', '{"secret":"raw3"}'::jsonb,
       '会籍部', '测试卡', '会籍卡', 9900, 1, 'new', '新客', true, '2026-12-20', '2026-12-20T16:00:00+08:00', NULL),
      ('44444444-4444-4444-4444-444444444444', 'actor_secret_4', '1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4', '{"secret":"raw4"}'::jsonb,
       '会籍部', '撤销卡', '会籍卡', 50000, 1, 'new', '新客', false, '2026-12-20', '2026-12-20T17:00:00+08:00', '2026-12-20T18:00:00+08:00')
    ON CONFLICT (id) DO NOTHING;
  `);

  // 13. 验证 assessment_task_ingester 拥有且仅拥有授权的 4 个 RPC
  await db.exec('SET ROLE assessment_task_ingester');
  const ingesterUpsert = await sql(
    'SELECT public.assessment_upsert_manager_daily_reports($1::jsonb) AS result',
    [JSON.stringify([updatedRow[0]])]
  );
  assert.equal(ingesterUpsert[0].result.upserted, 1);

  const ingesterMgrRead = await sql(
    "SELECT public.assessment_director_manager_reports('2026-12-01'::date, '2026-12-31'::date) AS result"
  );
  assert.equal(ingesterMgrRead[0].result.count, 2);

  const ingesterTasksList = await sql('SELECT public.assessment_director_tasks_list() AS result');
  assert.ok(ingesterTasksList[0].result.counts !== undefined);

  const ingesterDeals = await sql(
    "SELECT public.assessment_sales28_report_deals('2026-12-14'::date, '2026-12-21'::date) AS result"
  );
  const dealsArr = ingesterDeals[0].result;
  assert.equal(dealsArr.length, 2, '应剔除 is_test=true 与 revoked_at IS NOT NULL 记录');
  assert.equal(dealsArr[0].deal_date, '2026-12-19');
  assert.equal(dealsArr[0].staff_name, '朱宇');
  assert.equal(dealsArr[0].is_reconciled, true);
  assert.equal(dealsArr[1].deal_date, '2026-12-20');
  assert.equal(dealsArr[1].staff_name, '冯迪');
  assert.equal(dealsArr[1].is_reconciled, false);
  const expectedKeys = [
    'amount_cents', 'attribute', 'category', 'created_at', 'deal_date',
    'deal_type', 'dept', 'id', 'is_reconciled', 'product_name',
    'quantity', 'staff_id', 'staff_name'
  ];
  for (const row of dealsArr) {
    assert.deepEqual(Object.keys(row).sort(), expectedKeys);
    assert.equal('actor_id' in row, false);
    assert.equal('input' in row, false);
  }

  // 空区间返回 []
  const emptyDeals = await sql(
    "SELECT public.assessment_sales28_report_deals('2026-11-01'::date, '2026-11-10'::date) AS result"
  );
  assert.deepEqual(emptyDeals[0].result, []);

  // 超 62 天、倒序、NULL 报错 22023
  await assert.rejects(
    sql("SELECT public.assessment_sales28_report_deals('2026-10-01'::date, '2026-12-21'::date)"),
    { code: '22023' }
  );
  await assert.rejects(
    sql("SELECT public.assessment_sales28_report_deals('2026-12-21'::date, '2026-12-14'::date)"),
    { code: '22023' }
  );
  await assert.rejects(
    sql('SELECT public.assessment_sales28_report_deals(NULL::date, NULL::date)'),
    { code: '22023' }
  );

  // 禁止项：仍无权调用 mutate / report / tv_manage_devices 以及无权直查私有表
  await assert.rejects(
    sql("SELECT public.assessment_director_task_mutate('create', '{}'::jsonb)"),
    { code: '42501' }
  );
  await assert.rejects(
    sql("SELECT public.assessment_report('list', 'x', '{}'::jsonb)"),
    { code: '42501' }
  );
  await assert.rejects(
    sql("SELECT public.assessment_tv_manage_devices('list', '{}'::jsonb)"),
    { code: '42501' }
  );
  await assert.rejects(sql('SELECT * FROM assessment_private.report_deals'), { code: '42501' });
  await assert.rejects(sql('SELECT * FROM assessment_private.manager_daily_reports'), { code: '42501' });
  await assert.rejects(sql('SELECT * FROM assessment_private.tasks'), { code: '42501' });
  await db.exec('RESET ROLE');

  // 14. 验证 anon / authenticated / assessment_manager_reader 全部被拒，director_reader & service_role 可调只读 RPC
  for (const deniedRole of ['anon', 'authenticated', 'assessment_manager_reader']) {
    await db.exec(`SET ROLE ${deniedRole}`);
    await assert.rejects(
      sql("SELECT public.assessment_sales28_report_deals('2026-12-14'::date, '2026-12-21'::date)"),
      { code: '42501' }
    );
    await assert.rejects(sql("SELECT public.assessment_upsert_manager_daily_reports('[]'::jsonb)"), { code: '42501' });
    await assert.rejects(sql("SELECT public.assessment_director_manager_reports('2026-12-01'::date, '2026-12-31'::date)"), { code: '42501' });
    await assert.rejects(sql('SELECT public.assessment_director_tasks_list()'), { code: '42501' });
    await db.exec('RESET ROLE');
  }

  for (const allowedRole of ['assessment_director_reader', 'service_role']) {
    await db.exec(`SET ROLE ${allowedRole}`);
    const checkDeals = await sql(
      "SELECT public.assessment_sales28_report_deals('2026-12-14'::date, '2026-12-21'::date) AS result"
    );
    assert.equal(checkDeals[0].result.length, 2);
    await db.exec('RESET ROLE');
  }

  // 15. 市场部日报：列约束不枚举部门，RPC 接受 dept='市场部' 且空销售额字段为 null，重复写入幂等
  const marketRow = {
    manager_wecom_id: 'synthetic_market_id_5',
    manager_name: '示例市场经理',
    dept: '市场部',
    report_date: '2026-12-23',
    self_daily_sales: null,
    self_mtd_sales: null,
    self_monthly_target: null,
    today_work: '1.合成市场部今日工作\n2.复盘内容排期',
    tomorrow_plan: '推进直播脚本与素材拍摄',
    work_types: ['直播', '对接类'],
    estimated_hours: null,
    item_count: null,
    saturation: null,
    raw_record: {
      source_kind: 'market_daily_report',
      source_docid: 'synthetic_market_id_1',
      sheet_id: 'sheet_example_market',
      sheet_name: '日报',
      source_name: '示例填报别名',
      projects: null,
      multi_select: ['直播', '对接类'],
      attachments: []
    },
    synced_at: '2026-12-24T08:00:00+08:00'
  };
  await db.exec('SET ROLE assessment_manager_reports_writer');
  const marketFirst = await sql(
    'SELECT public.assessment_upsert_manager_daily_reports($1::jsonb) AS result',
    [JSON.stringify([marketRow])]
  );
  assert.deepEqual(marketFirst[0].result, { upserted: 1, inserted: 1, updated: 0 });
  const marketSecond = await sql(
    'SELECT public.assessment_upsert_manager_daily_reports($1::jsonb) AS result',
    [JSON.stringify([{ ...marketRow, today_work: '1.合成市场部今日工作（更正）' }])]
  );
  assert.deepEqual(marketSecond[0].result, { upserted: 1, inserted: 0, updated: 1 });
  await db.exec('RESET ROLE');

  const marketStored = await sql(`
    SELECT manager_wecom_id, manager_name, dept, report_date,
           self_daily_sales, self_mtd_sales, self_monthly_target,
           today_work, tomorrow_plan, work_types, estimated_hours, item_count, saturation,
           raw_record
      FROM assessment_private.manager_daily_reports
     WHERE dept = '市场部'
  `);
  assert.equal(marketStored.length, 1);
  assert.equal(marketStored[0].manager_wecom_id, 'synthetic_market_id_5');
  assert.equal(marketStored[0].manager_name, '示例市场经理');
  assert.equal(marketStored[0].report_date.toISOString().slice(0, 10), '2026-12-23');
  assert.equal(marketStored[0].self_daily_sales, null);
  assert.equal(marketStored[0].self_mtd_sales, null);
  assert.equal(marketStored[0].self_monthly_target, null);
  assert.equal(marketStored[0].estimated_hours, null);
  assert.equal(marketStored[0].item_count, null);
  assert.deepEqual(marketStored[0].work_types, ['直播', '对接类']);
  assert.equal(marketStored[0].raw_record.source_name, '示例填报别名');

  await db.exec('SET ROLE assessment_director_reader');
  const marketRead = await sql(
    "SELECT public.assessment_director_manager_reports('2026-12-23'::date, '2026-12-23'::date) AS result"
  );
  assert.equal(marketRead[0].result.count, 1);
  assert.equal(marketRead[0].result.rows[0].dept, '市场部');
  assert.equal(marketRead[0].result.rows[0].self_daily_sales, null);
  assert.deepEqual(marketRead[0].result.rows[0].work_types, ['直播', '对接类']);
  await db.exec('RESET ROLE');

  await db.exec('SET ROLE assessment_manager_reports_writer');
  const writeHealth = (status, at, through) => sql(
    "SELECT public.assessment_set_manager_report_source_health('market', $1, $2, $3)", [status, at, through]
  );
  await writeHealth('ok', '2026-12-23T08:00:00+08:00', '2026-12-22');
  await writeHealth('failed_read', '2026-12-24T08:00:00+08:00', '2026-12-23');
  await db.exec('RESET ROLE; SET ROLE assessment_director_reader');
  const readHealth = async () => (await sql(
    "SELECT public.assessment_director_manager_reports('2026-12-23','2026-12-23') AS result"
  ))[0].result;
  const broken = await readHealth();
  assert.equal(broken.source_health.market.status, 'failed_read');
  assert.equal(broken.source_health.market.success_through_date, '2026-12-22');
  assert.equal(broken.count, 1);
  await db.exec('RESET ROLE; SET ROLE assessment_manager_reports_writer');
  await writeHealth('ok', '2026-12-24T09:00:00+08:00', '2026-12-23');
  await writeHealth('failed_write', '2026-12-24T08:30:00+08:00', '2026-12-23');
  await db.exec('RESET ROLE; SET ROLE assessment_director_reader');
  const recovered = await readHealth();
  assert.equal(recovered.source_health.market.status, 'ok');
  assert.equal(recovered.source_health.market.success_through_date, '2026-12-23');
  assert.equal(recovered.count, 1);
  await db.exec('RESET ROLE');

  // 市场部行加入后，anon / authenticated / manager_reader 仍不可读写
  for (const deniedRole of ['anon', 'authenticated', 'assessment_manager_reader']) {
    await db.exec(`SET ROLE ${deniedRole}`);
    await assert.rejects(sql('SELECT * FROM assessment_private.manager_daily_reports'), { code: '42501' });
    await assert.rejects(sql('SELECT * FROM assessment_private.manager_report_source_health'), { code: '42501' });
    await assert.rejects(sql("SELECT public.assessment_set_manager_report_source_health('market','ok',now(),CURRENT_DATE)"), { code: '42501' });

    await assert.rejects(
      sql("SELECT public.assessment_director_manager_reports('2026-12-23'::date, '2026-12-23'::date)"),
      { code: '42501' }
    );
    await assert.rejects(
      sql('SELECT public.assessment_upsert_manager_daily_reports($1::jsonb)', [JSON.stringify([marketRow])]),
      { code: '42501' }
    );
    await db.exec('RESET ROLE');
  }

  console.log('sales28_local_automation_grants & manager_daily_reports PGlite verification passed');
} finally {
  await db.close();
}
