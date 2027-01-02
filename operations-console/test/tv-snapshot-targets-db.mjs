// The production definitions stay in the private fixture directory, never in git.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const { PGLITE_MODULE, TARGETS_JSON, TARGETS_FUNCTION_FIXTURES } = process.env;
if (!PGLITE_MODULE || !TARGETS_JSON || !TARGETS_FUNCTION_FIXTURES) {
  throw new Error('Missing private test fixture configuration');
}

const EXPECTED_BEFORE_HASH = 'f0f369244d9110729dae03570b96df90';
const RESTRICTED_ROLES = [
  'anon',
  'authenticated',
  'assessment_director_reader',
  'assessment_manager_reader',
  'assessment_task_ingester',
  'assessment_deals_writer',
  'assessment_report_writer',
  'assessment_manager_reports_writer',
  'assessment_advisor_bridge'
];

const { PGlite } = await import(pathToFileURL(PGLITE_MODULE).href);
const db = new PGlite();
const sql = (text, args = []) => db.query(text, args).then((r) => r.rows);

try {
  for (const role of RESTRICTED_ROLES) {
    await db.exec(`CREATE ROLE ${role};`);
  }
  await db.exec(`
    CREATE SCHEMA assessment_private;
    CREATE TABLE public.staff(id text, name text, role text, active boolean, is_test boolean);
    CREATE TABLE public.targets(id int, staff_id text, period text, metric text, scope text, target_value numeric, dept text);
    CREATE TABLE public.wecom_deals(id int, dept text, staff_name text, deal_date date, slot int, product text, card_type text, attribute text, amount numeric, synced_at timestamptz);
    CREATE TABLE public.worklogs(id int, log_date date, staff_name text, metrics jsonb, created_at timestamptz);
    CREATE TABLE public.wecom_sync_meta(key text, value jsonb, updated_at timestamptz);
    CREATE TABLE public.settings(key text, value text);
    CREATE TABLE assessment_private.staff_scope(scope text, staff_id text, display_label text, exclude_ranking boolean);
    CREATE TABLE assessment_private.annual_targets(scope text, department_role text, tier int, amount numeric);
    CREATE TABLE assessment_private.annual_personal_targets(scope text, staff_id text, amount numeric);
    CREATE TABLE assessment_private.workload_metrics(department_role text, metric text, display_order int);
    CREATE TABLE assessment_private.report_settings(singleton boolean, starts_on date);
    CREATE TABLE assessment_private.report_reconciled_days(day date);
    CREATE TABLE assessment_private.report_deals(dept text, staff_id text, deal_date date, product_name text, category text, attribute text, amount_cents bigint, revoked_at timestamptz, is_test boolean);
    CREATE TABLE assessment_private.tv_celebration_events(
      seq bigint, event_id uuid, source text, is_test boolean, dept text, staff_name text,
      product_name text, category text, deal_type text, attribute text, amount numeric,
      media_type text, media_url text, created_at timestamptz, revoked_at timestamptz, report_staff_id text
    );
    CREATE FUNCTION public.assessment_sync_staff_roster() RETURNS jsonb LANGUAGE sql AS $$ SELECT '[]'::jsonb $$;
    INSERT INTO public.staff VALUES
      ('s1', 'Synthetic Sales', 'sales', true, false),
      ('c1', 'Synthetic Coach', 'coach', true, false);
    INSERT INTO assessment_private.staff_scope VALUES
      ('manager', 's1', NULL, false),
      ('manager', 'c1', NULL, false);
    INSERT INTO public.wecom_deals VALUES
      (1, '会籍部', 'Synthetic Sales', '2026-12-15', 1, '年卡', '会籍卡', '新客', 9000, now()),
      (2, '会籍部', 'Synthetic Sales', '2027-01-01', 1, '月卡', '会籍卡', '新客', 1000, now()),
      (3, '泳训部', 'Synthetic Coach', '2027-01-01', 1, '私教课', '泳训课', '老客', 2000, now()),
      (4, '会籍部', 'Synthetic Sales', '2027-02-01', 1, '季卡', '会籍卡', '新客', 1500, now()),
      (5, '泳训部', 'Synthetic Coach', '2027-02-01', 1, '提高班', '泳训课', '新客', 2500, now());
  `);

  for (const filename of ['snapshot_reconciled.sql', 'snapshot.sql', 'assessment_sync_facts_tables.sql', 'tv_snapshot.sql']) {
    await db.exec((await readFile(join(TARGETS_FUNCTION_FIXTURES, filename), 'utf8')) + ';');
  }

  const origHash = (await sql("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = 'assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure"))[0].h;
  assert.equal(origHash, EXPECTED_BEFORE_HASH, 'Initial fixture tv_snapshot md5(prosrc) mismatch');

  const sourceSql = await readFile(new URL('../sql/20270102_targets_source.sql', import.meta.url), 'utf8');
  const readersSql = await readFile(new URL('../sql/20270102_targets_readers.sql', import.meta.url), 'utf8');
  const tvPatchSql = await readFile(new URL('../sql/20270102_tv_snapshot_targets.sql', import.meta.url), 'utf8');
  const tvRollbackSql = await readFile(new URL('../sql/20270102_tv_snapshot_targets_rollback.sql', import.meta.url), 'utf8');

  await db.exec(sourceSql);
  const source = JSON.parse(await readFile(TARGETS_JSON, 'utf8'));
  await sql('SELECT assessment_private.apply_department_targets_2027($1, $2::jsonb)', [source.source_sha256, JSON.stringify(source.rows)]);
  await db.exec(readersSql);

  // 1. 篡改 tv_snapshot 原函数哈希时必须拒绝应用补丁
  const origDef = (await sql("SELECT pg_get_functiondef('assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure) AS d"))[0].d;
  await db.exec(origDef.replace("'deptBaseline', '123100'", "'deptBaseline', '123101'"));
  await assert.rejects(() => db.exec(tvPatchSql), /Unexpected production tv_snapshot hash/);
  await db.exec('ROLLBACK;');
  await db.exec(origDef);
  const restoredBeforePatch = (await sql("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = 'assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure"))[0].h;
  assert.equal(restoredBeforePatch, EXPECTED_BEFORE_HASH);

  // 2. 首次迁移 + 二次幂等重放
  await db.exec(tvPatchSql);
  const afterHash = (await sql("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = 'assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure"))[0].h;
  assert.notEqual(afterHash, EXPECTED_BEFORE_HASH);
  await db.exec(tvPatchSql);
  const afterReplayHash = (await sql("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = 'assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure"))[0].h;
  assert.equal(afterReplayHash, afterHash);

  // 3. 验证不影响 target_reader_function_backup（仍为 3 行）
  const readerBackupCount = (await sql('SELECT count(*)::int AS n FROM assessment_private.target_reader_function_backup'))[0].n;
  assert.equal(readerBackupCount, 3);
  const tvBackupCount = (await sql('SELECT count(*)::int AS n FROM assessment_private.tv_target_function_backup'))[0].n;
  assert.equal(tvBackupCount, 1);

  // 4. RLS 与 9 角色 REVOKE 校验
  const rlsEnabled = (await sql("SELECT relrowsecurity FROM pg_class WHERE oid = 'assessment_private.tv_target_function_backup'::regclass"))[0].relrowsecurity;
  assert.equal(rlsEnabled, true);
  for (const role of RESTRICTED_ROLES) {
    const tblPriv = (await sql("SELECT has_table_privilege($1, 'assessment_private.tv_target_function_backup', 'SELECT') AS ok", [role]))[0].ok;
    const fnPriv = (await sql("SELECT has_function_privilege($1, 'assessment_private.tv_target_policy(jsonb)', 'EXECUTE') AS ok", [role]))[0].ok;
    assert.equal(tblPriv, false, `Role ${role} must not read tv_target_function_backup`);
    assert.equal(fnPriv, false, `Role ${role} must not execute tv_target_policy`);
  }

  // 5. 逐月验证 assessment_private.tv_target_policy
  const policyOf = async (scope, today) => (await sql('SELECT assessment_private.target_policy_2027($1, $2::date) AS p', [scope, today]))[0].p;
  const evalTvPolicy = async (snap) => (await sql('SELECT assessment_private.tv_target_policy($1::jsonb) AS v', [JSON.stringify(snap)]))[0].v;

  // 2026-12 历史回落
  const dec = await evalTvPolicy({ today: '2026-12-16', policy: {} });
  assert.equal(dec.period, '2026-12');
  assert.equal(dec.configured, true);
  assert.equal(dec.deptBaseline, '123100');
  assert.equal(dec.totalBaseline, '246200');
  assert.equal(dec.sprintDeptTarget, '172340');
  assert.equal(dec.sprintTotalTarget, '344680');
  assert.deepEqual(dec.departments.sales.tiers, ['123100', '135410', '147720', '160030', '172340']);
  assert.deepEqual(dec.departments.coach.tiers, ['123100', '135410', '147720', '160030', '172340']);

  // 2027-01 非对称显式五档
  const janMgrPolicy = await policyOf('manager', '2027-01-02');
  const jan = await evalTvPolicy({ today: '2027-01-02', policy: janMgrPolicy });
  assert.equal(jan.period, '2027-01');
  assert.equal(jan.configured, true);
  assert.equal(jan.deptBaseline, '73500');
  assert.equal(jan.totalBaseline, '147000');
  assert.equal(jan.sprintDeptTarget, '102500');
  assert.equal(jan.sprintTotalTarget, '205000');
  assert.equal(jan.departments.sales.baseline, '70000');
  assert.equal(jan.departments.sales.sprintTarget, '97000');
  assert.equal(jan.departments.coach.baseline, '77000');
  assert.equal(jan.departments.coach.sprintTarget, '108000');
  assert.deepEqual(Object.keys(jan.departments).sort(), ['coach', 'sales']);

  // 2027-02 非对称显式五档
  const febMgrPolicy = await policyOf('manager', '2027-02-02');
  const feb = await evalTvPolicy({ today: '2027-02-02', policy: febMgrPolicy });
  assert.equal(feb.period, '2027-02');
  assert.equal(feb.configured, true);
  assert.equal(feb.deptBaseline, '58000');
  assert.equal(feb.totalBaseline, '116000');
  assert.equal(feb.sprintDeptTarget, '81000');
  assert.equal(feb.sprintTotalTarget, '162000');
  assert.equal(feb.departments.sales.baseline, '54000');
  assert.equal(feb.departments.sales.sprintTarget, '76000');
  assert.equal(feb.departments.coach.baseline, '62000');
  assert.equal(feb.departments.coach.sprintTarget, '86000');

  // 单部门（仅 sales）
  const single = await evalTvPolicy({
    today: '2027-01-02',
    policy: { targetPeriod: '2027-01', monthlyTargets: { sales: janMgrPolicy.monthlyTargets.sales } }
  });
  assert.equal(single.configured, true);
  assert.equal(single.totalBaseline, '70000');
  assert.equal(single.sprintTotalTarget, '97000');
  assert.equal(single.deptBaseline, '70000');
  assert.equal(single.sprintDeptTarget, '97000');
  assert.deepEqual(Object.keys(single.departments), ['sales']);

  // 跨月失配与 2028+ 失败关闭
  const mismatch = await evalTvPolicy({ today: '2027-02-02', policy: janMgrPolicy });
  assert.equal(mismatch.period, '2027-02');
  assert.equal(mismatch.configured, false);
  assert.equal(mismatch.totalBaseline, null);
  assert.equal(mismatch.sprintTotalTarget, null);
  assert.deepEqual(mismatch.departments, {});

  const y2028 = await evalTvPolicy({ today: '2028-01-02', policy: {} });
  assert.equal(y2028.period, '2028-01');
  assert.equal(y2028.configured, false);
  assert.equal(y2028.deptBaseline, null);
  assert.equal(y2028.sprintDeptTarget, null);
  assert.deepEqual(y2028.departments, {});

  // 忽略 market/fitness 且拒绝零/非法字符串
  const ignoredExtra = await evalTvPolicy({
    today: '2027-01-02',
    policy: {
      targetPeriod: '2027-01',
      monthlyTargets: {
        market: ['7000', '8000', '9000', '9000', '10000'],
        fitness: ['7000', '8000', '9000', '10000', '10000'],
        sales: ['bad', '1', '2', '3', '4'],
        coach: ['0', '1', '2', '3', '0']
      }
    }
  });
  assert.equal(ignoredExtra.configured, false);
  assert.deepEqual(ignoredExtra.departments, {});

  // 6. 实测 assessment_private.tv_snapshot(0, now())
  const tvSnap = (await sql('SELECT assessment_private.tv_snapshot(0, now()) AS s'))[0].s;
  assert.equal(tvSnap.scope, 'manager');
  const snapPeriod = String(tvSnap.today).slice(0, 7);
  if (snapPeriod === '2027-01') {
    assert.equal(tvSnap.deals.length, 2);
    assert.equal(tvSnap.deals.reduce((sum, d) => sum + Number(d.amount), 0), 3000);
    assert.ok(tvSnap.deals.every((d) => String(d.deal_date).startsWith('2027-01-')));
    assert.equal(tvSnap.policy.tvTarget.period, '2027-01');
    assert.equal(tvSnap.policy.tvTarget.configured, true);
    assert.equal(tvSnap.policy.tvTarget.totalBaseline, '147000');
    assert.equal(tvSnap.policy.tvTarget.sprintTotalTarget, '205000');
    assert.equal(tvSnap.policy.tvTarget.departments.sales.sprintTarget, '97000');
    assert.equal(tvSnap.policy.tvTarget.departments.coach.sprintTarget, '108000');
  } else if (snapPeriod === '2027-02') {
    assert.equal(tvSnap.deals.length, 2);
    assert.equal(tvSnap.policy.tvTarget.sprintTotalTarget, '162000');
  } else {
    assert.equal(tvSnap.policy.tvTarget.period, snapPeriod);
  }

  // 7. 篡改后拒绝回滚 + 正常逐字节回滚恢复原哈希与清理辅助函数
  const patchedDef = (await sql("SELECT pg_get_functiondef('assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure) AS d"))[0].d;
  await db.exec(patchedDef.replace('tv_target_policy(v_snap)', 'tv_target_policy(v_snap) -- tampered'));
  await assert.rejects(() => db.exec(tvRollbackSql), /tv_snapshot has changed since migration/);
  await db.exec('ROLLBACK;');
  await db.exec(patchedDef);

  await db.exec(tvRollbackSql);
  const rolledBackHash = (await sql("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = 'assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure"))[0].h;
  assert.equal(rolledBackHash, EXPECTED_BEFORE_HASH, 'Rollback must restore exact original tv_snapshot md5(prosrc)');
  const removedHelper = (await sql("SELECT to_regprocedure('assessment_private.tv_target_policy(jsonb)') AS oid"))[0].oid;
  assert.equal(removedHelper, null);
  const emptyBackup = (await sql('SELECT count(*)::int AS n FROM assessment_private.tv_target_function_backup'))[0].n;
  assert.equal(emptyBackup, 0);

  // 8. 回滚后二次重放成功
  await db.exec(tvPatchSql);
  const replayedHash = (await sql("SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = 'assessment_private.tv_snapshot(bigint,timestamptz)'::regprocedure"))[0].h;
  assert.equal(replayedHash, afterHash);

  console.log('tv_snapshot 2027 补丁、篡改保护、幂等重放、RLS/9角色权限、2027-01/02/2026-12/失败关闭、精确回滚与二次重放全部通过');
} finally {
  await db.close();
}
