/**
 * S7 营销增长中心持久化 PGlite 隔离实测（不连接任何线上库）：
 *   PGLITE_MODULE=<本机 PGlite 模块入口> node test/marketing-db.mjs
 *
 * 覆盖：
 *   1) 迁移 SQL 两次执行幂等、回滚脚本两次执行幂等；
 *   2) RLS 默认 deny、零 policy、无表直读/直写授权、仅 marketing_bff 可执行 9 个 marketing_* RPC；
 *      真实 SET ROLE 切换验证 anon / authenticated / service_role / marketing_bff 越权全部拒绝；
 *   3) 数据库第二道保险：低粉硬门禁 CHECK、计数须 source_url、平台作品去重唯一索引、
 *      宣传任务 pending_review 举证、评分配置权重合计=100、渠道码格式、id 不可经 update 篡改；
 *   4) 真实 PostgREST 适配器（src/marketing-postgrest-store.mjs）经 HTTP RPC 契约对接真实 SQL 函数与
 *      经营 BFF（src/http-app.mjs）：低粉门禁/证据字段/去重/经理切片/点评/任务提交验收/评分配置/导出；
 *   5) 模拟服务重启（新适配器 + 新 BFF 进程实例）后数据全部恢复、种子不重复、权限不回归；
 *   6) 回滚后 marketing_* 对象全部移除且既有 assessment_* 对象与匿名旧授权不受影响。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE) throw new Error('请设置 PGLITE_MODULE 指向本地 @electric-sql/pglite 入口文件');
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);

const { createMarketingPostgrestStore } = await import('../src/marketing-postgrest-store.mjs');
const { createHandler } = await import('../src/http-app.mjs');
const { normalizeReferenceTitle, stripTemplateReferenceAnnotation } = await import('../src/marketing-core.mjs');
const { hashPassword } = await import('../src/auth-core.mjs');
const { createMemoryStore } = await import('./support/memory-store.mjs');
const { demoSeed, DEMO_ACCOUNTS } = await import('./support/demo-seed.mjs');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'MarketingPersist2026';
const NOW_MS = Date.UTC(2026, 11, 23, 6, 0, 0);
const recentDate = (daysAgo) => new Date(Date.UTC(2026, 11, 23 - daysAgo)).toISOString().slice(0, 10);
const EXPECTED_API_KEY = 'test-marketing-anon-key';
const EXPECTED_TOKEN = 'test-marketing-bff-token';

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
  marketing_list: { args: ['p_resource'], sql: 'SELECT public.marketing_list($1::text) AS data', json: [] },
  marketing_get: { args: ['p_resource', 'p_id'], sql: 'SELECT public.marketing_get($1::text, $2::text) AS data', json: [] },
  marketing_find_topic: { args: ['p_platform', 'p_item_id'], sql: 'SELECT public.marketing_find_topic($1::text, $2::text) AS data', json: [] },
  marketing_create: { args: ['p_resource', 'p_doc'], sql: 'SELECT public.marketing_create($1::text, $2::jsonb) AS data', json: ['p_doc'] },
  marketing_update: { args: ['p_resource', 'p_id', 'p_patch'], sql: 'SELECT public.marketing_update($1::text, $2::text, $3::jsonb) AS data', json: ['p_patch'] },
  marketing_delete: { args: ['p_resource', 'p_id'], sql: 'SELECT public.marketing_delete($1::text, $2::text) AS data', json: [] },
  marketing_get_scoring_config: { args: [], sql: 'SELECT public.marketing_get_scoring_config() AS data', json: [] },
  marketing_set_scoring_config: { args: ['p_config'], sql: 'SELECT public.marketing_set_scoring_config($1::jsonb) AS data', json: ['p_config'] },
  marketing_seed_if_empty: { args: ['p_seed'], sql: 'SELECT public.marketing_seed_if_empty($1::jsonb) AS data', json: ['p_seed'] },
  marketing_topic_share: { args: ['p_topic_id', 'p_topic_patch', 'p_template_patch'], sql: 'SELECT public.marketing_topic_share($1::text, $2::jsonb, $3::jsonb) AS data', json: ['p_topic_patch', 'p_template_patch'] },
  marketing_save_breakdown: { args: ['p_topic_id', 'p_template_id', 'p_template_doc', 'p_actor'], sql: 'SELECT public.marketing_save_breakdown($1::text, $2::text, $3::jsonb, $4::jsonb) AS data', json: ['p_template_doc', 'p_actor'] }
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
    // 验证适配器确实以独立 apikey + marketing_bff 令牌调用，而非复用其他角色令牌
    if (init?.headers?.apikey !== EXPECTED_API_KEY || init?.headers?.Authorization !== 'Bearer ' + EXPECTED_TOKEN) {
      return new Response(JSON.stringify({ code: '42501', message: 'unauthorized rpc caller' }), { status: 401 });
    }
    const body = JSON.parse(init.body || '{}');
    const values = spec.args.map((name) => {
      const value = body[name];
      if (value === undefined || value === null) return null;
      return spec.json.includes(name) ? JSON.stringify(value) : String(value);
    });
    return enqueue(async () => {
      rpcCalls += 1;
      await db.exec('SET ROLE marketing_bff');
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
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}
async function startServer(marketingAiBridge = null) {
  const store = createMemoryStore(buildAuthSeed());
  const marketingStore = createMarketingPostgrestStore({
    baseUrl: 'https://example.supabase.co', apiKey: EXPECTED_API_KEY, token: EXPECTED_TOKEN,
    fetchImpl: createPgliteFetch(), now: () => NOW_MS, timeoutMs: 20000
  });
  const handler = createHandler({
    store,
    config: {
      secret: 'test-marketing-persistence-secret', pepper: '',
      staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      marketingPhones: ['13800000006', '13800000007'], marketingAiPhones: ['13800000000', '13800000004', '13800000005', '13800000006', '13800000007'],
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      localPublicMount: true, sessionCacheTtlMs: 0, marketingStore, marketingAiBridge, now: () => NOW_MS
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}
async function loginClient(base, phone, password) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password })
  });
  assert.equal(loginRes.status, 200, `login ${phone}`);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text };
    }
  };
}

const RPC_FUNCTIONS = [
  ['marketing_list', 'public.marketing_list(text)'],
  ['marketing_get', 'public.marketing_get(text, text)'],
  ['marketing_find_topic', 'public.marketing_find_topic(text, text)'],
  ['marketing_create', 'public.marketing_create(text, jsonb)'],
  ['marketing_update', 'public.marketing_update(text, text, jsonb)'],
  ['marketing_delete', 'public.marketing_delete(text, text)'],
  ['marketing_get_scoring_config', 'public.marketing_get_scoring_config()'],
  ['marketing_set_scoring_config', 'public.marketing_set_scoring_config(jsonb)'],
  ['marketing_seed_if_empty', 'public.marketing_seed_if_empty(jsonb)'],
  ['marketing_topic_share', 'public.marketing_topic_share(text, jsonb, jsonb)'],
  ['marketing_save_breakdown', 'public.marketing_save_breakdown(text, text, jsonb, jsonb)']
];
const MARKETING_TABLES = [
  'marketing_topics', 'marketing_benchmarks', 'marketing_templates', 'marketing_tasks', 'marketing_comments',
  'marketing_channels', 'marketing_knowledge', 'marketing_scoring_config', 'marketing_hotspots', 'marketing_meta'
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
  const migrationSql = await readFile(new URL('../sql/20261223_marketing_pilot_schema.sql', import.meta.url), 'utf8');
  const rollbackSql = await readFile(new URL('../deploy/marketing-rollback.sql', import.meta.url), 'utf8');
  const privacyMigrationSql = await readFile(new URL('../sql/20261226_marketing_privacy_share.sql', import.meta.url), 'utf8');
  const privacyRollbackSql = await readFile(new URL('../deploy/marketing-privacy-share-rollback.sql', import.meta.url), 'utf8');

  /* ============================== 1. 迁移幂等（含模块 3 隐私/分享增量迁移与旧数据回填） ============================== */
  if (process.env.LEGACY_MARKETING_SQL) {
    await db.exec(await readFile(process.env.LEGACY_MARKETING_SQL, 'utf8'));
  }
  await db.exec(migrationSql);
  await db.exec(migrationSql);
  check('migration_idempotent_twice', true);

  // 模拟生产“旧收藏”：在增量迁移前直接写入旧结构记录（collection 无 visibility 概念、AI 拆解模板）验证回填
  await db.exec(`
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, platform, platform_item_id, captured_by, captured_by_name, created_by, created_by_name)
    VALUES ('mt_legacy_private', '旧收藏样本', 'collection', 'douyin', 'legacy-item-1', 'legacy_owner', '旧收藏人', 'legacy_owner', '旧收藏人') ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, captured_by, captured_by_name, created_by, created_by_name)
    VALUES ('mt_legacy_manual', '旧手工选题', 'manual', 'legacy_owner', '旧收藏人', 'legacy_owner', '旧收藏人') ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_templates (id, name, source_asset)
    VALUES ('ml_legacy_ai', 'AI拆解·旧收藏样本', 'topic:mt_legacy_private') ON CONFLICT (id) DO NOTHING;
    -- M9：历史无归属旧收藏（created_by/captured_by 均为空）不得触发 23502，兜底为 legacy_unassigned 且保持私有
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, platform, platform_item_id, created_by, captured_by)
    VALUES ('mt_legacy_unowned', '无归属旧收藏样本', 'collection', 'douyin', 'legacy-unowned-1', '', '') ON CONFLICT (id) DO NOTHING;
  `);
  await db.exec(privacyMigrationSql);
  await db.exec(privacyMigrationSql);
  check('privacy_migration_idempotent_twice', true);
  const legacyPrivate = await one(`SELECT visibility, owner_id, shared_at FROM marketing_private.marketing_topics WHERE id='mt_legacy_private'`);
  const legacyManual = await one(`SELECT visibility, owner_id FROM marketing_private.marketing_topics WHERE id='mt_legacy_manual'`);
  const legacyAi = await one(`SELECT visibility, owner_id FROM marketing_private.marketing_templates WHERE id='ml_legacy_ai'`);
  const legacyUnowned = await one(`SELECT visibility, owner_id FROM marketing_private.marketing_topics WHERE id='mt_legacy_unowned'`);
  check('privacy_backfill_unowned_fallback_private', legacyUnowned?.visibility === 'private' && legacyUnowned?.owner_id === 'legacy_unassigned', JSON.stringify(legacyUnowned));
  check('privacy_backfill_old_collection_private', legacyPrivate?.visibility === 'private' && legacyPrivate?.owner_id === 'legacy_owner' && legacyPrivate?.shared_at === null, JSON.stringify(legacyPrivate));
  check('privacy_backfill_manual_stays_team', legacyManual?.visibility === 'team' && legacyManual?.owner_id === 'legacy_owner', JSON.stringify(legacyManual));
  check('privacy_backfill_old_ai_template_private', legacyAi?.visibility === 'private' && legacyAi?.owner_id === 'legacy_owner', JSON.stringify(legacyAi));
  // 已主动分享的旧收藏在重复执行迁移时不得被重新改回私有
  await db.exec(`UPDATE marketing_private.marketing_topics SET visibility='team', shared_by='legacy_owner', shared_at=now() WHERE id='mt_legacy_private'`);
  await db.exec(privacyMigrationSql);
  const reshared = await one(`SELECT visibility FROM marketing_private.marketing_topics WHERE id='mt_legacy_private'`);
  check('privacy_migration_keeps_shared_records_team', reshared?.visibility === 'team', JSON.stringify(reshared));
  await db.exec(`DELETE FROM marketing_private.marketing_templates WHERE id='ml_legacy_ai'; DELETE FROM marketing_private.marketing_topics WHERE id IN ('mt_legacy_private','mt_legacy_manual','mt_legacy_unowned');`);

  /* ============================== 2. 权限矩阵 / RLS ============================== */
  const tableRows = await sql(`SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='marketing_private' AND c.relkind='r' ORDER BY c.relname`);
  check('marketing_tables_created', MARKETING_TABLES.every((name) => tableRows.some((row) => row.relname === name)), tableRows.map((r) => r.relname).join(','));
  check('all_marketing_tables_rls_enabled', tableRows.every((row) => row.relrowsecurity === true));
  const policies = await sql(`SELECT policyname FROM pg_policies WHERE schemaname='marketing_private'`);
  check('no_rls_policies_default_deny', policies.length === 0);

  for (const [rpc, signature] of RPC_FUNCTIONS) {
    const exists = await one(`SELECT to_regprocedure($1) AS fn`, [signature]);
    check(`rpc_exists_${rpc}`, exists?.fn !== null, signature);
    for (const role of ['anon', 'authenticated', 'service_role', 'assessment_director_reader']) {
      const row = await one(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS allowed`, [role, signature]);
      check(`deny_${role}_${rpc}`, row.allowed === false);
    }
    const allowed = await one(`SELECT has_function_privilege('marketing_bff', $1, 'EXECUTE') AS allowed`, [signature]);
    check(`allow_marketing_bff_${rpc}`, allowed.allowed === true);
  }
  for (const role of ['anon', 'authenticated', 'service_role', 'marketing_bff']) {
    const usage = await one(`SELECT has_schema_privilege($1, 'marketing_private', 'USAGE') AS allowed`, [role]);
    check(`deny_schema_usage_${role}`, usage.allowed === false);
  }
  for (const table of MARKETING_TABLES) {
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const leaks = await sql(`
        SELECT r.rolname FROM unnest(ARRAY['anon','authenticated','service_role','marketing_bff']) AS r(rolname)
        WHERE has_table_privilege(r.rolname, $1, $2)`, [`marketing_private.${table}`, priv]);
      check(`deny_${priv}_${table}`, leaks.length === 0, JSON.stringify(leaks));
    }
  }
  for (const helper of [
    'marketing_private.iso_ts(timestamptz)', 'marketing_private.resource_table(text)', 'marketing_private.resource_pk(text)',
    'marketing_private.resource_columns(text)', 'marketing_private.resource_defaults(text)',
    'marketing_private.strip_reference_annotation(text, text)',
    'marketing_private.strip_reference_annotation_names(text, text[])'
  ]) {
    for (const role of ['anon', 'authenticated', 'service_role', 'marketing_bff']) {
      const row = await one(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS allowed`, [role, helper]);
      check(`deny_private_${role}_${helper.split('.')[1].split('(')[0]}`, row.allowed === false);
    }
  }

  // 真实 SET ROLE 越权拒绝
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await withRole(role, async () => {
      await assert.rejects(() => sql(`SELECT public.marketing_list('topics')`), /permission denied/);
      await assert.rejects(() => sql(`SELECT * FROM marketing_private.marketing_topics`), /permission denied/);
      await assert.rejects(() => sql(`SELECT public.marketing_seed_if_empty('{}'::jsonb)`), /permission denied/);
    });
    check(`role_${role}_anonymous_access_denied`, true);
  }
  await withRole('marketing_bff', async () => {
    await assert.rejects(() => sql(`SELECT * FROM marketing_private.marketing_topics`), /permission denied/);
    await assert.rejects(() => sql(`SELECT marketing_private.iso_ts(now())`), /permission denied/);
    const list = await one(`SELECT public.marketing_list('topics') AS r`);
    check('bff_rpc_list_ok_without_table_grant', Array.isArray(list.r) && list.r.length === 0);
  });

  /* ============================== 3. 数据库约束（第二道保险） ============================== */
  const baseTopic = {
    id: 'mt_db_1', title: '数据库约束样本', captured_by: 'u1', source_url: 'https://example.com/db/1',
    platform: 'douyin', platform_item_id: 'db-item-1', author_fans: 1000, likes: 900, publish_date: '2026-12-20',
    fans_status: 'verified', low_fan_status: 'low_fan_verified', low_fan_verified: true, low_fan_label: '已核实低粉高赞',
    low_fan_reasons: [], low_fan_ratio: 0.9, business_line: 'general', status: 'idea', score_total: 0,
    weight_label: '圆桌权重·待与原ICE口径对齐', count_history: [], created_at: '2026-12-23T01:00:00.000Z', updated_at: '2026-12-23T01:00:00.000Z'
  };
  await withRole('marketing_bff', async () => {
    // 低粉硬门禁：缺粉丝却标 low_fan_verified=true → 拒绝
    await assert.rejects(
      () => sql(`SELECT public.marketing_create('topics', $1::jsonb)`, [JSON.stringify({ ...baseTopic, id: 'mt_db_bad', platform_item_id: 'db-item-bad', author_fans: null, fans_status: 'missing', low_fan_status: 'pending_verify', low_fan_verified: true })]),
      (error) => error.code === '23514' && /low_fan_requires_verified_fans/.test(error.message)
    );
    check('db_low_fan_hard_gate_check', true);
    // 计数无来源链接 → 拒绝
    await assert.rejects(
      () => sql(`SELECT public.marketing_create('topics', $1::jsonb)`, [JSON.stringify({ ...baseTopic, id: 'mt_db_bad2', platform_item_id: 'db-item-bad2', source_url: '' })]),
      (error) => error.code === '23514' && /counts_require_source/.test(error.message)
    );
    check('db_counts_require_source_url', true);
    // 同平台作品按归属人唯一：同一归属人重复 → 拒绝；不同归属人各自收藏同一视频 → 允许（默认私有互不覆盖）
    await sql(`SELECT public.marketing_create('topics', $1::jsonb)`, [JSON.stringify({ ...baseTopic, owner_id: 'u1' })]);
    await assert.rejects(
      () => sql(`SELECT public.marketing_create('topics', $1::jsonb)`, [JSON.stringify({ ...baseTopic, id: 'mt_db_dup', owner_id: 'u1' })]),
      (error) => error.code === '23505'
    );
    const otherOwnerTopic = await one(`SELECT public.marketing_create('topics', $1::jsonb) AS r`, [JSON.stringify({ ...baseTopic, id: 'mt_db_other_owner', owner_id: 'u2', visibility: 'private' })]);
    check('db_platform_item_unique_dedupe', otherOwnerTopic.r?.id === 'mt_db_other_owner' && otherOwnerTopic.r?.visibility === 'private');
    await assert.rejects(
      () => sql(`SELECT public.marketing_create('topics', $1::jsonb)`, [JSON.stringify({ ...baseTopic, id: 'mt_db_bad_vis', platform_item_id: 'db-item-badvis', visibility: 'public' })]),
      (error) => error.code === '23514'
    );
    check('db_visibility_enum_check', true);
    await sql(`SELECT public.marketing_delete('topics', 'mt_db_other_owner')`);
    // 空 platform_item_id 不参与唯一索引（允许多条手工/热点录入）
    await sql(`SELECT public.marketing_create('topics', $1::jsonb)`, [JSON.stringify({ ...baseTopic, id: 'mt_db_noitem1', platform_item_id: '', platform: 'xhs', author_fans: null, likes: 10, fans_status: 'missing', low_fan_status: 'pending_verify', low_fan_verified: false, low_fan_ratio: null })]);
    await sql(`SELECT public.marketing_create('topics', $1::jsonb)`, [JSON.stringify({ ...baseTopic, id: 'mt_db_noitem2', platform_item_id: '', platform: 'xhs', author_fans: null, likes: 10, fans_status: 'missing', low_fan_status: 'pending_verify', low_fan_verified: false, low_fan_ratio: null })]);
    check('db_empty_platform_item_not_unique', true);
    // update 不允许篡改 id/code；显式 null 可清空字段
    const updated = await one(`SELECT public.marketing_update('topics', 'mt_db_1', $1::jsonb) AS r`, [JSON.stringify({ id: 'hacked', author_fans: null, status: 'selected' })]);
    const beforeCapture = updated.r;
    const captureGuard = Object.fromEntries(['author_fans', 'evidence_note', 'business_line', 'updated_at', 'count_history']
      .map((key) => [key, beforeCapture[key]]));
    const capture = await one("SELECT public.marketing_update('topics', 'mt_db_1', $1::jsonb) AS r", [
      JSON.stringify({ _capture_guard: captureGuard, count_history: [{ likes: 42 }] })
    ]);
    assert.ok(capture.r);
    const staleCapture = await one("SELECT public.marketing_update('topics', 'mt_db_1', $1::jsonb) AS r", [
      JSON.stringify({ _capture_guard: captureGuard, likes: 100 })
    ]);
    assert.equal(staleCapture.r, null);

    check('db_update_cannot_change_id', updated.r.id === 'mt_db_1' && updated.r.author_fans === null && updated.r.status === 'selected');
    // 宣传任务 pending_review 必须带成果说明与凭据；source_type 固定 marketing
    const baseTask = { id: '9f1c3e2a-7b4d-4c5e-8a6f-00000000aa01', title: '约束任务', status: 'open', department: 'huiji', created_at: '2026-12-23T01:00:00.000Z', updated_at: '2026-12-23T01:00:00.000Z' };
    await sql(`SELECT public.marketing_create('tasks', $1::jsonb)`, [JSON.stringify(baseTask)]);
    await assert.rejects(
      () => sql(`SELECT public.marketing_update('tasks', $1, $2::jsonb)`, [baseTask.id, JSON.stringify({ status: 'pending_review' })]),
      (error) => error.code === '23514' && /pending_review_requires_proof/.test(error.message)
    );
    check('db_task_pending_review_requires_proof', true);
    await assert.rejects(
      () => sql(`SELECT public.marketing_create('tasks', $1::jsonb)`, [JSON.stringify({ ...baseTask, id: '9f1c3e2a-7b4d-4c5e-8a6f-00000000aa02', source_type: 'manual' })]),
      (error) => error.code === '23514'
    );
    check('db_task_source_type_marketing_only', true);
    // 评分配置权重合计≠100 拒绝
    await assert.rejects(
      () => sql(`SELECT public.marketing_set_scoring_config($1::jsonb)`, [JSON.stringify({ thresholds: { fansMax: 10000, fansPreferredMax: 3000, likesMin: 500, withinDays: 30 }, weights: { replicability: 30, businessRelevance: 25, leadValue: 20, contentPerformance: 15, productionEase: 10, timeliness: 5 }, weightLabel: 'x', dimensions: [], updatedAt: '2026-12-23T01:00:00.000Z', updatedBy: 'u' })]),
      (error) => error.code === '23514' && /scoring_config_shapes/.test(error.message)
    );
    check('db_scoring_weights_sum_100', true);
    // 渠道码格式约束
    await assert.rejects(
      () => sql(`SELECT public.marketing_create('channels', $1::jsonb)`, [JSON.stringify({ code: 'bad code!' })]),
      (error) => error.code === '23514'
    );
    check('db_channel_code_format', true);
    // 清理约束测试数据，避免影响后续种子首灌判定（库内已有数据 → seed_if_empty 会跳过；先清空让 BFF 首灌）
    await sql(`SELECT public.marketing_delete('topics', $1)`, ['mt_db_1']);
    await sql(`SELECT public.marketing_delete('topics', $1)`, ['mt_db_noitem1']);
    await sql(`SELECT public.marketing_delete('topics', $1)`, ['mt_db_noitem2']);
    await sql(`SELECT public.marketing_delete('tasks', $1)`, [baseTask.id]);
  });

  /* ============================== 4. 真实适配器 + BFF 全链路 ============================== */
  const srv1 = await startServer();
  let ids;
  let countsAfterFirstRun;
  try {
    const marketing = await loginClient(srv1.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const marketingB = await loginClient(srv1.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv1.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const huiji = await loginClient(srv1.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const yongxun = await loginClient(srv1.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);
    const coach = await loginClient(srv1.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);

    const boot = await marketing.request('/api/marketing/bootstrap');
    check('bff_bootstrap_ok', boot.status === 200 && boot.body?.success === true, JSON.stringify(boot.body).slice(0, 160));
    const b = boot.body.data;
    check('seed_topics_benchmarks_templates_knowledge_channels', b.topics.length >= 3 && b.benchmarks.length >= 2 && b.templates.length >= 4 && b.knowledge.length >= 8 && b.channels.length === 6);
    check('seed_scoring_config_shape', b.config.weightLabel === '圆桌权重·待与原ICE口径对齐' && b.config.dimensions.length === 6 && b.config.weights.replicability === 25, JSON.stringify(b.config.weights));
    check('seed_topic_order_preserved', b.topics.map((item) => item.id).join(',') === 'mt_seed_1,mt_seed_2,mt_seed_3');
    check('bff_coach_denied', (await coach.request('/api/marketing/bootstrap')).status === 403 && (await coach.request('/marketing')).status === 403);
    check('bff_marketing_shell_ok', (await marketing.request('/marketing')).status === 200 && (await marketing.request('/assessment/marketing')).status === 200);

    // 缺粉丝 → 待核（永不判低粉）；证据字段由服务端注入，忽略伪造 captured_by
    const pendingRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: {
        title: '缺粉丝样本：第一次去游泳馆', source_type: 'collection', platform: 'xhs', platform_item_id: 'xhs-pg-9001',
        source_url: 'https://example.com/xhs/9001', author_name: '合成作者', likes: 3200, publish_date: recentDate(1),
        business_line: 'yongxun', captured_by: 'spoofed_admin', captured_at: '2026-12-22T08:00:00.000Z', evidence_note: '合成测试样本'
      }
    });
    check('topic_missing_fans_pending', pendingRes.status === 200 && pendingRes.body.data.topic.low_fan_status === 'pending_verify' && pendingRes.body.data.topic.low_fan_verified === false && pendingRes.body.data.topic.low_fan_label === '优秀内容候选·粉丝待核');
    const pending = pendingRes.body.data.topic;
    check('evidence_fields_server_injected', pending.captured_by === 'demo_marketing' && pending.captured_by_name === '市场部示例' && pending.captured_at === '2026-12-22T08:00:00.000Z' && pending.evidence_note === '合成测试样本');

    const approxRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '约数粉丝样本', source_type: 'collection', source_url: 'https://example.com/xhs/9002', platform: 'xhs', platform_item_id: 'xhs-pg-9002', author_fans: '约1.5万', likes: 6000, publish_date: recentDate(2) }
    });
    check('topic_approx_fans_pending', approxRes.status === 200 && approxRes.body.data.topic.low_fan_status === 'pending_verify' && approxRes.body.data.topic.low_fan_verified === false);

    const verifiedRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '已核实低粉高赞样本', source_type: 'collection', source_url: 'https://example.com/dy/9003', platform: 'douyin', platform_item_id: 'dy-pg-9003', author_fans: 1800, likes: 900, publish_date: recentDate(3), business_line: 'huiji', scores: { replicability: 90, businessRelevance: 80, leadValue: 80, contentPerformance: 70, productionEase: 80, timeliness: 90 } }
    });
    check('topic_verified_low_fan', verifiedRes.status === 200 && verifiedRes.body.data.topic.low_fan_status === 'low_fan_verified' && verifiedRes.body.data.topic.low_fan_verified === true && verifiedRes.body.data.topic.is_preferred === true && verifiedRes.body.data.topic.low_fan_ratio === 0.5 && verifiedRes.body.data.topic.score_breakdown.weightLabel === '圆桌权重·待与原ICE口径对齐');
    const verified = verifiedRes.body.data.topic;

    const dupRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: '低粉高赞样本（复采）', source_type: 'collection', source_url: 'https://example.com/dy/9003', platform: 'douyin', platform_item_id: 'dy-pg-9003', author_fans: 2200, likes: 1500, publish_date: recentDate(3), evidence_note: '复采更新' }
    });
    check('topic_dedupe_updates_and_history', dupRes.status === 200 && dupRes.body.data.deduped === true && dupRes.body.data.topic.id === verified.id && dupRes.body.data.topic.likes === 1500 && dupRes.body.data.topic.count_history.length === 1 && dupRes.body.data.topic.count_history[0].likes === 900);

    const patched = await marketing.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}`, { method: 'PATCH', body: { status: 'selected', notes: '拆解要点' } });
    check('topic_patch_status_notes', patched.status === 200 && patched.body.data.topic.status === 'selected' && patched.body.data.topic.captured_by === 'demo_marketing');
    const cleared = await marketing.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}`, { method: 'PATCH', body: { author_fans: null } });
    check('topic_clear_fans_reverts_pending', cleared.status === 200 && cleared.body.data.topic.low_fan_status === 'pending_verify' && cleared.body.data.topic.low_fan_verified === false);
    const noUrl = await marketing.request('/api/marketing/topics', { method: 'POST', body: { title: '缺链接', likes: 800, author_fans: 1000 } });
    check('topic_counts_without_url_400', noUrl.status === 400 && noUrl.body.field === 'source_url');

    const bench = await marketing.request('/api/marketing/benchmarks', { method: 'POST', body: { platform: 'douyin', account_name: '合成对标号', url: 'https://example.com/account/x', business_line: 'yongxun', category: '亲子泳训' } });
    const bench2 = await marketing.request('/api/marketing/benchmarks', { method: 'POST', body: { platform: 'xhs', account_name: '合成对标号2', url: 'https://example.com/account/y', followers: 4200, business_line: 'huiji' } });
    check('benchmark_create_status', bench.status === 200 && bench.body.data.benchmark.followers_status === 'missing' && bench2.body.data.benchmark.followers_status === 'verified');
    const benchPatch = await marketing.request(`/api/marketing/benchmarks/${encodeURIComponent(bench.body.data.benchmark.id)}`, { method: 'PATCH', body: { followers: 2800 } });
    check('benchmark_patch', benchPatch.status === 200 && benchPatch.body.data.benchmark.followers === 2800 && benchPatch.body.data.benchmark.followers_status === 'verified');

    const template = await marketing.request('/api/marketing/templates', { method: 'POST', body: { name: '持久化测试模板', platform: 'douyin', format: '口播', business_line: 'general', structure: { gold3s: '开场' }, body_md: '正文' } });
    const templatePatch = await marketing.request(`/api/marketing/templates/${encodeURIComponent(template.body.data.template.id)}`, { method: 'PATCH', body: { body_md: '更新正文', structure: { gold3s: '新开场', cta: '评论区留言' } } });
    check('template_create_patch', template.status === 200 && templatePatch.status === 200 && templatePatch.body.data.template.body_md === '更新正文' && templatePatch.body.data.template.structure.cta === '评论区留言');

    const knowledge = await marketing.request('/api/marketing/knowledge', { method: 'POST', body: { category: '常见问题', title: '孩子怕水怎么办', content: '先适应水性，不强迫下水。', business_line: 'yongxun', source: '手工脱敏录入' } });
    const knowledgePatch = await marketing.request(`/api/marketing/knowledge/${encodeURIComponent(knowledge.body.data.knowledge.id)}`, { method: 'PATCH', body: { content: '先适应水性，不强迫下水；必要时由教练一对一引导。' } });
    check('knowledge_create_patch', knowledge.status === 200 && knowledge.body.data.knowledge.updated_by === '市场部示例' && knowledgePatch.status === 200 && knowledgePatch.body.data.knowledge.content.includes('一对一引导'));

    check('marketing_cannot_config', (await marketing.request('/api/marketing/scoring-config', { method: 'PATCH', body: { thresholds: { likesMin: 600 } } })).status === 403);
    const ch = await admin.request('/api/marketing/channels', { method: 'POST', body: { code: 'DY-HJ02', campaign: '抖音 · 会籍二店', platform: 'douyin', department: 'huiji', notes: '合成测试渠道' } });
    check('channel_create_admin', ch.status === 200 && ch.body.data.channel.code === 'DY-HJ02');
    check('channel_duplicate_409', (await admin.request('/api/marketing/channels', { method: 'POST', body: { code: 'DY-HJ02', campaign: '重复' } })).status === 409);
    const chPatch = await admin.request('/api/marketing/channels/DY-HJ02', { method: 'PATCH', body: { active: false, campaign: '已停用活动' } });
    check('channel_patch_admin', chPatch.status === 200 && chPatch.body.data.channel.active === false);
    check('marketing_cannot_patch_channel', (await marketing.request('/api/marketing/channels/DY-HJ02', { method: 'PATCH', body: { active: true } })).status === 403);

    // 经理行级切片与点评（收藏/采集类默认私有：未主动分享前经理不可见）
    check('collection_topic_default_private', verified.visibility === 'private' && verified.owner_id === 'demo_marketing' && verified.is_owner === true && pending.visibility === 'private');
    const huijiBoot = await huiji.request('/api/marketing/bootstrap');
    const huijiTopicIds = huijiBoot.body.data.topics.map((item) => item.id);
    check('manager_row_slice', !huijiTopicIds.includes('mt_seed_1') && huijiTopicIds.includes('mt_seed_2') && huijiTopicIds.includes('mt_seed_3') && !huijiTopicIds.includes(pending.id) && !huijiTopicIds.includes(verified.id) && huijiBoot.body.data.actor.canEdit === false);
    // 同角色其他市场部同事也不能看到他人私有收藏；张浩（admin）可看全部
    const marketingBBoot = await marketingB.request('/api/marketing/bootstrap');
    check('private_isolated_from_peer_marketing', !marketingBBoot.body.data.topics.some((item) => item.id === verified.id || item.id === pending.id) && (await marketingB.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}`, { method: 'PATCH', body: { title: '越权' } })).status === 403 && (await marketingB.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}/share`, { method: 'POST', body: { shared: true } })).status === 403);
    const adminBoot = await admin.request('/api/marketing/bootstrap');
    check('admin_sees_all_private_topics', adminBoot.body.data.topics.some((item) => item.id === verified.id) && adminBoot.body.data.topics.some((item) => item.id === pending.id));
    // M13：为 verified 私有收藏关联一个 AI 拆解模板，分享/收回必须与模板可见性原子联动
    await db.exec(`INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
      VALUES ('ml_share_atomic_test', 'AI拆解·分享联动', 'douyin', '分镜', 'huiji', 'active', '{}'::jsonb, '私有拆解正文', 'topic:${verified.id}', 'private', 'demo_marketing')
      ON CONFLICT (id) DO NOTHING`);
    // 主动分享 → 团队可见（会籍经理可见并收进导出）；收回 → 再次私有不可见
    const sharedVerified = await marketing.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}/share`, { method: 'POST', body: { shared: true } });
    const huijiAfterShare = await huiji.request('/api/marketing/bootstrap');
    const sharedTpl = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id='ml_share_atomic_test'`);
    check('share_topic_makes_team_visible', sharedVerified.status === 200 && sharedVerified.body.data.topic.visibility === 'team' && sharedVerified.body.data.templatesUpdated === 1
      && sharedVerified.body.data.templateIds.includes('ml_share_atomic_test') && sharedTpl?.visibility === 'team'
      && huijiAfterShare.body.data.topics.some((item) => item.id === verified.id));
    const unsharedVerified = await marketing.request(`/api/marketing/topics/${encodeURIComponent(verified.id)}/share`, { method: 'POST', body: { shared: false } });
    const huijiAfterUnshare = await huiji.request('/api/marketing/bootstrap');
    const unsharedTpl = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id='ml_share_atomic_test'`);
    check('unshare_topic_returns_private', unsharedVerified.status === 200 && unsharedVerified.body.data.topic.visibility === 'private'
      && unsharedVerified.body.data.templatesUpdated === 1 && unsharedTpl?.visibility === 'private'
      && !huijiAfterUnshare.body.data.topics.some((item) => item.id === verified.id)
      && !huijiAfterUnshare.body.data.templates.some((item) => item.id === 'ml_share_atomic_test'));

    // B3：团队已有同作品（mt_seed_3，平台 douyin/demo-7003）时，其他市场同事手动采集必须仅按本人去重新建默认私有记录，不得复用团队行
    const teamDup = await marketingB.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'B 同事手动采集私有笔记', source_type: 'collection', source_url: 'https://example.com/demo/7003',
      platform: 'douyin', platform_item_id: 'demo-7003', author_fans: 1000, likes: 200, publish_date: recentDate(2), notes: '私有备注不应外泄'
    } });
    const newPrivateId = teamDup.body?.data?.topic?.id;
    check('b3_manual_collection_same_team_item_stays_private', teamDup.status === 200 && teamDup.body.data.deduped === false
      && newPrivateId && newPrivateId !== 'mt_seed_3' && teamDup.body.data.topic.visibility === 'private' && teamDup.body.data.topic.owner_id === 'demo_marketing_b');
    const huijiAfterB3 = await huiji.request('/api/marketing/bootstrap');
    check('b3_team_cannot_see_peer_private_collection', !huijiAfterB3.body.data.topics.some((item) => item.id === newPrivateId)
      && !huijiAfterB3.text.includes('B 同事手动采集私有笔记') && huijiAfterB3.body.data.topics.some((item) => item.id === 'mt_seed_3'));
    const adminAfterB3 = await admin.request('/api/marketing/bootstrap');
    check('b3_admin_sees_both_team_and_private_rows', adminAfterB3.body.data.topics.some((item) => item.id === 'mt_seed_3') && adminAfterB3.body.data.topics.some((item) => item.id === newPrivateId));
    const marketingAfterB3 = await marketing.request('/api/marketing/bootstrap');
    check('b3_peer_marketing_cannot_see_private_collection', !marketingAfterB3.body.data.topics.some((item) => item.id === newPrivateId)
      && !marketingAfterB3.text.includes('B 同事手动采集私有笔记'));
    // 本人再次采集同一作品仍按本人记录去重（不新建第二条）
    const ownDup = await marketingB.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'B 同事手动采集私有笔记（复采）', source_type: 'collection', source_url: 'https://example.com/demo/7003',
      platform: 'douyin', platform_item_id: 'demo-7003', author_fans: 1200, likes: 260, publish_date: recentDate(2)
    } });
    check('b3_own_collection_dedupe_still_works', ownDup.status === 200 && ownDup.body.data.deduped === true && ownDup.body.data.topic.id === newPrivateId);

    // M13：任务仅关联模板（模板 team 但反查关联选题为他人私有）时，列表/写响应/点评统一隐藏派生敏感字段
    const hiddenTopic = await marketingB.request('/api/marketing/topics', { method: 'POST', body: {
      title: '私有联动选题', source_type: 'collection', source_url: 'https://example.com/private-link', platform: 'douyin',
      platform_item_id: 'private-link-item', author_fans: 900, likes: 100, publish_date: recentDate(1), notes: '私有选题敏感要点'
    } });
    const hiddenTopicId = hiddenTopic.body.data.topic.id;
    await db.exec(`INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
      VALUES ('ml_team_private_link', 'AI拆解·仅关联模板', 'douyin', '分镜', 'huiji', 'active', '{}'::jsonb, '模板派生敏感正文', 'topic:${hiddenTopicId}', 'team', 'demo_marketing_b')
      ON CONFLICT (id) DO NOTHING`);
    const hiddenTaskId = '9f1c3e2a-7b4d-4c5e-8a6f-00000000cc01';
    await db.exec(`INSERT INTO marketing_private.marketing_tasks (id, title, detail, status, visibility, department, topic_id, template_id, source_type, source_title, submit_note, evidence, review_note, created_by, created_by_name)
      VALUES ('${hiddenTaskId}', '模板关联敏感任务标题', '内部敏感派生正文', 'open', 'team', 'huiji', '', 'ml_team_private_link', 'marketing', '敏感来源标题', '历史提交隐私说明', '附件敏感链接', '验收敏感意见', 'seed', 'seed')
      ON CONFLICT (id) DO NOTHING`);
    await db.exec(`INSERT INTO marketing_private.marketing_comments (id, target_type, target_id, author_id, author_name, author_role, department, body)
      VALUES ('mc_hidden_task_comment', 'task', '${hiddenTaskId}', 'seed', 'seed', 'manager', 'huiji', '任务敏感点评正文') ON CONFLICT (id) DO NOTHING`);
    const huijiHiddenBoot = await huiji.request('/api/marketing/bootstrap');
    const hiddenInList = huijiHiddenBoot.body.data.tasks.find((item) => item.id === hiddenTaskId);
    check('m13_task_linked_template_reverse_topic_hidden_in_list', Boolean(hiddenInList) && hiddenInList.title === '宣传任务'
      && hiddenInList.detail === '' && hiddenInList.source_title === '' && hiddenInList.submit_note === '' && hiddenInList.evidence === ''
      && hiddenInList.review_note === '' && hiddenInList.template_id === null && hiddenInList.topic_title === '' && hiddenInList.template_name === '',
      JSON.stringify(hiddenInList || {}).slice(0, 240));
    const hiddenCommentsTarget = await huiji.request('/api/marketing/comments?target_type=task&target_id=' + hiddenTaskId);
    const hiddenCommentsAll = await huiji.request('/api/marketing/comments');
    check('m13_hidden_task_comments_not_projected', hiddenCommentsTarget.status === 403
      && hiddenCommentsAll.status === 200 && !hiddenCommentsAll.body.data.items.some((item) => item.id === 'mc_hidden_task_comment')
      && !huijiHiddenBoot.body.data.comments.some((item) => item.id === 'mc_hidden_task_comment'));
    const submitHidden = await huiji.request(`/api/marketing/tasks/${hiddenTaskId}/submit`, { method: 'POST', body: { submitNote: '尝试提交', evidence: '尝试附件' } });
    const commentHidden = await huiji.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'task', target_id: hiddenTaskId, body: '越权点评' } });
    check('m13_hidden_task_write_and_comment_denied', submitHidden.status === 403 && commentHidden.status === 403
      && !JSON.stringify(submitHidden.body).includes('内部敏感派生正文'));
    const adminHiddenBoot = await admin.request('/api/marketing/bootstrap');
    const adminHiddenTask = adminHiddenBoot.body.data.tasks.find((item) => item.id === hiddenTaskId);
    check('m13_admin_still_sees_task_detail', adminHiddenTask?.title === '模板关联敏感任务标题' && adminHiddenTask?.detail === '内部敏感派生正文');
    check('manager_write_403', (await huiji.request('/api/marketing/topics', { method: 'POST', body: { title: '越权', source_url: 'https://example.com/x' } })).status === 403);
    check('manager_cross_dept_comment_403', (await huiji.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_1', body: '跨部门点评' } })).status === 403);
    const huijiComment = await huiji.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_3', body: '会籍角度：强调到店体验流程', department: 'yongxun', author_id: 'spoofed' } });
    check('manager_comment_dept_injected', huijiComment.status === 200 && huijiComment.body.data.comment.department === 'huiji' && huijiComment.body.data.comment.author_id === 'demo_manager' && huijiComment.body.data.comment.author_role === 'manager');
    const yongxunComments = await yongxun.request('/api/marketing/comments');
    check('manager_comment_isolated', yongxunComments.body.data.items.some((item) => item.id === huijiComment.body.data.comment.id) === false);

    // 宣传任务状态机：经理提交 → 总监退回（必填原因）→ 再提交 → 通过
    const taskId = '9f1c3e2a-7b4d-4c5e-8a6f-000000000101';
    check('task_submit_manager', (await huiji.request(`/api/marketing/tasks/${taskId}/submit`, { method: 'POST', body: { submitNote: '完成拍摄', evidence: '素材链接' } })).status === 200);
    check('marketing_cannot_review', (await marketing.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'approve', reviewNote: '' } })).status === 403);
    check('review_reject_requires_note', (await admin.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'reject', reviewNote: '' } })).status === 400);
    const rejected = await admin.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'reject', reviewNote: '开头3秒不够聚焦，请补充水质公示镜头' } });
    check('review_reject_reopens', rejected.status === 200 && rejected.body.data.task.status === 'open');
    check('task_resubmit', (await huiji.request(`/api/marketing/tasks/${taskId}/submit`, { method: 'POST', body: { submitNote: '已补拍水质公示', evidence: '新素材链接' } })).status === 200);
    const approved = await admin.request(`/api/marketing/tasks/${taskId}/review`, { method: 'POST', body: { decision: 'approve', reviewNote: '通过' } });
    check('review_approve_done', approved.status === 200 && approved.body.data.task.status === 'done' && Boolean(approved.body.data.task.closed_at));
    const adminTask = await admin.request('/api/marketing/tasks', { method: 'POST', body: { title: '总监派发任务', detail: '验证状态机', status: 'open', department: 'yongxun', due_date: '2026-12-30', topic_id: 'mt_seed_1', template_id: 'ml_seed_douyin_oral', channel_code: 'XHS-ET01' } });
    check('task_admin_create_refs', adminTask.status === 200 && adminTask.body.data.task.source_type === 'marketing' && adminTask.body.data.task.topic_title.includes('怕水'));
    const draft = await marketing.request('/api/marketing/tasks', { method: 'POST', body: { title: '市场部草稿任务', status: 'draft', department: 'huiji', due_date: '2026-12-31' } });
    const published = await marketing.request(`/api/marketing/tasks/${draft.body.data.task.id}`, { method: 'PATCH', body: { action: 'publish' } });
    const closed = await admin.request(`/api/marketing/tasks/${draft.body.data.task.id}`, { method: 'PATCH', body: { action: 'close' } });
    check('task_draft_publish_close', draft.body.data.task.status === 'draft' && published.body.data.task.status === 'open' && closed.body.data.task.status === 'done');
    check('task_invalid_channel_400', (await marketing.request('/api/marketing/tasks', { method: 'POST', body: { title: '无效渠道', status: 'open', department: 'huiji', channel_code: 'NOPE-01' } })).status === 400);

    // 评分配置
    check('scoring_bad_weights_400', (await admin.request('/api/marketing/scoring-config', { method: 'PATCH', body: { weights: { replicability: 40 } } })).status === 400);
    const cfgRes = await admin.request('/api/marketing/scoring-config', {
      method: 'PATCH',
      body: { thresholds: { likesMin: 1000, fansMax: 8000, fansPreferredMax: 2000, withinDays: 14 }, weights: { replicability: 30, businessRelevance: 20, leadValue: 20, contentPerformance: 15, productionEase: 10, timeliness: 5 }, weightLabel: '圆桌权重·待与原ICE口径对齐（已调整）' }
    });
    check('scoring_patch_admin', cfgRes.status === 200 && cfgRes.body.data.config.thresholds.likesMin === 1000 && cfgRes.body.data.config.weights.replicability === 30 && cfgRes.body.data.config.updatedBy === 'demo_admin' && cfgRes.body.data.config.dimensions.length === 6);
    const below = await marketing.request('/api/marketing/topics', { method: 'POST', body: { title: '800赞未达新阈值', source_type: 'collection', source_url: 'https://example.com/dy/pg-9100', platform: 'douyin', platform_item_id: 'dy-pg-9100', author_fans: 1500, likes: 800, publish_date: recentDate(1) } });
    const above = await marketing.request('/api/marketing/topics', { method: 'POST', body: { title: '1200赞达到新阈值', source_type: 'collection', source_url: 'https://example.com/dy/pg-9101', platform: 'douyin', platform_item_id: 'dy-pg-9101', author_fans: 1500, likes: 1200, publish_date: recentDate(1) } });
    check('scoring_threshold_effective', below.body.data.topic.low_fan_status === 'not_qualified' && below.body.data.topic.low_fan_reasons.includes('likes_below_min') && above.body.data.topic.low_fan_status === 'low_fan_verified' && above.body.data.topic.is_preferred === true);

    // 导出：CSV/JSON 按角色切片
    const mCsv = await marketing.request('/api/marketing/export?resource=topics&format=csv');
    check('export_csv_marketing', mCsv.status === 200 && /text\/csv/.test(mCsv.headers.get('content-type') || '') && mCsv.text.includes('孩子第一次下水怕水') && mCsv.text.includes('已核实低粉高赞') && mCsv.text.includes('优秀内容候选·粉丝待核'));
    const huijiCsv = await huiji.request('/api/marketing/export?resource=topics&format=csv');
    check('export_csv_manager_sliced', huijiCsv.status === 200 && huijiCsv.text.includes('缺粉丝样本') === false && huijiCsv.text.includes('成人减脂游泳计划') === true && huijiCsv.text.includes('孩子第一次下水怕水') === false);
    const marketingBCsv = await marketingB.request('/api/marketing/export?resource=topics&format=csv');
    check('export_csv_private_isolated_peer', marketingBCsv.status === 200 && marketingBCsv.text.includes('缺粉丝样本') === false && marketingBCsv.text.includes('成人减脂游泳计划') === true);
    const huijiTasksCsv = await huiji.request('/api/marketing/export?resource=tasks&format=csv');
    check('export_tasks_manager_sliced', huijiTasksCsv.status === 200 && huijiTasksCsv.text.includes('会籍获客短视频') === true && huijiTasksCsv.text.includes('泳训部口播') === false);
    const adminAll = await admin.request('/api/marketing/export?resource=all&format=json');
    const bundle = JSON.parse(adminAll.text);
    check('export_all_json_admin', adminAll.status === 200 && bundle.exported_by.role === 'admin' && bundle.channels.length === 7 && bundle.scoring_config.thresholds.likesMin === 1000 && bundle.topics.some((item) => item.id === verified.id));
    const huijiJson = await huiji.request('/api/marketing/export?resource=topics&format=json');
    const huijiBundle = JSON.parse(huijiJson.text);
    check('export_json_manager_sliced', huijiBundle.items.some((item) => item.id === 'mt_seed_1') === false && huijiBundle.items.some((item) => item.id === 'mt_seed_2') === true);
    check('export_invalid_args_400', (await admin.request('/api/marketing/export?resource=all&format=csv')).status === 400 && (await admin.request('/api/marketing/export?resource=unknown&format=csv')).status === 400 && (await admin.request('/api/marketing/export?resource=topics&format=xml')).status === 400);

    ids = {
      pendingId: pending.id, approxId: approxRes.body.data.topic.id, verifiedId: verified.id,
      benchId: bench.body.data.benchmark.id, templateId: template.body.data.template.id,
      knowledgeId: knowledge.body.data.knowledge.id, commentId: huijiComment.body.data.comment.id,
      adminTaskId: adminTask.body.data.task.id, draftTaskId: draft.body.data.task.id,
      channelCode: 'DY-HJ02'
    };
    countsAfterFirstRun = {
      topics: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_topics`)).n,
      knowledge: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_knowledge`)).n,
      templates: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates`)).n,
      benchmarks: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_benchmarks`)).n,
      tasks: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_tasks`)).n,
      comments: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_comments`)).n,
      channels: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_channels`)).n,
      rpcCalls
    };
  } finally {
    await srv1.close();
  }

  /* ============================== 5. 模拟服务重启：数据恢复 + 不重复灌种子 + 权限不回归 ============================== */
  const srv2 = await startServer();
  try {
    const marketing = await loginClient(srv2.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const admin = await loginClient(srv2.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const huiji = await loginClient(srv2.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const coach = await loginClient(srv2.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);

    const boot = await marketing.request('/api/marketing/bootstrap');
    check('restart_bootstrap_ok', boot.status === 200, JSON.stringify(boot.body).slice(0, 160));
    const b = boot.body.data;
    const countsAfterRestart = {
      topics: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_topics`)).n,
      knowledge: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_knowledge`)).n,
      templates: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates`)).n,
      benchmarks: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_benchmarks`)).n,
      tasks: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_tasks`)).n,
      comments: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_comments`)).n,
      channels: (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_channels`)).n
    };
    check('restart_no_reseed_duplication', JSON.stringify(countsAfterRestart) === JSON.stringify({
      topics: countsAfterFirstRun.topics, knowledge: countsAfterFirstRun.knowledge, templates: countsAfterFirstRun.templates,
      benchmarks: countsAfterFirstRun.benchmarks, tasks: countsAfterFirstRun.tasks, comments: countsAfterFirstRun.comments, channels: countsAfterFirstRun.channels
    }), JSON.stringify(countsAfterRestart));

    const byId = (list, id) => list.find((item) => item.id === id);
    const pendingTopic = byId(b.topics, ids.pendingId);
    check('restart_topic_pending_persisted', pendingTopic && pendingTopic.low_fan_status === 'pending_verify' && pendingTopic.low_fan_verified === false && pendingTopic.captured_by === 'demo_marketing' && pendingTopic.captured_at === '2026-12-22T08:00:00.000Z' && pendingTopic.evidence_note === '合成测试样本');
    const verifiedTopic = byId(b.topics, ids.verifiedId);
    check('restart_topic_dedupe_patch_persisted', verifiedTopic && verifiedTopic.low_fan_status === 'pending_verify' && verifiedTopic.author_fans === null && verifiedTopic.notes === '拆解要点' && verifiedTopic.status === 'selected' && Array.isArray(verifiedTopic.count_history) && verifiedTopic.count_history.length === 1 && verifiedTopic.count_history[0].likes === 900 && verifiedTopic.visibility === 'private' && verifiedTopic.owner_id === 'demo_marketing');
    const bench = byId(b.benchmarks, ids.benchId);
    check('restart_benchmark_persisted', bench && bench.followers === 2800 && bench.followers_status === 'verified');
    const template = byId(b.templates, ids.templateId);
    check('restart_template_persisted', template && template.body_md === '更新正文' && template.structure.cta === '评论区留言');
    const knowledge = byId(b.knowledge, ids.knowledgeId);
    check('restart_knowledge_persisted', knowledge && knowledge.content.includes('一对一引导') && knowledge.updated_by === '市场部示例');
    const channel = b.channels.find((item) => item.code === ids.channelCode);
    check('restart_channel_persisted', channel && channel.active === false && channel.campaign === '已停用活动');
    const comment = byId(b.comments, ids.commentId);
    check('restart_comment_persisted', comment && comment.department === 'huiji' && comment.author_id === 'demo_manager');
    const doneTask = byId(b.tasks, '9f1c3e2a-7b4d-4c5e-8a6f-000000000101');
    check('restart_task_done_persisted', doneTask && doneTask.status === 'done' && doneTask.review_note === '通过' && doneTask.submitted_by === 'demo_manager' && Boolean(doneTask.closed_at));
    const adminTask = byId(b.tasks, ids.adminTaskId);
    check('restart_admin_task_persisted', adminTask && adminTask.topic_title.includes('怕水') && adminTask.department === 'yongxun');
    check('restart_scoring_config_persisted', b.config.thresholds.likesMin === 1000 && b.config.weights.replicability === 30 && b.config.weightLabel === '圆桌权重·待与原ICE口径对齐（已调整）' && b.config.dimensions.length === 6);

    // 权限不回归：经理切片/跨部门拒绝/教练 403；重启后仍可写
    const huijiTopicIds = b.topics.map((item) => item.id);
    check('restart_manager_slice_enforced', b.actor.role === 'marketing' && b.actor.canEdit === true && b.topics.some((item) => item.id === ids.pendingId));
    const huijiBoot = await huiji.request('/api/marketing/bootstrap');
    const huijiIds = huijiBoot.body.data.topics.map((item) => item.id);
    check('restart_manager_slice_huiji', huijiBoot.body.data.actor.canEdit === false && !huijiIds.includes('mt_seed_1') && !huijiIds.includes(ids.pendingId) && huijiIds.includes('mt_seed_2') && !huijiIds.includes(ids.verifiedId));
    check('restart_manager_cross_comment_403', (await huiji.request('/api/marketing/comments', { method: 'POST', body: { target_type: 'topic', target_id: 'mt_seed_1', body: '越权' } })).status === 403);
    check('restart_coach_403', (await coach.request('/api/marketing/bootstrap')).status === 403);
    const postRestartPatch = await marketing.request(`/api/marketing/knowledge/${encodeURIComponent(ids.knowledgeId)}`, { method: 'PATCH', body: { source: '重启后更新' } });
    check('restart_write_still_works', postRestartPatch.status === 200 && postRestartPatch.body.data.knowledge.source === '重启后更新');
    const adminAll = await admin.request('/api/marketing/export?resource=all&format=json');
    const bundle = JSON.parse(adminAll.text);
    check('restart_export_includes_persisted', bundle.topics.some((item) => item.id === ids.pendingId) && bundle.scoring_config.thresholds.likesMin === 1000 && bundle.channels.length === 7);
  } finally {
    await srv2.close();
  }

  // Independent BFF handlers share only the existing database primary key.
  let arrivals = 0;
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  const timeout = setTimeout(release, 5000);
  const bridge = { async generate() {
    arrivals += 1;
    if (arrivals === 2) release();
    await ready;
    return { result: { hook3s: ['合成开场'], structure: ['结构'], douyinScript: { oralScript: '口播' } } };
  } };
  const a = await startServer(bridge);
  const b = await startServer(bridge);
  try {
    const marketing = await loginClient(a.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const admin = await loginClient(b.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const path = '/api/marketing/topics/mt_seed_1/ai-breakdown';
    const [first, second] = await Promise.all([marketing, admin].map(client => client.request(path, { method: 'POST', body: {} })));
    check('ai_two_workers_reach_bridge', arrivals === 2);
    check('ai_two_workers_return_same_saved_template', first.status === 200 && second.status === 200
      && first.body.data.template.id === second.body.data.template.id);
    const rows = await sql("SELECT * FROM marketing_private.marketing_templates WHERE source_asset = 'topic:mt_seed_1'");
    check('ai_two_workers_insert_once', rows.length === 1);
    const replay = await admin.request(path, { method: 'POST', body: {} });
    check('ai_retry_reuses_saved_after_response_loss', replay.body.data.template.id === rows[0].id && arrivals === 2);

    for (const id of ['ml_history_first', 'ml_history_second']) {
      await withRole('marketing_bff', () => sql("SELECT public.marketing_create('templates', $1::jsonb)", [
        JSON.stringify({ id, name: 'AI拆解·历史模板', source_asset: 'topic:mt_seed_2', body_md: id,
          structure: rows[0].structure })
      ]));
    }
    const redoPath = '/api/marketing/topics/mt_seed_2/ai-breakdown';
    const redo = await marketing.request(redoPath, { method: 'POST', body: { regenerate: true } });
    check('ai_explicit_regeneration_updates_legacy_selected_row', redo.status === 200
      && redo.body.data.updated && redo.body.data.template.id === 'ml_history_first');
    const history = await sql("SELECT id, body_md FROM marketing_private.marketing_templates WHERE source_asset = 'topic:mt_seed_2' ORDER BY seq");
    check('ai_existing_duplicate_history_preserved', history.length === 2
      && history[1].id === 'ml_history_second' && history[1].body_md === 'ml_history_second');
  } finally {
    clearTimeout(timeout);
    await Promise.all([a.close(), b.close()]);
  }

  /* ============================== 5.1 M13 原子分享失败回滚（模板更新中断时选题可见性不得残留变更） ============================== */
  await db.exec(`
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, source_url, platform, platform_item_id, captured_by, captured_by_name, created_by, created_by_name, owner_id, visibility, business_line, status)
    VALUES ('mt_atomic_fail', '原子失败样本', 'collection', 'https://example.com/atomic-fail', 'douyin', 'atomic-fail-item', 'u_x', '甲', 'u_x', '甲', 'u_x', 'private', 'general', 'idea')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
    VALUES ('ml_atomic_fail', 'AI拆解·原子失败', 'douyin', '分镜', 'general', 'active', '{}'::jsonb, '正文', 'topic:mt_atomic_fail', 'private', 'u_x')
    ON CONFLICT (id) DO NOTHING;
    CREATE OR REPLACE FUNCTION marketing_private.test_fail_tpl_update() RETURNS trigger LANGUAGE plpgsql AS $trg$
    BEGIN
      IF NEW.visibility = 'team' THEN RAISE EXCEPTION 'SIMULATED_PARTIAL_FAILURE'; END IF;
      RETURN NEW;
    END $trg$;
    CREATE TRIGGER trg_test_fail_tpl_update BEFORE UPDATE ON marketing_private.marketing_templates FOR EACH ROW EXECUTE FUNCTION marketing_private.test_fail_tpl_update();
  `);
  try {
    const failedShare = await withRole('marketing_bff', () => one(`SELECT public.marketing_topic_share($1, $2::jsonb, $3::jsonb) AS r`, [
      'mt_atomic_fail',
      JSON.stringify({ visibility: 'team', owner_id: 'u_x', shared_by: 'u_x', shared_at: '2026-12-26T02:00:00.000Z', updated_at: '2026-12-26T02:00:00.000Z' }),
      JSON.stringify({ visibility: 'team', owner_id: 'u_x', updated_at: '2026-12-26T02:00:00.000Z' })
    ])).catch((error) => error);
    const afterFailTopic = await one(`SELECT visibility, shared_at, shared_by FROM marketing_private.marketing_topics WHERE id='mt_atomic_fail'`);
    const afterFailTpl = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id='ml_atomic_fail'`);
    check('m13_atomic_share_partial_failure_rolls_back_topic_and_template', /SIMULATED_PARTIAL_FAILURE/.test(String(failedShare?.message || ''))
      && afterFailTopic?.visibility === 'private' && afterFailTopic?.shared_at === null && afterFailTopic?.shared_by === ''
      && afterFailTpl?.visibility === 'private', JSON.stringify({ failedShare: failedShare?.message, afterFailTopic, afterFailTpl }));
    // 移除故障触发器后，同一事务内选题与模板同时切换为 team
    await db.exec('DROP TRIGGER trg_test_fail_tpl_update ON marketing_private.marketing_templates;');
    const okShare = await withRole('marketing_bff', () => one(`SELECT public.marketing_topic_share($1, $2::jsonb, $3::jsonb) AS r`, [
      'mt_atomic_fail',
      JSON.stringify({ visibility: 'team', owner_id: 'u_x', shared_by: 'u_x', shared_at: '2026-12-26T02:00:00.000Z', updated_at: '2026-12-26T02:00:00.000Z' }),
      JSON.stringify({ visibility: 'team', owner_id: 'u_x', updated_at: '2026-12-26T02:00:00.000Z' })
    ]));
    const afterOkTopic = await one(`SELECT visibility FROM marketing_private.marketing_topics WHERE id='mt_atomic_fail'`);
    const afterOkTpl = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id='ml_atomic_fail'`);
    check('m13_atomic_share_updates_topic_and_template_together', okShare.r?.topic?.visibility === 'team' && okShare.r?.templates?.[0]?.visibility === 'team'
      && afterOkTopic?.visibility === 'team' && afterOkTpl?.visibility === 'team');
  } finally {
    await db.exec(`
      DROP TRIGGER IF EXISTS trg_test_fail_tpl_update ON marketing_private.marketing_templates;
      DROP FUNCTION IF EXISTS marketing_private.test_fail_tpl_update();
      DELETE FROM marketing_private.marketing_templates WHERE id='ml_atomic_fail';
      DELETE FROM marketing_private.marketing_topics WHERE id='mt_atomic_fail';
    `);
  }

  /* ============================== 5.2 N11 AI 拆解保存 RPC：事务内锁定选题并按最新可见性/归属人鉴权 ============================== */
  await db.exec(`
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, platform, platform_item_id, captured_by, captured_by_name, owner_id, visibility, source_url, business_line, status)
    VALUES ('mt_r3_private', 'R3 私有选题', 'collection', 'douyin', 'r3-private-item', 'u_owner', '归属人', 'u_owner', 'private', 'https://example.com/r3/private', 'general', 'idea')
    ON CONFLICT (id) DO NOTHING;
  `);
  const r3Doc = JSON.stringify({
    name: 'AI拆解·R3私有', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { hook3s: ['R3 生成钩子'] }, body_md: 'R3 生成正文', source_asset: 'topic:mt_r3_private',
    visibility: 'team', owner_id: 'u_other', updated_by: 'u_other', updated_at: new Date(NOW_MS).toISOString()
  });
  const revokedSave = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
    'mt_r3_private', 'ml_r3_private_x', r3Doc, JSON.stringify({ id: 'u_other', role: 'marketing' })
  ])).catch((error) => error);
  const noSavedPrivateTpl = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates WHERE source_asset='topic:mt_r3_private'`);
  check('n11_private_topic_save_revoked_for_non_owner', /TOPIC_ACCESS_REVOKED/.test(String(revokedSave?.message || '')) && noSavedPrivateTpl.n === 0,
    JSON.stringify({ message: revokedSave?.message, noSavedPrivateTpl }));
  const ownerSave = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
    'mt_r3_private', 'ml_r3_private_x', r3Doc, JSON.stringify({ id: 'u_owner', role: 'marketing' })
  ]));
  check('n11_owner_save_writes_current_private_and_owner', ownerSave.r?.created === true
    && ownerSave.r?.template?.visibility === 'private' && ownerSave.r?.template?.owner_id === 'u_owner'
    && ownerSave.r?.topic?.visibility === 'private', JSON.stringify({ template: ownerSave.r?.template?.visibility, owner: ownerSave.r?.template?.owner_id }));
  const adminSave = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
    'mt_r3_private', 'ml_r3_private_x', JSON.stringify({ ...JSON.parse(r3Doc), body_md: 'R3 管理员重写正文' }), JSON.stringify({ id: 'u_admin', role: 'admin', isAdmin: true })
  ]));
  check('n11_admin_save_never_writes_stale_team', adminSave.r?.created === false
    && adminSave.r?.template?.visibility === 'private' && adminSave.r?.template?.owner_id === 'u_owner'
    && adminSave.r?.template?.body_md === 'R3 管理员重写正文', JSON.stringify({ visibility: adminSave.r?.template?.visibility, owner: adminSave.r?.template?.owner_id }));

  /* ============================== 6. 回滚幂等 + 不影响既有 assessment_* 对象 ============================== */
  // 6.0 M9：合法跨归属人重复收藏 + 引用对象，回退时隔离备份并归并引用，不因旧全局唯一索引失败
  await db.exec(`
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, platform, platform_item_id, created_by, created_by_name, captured_by, captured_by_name, owner_id, visibility, source_url, business_line, status)
    VALUES
      ('mt_dup_keep', '重复保留行', 'collection', 'douyin', 'dup-rollback-item', 'u_a', '甲', 'u_a', '甲', 'u_a', 'team', 'https://example.com/dup/a', 'general', 'idea'),
      ('mt_dup_quarantine', '重复隔离行-私有标题', 'collection', 'douyin', 'dup-rollback-item', 'u_b', '乙', 'u_b', '乙', 'u_b', 'private', 'https://example.com/dup/b', 'huiji', 'idea'),
      ('mt_legacy_unowned', '无主私有收藏标题', 'collection', 'douyin', 'legacy-unowned-item', '', '', '', '', 'legacy_unassigned', 'private', 'https://example.com/dup/legacy', 'general', 'idea')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_templates (id, name, source_asset, visibility, owner_id)
    VALUES ('ml_dup_tpl', 'AI拆解·重复', 'topic:mt_dup_quarantine', 'private', 'u_b') ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_tasks (id, title, topic_id, template_id, department)
    VALUES ('9f1c3e2a-7b4d-4c5e-8a6f-00000000dd01', '重复任务', 'mt_dup_quarantine', 'ml_dup_tpl', 'huiji') ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_comments (id, target_type, target_id, author_id, author_name, author_role, department, body)
    VALUES ('mc_dup_comment', 'topic', 'mt_dup_quarantine', 'u_b', '乙', 'manager', 'huiji', '重复点评') ON CONFLICT (id) DO NOTHING;
  `);
  // 6.1 仅回退模块 3 隐私/分享增量迁移：列/索引恢复旧结构、旧 RPC 仍可用、业务数据行保留；随后可重新应用
  await db.exec(privacyRollbackSql);
  await db.exec(privacyRollbackSql);
  const dupKept = await one(`SELECT id, title FROM marketing_private.marketing_topics WHERE platform='douyin' AND platform_item_id='dup-rollback-item'`);
  const dupBackup = await one(`SELECT id, title, owner_id, visibility FROM marketing_private.marketing_topics_privacy_backup WHERE id='mt_dup_quarantine'`);
  const legacyBackup = await one(`SELECT id, title, owner_id, visibility FROM marketing_private.marketing_topics_privacy_backup WHERE id='mt_legacy_unowned'`);
  const legacyActive = await one(`SELECT id FROM marketing_private.marketing_topics WHERE id='mt_legacy_unowned'`);
  const dupTpl = await one(`SELECT id, owner_id, visibility, source_asset FROM marketing_private.marketing_templates_privacy_backup WHERE id='ml_dup_tpl'`);
  const dupTplActive = await one(`SELECT id FROM marketing_private.marketing_templates WHERE id='ml_dup_tpl'`);
  const dupTask = await one(`SELECT topic_id, template_id FROM marketing_private.marketing_tasks WHERE id='9f1c3e2a-7b4d-4c5e-8a6f-00000000dd01'`);
  const dupComment = await one(`SELECT target_id FROM marketing_private.marketing_comments WHERE id='mc_dup_comment'`);
  const topicsBackupRls = await one(`SELECT relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='marketing_private' AND c.relname='marketing_topics_privacy_backup'`);
  const templatesBackupRls = await one(`SELECT relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='marketing_private' AND c.relname='marketing_templates_privacy_backup'`);
  const topicsBackupLeaks = await one(`SELECT count(*)::int AS n FROM unnest(ARRAY['anon','authenticated','service_role','marketing_bff']) r(role) WHERE has_table_privilege(r.role, 'marketing_private.marketing_topics_privacy_backup', 'SELECT')`);
  const templatesBackupLeaks = await one(`SELECT count(*)::int AS n FROM unnest(ARRAY['anon','authenticated','service_role','marketing_bff']) r(role) WHERE has_table_privilege(r.role, 'marketing_private.marketing_templates_privacy_backup', 'SELECT')`);
  check('privacy_rollback_quarantines_private_duplicate_to_backup', dupKept?.id === 'mt_dup_keep' && dupBackup?.id === 'mt_dup_quarantine'
    && dupBackup?.owner_id === 'u_b' && dupBackup?.visibility === 'private'
    && dupBackup?.title === '重复隔离行-私有标题' && legacyBackup?.id === 'mt_legacy_unowned'
    && legacyBackup?.owner_id === 'legacy_unassigned' && legacyBackup?.visibility === 'private'
    && legacyActive === undefined, JSON.stringify({ dupKept, dupBackup, legacyBackup, legacyActive }));
  check('privacy_rollback_quarantines_private_template_and_keeps_history_refs', dupTpl?.id === 'ml_dup_tpl' && dupTpl?.owner_id === 'u_b'
    && dupTpl?.visibility === 'private' && dupTpl?.source_asset === 'topic:mt_dup_quarantine' && dupTplActive === undefined
    && dupTask?.topic_id === 'mt_dup_quarantine' && dupComment?.target_id === 'mt_dup_quarantine', JSON.stringify({ dupTpl, dupTplActive, dupTask, dupComment }));
  check('privacy_rollback_backup_private_tables', topicsBackupRls?.relrowsecurity === true && templatesBackupRls?.relrowsecurity === true
    && topicsBackupLeaks?.n === 0 && templatesBackupLeaks?.n === 0);
  const droppedCols = await sql(`SELECT column_name FROM information_schema.columns WHERE table_schema='marketing_private' AND table_name IN ('marketing_topics','marketing_templates') AND column_name IN ('visibility','owner_id','shared_by','shared_at')`);
  const oldIndexBack = await one(`SELECT to_regclass('marketing_private.marketing_topics_platform_item_uidx') AS idx, to_regclass('marketing_private.marketing_topics_platform_item_owner_uidx') AS new_idx`);
  const keptRows = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_topics`);
  check('privacy_rollback_drops_new_columns_and_restores_index', droppedCols.length === 0 && oldIndexBack.idx !== null && oldIndexBack.new_idx === null && keptRows.n > 0, JSON.stringify({ droppedCols, oldIndexBack, keptRows }));
  // N2：回滚后旧 RPC 对经理零可见私有/无主内容（被隔离记录不在活跃表，旧 RPC 列表不再返回其标题）
  const oldRpcTopics = await withRole('marketing_bff', () => one(`SELECT public.marketing_list('topics') AS r`));
  const oldRpcTemplates = await withRole('marketing_bff', () => one(`SELECT public.marketing_list('templates') AS r`));
  const oldTopicIds = new Set((oldRpcTopics?.r || []).map((row) => row.id));
  const oldTemplateIds = new Set((oldRpcTemplates?.r || []).map((row) => row.id));
  const privateTopicIds = new Set((await sql(`SELECT id FROM marketing_private.marketing_topics_privacy_backup`)).map((row) => row.id));
  const privateTemplateIds = new Set((await sql(`SELECT id FROM marketing_private.marketing_templates_privacy_backup`)).map((row) => row.id));
  check('privacy_rollback_old_rpc_has_zero_private_or_unowned_content', oldTopicIds.size > 0
    && privateTopicIds.size > 0 && [...privateTopicIds].every((id) => !oldTopicIds.has(id))
    && [...privateTemplateIds].every((id) => !oldTemplateIds.has(id))
    && (oldRpcTopics?.r || []).every((row) => typeof row.visibility === 'undefined' && typeof row.owner_id === 'undefined'), JSON.stringify({ oldTopicIds: [...oldTopicIds], privateTopicIds: [...privateTopicIds] }));
  const afterRollbackCreate = await withRole('marketing_bff', () => one(`SELECT public.marketing_create('topics', $1::jsonb) AS r`, [JSON.stringify({ id: 'mt_after_privacy_rollback', title: '回退后旧函数可用', captured_by: 'u1', source_url: 'https://example.com/rb/1' })]));
  check('privacy_rollback_old_rpc_still_works', afterRollbackCreate.r?.id === 'mt_after_privacy_rollback' && afterRollbackCreate.r?.visibility === undefined);
  await db.exec(privacyMigrationSql);
  const afterReapply = await one(`SELECT visibility, owner_id FROM marketing_private.marketing_topics WHERE id='mt_after_privacy_rollback'`);
  check('privacy_migration_reapply_after_rollback', afterReapply?.visibility === 'team');
  const restoredTopic = await one(`SELECT visibility, owner_id, title FROM marketing_private.marketing_topics WHERE id='mt_dup_quarantine'`);
  const restoredTemplate = await one(`SELECT visibility, owner_id, source_asset FROM marketing_private.marketing_templates WHERE id='ml_dup_tpl'`);
  const restoredLegacy = await one(`SELECT visibility, owner_id, title FROM marketing_private.marketing_topics WHERE id='mt_legacy_unowned'`);
  const leftTopicBackup = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_topics_privacy_backup WHERE id IN ('mt_dup_quarantine','mt_legacy_unowned')`);
  const leftTemplateBackup = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates_privacy_backup WHERE id='ml_dup_tpl'`);
  check('privacy_migration_restores_quarantined_private_duplicate_losslessly', restoredTopic?.visibility === 'private' && restoredTopic?.owner_id === 'u_b'
    && restoredTopic?.title === '重复隔离行-私有标题' && restoredTemplate?.visibility === 'private' && restoredTemplate?.owner_id === 'u_b'
    && restoredTemplate?.source_asset === 'topic:mt_dup_quarantine'
    && restoredLegacy?.visibility === 'private' && restoredLegacy?.owner_id === 'legacy_unassigned' && restoredLegacy?.title === '无主私有收藏标题'
    && leftTopicBackup.n === 0 && leftTemplateBackup.n === 0, JSON.stringify({ restoredTopic, restoredTemplate, restoredLegacy, leftTopicBackup, leftTemplateBackup }));
  const dupKeptAfter = await one(`SELECT visibility, owner_id FROM marketing_private.marketing_topics WHERE id='mt_dup_keep'`);
  check('privacy_migration_restores_duplicate_owner_pair', dupKeptAfter?.owner_id === 'u_a'
    && dupKeptAfter?.visibility === 'private'
    && (await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_topics WHERE platform='douyin' AND platform_item_id='dup-rollback-item'`)).n === 2,
    JSON.stringify(dupKeptAfter));

  /* ============================== R3-06 手写模板不被 AI 拆解保存覆盖（PGlite SQL RPC） ============================== */
  await db.exec(`
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, platform, platform_item_id, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, business_line, status)
    VALUES ('mt_r306_manual', 'R3-06 手写模板保护选题', 'manual', 'douyin', 'r3-06-manual-item', 'demo_marketing', 'team', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', 'general', 'idea')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by)
    VALUES ('ml_r306_manual', '手写参考模板（非AI）', 'douyin', '口播', 'general', 'active', '{"hook":"手写钩子","cta":"手写行动"}'::jsonb, '手写原正文：R3-06 不得覆盖', 'topic:mt_r306_manual', 'team', 'demo_marketing', 'demo_marketing')
    ON CONFLICT (id) DO NOTHING;
  `);
  const manualBeforeR306 = JSON.stringify(await one(`SELECT to_jsonb(t) AS doc FROM marketing_private.marketing_templates t WHERE t.id='ml_r306_manual'`));
  const r306Doc = {
    name: 'AI拆解·R3-06 新建 AI 模板', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
    structure: { hook3s: ['R3-06 钩子'] }, body_md: 'R3-06 AI 生成正文', source_asset: 'topic:mt_r306_manual',
    updated_by: 'demo_marketing', updated_at: new Date(NOW_MS).toISOString()
  };
  const r306Save = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
    'mt_r306_manual', 'ml_ai_r306_new', JSON.stringify(r306Doc), JSON.stringify({ id: 'demo_marketing', role: 'marketing' })
  ]));
  const manualAfterR306 = JSON.stringify(await one(`SELECT to_jsonb(t) AS doc FROM marketing_private.marketing_templates t WHERE t.id='ml_r306_manual'`));
  check('r3_06_ai_save_creates_new_ai_template_not_overwrite_manual', r306Save.r?.created === true
    && r306Save.r?.template?.id === 'ml_ai_r306_new' && r306Save.r?.template?.name === 'AI拆解·R3-06 新建 AI 模板'
    && r306Save.r?.template?.source_asset === 'topic:mt_r306_manual' && r306Save.r?.template?.body_md === 'R3-06 AI 生成正文'
    && manualAfterR306 === manualBeforeR306,
    JSON.stringify({ created: r306Save.r?.created, id: r306Save.r?.template?.id, manualEqual: manualAfterR306 === manualBeforeR306 }));
  const r306Redo = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
    'mt_r306_manual', 'ml_ai_r306_new', JSON.stringify({ ...r306Doc, body_md: 'R3-06 AI 重做正文' }), JSON.stringify({ id: 'demo_marketing', role: 'marketing' })
  ]));
  const manualAfterRedo = JSON.stringify(await one(`SELECT to_jsonb(t) AS doc FROM marketing_private.marketing_templates t WHERE t.id='ml_r306_manual'`));
  check('r3_06_ai_redo_updates_ai_template_only_manual_unchanged', r306Redo.r?.created === false
    && r306Redo.r?.template?.id === 'ml_ai_r306_new' && r306Redo.r?.template?.body_md === 'R3-06 AI 重做正文'
    && manualAfterRedo === manualBeforeR306, JSON.stringify({ created: r306Redo.r?.created, id: r306Redo.r?.template?.id, manualEqual: manualAfterRedo === manualBeforeR306 }));
  await db.exec(`
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, platform, platform_item_id, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, business_line, status)
    VALUES ('mt_r306_collision', 'R3-06 主键占用选题', 'manual', 'douyin', 'r3-06-collision-item', 'demo_marketing', 'team', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', 'general', 'idea')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
    VALUES ('ml_ai_r306_collision', '手写占用主键模板', 'douyin', '口播', 'general', 'active', '{}'::jsonb, '手写占用主键正文', 'topic:mt_r306_collision', 'team', 'demo_marketing')
    ON CONFLICT (id) DO NOTHING;
  `);
  const collisionBefore = JSON.stringify(await one(`SELECT to_jsonb(t) AS doc FROM marketing_private.marketing_templates t WHERE t.id='ml_ai_r306_collision'`));
  const collisionSave = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
    'mt_r306_collision', 'ml_ai_r306_collision', JSON.stringify({ ...r306Doc, source_asset: 'topic:mt_r306_collision', name: 'AI拆解·主键占用时新建' }), JSON.stringify({ id: 'demo_marketing', role: 'marketing' })
  ]));
  const collisionAfter = JSON.stringify(await one(`SELECT to_jsonb(t) AS doc FROM marketing_private.marketing_templates t WHERE t.id='ml_ai_r306_collision'`));
  check('r3_06_ai_save_pk_collision_with_manual_creates_new_pk', collisionSave.r?.created === true
    && collisionSave.r?.template?.source_asset === 'topic:mt_r306_collision'
    && /^ml_ai_/.test(String(collisionSave.r?.template?.id || '')) && collisionSave.r?.template?.id !== 'ml_ai_r306_collision'
    && collisionAfter === collisionBefore, JSON.stringify({ id: collisionSave.r?.template?.id, manualEqual: collisionAfter === collisionBefore }));

  /* ============================== R3-02 回滚期同归属人重收藏后再次正迁：保留活跃行与旧备份，唯一索引成功 ============================== */
  await db.exec(`
    INSERT INTO marketing_private.marketing_topics (id, title, source_type, platform, platform_item_id, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, source_url, business_line, status)
    VALUES ('mt_r302_private', 'R3-02 回滚前私有收藏', 'collection', 'douyin', 'r3-02-recollect-item', 'u_r302', 'private', 'u_r302', '回滚前归属人', 'u_r302', '回滚前归属人', 'https://example.com/r3/02/old', 'general', 'idea')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
    VALUES ('ml_r302_tpl', 'AI拆解·R3-02 旧私有模板', 'douyin', '分镜', 'general', 'active', '{"hook3s":["旧私有钩子"]}'::jsonb, 'R3-02 旧私有正文', 'topic:mt_r302_private', 'private', 'u_r302')
    ON CONFLICT (id) DO NOTHING;
  `);
  await db.exec(privacyRollbackSql);
  const r302BackupTopic = await one(`SELECT id, owner_id, visibility, title FROM marketing_private.marketing_topics_privacy_backup WHERE id='mt_r302_private'`);
  const r302BackupTpl = await one(`SELECT id, owner_id, visibility, body_md FROM marketing_private.marketing_templates_privacy_backup WHERE id='ml_r302_tpl'`);
  const r302ActiveAfterRollback = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_topics WHERE id='mt_r302_private'`);
  const r302Recollected = await withRole('marketing_bff', () => one(`SELECT public.marketing_create('topics', $1::jsonb) AS r`, [JSON.stringify({
    id: 'mt_r302_recollected', title: 'R3-02 回滚期同归属人重收藏', source_type: 'collection', platform: 'douyin',
    platform_item_id: 'r3-02-recollect-item', created_by: 'u_r302', created_by_name: '回滚前归属人', captured_by: 'u_r302', captured_by_name: '回滚前归属人',
    source_url: 'https://example.com/r3/02/new', business_line: 'general', status: 'idea'
  })]));
  check('r3_02_rollback_quarantines_and_old_version_recollects_same_item', r302BackupTopic?.id === 'mt_r302_private'
    && r302BackupTopic?.owner_id === 'u_r302' && r302BackupTopic?.visibility === 'private'
    && r302BackupTpl?.id === 'ml_r302_tpl' && r302BackupTpl?.body_md === 'R3-02 旧私有正文'
    && r302ActiveAfterRollback?.n === 0 && r302Recollected.r?.id === 'mt_r302_recollected',
    JSON.stringify({ r302BackupTopic, r302BackupTpl, r302ActiveAfterRollback, recollected: r302Recollected.r?.id }));
  let r302ReapplyError = null;
  try { await db.exec(privacyMigrationSql); } catch (error) { r302ReapplyError = error; }
  await db.exec(privacyMigrationSql); // 幂等重跑
  const r302ActiveRecollected = await one(`SELECT id, title, visibility, owner_id, shared_at FROM marketing_private.marketing_topics WHERE id='mt_r302_recollected'`);
  const r302OldActive = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_topics WHERE id='mt_r302_private'`);
  const r302ConflictTopic = await one(`SELECT id, title, owner_id, visibility, backup_reason, kept_topic_id FROM marketing_private.marketing_topics_privacy_backup WHERE id='mt_r302_private'`);
  const r302ConflictTpl = await one(`SELECT id, body_md, visibility, owner_id, backup_reason, kept_topic_id FROM marketing_private.marketing_templates_privacy_backup WHERE id='ml_r302_tpl'`);
  const r302OldTplActive = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates WHERE id='ml_r302_tpl'`);
  const r302Idx = await one(`SELECT to_regclass('marketing_private.marketing_topics_platform_item_owner_uidx') AS idx,
    (SELECT count(*)::int FROM marketing_private.marketing_topics WHERE platform='douyin' AND platform_item_id='r3-02-recollect-item') AS active_rows`);
  const r302BackupGrants = await one(`SELECT count(*)::int AS n FROM unnest(ARRAY['anon','authenticated','service_role','marketing_bff']) r(role)
    WHERE has_table_privilege(r.role, 'marketing_private.marketing_topics_privacy_backup', 'SELECT')
       OR has_table_privilege(r.role, 'marketing_private.marketing_templates_privacy_backup', 'SELECT')`);
  const r302BackupRls = await sql(`SELECT c.relname, c.relrowsecurity, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid) AS policies
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='marketing_private'
      AND c.relname IN ('marketing_topics_privacy_backup','marketing_templates_privacy_backup') ORDER BY 1`);
  check('r3_02_reapply_keeps_active_recollection_and_archives_old_backup', r302ReapplyError === null
    && r302ActiveRecollected?.id === 'mt_r302_recollected' && r302ActiveRecollected?.visibility === 'private'
    && r302ActiveRecollected?.owner_id === 'u_r302' && r302ActiveRecollected?.shared_at === null
    && r302OldActive?.n === 0 && r302OldTplActive?.n === 0
    && r302ConflictTopic?.backup_reason === 'restore_conflict_kept_active' && r302ConflictTopic?.kept_topic_id === 'mt_r302_recollected'
    && r302ConflictTopic?.owner_id === 'u_r302' && r302ConflictTopic?.visibility === 'private' && r302ConflictTopic?.title === 'R3-02 回滚前私有收藏'
    && r302ConflictTpl?.backup_reason === 'restore_conflict_archived_template' && r302ConflictTpl?.kept_topic_id === 'mt_r302_recollected'
    && r302ConflictTpl?.body_md === 'R3-02 旧私有正文' && r302ConflictTpl?.visibility === 'private' && r302ConflictTpl?.owner_id === 'u_r302'
    && r302Idx?.idx !== null && r302Idx?.active_rows === 1
    && r302BackupGrants?.n === 0 && r302BackupRls.length === 2 && r302BackupRls.every((row) => row.relrowsecurity === true && row.policies === 0),
    JSON.stringify({ r302ReapplyError: r302ReapplyError?.message, r302ActiveRecollected, r302OldActive, r302ConflictTopic, r302ConflictTpl, r302OldTplActive, r302Idx, r302BackupGrants, r302BackupRls }));

  /* ============================== R4-01 无冲突私有模板回滚重迁恢复活跃（仅真实冲突备份选题关联模板才归档） ============================== */
  await db.exec(`
    INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by)
    VALUES
      ('ml_r401_nonexistent', 'R4-01 私有模板·无对应选题', 'douyin', '口播', 'general', 'active', '{"hook":"R4-01 无冲突"}'::jsonb, 'R4-01 私有正文·不存在选题', 'topic:nonexistent_r401_1', 'private', 'demo_marketing', '市场部示例'),
      ('ml_r401_empty', 'R4-01 私有模板·空来源', 'douyin', '口播', 'general', 'active', '{}'::jsonb, 'R4-01 私有正文·空来源', '', 'private', 'demo_marketing', '市场部示例'),
      ('ml_r401_custom', 'R4-01 私有模板·自定义来源', 'douyin', '口播', 'huiji', 'active', '{}'::jsonb, 'R4-01 私有正文·自定义来源', 'manual:custom-asset', 'private', 'demo_marketing', '市场部示例')
    ON CONFLICT (id) DO NOTHING;
  `);
  const r401Snapshot = async () => JSON.stringify(await sql(`SELECT to_jsonb(t) - 'seq' AS doc FROM marketing_private.marketing_templates t
    WHERE t.id IN ('ml_r401_nonexistent','ml_r401_empty','ml_r401_custom') ORDER BY t.id`));
  const r401Before = await r401Snapshot();
  await db.exec(privacyRollbackSql);
  const r401Archived = await sql(`SELECT id, backup_reason, visibility, owner_id FROM marketing_private.marketing_templates_privacy_backup
    WHERE id IN ('ml_r401_nonexistent','ml_r401_empty','ml_r401_custom') ORDER BY id`);
  const r401ActiveAfterRollback = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates
    WHERE id IN ('ml_r401_nonexistent','ml_r401_empty','ml_r401_custom')`);
  let r401ReapplyError = null;
  try { await db.exec(privacyMigrationSql); } catch (error) { r401ReapplyError = error; }
  const r401After = await r401Snapshot();
  const r401LeftBackup = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates_privacy_backup
    WHERE id IN ('ml_r401_nonexistent','ml_r401_empty','ml_r401_custom')`);
  check('r4_01_rollback_archives_private_templates_then_reapply_restores_active',
    r401Archived.length === 3
    && r401Archived.every((row) => row.backup_reason === 'private_template' && row.visibility === 'private' && row.owner_id === 'demo_marketing')
    && r401ActiveAfterRollback?.n === 0 && r401ReapplyError === null && r401After === r401Before && r401LeftBackup?.n === 0,
    JSON.stringify({ r401ReapplyError: r401ReapplyError?.message, r401Archived, r401ActiveAfterRollback, r401LeftBackup, same: r401After === r401Before }));
  const r401Srv = await startServer();
  try {
    const owner = await loginClient(r401Srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const manager = await loginClient(r401Srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const ownerBoot = await owner.request('/api/marketing/bootstrap');
    const managerBoot = await manager.request('/api/marketing/bootstrap');
    const ownerIds = (ownerBoot.body.data.templates || []).map((item) => item.id);
    const managerIds = (managerBoot.body.data.templates || []).map((item) => item.id);
    const r401Ids = ['ml_r401_nonexistent', 'ml_r401_empty', 'ml_r401_custom'];
    check('r4_01_restored_private_templates_visible_to_owner_only',
      ownerBoot.status === 200 && managerBoot.status === 200
      && r401Ids.every((id) => ownerIds.includes(id))
      && r401Ids.every((id) => !managerIds.includes(id))
      && r401Ids.every((id) => !managerBoot.text.includes(id) && !managerBoot.text.includes(`R4-01 私有模板`))
      && (ownerBoot.body.data.templates || []).filter((item) => r401Ids.includes(item.id))
        .every((item) => item.visibility === 'private' && item.owner_id === 'demo_marketing'),
      JSON.stringify({ ownerVisible: r401Ids.filter((id) => ownerIds.includes(id)), managerVisible: r401Ids.filter((id) => managerIds.includes(id)) }));
  } finally { await r401Srv.close(); }

  /* ============================== R4-03 团队 AI 拆解参考池严守团队边界：私有手写模板标题/ID/正文零泄露 ============================== */
  await db.exec(`
    INSERT INTO marketing_private.marketing_templates (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
    VALUES ('ml_r403_private_manual', 'R4-03 私有手写参考标题·仅本人可见', 'douyin', '分镜', 'huiji', 'active',
      '{"hook":"R4-03 私有结构哨兵"}'::jsonb, 'R4-03 私有手写正文哨兵', 'topic:r403-nonexistent-topic', 'private', 'demo_marketing')
    ON CONFLICT (id) DO NOTHING;
  `);
  const r403Srv = await startServer();
  try {
    const owner = await loginClient(r403Srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(r403Srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const created = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R4-03 PGlite 团队选题拆解', source_type: 'manual', platform: 'douyin', business_line: 'huiji'
    } });
    const topicId = created.body?.data?.topic?.id;
    const breakdown = topicId
      ? await owner.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: { fallback: true } })
      : null;
    const tpl = breakdown?.body?.data?.template;
    const peerBoot = await peer.request('/api/marketing/bootstrap');
    const peerTpl = (peerBoot.body.data.templates || []).find((item) => item.id === tpl?.id);
    const forbidden = ['ml_r403_private_manual', 'R4-03 私有手写参考标题·仅本人可见', 'R4-03 私有手写正文哨兵'];
    const peerText = JSON.stringify(peerTpl || {});
    const referencedRow = tpl?.structure?.meta?.referenceTemplateId
      ? await one(`SELECT id, visibility, owner_id FROM marketing_private.marketing_templates WHERE id = $1`, [tpl.structure.meta.referenceTemplateId])
      : null;
    check('r4_03_pglite_team_breakdown_excludes_private_reference',
      created.status === 200 && breakdown?.status === 200 && tpl && tpl.visibility === 'team'
      && referencedRow?.visibility === 'team'
      && peerTpl && peerTpl.structure?.meta?.referenceTemplateId !== 'ml_r403_private_manual'
      && forbidden.every((value) => !String(peerTpl?.body_md || '').includes(value)
        && !JSON.stringify(peerTpl?.structure || {}).includes(value) && !peerText.includes(value) && !peerBoot.text.includes(value)),
      JSON.stringify({ created: created.status, breakdown: breakdown?.status, referenceTemplateId: tpl?.structure?.meta?.referenceTemplateId, peerFound: Boolean(peerTpl) }));
  } finally { await r403Srv.close(); }

  /* ============================== R3-01 PGlite 真实 SQL 并发重叠 AI 拆解：撤回后同事 403 且无正文，归属人 200 私有 ============================== */
  {
    let gateSignal;
    let gateRelease;
    const gatewayArrived = new Promise((resolve) => { gateSignal = resolve; });
    const gateway = new Promise((resolve) => { gateRelease = resolve; });
    let aiCalls = 0;
    const r301Bridge = { async generate() {
      aiCalls += 1;
      gateSignal();
      await gateway;
      return { result: { hook3s: ['R3-01 合成开场'], structure: ['R3-01 合成结构'], douyinScript: { oralScript: 'R3-01 合成口播' } } };
    } };
    const r301Srv = await startServer(r301Bridge);
    try {
      const owner = await loginClient(r301Srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const peer = await loginClient(r301Srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
      const created = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R3-01 PGlite 重叠撤回', source_type: 'collection', platform: 'douyin',
        platform_item_id: 'r3-01-pglite-overlap', source_url: 'https://example.com/r3/01/pglite', business_line: 'general'
      } });
      const topicId = created.body?.data?.topic?.id;
      const shared = topicId ? await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: true } }) : null;
      const path = `/api/marketing/topics/${topicId}/ai-breakdown`;
      const beforePeerRpc = rpcCalls;
      const ownerPending = owner.request(path, { method: 'POST', body: { fallback: true, manualTranscript: 'R3-01 PGlite 重叠文本' } });
      await Promise.race([gatewayArrived, new Promise((_, reject) => setTimeout(() => reject(new Error('R3-01 bridge not reached')), 4000))]);
      const peerPending = peer.request(path, { method: 'POST', body: { fallback: true, manualTranscript: 'R3-01 PGlite 重叠文本' } });
      for (let i = 0; i < 200 && rpcCalls === beforePeerRpc; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 60));
      const aiCallsBeforeRevoke = aiCalls;
      const unshare = await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: false } });
      gateRelease();
      const [ownerRes, peerRes] = await Promise.all([ownerPending, peerPending]);
      const tplRows = await sql(`SELECT id, visibility, owner_id, body_md FROM marketing_private.marketing_templates WHERE source_asset=$1`, [`topic:${topicId}`]);
      check('r3_01_pglite_overlap_revoke_peer_403_no_body_owner_200_private', created.status === 200 && shared?.status === 200
        && aiCallsBeforeRevoke === 1 && unshare.status === 200 && unshare.body?.data?.topic?.visibility === 'private'
        && ownerRes.status === 200 && ownerRes.body?.data?.template?.visibility === 'private'
        && ownerRes.body?.data?.template?.owner_id === 'demo_marketing' && String(ownerRes.body?.data?.template?.body_md || '').length > 0
        && peerRes.status === 403 && peerRes.body?.code === 'TOPIC_ACCESS_REVOKED' && peerRes.body?.data === undefined
        && !peerRes.text.includes('AI拆解·') && !peerRes.text.includes('body_md') && !peerRes.text.includes('hook3s')
        && tplRows.length === 1 && tplRows[0].visibility === 'private' && tplRows[0].owner_id === 'demo_marketing',
        JSON.stringify({ created: created.status, shared: shared?.status, aiCallsBeforeRevoke, unshare: unshare.status, owner: ownerRes.status, peer: peerRes.status, peerCode: peerRes.body?.code, tplRows: tplRows.map((r) => ({ id: r.id, visibility: r.visibility, owner_id: r.owner_id })) }));
    } finally {
      gateRelease();
      await r301Srv.close();
    }
  }

  /* ============================== R5-01 PGlite 旧版跨引用记录升级后：列表/复用/主动分享出口按读者权限零泄露 ============================== */
  {
    const r501Owner = 'demo_marketing';
    const r501Stamp = '2026-12-26T00:00:00.000Z';
    const r501RefTopicId = 'mt_r501_ref_topic';
    const r501RefId = 'ml_r501_private_ref';
    const r501RefTitle = 'R5-01 私有参考标题哨兵';
    const r501RefBody = 'R5-01 私有参考正文哨兵';
    const r501TeamTopicId = 'mt_r501_old_team_topic';
    const r501PrivateTopicId = 'mt_r501_old_private_topic';
    const r501TeamTplId = 'ml_r501_old_team_tpl';
    const r501PrivateTplId = 'ml_r501_old_private_tpl';
    const r501Body = (title) => [
      `# AI 拆解 · ${title}`, '',
      '> 生成方式：AI 生成（old） ｜ 生成人：市场部示例 ｜ 时间：2026-12-26T00:00:00.000Z',
      `> 参考模板：${r501RefTitle}`, '',
      '## 抖音口播与分镜脚本', '', '### 标题', '旧版生成标题', ''
    ].join('\n');
    const r501Structure = (topicId, topicTitle) => ({
      breakdown: { hook3s: ['旧版生成钩子'], structure: ['旧版生成结构'] },
      script: { title: '旧版生成标题', oralScript: '旧版生成口播', storyboard: [], cta: '' },
      meta: {
        mode: 'ai', degraded: false, provider: 'old', model: 'old', topicId, topicTitle, targetBusinessLine: 'general', sourceKey: 'old',
        referenceTemplateId: r501RefId, referenceTemplateName: r501RefTitle,
        generatedAt: r501Stamp, generatedBy: 'demo_marketing', generatedByName: '市场部示例'
      }
    });
    await sql(`INSERT INTO marketing_private.marketing_topics
      (id, title, source_type, platform, platform_item_id, source_url, owner_id, visibility, captured_by, captured_by_name,
       created_by, created_by_name, shared_by, shared_at, business_line, status, captured_at, created_at, updated_at)
      VALUES
      ($1, 'R5-01 私有参考关联选题', 'collection', 'douyin', 'r5-01-ref-item', 'https://example.com/r5/01/ref', $2, 'private', $2, '市场部示例', $2, '市场部示例', '', NULL, 'general', 'idea', $3::timestamptz, $3::timestamptz, $3::timestamptz),
      ($4, 'R5-01 旧团队选题', 'manual', 'douyin', '', '', $2, 'team', $2, '市场部示例', $2, '市场部示例', $2, $3::timestamptz, 'general', 'idea', $3::timestamptz, $3::timestamptz, $3::timestamptz),
      ($5, 'R5-01 旧私有选题', 'collection', 'douyin', 'r5-01-old-private-item', 'https://example.com/r5/01/old-private', $2, 'private', $2, '市场部示例', $2, '市场部示例', '', NULL, 'general', 'idea', $3::timestamptz, $3::timestamptz, $3::timestamptz)`,
    [r501RefTopicId, r501Owner, r501Stamp, r501TeamTopicId, r501PrivateTopicId]);
    await sql(`INSERT INTO marketing_private.marketing_templates
      (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by, updated_at, created_at)
      VALUES
      ($1, $2, 'douyin', '分镜', 'general', 'active', $3::jsonb, $4, $5, 'private', $6, '市场部示例', $7::timestamptz, $7::timestamptz),
      ($8, $9, 'douyin', '分镜', 'general', 'active', $10::jsonb, $11, $12, 'team', $6, '市场部示例', $7::timestamptz, $7::timestamptz),
      ($13, $14, 'douyin', '分镜', 'general', 'active', $15::jsonb, $16, $17, 'private', $6, '市场部示例', $7::timestamptz, $7::timestamptz)`,
    [
      r501RefId, r501RefTitle, JSON.stringify({ hook: 'R5-01 私有结构哨兵' }), r501RefBody, `topic:${r501RefTopicId}`, r501Owner, r501Stamp,
      r501TeamTplId, 'AI拆解·R5-01 旧团队记录', JSON.stringify(r501Structure(r501TeamTopicId, 'R5-01 旧团队选题')), r501Body('R5-01 旧团队选题'), `topic:${r501TeamTopicId}`,
      r501PrivateTplId, 'AI拆解·R5-01 旧私有记录', JSON.stringify(r501Structure(r501PrivateTopicId, 'R5-01 旧私有选题')), r501Body('R5-01 旧私有选题'), `topic:${r501PrivateTopicId}`
    ]);
    // 模拟旧版（R4）已写入记录后升级到当前迁移版本
    await db.exec(privacyMigrationSql);
    const r501Markers = [r501RefId, r501RefTitle, r501RefBody];
    const r501NoMarkers = (surfaces, label) => {
      for (const surface of surfaces) {
        for (const marker of r501Markers) assert.equal(String(surface).includes(marker), false, `${label} 不得出现私有参考标记 ${marker}`);
      }
    };
    const r501Clean = (tpl, label) => {
      assert.ok(tpl, `${label} 模板应存在`);
      assert.equal('referenceTemplateId' in tpl.structure.meta, false, `${label} 应剥离 referenceTemplateId`);
      assert.equal('referenceTemplateName' in tpl.structure.meta, false, `${label} 应剥离 referenceTemplateName`);
      assert.equal(String(tpl.body_md || '').includes('参考模板：'), false, `${label} 应清洗正文参考标注`);
    };
    const r501Srv = await startServer();
    try {
      const owner = await loginClient(r501Srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const peer = await loginClient(r501Srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
      // 出口 1：列表 / bootstrap
      const peerList = await peer.request('/api/marketing/templates');
      const peerBoot = await peer.request('/api/marketing/bootstrap');
      assert.equal(peerList.status, 200, peerList.text.slice(0, 200));
      const peerOldTeam = (peerList.body.data.items || []).find((item) => item.id === r501TeamTplId);
      r501Clean(peerOldTeam, '同事列表旧团队记录');
      assert.equal(peerOldTeam.visibility, 'team');
      r501NoMarkers([peerList.text, peerBoot.text], '同事列表/bootstrap');
      const ownerList = await owner.request('/api/marketing/templates');
      const ownerOldTeam = (ownerList.body.data.items || []).find((item) => item.id === r501TeamTplId);
      assert.equal(ownerOldTeam.structure.meta.referenceTemplateId, r501RefId, '归属人仍可查看私有参考元数据');
      assert.equal(ownerOldTeam.structure.meta.referenceTemplateName, r501RefTitle);
      assert.equal(ownerOldTeam.body_md.includes(`> 参考模板：${r501RefTitle}`), true);
      // 出口 2：复用已有拆解
      const peerReuse = await peer.request(`/api/marketing/topics/${r501TeamTopicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(peerReuse.status, 200, peerReuse.text.slice(0, 200));
      r501Clean(peerReuse.body.data.template, '同事复用旧团队记录');
      r501NoMarkers([peerReuse.text], '同事复用旧团队记录');
      const ownerReuse = await owner.request(`/api/marketing/topics/${r501TeamTopicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(ownerReuse.status, 200, ownerReuse.text.slice(0, 200));
      assert.equal(ownerReuse.body.data.template.structure.meta.referenceTemplateId, r501RefId, '归属人复用仍可看到私有参考元数据');
      // 出口 3：主动分享持久化清洗 + 分享后同事读取
      const shared = await owner.request(`/api/marketing/topics/${r501PrivateTopicId}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(shared.status, 200, shared.text.slice(0, 200));
      const persisted = await one(`SELECT visibility, structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [r501PrivateTplId]);
      assert.equal(persisted.visibility, 'team');
      r501Clean(persisted, '主动分享后持久化记录');
      r501NoMarkers([JSON.stringify(persisted)], '主动分享后持久化记录');
      const peerAfterShare = await peer.request('/api/marketing/templates');
      const peerBootAfter = await peer.request('/api/marketing/bootstrap');
      const peerSharedTpl = (peerAfterShare.body.data.items || []).find((item) => item.id === r501PrivateTplId);
      r501Clean(peerSharedTpl, '分享后同事列表旧私有记录');
      assert.equal(peerSharedTpl.visibility, 'team');
      r501NoMarkers([peerAfterShare.text, peerBootAfter.text], '分享后同事列表/bootstrap');
      const peerSharedReuse = await peer.request(`/api/marketing/topics/${r501PrivateTopicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(peerSharedReuse.status, 200, peerSharedReuse.text.slice(0, 200));
      r501Clean(peerSharedReuse.body.data.template, '分享后同事复用旧私有记录');
      r501NoMarkers([peerSharedReuse.text], '分享后同事复用旧私有记录');
      check('r5_01_pglite_legacy_records_list_reuse_share_zero_private_reference',
        true, JSON.stringify({ peerListHasTeam: Boolean(peerOldTeam), peerReuse: peerReuse.status, sharePersistedTeam: persisted.visibility, peerSharedReuse: peerSharedReuse.status }));
    } finally {
      await r501Srv.close();
    }
  }

  /* ============================== R5-03 PGlite 生成期间参考选题被撤回：正常/降级/SQL 写入边界零私有参考泄露 ============================== */
  {
    const r503MakeGate = () => {
      let signal;
      let release;
      const arrived = new Promise((resolve) => { signal = resolve; });
      const promise = new Promise((resolve) => { release = resolve; });
      return { arrived, signal, release, promise };
    };
    const r503CreateRef = async (owner, suffix, title, body) => {
      const topicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: `R5-03 PGlite 参考选题 ${suffix}`, source_type: 'collection', platform: 'douyin',
        platform_item_id: `r5-03-pglite-ref-${suffix}`, source_url: `https://example.com/r5/03/pglite/${suffix}`, business_line: 'general'
      } });
      assert.equal(topicRes.status, 200, topicRes.text.slice(0, 200));
      const refTopicId = topicRes.body.data.topic.id;
      const shared = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(shared.status, 200, shared.text.slice(0, 200));
      const tplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
        name: title, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        source_asset: `topic:${refTopicId}`, body_md: body, structure: { hook: `R5-03 ${suffix} 参考结构` }
      } });
      assert.equal(tplRes.status, 200, tplRes.text.slice(0, 200));
      return { refTopicId, refTemplate: tplRes.body.data.template };
    };
    // 仅保留本轮受控参考模板为活跃团队模板，确保确定性选中该参考
    await db.exec(`UPDATE marketing_private.marketing_templates SET status = 'archived' WHERE visibility = 'team'`);
    const r503CheckClean = (template, refId, refTitle, refBody, label) => {
      assert.ok(template, `${label} 模板应存在`);
      assert.equal(template.visibility, 'team', `${label} 应为团队可见`);
      const structure = template.structure && typeof template.structure === 'object' ? template.structure : {};
      const meta = structure.meta && typeof structure.meta === 'object' ? structure.meta : {};
      assert.equal('referenceTemplateId' in meta, false, `${label} 应移除 referenceTemplateId`);
      assert.equal('referenceTemplateName' in meta, false, `${label} 应移除 referenceTemplateName`);
      assert.equal(String(template.body_md || '').includes(refTitle), false, `${label} body_md 不得含私有参考标题`);
      assert.equal(String(template.body_md || '').includes('参考模板'), false, `${label} body_md 不得含参考模板标注行`);
      for (const marker of [refId, refTitle, refBody]) {
        assert.equal(JSON.stringify(structure).includes(marker), false, `${label} structure 不得含 ${marker}`);
      }
    };
    // 路径 A：真实 AI 生成暂停期间撤回参考选题；路径 B：AI 失败降级期间撤回参考选题
    for (const scenario of [
      { suffix: 'normal', degraded: false, title: 'R5-03 PGlite 私有参考标题·正常路径', body: 'R5-03 PGlite 私有参考正文·正常路径', result: { hook3s: ['R5-03 正常钩子'], structure: ['R5-03 正常结构'], douyinScript: { oralScript: 'R5-03 PGlite 正常口播稿' } } },
      { suffix: 'fallback', degraded: true, title: 'R5-03 PGlite 私有参考标题·降级路径', body: 'R5-03 PGlite 私有参考正文·降级路径', result: null }
    ]) {
      const gate = r503MakeGate();
      const bridge = { async generate() { gate.signal(); await gate.promise; if (scenario.degraded) throw new Error('R5-03 synthetic upstream down'); return { result: scenario.result }; } };
      const srv = await startServer(bridge);
      try {
        const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
        const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
        const { refTopicId, refTemplate } = await r503CreateRef(owner, scenario.suffix, scenario.title, scenario.body);
        const refId = refTemplate.id;
        assert.equal(refTemplate.visibility, 'team');
        const peerBefore = await peer.request('/api/marketing/templates');
        assert.equal((peerBefore.body.data.items || []).some((item) => item.id === refId), true, '撤回前参考模板应对同事可见');
        const targetRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
          title: `R5-03 PGlite 目标选题 ${scenario.suffix}`, source_type: 'manual', platform: 'douyin', business_line: 'general'
        } });
        assert.equal(targetRes.status, 200, targetRes.text.slice(0, 200));
        const targetTopicId = targetRes.body.data.topic.id;
        const pending = owner.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, {
          method: 'POST', body: { manualTranscript: `R5-03 PGlite ${scenario.suffix} 口播文本`, ...(scenario.degraded ? { fallback: true } : {}) }
        });
        await Promise.race([gate.arrived, new Promise((_, reject) => setTimeout(() => reject(new Error('R5-03 PGlite bridge not reached')), 4000))]);
        const retract = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: false } });
        assert.equal(retract.status, 200, retract.text.slice(0, 200));
        assert.equal(retract.body.data.topic.visibility, 'private');
        const refTemplateRow = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id = $1`, [refId]);
        const refTopicRow = await one(`SELECT visibility FROM marketing_private.marketing_topics WHERE id = $1`, [refTopicId]);
        assert.equal(refTemplateRow.visibility, 'private');
        assert.equal(refTopicRow.visibility, 'private');
        assert.equal((await peer.request('/api/marketing/templates')).body.data.items.some((item) => item.id === refId), false, '撤回后参考模板应从同事列表消失');
        gate.release();
        const res = await pending;
        assert.equal(res.status, 200, res.text.slice(0, 240));
        if (scenario.degraded) assert.equal(res.body.data.degraded, true, '降级路径应标注 degraded');
        const savedTpl = res.body.data.template;
        const dbRow = await one(`SELECT visibility, structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [savedTpl.id]);
        r503CheckClean(savedTpl, refId, scenario.title, scenario.body, `R5-03 ${scenario.suffix} 响应`);
        r503CheckClean(dbRow, refId, scenario.title, scenario.body, `R5-03 ${scenario.suffix} 落库`);
        assert.equal(dbRow.structure.meta.topicId, targetTopicId, '非参考元数据保持完整');
        for (const surface of [res.text, JSON.stringify(savedTpl.structure), String(savedTpl.body_md || '')]) {
          for (const marker of [refId, scenario.title, scenario.body]) {
            assert.equal(String(surface).includes(marker), false, `R5-03 ${scenario.suffix} 响应泄露 ${marker}`);
          }
        }
        const peerList = await peer.request('/api/marketing/templates');
        const peerBoot = await peer.request('/api/marketing/bootstrap');
        const peerReuse = await peer.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
        assert.equal(peerReuse.status, 200, peerReuse.text.slice(0, 200));
        for (const surface of [peerList.text, peerBoot.text, peerReuse.text]) {
          for (const marker of [refId, scenario.title, scenario.body]) {
            assert.equal(String(surface).includes(marker), false, `R5-03 ${scenario.suffix} 同事读取泄露 ${marker}`);
          }
        }
        const peerTpl = (peerList.body.data.items || []).find((item) => item.id === savedTpl.id);
        r503CheckClean(peerTpl, refId, scenario.title, scenario.body, `R5-03 ${scenario.suffix} 同事列表`);
        r503CheckClean(peerReuse.body.data.template, refId, scenario.title, scenario.body, `R5-03 ${scenario.suffix} 同事复用`);
      } finally {
        gate.release();
        await srv.close();
      }
    }
    check('r5_03_pglite_normal_and_fallback_retract_strip_private_reference', true, 'normal + fallback 两条路径落库与同事读取均零泄露');

    // SQL RPC 写入边界直接校验：参考模板仍 team 但关联选题私有 → 剥离；两者均 team → 保留
    await sql(`INSERT INTO marketing_private.marketing_topics
      (id, title, source_type, platform, platform_item_id, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, business_line, status)
      VALUES
      ('mt_r503_sql_ref_topic', 'R5-03 SQL 参考选题', 'manual', 'douyin', '', 'demo_marketing', 'team', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', 'general', 'idea'),
      ('mt_r503_sql_target', 'R5-03 SQL 目标选题', 'manual', 'douyin', '', 'demo_marketing', 'team', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', 'general', 'idea')`);
    await sql(`INSERT INTO marketing_private.marketing_templates
      (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
      VALUES ('ml_r503_sql_ref', 'R5-03 SQL 参考标题', 'douyin', '分镜', 'general', 'active', '{}'::jsonb, 'R5-03 SQL 参考正文', 'topic:mt_r503_sql_ref_topic', 'team', 'demo_marketing')`);
    const r503SqlDoc = {
      name: 'AI拆解·R5-03 SQL 写入', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
      structure: { breakdown: { hook3s: ['SQL 钩子'] }, meta: { referenceTemplateId: 'ml_r503_sql_ref', referenceTemplateName: 'R5-03 SQL 参考标题', topicId: 'mt_r503_sql_target' } },
      body_md: '# AI 拆解 · SQL\n\n> 生成方式：AI 生成（x） ｜ 生成人：u ｜ 时间：t\n> 参考模板：R5-03 SQL 参考标题\n\n## 正文',
      source_asset: 'topic:mt_r503_sql_target', updated_by: 'demo_marketing', updated_at: new Date(NOW_MS).toISOString()
    };
    const r503Actor = JSON.stringify({ id: 'demo_marketing', role: 'marketing' });
    const r503Kept = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
      'mt_r503_sql_target', 'ml_ai_r503_sql_a', JSON.stringify(r503SqlDoc), r503Actor
    ]));
    await sql(`UPDATE marketing_private.marketing_topics SET visibility = 'private' WHERE id = 'mt_r503_sql_ref_topic'`);
    const r503Stripped = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
      'mt_r503_sql_target', 'ml_ai_r503_sql_a', JSON.stringify(r503SqlDoc), r503Actor
    ]));
    const r503StrippedRow = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, ['ml_ai_r503_sql_a']);
    check('r5_03_pglite_sql_save_breakdown_strips_retracted_linked_topic_reference',
      r503Kept.r?.template?.structure?.meta?.referenceTemplateId === 'ml_r503_sql_ref'
      && r503Kept.r?.template?.body_md?.includes('> 参考模板：R5-03 SQL 参考标题')
      && r503Stripped.r?.template?.structure?.meta
      && !('referenceTemplateId' in r503Stripped.r.template.structure.meta)
      && !('referenceTemplateName' in r503Stripped.r.template.structure.meta)
      && r503Stripped.r.template.structure.meta.topicId === 'mt_r503_sql_target'
      && !String(r503Stripped.r.template.body_md).includes('R5-03 SQL 参考标题')
      && !String(r503Stripped.r.template.body_md).includes('参考模板')
      && r503StrippedRow?.structure?.meta
      && !('referenceTemplateId' in r503StrippedRow.structure.meta)
      && !('referenceTemplateName' in r503StrippedRow.structure.meta)
      && !String(r503StrippedRow.body_md).includes('R5-03 SQL 参考标题')
      && !String(r503StrippedRow.body_md).includes('参考模板'),
      JSON.stringify({ keptRef: r503Kept.r?.template?.structure?.meta?.referenceTemplateId, strippedMeta: r503Stripped.r?.template?.structure?.meta }));
  }

  /* ============================== R5-02 PGlite 连续两次及以上回滚重迁：冲突选题模板归档分类一致 + R4-01 三条无冲突仍恢复 ============================== */
  {
    const r502Owner = 'u_r502';
    const r502Recollect = (id, url) => withRole('marketing_bff', () => one(`SELECT public.marketing_create('topics', $1::jsonb) AS r`, [JSON.stringify({
      id, title: `R5-02 回滚期重收藏 ${id}`, source_type: 'collection', platform: 'douyin',
      platform_item_id: 'r5-02-item', created_by: r502Owner, created_by_name: '旧归属人',
      captured_by: r502Owner, captured_by_name: '旧归属人', source_url: url, business_line: 'general', status: 'idea'
    })]));
    const r502TopicState = () => one(`SELECT
      (SELECT count(*)::int FROM marketing_private.marketing_topics WHERE platform = 'douyin' AND platform_item_id = 'r5-02-item') AS active_topics,
      (SELECT count(*)::int FROM marketing_private.marketing_topics WHERE platform = 'douyin' AND platform_item_id = 'r5-02-item' AND visibility = 'private' AND owner_id = $1) AS active_private_owner,
      (SELECT count(*)::int FROM marketing_private.marketing_templates WHERE id = 'ml_r502_tpl') AS active_template,
      (SELECT count(*)::int FROM marketing_private.marketing_templates WHERE source_asset = 'topic:mt_r502_private') AS active_orphan,
      (SELECT count(*)::int FROM marketing_private.marketing_templates_privacy_backup WHERE id = 'ml_r502_tpl' AND backup_reason = 'restore_conflict_archived_template') AS archived_template`, [r502Owner]);
    const r502BackupTopic = (id) => one(`SELECT id, backup_reason, kept_topic_id, visibility, owner_id FROM marketing_private.marketing_topics_privacy_backup WHERE id = $1 ORDER BY backup_seq DESC LIMIT 1`, [id]);
    const r502BackupTemplate = () => one(`SELECT id, backup_reason, kept_topic_id, visibility, owner_id, body_md, source_asset FROM marketing_private.marketing_templates_privacy_backup WHERE id = 'ml_r502_tpl' ORDER BY backup_seq DESC LIMIT 1`);

    await db.exec(`DELETE FROM marketing_private.marketing_topics_privacy_backup WHERE id LIKE 'mt_r502_%'; DELETE FROM marketing_private.marketing_templates_privacy_backup WHERE id = 'ml_r502_tpl';`);
    await sql(`INSERT INTO marketing_private.marketing_topics
      (id, title, source_type, platform, platform_item_id, source_url, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, shared_by, shared_at, business_line, status)
      VALUES ('mt_r502_private', 'R5-02 连续回滚私有收藏', 'collection', 'douyin', 'r5-02-item', 'https://example.com/r5/02/old', $1, 'private', $1, '旧归属人', $1, '旧归属人', '', NULL, 'general', 'idea')`, [r502Owner]);
    await sql(`INSERT INTO marketing_private.marketing_templates
      (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id)
      VALUES ('ml_r502_tpl', 'AI拆解·R5-02 旧私有模板', 'douyin', '分镜', 'general', 'active', '{"hook3s":["R5-02 旧私有钩子"]}'::jsonb, 'R5-02 旧私有正文', 'topic:mt_r502_private', 'private', $1)`, [r502Owner]);
    const r401BeforeR502 = await r401Snapshot();

    // 第一次回滚 → 同归属人重收藏 → 重迁：旧选题冲突归档，模板归档并指向保留的活跃选题
    await db.exec(privacyRollbackSql);
    const r502Cycle1Recollect = await r502Recollect('mt_r502_recollected_1', 'https://example.com/r5/02/new1');
    let r502Cycle1Error = null;
    try { await db.exec(privacyMigrationSql); } catch (error) { r502Cycle1Error = error; }
    const r502C1Topic = await r502BackupTopic('mt_r502_private');
    const r502C1Tpl = await r502BackupTemplate();
    const r502C1State = await r502TopicState();
    check('r5_02_pglite_first_rollback_recollect_reapply_archives_template',
      r502Cycle1Recollect.r?.id === 'mt_r502_recollected_1' && r502Cycle1Error === null
      && r502C1Topic?.backup_reason === 'restore_conflict_kept_active' && r502C1Topic?.kept_topic_id === 'mt_r502_recollected_1'
      && r502C1Tpl?.backup_reason === 'restore_conflict_archived_template' && r502C1Tpl?.kept_topic_id === 'mt_r502_recollected_1'
      && r502C1Tpl?.visibility === 'private' && r502C1Tpl?.owner_id === r502Owner && r502C1Tpl?.body_md === 'R5-02 旧私有正文'
      && r502C1State.active_topics === 1 && r502C1State.active_private_owner === 1
      && r502C1State.active_template === 0 && r502C1State.active_orphan === 0 && r502C1State.archived_template === 1,
      JSON.stringify({ r502Cycle1Error: r502Cycle1Error?.message, r502C1Topic, r502C1Tpl: r502C1Tpl && { ...r502C1Tpl, body_md: undefined }, r502C1State }));

    // 第二次回滚（无新收藏）→ 重迁：备份间业务键冲突（restore_conflict_superseded_backup），模板仍须归档留存且零活跃孤立模板
    await db.exec(privacyRollbackSql);
    let r502Cycle2Error = null;
    try { await db.exec(privacyMigrationSql); } catch (error) { r502Cycle2Error = error; }
    const r502C2State = await r502TopicState();
    const r502C2OldTopic = await r502BackupTopic('mt_r502_private');
    const r502C2Active = await sql(`SELECT id, visibility, owner_id FROM marketing_private.marketing_topics WHERE platform = 'douyin' AND platform_item_id = 'r5-02-item' ORDER BY id`);
    const r502C2Tpl = await r502BackupTemplate();
    const r502C2TplActive = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates WHERE id = 'ml_r502_tpl'`);
    const r502C2Orphan = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates WHERE source_asset = 'topic:mt_r502_private'`);
    check('r5_02_pglite_second_rollback_reapply_superseded_backup_keeps_template_archived',
      r502Cycle2Error === null
      && r502C2Active.length === 1 && r502C2Active[0].id === 'mt_r502_recollected_1'
      && r502C2Active[0].visibility === 'private' && r502C2Active[0].owner_id === r502Owner
      && r502C2OldTopic?.backup_reason === 'restore_conflict_superseded_backup' && r502C2OldTopic?.kept_topic_id === 'mt_r502_recollected_1'
      && r502C2Tpl?.backup_reason === 'restore_conflict_archived_template' && r502C2Tpl?.kept_topic_id === 'mt_r502_recollected_1'
      && r502C2Tpl?.visibility === 'private' && r502C2Tpl?.owner_id === r502Owner && r502C2Tpl?.body_md === 'R5-02 旧私有正文'
      && r502C2TplActive.n === 0 && r502C2Orphan.n === 0 && r502C2State.archived_template === 1
      && r502C2State.active_topics === 1 && r502C2State.active_private_owner === 1,
      JSON.stringify({ r502Cycle2Error: r502Cycle2Error?.message, r502C2Active, r502C2OldTopic, r502C2Tpl: r502C2Tpl && { ...r502C2Tpl, body_md: undefined }, r502C2TplActive, r502C2Orphan, r502C2State }));

    // 第三次回滚 → 再次重收藏 → 重迁：再次回到真实活跃冲突分类，模板仍归档指向最新保留选题
    await db.exec(privacyRollbackSql);
    const r502Cycle3Recollect = await r502Recollect('mt_r502_recollected_2', 'https://example.com/r5/02/new2');
    let r502Cycle3Error = null;
    try { await db.exec(privacyMigrationSql); } catch (error) { r502Cycle3Error = error; }
    const r502C3State = await r502TopicState();
    const r502C3Active = await sql(`SELECT id, visibility, owner_id FROM marketing_private.marketing_topics WHERE platform = 'douyin' AND platform_item_id = 'r5-02-item' ORDER BY id`);
    const r502C3Tpl = await r502BackupTemplate();
    const r502C3TopicOld = await r502BackupTopic('mt_r502_private');
    const r502C3BackupSecurity = await one(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'marketing_private' AND c.relname IN ('marketing_topics_privacy_backup', 'marketing_templates_privacy_backup')
        AND c.relrowsecurity AND (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) = 0`);
    const r502C3Grants = await one(`SELECT count(*)::int AS n FROM unnest(ARRAY['anon','authenticated','service_role','marketing_bff']) r(role)
      WHERE has_table_privilege(r.role, 'marketing_private.marketing_topics_privacy_backup', 'SELECT')
         OR has_table_privilege(r.role, 'marketing_private.marketing_templates_privacy_backup', 'SELECT')`);
    const r401AfterR502 = await r401Snapshot();
    const r401ActiveCountR502 = await one(`SELECT count(*)::int AS n FROM marketing_private.marketing_templates
      WHERE id IN ('ml_r401_nonexistent','ml_r401_empty','ml_r401_custom')`);
    check('r5_02_pglite_repeated_rollback_recollect_reapply_consistent_and_r401_restored',
      r502Cycle3Recollect.r?.id === 'mt_r502_recollected_2' && r502Cycle3Error === null
      && r502C3Active.length === 1 && r502C3Active[0].id === 'mt_r502_recollected_2'
      && r502C3Active[0].visibility === 'private' && r502C3Active[0].owner_id === r502Owner
      && r502C3TopicOld?.backup_reason === 'restore_conflict_kept_active' && r502C3TopicOld?.kept_topic_id === 'mt_r502_recollected_2'
      && r502C3Tpl?.backup_reason === 'restore_conflict_archived_template' && r502C3Tpl?.kept_topic_id === 'mt_r502_recollected_2'
      && r502C3Tpl?.visibility === 'private' && r502C3Tpl?.owner_id === r502Owner && r502C3Tpl?.body_md === 'R5-02 旧私有正文'
      && r502C3State.active_template === 0 && r502C3State.active_orphan === 0 && r502C3State.archived_template === 1
      && r502C3State.active_topics === 1 && r502C3State.active_private_owner === 1
      && r502C3BackupSecurity.n === 2 && r502C3Grants.n === 0
      && r401AfterR502 === r401BeforeR502 && r401ActiveCountR502.n === 3,
      JSON.stringify({ r502Cycle3Error: r502Cycle3Error?.message, r502C3Active, r502C3TopicOld, r502C3Tpl: r502C3Tpl && { ...r502C3Tpl, body_md: undefined }, r502C3State, r502C3BackupSecurity, r502C3Grants, r401Same: r401AfterR502 === r401BeforeR502, r401ActiveCountR502 }));
  }

  /* ============================== R6-01 / R6-02 PGlite 模板写接口响应清洗 + 非归属编辑保留隐藏参考 ============================== */
  {
    const r6Server = await startServer();
    try {
      const owner = await loginClient(r6Server.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const peer = await loginClient(r6Server.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
      const admin = await loginClient(r6Server.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
      const r6RefTitle = 'R6-01 PGlite 私有参考标题哨兵';
      const r6RefBody = 'R6-01 PGlite 私有参考正文哨兵';
      const refTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R6-01 PGlite 参考选题', source_type: 'collection', platform: 'douyin',
        platform_item_id: 'r6-01-pglite-ref', source_url: 'https://example.com/r6/01/pglite/ref', business_line: 'huiji'
      } });
      assert.equal(refTopicRes.status, 200, refTopicRes.text.slice(0, 200));
      const refTopicId = refTopicRes.body.data.topic.id;
      const refShare = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(refShare.status, 200, refShare.text.slice(0, 200));
      const refTplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
        name: r6RefTitle, platform: 'douyin', format: '分镜', business_line: 'huiji', status: 'active',
        source_asset: `topic:${refTopicId}`, body_md: r6RefBody, structure: { hook: 'R6-01 PGlite 私有参考结构哨兵' }
      } });
      assert.equal(refTplRes.status, 200, refTplRes.text.slice(0, 200));
      const refTpl = refTplRes.body.data.template;
      const targetTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R6-01 PGlite 团队目标选题', source_type: 'manual', platform: 'douyin', business_line: 'huiji'
      } });
      assert.equal(targetTopicRes.status, 200, targetTopicRes.text.slice(0, 200));
      const targetTopicId = targetTopicRes.body.data.topic.id;
      const breakdown = await owner.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
      assert.equal(breakdown.status, 200, breakdown.text.slice(0, 240));
      const generated = breakdown.body.data.template;
      assert.equal(generated.visibility, 'team');
      assert.equal(generated.structure.meta.referenceTemplateId, refTpl.id, 'PGlite 团队拆解应引用当时团队可见的参考模板');
      assert.equal(generated.structure.meta.referenceTemplateName, r6RefTitle);
      assert.equal(String(generated.body_md).includes(`> 参考模板：${r6RefTitle}`), true);
      assert.equal(String(generated.body_md).includes(r6RefBody), false);
      const retract = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: false } });
      assert.equal(retract.status, 200, retract.text.slice(0, 200));
      assert.equal(retract.body.data.topic.visibility, 'private');
      const refRowAfterRetract = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id = $1`, [refTpl.id]);
      assert.equal(refRowAfterRetract?.visibility, 'private');
      const r6Markers = [refTpl.id, r6RefTitle, r6RefBody];
      const noMarkers = (value, label) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        for (const marker of r6Markers) assert.equal(text.includes(marker), false, `${label} 不得出现 ${marker}`);
      };
      const clean = (template, label) => {
        assert.ok(template, `${label} 模板应存在`);
        const meta = template.structure?.meta || {};
        assert.equal('referenceTemplateId' in meta, false, `${label} 不含 referenceTemplateId`);
        assert.equal('referenceTemplateName' in meta, false, `${label} 不含 referenceTemplateName`);
        assert.equal(String(template.body_md || '').includes('参考模板：'), false, `${label} 不含参考标注行`);
        assert.equal(String(template.body_md || '').includes(r6RefTitle), false, `${label} 不含私有参考标题`);
        noMarkers(template, label);
      };
      const dbRow = () => one(`SELECT name, structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [generated.id]);
      const peerView = async () => {
        const res = await peer.request('/api/marketing/templates');
        assert.equal(res.status, 200, res.text.slice(0, 160));
        noMarkers(res.text, '同事列表');
        return (res.body.data.items || []).find((item) => item.id === generated.id);
      };
      const authorizedView = async (client) => {
        const res = await client.request('/api/marketing/templates');
        assert.equal(res.status, 200, res.text.slice(0, 160));
        return (res.body.data.items || []).find((item) => item.id === generated.id);
      };

      // 撤回无关参考选题后、编辑前基线：落库与归属人/管理员完整保留，同事脱敏
      clean(await peerView(), '编辑前同事视图');
      const ownerBefore = await authorizedView(owner);
      const adminBefore = await authorizedView(admin);
      const dbBefore = await dbRow();
      check('r6_01_pglite_generated_team_breakdown_reference_retained_at_rest_after_retract',
        ownerBefore?.structure?.meta?.referenceTemplateId === refTpl.id
        && adminBefore?.structure?.meta?.referenceTemplateId === refTpl.id
        && String(ownerBefore?.body_md || '').includes(`> 参考模板：${r6RefTitle}`)
        && String(adminBefore?.body_md || '').includes(`> 参考模板：${r6RefTitle}`)
        && dbBefore?.structure?.meta?.referenceTemplateId === refTpl.id
        && String(dbBefore?.body_md || '').includes(`> 参考模板：${r6RefTitle}`),
        JSON.stringify({ ownerRef: ownerBefore?.structure?.meta?.referenceTemplateId, adminRef: adminBefore?.structure?.meta?.referenceTemplateId, dbRef: dbBefore?.structure?.meta?.referenceTemplateId }));

      // 场景 1：非归属同事只传 {name}
      const renameOnly = await peer.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, {
        method: 'PATCH', body: { name: 'AI拆解·R6 PGlite 仅更名' }
      });
      assert.equal(renameOnly.status, 200, renameOnly.text.slice(0, 240));
      clean(renameOnly.body.data.template, 'PATCH {name} 响应');
      noMarkers(renameOnly.text, 'PATCH {name} 响应');
      const ownerAfterRenameOnly = await authorizedView(owner);
      const adminAfterRenameOnly = await authorizedView(admin);
      const dbAfterRenameOnly = await dbRow();
      const peerAfterRenameOnly = await peerView();
      check('r6_01_pglite_patch_name_only_sanitized_response_and_owner_admin_retained',
        renameOnly.body.data.template.name === 'AI拆解·R6 PGlite 仅更名'
        && ownerAfterRenameOnly?.name === 'AI拆解·R6 PGlite 仅更名'
        && adminAfterRenameOnly?.name === 'AI拆解·R6 PGlite 仅更名'
        && peerAfterRenameOnly?.name === 'AI拆解·R6 PGlite 仅更名'
        && ownerAfterRenameOnly?.structure?.meta?.referenceTemplateId === refTpl.id
        && adminAfterRenameOnly?.structure?.meta?.referenceTemplateId === refTpl.id
        && String(ownerAfterRenameOnly?.body_md || '').includes(`> 参考模板：${r6RefTitle}`)
        && String(adminAfterRenameOnly?.body_md || '').includes(`> 参考模板：${r6RefTitle}`)
        && dbAfterRenameOnly?.structure?.meta?.referenceTemplateId === refTpl.id
        && dbAfterRenameOnly?.structure?.meta?.referenceTemplateName === r6RefTitle
        && String(dbAfterRenameOnly?.body_md || '').includes(`> 参考模板：${r6RefTitle}`),
        JSON.stringify({ responseName: renameOnly.body.data.template.name, dbRef: dbAfterRenameOnly?.structure?.meta?.referenceTemplateId, dbHasAnnotation: String(dbAfterRenameOnly?.body_md || '').includes(`> 参考模板：${r6RefTitle}`) }));

      // 场景 2：非归属同事提交完整脱敏表单（与 TemplateFormModal 一致）
      const peerForm = await peerView();
      assert.ok(peerForm);
      const formPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, { method: 'PATCH', body: {
        name: 'AI拆解·R6 PGlite 表单更名', platform: peerForm.platform, format: peerForm.format, business_line: peerForm.business_line,
        body_md: peerForm.body_md, source_asset: peerForm.source_asset, structure: peerForm.structure, status: peerForm.status
      } });
      assert.equal(formPatch.status, 200, formPatch.text.slice(0, 240));
      clean(formPatch.body.data.template, 'PATCH 完整脱敏表单响应');
      noMarkers(formPatch.text, 'PATCH 完整脱敏表单响应');
      const ownerAfterForm = await authorizedView(owner);
      const adminAfterForm = await authorizedView(admin);
      const dbAfterForm = await dbRow();
      const peerAfterForm = await peerView();
      check('r6_02_pglite_patch_full_sanitized_form_preserves_hidden_reference_for_owner_admin',
        formPatch.body.data.template.name === 'AI拆解·R6 PGlite 表单更名'
        && peerAfterForm?.name === 'AI拆解·R6 PGlite 表单更名'
        && ownerAfterForm?.structure?.meta?.referenceTemplateId === refTpl.id
        && adminAfterForm?.structure?.meta?.referenceTemplateId === refTpl.id
        && ownerAfterForm?.structure?.meta?.referenceTemplateName === r6RefTitle
        && adminAfterForm?.structure?.meta?.referenceTemplateName === r6RefTitle
        && String(ownerAfterForm?.body_md || '').includes(`> 参考模板：${r6RefTitle}`)
        && String(adminAfterForm?.body_md || '').includes(`> 参考模板：${r6RefTitle}`)
        && dbAfterForm?.structure?.meta?.referenceTemplateId === refTpl.id
        && dbAfterForm?.structure?.meta?.referenceTemplateName === r6RefTitle
        && dbAfterForm?.structure?.meta?.topicId === targetTopicId
        && String(dbAfterForm?.body_md || '').includes(`> 参考模板：${r6RefTitle}`),
        JSON.stringify({ peerRef: peerAfterForm?.structure?.meta?.referenceTemplateId, ownerRef: ownerAfterForm?.structure?.meta?.referenceTemplateId, adminRef: adminAfterForm?.structure?.meta?.referenceTemplateId, dbRef: dbAfterForm?.structure?.meta?.referenceTemplateId }));

      // 场景 3：非归属同事实质修改正文
      const peerFormBody = await peerView();
      const editedBody = `${peerFormBody.body_md}\n\n## R6-02 PGlite 同事实质改写正文`;
      const bodyEdit = await peer.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, { method: 'PATCH', body: {
        name: peerFormBody.name, platform: peerFormBody.platform, format: peerFormBody.format, business_line: peerFormBody.business_line,
        body_md: editedBody, source_asset: peerFormBody.source_asset, structure: peerFormBody.structure, status: peerFormBody.status
      } });
      assert.equal(bodyEdit.status, 200, bodyEdit.text.slice(0, 240));
      clean(bodyEdit.body.data.template, 'PATCH 实质改正文响应');
      noMarkers(bodyEdit.text, 'PATCH 实质改正文响应');
      const ownerAfterBody = await authorizedView(owner);
      const adminAfterBody = await authorizedView(admin);
      const dbAfterBody = await dbRow();
      const peerAfterBody = await peerView();
      check('r6_02_pglite_peer_body_edit_saves_new_body_keeps_hidden_meta_and_sanitized_view',
        String(bodyEdit.body.data.template.body_md || '').includes('R6-02 PGlite 同事实质改写正文')
        && String(dbAfterBody?.body_md || '').includes('R6-02 PGlite 同事实质改写正文')
        && !String(dbAfterBody?.body_md || '').includes('参考模板：')
        && dbAfterBody?.structure?.meta?.referenceTemplateId === refTpl.id
        && dbAfterBody?.structure?.meta?.referenceTemplateName === r6RefTitle
        && dbAfterBody?.structure?.meta?.topicId === targetTopicId
        && ownerAfterBody?.structure?.meta?.referenceTemplateId === refTpl.id
        && adminAfterBody?.structure?.meta?.referenceTemplateId === refTpl.id
        && peerAfterBody
        && String(peerAfterBody.body_md || '').includes('R6-02 PGlite 同事实质改写正文')
        && !String(peerAfterBody.body_md || '').includes('参考模板：')
        && !JSON.stringify(peerAfterBody).includes(refTpl.id)
        && !JSON.stringify(peerAfterBody).includes(r6RefTitle)
        && !JSON.stringify(peerAfterBody).includes(r6RefBody),
        JSON.stringify({ responseHasNewBody: String(bodyEdit.body.data.template.body_md || '').includes('R6-02 PGlite 同事实质改写正文'), dbRef: dbAfterBody?.structure?.meta?.referenceTemplateId, dbTopic: dbAfterBody?.structure?.meta?.topicId }));

      // 场景 4：POST /api/marketing/templates 关联私有参考回归
      const createWithPrivateRef = await peer.request('/api/marketing/templates', { method: 'POST', body: {
        name: 'R6 PGlite 同事新建模板引用私有参考', platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
        structure: { hook: 'R6 PGlite 新模板结构', meta: { topicId: 'mt_r6_pglite_created', referenceTemplateId: refTpl.id, referenceTemplateName: r6RefTitle } },
        body_md: `# R6 PGlite 同事新建模板\n\n> 参考模板：${r6RefTitle}\n\n正文内容`
      } });
      assert.equal(createWithPrivateRef.status, 200, createWithPrivateRef.text.slice(0, 240));
      clean(createWithPrivateRef.body.data.template, 'POST 关联私有参考响应');
      noMarkers(createWithPrivateRef.text, 'POST 关联私有参考响应');
      const createdList = await peer.request('/api/marketing/templates');
      const createdRow = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [createWithPrivateRef.body.data.template.id]);
      check('r6_01_pglite_post_template_private_reference_response_sanitized',
        createWithPrivateRef.body.data.template.structure?.hook === 'R6 PGlite 新模板结构'
        && createWithPrivateRef.body.data.template.structure?.meta?.topicId === 'mt_r6_pglite_created'
        && !JSON.stringify(createWithPrivateRef.body.data.template).includes(refTpl.id)
        && !createWithPrivateRef.text.includes(r6RefTitle)
        && !createdList.text.includes(refTpl.id) && !createdList.text.includes(r6RefTitle) && !createdList.text.includes(r6RefBody)
        && createdRow?.structure?.meta?.referenceTemplateId === refTpl.id,
        JSON.stringify({ responseMeta: createWithPrivateRef.body.data.template.structure?.meta, responseName: createWithPrivateRef.body.data.template.name }));
    } finally {
      await r6Server.close();
    }
  }

  /* ============================== R7-01 PGlite 多行参考标题全链路回归 ============================== */
  {
    // 清理此前场景遗留的活跃团队模板，确保场景 5 确定性选中本轮多行参考模板
    await sql(`UPDATE marketing_private.marketing_templates SET status = 'archived' WHERE visibility = 'team' AND status = 'active'`);
    const r7Server = await startServer();
    try {
      const owner = await loginClient(r7Server.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const peer = await loginClient(r7Server.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
      const admin = await loginClient(r7Server.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
      const r7TitleLines = ['R7 PGlite 多行私有参考标题第一行', '第二行 .*+?()[] 续行', '第三行 CRLF 续行'];
      const r7RefTitle = `${r7TitleLines[0]}\r\n${r7TitleLines[1]}\n${r7TitleLines[2]}`;
      const r7RefBody = 'R7 PGlite 多行私有参考正文哨兵';
      const r7KeptSection = '## PGlite 正文分段\nR7_PGLITE_BODY_KEPT\n第二段';
      const r7RefTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R7 PGlite 多行参考关联选题', source_type: 'collection', platform: 'douyin',
        platform_item_id: 'r7-pglite-ref-item', source_url: 'https://example.com/r7/pglite/ref', business_line: 'general'
      } });
      assert.equal(r7RefTopicRes.status, 200, r7RefTopicRes.text.slice(0, 200));
      const r7RefTopicId = r7RefTopicRes.body.data.topic.id;
      assert.equal((await owner.request(`/api/marketing/topics/${r7RefTopicId}/share`, { method: 'POST', body: { shared: true } })).status, 200);
      const r7RefTplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
        name: r7RefTitle, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        source_asset: `topic:${r7RefTopicId}`, body_md: r7RefBody, structure: { hook: 'R7 PGlite 参考结构哨兵' }
      } });
      assert.equal(r7RefTplRes.status, 200, r7RefTplRes.text.slice(0, 240));
      const r7RefTpl = r7RefTplRes.body.data.template;
      const r7TargetTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R7 PGlite 多行团队目标选题', source_type: 'manual', platform: 'douyin', business_line: 'general'
      } });
      assert.equal(r7TargetTopicRes.status, 200, r7TargetTopicRes.text.slice(0, 200));
      const r7TargetTopicId = r7TargetTopicRes.body.data.topic.id;
      const r7OriginalBody = `# AI 拆解 · R7 PGlite 多行团队目标\n\n> 生成方式：AI 生成（old） ｜ 生成人：市场部示例 ｜ 时间：t\n> 参考模板：${r7RefTitle}\n\n${r7KeptSection}`;
      const r7TargetRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
        name: 'AI拆解·R7 PGlite 多行团队目标', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        source_asset: `topic:${r7TargetTopicId}`,
        structure: { hook: 'R7 PGlite 目标结构', meta: { topicId: r7TargetTopicId, referenceTemplateId: r7RefTpl.id, referenceTemplateName: r7RefTitle } },
        body_md: r7OriginalBody
      } });
      assert.equal(r7TargetRes.status, 200, r7TargetRes.text.slice(0, 240));
      const r7TargetTpl = r7TargetRes.body.data.template;
      assert.equal(r7TargetTpl.body_md, r7OriginalBody);
      // 生成侧归一化 + 撤回后读取：真实 BFF 拆解引用多行参考时标注归一化为单行，仍保留 meta 原多行标题
      const r7GenTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R7 PGlite 生成路径目标选题', source_type: 'manual', platform: 'douyin', business_line: 'general'
      } });
      assert.equal(r7GenTopicRes.status, 200, r7GenTopicRes.text.slice(0, 200));
      const r7GenTopicId = r7GenTopicRes.body.data.topic.id;
      const r7GenRes = await owner.request(`/api/marketing/topics/${r7GenTopicId}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
      assert.equal(r7GenRes.status, 200, r7GenRes.text.slice(0, 240));
      const r7GenTpl = r7GenRes.body.data.template;
      assert.equal(r7GenTpl.structure.meta.referenceTemplateId, r7RefTpl.id, '生成拆解应引用本轮多行参考模板');
      assert.equal(r7GenTpl.structure.meta.referenceTemplateName, r7RefTitle, '生成拆解 meta 保留原始多行参考标题');
      assert.equal(String(r7GenTpl.body_md).includes(`> 参考模板：${r7TitleLines.join(' ')}`), true, '生成正文标注归一化为单行');
      assert.equal(String(r7GenTpl.body_md).includes(`> 参考模板：${r7TitleLines[0]}\r\n`), false, '生成正文不得含多行标注');
      const r7Retract = await owner.request(`/api/marketing/topics/${r7RefTopicId}/share`, { method: 'POST', body: { shared: false } });
      assert.equal(r7Retract.status, 200, r7Retract.text.slice(0, 200));
      const r7RefRowAfterRetract = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id = $1`, [r7RefTpl.id]);
      assert.equal(r7RefRowAfterRetract?.visibility, 'private');
      const r7Markers = [r7RefTpl.id, ...r7TitleLines, r7RefBody];
      const r7NoMarkers = (surfaces, label) => {
        for (const surface of surfaces) {
          for (const marker of r7Markers) assert.equal(String(surface).includes(marker), false, `${label} 不得出现 ${marker}`);
        }
      };
      const r7Clean = (tpl, label, expectedSection = r7KeptSection) => {
        assert.ok(tpl, `${label} 模板应存在`);
        const meta = tpl.structure?.meta || {};
        assert.equal('referenceTemplateId' in meta, false, `${label} 不含 referenceTemplateId`);
        assert.equal('referenceTemplateName' in meta, false, `${label} 不含 referenceTemplateName`);
        assert.equal(String(tpl.body_md || '').includes('参考模板：'), false, `${label} 不含标注前缀`);
        for (const line of r7TitleLines) assert.equal(String(tpl.body_md || '').includes(line), false, `${label} 不含标题首行/续行 ${line}`);
        assert.equal(String(tpl.body_md || '').includes(expectedSection), true, `${label} 保留标注后正文段落`);
        r7NoMarkers([JSON.stringify(tpl)], label);
      };
      const r7DbRow = () => one(`SELECT name, structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [r7TargetTpl.id]);

      // 场景 1：列表 / bootstrap / 导出 / 复用
      const r7PeerList = await peer.request('/api/marketing/templates');
      const r7PeerBoot = await peer.request('/api/marketing/bootstrap');
      const r7PeerExportJson = await peer.request('/api/marketing/export?resource=templates&format=json');
      const r7PeerExportCsv = await peer.request('/api/marketing/export?resource=templates&format=csv');
      for (const [label, res] of [['列表', r7PeerList], ['bootstrap', r7PeerBoot], ['JSON 导出', r7PeerExportJson], ['CSV 导出', r7PeerExportCsv]]) {
        assert.equal(res.status, 200, `${label} ${res.text.slice(0, 160)}`);
        r7NoMarkers([res.text], `同事${label}`);
      }
      r7Clean((r7PeerList.body.data.items || []).find((item) => item.id === r7TargetTpl.id), '同事列表目标模板');
      r7Clean((r7PeerBoot.body.data.templates || []).find((item) => item.id === r7TargetTpl.id), '同事 bootstrap 目标模板');
      const r7PeerGenView = (r7PeerList.body.data.items || []).find((item) => item.id === r7GenTpl.id);
      assert.ok(r7PeerGenView, '撤回后同事列表应可读取生成目标团队拆解（已脱敏）');
      assert.equal('referenceTemplateId' in (r7PeerGenView.structure?.meta || {}), false);
      assert.equal('referenceTemplateName' in (r7PeerGenView.structure?.meta || {}), false);
      assert.equal(String(r7PeerGenView.body_md || '').includes('参考模板：'), false, '生成正文归一化标注在撤回后同事视图被完整移除');
      for (const line of r7TitleLines) assert.equal(String(r7PeerGenView.body_md || '').includes(line), false, `同事生成视图不含 ${line}`);
      assert.equal(String(r7PeerGenView.body_md || '').includes('## 选题拆解'), true, '生成正文主体保留');
      const r7GenDbRow = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [r7GenTpl.id]);
      assert.equal(r7GenDbRow?.body_md, r7GenTpl.body_md, '生成拆解落库正文与写后授权响应逐字一致');
      assert.equal(r7GenDbRow?.structure?.meta?.referenceTemplateId, r7RefTpl.id);
      assert.equal(r7GenDbRow?.structure?.meta?.referenceTemplateName, r7RefTitle);
      assert.equal((r7PeerList.body.data.items || []).some((item) => item.id === r7RefTpl.id), false, '撤回后同事列表不含私有参考模板');
      const r7PeerReuse = await peer.request(`/api/marketing/topics/${r7TargetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(r7PeerReuse.status, 200, r7PeerReuse.text.slice(0, 200));
      r7Clean(r7PeerReuse.body.data.template, '同事复用目标模板');
      r7NoMarkers([r7PeerReuse.text], '同事复用响应');
      for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
        const listRes = await client.request('/api/marketing/templates');
        const bootRes = await client.request('/api/marketing/bootstrap');
        for (const items of [listRes.body.data.items, bootRes.body.data.templates]) {
          const targetView = (items || []).find((item) => item.id === r7TargetTpl.id);
          assert.equal(targetView.structure.meta.referenceTemplateId, r7RefTpl.id, `${who} 保留参考 ID`);
          assert.equal(targetView.structure.meta.referenceTemplateName, r7RefTitle, `${who} 保留完整多行参考标题`);
          assert.equal(targetView.body_md, r7OriginalBody, `${who} 完整读取原多行标注正文`);
          const refView = (items || []).find((item) => item.id === r7RefTpl.id);
          assert.equal(refView?.name, r7RefTitle, `${who} 仍可读取原多行参考模板`);
          assert.equal(refView?.body_md, r7RefBody, `${who} 仍可读取独立参考正文`);
        }
      }
      const r7OwnerReuse = await owner.request(`/api/marketing/topics/${r7TargetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(r7OwnerReuse.status, 200);
      assert.equal(r7OwnerReuse.body.data.template.body_md, r7OriginalBody);
      assert.equal(r7OwnerReuse.body.data.template.structure.meta.referenceTemplateName, r7RefTitle);
      const r7DbBefore = await r7DbRow();
      const r7OwnerGenView = (await owner.request('/api/marketing/templates')).body.data.items.find((item) => item.id === r7GenTpl.id);
      assert.equal(r7OwnerGenView.structure.meta.referenceTemplateId, r7RefTpl.id);
      assert.equal(r7OwnerGenView.structure.meta.referenceTemplateName, r7RefTitle);
      assert.equal(r7OwnerGenView.body_md, r7GenTpl.body_md, '归属人读取生成拆解保留单行标注正文');
      const r7AdminGenView = (await admin.request('/api/marketing/templates')).body.data.items.find((item) => item.id === r7GenTpl.id);
      assert.equal(r7AdminGenView.structure.meta.referenceTemplateName, r7RefTitle);
      assert.equal(r7AdminGenView.body_md, r7GenTpl.body_md);
      check('r7_01_pglite_list_bootstrap_export_reuse_multiline_zero_leak_authorized_retained',
        r7DbBefore?.body_md === r7OriginalBody && r7DbBefore?.structure?.meta?.referenceTemplateId === r7RefTpl.id
        && r7DbBefore?.structure?.meta?.referenceTemplateName === r7RefTitle
        && r7GenDbRow?.body_md === r7GenTpl.body_md
        && String(r7PeerGenView.body_md).includes('## 选题拆解'),
        JSON.stringify({ targetId: r7TargetTpl.id, refId: r7RefTpl.id, genId: r7GenTpl.id }));

      // 场景 2：非归属同事 PATCH 仅 {name}、完整脱敏表单、实质改写正文
      const r7Rename = await peer.request(`/api/marketing/templates/${encodeURIComponent(r7TargetTpl.id)}`, { method: 'PATCH', body: { name: 'AI拆解·R7 PGlite 多行仅更名' } });
      assert.equal(r7Rename.status, 200, r7Rename.text.slice(0, 240));
      r7Clean(r7Rename.body.data.template, 'PATCH {name} 响应');
      r7NoMarkers([r7Rename.text], 'PATCH {name} 响应');
      const r7DbAfterRename = await r7DbRow();
      assert.equal(r7DbAfterRename.body_md, r7OriginalBody, 'PATCH {name} 后库中原正文逐字保留');
      assert.equal(r7DbAfterRename.structure.meta.referenceTemplateName, r7RefTitle);
      const r7PeerForm = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((item) => item.id === r7TargetTpl.id);
      r7Clean(r7PeerForm, '同事 bootstrap 表单');
      const r7FormPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(r7TargetTpl.id)}`, { method: 'PATCH', body: {
        name: 'AI拆解·R7 PGlite 多行表单更名', platform: r7PeerForm.platform, format: r7PeerForm.format, business_line: r7PeerForm.business_line,
        body_md: r7PeerForm.body_md, source_asset: r7PeerForm.source_asset, structure: r7PeerForm.structure, status: r7PeerForm.status
      } });
      assert.equal(r7FormPatch.status, 200, r7FormPatch.text.slice(0, 240));
      r7Clean(r7FormPatch.body.data.template, 'PATCH 完整脱敏表单响应');
      r7NoMarkers([r7FormPatch.text], 'PATCH 完整脱敏表单响应');
      const r7DbAfterForm = await r7DbRow();
      assert.equal(r7DbAfterForm.body_md, r7OriginalBody, 'PATCH 完整脱敏表单后库中原正文逐字保留');
      assert.equal(r7DbAfterForm.structure.meta.referenceTemplateId, r7RefTpl.id);
      assert.equal(r7DbAfterForm.structure.meta.referenceTemplateName, r7RefTitle);
      const r7OwnerAfterForm = await owner.request('/api/marketing/templates');
      const r7OwnerFormView = (r7OwnerAfterForm.body.data.items || []).find((item) => item.id === r7TargetTpl.id);
      assert.equal(r7OwnerFormView.body_md, r7OriginalBody);
      assert.equal(r7OwnerFormView.structure.meta.referenceTemplateName, r7RefTitle);
      const r7AdminAfterForm = await admin.request('/api/marketing/templates');
      assert.equal((r7AdminAfterForm.body.data.items || []).find((item) => item.id === r7TargetTpl.id)?.body_md, r7OriginalBody);
      const r7PeerForm2 = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((item) => item.id === r7TargetTpl.id);
      const r7EditedBody = `${r7PeerForm2.body_md}\n\n## R7 PGlite 同事实质改写\nR7_PGLITE_EDITED_BODY_KEPT`;
      const r7BodyEdit = await peer.request(`/api/marketing/templates/${encodeURIComponent(r7TargetTpl.id)}`, { method: 'PATCH', body: {
        name: r7PeerForm2.name, platform: r7PeerForm2.platform, format: r7PeerForm2.format, business_line: r7PeerForm2.business_line,
        body_md: r7EditedBody, source_asset: r7PeerForm2.source_asset, structure: r7PeerForm2.structure, status: r7PeerForm2.status
      } });
      assert.equal(r7BodyEdit.status, 200, r7BodyEdit.text.slice(0, 240));
      r7Clean(r7BodyEdit.body.data.template, 'PATCH 实质改正文响应');
      assert.equal(r7BodyEdit.body.data.template.body_md.includes('R7_PGLITE_EDITED_BODY_KEPT'), true);
      r7NoMarkers([r7BodyEdit.text], 'PATCH 实质改正文响应');
      const r7DbAfterBodyEdit = await r7DbRow();
      assert.equal(r7DbAfterBodyEdit.body_md, r7EditedBody, '实质改写新正文逐字落库');
      assert.equal(r7DbAfterBodyEdit.body_md.includes('参考模板：'), false);
      assert.equal(r7DbAfterBodyEdit.structure.meta.referenceTemplateId, r7RefTpl.id, '实质改正文保留隐藏参考 ID');
      assert.equal(r7DbAfterBodyEdit.structure.meta.referenceTemplateName, r7RefTitle, '实质改正文保留隐藏多行参考标题');
      check('r7_02_pglite_patch_variants_multiline_zero_leak_db_preserved_substantive_saved',
        r7DbAfterRename.body_md === r7OriginalBody
        && r7DbAfterForm.body_md === r7OriginalBody
        && r7OwnerFormView.structure.meta.referenceTemplateId === r7RefTpl.id
        && r7DbAfterBodyEdit.body_md.includes('R7_PGLITE_EDITED_BODY_KEPT')
        && !r7DbAfterBodyEdit.body_md.includes('参考模板：'),
        JSON.stringify({ afterBody: r7DbAfterBodyEdit.body_md.length }));

      // 场景 3：POST 引用已撤回多行私有参考（同事/归属人/管理员）
      const r7PostBody = `# R7 PGlite 同事新建模板\n\n> 参考模板：${r7RefTitle}\n\n## 标注后标题\nR7_PGLITE_POST_BODY_KEPT`;
      const r7PostPayload = {
        name: 'R7 PGlite 多行授权视图对照模板', platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
        structure: { hook: 'R7 PGlite POST 结构', meta: { topicId: 'mt_r7_pglite_post_target', referenceTemplateId: r7RefTpl.id, referenceTemplateName: r7RefTitle } },
        body_md: r7PostBody
      };
      const r7PostedIds = [];
      for (const [index, actor] of [peer, owner, admin].entries()) {
        const posted = await actor.request('/api/marketing/templates', { method: 'POST', body: r7PostPayload });
        assert.equal(posted.status, 200, posted.text.slice(0, 240));
        const item = posted.body.data.template;
        r7PostedIds.push(item.id);
        const stored = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [item.id]);
        assert.equal(stored.body_md, r7PostBody, 'POST 原多行标注正文逐字落库');
        assert.equal(stored.structure.meta.referenceTemplateId, r7RefTpl.id);
        assert.equal(stored.structure.meta.referenceTemplateName, r7RefTitle);
        if (index === 0) {
          r7Clean(item, '同事 POST 响应', '## 标注后标题\nR7_PGLITE_POST_BODY_KEPT');
          r7NoMarkers([posted.text], '同事 POST 响应');
        } else {
          assert.equal(item.structure.meta.referenceTemplateId, r7RefTpl.id);
          assert.equal(item.structure.meta.referenceTemplateName, r7RefTitle);
          assert.equal(item.body_md, r7PostBody);
        }
      }
      const r7PeerFinal = await peer.request('/api/marketing/templates');
      r7NoMarkers([r7PeerFinal.text], 'POST 后同事列表');
      for (const id of r7PostedIds) r7Clean((r7PeerFinal.body.data.items || []).find((item) => item.id === id), 'POST 后同事列表项', '## 标注后标题\nR7_PGLITE_POST_BODY_KEPT');
      const r7OwnerFinal = await owner.request('/api/marketing/templates');
      for (const id of r7PostedIds) {
        const item = (r7OwnerFinal.body.data.items || []).find((row) => row.id === id);
        assert.equal(item.structure.meta.referenceTemplateName, r7RefTitle);
        assert.equal(item.body_md, r7PostBody);
      }
      check('r7_03_pglite_post_withdrawn_multiline_reference_reader_scoped_and_db_exact', true, JSON.stringify({ posted: r7PostedIds.length }));

      // 场景 4：私有拆解引用多行私有参考后主动分享到团队（真实 SQL marketing_topic_share 剥离）
      const r7PrivTopicId = 'mt_r7_pglite_private_topic';
      const r7PrivTplId = 'ml_r7_pglite_private_tpl';
      const r7PrivKept = '## 私有分享正文分段\nR7_PGLITE_S4_KEPT';
      const r7PrivBody = `# AI 拆解 · R7 PGlite 私有拆解\n\n> 生成方式：AI 生成（old）\n> 参考模板：${r7RefTitle}\n\n${r7PrivKept}`;
      await sql(`INSERT INTO marketing_private.marketing_topics
        (id, title, source_type, platform, platform_item_id, source_url, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, shared_by, shared_at, business_line, status)
        VALUES ($1, 'R7 PGlite 私有分享选题', 'collection', 'douyin', 'r7-pglite-private-item', 'https://example.com/r7/pglite/private', 'demo_marketing', 'private', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', '', NULL, 'general', 'idea')`,
      [r7PrivTopicId]);
      await sql(`INSERT INTO marketing_private.marketing_templates
        (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by)
        VALUES ($1, 'AI拆解·R7 PGlite 私有拆解', 'douyin', '分镜', 'general', 'active', $2::jsonb, $3, $4, 'private', 'demo_marketing', '市场部示例')`,
      [r7PrivTplId, JSON.stringify({ breakdown: { hook3s: ['R7 私有钩子'] }, meta: { topicId: r7PrivTopicId, referenceTemplateId: r7RefTpl.id, referenceTemplateName: r7RefTitle } }), r7PrivBody, `topic:${r7PrivTopicId}`]);
      const r7SharePriv = await owner.request(`/api/marketing/topics/${r7PrivTopicId}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(r7SharePriv.status, 200, r7SharePriv.text.slice(0, 200));
      assert.equal(r7SharePriv.body.data.topic.visibility, 'team');
      const r7SharedRow = await one(`SELECT visibility, structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [r7PrivTplId]);
      check('r7_04_pglite_sql_topic_share_strips_multiline_reference_annotation',
        r7SharedRow?.visibility === 'team'
        && !('referenceTemplateId' in (r7SharedRow?.structure?.meta || {}))
        && !('referenceTemplateName' in (r7SharedRow?.structure?.meta || {}))
        && !String(r7SharedRow?.body_md || '').includes('参考模板：')
        && r7TitleLines.every((line) => !String(r7SharedRow?.body_md || '').includes(line))
        && !JSON.stringify(r7SharedRow?.structure || {}).includes(r7RefTpl.id)
        && String(r7SharedRow?.body_md || '').includes(r7PrivKept),
        JSON.stringify({ meta: r7SharedRow?.structure?.meta }));
      for (const [label, res] of [
        ['同事列表', await peer.request('/api/marketing/templates')],
        ['同事 bootstrap', await peer.request('/api/marketing/bootstrap')],
        ['同事导出', await peer.request('/api/marketing/export?resource=templates&format=json')],
        ['同事复用', await peer.request(`/api/marketing/topics/${r7PrivTopicId}/ai-breakdown`, { method: 'POST', body: {} })]
      ]) {
        assert.equal(res.status, 200, `${label} ${res.text.slice(0, 160)}`);
        r7NoMarkers([res.text], label);
      }
      const r7PeerPrivView = (await peer.request('/api/marketing/templates')).body.data.items.find((item) => item.id === r7PrivTplId);
      r7Clean(r7PeerPrivView, '分享后同事列表私有模板', r7PrivKept);
      const r7OwnerAfterShare = (await owner.request('/api/marketing/templates')).body.data.items;
      assert.equal(r7OwnerAfterShare.find((item) => item.id === r7RefTpl.id)?.name, r7RefTitle, '归属人仍可读私有参考模板原多行标题');
      check('r7_04_pglite_shared_private_breakdown_zero_leak_after_share', true);

      // SQL 写入边界直接校验多行标注（含 \r\n、正则元字符、3 行）：真实 marketing_save_breakdown RPC
      const r7SqlTargetId = 'mt_r7_pglite_sql_target';
      await sql(`INSERT INTO marketing_private.marketing_topics
        (id, title, source_type, platform, platform_item_id, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, business_line, status)
        VALUES ($1, 'R7 PGlite SQL 多行目标', 'manual', 'douyin', '', 'demo_marketing', 'team', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', 'general', 'idea')`,
      [r7SqlTargetId]);
      const r7SqlMetaTitle = 'R7 SQL 多行参考\n第二行 .*+?()[]\r\n第三行';
      const r7SqlKept = '## SQL 直接写入正文\nR7_PGLITE_SQL_SAVE_KEPT';
      const r7SqlDoc = {
        name: 'AI拆解·R7 PGlite SQL 多行写入', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        structure: { breakdown: { hook3s: ['R7 SQL 钩子'] }, meta: { topicId: r7SqlTargetId, referenceTemplateId: r7RefTpl.id, referenceTemplateName: r7SqlMetaTitle } },
        body_md: `# AI 拆解 · R7 PGlite SQL 多行写入\n\n> 生成方式：AI 生成（x） ｜ 生成人：u ｜ 时间：t\n> 参考模板：${r7SqlMetaTitle}\n\n${r7SqlKept}`,
        source_asset: `topic:${r7SqlTargetId}`, updated_by: 'demo_marketing', updated_at: new Date(NOW_MS).toISOString()
      };
      const r7SqlActor = JSON.stringify({ id: 'demo_marketing', role: 'marketing' });
      const r7SqlStripped = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
        r7SqlTargetId, 'ml_ai_r7_pglite_sql_multi', JSON.stringify(r7SqlDoc), r7SqlActor
      ]));
      const r7SqlRow = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, ['ml_ai_r7_pglite_sql_multi']);
      check('r7_01_pglite_sql_save_breakdown_strips_multiline_reference_annotation',
        r7SqlStripped.r?.template?.structure?.meta
        && !('referenceTemplateId' in r7SqlStripped.r.template.structure.meta)
        && !('referenceTemplateName' in r7SqlStripped.r.template.structure.meta)
        && r7SqlStripped.r.template.structure.meta.topicId === r7SqlTargetId
        && !String(r7SqlStripped.r.template.body_md || '').includes('参考模板：')
        && !r7SqlMetaTitle.split(/\r\n|\r|\n/).some((line) => String(r7SqlStripped.r.template.body_md || '').includes(line))
        && String(r7SqlStripped.r.template.body_md || '').includes(r7SqlKept)
        && r7SqlRow?.body_md === r7SqlStripped.r.template.body_md
        && !('referenceTemplateId' in (r7SqlRow?.structure?.meta || {})),
        JSON.stringify({ meta: r7SqlStripped.r?.template?.structure?.meta }));
    } finally {
      await r7Server.close();
    }

    // 场景 5：生成团队拆解与撤回多行参考并发重叠
    const r7Gate = (() => {
      let signal;
      let release;
      const arrived = new Promise((resolve) => { signal = resolve; });
      const promise = new Promise((resolve) => { release = resolve; });
      return { arrived, signal, release, promise };
    })();
    const r7ConcurrentBridge = { async generate() {
      r7Gate.signal();
      await r7Gate.promise;
      return { result: { hook3s: ['R7 并发钩子'], structure: ['R7 并发结构'], douyinScript: { title: 'R7 并发标题', oralScript: 'R7 并发口播稿' } } };
    } };
    const r7S5Server = await startServer(r7ConcurrentBridge);
    try {
      const owner = await loginClient(r7S5Server.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const peer = await loginClient(r7S5Server.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
      const admin = await loginClient(r7S5Server.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
      const r7Title5 = 'R7 PGlite 并发多行参考标题\n并发续行 R7_PGLITE_CONCURRENT_SECRET';
      const r7RefBody5 = 'R7 PGlite 并发参考正文';
      const r7RefTopicRes5 = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R7 PGlite 并发参考关联选题', source_type: 'collection', platform: 'douyin',
        platform_item_id: 'r7-pglite-concurrent-ref', source_url: 'https://example.com/r7/pglite/concurrent/ref', business_line: 'huiji'
      } });
      assert.equal(r7RefTopicRes5.status, 200, r7RefTopicRes5.text.slice(0, 200));
      const r7RefTopicId5 = r7RefTopicRes5.body.data.topic.id;
      assert.equal((await owner.request(`/api/marketing/topics/${r7RefTopicId5}/share`, { method: 'POST', body: { shared: true } })).status, 200);
      const r7RefTplRes5 = await owner.request('/api/marketing/templates', { method: 'POST', body: {
        name: r7Title5, platform: 'douyin', format: '分镜', business_line: 'huiji', status: 'active',
        source_asset: `topic:${r7RefTopicId5}`, body_md: r7RefBody5, structure: { hook: 'R7 PGlite 并发参考结构' }
      } });
      assert.equal(r7RefTplRes5.status, 200, r7RefTplRes5.text.slice(0, 240));
      const r7RefTpl5 = r7RefTplRes5.body.data.template;
      await sql(`UPDATE marketing_private.marketing_templates SET status = 'archived' WHERE visibility = 'team' AND status = 'active' AND id <> $1`, [r7RefTpl5.id]);
      const r7TargetTopicRes5 = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: 'R7 PGlite 并发团队目标选题', source_type: 'manual', platform: 'douyin', business_line: 'huiji'
      } });
      assert.equal(r7TargetTopicRes5.status, 200, r7TargetTopicRes5.text.slice(0, 200));
      const r7TargetTopicId5 = r7TargetTopicRes5.body.data.topic.id;
      const pending5 = owner.request(`/api/marketing/topics/${r7TargetTopicId5}/ai-breakdown`, {
        method: 'POST', body: { manualTranscript: 'R7 PGlite 并发口播文本' }
      });
      await Promise.race([r7Gate.arrived, new Promise((_, reject) => setTimeout(() => reject(new Error('R7 PGlite 并发 AI bridge 未到达')), 4000))]);
      const unshare5 = await owner.request(`/api/marketing/topics/${r7RefTopicId5}/share`, { method: 'POST', body: { shared: false } });
      assert.equal(unshare5.status, 200, unshare5.text.slice(0, 200));
      const r7RefRow5 = await one(`SELECT visibility FROM marketing_private.marketing_templates WHERE id = $1`, [r7RefTpl5.id]);
      assert.equal(r7RefRow5?.visibility, 'private');
      r7Gate.release();
      const generated5 = await pending5;
      assert.equal(generated5.status, 200, generated5.text.slice(0, 240));
      const r7Tpl5 = generated5.body.data.template;
      assert.equal(r7Tpl5.visibility, 'team');
      const r7Markers5 = [r7RefTpl5.id, ...r7Title5.split('\n'), r7RefBody5];
      const r7NoMarkers5 = (surfaces, label) => {
        for (const surface of surfaces) for (const marker of r7Markers5) assert.equal(String(surface).includes(marker), false, `${label} 不得出现 ${marker}`);
      };
      r7NoMarkers5([generated5.text, JSON.stringify(r7Tpl5)], '并发撤回生成响应');
      assert.equal('referenceTemplateId' in r7Tpl5.structure.meta, false);
      assert.equal('referenceTemplateName' in r7Tpl5.structure.meta, false);
      assert.equal(r7Tpl5.structure.meta.topicId, r7TargetTopicId5);
      const r7Raw5 = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [r7Tpl5.id]);
      r7NoMarkers5([JSON.stringify(r7Raw5)], '并发撤回落库记录');
      for (const [label, res] of [
        ['同事列表', await peer.request('/api/marketing/templates')],
        ['同事 bootstrap', await peer.request('/api/marketing/bootstrap')],
        ['同事导出', await peer.request('/api/marketing/export?resource=templates&format=json')],
        ['同事复用', await peer.request(`/api/marketing/topics/${r7TargetTopicId5}/ai-breakdown`, { method: 'POST', body: {} })]
      ]) {
        assert.equal(res.status, 200, `${label} ${res.text.slice(0, 160)}`);
        r7NoMarkers5([res.text], label);
      }
      for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
        const listRes = await client.request('/api/marketing/templates');
        const refView = (listRes.body.data.items || []).find((item) => item.id === r7RefTpl5.id);
        assert.equal(refView?.name, r7Title5, `${who} 保留自己私有参考模板原多行标题`);
        assert.equal(refView?.body_md, r7RefBody5);
        const targetView = (listRes.body.data.items || []).find((item) => item.id === r7Tpl5.id);
        assert.ok(targetView, `${who} 可读团队拆解`);
        r7NoMarkers5([JSON.stringify(targetView)], `${who} 团队拆解授权视图`);
      }
      check('r7_05_pglite_concurrent_team_breakdown_multiline_reference_retract_zero_leak',
        r7Raw5?.body_md && !('referenceTemplateId' in (r7Raw5.structure?.meta || {})),
        JSON.stringify({ targetTpl: r7Tpl5.id, refTpl: r7RefTpl5.id }));
    } finally {
      r7Gate.release();
      await r7S5Server.close();
    }

    // 单行标题回归：直接 SQL 剥离保持既有行为
    const r7Single = await one(`SELECT marketing_private.strip_reference_annotation($1, $2) AS r`, [
      '前文\n> 参考模板：R7 单行回归标题\n\n## 正文\n段落', 'R7 单行回归标题'
    ]);
    check('r7_01_pglite_single_line_regression', r7Single?.r === '前文\n\n## 正文\n段落', JSON.stringify({ r: r7Single?.r }));
  }

  /* ============================== R8-01 / R8-02 PGlite SQL 与真实 BFF 回归 ============================== */
  {
    const r8StripSql = async (body, name) => (await one(`SELECT marketing_private.strip_reference_annotation($1, $2) AS r`, [body, name]))?.r;
    const r8StripNamesSql = async (body, names) => (await one(`SELECT marketing_private.strip_reference_annotation_names($1, $2::text[]) AS r`, [body, names]))?.r;
    // R8-01：CRLF/LF 空行边界与 JS/SQL 完全一致
    for (const nl of ['\n', '\r\n']) {
      const fallbackBody = ['前文', '> 参考模板：R8 历史旧标题', '历史旧标题续行', '', 'R8 普通正文段落', '', '## R8 后续分节', 'R8 后续正文'].join(nl);
      const fallbackExpected = ['前文', '', 'R8 普通正文段落', '', '## R8 后续分节', 'R8 后续正文'].join(nl);
      const knownName = ['R8 已知标题', 'R8 已知续行'].join(nl);
      const knownBody = ['前文', `> 参考模板：${knownName}`, '', 'R8 普通正文段落', '## R8 后续分节', 'R8 后续正文'].join(nl);
      const knownExpected = ['前文', '', 'R8 普通正文段落', '## R8 后续分节', 'R8 后续正文'].join(nl);
      const boundaryBody = ['> 参考模板：R8 未知标题', '续行', '## 标题', '正文'].join(nl);
      const boundaryExpected = ['## 标题', '正文'].join(nl);
      const jsFallback = stripTemplateReferenceAnnotation(fallbackBody, '');
      const sqlFallback = await r8StripSql(fallbackBody, '');
      const jsKnown = stripTemplateReferenceAnnotation(knownBody, knownName);
      const sqlKnown = await r8StripSql(knownBody, knownName);
      const sqlBoundary = await r8StripSql(boundaryBody, '');
      check(`r8_01_pglite_sql_${nl === '\n' ? 'lf' : 'crlf'}_blank_boundary_preserves_body`,
        jsFallback === fallbackExpected && sqlFallback === fallbackExpected
        && jsKnown === knownExpected && sqlKnown === knownExpected
        && sqlBoundary === boundaryExpected,
        JSON.stringify({ jsFallback, sqlFallback, jsKnown, sqlKnown, sqlBoundary }));
    }
    // R8-02：归一化单行标题（单行多空格/多行标题折叠）与原始多行标题精确匹配，紧邻正文保留；JS/SQL 一致
    const r8SingleTitle = 'R8 单行  连续空格   参考标题';
    const r8SingleNorm = normalizeReferenceTitle(r8SingleTitle);
    const r8MultiTitle = 'R8 多行参考标题\r\nR8 第二行  多空格\nR8 第三行';
    const r8MultiNorm = normalizeReferenceTitle(r8MultiTitle);
    {
      const adjacent = '紧跟正文段落\n第二行\n## R8 后续分节\n分节正文';
      const singleBody = `> 参考模板：${r8SingleNorm}\n${adjacent}`;
      const multiLf = `> 参考模板：${r8MultiNorm}\n${adjacent}`;
      const multiCrlf = `> 参考模板：${r8MultiNorm}\r\n${adjacent.replace(/\n/g, '\r\n')}`;
      const multiOriginal = `> 参考模板：${r8MultiTitle}\n${adjacent}`;
      const sqlSingle = await r8StripSql(singleBody, r8SingleTitle);
      const sqlMultiLf = await r8StripSql(multiLf, r8MultiTitle);
      const sqlMultiCrlf = await r8StripSql(multiCrlf, r8MultiTitle);
      const sqlMultiOriginal = await r8StripSql(multiOriginal, r8MultiTitle);
      const jsSingle = stripTemplateReferenceAnnotation(singleBody, r8SingleTitle);
      const jsMultiLf = stripTemplateReferenceAnnotation(multiLf, r8MultiTitle);
      const jsMultiCrlf = stripTemplateReferenceAnnotation(multiCrlf, r8MultiTitle);
      const jsMultiOriginal = stripTemplateReferenceAnnotation(multiOriginal, r8MultiTitle);
      check('r8_02_pglite_sql_normalized_and_original_titles_preserve_adjacent_prose',
        r8SingleNorm === 'R8 单行 连续空格 参考标题'
        && r8MultiNorm === 'R8 多行参考标题 R8 第二行 多空格 R8 第三行'
        && sqlSingle === adjacent && jsSingle === adjacent
        && sqlMultiLf === adjacent && jsMultiLf === adjacent
        && sqlMultiCrlf === adjacent.replace(/\n/g, '\r\n') && jsMultiCrlf === adjacent.replace(/\n/g, '\r\n')
        && sqlMultiOriginal === adjacent && jsMultiOriginal === adjacent,
        JSON.stringify({ r8SingleNorm, r8MultiNorm, sqlSingle, sqlMultiLf, sqlMultiCrlf, sqlMultiOriginal }));
      // 候选数组：meta 标题与参考模板当前数据库标题不同 / 缺失
      const dbName = 'R8 数据库  当前标题\r\nR8 数据库续行';
      const dbNorm = normalizeReferenceTitle(dbName);
      const dbBody = `> 参考模板：${dbNorm}\n${adjacent}`;
      const sqlNames = await r8StripNamesSql(dbBody, ['R8 旧 meta 标题\n旧续行', dbName]);
      const sqlNamesMissing = await r8StripNamesSql(dbBody, ['', dbName]);
      const jsNames = stripTemplateReferenceAnnotation(dbBody, ['R8 旧 meta 标题\n旧续行', dbName]);
      check('r8_02_pglite_sql_candidate_names_include_db_current_title',
        sqlNames === adjacent && sqlNamesMissing === adjacent && jsNames === adjacent,
        JSON.stringify({ sqlNames, sqlNamesMissing, jsNames }));
    }

    const r8Server = await startServer();
    try {
      const owner = await loginClient(r8Server.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const peer = await loginClient(r8Server.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
      const admin = await loginClient(r8Server.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
      const r8Stamp = '2026-12-26T00:00:00.000Z';
      const r8RefMultiId = 'ml_r8_pglite_ref_multi';
      const r8RefMultiTitle = 'R8 PGlite 多行  参考标题\r\nR8 PGlite 第二行';
      const r8RefMultiNorm = normalizeReferenceTitle(r8RefMultiTitle);
      const r8RefMultiBody = 'R8_PGLITE_REF_BODY_MULTI';
      const r8RefSingleId = 'ml_r8_pglite_ref_single';
      const r8RefSingleTitle = 'R8 PGlite 单行  连续空格   参考标题';
      const r8RefSingleNorm = normalizeReferenceTitle(r8RefSingleTitle);
      const r8RefSingleBody = 'R8_PGLITE_REF_BODY_SINGLE';
      await sql(`INSERT INTO marketing_private.marketing_templates
        (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by, created_at, updated_at)
        VALUES
          ($1, $2, 'douyin', '分镜', 'general', 'active', '{}'::jsonb, $5, '', 'private', 'demo_marketing', '市场部示例', $7, $7),
          ($3, $4, 'douyin', '分镜', 'general', 'active', '{}'::jsonb, $6, '', 'private', 'demo_marketing', '市场部示例', $7, $7)`,
      [r8RefMultiId, r8RefMultiTitle, r8RefSingleId, r8RefSingleTitle, r8RefMultiBody, r8RefSingleBody, r8Stamp]);
      const r8Markers = (refId, refTitle, refBody, norm) => [refId, refBody, ...String(refTitle).split(/\r\n|\r|\n/), norm];
      const r8CleanText = (text, markers, label) => {
        for (const marker of markers) if (marker) assert.equal(String(text).includes(marker), false, `${label} 不得出现 ${marker}`);
      };
      const r8AssertView = (item, markers, expectedBody, label) => {
        assert.ok(item, `${label} 模板应存在`);
        assert.equal(item.body_md, expectedBody, `${label} 正文逐字保留`);
        const meta = item.structure?.meta || {};
        assert.equal('referenceTemplateId' in meta, false, `${label} 不含 referenceTemplateId`);
        assert.equal('referenceTemplateName' in meta, false, `${label} 不含 referenceTemplateName`);
        r8CleanText(JSON.stringify(item), [...markers, '参考模板：'], label);
      };

      const r8Cases = [
        { key: 'multi-normalized', refId: r8RefMultiId, refTitle: r8RefMultiTitle, refBody: r8RefMultiBody, norm: r8RefMultiNorm, metaName: r8RefMultiTitle, annotation: r8RefMultiNorm },
        { key: 'single-spaced-normalized', refId: r8RefSingleId, refTitle: r8RefSingleTitle, refBody: r8RefSingleBody, norm: r8RefSingleNorm, metaName: r8RefSingleTitle, annotation: r8RefSingleNorm },
        { key: 'meta-differs-db', refId: r8RefMultiId, refTitle: r8RefMultiTitle, refBody: r8RefMultiBody, norm: r8RefMultiNorm, metaName: 'R8 PGlite 旧 meta 参考标题\n旧续行', annotation: r8RefMultiNorm },
        { key: 'meta-missing-db', refId: r8RefMultiId, refTitle: r8RefMultiTitle, refBody: r8RefMultiBody, norm: r8RefMultiNorm, metaName: null, annotation: r8RefMultiNorm }
      ];
      for (const r8Case of r8Cases) {
        const adjacentStack = ['紧跟正文段落', '第二行', '## R8 PGlite 后续分节', 'R8_PGLITE_SECTION_BODY'].join('\n');
        const prefix = `# AI 拆解 · R8 PGlite ${r8Case.key}\n\n> 生成方式：旧版\n`;
        const rawBody = `${prefix}> 参考模板：${r8Case.annotation}\n${adjacentStack}`;
        const expectedBody = `${prefix}${adjacentStack}`;
        const markers = r8Markers(r8Case.refId, r8Case.refTitle, r8Case.refBody, r8Case.norm);
        if (r8Case.metaName) markers.push(...r8Case.metaName.split(/\r\n|\r|\n/));
        const targetTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
          title: `R8 PGlite 目标 ${r8Case.key}`, source_type: 'manual', platform: 'douyin', business_line: 'general'
        } });
        assert.equal(targetTopicRes.status, 200, targetTopicRes.text.slice(0, 200));
        const targetTopicId = targetTopicRes.body.data.topic.id;
        const tplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
          name: `AI拆解·R8 PGlite ${r8Case.key}`, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
          source_asset: `topic:${targetTopicId}`,
          structure: { breakdown: { hook3s: ['R8 PGlite 钩子'] }, meta: { topicId: targetTopicId, referenceTemplateId: r8Case.refId, ...(r8Case.metaName === null ? {} : { referenceTemplateName: r8Case.metaName }) } },
          body_md: rawBody
        } });
        assert.equal(tplRes.status, 200, tplRes.text.slice(0, 240));
        const tpl = tplRes.body.data.template;
        assert.equal(tpl.body_md, rawBody, '归属人写入原正文应原样落库');
        const dbRow = () => one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [tpl.id]);
        assert.equal((await dbRow()).body_md, rawBody);
        // 读取出口：列表 / bootstrap / 导出 / 复用
        const peerList = await peer.request('/api/marketing/templates');
        const peerBoot = await peer.request('/api/marketing/bootstrap');
        const peerExportJson = await peer.request('/api/marketing/export?resource=templates&format=json');
        const peerExportCsv = await peer.request('/api/marketing/export?resource=templates&format=csv');
        for (const [label, res] of [['列表', peerList], ['bootstrap', peerBoot], ['JSON 导出', peerExportJson], ['CSV 导出', peerExportCsv]]) {
          assert.equal(res.status, 200, `${r8Case.key} 同事${label} ${res.text.slice(0, 160)}`);
          r8CleanText(res.text, markers, `${r8Case.key} 同事${label}`);
        }
        r8AssertView((peerList.body.data.items || []).find((item) => item.id === tpl.id), markers, expectedBody, `${r8Case.key} 同事列表`);
        r8AssertView((peerBoot.body.data.templates || []).find((item) => item.id === tpl.id), markers, expectedBody, `${r8Case.key} 同事 bootstrap`);
        r8AssertView((peerExportJson.body.items || []).find((item) => item.id === tpl.id), markers, expectedBody, `${r8Case.key} 同事 JSON 导出`);
        const peerReuse = await peer.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
        assert.equal(peerReuse.status, 200, `${r8Case.key} 同事复用 ${peerReuse.text.slice(0, 160)}`);
        r8CleanText(peerReuse.text, [...markers, '参考模板：'], `${r8Case.key} 同事复用`);
        r8AssertView(peerReuse.body.data.template, markers, expectedBody, `${r8Case.key} 同事复用`);
        // 归属人/管理员保留原正文与元数据
        for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
          const listRes = await client.request('/api/marketing/templates');
          const view = (listRes.body.data.items || []).find((item) => item.id === tpl.id);
          assert.equal(view?.body_md, rawBody, `${r8Case.key} ${who} 保留原正文`);
          assert.equal(view?.structure?.meta?.referenceTemplateId, r8Case.refId);
          if (r8Case.metaName !== null) assert.equal(view?.structure?.meta?.referenceTemplateName, r8Case.metaName);
        }
        // PATCH：仅 {name} / 完整脱敏表单 / 实质改写正文
        const rename = await peer.request(`/api/marketing/templates/${encodeURIComponent(tpl.id)}`, { method: 'PATCH', body: { name: `${tpl.name} 改名` } });
        assert.equal(rename.status, 200, `${r8Case.key} PATCH {name} ${rename.text.slice(0, 200)}`);
        r8CleanText(rename.text, [...markers, '参考模板：'], `${r8Case.key} PATCH {name} 响应`);
        r8AssertView(rename.body.data.template, markers, expectedBody, `${r8Case.key} PATCH {name} 响应`);
        assert.equal((await dbRow()).body_md, rawBody, 'PATCH {name} 后库中原正文逐字保留');
        const peerForm = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((item) => item.id === tpl.id);
        assert.equal(peerForm.body_md, expectedBody);
        const formPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(tpl.id)}`, { method: 'PATCH', body: {
          name: `${tpl.name} 表单`, platform: peerForm.platform, format: peerForm.format, business_line: peerForm.business_line,
          body_md: peerForm.body_md, source_asset: peerForm.source_asset, structure: peerForm.structure, status: peerForm.status
        } });
        assert.equal(formPatch.status, 200, `${r8Case.key} PATCH 完整脱敏表单 ${formPatch.text.slice(0, 200)}`);
        r8CleanText(formPatch.text, [...markers, '参考模板：'], `${r8Case.key} PATCH 完整脱敏表单响应`);
        r8AssertView(formPatch.body.data.template, markers, expectedBody, `${r8Case.key} PATCH 完整脱敏表单响应`);
        assert.equal((await dbRow()).body_md, rawBody, 'PATCH 完整脱敏表单后库中原正文逐字保留');
        const peerForm2 = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((item) => item.id === tpl.id);
        const editedBody = `${expectedBody}\n\n## R8 PGlite 同事实质改写\nR8_PGLITE_EDIT_KEPT`;
        const bodyEdit = await peer.request(`/api/marketing/templates/${encodeURIComponent(tpl.id)}`, { method: 'PATCH', body: {
          name: peerForm2.name, platform: peerForm2.platform, format: peerForm2.format, business_line: peerForm2.business_line,
          body_md: editedBody, source_asset: peerForm2.source_asset, structure: peerForm2.structure, status: peerForm2.status
        } });
        assert.equal(bodyEdit.status, 200, `${r8Case.key} PATCH 实质改写 ${bodyEdit.text.slice(0, 200)}`);
        r8CleanText(bodyEdit.text, [...markers, '参考模板：'], `${r8Case.key} PATCH 实质改写响应`);
        assert.equal(bodyEdit.body.data.template.body_md, editedBody);
        const dbAfterEdit = await dbRow();
        assert.equal(dbAfterEdit.body_md, editedBody);
        assert.equal(dbAfterEdit.structure.meta.referenceTemplateId, r8Case.refId, '实质改写保留隐藏参考 ID');
        // POST：同事响应脱敏，归属人/管理员原样
        const postPayload = {
          name: `R8 PGlite ${r8Case.key} POST`, platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
          structure: { hook: 'R8 PGlite POST 结构', meta: { topicId: `mt_r8_pglite_post_${r8Case.key}`, referenceTemplateId: r8Case.refId, ...(r8Case.metaName === null ? {} : { referenceTemplateName: r8Case.metaName }) } },
          body_md: rawBody
        };
        const peerPost = await peer.request('/api/marketing/templates', { method: 'POST', body: postPayload });
        assert.equal(peerPost.status, 200, `${r8Case.key} 同事 POST ${peerPost.text.slice(0, 200)}`);
        r8CleanText(peerPost.text, [...markers, '参考模板：'], `${r8Case.key} 同事 POST 响应`);
        r8AssertView(peerPost.body.data.template, markers, expectedBody, `${r8Case.key} 同事 POST 响应`);
        assert.equal((await one(`SELECT body_md FROM marketing_private.marketing_templates WHERE id = $1`, [peerPost.body.data.template.id]))?.body_md, rawBody);
        for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
          const posted = await client.request('/api/marketing/templates', { method: 'POST', body: postPayload });
          assert.equal(posted.status, 200, `${r8Case.key} ${who} POST ${posted.text.slice(0, 200)}`);
          assert.equal(posted.body.data.template.body_md, rawBody);
          assert.equal(posted.body.data.template.structure.meta.referenceTemplateId, r8Case.refId);
          if (r8Case.metaName !== null) assert.equal(posted.body.data.template.structure.meta.referenceTemplateName, r8Case.metaName);
        }
        check(`r8_02_pglite_http_${r8Case.key}_all_surfaces_preserve_adjacent_prose`, true, JSON.stringify({ tplId: tpl.id }));
      }

      // 私有拆解主动分享：R8-01 CRLF 空行兜底 + R8-02 归一化标题紧邻正文（真实 SQL marketing_topic_share）
      const r8ShareCases = [
        {
          key: 'crlf-fallback-missing-name',
          meta: (topicId) => ({ topicId, referenceTemplateId: r8RefMultiId }),
          nl: '\r\n',
          annotation: 'R8 PGlite 历史旧标题\r\n历史续行',
          kept: 'R8 PGlite 普通正文第一段\r\n第二行\r\n\r\n## R8 PGlite 后续分节\r\nR8_PGLITE_SHARE_KEPT',
          adjacent: false,
          markers: [r8RefMultiId, r8RefMultiBody, 'R8 PGlite 历史旧标题', '历史续行']
        },
        {
          key: 'normalized-adjacent-multiline',
          meta: (topicId) => ({ topicId, referenceTemplateId: r8RefMultiId, referenceTemplateName: r8RefMultiTitle }),
          nl: '\n',
          annotation: r8RefMultiNorm,
          kept: '紧跟正文段落\n## R8 PGlite 后续分节\nR8_PGLITE_SHARE_KEPT_2',
          adjacent: true,
          markers: [r8RefMultiId, r8RefMultiBody, ...r8RefMultiTitle.split(/\r\n|\r|\n/), r8RefMultiNorm]
        },
        {
          key: 'normalized-adjacent-meta-missing',
          meta: (topicId) => ({ topicId, referenceTemplateId: r8RefSingleId }),
          nl: '\n',
          annotation: r8RefSingleNorm,
          kept: '紧跟正文段落\n## R8 PGlite 后续分节\nR8_PGLITE_SHARE_KEPT_3',
          adjacent: true,
          markers: [r8RefSingleId, r8RefSingleBody, r8RefSingleTitle, r8RefSingleNorm]
        }
      ];
      for (const r8ShareCase of r8ShareCases) {
        const nl = r8ShareCase.nl;
        const prefix = `# AI 拆解 · R8 PGlite 私有分享 ${r8ShareCase.key}${nl}${nl}> 生成方式：旧版${nl}`;
        const rawBody = r8ShareCase.adjacent
          ? `${prefix}> 参考模板：${r8ShareCase.annotation}${nl}${r8ShareCase.kept}`
          : `${prefix}> 参考模板：${r8ShareCase.annotation}${nl}${nl}${r8ShareCase.kept}`;
        const expectedBody = r8ShareCase.adjacent ? `${prefix}${r8ShareCase.kept}` : `${prefix}${nl}${r8ShareCase.kept}`;
        const topicId = `mt_r8_pglite_share_${r8ShareCase.key}`;
        const tplId = `ml_r8_pglite_share_${r8ShareCase.key}`;
        await sql(`INSERT INTO marketing_private.marketing_topics
          (id, title, source_type, platform, platform_item_id, source_url, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, shared_by, shared_at, business_line, status)
          VALUES ($1, $2, 'collection', 'douyin', $3, $4, 'demo_marketing', 'private', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', '', NULL, 'general', 'idea')`,
        [topicId, `R8 PGlite 私有分享选题 ${r8ShareCase.key}`, `r8-pglite-share-${r8ShareCase.key}`, `https://example.com/r8/pglite/share/${r8ShareCase.key}`]);
        await sql(`INSERT INTO marketing_private.marketing_templates
          (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by)
          VALUES ($1, $2, 'douyin', '分镜', 'general', 'active', $3::jsonb, $4, $5, 'private', 'demo_marketing', '市场部示例')`,
        [tplId, `AI拆解·R8 PGlite 私有分享 ${r8ShareCase.key}`, JSON.stringify({ breakdown: { hook3s: ['R8 PGlite 私有钩子'] }, meta: r8ShareCase.meta(topicId) }), rawBody, `topic:${topicId}`]);
        const sharedRes = await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: true } });
        assert.equal(sharedRes.status, 200, `${r8ShareCase.key} 分享 ${sharedRes.text.slice(0, 200)}`);
        assert.equal(sharedRes.body.data.topic.visibility, 'team');
        const persisted = await one(`SELECT visibility, structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [tplId]);
        assert.equal(persisted?.visibility, 'team');
        assert.equal(persisted?.body_md, expectedBody, `${r8ShareCase.key} 分享落库完整正文逐字保留`);
        assert.equal('referenceTemplateId' in (persisted?.structure?.meta || {}), false);
        assert.equal('referenceTemplateName' in (persisted?.structure?.meta || {}), false);
        r8CleanText(persisted?.body_md, [...r8ShareCase.markers, '参考模板：'], `${r8ShareCase.key} 分享落库正文`);
        for (const [label, res] of [
          ['同事列表', await peer.request('/api/marketing/templates')],
          ['同事 bootstrap', await peer.request('/api/marketing/bootstrap')],
          ['同事导出', await peer.request('/api/marketing/export?resource=templates&format=json')],
          ['同事复用', await peer.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} })]
        ]) {
          assert.equal(res.status, 200, `${r8ShareCase.key} 分享后${label} ${res.text.slice(0, 160)}`);
          r8CleanText(res.text, r8ShareCase.markers, `${r8ShareCase.key} 分享后${label}`);
        }
        const sharedPeerView = (await peer.request('/api/marketing/templates')).body.data.items.find((item) => item.id === tplId);
        r8AssertView(sharedPeerView, r8ShareCase.markers, expectedBody, `${r8ShareCase.key} 分享后同事列表`);
        check(`r8_pglite_share_${r8ShareCase.key}_byte_preserved`, true, JSON.stringify({ tplId }));
      }

      // marketing_save_breakdown 写入边界：归一化标题紧邻正文 / 历史 CRLF 兜底 / meta 与数据库标题不同 / meta 缺失
      const r8SqlActor = JSON.stringify({ id: 'demo_marketing', role: 'marketing' });
      const r8SqlCases = [
        { key: 'normalized-title', meta: { referenceTemplateId: r8RefMultiId, referenceTemplateName: r8RefMultiTitle }, annotation: r8RefMultiNorm, nl: '\n', adjacent: true,
          kept: '紧跟正文段落\n## R8 PGlite SQL 分节\nR8_PGLITE_SQL_KEPT', markers: [r8RefMultiId, r8RefMultiBody, ...r8RefMultiTitle.split(/\r\n|\r|\n/), r8RefMultiNorm] },
        { key: 'db-title-meta-differs', meta: { referenceTemplateId: r8RefMultiId, referenceTemplateName: 'R8 PGlite SQL 旧 meta 标题\n旧续行' }, annotation: r8RefMultiNorm, nl: '\n', adjacent: true,
          kept: '紧跟正文段落\n## R8 PGlite SQL 分节\nR8_PGLITE_SQL_KEPT', markers: [r8RefMultiId, r8RefMultiBody, 'R8 PGlite SQL 旧 meta 标题', '旧续行', r8RefMultiNorm] },
        { key: 'db-title-missing-meta', meta: { referenceTemplateId: r8RefSingleId }, annotation: r8RefSingleNorm, nl: '\n', adjacent: true,
          kept: '紧跟正文段落\n## R8 PGlite SQL 分节\nR8_PGLITE_SQL_KEPT', markers: [r8RefSingleId, r8RefSingleBody, r8RefSingleTitle, r8RefSingleNorm] },
        { key: 'crlf-fallback', meta: { referenceTemplateId: r8RefMultiId }, annotation: 'R8 PGlite SQL 历史旧标题\r\n历史续行', nl: '\r\n', adjacent: false,
          kept: 'R8_PGLITE_CRLF 正文第一段\r\n第二行\r\n\r\n## R8 PGlite SQL 分节\r\nR8_PGLITE_SQL_KEPT', markers: [r8RefMultiId, r8RefMultiBody, 'R8 PGlite SQL 历史旧标题', '历史续行'] }
      ];
      for (const r8SqlCase of r8SqlCases) {
        const r8SqlTargetId = `mt_r8_pglite_sql_target_${r8SqlCase.key}`;
        await sql(`INSERT INTO marketing_private.marketing_topics
          (id, title, source_type, platform, platform_item_id, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, business_line, status)
          VALUES ($1, $2, 'manual', 'douyin', '', 'demo_marketing', 'team', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', 'general', 'idea')`, [r8SqlTargetId, `R8 PGlite SQL 目标 ${r8SqlCase.key}`]);
        const nl = r8SqlCase.nl;
        const prefix = `# AI 拆解 · R8 PGlite SQL ${r8SqlCase.key}${nl}${nl}> 生成方式：旧版${nl}`;
        const rawBody = r8SqlCase.adjacent
          ? `${prefix}> 参考模板：${r8SqlCase.annotation}${nl}${r8SqlCase.kept}`
          : `${prefix}> 参考模板：${r8SqlCase.annotation}${nl}${nl}${r8SqlCase.kept}`;
        const expectedBody = r8SqlCase.adjacent ? `${prefix}${r8SqlCase.kept}` : `${prefix}${nl}${r8SqlCase.kept}`;
        const tplId = `ml_ai_r8_pglite_sql_${r8SqlCase.key}`;
        const doc = {
          name: `AI拆解·R8 PGlite SQL ${r8SqlCase.key}`, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
          structure: { breakdown: { hook3s: ['R8 PGlite SQL 钩子'] }, meta: { topicId: r8SqlTargetId, ...r8SqlCase.meta } },
          body_md: rawBody, source_asset: `topic:${r8SqlTargetId}`, updated_by: 'demo_marketing', updated_at: new Date(NOW_MS).toISOString()
        };
        const stripped = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
          r8SqlTargetId, tplId, JSON.stringify(doc), r8SqlActor
        ]));
        const stored = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [tplId]);
        assert.equal(stripped?.r?.template?.body_md, expectedBody, `${r8SqlCase.key} save RPC 返回正文逐字保留`);
        assert.equal('referenceTemplateId' in (stripped?.r?.template?.structure?.meta || {}), false);
        assert.equal('referenceTemplateName' in (stripped?.r?.template?.structure?.meta || {}), false);
        assert.equal(stored?.body_md, expectedBody, `${r8SqlCase.key} save RPC 落库正文逐字保留`);
        assert.equal('referenceTemplateId' in (stored?.structure?.meta || {}), false);
        r8CleanText(stored?.body_md, r8SqlCase.markers, `${r8SqlCase.key} save RPC 落库正文`);
        check(`r8_02_pglite_save_breakdown_${r8SqlCase.key}_byte_preserved`, true, JSON.stringify({ tplId }));
      }
    } finally {
      await r8Server.close();
    }
  }

  /* ============================== R9-01 PGlite SQL 与真实 BFF 完整 ECMAScript Unicode 空白回归 ============================== */
  {
    const r9Specimens = [
      { key: 'u3000-inner', title: 'R9甲\u3000乙', folded: 'R9甲 乙', nl: '\n' },
      { key: 'nbsp-inner', title: 'R9\u00A0NBSP\u00A0参考标题', folded: 'R9 NBSP 参考标题', nl: '\r\n' },
      { key: 'u3000-edges', title: '\u3000R9 首尾全角\u3000', folded: 'R9 首尾全角', nl: '\n' },
      { key: 'u2003-u2028', title: 'R9\u2003EM\u2028LS\u2029PS', folded: 'R9 EM LS PS', nl: '\r\n' },
      { key: 'raw-u3000', title: 'R9原样\u3000未折叠\u3000标题', folded: 'R9原样 未折叠 标题', nl: '\n' },
      { key: 'raw-nbsp-crlf', title: 'R9原样\u00A0NBSP\u00A0标题', folded: 'R9原样 NBSP 标题', nl: '\r\n' }
    ];
    const r9StripSql = async (body, name) => (await one(`SELECT marketing_private.strip_reference_annotation($1, $2) AS r`, [body, name]))?.r;
    const r9StripNamesSql = async (body, names) => (await one(`SELECT marketing_private.strip_reference_annotation_names($1, $2::text[]) AS r`, [body, names]))?.r;
    // 直调 JS 与两个 SQL 辅助函数：旧生成器折叠标注（U+0020）与原始未折叠标注、LF/CRLF、候选数组
    for (const s of r9Specimens) {
      const lineLabel = s.nl === '\n' ? 'lf' : 'crlf';
      const prose = ['紧跟正文第一行', '紧跟正文第二行', '', '## R9 后续分节', '分节正文'].join(s.nl);
      const prefix = `# AI 拆解 · R9-01 ${s.key}${s.nl}${s.nl}> 生成方式：旧版${s.nl}`;
      const expectedBody = `${prefix}${prose}`;
      for (const [kind, annotation] of [['folded', s.folded], ['raw', s.title]]) {
        const rawBody = `${prefix}> 参考模板：${annotation}${s.nl}${prose}`;
        const js = stripTemplateReferenceAnnotation(rawBody, s.title);
        const sqlSingle = await r9StripSql(rawBody, s.title);
        const sqlCandidates = await r9StripNamesSql(rawBody, ['R9 旧 meta 标题', s.title]);
        const sqlMissingMeta = await r9StripNamesSql(rawBody, ['', s.title]);
        const sqlNullMeta = await r9StripNamesSql(rawBody, [null, s.title]);
        const jsCandidates = stripTemplateReferenceAnnotation(rawBody, ['R9 旧 meta 标题', s.title]);
        check(`r9_01_pglite_sql_${s.key}_${kind}_${lineLabel}_helper_parity`,
          normalizeReferenceTitle(s.title) === s.folded
          && js === expectedBody && sqlSingle === expectedBody && sqlCandidates === expectedBody
          && sqlMissingMeta === expectedBody && sqlNullMeta === expectedBody && jsCandidates === expectedBody,
          JSON.stringify({ js, sqlSingle, sqlCandidates, sqlMissingMeta, sqlNullMeta }));
      }
    }
    // 视觉空行（仅含 U+3000/U+00A0/U+2003/U+2028 等 Unicode 空白）兜底路径：JS 与 SQL 行为一致并逐字保留
    for (const nl of ['\n', '\r\n']) {
      for (const visual of [
        { key: 'u3000', value: '\u3000' },
        { key: 'nbsp', value: '\u00A0' },
        { key: 'mixed', value: '\u3000\u00A0\u2003' },
        { key: 'u2028', value: '\u2028' }
      ]) {
        const rawBody = ['前文', '> 参考模板：R9 未知历史标题', '历史续行', visual.value, '普通正文第一行', '普通正文第二行', '', '## R9 后续分节', '分节正文'].join(nl);
        const expectedBody = ['前文', visual.value, '普通正文第一行', '普通正文第二行', '', '## R9 后续分节', '分节正文'].join(nl);
        const js = stripTemplateReferenceAnnotation(rawBody, '');
        const sqlBody = await r9StripSql(rawBody, '');
        check(`r9_01_pglite_visual_blank_${visual.key}_${nl === '\n' ? 'lf' : 'crlf'}_parity`,
          js === expectedBody && sqlBody === expectedBody,
          JSON.stringify({ js, sqlBody, expectedBody }));
      }
    }
    const r9Server = await startServer();
    try {
      const owner = await loginClient(r9Server.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const peer = await loginClient(r9Server.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
      const admin = await loginClient(r9Server.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
      const r9Stamp = '2026-12-26T00:00:00.000Z';
      for (const s of r9Specimens) {
        const nl = s.nl;
        const lineLabel = nl === '\n' ? 'lf' : 'crlf';
        const refId = `ml_r9_pglite_ref_${s.key}`;
        const refBody = `R9_PGLITE_REF_BODY_${s.key}`;
        await sql(`INSERT INTO marketing_private.marketing_templates
          (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by, created_at, updated_at)
          VALUES ($1, $2, 'douyin', '分镜', 'general', 'active', '{}'::jsonb, $3, '', 'private', 'demo_marketing', '市场部示例', $4, $4)`,
        [refId, s.title, refBody, r9Stamp]);
        for (const [kind, annotation] of [['folded', s.folded], ['raw', s.title]]) {
          const caseKey = `${s.key}-${kind}-${lineLabel}`;
          const prefix = `# AI 拆解 · R9 PGlite ${caseKey}${nl}${nl}> 生成方式：旧版${nl}`;
          const prose = ['R9 紧跟正文第一行', 'R9 紧跟正文第二行', '', '## R9 PGlite 后续分节', 'R9_PGLITE_SECTION_BODY'].join(nl);
          const rawBody = `${prefix}> 参考模板：${annotation}${nl}${prose}`;
          const expectedBody = `${prefix}${prose}`;
          const markers = [refId, refBody, s.title, s.folded, annotation].filter(Boolean);
          const cleanText = (text, label, withPrefix = false) => {
            for (const marker of [...markers, ...(withPrefix ? ['参考模板：'] : [])]) {
              assert.equal(String(text).includes(marker), false, `${caseKey} ${label} 不得出现 ${marker}`);
            }
          };
          const assertView = (item, label) => {
            assert.ok(item, `${caseKey} ${label} 模板应存在`);
            assert.equal(item.body_md, expectedBody, `${caseKey} ${label} 正文逐字保留`);
            const meta = item.structure?.meta || {};
            assert.equal('referenceTemplateId' in meta, false, `${caseKey} ${label} 不含 referenceTemplateId`);
            assert.equal('referenceTemplateName' in meta, false, `${caseKey} ${label} 不含 referenceTemplateName`);
            cleanText(JSON.stringify(item), label, true);
          };
          const assertOwner = (item, body, label) => {
            assert.ok(item, `${caseKey} ${label} 模板应存在`);
            assert.equal(item.body_md, body, `${caseKey} ${label} 正文逐字保留`);
            assert.equal(item.structure.meta.referenceTemplateId, refId, `${caseKey} ${label} 保留参考 ID`);
            assert.equal(item.structure.meta.referenceTemplateName, s.title, `${caseKey} ${label} 保留原 Unicode 参考标题`);
          };
          const targetTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
            title: `R9 PGlite 目标 ${caseKey}`, source_type: 'manual', platform: 'douyin', business_line: 'general'
          } });
          assert.equal(targetTopicRes.status, 200, targetTopicRes.text.slice(0, 200));
          const targetTopicId = targetTopicRes.body.data.topic.id;
          const tplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
            name: `AI拆解·R9 PGlite ${caseKey}`, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
            source_asset: `topic:${targetTopicId}`,
            structure: { breakdown: { hook3s: ['R9 PGlite 钩子'] }, meta: { topicId: targetTopicId, referenceTemplateId: refId, referenceTemplateName: s.title } },
            body_md: rawBody
          } });
          assert.equal(tplRes.status, 200, tplRes.text.slice(0, 240));
          const tpl = tplRes.body.data.template;
          assert.equal(tpl.body_md, rawBody, `${caseKey} 归属人写入原正文应原样落库`);
          const dbRow = () => one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [tpl.id]);
          assert.equal((await dbRow()).body_md, rawBody);
          // 读取出口：非归属同事列表 / bootstrap / JSON 与 CSV 导出 / 复用
          const peerList = await peer.request('/api/marketing/templates');
          const peerBoot = await peer.request('/api/marketing/bootstrap');
          const peerExportJson = await peer.request('/api/marketing/export?resource=templates&format=json');
          const peerExportCsv = await peer.request('/api/marketing/export?resource=templates&format=csv');
          for (const [label, res] of [['列表', peerList], ['bootstrap', peerBoot], ['JSON 导出', peerExportJson], ['CSV 导出', peerExportCsv]]) {
            assert.equal(res.status, 200, `${caseKey} 同事${label} ${res.text.slice(0, 160)}`);
            cleanText(res.text, `同事${label}`);
          }
          assertView((peerList.body.data.items || []).find((item) => item.id === tpl.id), '同事列表');
          assertView((peerBoot.body.data.templates || []).find((item) => item.id === tpl.id), '同事 bootstrap');
          assertView((peerExportJson.body.items || []).find((item) => item.id === tpl.id), '同事 JSON 导出');
          const peerReuse = await peer.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
          assert.equal(peerReuse.status, 200, `${caseKey} 同事复用 ${peerReuse.text.slice(0, 160)}`);
          cleanText(peerReuse.text, '同事复用');
          assertView(peerReuse.body.data.template, '同事复用');
          // 归属人/管理员原元数据与正文逐字保留
          for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
            const listRes = await client.request('/api/marketing/templates');
            const bootRes = await client.request('/api/marketing/bootstrap');
            assertOwner((listRes.body.data.items || []).find((item) => item.id === tpl.id), rawBody, `${who}列表`);
            assertOwner((bootRes.body.data.templates || []).find((item) => item.id === tpl.id), rawBody, `${who}bootstrap`);
          }
          // PATCH：仅 {name} / 完整脱敏表单：响应脱敏，库中原正文与元数据逐字保留
          const rename = await peer.request(`/api/marketing/templates/${encodeURIComponent(tpl.id)}`, { method: 'PATCH', body: { name: `${tpl.name} 改名` } });
          assert.equal(rename.status, 200, `${caseKey} PATCH {name} ${rename.text.slice(0, 200)}`);
          cleanText(rename.text, 'PATCH {name} 响应');
          assertView(rename.body.data.template, 'PATCH {name} 响应');
          assert.equal((await dbRow()).body_md, rawBody, 'PATCH {name} 后库中原正文逐字保留');
          const peerForm = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((item) => item.id === tpl.id);
          assert.equal(peerForm.body_md, expectedBody);
          const formPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(tpl.id)}`, { method: 'PATCH', body: {
            name: `${tpl.name} 表单`, platform: peerForm.platform, format: peerForm.format, business_line: peerForm.business_line,
            body_md: peerForm.body_md, source_asset: peerForm.source_asset, structure: peerForm.structure, status: peerForm.status
          } });
          assert.equal(formPatch.status, 200, `${caseKey} PATCH 完整脱敏表单 ${formPatch.text.slice(0, 200)}`);
          cleanText(formPatch.text, 'PATCH 完整脱敏表单响应');
          assertView(formPatch.body.data.template, 'PATCH 完整脱敏表单响应');
          const afterForm = await dbRow();
          assert.equal(afterForm.body_md, rawBody, 'PATCH 完整脱敏表单后库中原正文逐字保留');
          assert.equal(afterForm.structure.meta.referenceTemplateId, refId);
          assert.equal(afterForm.structure.meta.referenceTemplateName, s.title);
          // PATCH 实质改写正文：保存新正文并保留隐藏参考元数据
          const peerForm2 = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((item) => item.id === tpl.id);
          const editedBody = `${expectedBody}${nl}${nl}## R9 PGlite 同事实质改写${nl}R9_PGLITE_EDIT_KEPT`;
          const bodyEdit = await peer.request(`/api/marketing/templates/${encodeURIComponent(tpl.id)}`, { method: 'PATCH', body: {
            name: peerForm2.name, platform: peerForm2.platform, format: peerForm2.format, business_line: peerForm2.business_line,
            body_md: editedBody, source_asset: peerForm2.source_asset, structure: peerForm2.structure, status: peerForm2.status
          } });
          assert.equal(bodyEdit.status, 200, `${caseKey} PATCH 实质改写 ${bodyEdit.text.slice(0, 200)}`);
          cleanText(bodyEdit.text, 'PATCH 实质改写响应');
          assert.equal(bodyEdit.body.data.template.body_md, editedBody);
          const afterEdit = await dbRow();
          assert.equal(afterEdit.body_md, editedBody);
          assert.equal(afterEdit.structure.meta.referenceTemplateId, refId);
          assert.equal(afterEdit.structure.meta.referenceTemplateName, s.title);
          // POST：同事响应脱敏，归属人/管理员原样
          const postPayload = {
            name: `R9 PGlite ${caseKey} POST`, platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
            structure: { hook: 'R9 PGlite POST 结构', meta: { topicId: `mt_r9_pglite_post_${caseKey}`, referenceTemplateId: refId, referenceTemplateName: s.title } },
            body_md: rawBody
          };
          const peerPost = await peer.request('/api/marketing/templates', { method: 'POST', body: postPayload });
          assert.equal(peerPost.status, 200, `${caseKey} 同事 POST ${peerPost.text.slice(0, 200)}`);
          cleanText(peerPost.text, '同事 POST 响应');
          assertView(peerPost.body.data.template, '同事 POST 响应');
          assert.equal((await one(`SELECT body_md FROM marketing_private.marketing_templates WHERE id = $1`, [peerPost.body.data.template.id]))?.body_md, rawBody);
          for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
            const posted = await client.request('/api/marketing/templates', { method: 'POST', body: postPayload });
            assert.equal(posted.status, 200, `${caseKey} ${who} POST ${posted.text.slice(0, 200)}`);
            assertOwner(posted.body.data.template, rawBody, `${who} POST`);
          }
          // 私有拆解主动分享：落库与分享后同事读取逐字保留紧邻正文
          const shareTopicId = `mt_r9_pglite_share_${caseKey}`;
          await sql(`INSERT INTO marketing_private.marketing_topics
            (id, title, source_type, platform, platform_item_id, source_url, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, shared_by, shared_at, business_line, status)
            VALUES ($1, $2, 'collection', 'douyin', $3, $4, 'demo_marketing', 'private', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', '', NULL, 'general', 'idea')`,
          [shareTopicId, `R9 PGlite 私有分享 ${caseKey}`, `r9-pglite-share-${caseKey}`, `https://example.com/r9/pglite/share/${caseKey}`]);
          const shareTplId = `ml_r9_pglite_share_${caseKey}`;
          await sql(`INSERT INTO marketing_private.marketing_templates
            (id, name, platform, format, business_line, status, structure, body_md, source_asset, visibility, owner_id, updated_by)
            VALUES ($1, $2, 'douyin', '分镜', 'general', 'active', $3::jsonb, $4, $5, 'private', 'demo_marketing', '市场部示例')`,
          [shareTplId, `AI拆解·R9 PGlite 私有分享 ${caseKey}`, JSON.stringify({ breakdown: { hook3s: ['R9 PGlite 私有钩子'] }, meta: { topicId: shareTopicId, referenceTemplateId: refId, referenceTemplateName: s.title } }), rawBody, `topic:${shareTopicId}`]);
          const sharedRes = await owner.request(`/api/marketing/topics/${shareTopicId}/share`, { method: 'POST', body: { shared: true } });
          assert.equal(sharedRes.status, 200, `${caseKey} 分享 ${sharedRes.text.slice(0, 200)}`);
          assert.equal(sharedRes.body.data.topic.visibility, 'team');
          const persisted = await one(`SELECT visibility, structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [shareTplId]);
          assert.equal(persisted?.visibility, 'team');
          assert.equal(persisted?.body_md, expectedBody, `${caseKey} 分享落库完整正文逐字保留`);
          assert.equal('referenceTemplateId' in (persisted?.structure?.meta || {}), false);
          assert.equal('referenceTemplateName' in (persisted?.structure?.meta || {}), false);
          cleanText(persisted?.body_md, '分享落库正文', true);
          const sharedPeerView = (await peer.request('/api/marketing/templates')).body.data.items.find((item) => item.id === shareTplId);
          assertView(sharedPeerView, '分享后同事列表');
          // marketing_save_breakdown 写入边界（meta 标题原 Unicode / meta 缺失仅库名）
          for (const [saveKind, saveMeta] of [
            ['meta-name', { referenceTemplateId: refId, referenceTemplateName: s.title }],
            ['db-name-only', { referenceTemplateId: refId }]
          ]) {
            const saveTargetId = `mt_r9_pglite_save_target_${caseKey}_${saveKind}`;
            await sql(`INSERT INTO marketing_private.marketing_topics
              (id, title, source_type, platform, platform_item_id, owner_id, visibility, captured_by, captured_by_name, created_by, created_by_name, business_line, status)
              VALUES ($1, $2, 'manual', 'douyin', '', 'demo_marketing', 'team', 'demo_marketing', '市场部示例', 'demo_marketing', '市场部示例', 'general', 'idea')`,
            [saveTargetId, `R9 PGlite save 目标 ${caseKey} ${saveKind}`]);
            const saveTplId = `ml_ai_r9_pglite_save_${caseKey}_${saveKind}`;
            const doc = {
              name: `AI拆解·R9 PGlite save ${caseKey} ${saveKind}`, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
              structure: { breakdown: { hook3s: ['R9 PGlite save 钩子'] }, meta: { topicId: saveTargetId, ...saveMeta } },
              body_md: rawBody, source_asset: `topic:${saveTargetId}`, updated_by: 'demo_marketing', updated_at: new Date(NOW_MS).toISOString()
            };
            const saved = await withRole('marketing_bff', () => one(`SELECT public.marketing_save_breakdown($1,$2,$3::jsonb,$4::jsonb) AS r`, [
              saveTargetId, saveTplId, JSON.stringify(doc), JSON.stringify({ id: 'demo_marketing', role: 'marketing' })
            ]));
            const stored = await one(`SELECT structure, body_md FROM marketing_private.marketing_templates WHERE id = $1`, [saveTplId]);
            assert.equal(saved?.r?.template?.body_md, expectedBody, `${caseKey} save RPC ${saveKind} 返回正文逐字保留`);
            assert.equal('referenceTemplateId' in (saved?.r?.template?.structure?.meta || {}), false);
            assert.equal('referenceTemplateName' in (saved?.r?.template?.structure?.meta || {}), false);
            assert.equal(stored?.body_md, expectedBody, `${caseKey} save RPC ${saveKind} 落库正文逐字保留`);
            assert.equal('referenceTemplateId' in (stored?.structure?.meta || {}), false);
            cleanText(stored?.body_md, `save RPC ${saveKind} 落库正文`, true);
            assert.equal(stored?.body_md.includes(annotation), false);
          }
          check(`r9_01_pglite_http_${caseKey}_all_surfaces_preserve_adjacent_prose`, true, JSON.stringify({ tplId: tpl.id }));
        }
      }
    } finally {
      await r9Server.close();
    }
  }

  await db.exec(rollbackSql);
  await db.exec(rollbackSql);
  const leftFns = await one(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname LIKE 'marketing\\_%'`);
  const leftSchema = await one(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname='marketing_private'`);
  const leftRole = await one(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname='marketing_bff'`);
  check('rollback_removes_all_marketing_objects', leftFns.n === 0 && leftSchema.n === 0 && leftRole.n === 0, JSON.stringify({ leftFns, leftSchema, leftRole }));
  const legacyTask = await one(`SELECT title FROM assessment_private.legacy_tasks WHERE id='legacy-1'`);
  check('rollback_keeps_existing_assessment_objects', legacyTask?.title === '既有任务不动');
  const legacyAnon = await withRole('anon', () => one(`SELECT value FROM public.assessment_legacy_kv WHERE key='k'`));
  check('migration_does_not_revoke_unrelated_legacy_grants', legacyAnon?.value === 'v');

  // 回滚后重跑迁移仍幂等可用（支持重新上线）
  await db.exec(migrationSql);
  const reapplied = await withRole('marketing_bff', () => one(`SELECT public.marketing_list('topics') AS r`));
  check('migration_reapply_after_rollback', Array.isArray(reapplied.r) && reapplied.r.length === 0);

  console.log(`\nALL PASSED: ${passed} checks (rpc calls in BFF runs: ${rpcCalls})`);
} finally {
  await db.close();
}
