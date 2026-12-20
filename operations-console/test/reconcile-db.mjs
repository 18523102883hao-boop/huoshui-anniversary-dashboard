import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizePerformanceSnapshot } from '../src/performance-core.mjs';

const fixtureSocket = process.env.RECONCILE_TEST_PG_SOCKET;
let db;
let peer;
if (fixtureSocket) {
  if (!isAbsolute(fixtureSocket)) throw new Error('Pass an absolute path to the disposable PostgreSQL socket directory');
  const { Client } = (await import('pg')).default;
  const config = { host: fixtureSocket, port: 55466, database: 'coachmate_reconcile_fixture',
    user: 'fixture_owner', password: 'synthetic_local_only', ssl: false };
  const open = async () => {
    const client = new Client(config);
    await client.connect();
    await client.query("SET statement_timeout = '10s'");
    return client;
  };
  const primary = await open();
  db = { query: primary.query.bind(primary), exec: primary.query.bind(primary), close: primary.end.bind(primary) };
  peer = await open();
} else {
  if (!process.env.PGLITE_MODULE) throw new Error('Set PGLITE_MODULE to the pinned local PGlite module');
  const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
  db = new PGlite();
}
const sql = (s, params) => db.query(s, params).then((result) => result.rows);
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
      product text, attribute text, source text, card_type text, amount numeric CHECK (amount <> 999),
      raw jsonb, synced_at timestamptz, UNIQUE (dept,staff_raw,deal_date,slot));
    CREATE TABLE public.wecom_sync_meta (key text PRIMARY KEY, value jsonb, updated_at timestamptz);
  `);
  const runMigration = async (migration) => {
    await db.exec(await readFile(new URL('../deploy/' + migration + '.sql', import.meta.url), 'utf8'));
  };
  const preflight = () => runMigration('deals-reconcile-check');
  const migrations = ['performance-upstream', 'tv-upstream', 'report-upstream', 'report-products', 'deals-reconcile', 'tasks-upstream'];
  await assert.rejects(runMigration('deals-reconcile'), /current report-upstream/);
  await db.exec('ROLLBACK');
  for (const migration of migrations.slice(0, 3)) await runMigration(migration);
  await assert.rejects(preflight(), /Apply deals-reconcile.sql/);
  await assert.rejects(sql('SELECT public.assessment_replace_deals_v2(NULL,NULL,NULL,NULL,NULL,NULL)'), { code: '42883' });
  await db.exec(`
    CREATE FUNCTION public.assessment_replace_deals(date,date,timestamptz,jsonb,jsonb,jsonb)
    RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"rows":0}'::jsonb $$;
    GRANT EXECUTE ON FUNCTION public.assessment_replace_deals(date,date,timestamptz,jsonb,jsonb,jsonb) TO service_role;
  `);
  await runMigration('deals-reconcile');
  await assert.rejects(preflight(), /Apply report-products.sql/);
  for (const migration of migrations) await runMigration(migration);
  await preflight();
  console.log('SQL migrations applied and replayed');
  const open = async (when, formal) => (await sql(`
    SELECT assessment_private.report_intake_open(($1::timestamptz AT TIME ZONE 'Asia/Shanghai')::date,
      '2026-12-01',true,$2) AS allowed`, [when, formal]))[0].allowed;
  assert.equal(await open('2026-12-31T15:59:59Z', false), true);
  assert.equal(await open('2026-12-31T16:00:00Z', false), false);
  assert.equal(await open('2026-12-31T16:00:00Z', true), true);
  assert.equal(await open('2027-12-31T16:00:00Z', true), false);
  console.log('Shanghai December pilot / 2027 intake boundaries passed');

  await db.exec(`
    INSERT INTO public.staff VALUES ('one','Coach A',true,'coach',false),('two','Sales B',true,'sales',false),
      ('test','Synthetic Reporter',true,'coach',true);
    INSERT INTO assessment_private.staff_scope (scope,staff_id) VALUES ('manager','one'),('manager','two');
    INSERT INTO assessment_private.report_staff (actor_id,staff_id) VALUES ('test','test'),('one','one'),('two','two');
    UPDATE assessment_private.report_settings SET starts_on = '2026-12-01', accepting = true;
  `);
  const product = (await sql("SELECT id FROM assessment_private.report_products WHERE enabled AND NOT allow_custom_name LIMIT 1"))[0].id;
  const input = { requestId: 'b1adcab4-61d9-4c24-a431-c35d9ccd12ab', productId: product, amountCents: 25000,
    quantity: 1, dealType: 'new', attribute: '新客' };
  const report = async (action, actor, payload) => (await sql(
    'SELECT public.assessment_report($1,$2,$3::jsonb) AS value', [action, actor, JSON.stringify(payload)]))[0].value;
  const receipt = await report('submit', 'test', input);
  assert.equal((await report('submit', 'test', input)).id, receipt.id);
  await assert.rejects(report('submit', 'test', { ...input, quantity: 2 }), { code: '23505' });
  await assert.rejects(report('revoke', 'two', { id: receipt.id }), { code: 'P0002' });
  assert.deepEqual(await report('revoke', 'test', { id: receipt.id }), await report('revoke', 'test', { id: receipt.id }));
  assert.equal((await sql('SELECT count(*)::int AS n FROM assessment_private.tv_celebration_events'))[0].n, 1);
  await sql('UPDATE assessment_private.report_deals SET deal_date = deal_date - 1 WHERE id = $1', [receipt.id]);
  await assert.rejects(report('revoke', 'test', { id: receipt.id }), { code: 'P0002' });
  console.log('Report idempotency, owner and day guards, TV event and repeated revocation passed');

  const day = '2026-12-18';
  const raw = (dept, name, slot, amount) => ({ deal_date: day, dept, staff_name: name, staff_raw: name, slot, amount, raw: {} });
  const coach = raw('泳训部', 'Coach A', 1, 100);
  const sales = raw('会籍部', 'Sales B', 1, 200);
  const commit = (rows, manifest, stamp = '2026-12-19T09:00:00+08:00', query = sql) =>
    query('SELECT public.assessment_replace_deals_v2($1,$1,$2,$3::jsonb,$4::jsonb,\'{}\'::jsonb)',
      [day, stamp, JSON.stringify(rows), JSON.stringify({ [day]: manifest })]);
  const manifest = [['会籍部','Sales B',1,20000],['泳训部','Coach A',1,10000]];
  const initial = [...manifest.slice(0, 1), ['泳训部','Coach A',2,12500]];
  await commit([coach,sales,{ ...coach, slot: 2, amount: 25 }], initial, '2026-12-19T08:00:00+08:00');
  await assert.rejects(commit([coach, { ...sales, amount: 999 }],
    [['会籍部','Sales B',1,99900],manifest[1]]), { code: '23514' });
  assert.equal((await sql('SELECT count(*)::int AS n FROM public.wecom_deals'))[0].n, 3);
  await assert.rejects(commit([], []), { code: '22023' });
  await assert.rejects(commit([sales], manifest), { code: '22023' });
  await commit([coach,sales], manifest);
  await commit([sales,coach], manifest);
  await assert.rejects(commit([coach,sales], manifest, '2026-12-19T07:00:00+08:00'), { code: '40001' });
  assert.equal((await sql('SELECT count(*)::int AS n FROM public.wecom_deals'))[0].n, 2);
  assert.equal((await sql('SELECT count(*)::int AS n FROM assessment_private.report_reconciled_days'))[0].n, 1);
  assert.equal((await sql("SELECT has_function_privilege('anon','public.assessment_replace_deals_v2(date,date,timestamptz,jsonb,jsonb,jsonb)','execute') AS allowed"))[0].allowed, false);
  console.log('Atomic rollback after deletion, retry, stale write, source completeness, selective deletion and ACL passed');

  await sql("UPDATE assessment_private.report_deals SET deal_date=$1, actor_id='one', staff_id='one', dept='泳训部', is_test=false, revoked_at=NULL WHERE id=$2", [day, receipt.id]);
  await commit([coach,sales], manifest, '2026-12-19T10:00:00+08:00');
  assert.equal((await sql('SELECT count(*)::int AS n FROM assessment_private.report_reconciled_days'))[0].n, 0);
  await sql('UPDATE assessment_private.report_deals SET amount_cents=10000 WHERE id=$1', [receipt.id]);
  await commit([coach,sales], manifest, '2026-12-19T11:00:00+08:00');
  assert.equal((await sql('SELECT count(*)::int AS n FROM assessment_private.report_reconciled_days'))[0].n, 1);
  await db.exec("INSERT INTO public.wecom_deals (dept,staff_name,staff_raw,deal_date,slot,amount) VALUES ('会籍部','Sales B','Sales B','2027-01-01',1,70)");
  const period = async (view) => (await sql("SELECT public.assessment_director_snapshot($1,'month') AS data", [view]))[0].data;
  const december = await period('month');
  const annual = await period('year');
  assert.equal(december.deals.length, 2);
  assert(december.deals.every((deal) => deal.deal_date.startsWith('2026-12-')));
  assert.deepEqual(annual.deals.map((deal) => deal.deal_date), ['2027-01-01']);
  console.log('Pending survives count/amount mismatch, exact handoff succeeds, December and 2027 sources remain separate');

  const assertPending = async (expectedCoachProducts = []) => {
    const director = await period('month');
    const manager = (await sql("SELECT public.assessment_manager_snapshot('month','month') AS data"))[0].data;
    const tv = (await sql('SELECT public.assessment_tv_snapshot(0) AS data'))[0].data;
    for (const snapshot of [director, manager, tv]) {
      assert(snapshot.policy.reportPending.includes(day));
      assert.deepEqual(snapshot.deals.filter((row) => row.staff_name === 'Coach A').map((row) => row.product),
        expectedCoachProducts);
    }
    assert.deepEqual(tv.deals, manager.deals);
    assert.equal(sanitizePerformanceSnapshot(director, 'director').policy.reportPending, true);
  };

  // Test the actual revoke RPC on its synthetic business day, then restore the
  // fixture's historical date to simulate the next day's sync.
  if (peer) await db.exec('BEGIN');
  await sql("UPDATE assessment_private.report_deals SET deal_date=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date WHERE id=$1", [receipt.id]);
  const revoked = await report('revoke', 'one', { id: receipt.id });
  assert.equal(revoked.status, 'revoked');
  assert.deepEqual(await report('revoke', 'one', { id: receipt.id }), revoked);
  await sql('UPDATE assessment_private.report_deals SET deal_date=$1 WHERE id=$2', [day, receipt.id]);
  const staleSource = '2026-12-19T12:00:00+08:00';
  if (peer) {
    const peerPid = (await peer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const retry = commit([coach,sales], manifest, staleSource, peer.query.bind(peer));
    // Attach a handler immediately so a failed peer can be reported after releasing the transaction.
    const outcome = retry.then(() => null, (error) => error);
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 50 && !blocked; attempt++) {
        blocked = (await sql("SELECT EXISTS (SELECT FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND NOT granted) AS blocked",
          [peerPid]))[0].blocked;
        if (!blocked) await setTimeout(20);
      }
      assert.equal(blocked, true, 'a separate sync connection waits for the revoke transaction');
      await assertPending();
    } finally {
      await db.exec('COMMIT');
    }
    assert.equal(await outcome, null);
    console.log('Separate sync connection waited for the revoke commit and then rechecked the same day');
  } else {
    // Even a marker stored by the old migration cannot override the withdrawal.
    await assertPending();
    await commit([coach,sales], manifest, staleSource);
  }
  await commit([sales,coach], manifest, staleSource);
  await assertPending();
  assert.deepEqual(await sql("SELECT day::text FROM assessment_private.report_reconciled_days WHERE day=$1", [day]), []);
  assert.deepEqual(await sql(`SELECT observed_at = $2 AS current, jsonb_array_length(source_rows) AS entries
    FROM assessment_private.deals_sync_windows WHERE day=$1`, [day, staleSource]), [{ current: true, entries: 2 }]);

  // An independent same-price active report remains visible. Its amount alone
  // cannot certify whether the incoming same-price source row is that report.
  await sql(`INSERT INTO assessment_private.report_deals
    (actor_id, staff_id, request_id, input, dept, product_name, category, amount_cents, quantity,
     deal_type, attribute, is_test, deal_date)
    VALUES ('one','one',gen_random_uuid(),'{}','泳训部','Independent sale','泳训课',10000,1,'new','新客',false,$1)`, [day]);
  const correctedCoach = { ...coach, slot: 2, product: 'Unlinked source deal' };
  const correction = '2026-12-20T09:00:00+08:00';
  await assert.rejects(commit([sales], [manifest[0]], correction), { code: '22023' });
  await commit([correctedCoach,sales], manifest, correction);
  await assertPending(['Independent sale']);
  assert.deepEqual(await sql("SELECT slot, product FROM public.wecom_deals WHERE deal_date=$1 AND dept='泳训部'", [day]),
    [{ slot: 2, product: 'Unlinked source deal' }]);
  assert.deepEqual(await sql(`SELECT array_agg((row->>'slot')::int ORDER BY w.observed_at) AS slots
    FROM assessment_private.report_withdrawal_observations w CROSS JOIN LATERAL jsonb_array_elements(w.source_rows) row
    WHERE w.day=$1 AND row->>'dept' = '泳训部'`, [day]), [{ slots: [1,1,2] }]);
  console.log('Withdrawal, stale marker, retry, same-price independent report, empty department and corrected source passed');

  const history = () => sql(`SELECT
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY id) FROM assessment_private.report_deals d) AS reports,
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY day) FROM assessment_private.deals_sync_windows w) AS windows,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY day,observed_at) FROM assessment_private.report_withdrawal_observations o) AS evidence,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY seq) FROM assessment_private.tv_celebration_events e) AS events`);
  const preserved = await history();
  await runMigration('report-pause');
  await runMigration('deals-reconcile-pause');
  await assert.rejects(preflight(), /dedicated writer ACL/);
  await db.exec('SET ROLE assessment_deals_writer');
  await assert.rejects(commit([correctedCoach,sales], manifest, correction), { code: '42501' });
  await db.exec('RESET ROLE');
  assert.deepEqual(await history(), preserved);
  await assertPending(['Independent sale']);
  assert.deepEqual(await sql('SELECT accepting, accepting_2027 FROM assessment_private.report_settings'),
    [{ accepting: false, accepting_2027: false }]);
  await runMigration('deals-reconcile');
  await preflight();
  await db.exec('SET ROLE assessment_deals_writer');
  await commit([correctedCoach,sales], manifest, correction);
  await assert.rejects(sql('SELECT * FROM assessment_private.report_withdrawal_observations'), { code: '42501' });
  await db.exec('RESET ROLE');
  assert.deepEqual(await history(), preserved);
  console.log('Pause and migration recovery preserved reports, events, source windows and snapshots');

  const meeting = [{ title: 'Synthetic draft', visibility: 'director_only', sourceType: 'getnote',
    sourceNoteId: 'fixture', sourceTitle: 'Fixture meeting', dedupeKey: 'fixture:item' }];
  const ingest = () => sql('SELECT public.assessment_ingest_task_draft($1::jsonb) AS result', [JSON.stringify(meeting)]);
  assert.equal((await ingest())[0].result.insertedCount, 1);
  assert.equal((await ingest())[0].result.skippedCount, 1);
  assert.deepEqual(await sql("SELECT visibility,status FROM assessment_private.tasks WHERE source_note_id='fixture'"),
    [{ visibility: 'director_only', status: 'draft' }]);
  console.log('Meeting draft import and retry passed');
} finally {
  if (peer) await peer.end();
  await db.close();
}
