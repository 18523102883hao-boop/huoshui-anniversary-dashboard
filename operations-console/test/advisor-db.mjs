/**
 * S4 经营参谋 + 任务幂等 PGlite 隔离数据库实测（不连接任何线上库）：
 *   PGLITE_MODULE=/tmp/s4-pglite/node_modules/@electric-sql/pglite/dist/index.js node test/advisor-db.mjs
 * 校验：迁移幂等、RLS、权限矩阵（SET ROLE 真实切换）、状态机、租约超时重排、快照绑定、
 *       全绿误导拦截、简报/对照写入幂等、任务确认入草稿幂等，以及回退脚本还原。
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
  const runSqlFile = async (relative) => db.exec(await readFile(new URL(relative, import.meta.url), 'utf8'));
  const baseMigrations = [
    '../deploy/performance-upstream.sql', '../deploy/tv-upstream.sql', '../deploy/report-upstream.sql',
    '../deploy/report-products.sql', '../deploy/deals-reconcile.sql', '../deploy/tasks-upstream.sql',
    '../sql/20261221_manager_daily_reports.sql', '../sql/20261221_sales28_local_automation_grants.sql'
  ];
  for (const file of baseMigrations) await runSqlFile(file);

  // 1. 新迁移执行两次验证幂等
  const migrationSql = await readFile(new URL('../sql/20261222_advisor_bridge_and_task_idempotency.sql', import.meta.url), 'utf8');
  await db.exec(migrationSql);
  await db.exec(migrationSql);
  check('migration_idempotent_twice', true);

  // 2. RLS 与零策略、无表直读权限
  for (const table of ['advisor_briefs', 'advisor_jobs', 'advisor_effect_observations']) {
    const rel = await one(`SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname='assessment_private' AND c.relname=$1`, [table]);
    check(`rls_enabled_${table}`, rel?.relrowsecurity === true);
    const policies = await sql(`SELECT policyname FROM pg_policies WHERE schemaname='assessment_private' AND tablename=$1`, [table]);
    check(`no_policies_${table}`, policies.length === 0);
  }
  for (const [role, fn] of [
    ['anon', 'public.assessment_director_advisor_brief_latest(text)'],
    ['authenticated', 'public.assessment_director_advisor_job_submit(text, text, text, text, jsonb, jsonb, jsonb, integer)'],
    ['assessment_manager_reader', 'public.assessment_director_advisor_brief_latest(text)'],
    ['assessment_director_reader', 'public.assessment_advisor_bridge_claim(text)'],
    ['assessment_advisor_bridge', 'public.assessment_director_advisor_brief_latest(text)'],
    ['assessment_advisor_bridge', 'public.assessment_director_task_mutate(text, jsonb)'],
    ['assessment_task_ingester', 'public.assessment_advisor_bridge_claim(text)']
  ]) {
    const row = await one('SELECT has_function_privilege($1, $2, $3) AS allowed', [role, fn, 'EXECUTE']);
    check(`deny_${role}_${fn.split('.').pop().split('(')[0]}`, row.allowed === false);
  }
  for (const [role, fn] of [
    ['assessment_director_reader', 'public.assessment_director_advisor_brief_latest(text)'],
    ['assessment_director_reader', 'public.assessment_director_advisor_job_submit(text, text, text, text, jsonb, jsonb, jsonb, integer)'],
    ['assessment_director_reader', 'public.assessment_director_advisor_job_status(uuid, text)'],
    ['assessment_director_reader', 'public.assessment_director_task_mutate(text, jsonb)'],
    ['assessment_advisor_bridge', 'public.assessment_advisor_bridge_claim(text)'],
    ['assessment_advisor_bridge', 'public.assessment_advisor_bridge_complete(uuid, text, jsonb)'],
    ['assessment_advisor_bridge', 'public.assessment_advisor_bridge_fail(uuid, text, text, text)'],
    ['assessment_advisor_bridge', 'public.assessment_advisor_bridge_put_brief(jsonb)'],
    ['assessment_advisor_bridge', 'public.assessment_advisor_bridge_put_effect(jsonb)']
  ]) {
    const row = await one('SELECT has_function_privilege($1, $2, $3) AS allowed', [role, fn, 'EXECUTE']);
    check(`allow_${role}_${fn.split('.').pop().split('(')[0]}`, row.allowed === true);
  }
  const tableLeaks = await sql(`
    SELECT r.rolname, t.relname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace,
      unnest(ARRAY['anon','authenticated','assessment_director_reader','assessment_manager_reader','assessment_task_ingester','assessment_advisor_bridge']) r(rolname)
    WHERE n.nspname='assessment_private' AND t.relname IN ('advisor_briefs','advisor_jobs','advisor_effect_observations')
      AND has_table_privilege(r.rolname, 'assessment_private.' || t.relname, 'SELECT')`);
  check('no_table_select_grants', tableLeaks.length === 0, JSON.stringify(tableLeaks));

  // 3. 本机桥（独立角色）写入简报（幂等）与回访对照
  const snapshotRefBad = { asOfDate: '2026-12-16', generatedAt: '2026-12-16T01:00:00Z', schemaVersion: 'sales28.daily_facts.v2', overallStatus: '需核对', isGreen: false, managerSyncStatus: 'failed', sourceErrors: ['经理日报同步失败'], needsVerification: true };
  const snapshotRefGreen = { asOfDate: '2026-12-13', generatedAt: '2026-12-13T01:10:00Z', schemaVersion: 'sales28.weekly_facts.v1', overallStatus: '正常', isGreen: true, managerSyncStatus: 'ok', sourceErrors: [], needsVerification: false };
  const brief = {
    briefKind: 'morning', runKey: 'sales28:morning:2026-12-16', automationId: '29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94',
    headline: '先核对 1 条差额，再双线跟进。',
    bullets: [{ tag: '核账优先', tone: 'warn', text: '逐单高于日报 ¥400 待核对，只标方向不推断原因。', evidence: { kind: 'audit', label: '核账与差额明细' } }],
    evidenceRefs: [{ kind: 'audit', label: '核账与差额明细' }],
    previewActions: [{ suggestedDraftKey: 'advisor:brief:morning:2026-12-16', title: '【参谋建议】晨会双线跟进', detail: '仅预览，确认后入草稿箱，另行下发。', department: '跨部门', assignee: '两部门主管', visibility: 'team', evidenceRef: { kind: 'audit', label: '核账与差额明细' } }],
    snapshotRef: snapshotRefBad, generatedAt: '2026-12-16T01:00:00Z'
  };
  await db.exec('SET ROLE assessment_advisor_bridge');
  const put1 = (await one('SELECT public.assessment_advisor_bridge_put_brief($1::jsonb) AS r', [JSON.stringify(brief)])).r;
  check('bridge_put_brief_inserted', put1.inserted === true && put1.duplicate === false);
  const put2 = (await one('SELECT public.assessment_advisor_bridge_put_brief($1::jsonb) AS r', [JSON.stringify(brief)])).r;
  check('bridge_put_brief_idempotent', put2.inserted === false && put2.duplicate === true);
  // 快照一致性约束：is_green=true 但 overall_status=需核对 必须被拒
  await assert.rejects(
    () => sql('SELECT public.assessment_advisor_bridge_put_brief($1::jsonb)', [JSON.stringify({ ...brief, runKey: 'sales28:morning:bad-1', snapshotRef: { ...snapshotRefBad, isGreen: true } })]),
    /不一致/
  );
  check('brief_green_consistency_rejected', true);
  const effect = { taskId: 'effect-sql-001', title: '回访对照（合成）', department: '会籍部', issuedDate: '2026-12-15', windowDays: 7, beforeAmount: '2480', beforeCount: 1, afterAmount: '9640.50', afterCount: 3, evidenceRef: { kind: 'nodays', label: '未开单名单' } };
  const eff1 = (await one('SELECT public.assessment_advisor_bridge_put_effect($1::jsonb) AS r', [JSON.stringify(effect)])).r;
  check('bridge_put_effect_inserted', eff1.inserted === true);
  const eff2 = (await one('SELECT public.assessment_advisor_bridge_put_effect($1::jsonb) AS r', [JSON.stringify(effect)])).r;
  check('bridge_put_effect_idempotent', eff2.inserted === false && eff2.duplicate === true);
  // 越权：桥角色不可读取总监简报
  await assert.rejects(() => sql(`SELECT public.assessment_director_advisor_brief_latest('morning')`), /permission denied|无权/i);
  check('bridge_role_cannot_call_director_rpc', true);
  await db.exec('RESET ROLE');

  // 4. 总监角色读取简报、提交追问、幂等重放与冲突
  await db.exec('SET ROLE assessment_director_reader');
  const latest = (await one(`SELECT public.assessment_director_advisor_brief_latest('morning') AS r`)).r;
  check('director_brief_latest_ok', latest.brief.runKey === 'sales28:morning:2026-12-16' && latest.brief.needsVerification === true && latest.brief.isGreen === false);
  check('director_brief_preview_readonly', latest.brief.previewMode === 'read_only' && latest.brief.previewActions.length === 1);
  check('director_effects_returned', latest.effects.length === 1 && Number(latest.effects[0].beforeAmountCents) === 248000 && Number(latest.effects[0].afterAmountCents) === 964050);
  const ctxHash = 'a'.repeat(64);
  const context = { view: 'month', range: 'month', deptFilter: 'all', periodLabel: '2026-12 月度', deptLabel: '全部部门' };
  const factPack = { kind: 'sales28.advisor_fact_pack.v1', totals: { allActualCurrency: '¥29,899.95' }, evidence: [{ id: 'ev_audit', kind: 'audit', label: '核账与差额明细' }] };
  const submitted = (await one('SELECT public.assessment_director_advisor_job_submit($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8) AS r',
    ['director_zhanghao', 'ask-sql-0001', ctxHash, '核账差额现在应该优先查哪一天？', JSON.stringify(context), JSON.stringify(snapshotRefBad), JSON.stringify(factPack), 15000])).r;
  check('job_submit_202_contract', submitted.idempotentReplay === false && submitted.status === 'queued' && submitted.needsVerification === true && typeof submitted.jobId === 'string');
  const jobId = submitted.jobId;
  const replay = (await one('SELECT public.assessment_director_advisor_job_submit($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8) AS r',
    ['director_zhanghao', 'ask-sql-0001', ctxHash, '核账差额现在应该优先查哪一天？', JSON.stringify(context), JSON.stringify(snapshotRefBad), JSON.stringify(factPack), 15000])).r;
  check('job_submit_idempotent_replay', replay.jobId === jobId && replay.idempotentReplay === true);
  await assert.rejects(
    () => sql('SELECT public.assessment_director_advisor_job_submit($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8)',
      ['director_zhanghao', 'ask-sql-0001', 'b'.repeat(64), '换一个问题？', JSON.stringify(context), JSON.stringify(snapshotRefBad), JSON.stringify(factPack), 15000]),
    /同一幂等键/
  );
  check('job_submit_same_key_diff_context_rejected', true);
  try {
    await sql('SELECT public.assessment_advisor_bridge_claim($1)', ['w-director']);
    check('director_role_cannot_claim', false, 'director 不应能调用桥领取');
  } catch (error) {
    check('director_role_cannot_claim', /permission denied/i.test(String(error.message)));
  }
  await db.exec('RESET ROLE');

  // 5. 桥领取 → 绑定/全绿拦截 → 成功回写 → 幂等重复回写
  await db.exec('SET ROLE assessment_advisor_bridge');
  const claimed = (await one('SELECT public.assessment_advisor_bridge_claim($1) AS r', ['worker-sql'])).r;
  check('bridge_claim_ok', claimed && claimed.jobId === jobId && claimed.attempt === 1 && claimed.factPack?.kind === 'sales28.advisor_fact_pack.v1' && !('actor_id' in claimed));
  const goodResult = { answer: '【需核对 · 数据未全绿】先核对差额日期的逐单与日报归档时间，只标方向不推断原因。', evidenceRefs: [{ kind: 'audit', label: '核账与差额明细' }], previewActions: [{ suggestedDraftKey: 'advisor:ask:sql-001', title: '【参谋建议】核对差额', detail: '仅预览，确认后入草稿箱，另行下发。', department: '跨部门', assignee: '两部门主管', visibility: 'team' }], snapshot: snapshotRefBad };
  await assert.rejects(
    () => sql('SELECT public.assessment_advisor_bridge_complete($1,$2,$3::jsonb)', [jobId, 'worker-sql', JSON.stringify({ ...goodResult, snapshot: { ...snapshotRefBad, overallStatus: '正常', isGreen: true } })]),
    /快照与追问不一致/
  );
  check('complete_rejects_snapshot_mismatch', true);
  await assert.rejects(
    () => sql('SELECT public.assessment_advisor_bridge_complete($1,$2,$3::jsonb)', [jobId, 'worker-sql', JSON.stringify({ ...goodResult, answer: '当前快照数据全绿，可直接汇报。' })]),
    /不得宣称全绿/
  );
  check('complete_rejects_false_green_claim', true);
  // 保留「未全绿」否定式可正常通过
  const completed = (await one('SELECT public.assessment_advisor_bridge_complete($1,$2,$3::jsonb) AS r', [jobId, 'worker-sql', JSON.stringify(goodResult)])).r;
  check('complete_ok', completed.status === 'succeeded' && completed.needsVerification === true && completed.isGreen === false && completed.previewActions.length === 1);
  const completedAgain = (await one('SELECT public.assessment_advisor_bridge_complete($1,$2,$3::jsonb) AS r', [jobId, 'worker-sql', JSON.stringify(goodResult)])).r;
  check('complete_idempotent', completedAgain.status === 'succeeded' && completedAgain.answer === completed.answer);
  // 租约错误 worker 拒绝
  const submit2 = await db.exec('RESET ROLE');
  void submit2;
  await db.exec('SET ROLE assessment_director_reader');
  const q2 = (await one('SELECT public.assessment_director_advisor_job_submit($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8) AS r',
    ['director_zhanghao', 'ask-sql-0002', 'c'.repeat(64), '第二个问题', JSON.stringify(context), JSON.stringify(snapshotRefBad), JSON.stringify(factPack), 15000])).r;
  await db.exec('RESET ROLE');
  await db.exec('SET ROLE assessment_advisor_bridge');
  const claim2 = (await one('SELECT public.assessment_advisor_bridge_claim($1) AS r', ['worker-a'])).r;
  check('claim_second_job', claim2.jobId === q2.jobId);
  await assert.rejects(() => sql('SELECT public.assessment_advisor_bridge_complete($1,$2,$3::jsonb)', [q2.jobId, 'worker-b', JSON.stringify(goodResult)]), /租约已失效/);
  check('complete_wrong_worker_rejected', true);
  const failed = (await one('SELECT public.assessment_advisor_bridge_fail($1,$2,$3,$4) AS r', [q2.jobId, 'worker-a', '本机参谋超时', 'TIMEOUT'])).r;
  check('fail_marks_retryable', failed.status === 'failed' && failed.retryable === true && failed.error === '本机参谋超时');
  await db.exec('RESET ROLE');

  // 6. 状态机超时：租约到期自动重排一次，二次租约到期 → timed_out；原问题保留
  await db.exec('SET ROLE assessment_director_reader');
  const q3 = (await one('SELECT public.assessment_director_advisor_job_submit($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8) AS r',
    ['director_zhanghao', 'ask-sql-0003', 'd'.repeat(64), '超时后保留原问题的追问', JSON.stringify(context), JSON.stringify(snapshotRefBad), JSON.stringify(factPack), 60000])).r;
  await db.exec('RESET ROLE');
  await db.exec('SET ROLE assessment_advisor_bridge');
  const c1 = (await one('SELECT public.assessment_advisor_bridge_claim($1) AS r', ['worker-timeout'])).r;
  check('lease_claim_attempt_1', c1.jobId === q3.jobId && c1.attempt === 1);
  await db.exec('RESET ROLE');
  await sql(`UPDATE assessment_private.advisor_jobs SET lease_until = now() - interval '2 seconds' WHERE id = $1`, [q3.jobId]);
  await db.exec('SET ROLE assessment_advisor_bridge');
  const c2 = (await one('SELECT public.assessment_advisor_bridge_claim($1) AS r', ['worker-timeout-2'])).r;
  check('lease_expired_requeue_attempt_2', c2.jobId === q3.jobId && c2.attempt === 2 && c2.question === '超时后保留原问题的追问');
  await db.exec('RESET ROLE');
  await sql(`UPDATE assessment_private.advisor_jobs SET lease_until = now() - interval '2 seconds' WHERE id = $1`, [q3.jobId]);
  await db.exec('SET ROLE assessment_director_reader');
  const status3 = (await one('SELECT public.assessment_director_advisor_job_status($1,$2) AS r', [q3.jobId, 'director_zhanghao'])).r;
  check('lease_timeout_marked_timed_out', status3.status === 'timed_out' && status3.retryable === true && status3.question === '超时后保留原问题的追问' && status3.needsVerification === true);
  await assert.rejects(() => sql('SELECT public.assessment_director_advisor_job_status($1,$2)', [q3.jobId, 'other_actor']), /不存在或已过期/);
  check('job_status_actor_isolation', true);
  await db.exec('RESET ROLE');

  // 7. 任务确认入草稿幂等 + 另行下发（单独 publish）
  await db.exec('SET ROLE assessment_director_reader');
  const draftPayload = { title: '【参谋建议】核对 12-16 差额与未开单盘点', detail: '预览确认入草稿，不自动下发。', visibility: 'team', status: 'draft', sourceType: 'chat', sourceTitle: 'Sales 28 经营参谋', sourceDedupeKey: 'advisor:ask:sql-001', createdBy: 'director_zhanghao', assigneeUserIds: [] };
  const d1 = (await one(`SELECT public.assessment_director_task_mutate('create', $1::jsonb) AS r`, [JSON.stringify(draftPayload)])).r;
  const d2 = (await one(`SELECT public.assessment_director_task_mutate('create', $1::jsonb) AS r`, [JSON.stringify(draftPayload)])).r;
  check('task_draft_create_first', d1.ok === true && d1.count === 1 && d1.deduped === false);
  check('task_draft_create_duplicate_deduped', d2.ok === true && d2.count === 0 && d2.deduped === true && d2.affectedIds[0] === d1.affectedIds[0]);
  await db.exec('RESET ROLE');
  const draftRow = await one('SELECT id, status, created_by, source_type, source_dedupe_key FROM assessment_private.tasks WHERE source_dedupe_key = $1', ['advisor:ask:sql-001']);
  check('single_draft_row', draftRow && draftRow.id === d1.affectedIds[0] && draftRow.status === 'draft' && draftRow.created_by === 'director_zhanghao' && draftRow.source_type === 'chat');
  await db.exec('SET ROLE assessment_director_reader');
  const listBefore = (await one('SELECT public.assessment_director_tasks_list() AS r')).r;
  check('draft_visible_in_tasks_list', listBefore.tasks.some((t) => t.id === draftRow.id && t.status === 'draft'));
  await assert.rejects(
    () => sql(`SELECT public.assessment_director_task_mutate('create', $1::jsonb)`, [JSON.stringify({ ...draftPayload, status: 'open', assigneeUserIds: ['pilot_coach_003'], sourceDedupeKey: 'advisor:open:sql-001' })]),
    /仅草稿支持幂等去重键/
  );
  check('open_create_with_dedupe_rejected', true);
  const published = (await one(`SELECT public.assessment_director_task_mutate('publish', $1::jsonb) AS r`, [JSON.stringify({ id: draftRow.id, assigneeUserIds: ['pilot_coach_003'] })])).r;
  check('explicit_publish_opens_task', published.ok === true && published.count === 1);
  await db.exec('RESET ROLE');
  const openRow = await one('SELECT status, assignee_user_id, assignee_name FROM assessment_private.tasks WHERE id = $1', [draftRow.id]);
  check('task_open_after_publish', openRow.status === 'open' && openRow.assignee_user_id === 'pilot_coach_003' && openRow.assignee_name === '冯迪');
  await db.exec('SET ROLE assessment_director_reader');
  // 普通既有 create 行为（无幂等键）保持不变
  const normal = (await one(`SELECT public.assessment_director_task_mutate('create', $1::jsonb) AS r`, [JSON.stringify({ title: '普通草稿', status: 'draft', sourceType: 'manual' })])).r;
  check('normal_create_unchanged', normal.ok === true && normal.count === 1 && normal.deduped === false);
  await db.exec('RESET ROLE');

  // 8. 回退脚本：撤销新增对象并还原任务 mutate 原行为
  await runSqlFile('../deploy/s4-advisor-rollback.sql');
  const leftovers = await sql(`
    SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname='public' AND proname LIKE 'assessment_%advisor%')
       OR (n.nspname='assessment_private' AND proname LIKE 'advisor_%')`);
  check('rollback_rpcs_removed', leftovers.length === 0, JSON.stringify(leftovers));
  const leftoverTables = await sql(`SELECT tablename FROM pg_tables WHERE schemaname='assessment_private' AND tablename LIKE 'advisor_%'`);
  check('rollback_tables_removed', leftoverTables.length === 0);
  const roleLeft = await one(`SELECT 1 AS x FROM pg_roles WHERE rolname='assessment_advisor_bridge'`);
  check('rollback_role_removed', roleLeft === undefined);
  await db.exec('SET ROLE assessment_director_reader');
  const r1 = (await one(`SELECT public.assessment_director_task_mutate('create', $1::jsonb) AS r`, [JSON.stringify({ ...draftPayload, sourceDedupeKey: 'advisor:ask:rollback-1' })])).r;
  const r2 = (await one(`SELECT public.assessment_director_task_mutate('create', $1::jsonb) AS r`, [JSON.stringify({ ...draftPayload, sourceDedupeKey: 'advisor:ask:rollback-1' })])).r;
  check('rollback_restores_original_mutate', r1.count === 1 && r2.count === 1 && r1.affectedIds[0] !== r2.affectedIds[0] && !('deduped' in r1));
  await db.exec('RESET ROLE');
  console.log(JSON.stringify({ passed, ok: true }));
} catch (error) {
  console.error('FAILED:', error?.stack || error);
  process.exitCode = 1;
} finally {
  await db.close?.();
}
