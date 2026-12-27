/**
 * 事项 86 · 会议纪要 / 持久化白板图 / 折叠逐字文稿 —— 真实 SQL + 真实 BFF 集成验证共用套件。
 * 由 test/meeting-notes-db.mjs（PGlite）与 test/meeting-notes-native-db.mjs（原生 PostgreSQL）复用。
 *
 * 覆盖：
 *   1) 迁移两次执行幂等；RLS 开启且零 policy；schema/表/序列/函数权限全部收回；
 *   2) 8 个 RPC 最小权限矩阵（anon/authenticated/service_role/marketing_bff/crm_pool_bff 全拒绝，
 *      director/manager/ingester 仅可执行各自对应 RPC；SECURITY DEFINER + search_path=pg_catalog）；
 *   3) 真实 createTasksUpstream → 伪 PostgREST → 真实 SQL RPC → 真实 BFF 全链路（总监/经理/白名单市场部/非白名单/教练）；
 *   4) 经理端 SQL 层硬性 visibility='team'：director_only 列表/详情/配图字节一律拒绝；关联任务统计绝不计入 draft / director_only；
 *   5) 总监一键公开/撤回立即生效；重跑同步（未带 forceVisibility）绝不覆盖总监手动锁定；显式 forceVisibility 才可覆盖；
 *   6) 回滚脚本连跑两次幂等且保留既有任务数据，恢复原始任务函数与约束；正向重迁无损通过。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  prepareMeetingNote, triageMeetingNote, finalizeMeetingIngestPayload, parseAllowedAssetUrl, collectMeetingReviewText
} from '../src/meeting-notes-core.mjs';
import { runSync } from '../scripts/sync-getnote-meetings.mjs';
import { createTasksUpstream } from '../src/tasks-upstream.mjs';
import { createHandler } from '../src/http-app.mjs';
import { hashPassword } from '../src/auth-core.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { createDemoBoardPng } from './support/meeting-notes-mock.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'MeetingDbPersist2026';
const API_KEY = 'test-meeting-notes-anon-key';
const DIRECTOR_TOKEN = 'test-director-reader-jwt';
const MANAGER_TOKEN = 'test-manager-reader-jwt';

const PUBLIC_RPCS = [
  ['assessment_ingest_meeting_note', 'public.assessment_ingest_meeting_note(jsonb)', 'assessment_task_ingester',
    "SELECT public.assessment_ingest_meeting_note('{}'::jsonb) AS r"],
  ['assessment_director_meetings_list', 'public.assessment_director_meetings_list(text)', 'assessment_director_reader',
    "SELECT public.assessment_director_meetings_list('all'::text) AS r"],
  ['assessment_director_meeting_detail', 'public.assessment_director_meeting_detail(text)', 'assessment_director_reader',
    "SELECT public.assessment_director_meeting_detail('nonexistent_note'::text) AS r"],
  ['assessment_director_meeting_mutate', 'public.assessment_director_meeting_mutate(text, jsonb)', 'assessment_director_reader',
    "SELECT public.assessment_director_meeting_mutate('bad'::text, '{}'::jsonb) AS r"],
  ['assessment_director_meeting_asset_get', 'public.assessment_director_meeting_asset_get(text, text)', 'assessment_director_reader',
    "SELECT public.assessment_director_meeting_asset_get('nonexistent_note'::text, 'asset_abcdef'::text) AS r"],
  ['assessment_manager_meetings_list', 'public.assessment_manager_meetings_list(text, integer)', 'assessment_manager_reader',
    "SELECT public.assessment_manager_meetings_list('nobody'::text, 10) AS r"],
  ['assessment_manager_meeting_detail', 'public.assessment_manager_meeting_detail(text, text)', 'assessment_manager_reader',
    "SELECT public.assessment_manager_meeting_detail('nonexistent_note'::text, 'nobody'::text) AS r"],
  ['assessment_manager_meeting_asset_get', 'public.assessment_manager_meeting_asset_get(text, text)', 'assessment_manager_reader',
    "SELECT public.assessment_manager_meeting_asset_get('nonexistent_note'::text, 'asset_abcdef'::text) AS r"]
];
const RPC_ROLE_MATRIX = [
  ['anon', false], ['authenticated', false], ['service_role', false], ['marketing_bff', false], ['crm_pool_bff', false],
  ['assessment_director_reader', false], ['assessment_manager_reader', false], ['assessment_task_ingester', false]
];

function createDb(adapter) {
  let chain = Promise.resolve();
  const enqueue = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };
  const rawQuery = async (sql, params) => (await adapter.query(sql, params)).rows;
  const rawExec = (sql) => adapter.exec(sql);
  const q = (sql, params) => enqueue(() => rawQuery(sql, params));
  const exec = (sql) => enqueue(() => rawExec(sql));
  const one = async (sql, params) => (await q(sql, params))[0];
  const withRaw = (role, fn) => enqueue(async () => {
    await rawExec(`SET ROLE ${role}`);
    try {
      return await fn({
        query: rawQuery,
        exec: rawExec,
        one: async (sql, params) => (await rawQuery(sql, params))[0]
      });
    } finally {
      await rawExec('RESET ROLE');
    }
  });
  return { q, exec, one, withRaw: (role, fn) => withRaw(role, fn), enqueue };
}

function sameStats(stats, expected) {
  return Boolean(stats) && Object.entries(expected).every(([key, value]) => stats[key] === value)
    && Object.keys(stats).length === Object.keys(expected).length;
}

function buildAuthSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '0f1e2d3c4b5a69788796a5b4c3d2e1f0' });
  seed.auth = {
    demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_a: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

function buildMeetingNotePayload({ noteId, title, summaryText, transcriptText, imageUrl, imageAlt = '会议白板图' }) {
  const imageLine = imageUrl ? `\n![${imageAlt}](${imageUrl})\n` : '\n';
  const content = `### 📑 智能总结\n\n#### 录音信息\n- **录音时间**：2026-12-26 16:00:24 ～ 2026-12-26 16:25:28\n- **时长**：约 25 分钟\n- **参与人数**：约 3 人\n- **内容类型**：工作会议\n${imageLine}\n#### 录音总结\n\n${summaryText}\n\n### 📅 章节概要\n\n[00:00:00](https://getnotes.seek:0) **开场与业绩同步**\n\n明确本月业绩目标与跟进节奏。\n\n### ✨ 金句精选\n\n- “闭馆期营销排班确认（合成）。” (执行策略)\n\n### 📋 待办事项\n\n- 会议主导者：整理录音发给大家（不应与总监下发任务混淆）。`;
  const note = {
    note_id: noteId,
    display_title: title,
    note_url: `https://www.biji.com/note/${noteId}`,
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00', record_updated_at: '2026-12-27T11:12:07+08:00' },
    attachments: [{ type: 'audio', duration: 1504332 }],
    chapter_timeline: { items: [{ start_ms: 0, title: '开场与业绩同步' }, { start_ms: 85000, title: '线上发声与开馆活动' }] },
    content,
    audio: { original: transcriptText }
  };
  const prepared = prepareMeetingNote(note);
  const triage = triageMeetingNote({ title, content, transcript: transcriptText });
  const downloadedAssets = [];
  let imageBase64 = null;
  if (imageUrl) {
    const allowed = prepared.imagePlan.allowed.find((item) => item.sourceUrl === parseAllowedAssetUrl(imageUrl));
    if (allowed) {
      const png = createDemoBoardPng();
      imageBase64 = png.toString('base64');
      downloadedAssets.push({
        ...allowed,
        mimeType: 'image/png',
        byteSize: png.length,
        sha256: createHash('sha256').update(png).digest('hex'),
        contentBase64: imageBase64
      });
    }
  }
  const finalized = finalizeMeetingIngestPayload(prepared, { downloadedAssets, triage, contentComplete: true });
  return { prepared, triage, payload: finalized.payload, assetId: prepared.imagePlan.allowed[0]?.assetId || null, imageBase64 };
}

/** 构造 GetNote 原始笔记对象（音频原稿可控为空以覆盖 transcript 子命令回退路径） */
function buildRawMeetingNote({
  noteId, title, summaryText, transcriptText = '', imageUrls = [], audioOriginal = null, chapterTitles = ['开场与业绩同步']
}) {
  const imageLines = imageUrls.map((url, index) => `![会议白板图${index + 1}](${url})`).join('\n\n');
  const content = `### 📑 智能总结\n\n#### 录音信息\n- **录音时间**：2026-12-26 16:00:24 ～ 2026-12-26 16:25:28\n- **时长**：约 25 分钟\n- **参与人数**：约 3 人\n- **内容类型**：工作会议\n${imageLines ? `\n${imageLines}\n` : ''}\n#### 录音总结\n\n${summaryText}\n\n### 📅 章节概要\n\n[00:00:00](https://getnotes.seek:0) **开场与业绩同步**\n\n明确本月业绩目标与跟进节奏。\n\n### ✨ 金句精选\n\n- “闭馆期营销排班确认（合成）。” (执行策略)`;
  return {
    note_id: noteId,
    display_title: title,
    note_url: `https://www.biji.com/note/${noteId}`,
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00', record_updated_at: '2026-12-27T11:12:07+08:00' },
    attachments: [{ type: 'audio', duration: 1504332 }],
    chapter_timeline: { items: chapterTitles.map((chapterTitle, index) => ({ start_ms: index * 85000, title: chapterTitle })) },
    content,
    audio: { original: audioOriginal === null ? transcriptText : audioOriginal }
  };
}

/* ------------------------- 伪 PostgREST 传输：真实执行 SQL RPC（按令牌切换最小权限角色） ------------------------- */
const RPC_SQL = Object.freeze({
  assessment_director_tasks_list: { args: [], sql: 'SELECT public.assessment_director_tasks_list() AS data' },
  assessment_director_task_mutate: { args: ['p_action', 'p_payload'], json: ['p_payload'], sql: 'SELECT public.assessment_director_task_mutate($1::text, $2::jsonb) AS data' },
  assessment_manager_tasks_list: { args: ['p_actor_id'], sql: 'SELECT public.assessment_manager_tasks_list($1::text) AS data' },
  assessment_manager_task_submit: { args: ['p_task_id', 'p_actor_id', 'p_submit_note', 'p_evidence'], sql: 'SELECT public.assessment_manager_task_submit($1::uuid, $2::text, $3::text, $4::text) AS data' },
  assessment_director_meetings_list: { args: ['p_filter'], sql: 'SELECT public.assessment_director_meetings_list($1::text) AS data' },
  assessment_director_meeting_detail: { args: ['p_note_id'], sql: 'SELECT public.assessment_director_meeting_detail($1::text) AS data' },
  assessment_director_meeting_mutate: { args: ['p_action', 'p_payload'], json: ['p_payload'], sql: 'SELECT public.assessment_director_meeting_mutate($1::text, $2::jsonb) AS data' },
  assessment_director_meeting_asset_get: { args: ['p_note_id', 'p_asset_id'], sql: 'SELECT public.assessment_director_meeting_asset_get($1::text, $2::text) AS data' },
  assessment_manager_meetings_list: { args: ['p_actor_id', 'p_limit'], sql: 'SELECT public.assessment_manager_meetings_list($1::text, $2::integer) AS data' },
  assessment_manager_meeting_detail: { args: ['p_note_id', 'p_actor_id'], sql: 'SELECT public.assessment_manager_meeting_detail($1::text, $2::text) AS data' },
  assessment_manager_meeting_asset_get: { args: ['p_note_id', 'p_asset_id'], sql: 'SELECT public.assessment_manager_meeting_asset_get($1::text, $2::text) AS data' }
});

function createPglikeFetch(db) {
  const stats = { rpcCalls: 0 };
  const fetchImpl = async (url, init) => {
    const target = new URL(String(url));
    const match = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(target.pathname);
    if (!match || target.hostname !== 'example.supabase.co') {
      return Response.json({ code: '404', message: 'not found' }, { status: 404 });
    }
    if (init?.headers?.apikey !== API_KEY) {
      return Response.json({ code: '42501', message: 'invalid api key' }, { status: 401 });
    }
    const auth = String(init?.headers?.Authorization || '');
    const role = auth === `Bearer ${DIRECTOR_TOKEN}` ? 'assessment_director_reader'
      : auth === `Bearer ${MANAGER_TOKEN}` ? 'assessment_manager_reader' : '';
    if (!role) return Response.json({ code: '42501', message: 'invalid token' }, { status: 401 });
    const spec = RPC_SQL[match[1]];
    if (!spec) return Response.json({ code: '42883', message: 'unknown rpc' }, { status: 404 });
    const body = JSON.parse(init.body || '{}');
    const values = spec.args.map((name) => {
      const value = body[name];
      if (value === undefined || value === null) return null;
      return (spec.json || []).includes(name) ? JSON.stringify(value) : String(value);
    });
    return db.withRaw(role, async (tx) => {
      stats.rpcCalls += 1;
      try {
        const rows = await tx.query(spec.sql, values);
        return Response.json(rows[0]?.data ?? null, { status: 200, headers: { 'content-type': 'application/json' } });
      } catch (error) {
        const code = String(error?.code || 'XX000');
        const status = code === '42501' ? 403 : code === 'P0002' ? 404 : code === '40001' ? 409 : code === '23514' ? 400 : code === '22023' ? 400 : 400;
        return Response.json({ code, message: error?.message || 'rpc error', details: null, hint: null }, { status, headers: { 'content-type': 'application/json' } });
      }
    });
  };
  return { fetchImpl, stats };
}

async function startBff(db, fetchImpl) {
  const store = createMemoryStore(buildAuthSeed());
  const tasksUpstream = createTasksUpstream({
    baseUrl: 'https://example.supabase.co', apiKey: API_KEY,
    tokens: { director: DIRECTOR_TOKEN, manager: MANAGER_TOKEN },
    fetchImpl, timeoutMs: 30000
  });
  const handler = createHandler({
    store,
    config: {
      secret: 'test-meeting-notes-db-secret', pepper: '', staticDir: join(ROOT, 'dist-web'), performanceDir: join(ROOT, 'performance'),
      tasksUpstream, tasksViewerPhones: ['13800000006'],
      adminPhones: ['13800000000'], managerPhones: ['13800000004', '13800000005'],
      marketingPhones: ['13800000006', '13800000007'],
      localPublicMount: true, sessionCacheTtlMs: 0, sessionTtlMs: 365 * 86400 * 1000
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function login(phone) {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, password: TEST_PASSWORD }) });
    assert.equal(res.status, 200, `BFF login ${phone}`);
    const json = await res.json();
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    return {
      user: json.data.user,
      async request(path, { method = 'GET', body } = {}) {
        const response = await fetch(`${base}${path}`, {
          method, headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
        const buffer = Buffer.from(await response.arrayBuffer());
        let payload = null;
        try { payload = JSON.parse(buffer.toString('utf8')); } catch { payload = null; }
        return { status: response.status, headers: response.headers, body: payload, buffer, text: buffer.toString('utf8') };
      }
    };
  }
  return { base, login, close: () => new Promise((resolve) => server.close(resolve)) };
}

export async function runMeetingNotesDbSuite(adapter, { label = 'db', pgConnectionString = '' } = {}) {
  let passed = 0;
  function check(name, cond, detail = '') {
    if (!cond) throw new Error(`FAIL ${name} ${detail}`);
    passed += 1;
    console.log(`PASS ${name}${detail ? ' :: ' + detail : ''}`);
  }
  const db = createDb(adapter);
  const migrationSql = await readFile(join(ROOT, 'sql/20261227_tasks_meeting_notes.sql'), 'utf8');
  const rollbackSql = await readFile(join(ROOT, 'deploy/tasks-meeting-notes-rollback.sql'), 'utf8');
  const tasksSql = await readFile(join(ROOT, 'deploy/tasks-upstream.sql'), 'utf8');

  /* -------------------- 0. 前置角色 + 既有任务盯办迁移 -------------------- */
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE ROLE authenticator;
    CREATE ROLE assessment_director_reader NOLOGIN NOINHERIT;
    CREATE ROLE assessment_manager_reader NOLOGIN NOINHERIT;
    CREATE ROLE marketing_bff NOLOGIN NOINHERIT;
    CREATE ROLE crm_pool_bff NOLOGIN NOINHERIT;
    GRANT assessment_director_reader, assessment_manager_reader, marketing_bff, crm_pool_bff TO authenticator;
  `);
  await db.exec(tasksSql);
  await db.exec(migrationSql);
  await db.exec(migrationSql);
  check('migration_idempotent_twice', true);

  /* -------------------- 1. 表 / RLS / 零 policy / 权限矩阵 -------------------- */
  const tableRows = await db.q(`SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'assessment_private' AND c.relkind = 'r' AND c.relname IN ('meeting_notes', 'meeting_note_assets') ORDER BY c.relname`);
  check('meeting_tables_created', tableRows.length === 2 && tableRows.every((row) => row.relrowsecurity === true), tableRows.map((r) => r.relname).join(','));
  const policies = await db.q(`SELECT policyname FROM pg_policies WHERE schemaname = 'assessment_private' AND tablename IN ('meeting_notes', 'meeting_note_assets')`);
  check('no_rls_policies_default_deny', policies.length === 0);
  const guards = ['anon', 'authenticated', 'service_role', 'marketing_bff', 'crm_pool_bff', 'assessment_director_reader', 'assessment_manager_reader', 'assessment_task_ingester'];
  for (const role of guards) {
    const usage = await db.one(`SELECT has_schema_privilege($1, 'assessment_private', 'USAGE') AS allowed`, [role]);
    check(`deny_schema_usage_${role}`, usage.allowed === false);
    for (const table of ['meeting_notes', 'meeting_note_assets']) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        const leaks = await db.q(`SELECT 1 FROM (SELECT has_table_privilege($1, $2, $3) AS ok) s WHERE ok`, [role, `assessment_private.${table}`, priv]);
        check(`deny_${priv}_${table}_${role}`, leaks.length === 0);
      }
    }
  }
  for (const [rpc, signature, owner] of PUBLIC_RPCS) {
    for (const [role, expected] of RPC_ROLE_MATRIX) {
      const shouldAllow = role === owner;
      assert.equal(expected, false);
      const row = await db.one(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS allowed`, [role, signature]);
      check(`function_matrix_${rpc}_${role}`, row.allowed === shouldAllow, `${shouldAllow ? 'allow' : 'deny'}`);
    }
    const meta = await db.one(`SELECT p.prosecdef, coalesce('search_path=pg_catalog' = ANY(p.proconfig), false) AS safe_search_path FROM pg_proc p WHERE p.oid = $1::regprocedure`, [signature]);
    check(`security_definer_${rpc}`, meta?.prosecdef === true && meta?.safe_search_path === true);
  }
  // 真实 SET ROLE 切换执行：越权角色一律 permission denied
  for (const [rpc, , owner, statement] of PUBLIC_RPCS) {
    for (const role of ['anon', 'authenticated', 'service_role', 'marketing_bff', 'crm_pool_bff']) {
      let denied = false;
      try {
        await db.withRaw(role, async (tx) => { await tx.query(statement); });
      } catch (error) {
        denied = /permission denied/i.test(String(error?.message || ''));
      }
      check(`real_deny_${rpc}_${role}`, denied);
    }
    // 非归属的最小权限角色互相隔离
    for (const other of ['assessment_director_reader', 'assessment_manager_reader', 'assessment_task_ingester']) {
      if (other === owner) continue;
      let denied = false;
      try {
        await db.withRaw(other, async (tx) => { await tx.query(statement); });
      } catch (error) {
        denied = /permission denied/i.test(String(error?.message || ''));
      }
      check(`real_cross_deny_${rpc}_${other}`, denied);
    }
  }
  for (const role of guards) {
    let denied = false;
    try {
      await db.withRaw(role, async (tx) => { await tx.query('SELECT note_id FROM assessment_private.meeting_notes LIMIT 1'); });
    } catch (error) {
      denied = /permission denied/i.test(String(error?.message || ''));
    }
    check(`real_table_select_denied_${role}`, denied);
  }

  /* -------------------- 2. 任务口径兼容 & 种子数据 -------------------- */
  await db.exec(`
    INSERT INTO assessment_private.task_assignees (user_id, name, role, aliases, active, sort_order) VALUES
      ('demo_admin', '杨馆长', 'admin', ARRAY['杨馆长','总监'], true, 11),
      ('demo_manager', '周经理', 'manager', ARRAY['周经理'], true, 12),
      ('demo_manager_m', '钱经理', 'manager', ARRAY['钱经理'], true, 13)
    ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role, aliases = EXCLUDED.aliases, active = EXCLUDED.active, sort_order = EXCLUDED.sort_order;
  `);
  const seededViewer = await db.one(`SELECT user_id, name, role, active FROM assessment_private.task_assignees WHERE user_id = 'marketing_ranmengting'`);
  check('migration_seeds_marketing_viewer_assignee', seededViewer?.role === 'marketing' && seededViewer?.active === true && seededViewer?.name === '冉梦婷');
  const draftItems = [
    { title: '整理闭馆期抖音与视频号发布排期', detail: '按每周固定频次排出闭馆期间三平台发布计划。', assigneeHint: '周经理', visibility: 'team', sourceNoteId: 'gm_test_regular_01', sourceTitle: '闭馆期营销与泳池运营复盘', dueDate: '2026-12-30', dedupeKey: 'meeting-db:manager-open' },
    { title: '确认开馆体验课引流活动方案', detail: '拆分引流活动与办卡转化活动执行节点。', assigneeHint: '冉梦婷', visibility: 'team', sourceNoteId: 'gm_test_regular_01', sourceTitle: '闭馆期营销与泳池运营复盘', dueDate: '2026-12-31', dedupeKey: 'meeting-db:marketing-open' },
    { title: '待审草稿不可计入会议统计', detail: '仍在草稿箱，不应被经理端会议任务统计计入。', assigneeHint: '周经理', visibility: 'team', sourceNoteId: 'gm_test_regular_01', sourceTitle: '闭馆期营销与泳池运营复盘', dueDate: '2026-12-31', dedupeKey: 'meeting-db:draft' },
    { title: '仅总监可见不可计入会议统计', detail: '私密任务，经理端不可见且不计入统计。', assigneeHint: '杨馆长', visibility: 'director_only', sourceNoteId: 'gm_test_regular_01', sourceTitle: '闭馆期营销与泳池运营复盘', dueDate: null, dedupeKey: 'meeting-db:director-only' },
    { title: '其他经理任务不可计入本人统计', detail: '钱经理任务，不属于周经理或市场部本人。', assigneeHint: '钱经理', visibility: 'team', sourceNoteId: 'gm_test_regular_02', sourceTitle: '体测小程序与门店业绩复盘', dueDate: '2026-12-28', dedupeKey: 'meeting-db:other-manager' }
  ];
  const ingestedDrafts = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_task_draft($1::jsonb) AS r`, [JSON.stringify(draftItems)]));
  check('task_drafts_ingested_via_ingester', ingestedDrafts.r.insertedCount === 5, JSON.stringify(ingestedDrafts.r));
  const draftRows = await db.q(`SELECT id, source_dedupe_key, title, assignee_user_id, assignee_role, visibility, status FROM assessment_private.tasks ORDER BY source_dedupe_key`);
  const byKey = new Map(draftRows.map((row) => [row.source_dedupe_key, row]));
  check('draft_assignees_include_marketing', byKey.get('meeting-db:marketing-open')?.assignee_user_id === 'marketing_ranmengting' && byKey.get('meeting-db:marketing-open')?.assignee_role === 'marketing');
  check('director_only_draft_assigned_admin', byKey.get('meeting-db:director-only')?.assignee_user_id === 'demo_admin' && byKey.get('meeting-db:director-only')?.visibility === 'director_only');
  // director_only 严禁指派给 manager / marketing（数据库 CHECK 第二道保险）
  let constraintBlocked = false;
  try {
    await db.exec(`UPDATE assessment_private.tasks SET assignee_user_id = 'demo_manager', assignee_role = 'manager' WHERE source_dedupe_key = 'meeting-db:director-only'`);
  } catch (error) { constraintBlocked = /tasks_no_private_for_manager/.test(String(error?.message || '')); }
  check('constraint_no_private_for_manager_blocks_marketing_compat', constraintBlocked);
  let marketingBlocked = false;
  try {
    await db.exec(`UPDATE assessment_private.tasks SET assignee_user_id = 'marketing_ranmengting', assignee_role = 'marketing' WHERE source_dedupe_key = 'meeting-db:director-only'`);
  } catch (error) { marketingBlocked = /tasks_no_private_for_manager/.test(String(error?.message || '')); }
  check('constraint_no_private_blocks_marketing_assignee', marketingBlocked);

  /* -------------------- 3. 真实 BFF + 真实 SQL RPC（经伪 PostgREST） -------------------- */
  const { fetchImpl, stats } = createPglikeFetch(db);
  const bff = await startBff(db, fetchImpl);
  try {
    const admin = await bff.login(DEMO_ACCOUNTS.admin.phone);
    const manager = await bff.login(DEMO_ACCOUNTS.manager.phone);
    const managerM = await bff.login(DEMO_ACCOUNTS.managerMobile.phone);
    const viewer = await bff.login(DEMO_ACCOUNTS.marketing.phone);
    const marketingB = await bff.login(DEMO_ACCOUNTS.marketingB.phone);
    const coach = await bff.login(DEMO_ACCOUNTS.coachA.phone);
    check('bff_login_tasksViewer_flags', admin.user.tasksViewer === true && manager.user.tasksViewer === true && viewer.user.tasksViewer === true && marketingB.user.tasksViewer === false && coach.user.tasksViewer === false);
    const meetingVersion = async (noteId) => (await db.one(`SELECT content_hash FROM assessment_private.meeting_notes WHERE note_id = $1`, [noteId]))?.content_hash || '';
    const publishMeetingAsDirector = async (noteId) => {
      const version = await meetingVersion(noteId);
      return admin.request(`/api/tasks/meetings/${noteId}`, { method: 'PATCH', body: { action: 'set_visibility', visibility: 'team', version } });
    };

    // 总监下发 4 条任务（a/b/e 公开下发，d 私密下发；c 保留草稿）
    for (const key of ['meeting-db:manager-open', 'meeting-db:marketing-open', 'meeting-db:other-manager', 'meeting-db:director-only']) {
      const target = byKey.get(key);
      const res = await admin.request(`/api/tasks/${target.id}`, { method: 'PATCH', body: { action: 'publish' } });
      assert.equal(res.status, 200, `publish ${key}: ${res.text}`);
    }
    check('director_published_tasks_via_bff', true);

    // 3.1 同步 3 场会议（ingester 角色直接执行 SQL RPC）
    const png = createDemoBoardPng();
    const regular1 = buildMeetingNotePayload({
      noteId: 'gm_test_regular_01',
      title: '闭馆期营销与泳池运营复盘',
      summaryText: '本次会议围绕 28 度活水馆闭馆期营销、泳池改造与开馆活动展开，明确会籍续费与永训排课协同节点。',
      transcriptText: '🟢 说话人1 [00:00:00]\n闭馆期营销排期与会籍续费跟进已确认（合成）。\n🟢 说话人2 [00:08:30]\n开馆活动用体验课引流并叠加办卡优惠完成转化。',
      imageUrl: 'https://get-notes.umiwi.com/board-regular-1.png?Signature=synthetic'
    });
    const regular2 = buildMeetingNotePayload({
      noteId: 'gm_test_regular_02',
      title: '体测小程序与门店业绩复盘',
      summaryText: '28度活水馆复盘门店业绩目标与体测小程序体验优化，安排会籍与泳训教练排班及学员续费回访。',
      transcriptText: '🟢 说话人1 [00:00:00]\n今天复盘28度活水馆门店业绩与体测小程序，确认教练排班。',
      imageUrl: 'https://get-notes.umiwi.com/board-regular-2.png?Signature=synthetic'
    });
    const sensitive = buildMeetingNotePayload({
      noteId: 'gm_test_sensitive_03',
      title: '组织架构调整与薪酬方案内部讨论',
      summaryText: '本次讨论组织架构调整、调岗安排与薪酬方案，属于内部敏感人事内容。',
      transcriptText: '🟢 说话人1 [00:00:00]\n本场讨论组织架构调整、调岗与薪酬方案。',
      imageUrl: 'https://get-notes.umiwi.com/board-sensitive-3.png?Signature=synthetic'
    });
    check('triage_matches_expected', regular1.triage.triageStatus === 'auto_team' && regular1.triage.visibility === 'director_only'
      && regular2.triage.triageStatus === 'auto_team' && regular2.triage.visibility === 'director_only'
      && regular1.payload.visibility === 'director_only' && regular1.payload.forceVisibility === false
      && sensitive.triage.triageStatus === 'sensitive' && sensitive.triage.visibility === 'director_only');
    check('payload_todo_stripped_and_asset_rewritten', regular1.payload.summaryMd.includes('待办事项') === false
      && regular1.payload.summaryMd.includes('整理录音发给大家') === false
      && regular1.payload.summaryMd.includes(`/assessment/api/tasks/meetings/gm_test_regular_01/assets/${regular1.assetId}`)
      && regular1.payload.summaryMd.includes('get-notes.umiwi.com') === false
      && regular1.payload.assets.length === 1 && regular1.payload.transcriptChars > 0);
    for (const payload of [regular1.payload, regular2.payload, sensitive.payload]) {
      const res = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(payload)]));
      assert.equal(res.r.ok, true);
    }
    check('three_meetings_ingested_via_ingester_rpc', true);
    // 重复 ingest 幂等
    const repeatRes = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(regular1.payload)]));
    check('reingest_idempotent', repeatRes.r.wasExisting === true && repeatRes.r.assetCount === 1 && repeatRes.r.visibility === 'director_only'
      && repeatRes.r.contentChanged === false && repeatRes.r.visibilityLockedByDirector === false && repeatRes.r.requiresDirectorReview === true);
    const storedCount = await db.one(`SELECT count(*)::int AS n FROM assessment_private.meeting_notes`);
    check('stored_note_count_3', storedCount.n === 3);
    const storedAssets = await db.q(`SELECT note_id, asset_id, mime_type, byte_size FROM assessment_private.meeting_note_assets ORDER BY note_id`);
    check('stored_assets_3', storedAssets.length === 3 && storedAssets.every((a) => a.mime_type === 'image/png' && a.byte_size === png.length));

    // 3.2 非授权角色对 BFF 会议接口一律 403
    for (const client of [marketingB, coach]) {
      for (const [method, path, body] of [
        ['GET', '/assessment/tasks'], ['GET', '/api/tasks'], ['GET', '/api/tasks/meetings'],
        ['GET', '/api/tasks/meetings/gm_test_regular_01'],
        ['GET', `/api/tasks/meetings/gm_test_regular_01/assets/${regular1.assetId}`],
        ['PATCH', '/api/tasks/meetings/gm_test_regular_01', { visibility: 'director_only' }]
      ]) {
        const res = await client.request(path, { method, body });
        assert.equal(res.status, 403, `${method} ${path}`);
      }
    }
    check('non_whitelist_marketing_and_coach_403', true);

    // 3.2b 新策略：所有新同步默认仅总监可见；同步载荷携带 team/forceVisibility 也不得自动公开；仅总监逐场公开
    const defaultHiddenRows = await db.q(`SELECT note_id, visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes ORDER BY note_id`);
    check('all_new_syncs_default_director_only', defaultHiddenRows.length === 3
      && defaultHiddenRows.every((row) => row.visibility === 'director_only' && row.visibility_locked_by_director === false && /^[0-9a-f]{32}$/.test(row.content_hash)));
    const mgrBeforePublish = await manager.request('/api/tasks/meetings');
    check('regular_meetings_default_hidden_from_manager', mgrBeforePublish.status === 200 && mgrBeforePublish.body.data.meetings.length === 0
      && (await manager.request('/api/tasks/meetings/gm_test_regular_01')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_regular_01/assets/${regular1.assetId}`)).status === 404
      && (await viewer.request('/api/tasks/meetings')).body.data.meetings.length === 0);
    const forgedTeam = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify({ ...regular1.payload, visibility: 'team', forceVisibility: true })]));
    check('forged_payload_cannot_auto_publish', forgedTeam.r.applied === true && forgedTeam.r.visibility === 'director_only'
      && forgedTeam.r.visibilityLockedByDirector === false && forgedTeam.r.autoPublishBlocked === true && forgedTeam.r.forceVisibilityIgnored === true
      && forgedTeam.r.contentChanged === false && forgedTeam.r.requiresDirectorReview === true);
    check('forged_payload_manager_still_hidden', (await manager.request('/api/tasks/meetings/gm_test_regular_01')).status === 404
      && (await viewer.request('/api/tasks/meetings')).body.data.meetings.length === 0);
    const publishRegular1 = await publishMeetingAsDirector('gm_test_regular_01');
    const publishRegular2 = await publishMeetingAsDirector('gm_test_regular_02');
    check('director_manually_publishes_regulars', publishRegular1.status === 200 && publishRegular1.body.data.visibility === 'team' && publishRegular1.body.data.visibilityLockedByDirector === true
      && publishRegular2.status === 200 && publishRegular2.body.data.visibility === 'team' && publishRegular2.body.data.visibilityLockedByDirector === true);

    // 3.3 经理端：仅公开会议、无逐字稿/图片 base64、无草稿/私密任务统计
    const mgrList = await manager.request('/api/tasks/meetings');
    assert.equal(mgrList.status, 200, mgrList.text);
    check('manager_meetings_list_only_team', mgrList.body.data.meetings.length === 2
      && mgrList.body.data.meetings.every((m) => m.visibility === 'team')
      && !mgrList.body.data.meetings.some((m) => m.noteId === 'gm_test_sensitive_03'));
    check('manager_list_no_transcript_no_base64', mgrList.text.includes('transcriptText') === false
      && mgrList.text.includes('contentBase64') === false && mgrList.text.includes('组织架构调整与薪酬方案') === false
      && mgrList.text.includes('唯一总监') === false && mgrList.text.includes('gm_test_sensitive_03') === false);
    const mgrRegular1 = mgrList.body.data.meetings.find((m) => m.noteId === 'gm_test_regular_01');
    check('manager_list_summary_rewritten_and_asset_meta', mgrRegular1.summaryMd.includes(`/assessment/api/tasks/meetings/gm_test_regular_01/assets/${regular1.assetId}`)
      && mgrRegular1.summaryMd.includes('get-notes.umiwi.com') === false
      && mgrRegular1.assets.length === 1 && mgrRegular1.assets[0].url === `/assessment/api/tasks/meetings/gm_test_regular_01/assets/${regular1.assetId}`
      && mgrRegular1.assets[0].contentBase64 === undefined);
    check('manager_taskStats_excludes_draft_and_director_only', sameStats(mgrRegular1.taskStats, { myOpen: 1, myPendingReview: 0, myDone: 0, teamOpen: 2, teamTotal: 2 }),
      JSON.stringify(mgrRegular1.taskStats));
    // 两位经理（周经理、钱经理）仅见总监已公开会议；白名单冉梦婷同样仅见已公开
    const managerMList = await managerM.request('/api/tasks/meetings');
    check('second_manager_sees_published_only', managerMList.status === 200 && managerMList.body.data.meetings.length === 2
      && managerMList.body.data.meetings.every((m) => m.visibility === 'team')
      && !managerMList.body.data.meetings.some((m) => m.noteId === 'gm_test_sensitive_03')
      && (await managerM.request(`/api/tasks/meetings/gm_test_sensitive_03`)).status === 404
      && (await managerM.request(`/api/tasks/meetings/gm_test_sensitive_03/assets/${sensitive.assetId}`)).status === 404
      && (await managerM.request('/api/tasks/meetings/gm_test_regular_01')).status === 200);
    const mgrTasks = await manager.request('/api/tasks');
    assert.equal(mgrTasks.status, 200);
    check('manager_tasks_list_has_sourceNoteId_and_hard_mask',
      mgrTasks.body.data.tasks.find((t) => t.title === '整理闭馆期抖音与视频号发布排期')?.sourceNoteId === 'gm_test_regular_01'
      && mgrTasks.body.data.tasks.some((t) => t.status === 'draft' || t.visibility === 'director_only' || t.title.includes('仅总监')) === false
      && mgrTasks.body.data.tasks.every((t) => t.visibility === 'team'));

    // 白名单市场部负责人（冉梦婷模拟号）可见 team 会议并提交本人任务
    const viewerMeetings = await viewer.request('/api/tasks/meetings');
    assert.equal(viewerMeetings.status, 200, viewerMeetings.text);
    check('viewer_meetings_team_only_and_stats', viewerMeetings.body.data.meetings.length === 2
      && sameStats(viewerMeetings.body.data.meetings.find((m) => m.noteId === 'gm_test_regular_01').taskStats, { myOpen: 1, myPendingReview: 0, myDone: 0, teamOpen: 2, teamTotal: 2 }));
    const viewerShell = await viewer.request('/assessment/tasks');
    check('viewer_page_200', viewerShell.status === 200);
    const viewerSubmit = await viewer.request(`/api/tasks/${byKey.get('meeting-db:marketing-open').id}/submit`, {
      method: 'POST', body: { submitNote: '已确认开馆体验课引流活动方案', evidence: '飞书文档 #opening-plan' }
    });
    check('viewer_submit_task_via_manager_rpc', viewerSubmit.status === 200 && viewerSubmit.body.data.status === 'pending_review');

    // 经理端自助提交本人任务
    const managerSubmit = await manager.request(`/api/tasks/${byKey.get('meeting-db:manager-open').id}/submit`, {
      method: 'POST', body: { submitNote: '已完成闭馆期发布排期整理', evidence: '飞书排期表 #publish-plan' }
    });
    check('manager_submit_task', managerSubmit.status === 200 && managerSubmit.body.data.status === 'pending_review');

    // 3.4 经理端详情：team 可读逐字稿；director_only 一律 404（SQL 层强制）
    const mgrDetail = await manager.request('/api/tasks/meetings/gm_test_regular_01');
    check('manager_detail_transcript', mgrDetail.status === 200 && mgrDetail.body.data.meeting.transcriptText.includes('闭馆期营销排期'));
    const mgrSensitiveDetail = await manager.request('/api/tasks/meetings/gm_test_sensitive_03');
    check('manager_detail_director_only_404', mgrSensitiveDetail.status === 404 && !mgrSensitiveDetail.text.includes('组织架构调整'));
    const mgrSensitiveAsset = await manager.request(`/api/tasks/meetings/gm_test_sensitive_03/assets/${sensitive.assetId}`);
    check('manager_asset_director_only_404_no_bytes', mgrSensitiveAsset.status === 404 && !mgrSensitiveAsset.buffer.equals(png));

    // 配图二进制响应头与字节完全一致
    const mgrAsset = await manager.request(`/api/tasks/meetings/gm_test_regular_01/assets/${regular1.assetId}`);
    check('manager_asset_bytes_and_headers', mgrAsset.status === 200
      && mgrAsset.headers.get('content-type') === 'image/png'
      && mgrAsset.headers.get('x-content-type-options') === 'nosniff'
      && mgrAsset.headers.get('content-security-policy') === "default-src 'none'"
      && mgrAsset.headers.get('cache-control') === 'private, max-age=86400'
      && mgrAsset.buffer.equals(png));
    const viewerAsset = await viewer.request(`/api/tasks/meetings/gm_test_regular_01/assets/${regular1.assetId}`);
    check('viewer_asset_ok', viewerAsset.status === 200 && viewerAsset.buffer.equals(png));
    check('viewer_sensitive_detail_asset_404', (await viewer.request('/api/tasks/meetings/gm_test_sensitive_03')).status === 404
      && (await viewer.request(`/api/tasks/meetings/gm_test_sensitive_03/assets/${sensitive.assetId}`)).status === 404);

    // 直接 SQL：manager_reader 角色调用经理 RPC 也无法读取 director_only（数据库层硬拒绝）
    const sqlSensitive = await db.withRaw('assessment_manager_reader', async (tx) => {
      let detailDenied = false; let assetDenied = false; let listHasSensitive = true;
      try { await tx.query(`SELECT public.assessment_manager_meeting_detail('gm_test_sensitive_03', 'demo_manager')`); } catch (e) { detailDenied = /未向经理公开/.test(String(e?.message || '')); }
      try { await tx.query(`SELECT public.assessment_manager_meeting_asset_get('gm_test_sensitive_03', '${sensitive.assetId}')`); } catch (e) { assetDenied = /未公开/.test(String(e?.message || '')); }
      const list = await tx.one(`SELECT public.assessment_manager_meetings_list('demo_manager', 30) AS r`);
      listHasSensitive = list.r.meetings.some((m) => m.noteId === 'gm_test_sensitive_03');
      const listText = JSON.stringify(list.r);
      return { detailDenied, assetDenied, listHasSensitive, hasTranscript: listText.includes('transcriptText'), hasBase64: listText.includes('contentBase64') };
    });
    check('sql_manager_role_hard_blocks_director_only', sqlSensitive.detailDenied && sqlSensitive.assetDenied && sqlSensitive.listHasSensitive === false && sqlSensitive.hasTranscript === false && sqlSensitive.hasBase64 === false);

    // 3.5 总监端：全部会议/筛选/详情/配图/切换
    const dirAll = await admin.request('/api/tasks/meetings');
    check('director_list_all_counts', dirAll.status === 200 && dirAll.body.data.meetings.length === 3
      && JSON.stringify(dirAll.body.data.counts) === JSON.stringify({ all: 3, team: 2, director_only: 1 })
      && dirAll.text.includes('transcriptText') === false && dirAll.text.includes('contentBase64') === false);
    const dirBlocked = await admin.request('/api/tasks/meetings?filter=director_only');
    check('director_filter_director_only', dirBlocked.body.data.meetings.length === 1 && dirBlocked.body.data.meetings[0].noteId === 'gm_test_sensitive_03'
      && dirBlocked.body.data.meetings[0].triageStatus === 'sensitive' && /组织架构调整/.test(dirBlocked.body.data.meetings[0].triageReason));
    const dirDetail = await admin.request('/api/tasks/meetings/gm_test_sensitive_03');
    check('director_detail_has_transcript', dirDetail.status === 200 && dirDetail.body.data.meeting.transcriptText.includes('组织架构调整'));
    const dirAsset = await admin.request(`/api/tasks/meetings/gm_test_sensitive_03/assets/${sensitive.assetId}`);
    check('director_asset_ok', dirAsset.status === 200 && dirAsset.buffer.equals(png));

    // 总监一键向经理公开 → 经理端立即列表/详情/配图可见
    const publishMeeting = await publishMeetingAsDirector('gm_test_sensitive_03');
    check('director_manual_publish_ok', publishMeeting.status === 200 && publishMeeting.body.data.visibility === 'team' && publishMeeting.body.data.visibilityLockedByDirector === true);
    const mgrAfterPublish = await manager.request('/api/tasks/meetings');
    check('manager_sees_after_publish', mgrAfterPublish.body.data.meetings.some((m) => m.noteId === 'gm_test_sensitive_03')
      && (await manager.request('/api/tasks/meetings/gm_test_sensitive_03')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_sensitive_03/assets/${sensitive.assetId}`)).status === 200);

    // 同版本重跑：保留总监已确认的公开决定；同步载荷中的 visibility/forceVisibility 均不能覆盖
    const reingestLocked = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify({ ...sensitive.payload, forceVisibility: false })]));
    check('reingest_respects_director_lock', reingestLocked.r.visibility === 'team' && reingestLocked.r.visibilityLockedByDirector === true
      && reingestLocked.r.visibilityOverrideBlocked === true && reingestLocked.r.decisionPreserved === true && reingestLocked.r.contentChanged === false);
    check('manager_still_sees_after_reingest', (await manager.request('/api/tasks/meetings/gm_test_sensitive_03')).status === 200);
    const lockRow = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_sensitive_03'`);
    check('db_visibility_locked_by_director_true', lockRow.visibility === 'team' && lockRow.visibility_locked_by_director === true);

    // --force-visibility 已废弃：仅兼容旧参数，不能覆盖总监决定，也不能自动公开
    const forced = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify({ ...sensitive.payload, forceVisibility: true })]));
    check('force_visibility_ignored_keeps_director_decision', forced.r.visibility === 'team' && forced.r.visibilityLockedByDirector === true
      && forced.r.forceVisibilityIgnored === true && forced.r.autoPublishBlocked === true && forced.r.decisionPreserved === true);
    check('manager_still_visible_after_force_attempt', (await manager.request('/api/tasks/meetings/gm_test_sensitive_03')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_sensitive_03/assets/${sensitive.assetId}`)).status === 200);

    // 手动公开（供后续场景 3 撤回验证）
    await publishMeetingAsDirector('gm_test_sensitive_03');
    check('manager_visible_again', (await manager.request('/api/tasks/meetings/gm_test_sensitive_03')).status === 200);
    const revoke = await admin.request('/api/tasks/meetings/gm_test_sensitive_03', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('director_manual_revoke_immediate_block', revoke.status === 200 && revoke.body.data.visibility === 'director_only'
      && (await manager.request('/api/tasks/meetings/gm_test_sensitive_03')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_sensitive_03/assets/${sensitive.assetId}`)).status === 404
      && (await viewer.request('/api/tasks/meetings/gm_test_sensitive_03')).status === 404);
    check('manager_list_no_sensitive_after_revoke', (await manager.request('/api/tasks/meetings')).body.data.meetings.length === 2);

    // 权限边界：经理/市场部不可切换公开范围；非总监令牌直接调用会改变状态的 RPC 也被数据库拒绝
    check('non_director_patch_403', (await manager.request('/api/tasks/meetings/gm_test_sensitive_03', { method: 'PATCH', body: { visibility: 'team' } })).status === 403
      && (await viewer.request('/api/tasks/meetings/gm_test_sensitive_03', { method: 'PATCH', body: { visibility: 'team' } })).status === 403);
    let managerMutateDenied = false;
    try {
      await db.withRaw('assessment_manager_reader', async (tx) => {
        await tx.query(`SELECT public.assessment_director_meeting_mutate('set_visibility', '{"noteId":"gm_test_sensitive_03","visibility":"team"}'::jsonb)`);
      });
    } catch (error) { managerMutateDenied = /permission denied/i.test(String(error?.message || '')); }
    check('sql_manager_role_cannot_mutate_visibility', managerMutateDenied);
    const stillHidden = await db.one(`SELECT visibility FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_sensitive_03'`);
    check('sensitive_still_director_only_in_db', stillHidden.visibility === 'director_only');

    // 3.6 经理/市场部端任务与会议同页数据：会议公开后非 linked 任务仍按既有硬脱敏
    const mgrTasksAfter = await manager.request('/api/tasks');
    check('manager_tasks_draft_private_absent', mgrTasksAfter.body.data.tasks.some((t) => t.title.includes('待审草稿') || t.title.includes('仅总监可见')) === false);

    // 3.7 超时/部分失败覆盖修复：原子保留成功版本、首次不完整不得公开、保留人工公开撤回决定
    const ingestPayload = async (payload) => (await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(payload)]))).r;
    const snapshotNote = async (noteId) => {
      const row = await db.one(`SELECT title, summary_md, transcript_text, transcript_chars, chapters, quotes, triage_status, triage_reason, visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = $1`, [noteId]);
      const assets = await db.q(`SELECT asset_id, mime_type, byte_size, sha256, content_base64 FROM assessment_private.meeting_note_assets WHERE note_id = $1 ORDER BY asset_id`, [noteId]);
      return JSON.stringify({ row, assets });
    };
    const makeDownloadedAsset = (prepared, url) => {
      const image = prepared.imagePlan.allowed.find((item) => item.sourceUrl === parseAllowedAssetUrl(url));
      if (!image) throw new Error(`image plan missing ${url}`);
      return { ...image, mimeType: 'image/png', byteSize: png.length, sha256: createHash('sha256').update(png).digest('hex'), contentBase64: png.toString('base64') };
    };
    const makePayload = ({ noteId, title, summaryText, transcriptText = '', imageUrls = [], chapterTitles = ['开场与业绩同步'], contentComplete = false, downloadedUrls = [], incompleteReason = '' }) => {
      const raw = buildRawMeetingNote({ noteId, title, summaryText, transcriptText, imageUrls, chapterTitles });
      const prepared = prepareMeetingNote(raw, { transcriptText });
      const triage = triageMeetingNote({ title, content: raw.content, transcript: transcriptText, extraText: collectMeetingReviewText(raw, prepared) });
      const downloadedAssets = downloadedUrls.map((url) => makeDownloadedAsset(prepared, url));
      const finalized = finalizeMeetingIngestPayload(prepared, { downloadedAssets, triage, contentComplete, incompleteReason });
      return { raw, prepared, triage, payload: finalized.payload };
    };

    // (a) 首轮敏感文稿 + 一图成功 → 次轮逐字稿与配图全失败：不得从 director_only 变 team，也不得清空内容/配图
    const partialUrl = 'https://get-notes.umiwi.com/board-partial-4.png?Signature=synthetic';
    const partialFirst = makePayload({
      noteId: 'gm_test_partial_04', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音视频号同步发声。',
      transcriptText: '🟢 说话人1 [00:00:00]\n本次讨论员工薪酬调整名单与调岗安排。',
      imageUrls: [partialUrl], contentComplete: true, downloadedUrls: [partialUrl]
    });
    check('partial_fixture_first_sensitive_complete', partialFirst.triage.triageStatus === 'sensitive' && partialFirst.payload.visibility === 'director_only' && partialFirst.payload.contentComplete === true && partialFirst.payload.transcriptChars > 0);
    const partialInsert = await ingestPayload(partialFirst.payload);
    check('partial_first_sensitive_stored_director_only', partialInsert.applied === true && partialInsert.incomplete === false && partialInsert.visibility === 'director_only' && partialInsert.assetCount === 1 && partialInsert.transcriptChars > 0);
    const partialSnap1 = await snapshotNote('gm_test_partial_04');
    const partialAssetId = partialFirst.prepared.imagePlan.allowed[0].assetId;
    check('partial_first_hidden_from_manager', (await manager.request('/api/tasks/meetings/gm_test_partial_04')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_partial_04/assets/${partialAssetId}`)).status === 404);
    const partialDirector = await admin.request('/api/tasks/meetings/gm_test_partial_04');
    check('partial_first_director_sees_transcript', partialDirector.status === 200 && partialDirector.body.data.meeting.transcriptText.includes('薪酬调整'));

    const partialSecondIncomplete = makePayload({
      noteId: 'gm_test_partial_04', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音视频号同步发声。',
      transcriptText: '', imageUrls: [], contentComplete: false,
      incompleteReason: 'transcript_fetch_failed;image_fetch_failed:0:ASSET_FETCH_FAILED'
    });
    check('partial_second_available_text_would_be_team_but_incomplete', partialSecondIncomplete.triage.triageStatus === 'auto_team' && partialSecondIncomplete.triage.visibility === 'director_only' && partialSecondIncomplete.payload.contentComplete === false && partialSecondIncomplete.payload.visibility === 'director_only');
    // 即使调用方强行尝试 visibility=team，SQL 也必须保留既有 director_only 成功版本
    const secondAttempt = await ingestPayload({ ...partialSecondIncomplete.payload, visibility: 'team', forceVisibility: true });
    check('partial_second_incomplete_preserves_existing', secondAttempt.ok === true && secondAttempt.applied === false && secondAttempt.incomplete === true && secondAttempt.preservedExisting === true && secondAttempt.visibility === 'director_only' && secondAttempt.assetCount === 1 && secondAttempt.transcriptChars > 0);
    check('partial_second_snapshot_identical', await snapshotNote('gm_test_partial_04') === partialSnap1);
    check('partial_second_manager_still_blocked', (await manager.request('/api/tasks/meetings/gm_test_partial_04')).status === 404);
    // 即使调用方误标 complete=true 但载荷缺逐字稿/配图，SQL 降级保护仍原子保留既有成功版本
    const degradedAttempt = await ingestPayload({ ...partialFirst.payload, title: '被降级覆盖的标题', transcriptText: '', transcriptChars: 0, assets: [] });
    check('degraded_complete_payload_blocked', degradedAttempt.applied === false && degradedAttempt.incomplete === true && degradedAttempt.preservedExisting === true && degradedAttempt.visibility === 'director_only');
    check('degraded_snapshot_identical', await snapshotNote('gm_test_partial_04') === partialSnap1);

    // (b) 首次不完整（逐字稿+配图失败）不得公开 → 落 director_only/unclear；完整恢复后仍默认仅总监可见，须总监人工公开
    const incompleteUrl = 'https://get-notes.umiwi.com/board-incomplete-5.png?Signature=synthetic';
    const incompleteFirst = makePayload({
      noteId: 'gm_test_incomplete_05', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音视频号同步发声。',
      transcriptText: '', imageUrls: [incompleteUrl], contentComplete: false, downloadedUrls: [],
      incompleteReason: 'transcript_fetch_failed;image_fetch_failed:0:ASSET_FETCH_FAILED'
    });
    check('incomplete_first_auto_team_forced_director_only', incompleteFirst.triage.triageStatus === 'auto_team' && incompleteFirst.payload.visibility === 'director_only' && incompleteFirst.payload.contentComplete === false);
    const incompleteFirstInsert = await ingestPayload({ ...incompleteFirst.payload, visibility: 'team' });
    check('incomplete_first_not_published', incompleteFirstInsert.applied === true && incompleteFirstInsert.incomplete === true && incompleteFirstInsert.visibility === 'director_only' && incompleteFirstInsert.triageStatus === 'unclear');
    const incompleteRow = await db.one(`SELECT visibility, triage_status, triage_reason, transcript_chars FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_incomplete_05'`);
    check('incomplete_first_db_row_locked_down', incompleteRow.visibility === 'director_only' && incompleteRow.triage_status === 'unclear' && /不完整/.test(incompleteRow.triage_reason) && incompleteRow.transcript_chars === 0);
    check('incomplete_first_hidden_from_manager', (await manager.request('/api/tasks/meetings/gm_test_incomplete_05')).status === 404);
    const incompleteDirector = await admin.request('/api/tasks/meetings/gm_test_incomplete_05');
    check('incomplete_first_director_pending_review', incompleteDirector.status === 200 && incompleteDirector.body.data.meeting.visibility === 'director_only' && /不完整/.test(incompleteDirector.body.data.meeting.triageReason || ''));
    const incompleteRecovered = makePayload({
      noteId: 'gm_test_incomplete_05', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音视频号同步发声。',
      transcriptText: '🟢 说话人1 [00:00:00]\n闭馆期营销排期确认，抖音小红书视频号同步发布。',
      imageUrls: [incompleteUrl], contentComplete: true, downloadedUrls: [incompleteUrl]
    });
    const recoveryInsert = await ingestPayload(incompleteRecovered.payload);
    check('incomplete_first_recovery_stays_director_only', recoveryInsert.applied === true && recoveryInsert.incomplete === false && recoveryInsert.visibility === 'director_only'
      && recoveryInsert.visibilityLockedByDirector === false && recoveryInsert.requiresDirectorReview === true && recoveryInsert.assetCount === 1 && recoveryInsert.transcriptChars > 0);
    const recoveredAssetId = incompleteRecovered.prepared.imagePlan.allowed[0].assetId;
    check('incomplete_first_recovery_manager_hidden', (await manager.request('/api/tasks/meetings/gm_test_incomplete_05')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_incomplete_05/assets/${recoveredAssetId}`)).status === 404);
    const publishRecovered = await publishMeetingAsDirector('gm_test_incomplete_05');
    const recoveredMgrDetail = await manager.request('/api/tasks/meetings/gm_test_incomplete_05');
    check('incomplete_first_recovery_manager_visible_after_publish', publishRecovered.status === 200 && publishRecovered.body.data.visibility === 'team'
      && recoveredMgrDetail.status === 200 && recoveredMgrDetail.body.data.meeting.transcriptText.includes('闭馆期营销排期确认')
      && (await manager.request(`/api/tasks/meetings/gm_test_incomplete_05/assets/${recoveredAssetId}`)).status === 200);

    // (c) 人工公开/撤回决定保留：不完整同步与后续完整同步都不得推翻总监锁定
    const manualPublishPartial = await publishMeetingAsDirector('gm_test_partial_04');
    check('manual_publish_partial_ok', manualPublishPartial.status === 200 && manualPublishPartial.body.data.visibility === 'team');
    const partialSnapManual = await snapshotNote('gm_test_partial_04');
    check('manual_publish_only_changes_visibility_lock', JSON.parse(partialSnapManual).row.transcript_text === JSON.parse(partialSnap1).row.transcript_text
      && JSON.parse(partialSnapManual).assets.length === 1 && JSON.parse(partialSnapManual).row.visibility === 'team'
      && JSON.parse(partialSnapManual).row.visibility_locked_by_director === true);
    const incompleteAgainstManual = await ingestPayload({ ...partialSecondIncomplete.payload, visibility: 'director_only' });
    check('incomplete_respects_manual_publish', incompleteAgainstManual.applied === false && incompleteAgainstManual.visibility === 'team' && incompleteAgainstManual.visibilityLockedByDirector === true && (await snapshotNote('gm_test_partial_04')) === partialSnapManual);
    check('manual_publish_manager_visible', (await manager.request('/api/tasks/meetings/gm_test_partial_04')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_partial_04/assets/${partialAssetId}`)).status === 200);
    const completeSensitiveAgainstManual = await ingestPayload({ ...partialFirst.payload, forceVisibility: false });
    check('complete_sync_respects_manual_publish', completeSensitiveAgainstManual.applied === true && completeSensitiveAgainstManual.visibility === 'team' && completeSensitiveAgainstManual.visibilityLockedByDirector === true && completeSensitiveAgainstManual.visibilityOverrideBlocked === true);
    const manualRevokePartial = await admin.request('/api/tasks/meetings/gm_test_partial_04', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('manual_revoke_partial_ok', manualRevokePartial.status === 200 && manualRevokePartial.body.data.visibility === 'director_only');
    const cleanComplete = makePayload({
      noteId: 'gm_test_partial_04', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音视频号同步发声。',
      transcriptText: '🟢 说话人1 [00:00:00]\n闭馆期营销排期确认，抖音小红书视频号同步发布。',
      imageUrls: [partialUrl], contentComplete: true, downloadedUrls: [partialUrl]
    });
    check('clean_complete_fixture_auto_team', cleanComplete.triage.triageStatus === 'auto_team' && cleanComplete.triage.visibility === 'director_only' && cleanComplete.payload.visibility === 'director_only');
    const completeTeamAgainstRevoke = await ingestPayload(cleanComplete.payload);
    check('complete_auto_team_respects_manual_revoke', completeTeamAgainstRevoke.applied === true && completeTeamAgainstRevoke.visibility === 'director_only'
      && completeTeamAgainstRevoke.visibilityLockedByDirector === true && completeTeamAgainstRevoke.visibilityOverrideBlocked === false
      && completeTeamAgainstRevoke.contentChanged === true && completeTeamAgainstRevoke.decisionPreserved === true);
    check('manual_revoke_manager_blocked', (await manager.request('/api/tasks/meetings/gm_test_partial_04')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_partial_04/assets/${partialAssetId}`)).status === 404);
    const cleanSnap = await snapshotNote('gm_test_partial_04');
    const incompleteAfterRevoke = await ingestPayload({ ...partialSecondIncomplete.payload, visibility: 'team' });
    check('incomplete_after_manual_revoke_preserves', incompleteAfterRevoke.applied === false && incompleteAfterRevoke.visibility === 'director_only' && incompleteAfterRevoke.visibilityLockedByDirector === true && (await snapshotNote('gm_test_partial_04')) === cleanSnap);

    // (d) 脚本级真实 SQL 集成：transcript 回退失败、配图部分失败、恢复与既有版本原子保留
    const okImageFetch = async () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
    const failImageFetch = async () => { throw new Error('ETIMEDOUT'); };
    const scriptSensitiveUrl = 'https://get-notes.umiwi.com/script-7-a.png?Signature=synthetic';
    const scriptSensitiveNote = buildRawMeetingNote({
      noteId: 'gm_test_script_07', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音视频号同步发声。',
      transcriptText: '', imageUrls: [scriptSensitiveUrl], audioOriginal: ''
    });
    const makeExecSensitive = ({ transcriptOk, transcriptText = '' }) => async (args) => {
      if (args[0] === 'note' && args[1] === 'transcript') {
        if (!transcriptOk) throw new Error('ETIMEDOUT');
        return { data: { transcript: transcriptText } };
      }
      return { data: { note: scriptSensitiveNote } };
    };
    const runSensitiveScript = async (execGetnote, fetchImpl) => {
      const logs = [];
      const result = await runSync(['--note-id', scriptSensitiveNote.note_id], { execGetnote, fetchImpl, poster: ingestPayload, log: (line) => logs.push(line) });
      return { ...result, logs: logs.join('\n') };
    };
    const sc1 = await runSensitiveScript(makeExecSensitive({ transcriptOk: true, transcriptText: '发言：今天公布员工加薪与解雇名单。' }), okImageFetch);
    check('script_sensitive_first_run_director_only', sc1.exitCode === 0 && sc1.results[0].visibility === 'director_only' && sc1.results[0].triageStatus === 'sensitive' && sc1.results[0].applied === true);
    const scSnap1 = await snapshotNote('gm_test_script_07');
    const scRow1 = JSON.parse(scSnap1).row;
    check('script_sensitive_first_stored_full', scRow1.visibility === 'director_only' && scRow1.transcript_chars > 0 && JSON.parse(scSnap1).assets.length === 1 && /加薪/.test(scRow1.transcript_text));
    check('script_sensitive_hidden_from_manager', (await manager.request('/api/tasks/meetings/gm_test_script_07')).status === 404);
    const sc2 = await runSensitiveScript(makeExecSensitive({ transcriptOk: false }), failImageFetch);
    const sc2Result = sc2.results[0];
    check('script_second_failure_incomplete_preserved', sc2.exitCode === 1 && sc2Result.applied === false && sc2Result.incomplete === true && sc2Result.preservedExisting === true && sc2Result.visibility === 'director_only'
      && /incomplete=yes/.test(sc2.logs) && /applied=no/.test(sc2.logs) && /preserved_existing=yes/.test(sc2.logs));
    check('script_second_failure_snapshot_identical', await snapshotNote('gm_test_script_07') === scSnap1);
    check('script_second_failure_manager_still_blocked', (await manager.request('/api/tasks/meetings/gm_test_script_07')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_script_07/assets/${JSON.parse(scSnap1).assets[0].asset_id}`)).status === 404);
    const scDirectorAfterFail = await admin.request('/api/tasks/meetings/gm_test_script_07');
    check('script_second_failure_director_content_intact', scDirectorAfterFail.status === 200 && scDirectorAfterFail.body.data.meeting.transcriptText.includes('加薪') && scDirectorAfterFail.body.data.meeting.assets.length === 1);
    const sc3 = await runSensitiveScript(makeExecSensitive({ transcriptOk: true, transcriptText: '发言：今天公布员工加薪与解雇名单。' }), okImageFetch);
    check('script_recovery_completes_without_team_leak', sc3.exitCode === 0 && sc3.results[0].applied === true && sc3.results[0].incomplete === false && sc3.results[0].visibility === 'director_only' && sc3.results[0].triageStatus === 'sensitive');
    check('script_recovery_manager_blocked', (await manager.request('/api/tasks/meetings/gm_test_script_07')).status === 404);

    const scriptPartialUrlA = 'https://get-notes.umiwi.com/script-6-a.png?Signature=synthetic';
    const scriptPartialUrlB = 'https://img.biji.com/script-6-b.png?Signature=synthetic';
    const scriptAutoNote = buildRawMeetingNote({
      noteId: 'gm_test_script_06', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音小红书视频号同步发声。',
      transcriptText: '', imageUrls: [scriptPartialUrlA, scriptPartialUrlB], audioOriginal: ''
    });
    const makeExecAuto = ({ transcriptOk, transcriptText = '' }) => async (args) => {
      if (args[0] === 'note' && args[1] === 'transcript') {
        if (!transcriptOk) throw new Error('ETIMEDOUT');
        return { data: { transcript: transcriptText } };
      }
      return { data: { note: scriptAutoNote } };
    };
    const partialImageFetch = async (url) => {
      if (String(url).includes('script-6-a')) return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      throw new Error('ETIMEDOUT');
    };
    const runAutoScript = async (execGetnote, fetchImpl) => {
      const logs = [];
      const result = await runSync(['--note-id', scriptAutoNote.note_id], { execGetnote, fetchImpl, poster: ingestPayload, log: (line) => logs.push(line) });
      return { ...result, logs: logs.join('\n') };
    };
    const b1 = await runAutoScript(makeExecAuto({ transcriptOk: false }), partialImageFetch);
    check('script_partial_first_incomplete_not_public', b1.exitCode === 1 && b1.results[0].applied === true && b1.results[0].incomplete === true && b1.results[0].visibility === 'director_only' && b1.counts.incomplete === 1);
    const b1Snap = JSON.parse(await snapshotNote('gm_test_script_06'));
    check('script_partial_first_db_director_only_one_asset', b1Snap.row.visibility === 'director_only' && b1Snap.row.triage_status === 'unclear' && b1Snap.assets.length === 1 && b1Snap.row.transcript_chars === 0);
    check('script_partial_first_hidden_manager', (await manager.request('/api/tasks/meetings/gm_test_script_06')).status === 404);
    const b2 = await runAutoScript(makeExecAuto({ transcriptOk: true, transcriptText: '闭馆期营销排期确认，抖音小红书视频号同步发布。' }), okImageFetch);
    check('script_partial_recovery_stays_director_only', b2.exitCode === 0 && b2.results[0].applied === true && b2.results[0].incomplete === false
      && b2.results[0].visibility === 'director_only' && b2.results[0].requiresDirectorReview === true);
    const b2RawSnap = await snapshotNote('gm_test_script_06');
    const b2Snap = JSON.parse(b2RawSnap);
    check('script_partial_recovery_db_director_only_two_assets', b2Snap.row.visibility === 'director_only' && b2Snap.row.visibility_locked_by_director === false
      && b2Snap.row.triage_status === 'auto_team' && b2Snap.assets.length === 2 && b2Snap.row.transcript_chars > 0);
    const b2MgrHidden = await manager.request('/api/tasks/meetings/gm_test_script_06');
    check('script_partial_recovery_manager_hidden', b2MgrHidden.status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_script_06/assets/${b2Snap.assets[0].asset_id}`)).status === 404);
    const publishScriptAuto = await publishMeetingAsDirector('gm_test_script_06');
    const b2PubSnap = await snapshotNote('gm_test_script_06');
    const b2Mgr = await manager.request('/api/tasks/meetings/gm_test_script_06');
    check('script_partial_recovery_manager_visible_after_publish', publishScriptAuto.status === 200 && publishScriptAuto.body.data.visibility === 'team'
      && b2Mgr.status === 200 && b2Mgr.body.data.meeting.transcriptText.includes('闭馆期营销排期确认') && b2Mgr.body.data.meeting.assets.length === 2);
    const b3 = await runAutoScript(makeExecAuto({ transcriptOk: false }), failImageFetch);
    check('script_second_failure_on_published_preserves_success', b3.exitCode === 1 && b3.results[0].applied === false && b3.results[0].visibility === 'team' && (await snapshotNote('gm_test_script_06')) === b2PubSnap);
    check('script_second_failure_on_published_manager_still_visible', (await manager.request('/api/tasks/meetings/gm_test_script_06')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_script_06/assets/${b2Snap.assets[0].asset_id}`)).status === 200);

    // (e) P1/P2 端到端合成正反例：归属证据与业务场景独立；蓝鲸俱乐部泳训/第三方健身房会籍/仅通用词不得公开；餐厅午餐正例可公开
    const runScriptNote = async (note, { transcriptResponse = null, dryRun = false, fetchImpl = okImageFetch } = {}) => {
      const exec = async (args) => {
        if (args[0] === 'note' && args[1] === 'transcript') return transcriptResponse;
        return { data: { note } };
      };
      const logs = [];
      const result = await runSync(['--note-id', note.note_id, ...(dryRun ? ['--dry-run'] : [])], {
        execGetnote: exec, fetchImpl, ...(dryRun ? {} : { poster: ingestPayload }), log: (line) => logs.push(line)
      });
      return { ...result, logs: logs.join('\n') };
    };
    const e2eCases = [
      { id: 'gm_test_own_club', title: '外部蓝鲸俱乐部泳训复盘', summary: '蓝鲸俱乐部泳训课程营销与学员续费复盘，教练排班和门店业绩讨论。', transcript: '讨论泳训招生。', expectTriage: 'external', expectVisibility: 'director_only' },
      { id: 'gm_test_own_gym', title: '第三方健身房会籍方案', summary: '第三方健身房会籍卡销售与营销活动，门店业绩复盘。', transcript: '沟通健身房会籍销售。', expectTriage: 'external', expectVisibility: 'director_only' },
      { id: 'gm_test_own_only_yx', title: '仅泳训', summary: '今天沟通泳训课程排班与教练安排，学员续费跟进。', transcript: '讨论泳训排课。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_own_only_hj', title: '仅会籍', summary: '今天沟通会籍续费与会员回访，销售业绩跟进。', transcript: '讨论会籍续费。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_ext_restaurant', title: '外部餐厅业务复盘', summary: '讨论餐厅营销方案与门店引流，餐厅老板希望做开业活动。', transcript: '餐厅开业营销方案讨论。', expectTriage: 'external', expectVisibility: 'director_only' },
      { id: 'gm_test_pos_lunch', title: '28度晨会：前台排班', summary: '28度活水馆晨会安排前台排班与泳训课程，午餐去餐厅聚餐，下午继续门店业绩复盘。', transcript: '28度晨会确认前台排班，午餐去餐厅吃饭，下午复盘门店业绩。', expectTriage: 'auto_team', expectVisibility: 'director_only', image: true }
    ];
    for (const item of e2eCases) {
      const imageUrls = item.image ? [`https://get-notes.umiwi.com/e2e-${item.id}.png?Signature=synthetic`] : [];
      const raw = buildRawMeetingNote({
        noteId: item.id, title: item.title, summaryText: item.summary,
        transcriptText: '', imageUrls, audioOriginal: ''
      });
      const res = await runScriptNote(raw, { transcriptResponse: { success: true, data: { transcript: item.transcript } } });
      const row = await db.one(`SELECT visibility, triage_status, triage_reason, transcript_chars FROM assessment_private.meeting_notes WHERE note_id = $1`, [item.id]);
      const snap = JSON.parse(await snapshotNote(item.id));
      check(`e2e_ownership_${item.id}_stored`, res.exitCode === 0 && res.results[0].triageStatus === item.expectTriage && res.results[0].visibility === item.expectVisibility
        && row?.visibility === item.expectVisibility && row?.triage_status === item.expectTriage && row?.transcript_chars > 0,
      JSON.stringify({ exitCode: res.exitCode, triage: res.results[0]?.triageStatus, visibility: res.results[0]?.visibility, row }));
      const mgr = await manager.request(`/api/tasks/meetings/${item.id}`);
      if (item.image) {
        check(`e2e_positive_${item.id}_default_hidden`, mgr.status === 404 && snap.assets.length === 1
          && (await manager.request(`/api/tasks/meetings/${item.id}/assets/${snap.assets[0].asset_id}`)).status === 404);
        const publishPos = await publishMeetingAsDirector(item.id);
        const mgrAfterPublish = await manager.request(`/api/tasks/meetings/${item.id}`);
        check(`e2e_positive_${item.id}_manager_visible_after_publish`, publishPos.status === 200 && publishPos.body.data.visibility === 'team'
          && mgrAfterPublish.status === 200 && mgrAfterPublish.body.data.meeting.transcriptText.includes('晨会')
          && (await manager.request(`/api/tasks/meetings/${item.id}/assets/${snap.assets[0].asset_id}`)).status === 200);
      } else {
        check(`e2e_negative_${item.id}_manager_blocked`, mgr.status === 404 && snap.assets.length === 0
          && (await manager.request(`/api/tasks/meetings/${item.id}/assets/asset_nonexistent`)).status === 404);
      }
    }

    // (f) P1 端到端：success=true 但 data={} / 空串 / 纯空白文稿 / success=false —— 预检不误报 team；首次仅总监；后续失败保旧；恢复后按完整策略公开
    const emptyVariants = [
      { key: 'obj', response: { success: true, data: {} }, reason: /transcript_empty/ },
      { key: 'str', response: { success: true, data: '' }, reason: /transcript_empty/ },
      { key: 'ws', response: { success: true, data: { transcript: '   \n\t ' } }, reason: /transcript_empty/ },
      { key: 'fail', response: { success: false, error: { code: -1, message: 'timeout' } }, reason: /transcript_fetch_failed/ }
    ];
    for (const variant of emptyVariants) {
      const noteId = `gm_test_empty_${variant.key}`;
      const imageUrl = `https://get-notes.umiwi.com/e2e-empty-${variant.key}.png?Signature=synthetic`;
      const raw = buildRawMeetingNote({
        noteId, title: '闭馆期泳池营销复盘',
        summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音小红书视频号同步发声。',
        transcriptText: '', imageUrls: [imageUrl], audioOriginal: ''
      });
      const dry = await runScriptNote(raw, { transcriptResponse: variant.response, dryRun: true });
      check(`e2e_empty_${variant.key}_dry_preview_not_team`, dry.exitCode === 1 && dry.counts.incomplete === 1
        && /triage=unclear visibility=director_only/.test(dry.logs) && !dry.logs.includes('visibility=team') && /incomplete_preview=/.test(dry.logs), dry.logs);
      const first = await runScriptNote(raw, { transcriptResponse: variant.response });
      const firstSnapRaw = await snapshotNote(noteId);
      const firstSnap = JSON.parse(firstSnapRaw);
      check(`e2e_empty_${variant.key}_first_director_only`, first.exitCode === 1 && first.results[0].incomplete === true && first.results[0].visibility === 'director_only'
        && firstSnap.row.visibility === 'director_only' && firstSnap.row.triage_status === 'unclear' && /不完整/.test(firstSnap.row.triage_reason)
        && firstSnap.row.transcript_chars === 0 && firstSnap.assets.length === 1
        && (await manager.request(`/api/tasks/meetings/${noteId}`)).status === 404,
      JSON.stringify({ exitCode: first.exitCode, triage: first.results[0]?.triageStatus, visibility: first.results[0]?.visibility, row: firstSnap.row }));
      const secondFail = await runScriptNote(raw, { transcriptResponse: variant.response, fetchImpl: failImageFetch });
      check(`e2e_empty_${variant.key}_second_failure_preserves`, secondFail.exitCode === 1 && secondFail.results[0].applied === false && secondFail.results[0].preservedExisting === true
        && secondFail.results[0].visibility === 'director_only' && (await snapshotNote(noteId)) === firstSnapRaw
        && (await manager.request(`/api/tasks/meetings/${noteId}`)).status === 404);
      const recovery = await runScriptNote(raw, {
        transcriptResponse: { success: true, data: { transcript: '28度活水馆晨会确认前台排班与泳池营销排期，会籍续费同步推进。' } }
      });
      const recoverySnap = JSON.parse(await snapshotNote(noteId));
      check(`e2e_empty_${variant.key}_recovery_stays_director_only`, recovery.exitCode === 0 && recovery.results[0].incomplete === false && recovery.results[0].visibility === 'director_only'
        && recoverySnap.row.visibility === 'director_only' && recoverySnap.row.visibility_locked_by_director === false
        && recoverySnap.row.triage_status === 'auto_team' && recoverySnap.row.transcript_chars > 0
        && (await manager.request(`/api/tasks/meetings/${noteId}`)).status === 404
        && (await manager.request(`/api/tasks/meetings/${noteId}/assets/${recoverySnap.assets[0].asset_id}`)).status === 404);
      const publishRecovery = await publishMeetingAsDirector(noteId);
      check(`e2e_empty_${variant.key}_recovery_manager_visible_after_publish`, publishRecovery.status === 200 && publishRecovery.body.data.visibility === 'team'
        && (await manager.request(`/api/tasks/meetings/${noteId}`)).status === 200
        && (await manager.request(`/api/tasks/meetings/${noteId}/assets/${recoverySnap.assets[0].asset_id}`)).status === 200);
    }

    // (g) SQL 层独立复核：contentComplete=true 但空串/纯空白文稿或摘要仍判不完整；首次仅总监；既有成功版本与人工公开/撤回锁定均保留
    const blankCases = [
      { key: 'empty', transcript: '', summary: '28度活水馆闭馆期泳池营销与会籍续费复盘。', reason: 'transcript_empty' },
      { key: 'ws', transcript: '   \n\t ', summary: '28度活水馆闭馆期泳池营销与会籍续费复盘。', reason: 'transcript_empty' },
      { key: 'summary_ws', transcript: '有效逐字稿：28度晨会前台排班。', summary: '   \n\t ', reason: 'summary_empty' }
    ];
    for (const item of blankCases) {
      const noteId = `gm_test_sqlblank_${item.key}`;
      const payload = {
        noteId, source: 'getnote', title: '28度晨会前台排班', noteUrl: '', noteType: 'meeting', recordedAt: '2026-12-26T08:00:00.000Z',
        durationSeconds: 600, durationText: '约 10 分钟', participantsText: '', contentTypeText: '工作会议', recordingInfo: {},
        summaryMd: item.summary, transcriptText: item.transcript, transcriptChars: item.transcript.length, chapters: [], quotes: [],
        triageStatus: 'auto_team', triageReason: '明确命中 28 度归属且常规业务', visibility: 'team', forceVisibility: false,
        contentComplete: true, incompleteReason: '', assets: [], sourceUpdatedAt: null
      };
      const res = await ingestPayload(payload);
      const row = await db.one(`SELECT visibility, triage_status, triage_reason, transcript_chars FROM assessment_private.meeting_notes WHERE note_id = $1`, [noteId]);
      check(`sql_blank_${item.key}_first_director_only`, res.applied === true && res.incomplete === true && res.visibility === 'director_only' && res.triageStatus === 'unclear'
        && row.visibility === 'director_only' && row.triage_status === 'unclear' && row.triage_reason.includes(item.reason)
        && (await manager.request(`/api/tasks/meetings/${noteId}`)).status === 404, JSON.stringify({ res, row }));
    }
    const teamBeforeBlank = await snapshotNote('gm_test_script_06');
    const blankOverrideTeam = await ingestPayload({
      noteId: 'gm_test_script_06', title: '被空白覆盖标题', summaryMd: '28度活水馆晨会复盘。', transcriptText: '   \n\t ', transcriptChars: 4,
      chapters: [], quotes: [], triageStatus: 'auto_team', triageReason: '明确命中', visibility: 'team', contentComplete: true, assets: []
    });
    check('sql_blank_payload_preserves_existing_team_success', blankOverrideTeam.applied === false && blankOverrideTeam.incomplete === true && blankOverrideTeam.preservedExisting === true
      && blankOverrideTeam.visibility === 'team' && (await snapshotNote('gm_test_script_06')) === teamBeforeBlank);

    const lockNoteRaw = buildRawMeetingNote({
      noteId: 'gm_test_blank_lock', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音小红书视频号同步发声。',
      transcriptText: '', imageUrls: ['https://get-notes.umiwi.com/e2e-blank-lock.png?Signature=synthetic'], audioOriginal: ''
    });
    const lockFirst = await runScriptNote(lockNoteRaw, {
      transcriptResponse: { success: true, data: { transcript: '28度活水馆闭馆期泳池营销排期确认。' } }
    });
    check('blank_lock_fixture_default_director_only', lockFirst.exitCode === 0 && lockFirst.results[0].visibility === 'director_only');
    const revokeLock = await admin.request('/api/tasks/meetings/gm_test_blank_lock', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('blank_lock_manual_revoke', revokeLock.status === 200 && revokeLock.body.data.visibility === 'director_only');
    const lockSnapRevoked = await snapshotNote('gm_test_blank_lock');
    const blankAttemptRevoked = await ingestPayload({
      noteId: 'gm_test_blank_lock', title: '被空白覆盖标题', summaryMd: '28度活水馆闭馆期泳池营销与会籍续费复盘。', transcriptText: '   ', transcriptChars: 3,
      chapters: [], quotes: [], triageStatus: 'auto_team', triageReason: '明确命中', visibility: 'team', contentComplete: true, assets: []
    });
    check('sql_blank_payload_respects_manual_revoke_lock', blankAttemptRevoked.applied === false && blankAttemptRevoked.visibility === 'director_only'
      && blankAttemptRevoked.visibilityLockedByDirector === true && (await snapshotNote('gm_test_blank_lock')) === lockSnapRevoked);
    const pubLock = await publishMeetingAsDirector('gm_test_blank_lock');
    check('blank_lock_manual_publish', pubLock.status === 200 && pubLock.body.data.visibility === 'team');
    const lockSnapPublished = await snapshotNote('gm_test_blank_lock');
    const blankAttemptPublished = await ingestPayload({
      noteId: 'gm_test_blank_lock', title: '被空白覆盖标题', summaryMd: '28度活水馆闭馆期泳池营销与会籍续费复盘。', transcriptText: '', transcriptChars: 0,
      chapters: [], quotes: [], triageStatus: 'auto_team', triageReason: '明确命中', visibility: 'director_only', contentComplete: true, assets: []
    });
    check('sql_blank_payload_respects_manual_publish_lock', blankAttemptPublished.applied === false && blankAttemptPublished.visibility === 'team'
      && blankAttemptPublished.visibilityLockedByDirector === true && (await snapshotNote('gm_test_blank_lock')) === lockSnapPublished);

    // (h) 第四轮 P1 端到端：明确本馆主体（28度/活水馆）、温度数值与他馆主体/冲突不得自动公开；保留本馆常规会正例
    const p1E2eCases = [
      { id: 'gm_test_p1_club_temp', title: '蓝鲸游泳馆晨会：泳池水温保持28度', summary: '蓝鲸游泳馆晨会：泳池水温保持28度，今日安排前台排班与营销。', transcript: '今日安排泳池水温保持28度与前台排班。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_p1_shanhai_tempc', title: '山海游泳馆泳训复盘，水温28°C', summary: '山海游泳馆泳训复盘，水温28°C，今日安排课程与门店业绩。', transcript: '水温28°C，今日安排泳训课程。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_p1_mention_ours', title: '蓝鲸游泳馆晨会提及本馆', summary: '蓝鲸游泳馆晨会讨论28度活水馆营销排班方案。', transcript: '今日安排到28度活水馆参观。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_p1_subject_conflict', title: '28度活水馆与蓝鲸游泳馆联合晨会', summary: '28度活水馆与蓝鲸游泳馆联合晨会讨论营销排班。', transcript: '双方晨会讨论前台排班。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_p1_body_temp_only', title: '恒温设备晨会', summary: '今日安排泳池水温28.0°C与28度恒温调试，营销排班跟进。', transcript: '水温28度，今日安排设备检查。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_p1_local_positive', title: '28度活水馆晨会：水温保持28度与营销排班', summary: '28度活水馆晨会安排后台排班，泳池水温保持28度，今日安排门店业绩复盘。', transcript: '28度活水馆晨会确认前台排班与营销排班，水温28°C正常。', expectTriage: 'auto_team', expectVisibility: 'director_only' }
    ];
    for (const item of p1E2eCases) {
      const raw = buildRawMeetingNote({
        noteId: item.id, title: item.title, summaryText: item.summary,
        transcriptText: '', imageUrls: [], audioOriginal: ''
      });
      const res = await runScriptNote(raw, { transcriptResponse: { success: true, data: { transcript: item.transcript } } });
      const row = await db.one(`SELECT visibility, triage_status, triage_reason, transcript_chars FROM assessment_private.meeting_notes WHERE note_id = $1`, [item.id]);
      check(`e2e_p1_${item.id}_triage_stored`, res.exitCode === 0 && res.results[0].triageStatus === item.expectTriage && res.results[0].visibility === item.expectVisibility
        && row?.visibility === item.expectVisibility && row?.triage_status === item.expectTriage && row?.transcript_chars > 0,
      JSON.stringify({ exitCode: res.exitCode, triage: res.results[0]?.triageStatus, visibility: res.results[0]?.visibility, row }));
      const mgr = await manager.request(`/api/tasks/meetings/${item.id}`);
      check(`e2e_p1_${item.id}_manager_hidden_default`, mgr.status === 404);
      if (item.expectTriage === 'auto_team') {
        const publishP1 = await publishMeetingAsDirector(item.id);
        check(`e2e_p1_${item.id}_manager_visible_after_publish`, publishP1.status === 200
          && (await manager.request(`/api/tasks/meetings/${item.id}`)).body.data.meeting.triageStatus === undefined
          && (await admin.request(`/api/tasks/meetings/${item.id}`)).status === 200);
      }
    }

    // (i) 第四轮 P2 端到端：按句/分句语义区分「28度晨会：营销排班。午餐去餐厅」与「外部餐厅经营」
    const p2E2eCases = [
      { id: 'gm_test_p2_sentence_lunch', title: '28度晨会：营销排班。午餐去餐厅。', summary: '28度晨会：营销排班。午餐去餐厅。', transcript: '28度晨会：营销排班。午餐去餐厅。', expectTriage: 'auto_team', expectVisibility: 'director_only' },
      { id: 'gm_test_p2_external_sentence', title: '28度晨会：营销排班。午餐去餐厅。外部餐厅经营。', summary: '28度晨会：营销排班。午餐去餐厅。外部餐厅经营。', transcript: '28度晨会：营销排班。外部餐厅经营讨论。', expectTriage: 'external', expectVisibility: 'director_only' },
      { id: 'gm_test_p2_external_clause', title: '28度晨会：营销排班。午餐去餐厅。', summary: '28度晨会：营销排班。午餐去餐厅。外部餐厅经营讨论。', transcript: '午餐去餐厅与外部餐厅经营讨论。', expectTriage: 'external', expectVisibility: 'director_only' },
      { id: 'gm_test_p2_unclear_meal', title: '团队晨会', summary: '团队晨会讨论前台排班，午餐去餐厅。', transcript: '午餐去餐厅。', expectTriage: 'unclear', expectVisibility: 'director_only' }
    ];
    for (const item of p2E2eCases) {
      const raw = buildRawMeetingNote({
        noteId: item.id, title: item.title, summaryText: item.summary,
        transcriptText: '', imageUrls: [], audioOriginal: ''
      });
      const res = await runScriptNote(raw, { transcriptResponse: { success: true, data: { transcript: item.transcript } } });
      const row = await db.one(`SELECT visibility, triage_status, triage_reason, transcript_chars FROM assessment_private.meeting_notes WHERE note_id = $1`, [item.id]);
      check(`e2e_p2_${item.id}_triage_stored`, res.exitCode === 0 && res.results[0].triageStatus === item.expectTriage && res.results[0].visibility === item.expectVisibility
        && row?.visibility === item.expectVisibility && row?.triage_status === item.expectTriage && row?.transcript_chars > 0,
      JSON.stringify({ exitCode: res.exitCode, triage: res.results[0]?.triageStatus, visibility: res.results[0]?.visibility, row }));
      const mgr = await manager.request(`/api/tasks/meetings/${item.id}`);
      check(`e2e_p2_${item.id}_manager_blocked_default`, mgr.status === 404);
      if (item.expectTriage === 'auto_team') {
        await publishMeetingAsDirector(item.id);
        check(`e2e_p2_${item.id}_manager_visible_after_publish`, (await manager.request(`/api/tasks/meetings/${item.id}`)).status === 200);
      }
    }

    // (j) 配图未验证的 dry-run 预检：明确 unverified、不得断言可公开；模拟配图超时首次隐藏与保旧已由 (d) b1/b2/b3 真实 SQL 链路覆盖
    const previewImageNote = buildRawMeetingNote({
      noteId: 'gm_test_preview_image_unverified', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音小红书视频号同步发声。',
      transcriptText: '28度活水馆闭馆期泳池营销排期确认。',
      imageUrls: ['https://get-notes.umiwi.com/e2e-preview-image.png?Signature=synthetic'], audioOriginal: null
    });
    const previewDry = await runScriptNote(previewImageNote, { dryRun: true });
    check('e2e_preview_images_unverified_not_public', previewDry.exitCode === 0 && previewDry.counts.incomplete === 0
      && /triage=auto_team visibility=director_only/.test(previewDry.logs)
      && /images=allowed:1\/rejected:0\/unverified:1/.test(previewDry.logs)
      && /publishable=no/.test(previewDry.logs)
      && !previewDry.logs.includes('visibility=team') && !previewDry.logs.includes('publishable=unverified') && !previewDry.logs.includes('visibility=unverified'),
    previewDry.logs);
    const previewNoImageNote = buildRawMeetingNote({
      noteId: 'gm_test_preview_no_image', title: '闭馆期泳池营销复盘',
      summaryText: '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音小红书视频号同步发声。',
      transcriptText: '28度活水馆闭馆期泳池营销排期确认。', imageUrls: [], audioOriginal: null
    });
    const previewNoImage = await runScriptNote(previewNoImageNote, { dryRun: true });
    check('e2e_preview_no_image_default_director_only', previewNoImage.exitCode === 0
      && /triage=auto_team visibility=director_only/.test(previewNoImage.logs)
      && /images=allowed:0\/rejected:0/.test(previewNoImage.logs)
      && /publishable=no/.test(previewNoImage.logs), previewNoImage.logs);

    // (k) 第五轮：正向主体证据（可靠归属元数据或明确本馆作为会议主体）端到端预检 + 实际 SQL + 经理可见性
    const r5Cases = [
      { id: 'gm_test_r5_pos_checkin', title: '28度晨会：水温检查和前台排班', summary: '今日安排', transcript: '今日安排', expectTriage: 'auto_team', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_pos_temp', title: '28度晨会：泳池水温保持28度', summary: '今日安排', transcript: '今日安排', expectTriage: 'auto_team', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_whale_water', title: '外部蓝鲸水上中心晨会：参考28度排班', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_non28', title: '非28度项目晨会', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_club_bench', title: '蓝鲸俱乐部晨会：对标28度运营', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_gym_ref', title: '蓝鲸健身房晨会：参考28度营销', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_random_subject', title: '青禾体育晨会：参考28度排班', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_body_only_ref', title: '晨会：今日安排', summary: '今日安排：参考28度排班。', transcript: '今日安排：对标28度运营。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_ref_initial', title: '晨会：今日安排', summary: '28度排班可以参考。', transcript: '今日安排。', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_body_schedule_prefix', title: '今日安排：28度排班', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_negation', title: '28度晨会：本会议与28度无关', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_uncertain', title: '28度晨会？', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_conflict', title: '28度活水馆与蓝鲸游泳馆联合晨会', summary: '今日安排', transcript: '今日安排', expectTriage: 'unclear', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_pos_metadata', title: '今日安排', summary: '今日安排：前台排班与泳池营销复盘。', transcript: '今日安排：前台排班与泳池营销。', venue: '28度活水游泳中心', expectTriage: 'auto_team', expectVisibility: 'director_only' },
      { id: 'gm_test_r5_neg_metadata_conflict', title: '28度晨会：水温检查和前台排班', summary: '今日安排', transcript: '今日安排', venue: '蓝鲸水上中心', expectTriage: 'unclear', expectVisibility: 'director_only' }
    ];
    for (const item of r5Cases) {
      const raw = buildRawMeetingNote({
        noteId: item.id, title: item.title, summaryText: item.summary,
        transcriptText: '', audioOriginal: ''
      });
      if (item.venue) raw.venue = item.venue;
      const transcriptResponse = { success: true, data: { transcript: item.transcript } };
      const dry = await runScriptNote(raw, { transcriptResponse, dryRun: true });
      check(`e2e_r5_${item.id}_dry_preview_pending`, dry.exitCode === 0 && /visibility=director_only/.test(dry.logs)
        && !dry.logs.includes('visibility=team') && /publishable=no/.test(dry.logs)
        && (item.expectTriage === 'auto_team' ? /triage=auto_team/.test(dry.logs) : true), dry.logs);
      const real = await runScriptNote(raw, { transcriptResponse });
      const row = await db.one(`SELECT visibility, triage_status, triage_reason, transcript_chars FROM assessment_private.meeting_notes WHERE note_id = $1`, [item.id]);
      check(`e2e_r5_${item.id}_sql_stored`, real.exitCode === 0 && real.results[0].triageStatus === item.expectTriage && real.results[0].visibility === 'director_only'
        && row?.visibility === 'director_only' && row?.triage_status === item.expectTriage && row?.transcript_chars > 0,
      JSON.stringify({ exitCode: real.exitCode, triage: real.results[0]?.triageStatus, visibility: real.results[0]?.visibility, row }));
      const mgr = await manager.request(`/api/tasks/meetings/${item.id}`);
      check(`e2e_r5_${item.id}_manager_blocked_default`, mgr.status === 404);
      if (item.expectTriage === 'auto_team') {
        await publishMeetingAsDirector(item.id);
        check(`e2e_r5_${item.id}_manager_visible_after_publish`, (await manager.request(`/api/tasks/meetings/${item.id}`)).status === 200
          && (await manager.request(`/api/tasks/meetings/${item.id}`)).body.data.meeting.title === item.title);
      }
    }

    // (l) 第六轮：五来源（元数据/标题/摘要/章节/文稿）主办方独立提取 + 双向冲突；三例带图 + 交叉置换 + 陌生机构 + 非主体引用 + 重同步/人工决策
    const r6Specs = [
      {
        id: 'gm_test_r6_case1', title: '蓝鲸游泳馆晨会',
        summaryText: '本次会议由蓝鲸游泳馆召开，前台排班。', transcriptText: '本次会议由蓝鲸游泳馆召开，前台排班。',
        venue: '28度活水馆', imageUrl: 'https://get-notes.umiwi.com/r6-case1.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r6_case2', title: '28度晨会',
        summaryText: '会议主办方：蓝鲸游泳馆。前台排班。', transcriptText: '会议主办方：蓝鲸游泳馆。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r6-case2.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r6_case3', title: '蓝鲸游泳馆晨会',
        summaryText: '28度晨会：前台排班。', transcriptText: '28度晨会：前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r6-case3.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      // 各来源交叉置换（本馆正向分别位于元数据/标题/摘要/章节/文稿，另一来源为其他主办方）
      {
        id: 'gm_test_r6_perm_meta_title', title: '蓝鲸游泳馆晨会：前台排班',
        summaryText: '今日安排前台排班与门店业绩复盘。', transcriptText: '今日安排前台排班。',
        venue: '28度活水馆', imageUrl: 'https://get-notes.umiwi.com/r6-perm-meta-title.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r6_perm_title_summary', title: '28度晨会：前台排班',
        summaryText: '会议主办方：蓝鲸游泳馆。前台排班。', transcriptText: '今日安排前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r6-perm-title-summary.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r6_perm_summary_chapters', title: '今日安排',
        summaryText: '本次会议由28度活水馆召开，前台排班。', transcriptText: '今日安排前台排班。',
        chapterTitles: ['本次会议由蓝鲸游泳馆召开，前台排班。'],
        imageUrl: 'https://get-notes.umiwi.com/r6-perm-summary-chapters.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r6_perm_chapters_transcript', title: '今日安排',
        summaryText: '今日安排前台排班与门店业绩复盘。', transcriptText: '蓝鲸游泳馆晨会：前台排班。',
        chapterTitles: ['28度晨会：前台排班。'],
        imageUrl: 'https://get-notes.umiwi.com/r6-perm-chapters-transcript.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r6_perm_transcript_metadata', title: '今日安排',
        summaryText: '今日安排前台排班与门店业绩复盘。', transcriptText: '28度晨会：前台排班。',
        venue: '蓝鲸游泳馆', imageUrl: 'https://get-notes.umiwi.com/r6-perm-transcript-meta.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      // 陌生机构（完全不依赖任何机构名黑名单）
      {
        id: 'gm_test_r6_unknown_org_conflict', title: '云栖运动空间晨会：前台排班',
        summaryText: '今日安排前台排班与门店业绩复盘。', transcriptText: '今日安排前台排班。',
        venue: '28度活水馆', imageUrl: 'https://get-notes.umiwi.com/r6-unknown-conflict.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r6_unknown_org_only', title: '松风书院晨会：前台排班',
        summaryText: '今日安排前台排班与门店业绩复盘。', transcriptText: '今日安排前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r6-unknown-only.png?Signature=synthetic',
        expectReason: /未明确命中本馆主体归属/
      },
      // 非主体引用（正文/文稿仅引用、对标）
      {
        id: 'gm_test_r6_reference_only', title: '晨会：今日安排',
        summaryText: '今日安排：参考28度排班。', transcriptText: '今日安排：对标28度运营。',
        expectReason: /未明确命中本馆主体归属/
      }
    ];
    const r6RawById = new Map();
    const r6SnapById = new Map();
    for (const spec of r6Specs) {
      const raw = buildRawMeetingNote({
        noteId: spec.id, title: spec.title, summaryText: spec.summaryText,
        transcriptText: spec.transcriptText, imageUrls: spec.imageUrl ? [spec.imageUrl] : [],
        chapterTitles: spec.chapterTitles || ['开场与业绩同步']
      });
      if (spec.venue) raw.venue = spec.venue;
      r6RawById.set(spec.id, raw);
      const dry = await runScriptNote(raw, { dryRun: true });
      check(`e2e_r6_${spec.id}_dry_preview_not_public`, dry.exitCode === 0 && /visibility=director_only/.test(dry.logs)
        && !dry.logs.includes('visibility=team') && /publishable=no/.test(dry.logs), dry.logs);
      const real = await runScriptNote(raw);
      const snap = JSON.parse(await snapshotNote(spec.id));
      r6SnapById.set(spec.id, snap);
      check(`e2e_r6_${spec.id}_sql_director_only`, real.exitCode === 0 && real.results[0].visibility === 'director_only' && real.results[0].triageStatus === 'unclear'
        && snap.row.visibility === 'director_only' && snap.row.triage_status === 'unclear' && spec.expectReason.test(snap.row.triage_reason)
        && (spec.imageUrl ? snap.assets.length === 1 : snap.assets.length === 0),
      JSON.stringify({ exitCode: real.exitCode, triage: real.results[0]?.triageStatus, visibility: real.results[0]?.visibility, row: snap.row, assets: snap.assets.length }));
      const listRes = await manager.request('/api/tasks/meetings');
      check(`e2e_r6_${spec.id}_manager_list_excludes`, listRes.status === 200 && !listRes.body.data.meetings.some((m) => m.noteId === spec.id)
        && !listRes.text.includes(spec.id), `list leak check ${spec.id}`);
      check(`e2e_r6_${spec.id}_manager_detail_404`, (await manager.request(`/api/tasks/meetings/${spec.id}`)).status === 404);
      if (snap.assets.length > 0) {
        check(`e2e_r6_${spec.id}_manager_asset_404`, (await manager.request(`/api/tasks/meetings/${spec.id}/assets/${snap.assets[0].asset_id}`)).status === 404);
        check(`e2e_r6_${spec.id}_director_asset_200`, (await admin.request(`/api/tasks/meetings/${spec.id}`)).status === 200
          && (await admin.request(`/api/tasks/meetings/${spec.id}/assets/${snap.assets[0].asset_id}`)).status === 200);
      } else {
        check(`e2e_r6_${spec.id}_director_detail_200`, (await admin.request(`/api/tasks/meetings/${spec.id}`)).status === 200);
      }
    }

    // 重同步 + 人工决策：冲突会议重复同步保持 director_only；总监人工公开/撤回决定不被后续同步覆盖
    const case1Raw = r6RawById.get('gm_test_r6_case1');
    const case1Snap = await snapshotNote('gm_test_r6_case1');
    const case1AssetId = r6SnapById.get('gm_test_r6_case1').assets[0].asset_id;
    const resync = await runScriptNote(case1Raw);
    check('e2e_r6_case1_resync_stays_director_only', resync.exitCode === 0 && resync.results[0].visibility === 'director_only'
      && resync.results[0].triageStatus === 'unclear' && (await snapshotNote('gm_test_r6_case1')) === case1Snap);
    check('e2e_r6_case1_resync_manager_still_hidden', (await manager.request('/api/tasks/meetings/gm_test_r6_case1')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r6_case1/assets/${case1AssetId}`)).status === 404
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r6_case1'));
    const manualPubR6 = await publishMeetingAsDirector('gm_test_r6_case1');
    check('e2e_r6_case1_manual_publish', manualPubR6.status === 200 && manualPubR6.body.data.visibility === 'team');
    check('e2e_r6_case1_manual_publish_manager_visible', (await manager.request('/api/tasks/meetings/gm_test_r6_case1')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r6_case1/assets/${case1AssetId}`)).status === 200);
    const resyncAfterPublish = await runScriptNote(case1Raw);
    const rowAfterPublish = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r6_case1'`);
    check('e2e_r6_case1_resync_preserves_manual_publish', resyncAfterPublish.exitCode === 0 && rowAfterPublish.visibility === 'team'
      && rowAfterPublish.visibility_locked_by_director === true && (await manager.request('/api/tasks/meetings/gm_test_r6_case1')).status === 200);
    const manualRevokeR6 = await admin.request('/api/tasks/meetings/gm_test_r6_case1', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('e2e_r6_case1_manual_revoke', manualRevokeR6.status === 200 && manualRevokeR6.body.data.visibility === 'director_only');
    const resyncAfterRevoke = await runScriptNote(case1Raw);
    const rowAfterRevoke = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r6_case1'`);
    check('e2e_r6_case1_resync_preserves_manual_revoke', resyncAfterRevoke.exitCode === 0 && rowAfterRevoke.visibility === 'director_only'
      && rowAfterRevoke.visibility_locked_by_director === true
      && (await manager.request('/api/tasks/meetings/gm_test_r6_case1')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r6_case1/assets/${case1AssetId}`)).status === 404);

    // (m) 第七轮：独立于会议名词的主办声明（简写标签/主动被动/跨字段）+ 主体无法确认；三组带图案例 + 陌生主体 + 标点换行 + 本馆常规正例
    const r7Specs = [
      {
        id: 'gm_test_r7_case1', title: '28度晨会',
        summaryText: '主办：蓝鲸游泳馆。前台排班。', transcriptText: '主办：蓝鲸游泳馆。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r7-case1.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r7_case2', title: '28度晨会',
        summaryText: '由蓝鲸游泳馆主办。前台排班。', transcriptText: '由蓝鲸游泳馆主办。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r7-case2.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r7_case3', title: '蓝鲸游泳馆工作总结',
        summaryText: '主办：蓝鲸游泳馆。前台排班。', transcriptText: '主办：蓝鲸游泳馆。前台排班。',
        venue: '28度活水馆', imageUrl: 'https://get-notes.umiwi.com/r7-case3.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r7_punct_newline', title: '28度晨会',
        summaryText: '主办：\n- 云栖运动空间\n前台排班。', transcriptText: '由青禾体育主办。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r7-punct-newline.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r7_chapter_cross', title: '28度晨会',
        summaryText: '今日安排前台排班与门店业绩复盘。', transcriptText: '今日安排前台排班。',
        chapterTitles: ['青禾体育主办'], imageUrl: 'https://get-notes.umiwi.com/r7-chapter-cross.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r7_metadata_vs_doc', title: '星港亲子中心工作总结',
        summaryText: '今日安排前台排班与门店业绩复盘。', transcriptText: '今日安排前台排班。',
        venue: '28度活水馆', imageUrl: 'https://get-notes.umiwi.com/r7-metadata-doc.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r7_unresolved', title: '28度晨会',
        summaryText: '主办：我们。前台排班。', transcriptText: '主办：我们。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r7-unresolved.png?Signature=synthetic',
        expectReason: /主办声明主体无法确认/
      },
      {
        id: 'gm_test_r7_unknown_only', title: '松风书院工作总结',
        summaryText: '由松风书院主办。前台排班。', transcriptText: '由松风书院主办。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r7-unknown-only.png?Signature=synthetic',
        expectReason: /未明确命中本馆主体归属/
      }
    ];
    const r7RawById = new Map();
    for (const spec of r7Specs) {
      const raw = buildRawMeetingNote({
        noteId: spec.id, title: spec.title, summaryText: spec.summaryText,
        transcriptText: spec.transcriptText, imageUrls: [spec.imageUrl],
        chapterTitles: spec.chapterTitles || ['开场与业绩同步']
      });
      if (spec.venue) raw.venue = spec.venue;
      r7RawById.set(spec.id, raw);
      const dry = await runScriptNote(raw, { dryRun: true });
      check(`e2e_r7_${spec.id}_dry_preview_not_public`, dry.exitCode === 0 && /visibility=director_only/.test(dry.logs)
        && !dry.logs.includes('visibility=team') && /publishable=no/.test(dry.logs), dry.logs);
      const real = await runScriptNote(raw);
      const snap = JSON.parse(await snapshotNote(spec.id));
      check(`e2e_r7_${spec.id}_sql_director_only`, real.exitCode === 0 && real.results[0].visibility === 'director_only' && real.results[0].triageStatus === 'unclear'
        && snap.row.visibility === 'director_only' && snap.row.triage_status === 'unclear' && spec.expectReason.test(snap.row.triage_reason)
        && snap.assets.length === 1,
      JSON.stringify({ exitCode: real.exitCode, triage: real.results[0]?.triageStatus, visibility: real.results[0]?.visibility, row: snap.row, assets: snap.assets.length }));
      const listRes = await manager.request('/api/tasks/meetings');
      check(`e2e_r7_${spec.id}_manager_list_excludes`, listRes.status === 200 && !listRes.body.data.meetings.some((m) => m.noteId === spec.id)
        && !listRes.text.includes(spec.id), `list leak check ${spec.id}`);
      check(`e2e_r7_${spec.id}_manager_detail_404`, (await manager.request(`/api/tasks/meetings/${spec.id}`)).status === 404);
      check(`e2e_r7_${spec.id}_manager_asset_404`, (await manager.request(`/api/tasks/meetings/${spec.id}/assets/${snap.assets[0].asset_id}`)).status === 404);
      check(`e2e_r7_${spec.id}_director_200`, (await admin.request(`/api/tasks/meetings/${spec.id}`)).status === 200
        && (await admin.request(`/api/tasks/meetings/${spec.id}/assets/${snap.assets[0].asset_id}`)).status === 200);
    }

    // 本馆常规正例（含本馆主办声明与配图）：预检标未验证、SQL team、经理端列表/详情/配图均可见
    const r7PositiveRaw = buildRawMeetingNote({
      noteId: 'gm_test_r7_positive', title: '28度晨会：水温检查和前台排班',
      summaryText: '主办：28度活水馆。前台排班。', transcriptText: '本次晨会由28度活水馆主办，前台排班。',
      imageUrls: ['https://get-notes.umiwi.com/r7-positive.png?Signature=synthetic']
    });
    const r7PositiveDry = await runScriptNote(r7PositiveRaw, { dryRun: true });
    check('e2e_r7_positive_dry_unverified', r7PositiveDry.exitCode === 0 && /triage=auto_team visibility=director_only/.test(r7PositiveDry.logs)
      && /images=allowed:1\/rejected:0\/unverified:1/.test(r7PositiveDry.logs)
      && /publishable=no/.test(r7PositiveDry.logs) && !/visibility=team/.test(r7PositiveDry.logs) && !/publishable=unverified/.test(r7PositiveDry.logs), r7PositiveDry.logs);
    const r7PositiveReal = await runScriptNote(r7PositiveRaw);
    const r7PositiveSnap = JSON.parse(await snapshotNote('gm_test_r7_positive'));
    check('e2e_r7_positive_sql_director_only', r7PositiveReal.exitCode === 0 && r7PositiveReal.results[0].visibility === 'director_only' && r7PositiveReal.results[0].triageStatus === 'auto_team'
      && r7PositiveSnap.row.visibility === 'director_only' && r7PositiveSnap.row.visibility_locked_by_director === false
      && r7PositiveSnap.row.triage_status === 'auto_team' && r7PositiveSnap.assets.length === 1,
    JSON.stringify({ row: r7PositiveSnap.row, assets: r7PositiveSnap.assets.length }));
    const r7PositiveListHidden = await manager.request('/api/tasks/meetings');
    check('e2e_r7_positive_manager_hidden_default', r7PositiveListHidden.status === 200 && !r7PositiveListHidden.body.data.meetings.some((m) => m.noteId === 'gm_test_r7_positive')
      && (await manager.request('/api/tasks/meetings/gm_test_r7_positive')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r7_positive/assets/${r7PositiveSnap.assets[0].asset_id}`)).status === 404
      && (await admin.request('/api/tasks/meetings/gm_test_r7_positive')).status === 200);
    const r7PositivePublish = await publishMeetingAsDirector('gm_test_r7_positive');
    const r7PositiveList = await manager.request('/api/tasks/meetings');
    check('e2e_r7_positive_manager_list_includes_after_publish', r7PositivePublish.status === 200 && r7PositivePublish.body.data.visibility === 'team'
      && r7PositiveList.status === 200 && r7PositiveList.body.data.meetings.some((m) => m.noteId === 'gm_test_r7_positive'));
    check('e2e_r7_positive_manager_visible_after_publish', (await manager.request('/api/tasks/meetings/gm_test_r7_positive')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r7_positive/assets/${r7PositiveSnap.assets[0].asset_id}`)).status === 200
      && (await admin.request('/api/tasks/meetings/gm_test_r7_positive')).status === 200);

    // 重同步 + 人工锁定回归（第七轮新案例）：冲突保持待审；人工公开/撤回不被后续同步覆盖
    const r7Case1Raw = r7RawById.get('gm_test_r7_case1');
    const r7Case1Snap = await snapshotNote('gm_test_r7_case1');
    const r7Case1AssetId = JSON.parse(r7Case1Snap).assets[0].asset_id;
    const r7Resync = await runScriptNote(r7Case1Raw);
    check('e2e_r7_case1_resync_stays_director_only', r7Resync.exitCode === 0 && r7Resync.results[0].visibility === 'director_only'
      && r7Resync.results[0].triageStatus === 'unclear' && (await snapshotNote('gm_test_r7_case1')) === r7Case1Snap);
    check('e2e_r7_case1_resync_manager_still_hidden', (await manager.request('/api/tasks/meetings/gm_test_r7_case1')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r7_case1/assets/${r7Case1AssetId}`)).status === 404
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r7_case1'));
    const manualPubR7 = await publishMeetingAsDirector('gm_test_r7_case1');
    check('e2e_r7_case1_manual_publish', manualPubR7.status === 200 && manualPubR7.body.data.visibility === 'team');
    check('e2e_r7_case1_manual_publish_manager_visible', (await manager.request('/api/tasks/meetings/gm_test_r7_case1')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r7_case1/assets/${r7Case1AssetId}`)).status === 200
      && (await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r7_case1'));
    const r7ResyncAfterPublish = await runScriptNote(r7Case1Raw);
    const r7RowAfterPublish = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r7_case1'`);
    check('e2e_r7_case1_resync_preserves_manual_publish', r7ResyncAfterPublish.exitCode === 0 && r7RowAfterPublish.visibility === 'team'
      && r7RowAfterPublish.visibility_locked_by_director === true && (await manager.request('/api/tasks/meetings/gm_test_r7_case1')).status === 200);
    const manualRevokeR7 = await admin.request('/api/tasks/meetings/gm_test_r7_case1', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('e2e_r7_case1_manual_revoke', manualRevokeR7.status === 200 && manualRevokeR7.body.data.visibility === 'director_only');
    const r7ResyncAfterRevoke = await runScriptNote(r7Case1Raw);
    const r7RowAfterRevoke = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r7_case1'`);
    check('e2e_r7_case1_resync_preserves_manual_revoke', r7ResyncAfterRevoke.exitCode === 0 && r7RowAfterRevoke.visibility === 'director_only'
      && r7RowAfterRevoke.visibility_locked_by_director === true
      && (await manager.request('/api/tasks/meetings/gm_test_r7_case1')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r7_case1/assets/${r7Case1AssetId}`)).status === 404
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r7_case1'));

    // (n) 第八轮：按来源保留原文 + 折叠软换行补充扫描（不跨字段拼接），主办/会议归属标记须完整解析且唯一指向本馆
    const r8Specs = [
      {
        id: 'gm_test_r8_case1', title: '28度晨会',
        summaryText: '由蓝鲸游泳馆\n主办。', transcriptText: '由蓝鲸游泳馆\n主办。',
        imageUrl: 'https://get-notes.umiwi.com/r8-case1.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r8_case2', title: '28度晨会',
        summaryText: '由\n蓝鲸游泳馆\n主办。', transcriptText: '由\n蓝鲸游泳馆\n主办。',
        imageUrl: 'https://get-notes.umiwi.com/r8-case2.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r8_case3', title: '28度晨会',
        summaryText: '会议归属不明。前台排班。', transcriptText: '会议归属不明。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r8-case3.png?Signature=synthetic',
        expectReason: /主办声明主体无法确认/
      },
      {
        id: 'gm_test_r8_break_mixed', title: '28度晨会',
        summaryText: '主办：28度活水馆\n承办：蓝鲸游泳馆', transcriptText: '由青禾体育承办。',
        imageUrl: 'https://get-notes.umiwi.com/r8-break-mixed.png?Signature=synthetic',
        expectReason: /主体冲突/
      },
      {
        id: 'gm_test_r8_negation', title: '28度晨会',
        summaryText: '不是由28度活水馆主办。前台排班。', transcriptText: '并非由本馆主办。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r8-negation.png?Signature=synthetic',
        expectReason: /否定/
      },
      {
        id: 'gm_test_r8_unknown_synonym', title: '28度晨会',
        summaryText: '会议归属待定。前台排班。', transcriptText: '由不明机构主办。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r8-unknown-synonym.png?Signature=synthetic',
        expectReason: /主办声明主体无法确认/
      },
      {
        id: 'gm_test_r8_unknown_only', title: '今日安排',
        summaryText: '会议归属不明。前台排班。', transcriptText: '会议归属不明。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r8-unknown-only.png?Signature=synthetic',
        expectReason: /主办声明主体无法确认/
      },
      {
        id: 'gm_test_r8_crossfield', title: '28度晨会',
        summaryText: '会议归属', transcriptText: '28度活水馆。前台排班。',
        imageUrl: 'https://get-notes.umiwi.com/r8-crossfield.png?Signature=synthetic',
        expectReason: /主办声明主体无法确认/
      }
    ];
    const r8RawById = new Map();
    for (const spec of r8Specs) {
      const raw = buildRawMeetingNote({
        noteId: spec.id, title: spec.title, summaryText: spec.summaryText,
        transcriptText: spec.transcriptText, imageUrls: [spec.imageUrl],
        chapterTitles: spec.chapterTitles || ['开场与业绩同步']
      });
      if (spec.venue) raw.venue = spec.venue;
      r8RawById.set(spec.id, raw);
      const dry = await runScriptNote(raw, { dryRun: true });
      check(`e2e_r8_${spec.id}_dry_preview_not_public`, dry.exitCode === 0 && /visibility=director_only/.test(dry.logs)
        && !dry.logs.includes('visibility=team') && /publishable=no/.test(dry.logs), dry.logs);
      const real = await runScriptNote(raw);
      const snap = JSON.parse(await snapshotNote(spec.id));
      check(`e2e_r8_${spec.id}_sql_director_only`, real.exitCode === 0 && real.results[0].visibility === 'director_only' && real.results[0].triageStatus === 'unclear'
        && snap.row.visibility === 'director_only' && snap.row.triage_status === 'unclear' && spec.expectReason.test(snap.row.triage_reason)
        && snap.assets.length === 1,
      JSON.stringify({ exitCode: real.exitCode, triage: real.results[0]?.triageStatus, visibility: real.results[0]?.visibility, row: snap.row, assets: snap.assets.length }));
      const listRes = await manager.request('/api/tasks/meetings');
      check(`e2e_r8_${spec.id}_manager_list_excludes`, listRes.status === 200 && !listRes.body.data.meetings.some((m) => m.noteId === spec.id)
        && !listRes.text.includes(spec.id), `list leak check ${spec.id}`);
      check(`e2e_r8_${spec.id}_manager_detail_404`, (await manager.request(`/api/tasks/meetings/${spec.id}`)).status === 404);
      check(`e2e_r8_${spec.id}_manager_asset_404`, (await manager.request(`/api/tasks/meetings/${spec.id}/assets/${snap.assets[0].asset_id}`)).status === 404);
      check(`e2e_r8_${spec.id}_director_200`, (await admin.request(`/api/tasks/meetings/${spec.id}`)).status === 200
        && (await admin.request(`/api/tasks/meetings/${spec.id}/assets/${snap.assets[0].asset_id}`)).status === 200);
    }

    // 本馆常规正例（带图）：本馆断行主办声明自动公开；预检标未验证，SQL team，经理列表/详情/配图 200，总监 200
    const r8PositiveRaw = buildRawMeetingNote({
      noteId: 'gm_test_r8_positive', title: '28度晨会：水温检查和前台排班',
      summaryText: '由\n28度活水馆\n主办。前台排班。', transcriptText: '本次晨会由28度活水馆主办，前台排班。',
      imageUrls: ['https://get-notes.umiwi.com/r8-positive.png?Signature=synthetic']
    });
    const r8PositiveDry = await runScriptNote(r8PositiveRaw, { dryRun: true });
    check('e2e_r8_positive_dry_unverified', r8PositiveDry.exitCode === 0 && /triage=auto_team visibility=director_only/.test(r8PositiveDry.logs)
      && /images=allowed:1\/rejected:0\/unverified:1/.test(r8PositiveDry.logs)
      && /publishable=no/.test(r8PositiveDry.logs) && !/visibility=team/.test(r8PositiveDry.logs) && !/publishable=unverified/.test(r8PositiveDry.logs), r8PositiveDry.logs);
    const r8PositiveReal = await runScriptNote(r8PositiveRaw);
    const r8PositiveSnap = JSON.parse(await snapshotNote('gm_test_r8_positive'));
    check('e2e_r8_positive_sql_director_only', r8PositiveReal.exitCode === 0 && r8PositiveReal.results[0].visibility === 'director_only' && r8PositiveReal.results[0].triageStatus === 'auto_team'
      && r8PositiveSnap.row.visibility === 'director_only' && r8PositiveSnap.row.visibility_locked_by_director === false
      && r8PositiveSnap.row.triage_status === 'auto_team' && r8PositiveSnap.assets.length === 1,
    JSON.stringify({ row: r8PositiveSnap.row, assets: r8PositiveSnap.assets.length }));
    const r8PositiveListHidden = await manager.request('/api/tasks/meetings');
    check('e2e_r8_positive_manager_hidden_default', r8PositiveListHidden.status === 200 && !r8PositiveListHidden.body.data.meetings.some((m) => m.noteId === 'gm_test_r8_positive')
      && (await manager.request('/api/tasks/meetings/gm_test_r8_positive')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_positive/assets/${r8PositiveSnap.assets[0].asset_id}`)).status === 404
      && (await admin.request('/api/tasks/meetings/gm_test_r8_positive')).status === 200);
    const r8PositivePublish = await publishMeetingAsDirector('gm_test_r8_positive');
    const r8PositiveList = await manager.request('/api/tasks/meetings');
    check('e2e_r8_positive_manager_list_includes_after_publish', r8PositivePublish.status === 200 && r8PositivePublish.body.data.visibility === 'team'
      && r8PositiveList.status === 200 && r8PositiveList.body.data.meetings.some((m) => m.noteId === 'gm_test_r8_positive'));
    check('e2e_r8_positive_manager_visible_after_publish', (await manager.request('/api/tasks/meetings/gm_test_r8_positive')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_positive/assets/${r8PositiveSnap.assets[0].asset_id}`)).status === 200
      && (await admin.request('/api/tasks/meetings/gm_test_r8_positive')).status === 200);

    // 无主办/归属声明但明确本馆的常规会议保留自动公开；人工撤回后重同步不得重新公开
    const r8PositiveNoDeclRaw = buildRawMeetingNote({
      noteId: 'gm_test_r8_positive_nodecl', title: '28度活水馆闭馆期泳池营销复盘',
      summaryText: '闭馆期泳池营销与会籍续费排班确认，前台做好接待。', transcriptText: '确认闭馆期营销排班与前台接待。',
      imageUrls: ['https://get-notes.umiwi.com/r8-positive-nodecl.png?Signature=synthetic']
    });
    const r8NoDeclDry = await runScriptNote(r8PositiveNoDeclRaw, { dryRun: true });
    check('e2e_r8_positive_nodecl_dry_unverified', r8NoDeclDry.exitCode === 0 && /triage=auto_team visibility=director_only/.test(r8NoDeclDry.logs)
      && /images=allowed:1\/rejected:0\/unverified:1/.test(r8NoDeclDry.logs)
      && /publishable=no/.test(r8NoDeclDry.logs) && !/visibility=team/.test(r8NoDeclDry.logs) && !/publishable=unverified/.test(r8NoDeclDry.logs), r8NoDeclDry.logs);
    const r8NoDeclReal = await runScriptNote(r8PositiveNoDeclRaw);
    const r8NoDeclSnap = JSON.parse(await snapshotNote('gm_test_r8_positive_nodecl'));
    check('e2e_r8_positive_nodecl_sql_director_only', r8NoDeclReal.exitCode === 0 && r8NoDeclReal.results[0].visibility === 'director_only' && r8NoDeclReal.results[0].triageStatus === 'auto_team'
      && r8NoDeclSnap.row.visibility === 'director_only' && r8NoDeclSnap.row.visibility_locked_by_director === false
      && r8NoDeclSnap.row.triage_status === 'auto_team' && r8NoDeclSnap.assets.length === 1,
    JSON.stringify({ row: r8NoDeclSnap.row, assets: r8NoDeclSnap.assets.length }));
    const r8NoDeclListHidden = await manager.request('/api/tasks/meetings');
    check('e2e_r8_positive_nodecl_manager_hidden_default', r8NoDeclListHidden.status === 200 && !r8NoDeclListHidden.body.data.meetings.some((m) => m.noteId === 'gm_test_r8_positive_nodecl')
      && (await manager.request('/api/tasks/meetings/gm_test_r8_positive_nodecl')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_positive_nodecl/assets/${r8NoDeclSnap.assets[0].asset_id}`)).status === 404);
    const r8NoDeclPublish = await publishMeetingAsDirector('gm_test_r8_positive_nodecl');
    const r8NoDeclList = await manager.request('/api/tasks/meetings');
    check('e2e_r8_positive_nodecl_manager_list_includes_after_publish', r8NoDeclPublish.status === 200 && r8NoDeclPublish.body.data.visibility === 'team'
      && r8NoDeclList.status === 200 && r8NoDeclList.body.data.meetings.some((m) => m.noteId === 'gm_test_r8_positive_nodecl'));
    check('e2e_r8_positive_nodecl_manager_visible', (await manager.request('/api/tasks/meetings/gm_test_r8_positive_nodecl')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_positive_nodecl/assets/${r8NoDeclSnap.assets[0].asset_id}`)).status === 200
      && (await admin.request('/api/tasks/meetings/gm_test_r8_positive_nodecl')).status === 200);
    const r8NoDeclRevoke = await admin.request('/api/tasks/meetings/gm_test_r8_positive_nodecl', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('e2e_r8_positive_nodecl_manual_revoke', r8NoDeclRevoke.status === 200 && r8NoDeclRevoke.body.data.visibility === 'director_only');
    check('e2e_r8_positive_nodecl_manual_revoke_manager_hidden', (await manager.request('/api/tasks/meetings/gm_test_r8_positive_nodecl')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_positive_nodecl/assets/${r8NoDeclSnap.assets[0].asset_id}`)).status === 404
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r8_positive_nodecl'));
    const r8NoDeclResyncAfterRevoke = await runScriptNote(r8PositiveNoDeclRaw);
    const r8NoDeclRowAfterRevoke = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r8_positive_nodecl'`);
    check('e2e_r8_positive_nodecl_resync_preserves_manual_revoke', r8NoDeclResyncAfterRevoke.exitCode === 0 && r8NoDeclRowAfterRevoke.visibility === 'director_only'
      && r8NoDeclRowAfterRevoke.visibility_locked_by_director === true
      && (await manager.request('/api/tasks/meetings/gm_test_r8_positive_nodecl')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_positive_nodecl/assets/${r8NoDeclSnap.assets[0].asset_id}`)).status === 404
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r8_positive_nodecl'));

    // 重同步 + 人工锁定回归（第八轮冲突案例）：冲突保持待审；人工公开/撤回不被后续同步覆盖
    const r8Case1Raw = r8RawById.get('gm_test_r8_case1');
    const r8Case1Snap = await snapshotNote('gm_test_r8_case1');
    const r8Case1AssetId = JSON.parse(r8Case1Snap).assets[0].asset_id;
    const r8Resync = await runScriptNote(r8Case1Raw);
    check('e2e_r8_case1_resync_stays_director_only', r8Resync.exitCode === 0 && r8Resync.results[0].visibility === 'director_only'
      && r8Resync.results[0].triageStatus === 'unclear' && (await snapshotNote('gm_test_r8_case1')) === r8Case1Snap);
    check('e2e_r8_case1_resync_manager_still_hidden', (await manager.request('/api/tasks/meetings/gm_test_r8_case1')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_case1/assets/${r8Case1AssetId}`)).status === 404
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r8_case1'));
    const manualPubR8 = await publishMeetingAsDirector('gm_test_r8_case1');
    check('e2e_r8_case1_manual_publish', manualPubR8.status === 200 && manualPubR8.body.data.visibility === 'team');
    check('e2e_r8_case1_manual_publish_manager_visible', (await manager.request('/api/tasks/meetings/gm_test_r8_case1')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_case1/assets/${r8Case1AssetId}`)).status === 200
      && (await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r8_case1'));
    const r8ResyncAfterPublish = await runScriptNote(r8Case1Raw);
    const r8RowAfterPublish = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r8_case1'`);
    check('e2e_r8_case1_resync_preserves_manual_publish', r8ResyncAfterPublish.exitCode === 0 && r8RowAfterPublish.visibility === 'team'
      && r8RowAfterPublish.visibility_locked_by_director === true && (await manager.request('/api/tasks/meetings/gm_test_r8_case1')).status === 200);
    const manualRevokeR8 = await admin.request('/api/tasks/meetings/gm_test_r8_case1', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('e2e_r8_case1_manual_revoke', manualRevokeR8.status === 200 && manualRevokeR8.body.data.visibility === 'director_only');
    const r8ResyncAfterRevoke = await runScriptNote(r8Case1Raw);
    const r8RowAfterRevoke = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r8_case1'`);
    check('e2e_r8_case1_resync_preserves_manual_revoke', r8ResyncAfterRevoke.exitCode === 0 && r8RowAfterRevoke.visibility === 'director_only'
      && r8RowAfterRevoke.visibility_locked_by_director === true
      && (await manager.request('/api/tasks/meetings/gm_test_r8_case1')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r8_case1/assets/${r8Case1AssetId}`)).status === 404
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r8_case1'));

    // (o) 第九轮：取代自动公开方案——所有新会默认仅总监可见，分类仅供提示；仅总监逐场公开/撤回覆盖纪要/章节/逐字稿/白板图
    const r9Png = createDemoBoardPng();
    const r9UrlA = 'https://get-notes.umiwi.com/r9-regular-a.png?Signature=synthetic';
    const r9Summary = '28度活水馆晨会：水温检查正常，前台排班与营销复盘。R9-SUMMARY-MARK';
    const r9Transcript = '🟢 说话人1 [00:00:00]\nR9-TRANSCRIPT-MARK 确认前台排班与水温检查。';
    const r9Build = buildMeetingNotePayload({
      noteId: 'gm_test_r9_regular', title: '28度晨会：水温检查和前台排班',
      summaryText: r9Summary, transcriptText: r9Transcript, imageUrl: r9UrlA
    });
    const r9Raw = buildRawMeetingNote({
      noteId: 'gm_test_r9_regular', title: '28度晨会：水温检查和前台排班',
      summaryText: r9Summary, transcriptText: r9Transcript, imageUrls: [r9UrlA], audioOriginal: r9Transcript
    });
    const r9Dry = await runScriptNote(r9Raw, { dryRun: true });
    check('r9_regular_preflight_default_hidden', r9Dry.exitCode === 0 && /triage=auto_team visibility=director_only/.test(r9Dry.logs)
      && /publishable=no/.test(r9Dry.logs) && /images=allowed:1\/rejected:0\/unverified:1/.test(r9Dry.logs)
      && !r9Dry.logs.includes('visibility=team') && !r9Dry.logs.includes('publishable=unverified') && !r9Dry.logs.includes('visibility=unverified'), r9Dry.logs);
    const r9Real = await runScriptNote(r9Raw);
    const r9ScriptRow = await db.one(`SELECT visibility, visibility_locked_by_director, triage_status, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r9_regular'`);
    check('r9_regular_sync_default_hidden', r9Real.exitCode === 0 && r9Real.results[0].visibility === 'director_only' && r9Real.results[0].triageStatus === 'auto_team'
      && r9ScriptRow.visibility === 'director_only' && r9ScriptRow.visibility_locked_by_director === false && r9ScriptRow.triage_status === 'auto_team' && /^[0-9a-f]{32}$/.test(r9ScriptRow.content_hash),
    JSON.stringify({ res: r9Real.results[0], row: r9ScriptRow }));
    // 以同一份完整载荷作为后续同版本/变更版本重同步的基线，确保内容指纹一致
    const r9Seed = await ingestPayload(r9Build.payload);
    const r9Row1 = await db.one(`SELECT visibility, visibility_locked_by_director, triage_status, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r9_regular'`);
    check('r9_seed_payload_default_hidden', r9Seed.visibility === 'director_only' && r9Seed.visibilityLockedByDirector === false && r9Row1.visibility === 'director_only' && /^[0-9a-f]{32}$/.test(r9Row1.content_hash));
    const r9AssetId = r9Build.assetId;
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      const list = await client.request('/api/tasks/meetings');
      check(`r9_regular_hidden_${label}`, list.status === 200 && !list.body.data.meetings.some((m) => m.noteId === 'gm_test_r9_regular')
        && (await client.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404
        && (await client.request(`/api/tasks/meetings/gm_test_r9_regular/assets/${r9AssetId}`)).status === 404);
    }
    const r9DirDetail = await admin.request('/api/tasks/meetings/gm_test_r9_regular');
    const r9DirAsset = await admin.request(`/api/tasks/meetings/gm_test_r9_regular/assets/${r9AssetId}`);
    check('r9_director_detail_and_asset_visible', r9DirDetail.status === 200 && r9DirDetail.body.data.meeting.summaryMd.includes('R9-SUMMARY-MARK')
      && r9DirDetail.body.data.meeting.chapters.some((c) => c.title === '开场与业绩同步')
      && r9DirDetail.body.data.meeting.transcriptText.includes('R9-TRANSCRIPT-MARK')
      && r9DirAsset.status === 200 && r9DirAsset.buffer.equals(r9Png),
    JSON.stringify({ detailStatus: r9DirDetail.status, hasSummary: r9DirDetail.body?.data?.meeting?.summaryMd?.includes('R9-SUMMARY-MARK'), chapters: r9DirDetail.body?.data?.meeting?.chapters, hasTranscript: r9DirDetail.body?.data?.meeting?.transcriptText?.includes('R9-TRANSCRIPT-MARK'), assetStatus: r9DirAsset.status, assetLen: r9DirAsset.buffer?.length, pngLen: r9Png.length }));
    // 越权：经理两人、白名单市场部、非白名单市场部、教练均不能切换公开范围
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer], ['marketing_b', marketingB], ['coach', coach]]) {
      const denied = await client.request('/api/tasks/meetings/gm_test_r9_regular', { method: 'PATCH', body: { visibility: 'team' } });
      check(`r9_non_director_patch_403_${label}`, denied.status === 403);
    }
    const r9Pub = await publishMeetingAsDirector('gm_test_r9_regular');
    const r9RowPub = await db.one(`SELECT visibility, visibility_locked_by_director, visibility_locked_at FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r9_regular'`);
    check('r9_director_publish_locks_team', r9Pub.status === 200 && r9Pub.body.data.visibility === 'team' && r9Pub.body.data.visibilityLockedByDirector === true
      && r9RowPub.visibility === 'team' && r9RowPub.visibility_locked_by_director === true && r9RowPub.visibility_locked_at !== null);
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      const list = await client.request('/api/tasks/meetings');
      const detail = await client.request('/api/tasks/meetings/gm_test_r9_regular');
      const asset = await client.request(`/api/tasks/meetings/gm_test_r9_regular/assets/${r9AssetId}`);
      check(`r9_published_visible_full_content_${label}`, list.status === 200 && list.body.data.meetings.some((m) => m.noteId === 'gm_test_r9_regular')
        && !list.text.includes('transcriptText') && !list.text.includes('contentBase64')
        && detail.status === 200 && detail.body.data.meeting.summaryMd.includes('R9-SUMMARY-MARK')
        && detail.body.data.meeting.chapters.some((c) => c.title === '开场与业绩同步')
        && detail.body.data.meeting.transcriptText.includes('R9-TRANSCRIPT-MARK')
        && asset.status === 200 && asset.headers.get('content-type') === 'image/png' && asset.buffer.equals(r9Png));
    }
    // 任务与草稿权限不变：经理/白名单市场部仍看不到草稿与 director_only 任务
    const r9MgrTasks = await manager.request('/api/tasks');
    const r9ViewerTasks = await viewer.request('/api/tasks');
    const r9DraftCount = await db.one(`SELECT count(*)::int AS n FROM assessment_private.tasks WHERE status = 'draft'`);
    check('r9_task_and_draft_permissions_unchanged', r9MgrTasks.status === 200 && r9ViewerTasks.status === 200
      && r9MgrTasks.body.data.tasks.every((t) => t.status !== 'draft' && t.visibility === 'team')
      && r9ViewerTasks.body.data.tasks.every((t) => t.status !== 'draft' && t.visibility === 'team')
      && r9DraftCount.n >= 1 && (await admin.request('/api/tasks')).body.data.tasks.some((t) => t.status === 'draft'));
    // 总监撤回：纪要/章节/逐字稿/白板图对经理两人及白名单市场部立即恢复不可见
    const r9Revoke = await admin.request('/api/tasks/meetings/gm_test_r9_regular', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('r9_director_revoke_locks_hidden', r9Revoke.status === 200 && r9Revoke.body.data.visibility === 'director_only' && r9Revoke.body.data.visibilityLockedByDirector === true);
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      check(`r9_revoked_hidden_${label}`, !(await client.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r9_regular')
        && (await client.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404
        && (await client.request(`/api/tasks/meetings/gm_test_r9_regular/assets/${r9AssetId}`)).status === 404);
    }
    // 同版本重跑：保留人工撤回决定与锁定
    const r9ResyncRevoked = await ingestPayload(r9Build.payload);
    const r9RowRevoked = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r9_regular'`);
    check('r9_resync_same_version_preserves_revoke', r9ResyncRevoked.applied === true && r9ResyncRevoked.visibility === 'director_only'
      && r9ResyncRevoked.visibilityLockedByDirector === true && r9ResyncRevoked.decisionPreserved === true && r9ResyncRevoked.contentChanged === false
      && r9RowRevoked.visibility === 'director_only' && r9RowRevoked.visibility_locked_by_director === true
      && (await manager.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404);
    const r9Repub = await publishMeetingAsDirector('gm_test_r9_regular');
    check('r9_director_republish_same_content', r9Repub.status === 200 && (await manager.request('/api/tasks/meetings/gm_test_r9_regular')).status === 200);
    // 内容变化：即使同步载荷伪造 visibility=team + forceVisibility=true，也不得自动公开新内容
    const r9V2Payload = {
      ...r9Build.payload,
      summaryMd: `${r9Build.payload.summaryMd}\n\nR9-SUMMARY-V2`,
      transcriptText: `${r9Build.payload.transcriptText}\nR9-TRANSCRIPT-V2`,
      visibility: 'team', forceVisibility: true
    };
    const r9ChangedV2 = await ingestPayload(r9V2Payload);
    const r9RowV2 = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r9_regular'`);
    check('r9_changed_content_cannot_auto_publish', r9ChangedV2.applied === true && r9ChangedV2.visibility === 'director_only' && r9ChangedV2.visibilityLockedByDirector === false
      && r9ChangedV2.contentChanged === true && r9ChangedV2.autoPublishBlocked === true && r9ChangedV2.forceVisibilityIgnored === true && r9ChangedV2.requiresDirectorReview === true
      && r9RowV2.visibility === 'director_only' && r9RowV2.visibility_locked_by_director === false && r9RowV2.content_hash !== r9Row1.content_hash);
    check('r9_changed_content_hidden_until_reconfirmed', (await manager.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404
      && (await managerM.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404
      && (await viewer.request(`/api/tasks/meetings/gm_test_r9_regular/assets/${r9AssetId}`)).status === 404
      && (await admin.request('/api/tasks/meetings/gm_test_r9_regular')).body.data.meeting.summaryMd.includes('R9-SUMMARY-V2'));
    const r9PubV2 = await publishMeetingAsDirector('gm_test_r9_regular');
    const r9V2Detail = await manager.request('/api/tasks/meetings/gm_test_r9_regular');
    check('r9_changed_content_visible_after_reconfirm', r9PubV2.status === 200 && r9V2Detail.status === 200
      && r9V2Detail.body.data.meeting.summaryMd.includes('R9-SUMMARY-V2') && r9V2Detail.body.data.meeting.transcriptText.includes('R9-TRANSCRIPT-V2'));
    // 仅章节变化也重置公开确认
    const r9V3Payload = {
      ...r9Build.payload,
      summaryMd: r9V2Payload.summaryMd,
      transcriptText: r9V2Payload.transcriptText,
      chapters: [...r9Build.payload.chapters, { startMs: 120000, timeText: '00:02:00', title: 'R9-CHAPTER-V3' }]
    };
    const r9ChangedV3 = await ingestPayload(r9V3Payload);
    check('r9_changed_chapters_reset_to_review', r9ChangedV3.applied === true && r9ChangedV3.visibility === 'director_only'
      && r9ChangedV3.contentChanged === true && r9ChangedV3.requiresDirectorReview === true
      && (await manager.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404);
    await publishMeetingAsDirector('gm_test_r9_regular');
    const r9V3Detail = await manager.request('/api/tasks/meetings/gm_test_r9_regular');
    check('r9_changed_chapters_visible_after_reconfirm', r9V3Detail.status === 200
      && r9V3Detail.body.data.meeting.chapters.some((c) => c.title === 'R9-CHAPTER-V3'));
    // 白板图变化（不同配图资产）也重置公开确认，需总监重新确认
    const r9UrlB = 'https://get-notes.umiwi.com/r9-regular-b.png?Signature=synthetic';
    const r9BuildB = buildMeetingNotePayload({
      noteId: 'gm_test_r9_regular', title: '28度晨会：水温检查和前台排班',
      summaryText: r9V2Payload.summaryMd.replace('28度活水馆晨会：', ''), transcriptText: r9V2Payload.transcriptText, imageUrl: r9UrlB
    });
    // 保持摘要与 V3 一致以便仅白板图变化；直接构造同内容 + 新资产
    const r9V4Payload = { ...r9V3Payload, assets: r9BuildB.payload.assets };
    const r9ChangedV4 = await ingestPayload(r9V4Payload);
    check('r9_changed_image_reset_to_review', r9ChangedV4.applied === true && r9ChangedV4.visibility === 'director_only' && r9ChangedV4.contentChanged === true
      && (await manager.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r9_regular/assets/${r9BuildB.assetId}`)).status === 404);
    // 失败保旧：已公开版本遇到不完整同步原子保留成功版本与公开决定
    const r9PubV4 = await publishMeetingAsDirector('gm_test_r9_regular');
    const r9SnapBeforeFail = await snapshotNote('gm_test_r9_regular');
    const r9FailedSync = await ingestPayload({
      ...r9V4Payload, contentComplete: false, incompleteReason: 'transcript_fetch_failed', transcriptText: '', assets: [], visibility: 'director_only', forceVisibility: true
    });
    check('r9_failed_sync_preserves_published_version', r9PubV4.status === 200 && r9FailedSync.applied === false && r9FailedSync.preservedExisting === true
      && r9FailedSync.visibility === 'team' && r9FailedSync.visibilityLockedByDirector === true
      && (await snapshotNote('gm_test_r9_regular')) === r9SnapBeforeFail
      && (await manager.request('/api/tasks/meetings/gm_test_r9_regular')).status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r9_regular/assets/${r9BuildB.assetId}`)).status === 200);
    // 人工撤回后内容变化：仍保持仅总监可见且保留人工撤回锁定
    await admin.request('/api/tasks/meetings/gm_test_r9_regular', { method: 'PATCH', body: { visibility: 'director_only' } });
    const r9V5Payload = { ...r9V4Payload, summaryMd: `${r9V4Payload.summaryMd}\n\nR9-SUMMARY-V5` };
    const r9ChangedV5 = await ingestPayload(r9V5Payload);
    const r9RowV5 = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r9_regular'`);
    check('r9_revoke_preserved_across_content_change', r9ChangedV5.applied === true && r9ChangedV5.visibility === 'director_only' && r9ChangedV5.visibilityLockedByDirector === true
      && r9ChangedV5.contentChanged === true && r9ChangedV5.decisionPreserved === true
      && r9RowV5.visibility === 'director_only' && r9RowV5.visibility_locked_by_director === true
      && (await manager.request('/api/tasks/meetings/gm_test_r9_regular')).status === 404);

    // (p) 第九轮历史数据迁移：旧自动公开记录无人工确认转待审；已有人工公开/撤回决定保留；内容指纹回填
    const legacySpecs = [
      { id: 'gm_test_legacy_auto_pub', title: '28度晨会：前台排班', summary: '28度活水馆晨会安排前台排班与门店业绩复盘。', transcript: '28度晨会确认前台排班。' },
      { id: 'gm_test_legacy_manual_pub', title: '28度晨会：营销排班', summary: '28度活水馆晨会安排营销排班与抖音发布。', transcript: '28度晨会确认营销排班。' },
      { id: 'gm_test_legacy_manual_revoke', title: '28度晨会：泳池排班', summary: '28度活水馆晨会安排泳池排班与救生巡检。', transcript: '28度晨会确认泳池排班。' }
    ];
    const legacyPayloads = new Map();
    for (const spec of legacySpecs) {
      const built = buildMeetingNotePayload({
        noteId: spec.id, title: spec.title, summaryText: spec.summary, transcriptText: spec.transcript,
        imageUrl: `https://get-notes.umiwi.com/${spec.id}.png?Signature=synthetic`
      });
      legacyPayloads.set(spec.id, built);
      const res = await ingestPayload(built.payload);
      assert.equal(res.visibility, 'director_only');
    }
    // 模拟旧版本历史状态：未锁定自动公开、已人工锁定公开、已人工锁定撤回，且旧表无内容指纹
    await db.exec(`
      UPDATE assessment_private.meeting_notes SET visibility='team', visibility_locked_by_director=false, visibility_locked_at=NULL, content_hash='' WHERE note_id='gm_test_legacy_auto_pub';
      UPDATE assessment_private.meeting_notes SET visibility='team', visibility_locked_by_director=true, visibility_locked_at=now(), content_hash='' WHERE note_id='gm_test_legacy_manual_pub';
      UPDATE assessment_private.meeting_notes SET visibility='director_only', visibility_locked_by_director=true, visibility_locked_at=now(), content_hash='' WHERE note_id='gm_test_legacy_manual_revoke';
    `);
    await db.exec(migrationSql);
    const legacyRows = await db.q(`SELECT note_id, visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id LIKE 'gm_test_legacy_%' ORDER BY note_id`);
    const legacyById = new Map(legacyRows.map((row) => [row.note_id, row]));
    check('legacy_auto_published_without_manual_confirmation_becomes_pending', legacyById.get('gm_test_legacy_auto_pub')?.visibility === 'director_only'
      && legacyById.get('gm_test_legacy_auto_pub')?.visibility_locked_by_director === false
      && /^[0-9a-f]{32}$/.test(legacyById.get('gm_test_legacy_auto_pub')?.content_hash || '')
      && (await manager.request('/api/tasks/meetings/gm_test_legacy_auto_pub')).status === 404
      && (await admin.request('/api/tasks/meetings/gm_test_legacy_auto_pub')).body.data.meeting.visibility === 'director_only');
    check('legacy_manual_publish_preserved_with_hash_backfill', legacyById.get('gm_test_legacy_manual_pub')?.visibility === 'team'
      && legacyById.get('gm_test_legacy_manual_pub')?.visibility_locked_by_director === true
      && /^[0-9a-f]{32}$/.test(legacyById.get('gm_test_legacy_manual_pub')?.content_hash || '')
      && (await manager.request('/api/tasks/meetings/gm_test_legacy_manual_pub')).status === 200);
    check('legacy_manual_revoke_preserved_with_hash_backfill', legacyById.get('gm_test_legacy_manual_revoke')?.visibility === 'director_only'
      && legacyById.get('gm_test_legacy_manual_revoke')?.visibility_locked_by_director === true
      && /^[0-9a-f]{32}$/.test(legacyById.get('gm_test_legacy_manual_revoke')?.content_hash || '')
      && (await manager.request('/api/tasks/meetings/gm_test_legacy_manual_revoke')).status === 404);
    // 迁移后同版本重跑保留人工决定；旧未锁定记录保持待审
    const legacyAutoResync = await ingestPayload(legacyPayloads.get('gm_test_legacy_auto_pub').payload);
    check('legacy_auto_pending_resync_stays_pending', legacyAutoResync.visibility === 'director_only' && legacyAutoResync.visibilityLockedByDirector === false
      && legacyAutoResync.contentChanged === false && legacyAutoResync.requiresDirectorReview === true);
    const legacyPubResync = await ingestPayload(legacyPayloads.get('gm_test_legacy_manual_pub').payload);
    check('legacy_manual_publish_same_version_preserved', legacyPubResync.visibility === 'team' && legacyPubResync.visibilityLockedByDirector === true
      && legacyPubResync.decisionPreserved === true && legacyPubResync.contentChanged === false
      && (await manager.request('/api/tasks/meetings/gm_test_legacy_manual_pub')).status === 200);
    const legacyRevResync = await ingestPayload(legacyPayloads.get('gm_test_legacy_manual_revoke').payload);
    check('legacy_manual_revoke_same_version_preserved', legacyRevResync.visibility === 'director_only' && legacyRevResync.visibilityLockedByDirector === true
      && legacyRevResync.decisionPreserved === true && legacyRevResync.contentChanged === false
      && (await manager.request('/api/tasks/meetings/gm_test_legacy_manual_revoke')).status === 404);
    // 旧人工公开记录内容变化后不得自动公开新内容，需总监重新确认
    const legacyChangedPayload = { ...legacyPayloads.get('gm_test_legacy_manual_pub').payload, summaryMd: `${legacyPayloads.get('gm_test_legacy_manual_pub').payload.summaryMd}\n\nLEGACY-CHANGED-V2`, visibility: 'team', forceVisibility: true };
    const legacyChanged = await ingestPayload(legacyChangedPayload);
    check('legacy_manual_publish_changed_content_requires_reconfirm', legacyChanged.visibility === 'director_only' && legacyChanged.visibilityLockedByDirector === false
      && legacyChanged.contentChanged === true && legacyChanged.autoPublishBlocked === true
      && (await manager.request('/api/tasks/meetings/gm_test_legacy_manual_pub')).status === 404);
    const legacyRepub = await publishMeetingAsDirector('gm_test_legacy_manual_pub');
    check('legacy_changed_content_visible_after_reconfirm', legacyRepub.status === 200 && (await manager.request('/api/tasks/meetings/gm_test_legacy_manual_pub')).status === 200);

    // (q) 第十轮：总监旧页版本并发保护——公开必须在 SQL 同一 UPDATE 原子比对 detail/list 返回的版本；缺失/过期拒绝，撤回立即执行
    const r10BuildAssetId = (built) => built.payload.assets[0].assetId;
    const directDirectorMutate = async (payload) => db.withRaw('assessment_director_reader', async (tx) => tx.one(`SELECT public.assessment_director_meeting_mutate('set_visibility', $1::jsonb) AS r`, [JSON.stringify(payload)]));
    const expectDirectorMutateError = async (payload) => {
      try {
        await directDirectorMutate(payload);
        return { failed: false, code: '', message: '' };
      } catch (error) {
        return { failed: true, code: String(error?.code || ''), message: String(error?.message || '') };
      }
    };
    const r10RouteUrl = 'https://get-notes.umiwi.com/r10-race.png?Signature=synthetic';
    const r10V1 = buildMeetingNotePayload({
      noteId: 'gm_test_r10_race', title: '28度晨会：前台排班',
      summaryText: '28度活水馆晨会：R10-V1 前台排班确认。',
      transcriptText: '🟢 说话人1 [00:00:00]\nR10-V1 主持稿：前台排班与泳池巡检确认。',
      imageUrl: r10RouteUrl
    });
    const r10V1Ingest = await ingestPayload(r10V1.payload);
    const r10RowV1 = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    const r10DetailV1 = await admin.request('/api/tasks/meetings/gm_test_r10_race');
    const r10ListV1 = await admin.request('/api/tasks/meetings');
    const r10ListCardV1 = r10ListV1.body.data.meetings.find((m) => m.noteId === 'gm_test_r10_race');
    const r10H1 = r10DetailV1.body.data.meeting.version;
    check('r10_director_detail_and_list_return_version', r10V1Ingest.visibility === 'director_only' && r10DetailV1.status === 200
      && /^[0-9a-f]{32}$/.test(r10H1) && r10H1 === r10RowV1.content_hash && r10DetailV1.body.data.meeting.contentHash === r10H1
      && r10ListCardV1?.version === r10H1 && r10ListCardV1?.contentHash === r10H1 && r10ListCardV1?.visibility === 'director_only'
      && r10DetailV1.body.data.meeting.summaryMd.includes('R10-V1'));

    // 后台同步敏感 V2：内容变化使 V1 公开确认失效，重置为仅总监待审并生成新版本
    const r10V2Payload = {
      ...r10V1.payload,
      summaryMd: '28度活水馆晨会：R10-V2 薪酬调整与调岗名单内部讨论。',
      transcriptText: '🟢 说话人1 [00:00:00]\nR10-V2 主持稿：员工薪酬调整、调岗与组织架构调整名单。',
      triageStatus: 'sensitive', triageReason: '分类提示：敏感人事/薪酬/架构', visibility: 'director_only', forceVisibility: false
    };
    const r10V2Ingest = await ingestPayload(r10V2Payload);
    const r10RowV2 = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash, summary_md FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    const r10H2 = r10RowV2.content_hash;
    check('r10_sensitive_v2_sync_resets_pending', r10V2Ingest.applied === true && r10V2Ingest.visibility === 'director_only'
      && r10V2Ingest.contentChanged === true && r10V2Ingest.requiresDirectorReview === true
      && r10RowV2.visibility === 'director_only' && r10RowV2.visibility_locked_by_director === false
      && r10H2 !== r10H1 && /^[0-9a-f]{32}$/.test(r10H2) && r10RowV2.summary_md.includes('R10-V2'));

    // 旧页（仍持有 V1 版本）PATCH team：过期版本 409 拒绝，不改变 V2 待审状态
    const r10StaleBff = await admin.request('/api/tasks/meetings/gm_test_r10_race', { method: 'PATCH', body: { action: 'set_visibility', visibility: 'team', version: r10H1 } });
    check('r10_old_page_stale_version_rejected_409', r10StaleBff.status === 409 && r10StaleBff.body.code === 'CONFLICT' && /内容已更新/.test(r10StaleBff.body.message));
    const r10MissingBff = await admin.request('/api/tasks/meetings/gm_test_r10_race', { method: 'PATCH', body: { action: 'set_visibility', visibility: 'team' } });
    check('r10_missing_version_bff_rejected_400', r10MissingBff.status === 400 && r10MissingBff.body.code === 'INVALID_INPUT' && /版本/.test(r10MissingBff.body.message));

    // 旧 RPC 无旁路：直接以总监数据库角色调用 assessment_director_meeting_mutate，缺失或过期版本同样拒绝
    const r10DirectMissing = await expectDirectorMutateError({ noteId: 'gm_test_r10_race', visibility: 'team' });
    const r10DirectStale = await expectDirectorMutateError({ noteId: 'gm_test_r10_race', visibility: 'team', version: r10H1 });
    const r10DirectStaleAlias = await expectDirectorMutateError({ noteId: 'gm_test_r10_race', visibility: 'team', contentHash: r10H1 });
    const r10RowAfterReject = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    check('r10_old_rpc_no_bypass_missing_or_stale_rejected', r10DirectMissing.failed && r10DirectMissing.code === '22023'
      && r10DirectStale.failed && r10DirectStale.code === '40001' && /内容已更新/.test(r10DirectStale.message)
      && r10DirectStaleAlias.failed && r10DirectStaleAlias.code === '40001'
      && r10RowAfterReject.visibility === 'director_only' && r10RowAfterReject.visibility_locked_by_director === false && r10RowAfterReject.content_hash === r10H2);
    const r10Forged = await ingestPayload({ ...r10V2Payload, visibility: 'team', forceVisibility: true });
    const r10RowAfterForged = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    check('r10_sync_payload_cannot_bypass_publish_version', r10Forged.visibility === 'director_only' && r10Forged.autoPublishBlocked === true
      && r10Forged.forceVisibilityIgnored === true && r10Forged.contentChanged === false
      && r10RowAfterForged.visibility === 'director_only' && r10RowAfterForged.content_hash === r10H2);

    // 旧页拒绝后：三位查看者（两位经理 + 白名单冉梦婷）列表无该会议，详情与白板图 404；总监可读 V2 内容与新版本
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      const list = await client.request('/api/tasks/meetings');
      check(`r10_stale_rejected_hidden_${label}`, list.status === 200 && !list.body.data.meetings.some((m) => m.noteId === 'gm_test_r10_race')
        && !list.text.includes('R10-V2')
        && (await client.request('/api/tasks/meetings/gm_test_r10_race')).status === 404
        && (await client.request(`/api/tasks/meetings/gm_test_r10_race/assets/${r10BuildAssetId(r10V1)}`)).status === 404);
    }
    const r10DetailV2 = await admin.request('/api/tasks/meetings/gm_test_r10_race');
    const r10AssetV2 = await admin.request(`/api/tasks/meetings/gm_test_r10_race/assets/${r10BuildAssetId(r10V1)}`);
    check('r10_director_sees_v2_content_and_version', r10DetailV2.status === 200 && r10DetailV2.body.data.meeting.version === r10H2
      && r10DetailV2.body.data.meeting.contentHash === r10H2 && r10DetailV2.body.data.meeting.summaryMd.includes('R10-V2')
      && r10DetailV2.body.data.meeting.transcriptText.includes('R10-V2') && r10DetailV2.body.data.meeting.visibility === 'director_only'
      && r10AssetV2.status === 200);

    // 总监重新查看 V2 后携带新版本公开成功；三位查看者完整可见纪要/章节/逐字稿/白板图
    const r10AssetA = r10BuildAssetId(r10V1);
    const r10PubV2 = await admin.request('/api/tasks/meetings/gm_test_r10_race', { method: 'PATCH', body: { action: 'set_visibility', visibility: 'team', version: r10H2 } });
    const r10RowPubV2 = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    check('r10_reviewed_v2_publish_succeeds', r10PubV2.status === 200 && r10PubV2.body.data.visibility === 'team' && r10PubV2.body.data.version === r10H2
      && r10RowPubV2.visibility === 'team' && r10RowPubV2.visibility_locked_by_director === true && r10RowPubV2.content_hash === r10H2);
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      const list = await client.request('/api/tasks/meetings');
      const detail = await client.request('/api/tasks/meetings/gm_test_r10_race');
      const asset = await client.request(`/api/tasks/meetings/gm_test_r10_race/assets/${r10AssetA}`);
      check(`r10_v2_visible_after_reconfirm_${label}`, list.status === 200 && list.body.data.meetings.some((m) => m.noteId === 'gm_test_r10_race')
        && !list.text.includes('transcriptText') && !list.text.includes('contentBase64')
        && detail.status === 200 && detail.body.data.meeting.summaryMd.includes('R10-V2') && detail.body.data.meeting.transcriptText.includes('R10-V2')
        && detail.body.data.meeting.chapters.some((c) => c.title === '开场与业绩同步')
        && asset.status === 200 && asset.buffer.equals(createDemoBoardPng()));
    }

    // 撤回仍可立即执行：即使旧页携带过期版本或调用方不携带版本，撤回为 director_only 也立即生效
    const r10RevokeStaleBff = await admin.request('/api/tasks/meetings/gm_test_r10_race', { method: 'PATCH', body: { visibility: 'director_only', version: r10H1 } });
    const r10RowRevoked = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    check('r10_revoke_immediate_with_stale_version', r10RevokeStaleBff.status === 200 && r10RevokeStaleBff.body.data.visibility === 'director_only'
      && r10RevokeStaleBff.body.data.visibilityLockedByDirector === true
      && r10RowRevoked.visibility === 'director_only' && r10RowRevoked.visibility_locked_by_director === true);
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      check(`r10_revoked_hidden_${label}`, !(await client.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r10_race')
        && (await client.request('/api/tasks/meetings/gm_test_r10_race')).status === 404
        && (await client.request(`/api/tasks/meetings/gm_test_r10_race/assets/${r10AssetA}`)).status === 404);
    }
    // 旧 RPC 携带正确版本仍可重新公开；旧 RPC 不带版本撤回可立即执行；随后 BFF 撤回
    const r10DirectPub = await directDirectorMutate({ noteId: 'gm_test_r10_race', visibility: 'team', version: r10H2 });
    const r10DirectPubRow = await db.one(`SELECT visibility FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    const r10DirectRevoke = await directDirectorMutate({ noteId: 'gm_test_r10_race', visibility: 'director_only' });
    const r10DirectRevokeRow = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_race'`);
    check('r10_direct_rpc_versioned_publish_and_immediate_revoke', r10DirectPub.r.ok === true && r10DirectPub.r.visibility === 'team' && r10DirectPub.r.version === r10H2
      && r10DirectPubRow.visibility === 'team' && r10DirectRevoke.r.ok === true && r10DirectRevoke.r.visibility === 'director_only'
      && r10DirectRevokeRow.visibility === 'director_only' && r10DirectRevokeRow.visibility_locked_by_director === true
      && (await manager.request('/api/tasks/meetings/gm_test_r10_race')).status === 404);

    // 同版本：重跑同内容后仍可用同一版本公开；公开后同版本重跑保留决定；撤回不带版本立即执行
    const r10Same = buildMeetingNotePayload({
      noteId: 'gm_test_r10_same', title: '28度晨会：营销排班',
      summaryText: '28度活水馆晨会：R10-SAME 营销排班确认。', transcriptText: 'R10-SAME 主持稿确认。',
      imageUrl: 'https://get-notes.umiwi.com/r10-same.png?Signature=synthetic'
    });
    await ingestPayload(r10Same.payload);
    const r10SameResync1 = await ingestPayload(r10Same.payload);
    const r10SameHash = await meetingVersion('gm_test_r10_same');
    const r10SameDetail = await admin.request('/api/tasks/meetings/gm_test_r10_same');
    const r10SamePub = await admin.request('/api/tasks/meetings/gm_test_r10_same', { method: 'PATCH', body: { visibility: 'team', version: r10SameHash } });
    const r10SameResync2 = await ingestPayload(r10Same.payload);
    const r10SameRow = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_same'`);
    check('r10_same_version_publish_and_resync_preserve', r10SameResync1.contentChanged === false && r10SameDetail.body.data.meeting.version === r10SameHash
      && r10SamePub.status === 200 && r10SamePub.body.data.version === r10SameHash
      && r10SameResync2.decisionPreserved === true && r10SameResync2.contentChanged === false
      && r10SameRow.visibility === 'team' && r10SameRow.visibility_locked_by_director === true && r10SameRow.content_hash === r10SameHash
      && (await manager.request('/api/tasks/meetings/gm_test_r10_same')).status === 200);
    const r10SameRevoke = await admin.request('/api/tasks/meetings/gm_test_r10_same', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('r10_same_version_revoke_without_version_immediate', r10SameRevoke.status === 200 && r10SameRevoke.body.data.visibility === 'director_only'
      && (await manager.request('/api/tasks/meetings/gm_test_r10_same')).status === 404);

    // 仅白板图变化：同标题/摘要/逐字稿/章节/金句，仅更替资产字节（同一 assetId 新 sha256）也产生新版本并重置待审
    const r10Img = buildMeetingNotePayload({
      noteId: 'gm_test_r10_image_only', title: '28度晨会：体测小程序排班',
      summaryText: '28度活水馆晨会：R10-IMG 体测小程序排班确认。', transcriptText: 'R10-IMG 主持稿确认。',
      imageUrl: 'https://get-notes.umiwi.com/r10-image-a.png?Signature=synthetic'
    });
    await ingestPayload(r10Img.payload);
    const r10ImgHash1 = await meetingVersion('gm_test_r10_image_only');
    const r10ImgPub = await admin.request('/api/tasks/meetings/gm_test_r10_image_only', { method: 'PATCH', body: { visibility: 'team', version: r10ImgHash1 } });
    const r10ImgAssetId = r10BuildAssetId(r10Img);
    check('r10_image_fixture_published_before_image_change', r10ImgPub.status === 200
      && (await manager.request(`/api/tasks/meetings/gm_test_r10_image_only/assets/${r10ImgAssetId}`)).status === 200);
    const r10PngB = createDemoBoardPng(320, 180);
    const r10ImgV2Payload = {
      ...r10Img.payload,
      assets: [{
        ...r10Img.payload.assets[0],
        sha256: createHash('sha256').update(r10PngB).digest('hex'),
        byteSize: r10PngB.length,
        contentBase64: r10PngB.toString('base64')
      }]
    };
    const r10ImgIngestV2 = await ingestPayload(r10ImgV2Payload);
    const r10ImgHash2 = await meetingVersion('gm_test_r10_image_only');
    const r10ImgRowV2 = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_image_only'`);
    check('r10_image_only_change_detected_and_reset', r10ImgIngestV2.applied === true && r10ImgIngestV2.contentChanged === true && r10ImgIngestV2.requiresDirectorReview === true
      && r10ImgHash2 !== r10ImgHash1 && r10ImgRowV2.visibility === 'director_only' && r10ImgRowV2.visibility_locked_by_director === false);
    const r10ImgStale = await admin.request('/api/tasks/meetings/gm_test_r10_image_only', { method: 'PATCH', body: { visibility: 'team', version: r10ImgHash1 } });
    check('r10_image_only_old_version_rejected', r10ImgStale.status === 409
      && (await manager.request('/api/tasks/meetings/gm_test_r10_image_only')).status === 404
      && (await manager.request(`/api/tasks/meetings/gm_test_r10_image_only/assets/${r10ImgAssetId}`)).status === 404
      && (await viewer.request('/api/tasks/meetings/gm_test_r10_image_only')).status === 404);
    const r10ImgPubV2 = await admin.request('/api/tasks/meetings/gm_test_r10_image_only', { method: 'PATCH', body: { visibility: 'team', version: r10ImgHash2 } });
    const r10ImgAssetV2 = await manager.request(`/api/tasks/meetings/gm_test_r10_image_only/assets/${r10ImgAssetId}`);
    check('r10_image_only_new_version_published_with_new_bytes', r10ImgPubV2.status === 200 && r10ImgPubV2.body.data.version === r10ImgHash2
      && (await manager.request('/api/tasks/meetings/gm_test_r10_image_only')).status === 200
      && r10ImgAssetV2.status === 200 && r10ImgAssetV2.buffer.equals(r10PngB));

    // 并发：同步 V2 与旧页携带 V1 版本公开同时发生；无论谁先提交，最终必须为 V2 待审且 V1 公开不生效
    const r10ConcV1 = buildMeetingNotePayload({
      noteId: 'gm_test_r10_concurrent', title: '28度晨会：前台排班',
      summaryText: '28度活水馆晨会：R10-CONC-V1 前台排班。', transcriptText: 'R10-CONC-V1 主持稿。',
      imageUrl: 'https://get-notes.umiwi.com/r10-conc.png?Signature=synthetic'
    });
    await ingestPayload(r10ConcV1.payload);
    const r10ConcH1 = await meetingVersion('gm_test_r10_concurrent');
    const r10ConcV2Payload = {
      ...r10ConcV1.payload,
      summaryMd: '28度活水馆晨会：R10-CONC-V2 薪酬调整内部讨论。',
      transcriptText: 'R10-CONC-V2 主持稿：薪酬调整名单。',
      triageStatus: 'sensitive', triageReason: '分类提示：敏感人事/薪酬/架构'
    };
    const [r10ConcIngest, r10ConcPatch] = await Promise.all([
      ingestPayload(r10ConcV2Payload),
      admin.request('/api/tasks/meetings/gm_test_r10_concurrent', { method: 'PATCH', body: { visibility: 'team', version: r10ConcH1 } })
    ]);
    const r10ConcRow = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash, summary_md FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r10_concurrent'`);
    check('r10_concurrent_sync_wins_or_resets_never_leaves_v1_published', r10ConcIngest.applied === true && r10ConcIngest.contentChanged === true
      && [200, 409].includes(r10ConcPatch.status)
      && r10ConcRow.visibility === 'director_only' && r10ConcRow.visibility_locked_by_director === false
      && r10ConcRow.content_hash !== r10ConcH1 && r10ConcRow.summary_md.includes('R10-CONC-V2')
      && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_r10_concurrent')
      && (await manager.request('/api/tasks/meetings/gm_test_r10_concurrent')).status === 404
      && (await viewer.request('/api/tasks/meetings/gm_test_r10_concurrent')).status === 404,
    JSON.stringify({ ingest: r10ConcIngest, patchStatus: r10ConcPatch.status, row: r10ConcRow.visibility }));
    const r10ConcDetail = await admin.request('/api/tasks/meetings/gm_test_r10_concurrent');
    const r10ConcPub = await admin.request('/api/tasks/meetings/gm_test_r10_concurrent', { method: 'PATCH', body: { visibility: 'team', version: r10ConcDetail.body.data.meeting.version } });
    check('r10_concurrent_review_new_version_succeeds', r10ConcDetail.body.data.meeting.version === r10ConcRow.content_hash
      && r10ConcPub.status === 200 && r10ConcPub.body.data.visibility === 'team'
      && (await manager.request('/api/tasks/meetings/gm_test_r10_concurrent')).body.data.meeting.summaryMd.includes('R10-CONC-V2'));

    // (r) 第十一轮：SQL 配图入库按实际解码字节校验 SHA-256 与长度；不一致原子拒绝保旧；版本指纹使用实际解码值
    const expectIngestReject = async (payload) => {
      try {
        await ingestPayload(payload);
        return { failed: false, code: '', message: '' };
      } catch (error) {
        return { failed: true, code: String(error?.code || ''), message: String(error?.message || '') };
      }
    };
    const shaHexOf = (buffer) => createHash('sha256').update(buffer).digest('hex');
    const assetWithPng = (baseAsset, pngBuf) => ({
      ...baseAsset,
      mimeType: 'image/png',
      byteSize: pngBuf.length,
      sha256: shaHexOf(pngBuf),
      contentBase64: pngBuf.toString('base64')
    });
    const r11PngA = createDemoBoardPng();
    const r11PngB = createDemoBoardPng(320, 180);
    const r11PngC = createDemoBoardPng(120, 80);
    check('r11_png_fixtures_differ', r11PngA.length !== r11PngB.length && !r11PngA.equals(r11PngB) && !r11PngB.equals(r11PngC));

    // 1) 补新图沿用旧摘要：声明 sha256 为旧图摘要、实际解码字节为新图 → 拒绝且旧公开版本/配图/指纹完整保留
    const r11ReuseBuild = buildMeetingNotePayload({
      noteId: 'gm_test_r11_reuse_sha', title: '28度晨会：前台排班',
      summaryText: '28度活水馆晨会：R11-REUSE-V1 前台排班。', transcriptText: 'R11-REUSE-V1 主持稿。',
      imageUrl: 'https://get-notes.umiwi.com/r11-reuse.png?Signature=synthetic'
    });
    await ingestPayload(r11ReuseBuild.payload);
    const r11ReuseH1 = await meetingVersion('gm_test_r11_reuse_sha');
    const r11ReusePub = await admin.request('/api/tasks/meetings/gm_test_r11_reuse_sha', { method: 'PATCH', body: { visibility: 'team', version: r11ReuseH1 } });
    const r11ReuseAssetBase = r11ReuseBuild.payload.assets[0];
    const r11ReuseAssetId = r11ReuseAssetBase.assetId;
    const r11ReuseSnap = await snapshotNote('gm_test_r11_reuse_sha');
    const r11ReuseBadShaPayload = {
      ...r11ReuseBuild.payload,
      summaryMd: `${r11ReuseBuild.payload.summaryMd}\n\nR11-REUSE-V2 不应落库`,
      assets: [{ ...assetWithPng(r11ReuseAssetBase, r11PngB), sha256: r11ReuseAssetBase.sha256 }]
    };
    const r11ReuseBadSha = await expectIngestReject(r11ReuseBadShaPayload);
    const r11ReuseRowAfter = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash, summary_md FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r11_reuse_sha'`);
    check('r11_new_image_with_old_sha_rejected_atomically', r11ReusePub.status === 200 && r11ReuseBadSha.failed && r11ReuseBadSha.code === '22023'
      && /SHA-256|摘要/.test(r11ReuseBadSha.message)
      && r11ReuseRowAfter.visibility === 'team' && r11ReuseRowAfter.visibility_locked_by_director === true
      && r11ReuseRowAfter.content_hash === r11ReuseH1 && !r11ReuseRowAfter.summary_md.includes('R11-REUSE-V2')
      && (await snapshotNote('gm_test_r11_reuse_sha')) === r11ReuseSnap
      && (await manager.request(`/api/tasks/meetings/gm_test_r11_reuse_sha/assets/${r11ReuseAssetId}`)).buffer.equals(r11PngA),
    JSON.stringify(r11ReuseBadSha));

    // 1b) 声明长度与实际解码字节不一致：同样拒绝并保旧
    const r11BadLenAsset = assetWithPng(r11ReuseAssetBase, r11PngB);
    r11BadLenAsset.byteSize = r11BadLenAsset.byteSize + 1;
    const r11ReuseBadLen = await expectIngestReject({ ...r11ReuseBuild.payload, assets: [r11BadLenAsset] });
    check('r11_declared_length_mismatch_rejected_atomically', r11ReuseBadLen.failed && r11ReuseBadLen.code === '22023'
      && /长度/.test(r11ReuseBadLen.message)
      && (await snapshotNote('gm_test_r11_reuse_sha')) === r11ReuseSnap,
    JSON.stringify(r11ReuseBadLen));

    // 2) 部分图不一致（多图：首图有效新图、次图实际字节与声明摘要不符）→ 整笔原子拒绝，未写入任何部分数据
    const r11PartialBase = buildMeetingNotePayload({
      noteId: 'gm_test_r11_partial', title: '28度晨会：营销排班',
      summaryText: '28度活水馆晨会：R11-PARTIAL-V1 营销排班。', transcriptText: 'R11-PARTIAL-V1 主持稿。',
      imageUrl: 'https://get-notes.umiwi.com/r11-partial-1.png?Signature=synthetic'
    });
    const r11PartialAsset1Base = r11PartialBase.payload.assets[0];
    const r11PartialAsset2Base = { ...r11PartialAsset1Base, assetId: 'asset_r11_second_000000001', altText: '第二张白板图', sortOrder: 1 };
    const r11PartialAsset2V1 = assetWithPng(r11PartialAsset2Base, r11PngB);
    const r11PartialV1Payload = { ...r11PartialBase.payload, assets: [r11PartialAsset1Base, r11PartialAsset2V1] };
    await ingestPayload(r11PartialV1Payload);
    const r11PartialH1 = await meetingVersion('gm_test_r11_partial');
    await admin.request('/api/tasks/meetings/gm_test_r11_partial', { method: 'PATCH', body: { visibility: 'team', version: r11PartialH1 } });
    const r11PartialSnap = await snapshotNote('gm_test_r11_partial');
    const r11PartialV2Payload = {
      ...r11PartialV1Payload,
      summaryMd: `${r11PartialBase.payload.summaryMd}\n\nR11-PARTIAL-V2 不应落库`,
      assets: [
        assetWithPng(r11PartialAsset1Base, r11PngC),
        { ...assetWithPng(r11PartialAsset2Base, r11PngC), sha256: r11PartialAsset2V1.sha256 }
      ]
    };
    const r11PartialReject = await expectIngestReject(r11PartialV2Payload);
    const r11PartialRowAfter = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash, summary_md FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r11_partial'`);
    const r11PartialAsset1After = await manager.request(`/api/tasks/meetings/gm_test_r11_partial/assets/${r11PartialAsset1Base.assetId}`);
    const r11PartialAsset2After = await manager.request(`/api/tasks/meetings/gm_test_r11_partial/assets/${r11PartialAsset2Base.assetId}`);
    check('r11_partial_image_mismatch_rejects_whole_sync', r11PartialReject.failed && r11PartialReject.code === '22023'
      && /SHA-256|摘要/.test(r11PartialReject.message)
      && r11PartialRowAfter.visibility === 'team' && r11PartialRowAfter.visibility_locked_by_director === true
      && r11PartialRowAfter.content_hash === r11PartialH1 && !r11PartialRowAfter.summary_md.includes('R11-PARTIAL-V2')
      && (await snapshotNote('gm_test_r11_partial')) === r11PartialSnap
      && r11PartialAsset1After.status === 200 && r11PartialAsset1After.buffer.equals(r11PngA)
      && r11PartialAsset2After.status === 200 && r11PartialAsset2After.buffer.equals(r11PngB),
    JSON.stringify(r11PartialReject));

    // 3) 正常换图（声明摘要/长度与实际字节一致）：生成新版本并重置待审；三位查看者均不可见未审图；总监确认新版后可见新图
    const r11ReplaceBuild = buildMeetingNotePayload({
      noteId: 'gm_test_r11_replace', title: '28度晨会：水温检查和前台排班',
      summaryText: '28度活水馆晨会：R11-REPLACE-V1 前台排班。', transcriptText: 'R11-REPLACE-V1 主持稿。',
      imageUrl: 'https://get-notes.umiwi.com/r11-replace.png?Signature=synthetic'
    });
    await ingestPayload(r11ReplaceBuild.payload);
    const r11ReplaceH1 = await meetingVersion('gm_test_r11_replace');
    await admin.request('/api/tasks/meetings/gm_test_r11_replace', { method: 'PATCH', body: { visibility: 'team', version: r11ReplaceH1 } });
    const r11ReplaceAssetBase = r11ReplaceBuild.payload.assets[0];
    const r11ReplaceAssetId = r11ReplaceAssetBase.assetId;
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      const oldDetail = await client.request('/api/tasks/meetings/gm_test_r11_replace');
      const oldAsset = await client.request(`/api/tasks/meetings/gm_test_r11_replace/assets/${r11ReplaceAssetId}`);
      check(`r11_replace_v1_visible_before_${label}`, oldDetail.status === 200 && oldDetail.body.data.meeting.summaryMd.includes('R11-REPLACE-V1')
        && oldAsset.status === 200 && oldAsset.buffer.equals(r11PngA));
    }
    const r11ReplaceV2Payload = { ...r11ReplaceBuild.payload, assets: [assetWithPng(r11ReplaceAssetBase, r11PngB)] };
    const r11ReplaceIngestV2 = await ingestPayload(r11ReplaceV2Payload);
    const r11ReplaceH2 = await meetingVersion('gm_test_r11_replace');
    const r11ReplaceRowV2 = await db.one(`SELECT visibility, visibility_locked_by_director FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_r11_replace'`);
    check('r11_normal_image_replace_resets_pending_with_actual_version', r11ReplaceIngestV2.applied === true && r11ReplaceIngestV2.contentChanged === true
      && r11ReplaceIngestV2.visibility === 'director_only' && r11ReplaceIngestV2.requiresDirectorReview === true
      && r11ReplaceH2 !== r11ReplaceH1 && /^[0-9a-f]{32}$/.test(r11ReplaceH2)
      && r11ReplaceRowV2.visibility === 'director_only' && r11ReplaceRowV2.visibility_locked_by_director === false);
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      const hiddenList = await client.request('/api/tasks/meetings');
      check(`r11_unreviewed_new_image_hidden_${label}`, hiddenList.status === 200 && !hiddenList.body.data.meetings.some((m) => m.noteId === 'gm_test_r11_replace')
        && (await client.request('/api/tasks/meetings/gm_test_r11_replace')).status === 404
        && (await client.request(`/api/tasks/meetings/gm_test_r11_replace/assets/${r11ReplaceAssetId}`)).status === 404);
    }
    const r11ReplaceStale = await admin.request('/api/tasks/meetings/gm_test_r11_replace', { method: 'PATCH', body: { visibility: 'team', version: r11ReplaceH1 } });
    const r11ReplaceDirDetail = await admin.request('/api/tasks/meetings/gm_test_r11_replace');
    const r11ReplaceDirAsset = await admin.request(`/api/tasks/meetings/gm_test_r11_replace/assets/${r11ReplaceAssetId}`);
    check('r11_replace_old_version_rejected_director_sees_new_version_and_bytes', r11ReplaceStale.status === 409
      && r11ReplaceDirDetail.status === 200 && r11ReplaceDirDetail.body.data.meeting.version === r11ReplaceH2
      && r11ReplaceDirAsset.status === 200 && r11ReplaceDirAsset.buffer.equals(r11PngB));
    const r11ReplacePubV2 = await admin.request('/api/tasks/meetings/gm_test_r11_replace', { method: 'PATCH', body: { visibility: 'team', version: r11ReplaceH2 } });
    for (const [label, client] of [['manager', manager], ['manager_m', managerM], ['viewer', viewer]]) {
      const newDetail = await client.request('/api/tasks/meetings/gm_test_r11_replace');
      const newAsset = await client.request(`/api/tasks/meetings/gm_test_r11_replace/assets/${r11ReplaceAssetId}`);
      check(`r11_reconfirmed_new_image_visible_${label}`, r11ReplacePubV2.status === 200 && newDetail.status === 200
        && newDetail.body.data.meeting.summaryMd.includes('R11-REPLACE-V1')
        && newAsset.status === 200 && newAsset.buffer.equals(r11PngB));
    }
    const r11ReplaceRevoke = await admin.request('/api/tasks/meetings/gm_test_r11_replace', { method: 'PATCH', body: { visibility: 'director_only' } });
    check('r11_replace_revoke_hidden_again', r11ReplaceRevoke.status === 200
      && (await manager.request('/api/tasks/meetings/gm_test_r11_replace')).status === 404
      && (await viewer.request(`/api/tasks/meetings/gm_test_r11_replace/assets/${r11ReplaceAssetId}`)).status === 404);

    // (s) 第十一轮原生 PostgreSQL 独立双连接受控交错：先锁行再判定，确保同版同步不覆盖撤回、变更同步不留下已公开旧/未审新版本
    if (pgConnectionString) {
      const pgModule = await import('pg');
      const PgClient = pgModule.default.Client;
      const nativeClients = [];
      const openNative = async () => {
        const client = new PgClient({ connectionString: pgConnectionString, connectionTimeoutMillis: 10000 });
        await client.connect();
        nativeClients.push(client);
        return client;
      };
      const dirClient = await openNative();
      const ingClient = await openNative();
      const monClient = await openNative();
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const backendPid = async (client) => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const waitLocked = async (pid) => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const row = (await monClient.query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0];
          if (row && row.wait_event_type === 'Lock') return true;
          await sleep(20);
        }
        return false;
      };
      try {
        const dirPid = await backendPid(dirClient);
        const ingPid = await backendPid(ingClient);
        check('native_two_independent_connections_ready', dirPid !== ingPid && Number.isInteger(dirPid) && Number.isInteger(ingPid));

        // 同版同步 vs 撤回：先由总监连接持锁撤回未提交，同版同步连接在 SELECT FOR UPDATE 等待；撤回提交后同步必须读到 director_only+锁定并保留，不得用旧快照 team 覆盖
        const n11Same = buildMeetingNotePayload({
          noteId: 'gm_test_native_same', title: '28度晨会：前台排班',
          summaryText: '28度活水馆晨会：NATIVE-SAME 前台排班。', transcriptText: 'NATIVE-SAME 主持稿。',
          imageUrl: 'https://get-notes.umiwi.com/native-same.png?Signature=synthetic'
        });
        await ingestPayload(n11Same.payload);
        const n11SameH = await meetingVersion('gm_test_native_same');
        const n11SamePub = await directDirectorMutate({ noteId: 'gm_test_native_same', visibility: 'team', version: n11SameH });
        check('native_same_version_fixture_published', n11SamePub.r.visibility === 'team' && n11SamePub.r.visibilityLockedByDirector === true);
        await dirClient.query('BEGIN');
        await dirClient.query('SET LOCAL ROLE assessment_director_reader');
        const dirRevokeRes = await dirClient.query(`SELECT public.assessment_director_meeting_mutate('set_visibility', $1::jsonb) AS r`, [JSON.stringify({ noteId: 'gm_test_native_same', visibility: 'director_only' })]);
        const syncWaitPromise = (async () => {
          await ingClient.query('BEGIN');
          await ingClient.query('SET LOCAL ROLE assessment_task_ingester');
          try {
            const res = await ingClient.query(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(n11Same.payload)]);
            await ingClient.query('COMMIT');
            return { ok: true, r: res.rows[0].r };
          } catch (error) {
            await ingClient.query('ROLLBACK');
            return { ok: false, code: String(error?.code || ''), message: String(error?.message || '') };
          }
        })();
        const syncWaitBlocked = await waitLocked(ingPid);
        await dirClient.query('COMMIT');
        const syncWaitResult = await syncWaitPromise;
        const sameWaitRow = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_native_same'`);
        check('native_interleave_revoke_locked_first_same_sync_preserves_revoke', syncWaitBlocked
          && dirRevokeRes.rows[0].r.visibility === 'director_only' && dirRevokeRes.rows[0].r.visibilityLockedByDirector === true
          && syncWaitResult.ok && syncWaitResult.r.applied === true && syncWaitResult.r.visibility === 'director_only'
          && syncWaitResult.r.visibilityLockedByDirector === true && syncWaitResult.r.decisionPreserved === true && syncWaitResult.r.contentChanged === false
          && sameWaitRow.visibility === 'director_only' && sameWaitRow.visibility_locked_by_director === true && sameWaitRow.content_hash === n11SameH,
        JSON.stringify({ syncWaitBlocked, sync: syncWaitResult.ok ? { visibility: syncWaitResult.r.visibility, locked: syncWaitResult.r.visibilityLockedByDirector, preserved: syncWaitResult.r.decisionPreserved } : syncWaitResult, row: sameWaitRow }));
        check('native_revoke_not_overwritten_viewers_hidden', (await manager.request('/api/tasks/meetings/gm_test_native_same')).status === 404
          && (await managerM.request('/api/tasks/meetings/gm_test_native_same')).status === 404
          && (await viewer.request('/api/tasks/meetings/gm_test_native_same')).status === 404);

        // 反向交错：同版同步连接先持锁（保留已人工公开 team），撤回连接等待；同步提交后撤回仍立即生效
        await directDirectorMutate({ noteId: 'gm_test_native_same', visibility: 'team', version: n11SameH });
        await ingClient.query('BEGIN');
        await ingClient.query('SET LOCAL ROLE assessment_task_ingester');
        const syncHoldRes = await ingClient.query(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(n11Same.payload)]);
        const revokeWaitPromise = (async () => {
          await dirClient.query('BEGIN');
          await dirClient.query('SET LOCAL ROLE assessment_director_reader');
          try {
            const res = await dirClient.query(`SELECT public.assessment_director_meeting_mutate('set_visibility', $1::jsonb) AS r`, [JSON.stringify({ noteId: 'gm_test_native_same', visibility: 'director_only' })]);
            await dirClient.query('COMMIT');
            return { ok: true, r: res.rows[0].r };
          } catch (error) {
            await dirClient.query('ROLLBACK');
            return { ok: false, code: String(error?.code || ''), message: String(error?.message || '') };
          }
        })();
        const revokeWaitBlocked = await waitLocked(dirPid);
        await ingClient.query('COMMIT');
        const revokeWaitResult = await revokeWaitPromise;
        const sameReverseRow = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_native_same'`);
        check('native_interleave_sync_locked_first_then_revoke_still_hidden', revokeWaitBlocked
          && syncHoldRes.rows[0].r.visibility === 'team' && syncHoldRes.rows[0].r.visibilityLockedByDirector === true
          && revokeWaitResult.ok && revokeWaitResult.r.visibility === 'director_only'
          && sameReverseRow.visibility === 'director_only' && sameReverseRow.visibility_locked_by_director === true && sameReverseRow.content_hash === n11SameH,
        JSON.stringify({ revokeWaitBlocked, syncVisibility: syncHoldRes.rows[0].r.visibility, revokeOk: revokeWaitResult.ok, row: sameReverseRow }));

        // 变更同步 vs 公开（顺序 A）：变更同步 V2 连接先持锁未提交，总监旧页携带 V1 版本公开等待；
        // 同步提交后版本比对看到实际新版本 H2，旧版公开必须 40001 拒绝，最终 V2 待审且三位查看者不可见
        const n11ChangeV1 = buildMeetingNotePayload({
          noteId: 'gm_test_native_change', title: '28度晨会：前台排班',
          summaryText: '28度活水馆晨会：NATIVE-CHANGE-V1 前台排班。', transcriptText: 'NATIVE-CHANGE-V1 主持稿。',
          imageUrl: 'https://get-notes.umiwi.com/native-change.png?Signature=synthetic'
        });
        await ingestPayload(n11ChangeV1.payload);
        const n11ChangeH1 = await meetingVersion('gm_test_native_change');
        const n11ChangeV2Payload = {
          ...n11ChangeV1.payload,
          summaryMd: '28度活水馆晨会：NATIVE-CHANGE-V2 薪酬调整名单。',
          transcriptText: 'NATIVE-CHANGE-V2 主持稿：员工薪酬调整与调岗。',
          triageStatus: 'sensitive', triageReason: '分类提示：敏感人事/薪酬/架构'
        };
        await ingClient.query('BEGIN');
        await ingClient.query('SET LOCAL ROLE assessment_task_ingester');
        const n11SyncV2Res = await ingClient.query(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(n11ChangeV2Payload)]);
        const n11ChangeH2 = n11SyncV2Res.rows[0].r.contentHash;
        const pubOldPromise = (async () => {
          await dirClient.query('BEGIN');
          await dirClient.query('SET LOCAL ROLE assessment_director_reader');
          try {
            const res = await dirClient.query(`SELECT public.assessment_director_meeting_mutate('set_visibility', $1::jsonb) AS r`, [JSON.stringify({ noteId: 'gm_test_native_change', visibility: 'team', version: n11ChangeH1 })]);
            await dirClient.query('COMMIT');
            return { ok: true, r: res.rows[0].r };
          } catch (error) {
            await dirClient.query('ROLLBACK');
            return { ok: false, code: String(error?.code || ''), message: String(error?.message || '') };
          }
        })();
        const pubOldBlocked = await waitLocked(dirPid);
        await ingClient.query('COMMIT');
        const pubOldResult = await pubOldPromise;
        const changeRowA = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash, summary_md FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_native_change'`);
        check('native_interleave_changed_sync_first_old_publish_rejected_40001', pubOldBlocked
          && n11SyncV2Res.rows[0].r.visibility === 'director_only' && n11SyncV2Res.rows[0].r.contentChanged === true
          && pubOldResult.ok === false && pubOldResult.code === '40001' && /内容已更新/.test(pubOldResult.message)
          && changeRowA.visibility === 'director_only' && changeRowA.visibility_locked_by_director === false
          && changeRowA.content_hash === n11ChangeH2 && changeRowA.content_hash !== n11ChangeH1 && changeRowA.summary_md.includes('NATIVE-CHANGE-V2')
          && !(await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_test_native_change')
          && (await manager.request('/api/tasks/meetings/gm_test_native_change')).status === 404
          && (await managerM.request('/api/tasks/meetings/gm_test_native_change')).status === 404
          && (await viewer.request('/api/tasks/meetings/gm_test_native_change')).status === 404,
        JSON.stringify({ pubOldBlocked, sync: n11SyncV2Res.rows[0].r.visibility, pubResult: pubOldResult, row: changeRowA.visibility }));

        // 变更同步 vs 公开（顺序 B）：总监先持锁公开 V2（未提交），变更同步 V3 连接等待；
        // 公开提交后同步读到已公开 V2 行但内容已变化，必须重置为 V3 待审且不保留 team
        const n11ChangeV3Payload = {
          ...n11ChangeV2Payload,
          summaryMd: '28度活水馆晨会：NATIVE-CHANGE-V3 薪酬调整名单。',
          transcriptText: 'NATIVE-CHANGE-V3 主持稿：员工薪酬调整与调岗。'
        };
        await dirClient.query('BEGIN');
        await dirClient.query('SET LOCAL ROLE assessment_director_reader');
        const pubV2HoldRes = await dirClient.query(`SELECT public.assessment_director_meeting_mutate('set_visibility', $1::jsonb) AS r`, [JSON.stringify({ noteId: 'gm_test_native_change', visibility: 'team', version: n11ChangeH2 })]);
        const syncV3Promise = (async () => {
          await ingClient.query('BEGIN');
          await ingClient.query('SET LOCAL ROLE assessment_task_ingester');
          try {
            const res = await ingClient.query(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(n11ChangeV3Payload)]);
            await ingClient.query('COMMIT');
            return { ok: true, r: res.rows[0].r };
          } catch (error) {
            await ingClient.query('ROLLBACK');
            return { ok: false, code: String(error?.code || ''), message: String(error?.message || '') };
          }
        })();
        const syncV3Blocked = await waitLocked(ingPid);
        await dirClient.query('COMMIT');
        const syncV3Result = await syncV3Promise;
        const changeRowB = await db.one(`SELECT visibility, visibility_locked_by_director, content_hash, summary_md FROM assessment_private.meeting_notes WHERE note_id = 'gm_test_native_change'`);
        check('native_interleave_publish_locked_first_then_changed_sync_resets_pending', syncV3Blocked
          && pubV2HoldRes.rows[0].r.visibility === 'team' && pubV2HoldRes.rows[0].r.version === n11ChangeH2
          && syncV3Result.ok && syncV3Result.r.applied === true && syncV3Result.r.contentChanged === true
          && syncV3Result.r.visibility === 'director_only' && syncV3Result.r.visibilityLockedByDirector === false && syncV3Result.r.decisionPreserved === false
          && changeRowB.visibility === 'director_only' && changeRowB.visibility_locked_by_director === false
          && changeRowB.content_hash === syncV3Result.r.contentHash && changeRowB.content_hash !== n11ChangeH2
          && changeRowB.summary_md.includes('NATIVE-CHANGE-V3')
          && (await manager.request('/api/tasks/meetings/gm_test_native_change')).status === 404
          && (await managerM.request('/api/tasks/meetings/gm_test_native_change')).status === 404
          && (await viewer.request('/api/tasks/meetings/gm_test_native_change')).status === 404,
        JSON.stringify({ syncV3Blocked, syncV3: syncV3Result.ok ? syncV3Result.r.visibility : syncV3Result, row: changeRowB.visibility }));
      } finally {
        for (const client of nativeClients) {
          try { await client.end(); } catch { /* ignore */ }
        }
      }
    }

    // 权限回归：不完整载荷同样仅 assessment_task_ingester 可执行，director/manager 等角色仍被数据库拒绝
    let incompleteIngestDenied = false;
    try {
      await db.withRaw('assessment_director_reader', async (tx) => {
        await tx.query(`SELECT public.assessment_ingest_meeting_note('{"noteId":"gm_test_partial_04","contentComplete":false}'::jsonb)`);
      });
    } catch (error) { incompleteIngestDenied = /permission denied/i.test(String(error?.message || '')); }
    check('incomplete_ingest_still_ingester_only', incompleteIngestDenied);

    check('rpc_calls_real', stats.rpcCalls > 30, `rpc calls ${stats.rpcCalls}`);
  } finally {
    await bff.close();
  }

  /* -------------------- 4. 回滚脚本连跑两次 + 正向重迁无损 -------------------- */
  const tasksBeforeRollback = await db.q(`SELECT id, title, status, visibility, assignee_role FROM assessment_private.tasks ORDER BY id`);
  await db.exec(rollbackSql);
  await db.exec(rollbackSql);
  check('rollback_twice_idempotent', true);
  check('rollback_drops_meeting_objects', (await db.one(`SELECT to_regclass('assessment_private.meeting_notes') AS t1, to_regclass('assessment_private.meeting_note_assets') AS t2`)).t1 === null
    && (await db.one(`SELECT to_regprocedure('public.assessment_ingest_meeting_note(jsonb)') AS f`)).f === null
    && (await db.one(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE 'assessment\\_%meeting%'`)).n === 0);
  const tasksAfterRollback = await db.q(`SELECT id, title, status, visibility, assignee_role FROM assessment_private.tasks ORDER BY id`);
  const keptIds = tasksAfterRollback.map((row) => row.id);
  const existingKept = tasksBeforeRollback.filter((row) => row.assignee_role !== 'marketing').every((row) => keptIds.includes(row.id));
  check('rollback_preserves_existing_tasks_and_cleans_marketing_only', existingKept
    && tasksBeforeRollback.filter((row) => row.assignee_role === 'marketing').every((row) => !keptIds.includes(row.id)));
  const restoredDefs = await db.q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid IN ('assessment_private.tasks'::regclass, 'assessment_private.task_assignees'::regclass) AND conname IN ('task_assignees_role_check', 'tasks_assignee_role_check', 'tasks_no_private_for_manager')`);
  check('rollback_restores_original_constraints', restoredDefs.length === 3 && restoredDefs.every((row) => !row.def.includes('marketing')));
  // 原始函数定义恢复：marketing 账号不可再调用经理任务视图；经理列表不再含 sourceNoteId
  let marketingManagerViewDenied = false;
  try {
    await db.withRaw('assessment_manager_reader', async (tx) => { await tx.query(`SELECT public.assessment_manager_tasks_list('demo_marketing')`); });
  } catch (error) { marketingManagerViewDenied = /仅经理账号/.test(String(error?.message || '')); }
  check('rollback_restores_manager_only_task_view', marketingManagerViewDenied);
  const managerListAfterRollback = await db.withRaw('assessment_manager_reader', async (tx) => tx.one(`SELECT public.assessment_manager_tasks_list('demo_manager') AS r`));
  check('rollback_manager_list_no_sourceNoteId', managerListAfterRollback.r.tasks.length > 0 && managerListAfterRollback.r.tasks.every((t) => !Object.hasOwn(t, 'sourceNoteId')));
  const directorListAfterRollback = await db.withRaw('assessment_director_reader', async (tx) => tx.one(`SELECT public.assessment_director_tasks_list() AS r`));
  check('rollback_director_tasks_list_still_works', Array.isArray(directorListAfterRollback.r.tasks) && directorListAfterRollback.r.tasks.length > 0);
  let ingestDraftAfterRollback = null;
  const draftCheck = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_task_draft('[{"title":"回滚后自动化草稿","dedupeKey":"meeting-db:after-rollback"}]'::jsonb) AS r`));
  check('rollback_original_ingest_draft_works', draftCheck.r.insertedCount === 1);
  const marketingRoleRows = await db.one(`SELECT count(*)::int AS n FROM assessment_private.task_assignees WHERE role = 'marketing'`);
  check('rollback_removes_marketing_assignee', marketingRoleRows.n === 0);

  // 正向重迁：再次完整执行迁移（幂等自检通过），既有任务数据无损
  await db.exec(migrationSql);
  const tasksAfterRemigrate = await db.q(`SELECT id FROM assessment_private.tasks ORDER BY id`);
  check('remigrate_preserves_existing_tasks', tasksAfterRollback.every((row) => tasksAfterRemigrate.some((next) => next.id === row.id)));
  check('remigrate_recreates_meeting_objects_and_matrix', (await db.one(`SELECT to_regclass('assessment_private.meeting_notes') AS t1, to_regclass('assessment_private.meeting_note_assets') AS t2`)).t1 !== null
    && (await db.one(`SELECT has_function_privilege('assessment_task_ingester', 'public.assessment_ingest_meeting_note(jsonb)', 'EXECUTE') AS ok`)).ok === true
    && (await db.one(`SELECT has_function_privilege('assessment_director_reader', 'public.assessment_manager_meetings_list(text, integer)', 'EXECUTE') AS ok`)).ok === false);
  // 重迁后重新写入一场会议成功（证明结构与权限完全恢复）
  const remigratedViewer = await db.one(`SELECT role, active FROM assessment_private.task_assignees WHERE user_id = 'marketing_ranmengting'`);
  check('remigrate_reseeds_marketing_viewer_assignee', remigratedViewer?.role === 'marketing' && remigratedViewer?.active === true);
  const regularAfterRemigrate = buildMeetingNotePayload({
    noteId: 'gm_test_regular_01',
    title: '闭馆期营销与泳池运营复盘',
    summaryText: '本次会议围绕 28 度活水馆闭馆期营销、泳池改造与开馆活动展开，明确会籍续费与永训排课协同节点。',
    transcriptText: '🟢 说话人1 [00:00:00]\n闭馆期营销排期与会籍续费跟进已确认（合成）。',
    imageUrl: 'https://get-notes.umiwi.com/board-regular-1.png?Signature=synthetic'
  });
  const reingestAfterRemigrate = await db.withRaw('assessment_task_ingester', async (tx) => tx.one(`SELECT public.assessment_ingest_meeting_note($1::jsonb) AS r`, [JSON.stringify(regularAfterRemigrate.payload)]));
  check('remigrate_ingest_works', reingestAfterRemigrate.r.ok === true && reingestAfterRemigrate.r.assetCount === 1);

  console.log(`ALL PASSED (${label}): ${passed} checks`);
  return { passed };
}
