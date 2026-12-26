/**
 * 模块 4 · CRM 客户公海 PGlite 隔离实测（不连接任何线上库；R1 复审修订）：
 *   PGLITE_MODULE=/tmp/s4-pglite/node_modules/@electric-sql/pglite/dist/index.js node test/crm-pool-db.mjs
 * 覆盖迁移幂等/回滚、12 个 RPC 最小权限、约束、真实适配器→SQL RPC→BFF 全链路，以及 B1/B2/M2/M3/M5/M6/M7/m5/m6 反例。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE) throw new Error('请设置 PGLITE_MODULE 指向本地 @electric-sql/pglite 入口文件');
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const { createCrmPoolPostgrestStore } = await import('../src/crm-pool-postgrest-store.mjs');
const { createHandler } = await import('../src/http-app.mjs');
const { hashPassword } = await import('../src/auth-core.mjs');
const { createMemoryStore } = await import('./support/memory-store.mjs');
const { demoSeed, DEMO_ACCOUNTS } = await import('./support/demo-seed.mjs');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'CrmPoolPersist2026';
const T0 = Date.parse('2026-12-26T02:00:00.000Z');
const EXPECTED_API_KEY = 'test-crm-pool-anon-key';
const EXPECTED_TOKEN = 'test-crm-pool-bff-token';
const STAFF_DEPARTMENTS = '13800000001=huiji,13800000002=yongxun,13800000003=huiji';
const STAFF_DIRECTORY = [
  { id: 'demo_admin', name: '杨馆长', phone: '13800000000', role: 'admin', department: 'admin', active: true },
  { id: 'demo_coach_a', name: '陈教练', phone: '13800000001', role: 'coach', department: 'huiji', active: true },
  { id: 'demo_coach_b', name: '林教练', phone: '13800000002', role: 'coach', department: 'yongxun', active: true },
  { id: 'demo_coach_c', name: '赵教练', phone: '13800000003', role: 'coach', department: 'huiji', active: true },
  { id: 'demo_manager', name: '周经理', phone: '13800000004', role: 'manager', department: 'huiji', active: true },
  { id: 'demo_manager_m', name: '钱经理', phone: '13800000005', role: 'manager', department: 'yongxun', active: true },
  { id: 'demo_left', name: '离职员工', phone: '13800000008', role: 'coach', department: 'huiji', active: false },
  { id: 'demo_marketing', name: '市场部示例', phone: '13800000006', role: 'marketing', department: 'general', active: true }
];
const fp = (text) => createHash('sha256').update(text).digest('hex');

const db = new PGlite();
const sql = (statement, params) => db.query(statement, params).then((result) => result.rows);
const one = async (statement, params) => (await sql(statement, params))[0];
let passed = 0;
function check(name, cond, detail = '') {
  if (!cond) throw new Error(`FAIL ${name} ${detail}`);
  passed += 1;
  console.log(`PASS ${name}${detail ? ' :: ' + detail : ''}`);
}
async function withRole(role, fn) {
  await db.exec(`SET ROLE ${role}`);
  try { return await fn(); } finally { await db.exec('RESET ROLE'); }
}

/* ------------------------- 伪 PostgREST 传输：真实执行 SQL RPC ------------------------- */
const RPC_SQL = Object.freeze({
  crm_pool_list_page: { args: ['p_query'], json: ['p_query'], sql: 'SELECT public.crm_pool_list_page($1::jsonb) AS data' },
  crm_pool_detail: { args: ['p_lead_id', 'p_actor_id', 'p_now', 'p_followup_limit', 'p_followup_offset', 'p_log_limit', 'p_log_offset'], sql: 'SELECT public.crm_pool_detail($1::text, $2::text, $3::timestamptz, $4::integer, $5::integer, $6::integer, $7::integer) AS data' },
  crm_pool_aggregate: { args: ['p_args'], json: ['p_args'], sql: 'SELECT public.crm_pool_aggregate($1::jsonb) AS data' },
  crm_pool_claim: { args: ['p_lead_id', 'p_actor_id', 'p_actor_name', 'p_department', 'p_now'], sql: 'SELECT public.crm_pool_claim($1::text, $2::text, $3::text, $4::text, $5::timestamptz) AS data' },
  crm_pool_followup: { args: ['p_payload'], json: ['p_payload'], sql: 'SELECT public.crm_pool_followup($1::jsonb) AS data' },
  crm_pool_action: { args: ['p_action', 'p_payload', 'p_allowed_departments'], json: ['p_payload'], sql: 'SELECT public.crm_pool_action($1::text, $2::jsonb, $3::text[]) AS data' },
  crm_pool_recycle: { args: ['p_now', 'p_department', 'p_allowed_departments'], sql: 'SELECT public.crm_pool_recycle($1::timestamptz, $2::text, $3::text[]) AS data' },
  crm_pool_import_batch: { args: ['p_batch', 'p_actor_id', 'p_actor_name', 'p_now'], json: ['p_batch'], sql: 'SELECT public.crm_pool_import_batch($1::jsonb, $2::text, $3::text, $4::timestamptz) AS data' },
  crm_pool_import_context: { args: ['p_phones', 'p_order_keys'], sql: 'SELECT public.crm_pool_import_context($1::text[], $2::text[]) AS data' },
  crm_pool_rollback_batch: { args: ['p_batch_id', 'p_actor_id', 'p_actor_name', 'p_now'], sql: 'SELECT public.crm_pool_rollback_batch($1::text, $2::text, $3::text, $4::timestamptz) AS data' },
  crm_pool_owner_return_all: { args: ['p_owner_id', 'p_actor_id', 'p_actor_name', 'p_note', 'p_now', 'p_allowed_departments', 'p_expected_lead_ids'], sql: 'SELECT public.crm_pool_owner_return_all($1::text, $2::text, $3::text, $4::text, $5::timestamptz, $6::text[], $7::text[]) AS data' },
  crm_pool_owner_transfer_all: { args: ['p_owner_id', 'p_to_owner_id', 'p_to_owner_name', 'p_to_owner_department', 'p_actor_id', 'p_actor_name', 'p_note', 'p_now', 'p_allowed_departments', 'p_expected_lead_ids'], sql: 'SELECT public.crm_pool_owner_transfer_all($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::timestamptz, $9::text[], $10::text[]) AS data' }
});
let rpcCalls = 0;
let dbChain = Promise.resolve();
function enqueue(fn) {
  const run = dbChain.then(fn, fn);
  dbChain = run.catch(() => {});
  return run;
}
function createPgliteFetch() {
  return async (url, init) => {
    const target = new URL(String(url));
    const match = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(target.pathname);
    if (!match || target.hostname !== 'example.supabase.co') {
      return new Response(JSON.stringify({ code: '404', message: 'not found' }), { status: 404 });
    }
    const spec = RPC_SQL[match[1]];
    if (!spec) return new Response(JSON.stringify({ code: '42883', message: 'unknown rpc' }), { status: 404 });
    if (init?.headers?.apikey !== EXPECTED_API_KEY || init?.headers?.Authorization !== 'Bearer ' + EXPECTED_TOKEN) {
      return new Response(JSON.stringify({ code: '42501', message: 'unauthorized rpc caller' }), { status: 401 });
    }
    const body = JSON.parse(init.body || '{}');
    const values = spec.args.map((name) => {
      const value = body[name];
      if (value === undefined || value === null) return null;
      if (Array.isArray(value)) {
        return '{' + value.map((item) => '"' + String(item).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',') + '}';
      }
      return (spec.json || []).includes(name) ? JSON.stringify(value) : String(value);
    });
    return enqueue(async () => {
      rpcCalls += 1;
      await db.exec('SET ROLE crm_pool_bff');
      try {
        const rows = await sql(spec.sql, values);
        const data = rows[0]?.data ?? null;
        return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
      } catch (error) {
        const code = String(error?.code || 'XX000');
        const status = code === '42501' ? 403 : 400;
        return new Response(JSON.stringify({ code, message: error?.message || 'rpc error', details: null, hint: null }), { status, headers: { 'content-type': 'application/json' } });
      } finally {
        await db.exec('RESET ROLE');
      }
    });
  };
}

/* ------------------------- BFF 测试夹具 ------------------------- */
function buildAuthSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_a: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_c: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}
function createStore() {
  return createCrmPoolPostgrestStore({
    baseUrl: 'https://example.supabase.co', apiKey: EXPECTED_API_KEY, token: EXPECTED_TOKEN,
    fetchImpl: createPgliteFetch(), timeoutMs: 20000
  });
}
async function startServer(nowRef) {
  const store = createMemoryStore(buildAuthSeed());
  const crmPoolStore = createStore();
  const handler = createHandler({
    store,
    config: {
      secret: 'test-crm-pool-persist-secret', pepper: '', staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      adminPhones: ['13800000000'], managerPhones: ['13800000004', '13800000005'], marketingPhones: ['13800000006'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      crmStaffDepartments: STAFF_DEPARTMENTS, crmStaffDirectory: STAFF_DIRECTORY,
      crmPoolSyntheticOnly: true, crmPoolDialMode: 'simulated', crmPoolStore,
      now: () => nowRef.ms, localPublicMount: true, sessionCacheTtlMs: 0, sessionTtlMs: 365 * 86400 * 1000
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, store: crmPoolStore, close: () => new Promise((resolve) => server.close(resolve)) };
}
async function loginClient(base, phone) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, password: TEST_PASSWORD })
  });
  assert.equal(loginRes.status, 200, `login ${phone}`);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method, headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text };
    }
  };
}
async function collectClaimable(client, count) {
  const out = [];
  for (let page = 1; page <= 10 && out.length < count; page += 1) {
    const res = await client.request(`/api/crm-pool/pool?page=${page}&pageSize=50`);
    const items = res.body?.data?.items || [];
    for (const item of items) if (item.claimable && !out.includes(item.id)) out.push(item.id);
    if (!res.body?.data?.hasMore) break;
  }
  return out.slice(0, count);
}

const CRM_TABLES = ['crm_leads', 'crm_lead_orders', 'crm_lead_followups', 'crm_lead_pool_logs'];
const PUBLIC_RPCS = [
  ['crm_pool_list_page', 'public.crm_pool_list_page(jsonb)'],
  ['crm_pool_detail', 'public.crm_pool_detail(text, text, timestamptz, integer, integer, integer, integer)'],
  ['crm_pool_aggregate', 'public.crm_pool_aggregate(jsonb)'],
  ['crm_pool_claim', 'public.crm_pool_claim(text, text, text, text, timestamptz)'],
  ['crm_pool_followup', 'public.crm_pool_followup(jsonb)'],
  ['crm_pool_action', 'public.crm_pool_action(text, jsonb, text[])'],
  ['crm_pool_recycle', 'public.crm_pool_recycle(timestamptz, text, text[])'],
  ['crm_pool_import_batch', 'public.crm_pool_import_batch(jsonb, text, text, timestamptz)'],
  ['crm_pool_import_context', 'public.crm_pool_import_context(text[], text[])'],
  ['crm_pool_rollback_batch', 'public.crm_pool_rollback_batch(text, text, text, timestamptz)'],
  ['crm_pool_owner_return_all', 'public.crm_pool_owner_return_all(text, text, text, text, timestamptz, text[], text[])'],
  ['crm_pool_owner_transfer_all', 'public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz, text[], text[])']
];

try {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE authenticator;
    CREATE ROLE assessment_director_reader NOLOGIN NOINHERIT;
    CREATE SCHEMA assessment_private;
    CREATE TABLE assessment_private.legacy_tasks (id text PRIMARY KEY, title text);
    INSERT INTO assessment_private.legacy_tasks VALUES ('legacy-1', '既有任务不动');
    CREATE TABLE public.assessment_legacy_kv (key text PRIMARY KEY, value text);
    GRANT SELECT ON public.assessment_legacy_kv TO anon;
    INSERT INTO public.assessment_legacy_kv VALUES ('k', 'v');
  `);
  const migrationSql = await readFile(new URL('../sql/20261226_crm_pool_schema.sql', import.meta.url), 'utf8');
  const rollbackSql = await readFile(new URL('../deploy/crm-pool-rollback.sql', import.meta.url), 'utf8');

  /* ============================== 1. 迁移幂等 ============================== */
  await db.exec(migrationSql);
  await db.exec(migrationSql);
  check('migration_idempotent_twice', true);

  /* ============================== 2. 权限矩阵 / RLS ============================== */
  const tableRows = await sql(`SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='crm_pool_private' AND c.relkind='r' ORDER BY c.relname`);
  check('crm_pool_tables_created', CRM_TABLES.every((name) => tableRows.some((row) => row.relname === name)) && tableRows.length === 4, tableRows.map((r) => r.relname).join(','));
  check('all_crm_pool_tables_rls_enabled', tableRows.every((row) => row.relrowsecurity === true));
  const policies = await sql(`SELECT policyname FROM pg_policies WHERE schemaname='crm_pool_private'`);
  check('no_rls_policies_default_deny', policies.length === 0);
  for (const [rpc, signature] of PUBLIC_RPCS) {
    const exists = await one(`SELECT to_regprocedure($1) AS fn`, [signature]);
    check(`rpc_exists_${rpc}`, exists?.fn !== null, signature);
    for (const role of ['anon', 'authenticated', 'service_role', 'assessment_director_reader']) {
      const row = await one(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS allowed`, [role, signature]);
      check(`deny_${role}_${rpc}`, row.allowed === false);
    }
    const allowed = await one(`SELECT has_function_privilege('crm_pool_bff', $1, 'EXECUTE') AS allowed`, [signature]);
    check(`allow_crm_pool_bff_${rpc}`, allowed.allowed === true);
  }
  for (const role of ['anon', 'authenticated', 'service_role', 'crm_pool_bff']) {
    const usage = await one(`SELECT has_schema_privilege($1, 'crm_pool_private', 'USAGE') AS allowed`, [role]);
    check(`deny_schema_usage_${role}`, usage.allowed === false);
  }
  for (const table of CRM_TABLES) {
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const leaks = await sql(`
        SELECT r.rolname FROM unnest(ARRAY['anon','authenticated','service_role','crm_pool_bff']) AS r(rolname)
        WHERE has_table_privilege(r.rolname, $1, $2)`, [`crm_pool_private.${table}`, priv]);
      check(`deny_${priv}_${table}`, leaks.length === 0, JSON.stringify(leaks));
    }
  }
  for (const helper of [
    'crm_pool_private.crm_fail(text)', 'crm_pool_private.new_id(text)',
    'crm_pool_private.sanitize_source(text)', 'crm_pool_private.sanitize_ticket(text)'
  ]) {
    for (const role of ['anon', 'authenticated', 'service_role', 'crm_pool_bff']) {
      const row = await one(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS allowed`, [role, helper]);
      check(`deny_private_${role}_${helper.split('.')[1].split('(')[0]}`, row.allowed === false);
    }
  }
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await withRole(role, async () => {
      await assert.rejects(() => sql(`SELECT public.crm_pool_list_page('{"status":"pool"}'::jsonb)`), /permission denied/);
      await assert.rejects(() => sql(`SELECT * FROM crm_pool_private.crm_leads`), /permission denied/);
      await assert.rejects(() => sql(`SELECT public.crm_pool_recycle(now(), '')`), /permission denied/);
    });
    check(`role_${role}_anonymous_access_denied`, true);
  }
  await withRole('crm_pool_bff', async () => {
    await assert.rejects(() => sql(`SELECT * FROM crm_pool_private.crm_leads`), /permission denied/);
    await assert.rejects(() => sql(`SELECT crm_pool_private.new_id('x')`), /permission denied/);
    const page = await one(`SELECT public.crm_pool_list_page('{"status":"pool","page":1,"pageSize":30}'::jsonb) AS r`);
    check('bff_rpc_list_page_ok_without_table_grant', page.r?.items?.length === 0 && page.r?.total === 0);
    const missing = await one(`SELECT public.crm_pool_list_page('{"status":"bogus"}'::jsonb) AS r`).catch((error) => error);
    check('bff_invalid_resource_rejected', /CRM_POOL:INVALID_RESOURCE/.test(String(missing?.message || '')));
  });

  /* ============================== 3. 数据库约束（第二道保险） ============================== */
  let constraintImport;
  await withRole('crm_pool_bff', async () => {
    const baseLead = {
      id: 'lead_constraint_1', phone: '13900009999', phone_masked: '139****9999', name: '合成约束样本', name_masked: '合*****',
      source_channel: '自由文本张三13800000001', pool_status: 'pool', owner_id: ''
    };
    constraintImport = await one(`SELECT public.crm_pool_import_batch($1::jsonb, 'u', 'U', '2026-12-26T02:00:00Z') AS r`, [JSON.stringify({
      batchId: 'CONSTRAINT-BATCH-1', sourceName: '约束测试', fixtureId: 'SYN-BATCH-20261226-01', fingerprint: fp('constraint-batch-1'),
      leads: [{ ...baseLead, ticket_types: ['李四13900001111'], orders: [{ order_no: 'C-1', dedupe_key: 'douyin:C-1', ticket_type: '自由票种13800002222', source: '王五13800003333' }] }]
    })]);
    const emptyRes = await one(`SELECT public.crm_pool_import_batch($1::jsonb, 'u', 'U', '2026-12-26T02:00:00Z') AS r`, [JSON.stringify({
      batchId: 'CONSTRAINT-EMPTY', fingerprint: fp('empty'), leads: []
    })]).catch((error) => error);
    check('import_sql_empty_batch_rejected', /CRM_POOL:EMPTY_IMPORT_BATCH/.test(String(emptyRes?.message || '')));
    const conflictRes = await one(`SELECT public.crm_pool_import_batch($1::jsonb, 'u', 'U', '2026-12-26T02:00:00Z') AS r`, [JSON.stringify({
      batchId: 'CONSTRAINT-BATCH-1', fingerprint: fp('different'), leads: [baseLead]
    })]).catch((error) => error);
    check('import_sql_same_batch_different_fingerprint_conflict', /CRM_POOL:BATCH_CONFLICT/.test(String(conflictRes?.message || '')));
  });
  const sanitizedLead = await one(`SELECT source_channel, ticket_types::text AS t FROM crm_pool_private.crm_leads WHERE id='lead_constraint_1'`);
  const sanitizedOrder = await one(`SELECT ticket_type, source FROM crm_pool_private.crm_lead_orders WHERE dedupe_key='douyin:C-1'`);
  check('import_sql_sanitizes_controlled_enums', constraintImport.r?.insertedLeads === 1
    && sanitizedLead?.source_channel === '其他' && sanitizedLead?.t === '["其他"]'
    && sanitizedOrder?.ticket_type === '其他' && sanitizedOrder?.source === '其他', JSON.stringify({ sanitizedLead, sanitizedOrder }));
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name, pool_status, owner_id) VALUES ('bad1','13900008888','139****8888','x','pool','u1')`), /crm_leads_status_owner_check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name, pool_status, owner_id, claimed_at) VALUES ('bad2','13900008887','139****8887','x','claimed','',now())`), /crm_leads_status_owner_check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name, pool_status, owner_id) VALUES ('bad3','13900008886','139****8886','x','invalid_stopped','u1')`), /crm_leads_invalid_frozen_check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name, pool_status, owner_id, claimed_at) VALUES ('bad4','13900008885','139****8885','x','claimed','u1',NULL)`), /crm_leads_claim_times_check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name) VALUES ('bad5','12345','139****8884','x')`), /check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name) VALUES ('bad6','13900008883','13900008883','x')`), /check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name, source_channel) VALUES ('bad7','13900008882','139****8882','x','张三13800000001')`), /crm_leads_source_enum_check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_lead_orders (id, lead_id, phone, order_no, dedupe_key, ticket_type) VALUES ('bad_o2','lead_constraint_1','13900009999','C-2','douyin:C-2','李四13800001111')`), /crm_lead_orders_ticket_enum_check/);
  check('db_lead_and_order_constraints', true);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_lead_orders (id, lead_id, phone, order_no, dedupe_key) VALUES ('bad_o','lead_constraint_1','13900009999','C-1','douyin:C-1')`), /duplicate key|unique/);
  check('db_order_dedupe_unique', true);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_lead_followups (id, lead_id, kind, result, actor_id) VALUES ('bad_f','lead_constraint_1','followup',NULL,'u1')`), /crm_lead_followups_kind_shape/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_lead_followups (id, lead_id, kind, result, actor_id) VALUES ('bad_f2','lead_constraint_1','followup','bogus','u1')`), /check/);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_lead_followups (id, lead_id, kind, appointment_at, actor_id) VALUES ('bad_f3','lead_constraint_1','appointment',NULL,'u1')`), /crm_lead_followups_kind_shape/);
  check('db_followup_shape_check', true);
  await assert.rejects(() => sql(`INSERT INTO crm_pool_private.crm_lead_pool_logs (id, action) VALUES ('bad_l','bogus_action')`), /check/);
  check('db_log_action_enum', true);
  await db.exec(`DELETE FROM crm_pool_private.crm_lead_orders; DELETE FROM crm_pool_private.crm_leads; DELETE FROM crm_pool_private.crm_lead_pool_logs;`);
  check('constraint_fixture_cleaned', (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads`)).n === 0);

  /* ============================== 4. 真实适配器 + BFF 全链路 ============================== */
  const nowRef = { ms: T0 };
  const srv = await startServer(nowRef);
  let fixture;
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);
    const coachB = await loginClient(srv.base, DEMO_ACCOUNTS.coachB.phone);
    const coachC = await loginClient(srv.base, '13800000003');
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone);
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone);
    fixture = (await admin.request('/api/crm-pool/admin/import/synthetic-fixture')).body.data;
    const precheck = await admin.request('/api/crm-pool/import/precheck', { method: 'POST', body: { fixtureId: fixture.batchId } });
    check('pg_precheck_report', precheck.status === 200 && precheck.body.data.totalRows === 689 && precheck.body.data.usedScheduleRows === 544
      && precheck.body.data.validFormatRows === 518 && precheck.body.data.excludedTotal === 118 && precheck.body.data.eligibleRows === 400
      && precheck.body.data.mergedLeadCount === 325 && precheck.body.data.mergedOrderCount === 400 && precheck.body.data.duplicatePhoneRows === 75
      && precheck.body.data.fingerprint?.length === 64, JSON.stringify(precheck.body.data || {}).slice(0, 160));
    const evil = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: 'EVIL-BATCH', batchId: 'EVIL-BATCH', rows: [{ name: '外部明文', phone: '13800009999' }] } });
    check('pg_import_rejects_uncontrolled_fixture', evil.status === 400 && evil.body.code === 'INVALID_FIXTURE');
    // M6：即使携带任意外部 rows，服务端也仅按受控夹具 ID 生成合成数据
    const commit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: fixture.batchId, batchId: fixture.batchId, sourceName: '篡改来源', rows: [{ name: '外部明文张三', phone: '13800009999', source: '外部来源' }] } });
    check('pg_import_commit_reconcile', commit.status === 200 && commit.body.data.insertedLeads === 325 && commit.body.data.insertedOrders === 400
      && commit.body.data.reconcile.ok === true && commit.body.data.after.leads === 325 && commit.body.data.after.orders === 400
      && commit.body.data.report.mergedLeadCount === 325 && commit.body.data.summary.leads === 325,
      JSON.stringify(commit.body).slice(0, 200));
    check('pg_import_ignores_external_rows', (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads WHERE phone='13800009999'`)).n === 0);
    const recommit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: fixture.batchId, batchId: fixture.batchId } });
    check('pg_import_idempotent', recommit.status === 200 && recommit.body.data.idempotent === true && recommit.body.data.insertedLeads === 0 && recommit.body.data.insertedOrders === 0
      && recommit.body.data.summary.leads === 325 && recommit.body.data.report.mergedLeadCount === 325 && recommit.body.data.reconcile.ok === true);
    check('pg_db_counts_after_import', (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads`)).n === 325
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_orders`)).n === 400
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE action='import_batch' AND batch_id=$1`, [fixture.batchId])).n === 1);

    const bootA = await coachA.request('/api/crm-pool/bootstrap');
    check('pg_pool_masked_paginated', bootA.status === 200 && bootA.body.data.pool.length === 30 && bootA.body.data.poolPaging.total === 325
      && bootA.body.data.poolPaging.pageSize === 30 && bootA.body.data.dialPolicy.mode === 'simulated' && bootA.body.data.dialPolicy.syntheticOnly === true
      && !/1390002\d{4}/.test(bootA.text) && !/1[3-9]\d{9}/.test(JSON.stringify(bootA.body.data.pool)));
    const page1 = await coachA.request('/api/crm-pool/pool?page=1&pageSize=30');
    const page2 = await coachA.request('/api/crm-pool/pool?page=2&pageSize=30');
    const pageMax = await coachA.request('/api/crm-pool/pool?page=1&pageSize=999');
    check('pg_pool_server_pagination_and_cap', page1.body.data.items.length === 30 && page1.body.data.total === 325 && page1.body.data.hasMore === true
      && page2.body.data.items.length === 30 && page2.body.data.items[0].id !== page1.body.data.items[0].id
      && pageMax.body.data.pageSize === 50 && pageMax.body.data.items.length === 50);
    const filtered = await coachA.request('/api/crm-pool/pool?source=其他表&search=139****&pageSize=50');
    check('pg_pool_filter_source_and_search', filtered.status === 200 && filtered.body.data.items.length > 0
      && filtered.body.data.items.every((item) => item.source_channel === '其他表' && item.phone_masked.includes('139')));
    const pool = page1.body.data.items;
    const ids = pool.map((item) => item.id);

    // 原子领取唯一 + B2 退回不泄露明文
    const claim0 = await coachA.request(`/api/crm-pool/leads/${ids[0]}/claim`, { method: 'POST', body: {} });
    const claim0Detail = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    check('pg_claim_success_unlocks_phone', claim0.status === 200 && claim0Detail.status === 200
      && /^1390002\d{4}$/.test(claim0Detail.body.data.lead.phone)
      && claim0Detail.body.data.lead.owner_id === 'demo_coach_a' && claim0Detail.body.data.lead.department === 'huiji'
      && claim0.body.data.ok === true && !/1390002\d{4}/.test(claim0.text), 'N4 领取写响应最小确认，明文仅经受控详情 GET');
    const claim0B = await coachB.request(`/api/crm-pool/leads/${ids[0]}/claim`, { method: 'POST', body: {} });
    check('pg_second_claim_409', claim0B.status === 409 && claim0B.body.code === 'LEAD_ALREADY_CLAIMED' && !/1390002\d{4}/.test(claim0B.text));
    check('pg_other_owner_detail_403', (await coachB.request(`/api/crm-pool/leads/${ids[0]}`)).status === 403
      && (await admin.request(`/api/crm-pool/leads/${ids[0]}`)).body.data.lead.phone === claim0Detail.body.data.lead.phone);
    check('marketing_crm_403', (await marketing.request('/api/crm-pool/bootstrap')).status === 403
      && (await marketing.request('/api/crm-pool/pool')).status === 403);

    // 跟进 + 预约（m6：预约 result 统一 NULL）
    const follow = await coachA.request(`/api/crm-pool/leads/${ids[0]}/followups`, { method: 'POST', body: { result: 'connected', intentLevel: 'high', note: 'SQL 全链路跟进', nextFollowupAt: '2026-12-27T02:00:00.000Z' } });
    const afterFollowDetail = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    check('pg_followup_saved', follow.status === 200 && afterFollowDetail.body.data.lead.intent_level === 'high'
      && afterFollowDetail.body.data.followups[0].result === 'connected' && !/1390002\d{4}/.test(follow.text));
    const appt = await coachA.request(`/api/crm-pool/leads/${ids[0]}/appointment`, { method: 'POST', body: { appointmentAt: '2026-12-28T02:00:00.000Z', appointmentNote: '合成预约' } });
    const afterApptDetail = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    check('pg_appointment_saved', appt.status === 200 && afterApptDetail.body.data.lead.appointment_at === '2026-12-28T02:00:00.000Z'
      && afterApptDetail.body.data.followups.some((item) => item.kind === 'appointment' && item.result === '') && !/1390002\d{4}/.test(appt.text));
    check('pg_appointment_result_null_in_db', (await one(`SELECT result IS NULL AS n FROM crm_pool_private.crm_lead_followups WHERE lead_id=$1 AND kind='appointment'`, [ids[0]])).n === true);
    const detail0 = await coachA.request(`/api/crm-pool/leads/${ids[0]}`);
    check('pg_detail_single_rpc_followups', detail0.status === 200 && detail0.body.data.followups.length === 2 && detail0.body.data.followups_total === 2);
    await coachA.request(`/api/crm-pool/leads/${ids[1]}/claim`, { method: 'POST', body: {} });
    const invalid = await coachA.request(`/api/crm-pool/leads/${ids[1]}/followups`, { method: 'POST', body: { result: 'invalid_number', note: '空号' } });
    const invalidDetail = await coachA.request(`/api/crm-pool/leads/${ids[1]}`);
    check('pg_followup_invalid_stops', invalid.status === 200 && invalidDetail.body.data.lead.pool_status === 'invalid_stopped' && invalidDetail.body.data.lead.frozen_reason === '空号'
      && !/1390002\d{4}/.test(invalid.text)
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE lead_id=$1 AND action='invalid_stop'`, [ids[1]])).n === 1);
    check('pg_invalid_followup_409', (await coachA.request(`/api/crm-pool/leads/${ids[1]}/followups`, { method: 'POST', body: { result: 'connected' } })).status === 409);
    await coachA.request(`/api/crm-pool/leads/${ids[2]}/claim`, { method: 'POST', body: {} });
    const longNote = '成交备注'.repeat(125);
    const conv = await coachA.request(`/api/crm-pool/leads/${ids[2]}/convert`, { method: 'POST', body: { note: longNote } });
    const convDetail = await coachA.request(`/api/crm-pool/leads/${ids[2]}`);
    const convLog = await one(`SELECT reason, length(detail->>'note')::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE lead_id=$1 AND action='convert'`, [ids[2]]);
    check('pg_convert_releases_and_audit_consistent', conv.status === 200 && convDetail.body.data.lead.pool_status === 'converted'
      && !/1390002\d{4}/.test(conv.text)
      && convLog.reason.length === 160 && convLog.n === 500 && (await coachA.request('/api/crm-pool/bootstrap')).body.data.capacity.held === 1);

    // 退回双冷却 + N4 写响应最小确认，按写入后实际状态经详情 GET 展示脱敏公海 DTO
    await coachA.request(`/api/crm-pool/leads/${ids[3]}/claim`, { method: 'POST', body: {} });
    const returned = await coachA.request(`/api/crm-pool/leads/${ids[3]}/return`, { method: 'POST', body: { reason: '预算不符' } });
    const returnedDetail = await coachA.request(`/api/crm-pool/leads/${ids[3]}`);
    check('pg_return_sets_cooldown_and_masked_response', returned.status === 200 && returned.body.data.ok === true && returned.body.data.pool_status === 'pool'
      && returned.body.data.lead === undefined && !/1390002\d{4}/.test(returned.text)
      && returnedDetail.body.data.lead.pool_status === 'pool' && returnedDetail.body.data.masked === true
      && returnedDetail.body.data.lead.phone === undefined && returnedDetail.body.data.lead.name === undefined
      && returnedDetail.body.data.lead.cooldown_until === new Date(T0 + 3 * 86400000).toISOString(), JSON.stringify(returned.body).slice(0, 300));
    nowRef.ms = T0 + 3 * 86400000 - 1;
    check('pg_global_cooldown_blocks', (await coachB.request(`/api/crm-pool/leads/${ids[3]}/claim`, { method: 'POST', body: {} })).body.code === 'COOLDOWN_ACTIVE');
    nowRef.ms = T0 + 3 * 86400000;
    const origBlocked = await coachA.request(`/api/crm-pool/leads/${ids[3]}/claim`, { method: 'POST', body: {} });
    check('pg_original_claimer_7d_blocks', origBlocked.status === 409 && origBlocked.body.code === 'COOLDOWN_ACTIVE');
    await coachA.request(`/api/crm-pool/leads/${ids[0]}/followups`, { method: 'POST', body: { result: 'no_answer', note: '保持活跃' } });
    nowRef.ms = T0 + 7 * 86400000 - 1;
    check('pg_original_claimer_still_blocked_before_7d', (await coachA.request(`/api/crm-pool/leads/${ids[3]}/claim`, { method: 'POST', body: {} })).body.code === 'COOLDOWN_ACTIVE');
    nowRef.ms = T0 + 7 * 86400000;
    check('pg_original_claimer_can_claim_at_7d', (await coachA.request(`/api/crm-pool/leads/${ids[3]}/claim`, { method: 'POST', body: {} })).status === 200);
    await coachA.request(`/api/crm-pool/leads/${ids[3]}/stop`, { method: 'POST', body: { reason: '主动停联' } });
    await coachA.request(`/api/crm-pool/leads/${ids[0]}/stop`, { method: 'POST', body: { reason: '主动停联' } });

    // 24h 自动回收 + 逾期禁领 + 7d 回收（管理员全局回收）
    const tBase = nowRef.ms;
    await coachB.request(`/api/crm-pool/leads/${ids[4]}/claim`, { method: 'POST', body: {} });
    await coachA.request(`/api/crm-pool/leads/${ids[5]}/claim`, { method: 'POST', body: {} });
    nowRef.ms = tBase + 3600000;
    await coachA.request(`/api/crm-pool/leads/${ids[5]}/followups`, { method: 'POST', body: { result: 'connected', note: '首次跟进' } });
    nowRef.ms = tBase + 24 * 3600000 - 1;
    check('pg_recycle_boundary_before_24h_zero', (await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} })).body.data.recycled === 0);
    // 经理按本部门回收：会籍经理只回收 coachA（huiji），不回收 coachB（yongxun）
    nowRef.ms = tBase + 24 * 3600000;
    const overdueBlocked = await coachB.request(`/api/crm-pool/leads/${ids[6]}/claim`, { method: 'POST', body: {} });
    check('pg_overdue_claim_blocked', overdueBlocked.status === 409 && overdueBlocked.body.code === 'OVERDUE_CLAIM_BLOCKED');
    const managerRecycle = await manager.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    check('pg_manager_recycle_scoped_to_department', managerRecycle.status === 200 && managerRecycle.body.data.recycled === 0, JSON.stringify(managerRecycle.body.data));
    const r1 = await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    check('pg_recycle_24h', r1.status === 200 && r1.body.data.recycled === 1 && r1.body.data.leadIds[0] === ids[4]);
    check('pg_recycle_log_and_cooldown', (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE lead_id=$1 AND action='recycle' AND actor_id='system' AND reason='system_no_first_followup_24h'`, [ids[4]])).n === 1
      && (await one(`SELECT cooldown_until IS NOT NULL AS c FROM crm_pool_private.crm_leads WHERE id=$1`, [ids[4]])).c === true);
    check('pg_recycle_idempotent', (await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} })).body.data.recycled === 0);
    const tFollow = tBase + 3600000;
    nowRef.ms = tFollow + 7 * 86400000 - 1;
    check('pg_recycle_boundary_before_7d_zero', (await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} })).body.data.recycled === 0);
    nowRef.ms = tFollow + 7 * 86400000;
    const r7 = await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    check('pg_recycle_7d', r7.status === 200 && r7.body.data.leadIds.includes(ids[5])
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE lead_id=$1 AND action='recycle' AND reason='system_no_followup_7d'`, [ids[5]])).n === 1
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_followups WHERE lead_id=$1`, [ids[5]])).n >= 1, '历史跟进保留');

    // 库容 20 + 看板当前/累计口径
    nowRef.ms += 60 * 3600000;
    const poolIds = await collectClaimable(coachA, 25);
    let capOk = 0;
    for (let i = 0; i < 20; i += 1) {
      const res = await coachA.request(`/api/crm-pool/leads/${poolIds[i]}/claim`, { method: 'POST', body: {} });
      if (res.status === 200) capOk += 1;
    }
    const capBlocked = await coachA.request(`/api/crm-pool/leads/${poolIds[20]}/claim`, { method: 'POST', body: {} });
    check('pg_capacity_20_enforced', capOk === 20 && capBlocked.status === 409 && capBlocked.body.code === 'CAPACITY_LIMIT_REACHED');
    // m4：满 20 时公海列表/详情一致返回容量原因，写操作同样 409
    const poolFull = await coachA.request('/api/crm-pool/pool?page=1&pageSize=50');
    const poolFullItem = poolFull.body.data.items.find((item) => item.id === poolIds[21]);
    check('pg_pool_list_capacity_block_reason', poolFullItem?.claimable === false && poolFullItem?.claim_block_reason === 'CAPACITY_LIMIT_REACHED');
    const fullDetail = await coachA.request(`/api/crm-pool/leads/${poolIds[21]}`);
    check('pg_pool_detail_claim_block_consistent', fullDetail.status === 200 && fullDetail.body.data.lead.claimable === false
      && fullDetail.body.data.lead.claim_block_reason === 'CAPACITY_LIMIT_REACHED' && fullDetail.body.data.permissions.can_claim === false
      && fullDetail.body.data.permissions.claim_block_reason === 'CAPACITY_LIMIT_REACHED');
    const convCap = await coachA.request(`/api/crm-pool/leads/${poolIds[0]}/convert`, { method: 'POST', body: { note: '成交释放' } });
    const capNext = await coachA.request(`/api/crm-pool/leads/${poolIds[20]}/claim`, { method: 'POST', body: {} });
    check('pg_capacity_excludes_converted', convCap.status === 200 && capNext.status === 200 && (await coachA.request('/api/crm-pool/bootstrap')).body.data.capacity.held === 20);

    // M2/M3：经理部门隔离 + 可信目录校验 + 原子批量
    const xLead = poolIds[2];
    const transferOne = await admin.request(`/api/crm-pool/leads/${xLead}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b', toOwnerName: '林教练', note: '区域调整' } });
    const transferredDetail = await coachB.request(`/api/crm-pool/leads/${xLead}`);
    check('pg_admin_transfer_moves_access', transferOne.status === 200 && transferOne.body.data.toOwnerId === 'demo_coach_b'
      && transferredDetail.status === 200 && transferredDetail.body.data.lead.owner_id === 'demo_coach_b' && transferredDetail.body.data.lead.department === 'yongxun'
      && (await coachA.request(`/api/crm-pool/leads/${xLead}`)).status === 403
      && !/1390002\d{4}/.test(transferOne.text));
    const crossDetail = await manager.request(`/api/crm-pool/leads/${xLead}`);
    const crossReturn = await manager.request(`/api/crm-pool/leads/${xLead}/admin-return`, { method: 'POST', body: {} });
    const crossTransfer = await manager.request(`/api/crm-pool/leads/${poolIds[3]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_b' } });
    check('pg_manager_cross_department_403', crossDetail.status === 403 && crossDetail.body.code === 'CROSS_DEPARTMENT'
      && crossReturn.status === 403 && crossReturn.body.code === 'CROSS_DEPARTMENT'
      && crossTransfer.status === 403 && crossTransfer.body.code === 'TARGET_OUT_OF_DEPARTMENT');
    const targetMissing = await manager.request(`/api/crm-pool/leads/${poolIds[3]}/transfer`, { method: 'POST', body: { toOwnerId: 'ghost_user' } });
    const targetLeft = await admin.request(`/api/crm-pool/leads/${poolIds[3]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_left' } });
    const targetMarketing = await admin.request(`/api/crm-pool/leads/${poolIds[3]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_marketing' } });
    check('pg_transfer_target_must_be_trusted_active_crm_staff', targetMissing.status === 400 && targetMissing.body.code === 'TARGET_NOT_ELIGIBLE'
      && targetLeft.status === 400 && targetLeft.body.code === 'TARGET_NOT_ELIGIBLE'
      && targetMarketing.status === 400 && targetMarketing.body.code === 'TARGET_NOT_ELIGIBLE');
    const transferSelf = await manager.request(`/api/crm-pool/leads/${poolIds[3]}/transfer`, { method: 'POST', body: { toOwnerId: 'demo_coach_a' } });
    check('pg_transfer_to_self_400', transferSelf.status === 400 && transferSelf.body.code === 'TRANSFER_TO_SELF');
    const adminReturnCross = await admin.request(`/api/crm-pool/leads/${xLead}/admin-return`, { method: 'POST', body: { note: '客户异议' } });
    const adminReturnedDetail = await admin.request(`/api/crm-pool/leads/${xLead}`);
    check('pg_admin_return_masked_response', adminReturnCross.status === 200 && adminReturnCross.body.data.ok === true && adminReturnCross.body.data.lead === undefined
      && !/1390002\d{4}/.test(adminReturnCross.text)
      && adminReturnedDetail.body.data.lead.pool_status === 'pool' && adminReturnedDetail.body.data.masked === true
      && adminReturnedDetail.body.data.lead.phone === undefined
      && (await one(`SELECT cooldown_until IS NULL AS c FROM crm_pool_private.crm_leads WHERE id=$1`, [xLead])).c === true);
    // 批量回池/转交：经理仅可操作本部门；管理员全局
    const bIds = await collectClaimable(coachB, 2);
    const bClaim1 = await coachB.request(`/api/crm-pool/leads/${bIds[0]}/claim`, { method: 'POST', body: {} });
    const bClaim2 = await coachB.request(`/api/crm-pool/leads/${bIds[1]}/claim`, { method: 'POST', body: {} });
    check('pg_coach_b_ready_for_bulk', bClaim1.status === 200 && bClaim2.status === 200, JSON.stringify([bClaim1.body, bClaim2.body]).slice(0, 200));
    const crossBulkReturn = await manager.request('/api/crm-pool/admin/owners/demo_coach_b/return-all', { method: 'POST', body: {} });
    check('pg_manager_cross_bulk_return_403', crossBulkReturn.status === 403 && crossBulkReturn.body.code === 'CROSS_DEPARTMENT');
    const bulkReturn = await manager.request('/api/crm-pool/admin/owners/demo_coach_a/return-all', { method: 'POST', body: { note: '模拟离职回池' } });
    check('pg_owner_bulk_return_all', bulkReturn.status === 200 && bulkReturn.body.data.affected === 19 && (await coachA.request('/api/crm-pool/bootstrap')).body.data.capacity.held === 0);
    // 批量转交原子：目标剩余容量不足时整批失败、不产生部分成功
    // 先让 coachC（huiji）持有 19 个在库，则 coachB 的 2 个批量转给 coachC 必超 20 → 409 CAPACITY_LIMIT_REACHED 且 coachB 仍保留 2 个
    const poolC = await collectClaimable(coachC, 19);
    let cOk = 0;
    for (const id of poolC) { if ((await coachC.request(`/api/crm-pool/leads/${id}/claim`, { method: 'POST', body: {} })).status === 200) cOk += 1; }
    const crossBulkTransfer = await manager.request('/api/crm-pool/admin/owners/demo_coach_b/transfer-all', { method: 'POST', body: { toOwnerId: 'demo_coach_c', note: '越权' } });
    check('pg_manager_cross_bulk_transfer_403', crossBulkTransfer.status === 403 && crossBulkTransfer.body.code === 'CROSS_DEPARTMENT');
    const fullBulkTransfer = await admin.request('/api/crm-pool/admin/owners/demo_coach_b/transfer-all', { method: 'POST', body: { toOwnerId: 'demo_coach_c', toOwnerName: '赵教练', note: '容量不足批量' } });
    check('pg_bulk_transfer_atomic_capacity_no_partial', cOk === 19 && fullBulkTransfer.status === 409 && fullBulkTransfer.body.code === 'CAPACITY_LIMIT_REACHED'
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads WHERE owner_id='demo_coach_b' AND pool_status='claimed'`)).n === 2
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads WHERE owner_id='demo_coach_c' AND pool_status='claimed'`)).n === 19);
    // 释放 coachC 一个名额后原子转交成功
    await coachC.request(`/api/crm-pool/leads/${poolC[0]}/convert`, { method: 'POST', body: { note: '释放名额' } });
    const transferAll = await admin.request('/api/crm-pool/admin/owners/demo_coach_b/transfer-all', { method: 'POST', body: { toOwnerId: 'demo_coach_c', toOwnerName: '赵教练', note: '组内交接' } });
    check('pg_owner_bulk_transfer_all_atomic', transferAll.status === 200 && transferAll.body.data.affected === 2 && transferAll.body.data.action === 'transfer'
      && (await coachB.request('/api/crm-pool/bootstrap')).body.data.capacity.held === 0
      && (await coachC.request('/api/crm-pool/bootstrap')).body.data.capacity.held === 20);

    const adminOverview = await admin.request('/api/crm-pool/admin/overview');
    const managerOverview = await manager.request('/api/crm-pool/admin/overview');
    check('pg_admin_overview_stats', adminOverview.status === 200 && adminOverview.body.data.totals.leads_total === 325
      && adminOverview.body.data.totals.converted >= 2 && adminOverview.body.data.totals.invalid_stopped >= 2
      && adminOverview.body.data.totals.returned_total >= 20
      && adminOverview.body.data.owners.some((row) => row.owner_id === 'demo_coach_a' && row.returned_total >= 19)
      && Array.isArray(adminOverview.body.data.funnel?.current_cycle) === false && adminOverview.body.data.funnel.current_cycle && adminOverview.body.data.funnel.cumulative
      && adminOverview.body.data.activeLeads.length <= 50, JSON.stringify(adminOverview.body.data.totals).slice(0, 200));
    check('pg_manager_overview_department_isolated', managerOverview.status === 200
      && managerOverview.body.data.staff.every((item) => item.department === 'huiji')
      && managerOverview.body.data.owners.every((row) => ['demo_manager', 'demo_coach_a', 'demo_coach_c'].includes(row.owner_id))
      && managerOverview.body.data.owners.some((row) => row.owner_id === 'demo_coach_a')
      && managerOverview.body.data.owners.some((row) => row.owner_id === 'demo_coach_b') === false,
      JSON.stringify(managerOverview.body.data.owners.map((r) => r.owner_id)));
    check('pg_coach_admin_overview_403', (await coachA.request('/api/crm-pool/admin/overview')).status === 403);

    const blockedRb = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    check('pg_rollback_blocked_when_used', blockedRb.status === 409 && blockedRb.body.code === 'ROLLBACK_BLOCKED');
  } finally {
    await srv.close();
  }

  /* ============================== 5. 回滚幂等 + 重跑迁移 ============================== */
  await db.exec(rollbackSql);
  await db.exec(rollbackSql);
  const leftFns = await one(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname LIKE 'crm\\_pool\\_%'`);
  const leftSchema = await one(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname='crm_pool_private'`);
  const leftRole = await one(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname='crm_pool_bff'`);
  check('rollback_removes_all_crm_pool_objects', leftFns.n === 0 && leftSchema.n === 0 && leftRole.n === 0, JSON.stringify({ leftFns, leftSchema, leftRole }));
  check('rollback_keeps_existing_assessment_objects', (await one(`SELECT title FROM assessment_private.legacy_tasks WHERE id='legacy-1'`))?.title === '既有任务不动');
  const legacyAnon = await withRole('anon', () => one(`SELECT value FROM public.assessment_legacy_kv WHERE key='k'`));
  check('migration_does_not_revoke_unrelated_legacy_grants', legacyAnon?.value === 'v');

  /* ============================== 6. B1 四种回滚反例 + 批次对账/冲突/时区/经理隔离 ============================== */
  await db.exec(migrationSql);
  const nowRef2 = { ms: T0 };
  const srv2 = await startServer(nowRef2);
  try {
    const admin = await loginClient(srv2.base, DEMO_ACCOUNTS.admin.phone);
    const coachA = await loginClient(srv2.base, DEMO_ACCOUNTS.coachA.phone);
    const manager = await loginClient(srv2.base, DEMO_ACCOUNTS.manager.phone);
    const fixture = (await admin.request('/api/crm-pool/admin/import/synthetic-fixture')).body.data;
    const commit = await admin.request('/api/crm-pool/import/commit', { method: 'POST', body: { fixtureId: fixture.batchId } });
    check('reapply_import_ok', commit.status === 200 && commit.body.data.insertedLeads === 325 && commit.body.data.insertedOrders === 400);
    const pool = (await coachA.request('/api/crm-pool/pool?pageSize=10')).body.data.items;
    // B1 反例 1：领取 → 无跟进退回 → 回滚必须拒绝且 325 主档保留
    await coachA.request(`/api/crm-pool/leads/${pool[0].id}/claim`, { method: 'POST', body: {} });
    await coachA.request(`/api/crm-pool/leads/${pool[0].id}/return`, { method: 'POST', body: { reason: '未接通' } });
    const rbReturned = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    check('b1_rollback_blocked_after_return_without_followup', rbReturned.status === 409 && rbReturned.body.code === 'ROLLBACK_BLOCKED'
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads`)).n === 325);
    // B1 反例 2：领取 → 主管回池 → 回滚必须拒绝
    await coachA.request(`/api/crm-pool/leads/${pool[1].id}/claim`, { method: 'POST', body: {} });
    await admin.request(`/api/crm-pool/leads/${pool[1].id}/admin-return`, { method: 'POST', body: { note: '回池' } });
    const rbAdmin = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    check('b1_rollback_blocked_after_admin_return', rbAdmin.status === 409 && rbAdmin.body.code === 'ROLLBACK_BLOCKED'
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads`)).n === 325);
    // B1 反例 3：领取 → 逾期自动回收 → 回滚必须拒绝
    await coachA.request(`/api/crm-pool/leads/${pool[2].id}/claim`, { method: 'POST', body: {} });
    nowRef2.ms = T0 + 24 * 3600000;
    const rec = await admin.request('/api/crm-pool/admin/recycle', { method: 'POST', body: {} });
    const rbRecycled = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    check('b1_rollback_blocked_after_recycle', rec.body.data.leadIds.includes(pool[2].id) && rbRecycled.status === 409 && rbRecycled.body.code === 'ROLLBACK_BLOCKED'
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads`)).n === 325);
    // B1 反例 4：仍在库领取 → 回滚必须拒绝，且领取审计保留
    nowRef2.ms = T0 + 3 * 86400000;
    await coachA.request(`/api/crm-pool/leads/${pool[3].id}/claim`, { method: 'POST', body: {} });
    const rbClaim = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: fixture.batchId } });
    check('b1_rollback_blocked_after_claim', rbClaim.status === 409 && rbClaim.body.code === 'ROLLBACK_BLOCKED'
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE lead_id=$1 AND action='claim'`, [pool[3].id])).n === 1
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_leads`)).n === 325);

    // 干净批次（直接经适配器导入新批次，验证事务内批次专属计数对账 + 回滚 + 幂等 + 禁止复用 + 新批次可用）
    const store = createStore();
    const tinyLeads = [{
      id: 'lead_tiny_1', phone: '13900030001', phone_masked: '139****0001', name: '合成小批甲', name_masked: '合***甲',
      source_channel: '排卡课', ticket_types: ['成人单次票'],
      orders: [{ order_no: 'TINY-1', dedupe_key: 'douyin:TINY-1', ticket_type: '成人单次票', source: '排卡课', consumed_at: new Date(T0).toISOString(), redeemed_at: new Date(T0).toISOString() }]
    }, {
      id: 'lead_tiny_2', phone: '13900030002', phone_masked: '139****0002', name: '合成小批乙', name_masked: '合***乙',
      source_channel: '其他表', ticket_types: ['儿童单次票'],
      orders: [{ order_no: 'TINY-2', dedupe_key: 'douyin:TINY-2', ticket_type: '儿童单次票', source: '其他表', consumed_at: new Date(T0).toISOString(), redeemed_at: new Date(T0).toISOString() }]
    }];
    const tinyBatchId = 'SYN-TINY-ROLLBACK-01';
    const tinyFp = fp('tiny-batch-1');
    const directConflict = await store.importBatch({ batchId: fixture.batchId, sourceName: '不同内容', fingerprint: fp('other-content'), leads: tinyLeads, actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() }).catch((e) => e);
    check('pg_store_same_batch_conflict', directConflict?.code === 'BATCH_CONFLICT');
    const directEmpty = await store.importBatch({ batchId: 'SYN-TINY-EMPTY', fingerprint: fp('empty'), leads: [], actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() }).catch((e) => e);
    check('pg_store_empty_batch_rejected', directEmpty?.code === 'EMPTY_IMPORT_BATCH');
    const tinyImport = await store.importBatch({ batchId: tinyBatchId, sourceName: '小批合成', fixtureId: 'SYN-TINY', fingerprint: tinyFp, leads: tinyLeads, actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() });
    check('pg_store_tiny_import_batch_counts', tinyImport.insertedLeads === 2 && tinyImport.batchCounts.leads === 2 && tinyImport.batchCounts.orders === 2
      && tinyImport.summary.leads === 2 && tinyImport.summary.orders === 2 && tinyImport.tableCounts === undefined);
    const tinyIdem = await store.importBatch({ batchId: tinyBatchId, sourceName: '小批合成', fixtureId: 'SYN-TINY', fingerprint: tinyFp, leads: tinyLeads, actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() });
    check('pg_store_tiny_idempotent_saved_summary', tinyIdem.idempotent === true && tinyIdem.summary.leads === 2 && tinyIdem.summary.orders === 2 && tinyIdem.batchCounts.leads === 2);
    const rbTiny = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: tinyBatchId } });
    check('pg_batch_rollback_reconcile', rbTiny.status === 200 && rbTiny.body.data.removedLeads === 2 && rbTiny.body.data.removedOrders === 2
      && rbTiny.body.data.reconcile.ok === true && rbTiny.body.data.after.leads === 325 && rbTiny.body.data.after.orders === 400,
      JSON.stringify(rbTiny.body.data || {}).slice(0, 160));
    const rbAgain = await admin.request('/api/crm-pool/import/rollback', { method: 'POST', body: { batchId: tinyBatchId } });
    check('pg_batch_rollback_idempotent', rbAgain.status === 200 && rbAgain.body.data.alreadyRolledBack === true && rbAgain.body.data.removedLeads === 0);
    const reuseTiny = await store.importBatch({ batchId: tinyBatchId, sourceName: '小批合成', fingerprint: tinyFp, leads: tinyLeads, actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() }).catch((e) => e);
    check('pg_batch_rollback_forbids_reuse', reuseTiny?.code === 'BATCH_ROLLED_BACK');
    check('pg_batch_audit_kept_after_rollback', (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE batch_id=$1 AND action='rollback_batch'`, [tinyBatchId])).n === 1
      && (await one(`SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_pool_logs WHERE batch_id=$1 AND action='import_batch'`, [tinyBatchId])).n === 1);

    // N8：SQL 页码上界（先正则后转换，不触发 22003 溢出）；N12：Unicode 码点 160 与 left(text,160) 一致；N1：SQL 锁内部门复验
    const hugePage = await store.listPage({ page: 50000000, pageSize: 50 }).catch((e) => e);
    const maxPage = await store.listPage({ page: 10000, pageSize: 50 });
    check('pg_list_page_invalid_page_400', hugePage?.code === 'INVALID_PAGE' && hugePage?.status === 400
      && maxPage?.page === 10000 && Array.isArray(maxPage?.items) && maxPage.items.length === 0,
      JSON.stringify({ hugePage: hugePage?.code, maxPage: maxPage?.page }));
    const uniLead = [{
      id: 'lead_uni_1', phone: '13900030031', phone_masked: '139****0031', name: '合成Unicode甲', name_masked: '合***甲',
      source_channel: '排卡课', ticket_types: ['成人单次票'],
      orders: [{ order_no: 'UNI-1', dedupe_key: 'douyin:UNI-1', ticket_type: '成人单次票', source: '排卡课', consumed_at: new Date(T0).toISOString(), redeemed_at: new Date(T0).toISOString() }]
    }];
    await store.importBatch({ batchId: 'SYN-TINY-UNI-01', sourceName: 'Unicode合成', fixtureId: 'SYN-TINY', fingerprint: fp('uni-batch'), leads: uniLead, actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() });
    await store.claimLead({ leadId: 'lead_uni_1', actorId: 'demo_coach_a', actorName: '陈教练', department: 'huiji', now: new Date(T0).toISOString() });
    // N1：跨部门 lead（demo_coach_b / yongxun）对经理允许部门 ['huiji'] 的事务内写入必须 403 FORBIDDEN_DEPARTMENT 且归属不变
    await store.leadAction({
      action: 'transfer', leadId: 'lead_uni_1', actorId: 'demo_admin', actorName: '杨馆长',
      payload: { toOwnerId: 'demo_coach_b', toOwnerName: '林教练', toOwnerDepartment: 'yongxun' }, now: new Date(T0 + 500).toISOString()
    });
    const raceDenied = await store.leadAction({
      action: 'admin_return', leadId: 'lead_uni_1', actorId: 'demo_manager', actorName: '周经理',
      payload: { note: '跨部竞态' }, now: new Date(T0 + 1000).toISOString(), allowedDepartments: ['huiji']
    }).catch((e) => e);
    const raceLead = await one(`SELECT owner_id, department, pool_status FROM crm_pool_private.crm_leads WHERE id='lead_uni_1'`);
    check('pg_locked_department_guard_forbidden', raceDenied?.code === 'FORBIDDEN_DEPARTMENT' && raceDenied?.status === 403
      && raceLead?.owner_id === 'demo_coach_b' && raceLead?.department === 'yongxun' && raceLead?.pool_status === 'claimed', JSON.stringify({ code: raceDenied?.code, raceLead }));
    const emojiNote = '😀'.repeat(180);
    await store.leadAction({ action: 'convert', leadId: 'lead_uni_1', actorId: 'demo_coach_b', actorName: '林教练', payload: { note: emojiNote }, now: new Date(T0 + 1500).toISOString() });
    const uniLog = await one(`SELECT char_length(reason)::int AS rlen, octet_length(reason)::int AS rbytes, char_length(detail->>'note')::int AS nlen FROM crm_pool_private.crm_lead_pool_logs WHERE lead_id='lead_uni_1' AND action='convert'`);
    check('pg_unicode_summary_160_code_points', uniLog?.rlen === 160 && uniLog?.rbytes === 640 && uniLog?.nlen === 180, JSON.stringify(uniLog));

    // m6：跨夏令时会话（America/New_York）3 天冷却仍为精确 72 小时 + 预约 result NULL + 固定小时边界
    const dstLeads = [{
      id: 'lead_dst_1', phone: '13900030011', phone_masked: '139****0011', name: '合成DST甲', name_masked: '合***甲',
      source_channel: '排卡课', ticket_types: ['成人单次票'],
      orders: [{ order_no: 'DST-1', dedupe_key: 'douyin:DST-1', ticket_type: '成人单次票', source: '排卡课', consumed_at: new Date(T0).toISOString(), redeemed_at: new Date(T0).toISOString() }]
    }];
    const dstFp = fp('dst-batch');
    await store.importBatch({ batchId: 'SYN-TINY-DST-01', sourceName: '时区合成', fixtureId: 'SYN-TINY', fingerprint: dstFp, leads: dstLeads, actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() });
    await db.exec("SET TIME ZONE 'America/New_York'");
    try {
      const dstNow = '2026-03-07T17:00:00Z';
      await store.claimLead({ leadId: 'lead_dst_1', actorId: 'demo_coach_a', actorName: '陈教练', department: 'huiji', now: dstNow });
      const dstReturn = await store.leadAction({ action: 'return', leadId: 'lead_dst_1', actorId: 'demo_coach_a', actorName: '陈教练', payload: { reason: '未接通' }, now: dstNow });
      const expectedDst = new Date(Date.parse(dstNow) + 72 * 3600000).toISOString();
      check('pg_dst_cooldown_exact_72h', dstReturn.cooldown_until === expectedDst
        && (await one(`SELECT cooldown_until = timestamptz '2026-03-10T17:00:00Z' AS ok FROM crm_pool_private.crm_leads WHERE id='lead_dst_1'`)).ok === true, String(dstReturn.cooldown_until));
    } finally {
      await db.exec('RESET TIME ZONE');
    }
    const tinyApptLead = [{
      id: 'lead_appt_1', phone: '13900030021', phone_masked: '139****0021', name: '合成预约甲', name_masked: '合***甲',
      source_channel: '排卡课', ticket_types: ['成人单次票'],
      orders: [{ order_no: 'APPT-1', dedupe_key: 'douyin:APPT-1', ticket_type: '成人单次票', source: '排卡课', consumed_at: new Date(T0).toISOString(), redeemed_at: new Date(T0).toISOString() }]
    }];
    await store.importBatch({ batchId: 'SYN-TINY-APPT-01', sourceName: '预约合成', fixtureId: 'SYN-TINY', fingerprint: fp('appt-batch'), leads: tinyApptLead, actorId: 'demo_admin', actorName: '杨馆长', now: new Date(T0).toISOString() });
    await store.claimLead({ leadId: 'lead_appt_1', actorId: 'demo_coach_a', actorName: '陈教练', department: 'huiji', now: new Date(T0).toISOString() });
    const apptResult = await store.createFollowup({ leadId: 'lead_appt_1', actorId: 'demo_coach_a', actorName: '陈教练', kind: 'appointment', appointmentAt: '2026-12-28T02:00:00.000Z', now: new Date(T0 + 60000).toISOString() });
    check('pg_appointment_result_null_adapter', apptResult.followup.result === null
      && (await one(`SELECT result IS NULL AS n FROM crm_pool_private.crm_lead_followups WHERE lead_id='lead_appt_1'`)).n === true);
    // 释放测试数据（保留 325 主档 + 批次 1）
    await db.exec(`DELETE FROM crm_pool_private.crm_lead_pool_logs WHERE batch_id IN ('SYN-TINY-DST-01','SYN-TINY-APPT-01','SYN-TINY-UNI-01') OR lead_id='lead_uni_1'; DELETE FROM crm_pool_private.crm_leads WHERE import_batch_id IN ('SYN-TINY-DST-01','SYN-TINY-APPT-01','SYN-TINY-UNI-01');`);
  } finally {
    await srv2.close();
  }

  console.log(`ALL PASSED: ${passed} checks (rpc calls: ${rpcCalls})`);
} catch (error) {
  console.error(error);
  process.exit(1);
} finally {
  await db.close();
}
