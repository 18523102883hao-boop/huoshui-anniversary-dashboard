import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE) throw new Error('Set PGLITE_MODULE to the pinned local PGlite module');
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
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
  const migrations = ['performance-upstream', 'tv-upstream', 'report-upstream', 'report-products', 'deals-reconcile', 'tasks-upstream'];
  for (const migration of [...migrations, ...migrations.slice(1)]) {
    await db.exec(await readFile(new URL('../deploy/' + migration + '.sql', import.meta.url), 'utf8'));
  }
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
  const commit = (rows, manifest, stamp = '2026-12-19T09:00:00+08:00') =>
    sql('SELECT public.assessment_replace_deals($1,$1,$2,$3::jsonb,$4::jsonb,\'{}\'::jsonb)',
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
  assert.equal((await sql("SELECT has_function_privilege('anon','public.assessment_replace_deals(date,date,timestamptz,jsonb,jsonb,jsonb)','execute') AS allowed"))[0].allowed, false);
  console.log('Atomic rollback after deletion, retry, stale write, source completeness, selective deletion and ACL passed');

  const meeting = [{ title: 'Synthetic draft', visibility: 'director_only', sourceType: 'getnote',
    sourceNoteId: 'fixture', sourceTitle: 'Fixture meeting', dedupeKey: 'fixture:item' }];
  const ingest = () => sql('SELECT public.assessment_ingest_task_draft($1::jsonb) AS result', [JSON.stringify(meeting)]);
  assert.equal((await ingest())[0].result.insertedCount, 1);
  assert.equal((await ingest())[0].result.skippedCount, 1);
  assert.deepEqual(await sql("SELECT visibility,status FROM assessment_private.tasks WHERE source_note_id='fixture'"),
    [{ visibility: 'director_only', status: 'draft' }]);
  console.log('Meeting draft import and retry passed');
} finally {
  await db.close();
}
