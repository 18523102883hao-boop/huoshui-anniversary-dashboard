import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MARKETING_RPC_NAMES } from '../src/marketing-postgrest-store.mjs';

const migrationPath = new URL('../sql/20261223_marketing_pilot_schema.sql', import.meta.url);
const rollbackPath = new URL('../deploy/marketing-rollback.sql', import.meta.url);
const adapterPath = new URL('../src/marketing-postgrest-store.mjs', import.meta.url);

const MARKETING_TABLES = [
  'marketing_topics', 'marketing_benchmarks', 'marketing_templates', 'marketing_tasks', 'marketing_comments',
  'marketing_channels', 'marketing_knowledge', 'marketing_scoring_config', 'marketing_hotspots', 'marketing_meta'
];
const PUBLIC_RPCS = [
  'marketing_list', 'marketing_get', 'marketing_find_topic', 'marketing_create', 'marketing_update',
  'marketing_delete', 'marketing_get_scoring_config', 'marketing_set_scoring_config', 'marketing_seed_if_empty'
];

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

test('营销持久化迁移：独立 schema 命名隔离、RLS 默认 deny、仅 marketing_bff 可执行 RPC、禁止匿名读写', async () => {
  const raw = await readFile(migrationPath, 'utf8');
  const sql = stripComments(raw);

  // 命名与既有 assessment_* 体系隔离：不触碰任何 assessment_* 对象/表/角色
  assert.equal(/assessment_/i.test(sql), false, '迁移代码不得引用或修改 assessment_* 体系');
  assert.doesNotMatch(sql, /\b(?:staff|targets|worklogs|wecom_deals|wecom_sync_meta|deals|settings)\b/i, '不得触碰既有业务表');
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS marketing_private;/);
  assert.match(sql, /REVOKE ALL ON SCHEMA marketing_private FROM PUBLIC, anon, authenticated, service_role;/);
  assert.match(sql, /CREATE ROLE marketing_bff NOLOGIN NOINHERIT/);
  assert.match(sql, /GRANT marketing_bff TO authenticator;/);
  assert.match(sql, /GRANT USAGE ON SCHEMA public TO marketing_bff;/);

  // 表与 RLS 默认 deny
  for (const table of MARKETING_TABLES) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS marketing_private\\.${table}\\b`), `缺少表 ${table}`);
    assert.match(sql, new RegExp(`ALTER TABLE marketing_private\\.${table} ENABLE ROW LEVEL SECURITY;`), `未启用 RLS: ${table}`);
  }
  assert.doesNotMatch(sql, /CREATE POLICY/i, '默认 deny：不得创建任何 RLS policy');
  assert.doesNotMatch(sql, /FORCE ROW LEVEL SECURITY/i);
  const tableRevoke = sql.match(/REVOKE ALL ON TABLE([\s\S]*?)FROM PUBLIC, anon, authenticated, service_role, marketing_bff;/);
  assert.ok(tableRevoke, '缺少表级 REVOKE');
  for (const table of MARKETING_TABLES) {
    assert.match(tableRevoke[1], new RegExp(`marketing_private\\.${table}`), `表级 REVOKE 缺少 ${table}`);
  }
  assert.doesNotMatch(sql, /GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL)[^;]*\sON\s+(?:TABLE\s+)?marketing_private/i, '禁止向任何角色授予表级权限');

  // GRANT 语句只允许：角色成员授予 authenticator、public schema USAGE、9 个 RPC 的 EXECUTE 给 marketing_bff
  const grants = sql.match(/\bGRANT\s+[^;]+;/gi) || [];
  assert.ok(grants.length >= 3);
  for (const stmt of grants) {
    const target = stmt.split(/\bTO\b/i)[1] || '';
    assert.doesNotMatch(target, /\b(anon|authenticated|service_role|PUBLIC)\b/i, `存在越权 GRANT: ${stmt}`);
    assert.match(stmt, /TO\s+(marketing_bff|authenticator)\s*;/i, `未知授权目标: ${stmt}`);
  }

  // 9 个对外 RPC：SECURITY DEFINER + 固定 search_path + 仅 marketing_bff 执行
  const adapterRpcs = Object.values(MARKETING_RPC_NAMES).sort();
  assert.deepEqual(adapterRpcs, [...PUBLIC_RPCS, 'marketing_topic_share', 'marketing_save_breakdown'].sort(), '适配器 RPC 名与迁移（基础 9 个 + 隐私迁移原子分享/拆解保存 2 个）必须一致');
  for (const rpc of PUBLIC_RPCS) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${rpc}\\(`), `缺少 RPC ${rpc}`);
  }
  const fnBlocks = sql.split(/CREATE OR REPLACE FUNCTION /).slice(1);
  const publicMarketingBlocks = fnBlocks.filter((block) => block.startsWith('public.marketing_'));
  assert.equal(publicMarketingBlocks.length, PUBLIC_RPCS.length);
  for (const block of publicMarketingBlocks) {
    const name = block.slice('public.'.length, block.indexOf('('));
    assert.match(block, /SECURITY DEFINER/i, `${name} 必须 SECURITY DEFINER`);
    assert.match(block, /SET search_path = pg_catalog/i, `${name} 必须固定 search_path = pg_catalog`);
  }
  const revokeBlocks = [...sql.matchAll(/REVOKE ALL ON FUNCTION([\s\S]*?)FROM PUBLIC, anon, authenticated, service_role, marketing_bff;/g)].map((m) => m[1]).join('\n');
  const grantBlocks = [...sql.matchAll(/GRANT EXECUTE ON FUNCTION([\s\S]*?)TO marketing_bff;/g)].map((m) => m[1]).join('\n');
  assert.ok(revokeBlocks, '缺少 RPC 级 REVOKE');
  assert.ok(grantBlocks, '缺少 marketing_bff 的 RPC EXECUTE 授权');
  for (const rpc of PUBLIC_RPCS) {
    assert.match(revokeBlocks, new RegExp(`public\\.${rpc}\\(`), `RPC REVOKE 缺少 ${rpc}`);
    assert.match(grantBlocks, new RegExp(`public\\.${rpc}\\(`), `RPC GRANT 缺少 ${rpc}`);
  }
  for (const helper of ['iso_ts', 'resource_table', 'resource_pk', 'resource_columns', 'resource_defaults']) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION marketing_private\\.${helper}\\(`), `缺少私有辅助函数 ${helper}`);
    assert.match(revokeBlocks, new RegExp(`marketing_private\\.${helper}\\(`), `私有函数未收回权限: ${helper}`);
    assert.doesNotMatch(grantBlocks, new RegExp(`marketing_private\\.${helper}\\(`), `私有函数不得授予 marketing_bff: ${helper}`);
  }

  // 服务端强制口径的数据库第二道保险
  assert.match(sql, /CONSTRAINT marketing_topics_low_fan_requires_verified_fans CHECK \(\s*low_fan_verified = false OR \(fans_status = 'verified' AND low_fan_status = 'low_fan_verified'\)\s*\)/);
  assert.match(sql, /CONSTRAINT marketing_topics_counts_require_source CHECK/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_uidx\s+ON marketing_private\.marketing_topics \(platform, platform_item_id\) WHERE platform_item_id <> '';/);
  assert.match(sql, /CONSTRAINT marketing_tasks_pending_review_requires_proof CHECK/);
  assert.match(sql, /source_type text NOT NULL DEFAULT 'marketing' CHECK \(source_type = 'marketing'\)/);
  assert.match(sql, /CONSTRAINT marketing_scoring_config_shapes CHECK/);

  // 幂等与 schema 缓存刷新
  for (const marker of [
    /CREATE OR REPLACE FUNCTION/g, /CREATE TABLE IF NOT EXISTS/g, /CREATE UNIQUE INDEX IF NOT EXISTS/g,
    /ON CONFLICT \(id\) DO NOTHING/g, /ON CONFLICT \(key\) DO UPDATE/g
  ]) assert.ok((sql.match(marker) || []).length >= 1, `缺少幂等标记 ${marker}`);
  assert.match(raw, /NOTIFY pgrst, 'reload schema';/);

  // 迁移末尾自检（权限异常即回滚事务）
  assert.match(sql, /DO \$verify_marketing_matrix\$/);
  assert.match(sql, /NOT has_function_privilege\('marketing_bff', p\.oid, 'EXECUTE'\)/);
  assert.match(sql, /has_table_privilege\('marketing_bff', c\.oid, 'SELECT'\)/);
});

test('营销持久化回滚脚本：幂等移除全部 marketing_* 对象、不触碰既有 assessment_* 对象', async () => {
  const raw = await readFile(rollbackPath, 'utf8');
  const sql = stripComments(raw);
  assert.equal(/assessment_/i.test(sql), false, '回滚脚本不得触碰 assessment_* 体系');
  for (const rpc of PUBLIC_RPCS) {
    assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS public\\.${rpc}\\(`), `回滚缺少 ${rpc}`);
  }
  for (const helper of ['iso_ts', 'resource_table', 'resource_pk', 'resource_columns', 'resource_defaults', 'strip_reference_annotation', 'strip_reference_annotation_names']) {
    assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS marketing_private\\.${helper}\\(`), `回滚缺少私有函数 ${helper}`);
  }
  for (const table of MARKETING_TABLES) {
    assert.match(sql, new RegExp(`DROP TABLE IF EXISTS marketing_private\\.${table};`), `回滚缺少表 ${table}`);
  }
  assert.match(sql, /DROP SCHEMA IF EXISTS marketing_private;/);
  assert.match(sql, /IF EXISTS \(SELECT FROM pg_roles WHERE rolname = 'marketing_bff'\)/);
  assert.match(sql, /DROP ROLE marketing_bff;/);
  assert.match(raw, /NOTIFY pgrst, 'reload schema';/);
});

test('PostgREST 适配器安全契约：仅经 /rest/v1/rpc/ 最小权限 RPC，不直连表、不打印令牌', async () => {
  const source = await readFile(adapterPath, 'utf8');
  assert.match(source, /'\/rest\/v1\/rpc\/' \+ rpcName/);
  assert.doesNotMatch(source, /\/rest\/v1\/(?!rpc)/, '适配器不得直连 PostgREST 表端点');
  assert.doesNotMatch(source, /\/rest\/v1\/(?:marketing_|assessment_)/);
  assert.match(source, /apikey: key, Authorization: 'Bearer ' \+ bearer/);
  assert.match(source, /redirect: 'error'/);
  assert.match(source, /AbortSignal\.timeout\(timeoutMs\)/);
  assert.doesNotMatch(source, /console\.(?:log|error|warn|info)\(/, '适配器不得打印令牌或上游细节');
  assert.doesNotMatch(source, /createUnavailable|process\.env/, '适配器不直接读取进程环境，由 server.mjs 统一装配');
});

test('模块3 隐私/分享增量迁移：新增可见范围与归属列、旧收藏回填私有、按归属人去重、幂等且不放开权限', async () => {
  const raw = await readFile(new URL('../sql/20261226_marketing_privacy_share.sql', import.meta.url), 'utf8');
  const sql = stripComments(raw);
  const rollback = stripComments(await readFile(new URL('../deploy/marketing-privacy-share-rollback.sql', import.meta.url), 'utf8'));

  // 与既有体系隔离
  assert.equal(/assessment_/i.test(sql), false, '增量迁移不得引用或修改 assessment_* 体系');
  assert.equal(/assessment_/i.test(rollback), false, '增量回滚不得引用 assessment_* 体系');
  assert.doesNotMatch(sql, /\b(?:staff|targets|worklogs|wecom_deals|wecom_sync_meta|deals|settings)\b/i);

  // 新列与约束
  assert.match(sql, /ALTER TABLE marketing_private\.marketing_topics\s+ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'team' CHECK \(visibility IN \('private', 'team'\)\)/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS owner_id text NOT NULL DEFAULT ''/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS shared_by text NOT NULL DEFAULT ''/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS shared_at timestamptz/);
  assert.match(sql, /ALTER TABLE marketing_private\.marketing_templates\s+ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'team' CHECK \(visibility IN \('private', 'team'\)\)/);
  assert.match(sql, /ALTER TABLE marketing_private\.marketing_templates\s+ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'team' CHECK \(visibility IN \('private', 'team'\)\),\s+ADD COLUMN IF NOT EXISTS owner_id text NOT NULL DEFAULT ''/);

  // 旧收藏默认私有且只在从未分享时回填；AI 拆解模板跟随关联选题
  assert.match(sql, /SET visibility = 'private'\s+WHERE source_type = 'collection' AND visibility = 'team' AND shared_at IS NULL/);
  assert.match(sql, /t\.source_asset = 'topic:' \|\| tp\.id AND tp\.visibility = 'private'/);

  // 去重键按归属人，旧全局唯一索引移除
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_owner_uidx\s+ON marketing_private\.marketing_topics \(platform, platform_item_id, owner_id\) WHERE platform_item_id <> ''/);
  assert.match(sql, /DROP INDEX IF EXISTS marketing_private\.marketing_topics_platform_item_uidx/);

  // 辅助函数更新并保持仅内部可用
  assert.match(sql, /CREATE OR REPLACE FUNCTION marketing_private\.resource_columns\(p_resource text\)/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION marketing_private\.resource_defaults\(p_resource text\)/);
  assert.match(sql, /'visibility', 'team', 'owner_id', ''/);
  // 仅允许为新增原子分享/拆解保存 RPC 授予 marketing_bff EXECUTE（并先全收回），不得授予表级权限或 PUBLIC/anon
  const grants = sql.match(/\bGRANT\s+[^;]+;/gi) || [];
  assert.equal(grants.length, 2, '增量迁移仅允许营销原子分享与拆解保存 RPC 的单项授权');
  assert.match(grants[0], /GRANT EXECUTE ON FUNCTION public\.marketing_topic_share\(text, jsonb, jsonb\) TO marketing_bff;/);
  assert.match(grants[1], /GRANT EXECUTE ON FUNCTION public\.marketing_save_breakdown\(text, text, jsonb, jsonb\) TO marketing_bff;/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.marketing_topic_share\(text, jsonb, jsonb\)\s+FROM PUBLIC, anon, authenticated, service_role, marketing_bff;/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.marketing_save_breakdown\(text, text, jsonb, jsonb\)\s+FROM PUBLIC, anon, authenticated, service_role, marketing_bff;/);
  // N2：回滚隔离私有备份表与重跑正向迁移无损恢复
  assert.match(sql, /IF to_regclass\('marketing_private\.marketing_topics_privacy_backup'\) IS NOT NULL THEN/);
  assert.match(sql, /IF to_regclass\('marketing_private\.marketing_templates_privacy_backup'\) IS NOT NULL THEN/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.marketing_save_breakdown\(/);
  assert.match(rollback, /CREATE TABLE IF NOT EXISTS marketing_private\.marketing_topics_privacy_backup/);
  assert.match(rollback, /CREATE TABLE IF NOT EXISTS marketing_private\.marketing_templates_privacy_backup/);
  assert.match(rollback, /DROP FUNCTION IF EXISTS public\.marketing_save_breakdown\(text, text, jsonb, jsonb\);/);
  assert.doesNotMatch(sql, /CREATE POLICY|DISABLE ROW LEVEL SECURITY|DROP INDEX IF EXISTS marketing_private\.marketing_topics_platform_item_owner_uidx/);
  assert.equal(/GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL)[^;]*ON\s+(?:TABLE\s+)?marketing_private/i.test(sql), false);
  // M9：无归属旧行使用受控兜底 owner，保持私有且仅管理员可见
  assert.match(sql, /NULLIF\(btrim\(captured_by\), ''\), 'legacy_unassigned'\)/);
  // M13：原子分享 RPC 存在、SECURITY DEFINER + 固定 search_path
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.marketing_topic_share\(p_topic_id text, p_topic_patch jsonb, p_template_patch jsonb\)/);
  // R3-06：AI 拆解保存仅匹配同选题 AI 模板（source_asset=topic:<id> 且标题以 AI拆解· 开头），不覆盖手写模板
  assert.match(sql, /SELECT \* INTO v_existing FROM marketing_private\.marketing_templates t\s+WHERE t\.source_asset = 'topic:' \|\| v_topic_id\s+AND left\(t\.name, 5\) = 'AI拆解·'\s+ORDER BY t\.created_at ASC, t\.id ASC LIMIT 1 FOR UPDATE;/);
  assert.match(sql, /AND t\.source_asset = 'topic:' \|\| v_topic_id\s+AND left\(t\.name, 5\) = 'AI拆解·'\s+FOR UPDATE;/);
  assert.match(sql, /v_template_id := 'ml_ai_' \|\| md5\(v_topic_id \|\| clock_timestamp\(\)::text \|\| v_template_id\)/);
  // R3-02：回滚期同归属人重收藏后再次正迁保留活跃行、冲突旧备份标记留存且关联模板归档，不硬插触发 23505
  assert.match(sql, /restore_conflict_kept_active/);
  assert.match(sql, /restore_conflict_superseded_backup/);
  assert.match(sql, /restore_conflict_archived_template/);
  assert.match(sql, /SET visibility = 'private'\s+WHERE t\.shared_at IS NULL AND t\.visibility <> 'private'/);
  // R4-01 / R5-02：仅关联真实业务键冲突备份选题（含二次及以上回滚的 restore_conflict_superseded_backup）的模板才归档，无冲突私有模板一律恢复活跃
  assert.match(sql, /AND EXISTS \(\s*SELECT 1 FROM marketing_private\.marketing_topics_privacy_backup k\s+WHERE k\.id = substr\(b\.source_asset, 7\)\s+AND k\.backup_reason IN \('restore_conflict_kept_active', 'restore_conflict_superseded_backup'\)\s*\);/);
  assert.match(sql, /AND k\.backup_reason IN \('restore_conflict_kept_active', 'restore_conflict_superseded_backup'\)\s+AND k\.kept_topic_id <> ''/);
  assert.doesNotMatch(sql, /ELSE\s+UPDATE marketing_private\.marketing_templates_privacy_backup b\s+SET backup_reason = 'restore_conflict_archived_template'/);
  assert.match(sql, /WHERE NOT EXISTS \(SELECT 1 FROM marketing_private\.marketing_topics t WHERE t\.id = b\.id\)/);
  // R7-01 / R8-01 / R8-02：参考标注剥离辅助函数覆盖多行/CRLF/归一化候选标题（精确匹配 + 兜底），且仅内部可用
  assert.match(sql, /CREATE OR REPLACE FUNCTION marketing_private\.strip_reference_annotation_names\(p_body text, p_names text\[\]\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION marketing_private\.strip_reference_annotation_names\(text, text\[\]\)\s+FROM PUBLIC, anon, authenticated, service_role, marketing_bff;/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION marketing_private\.strip_reference_annotation\(p_body text, p_name text\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION marketing_private\.strip_reference_annotation\(text, text\)\s+FROM PUBLIC, anon, authenticated, service_role, marketing_bff;/);
  assert.match(sql, /rtrim\(v_line, E'\\r'\)/, 'R8-01：SQL 兜底须先剥离 CRLF 行尾 \\r 再判空行');
  assert.match(sql, /regexp_replace\(coalesce\(v_raw, ''\), E'\[ \\t\\r\\n\\f\\v\]\+', ' ', 'g'\)/, 'R8-02：SQL 须按共享空白符集归一化候选标题');
  // R9-01：SQL 候选取齐原始、ASCII 折叠与完整 ECMAScript Unicode 空白折叠三类；兜底 btrim 对齐同一字符集
  assert.match(sql, /pg_catalog\.btrim\(pg_catalog\.regexp_replace\(v_raw, E'\[ \\t\\r\\n\\f\\v\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF\]\+', ' ', 'g'\), ' '\)/, 'R9-01：SQL 须以显式 Unicode 码点字符类折叠完整 ECMAScript Unicode 空白候选');
  assert.match(sql, /v_trimmed := btrim\(coalesce\(rtrim\(v_line, E'\\r'\), ''\), E' \\t\\r\\n\\f\\v\\u00A0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF'\);/, 'R9-01：SQL 兜底空行 btrim 字符集须对齐完整 ECMAScript Unicode 空白符集');
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION marketing_private\./g) || []).length, 4, 'R9-01：隐私迁移私有函数定义保持 4 个（全库 7 个私有函数），不新增额外 SQL 函数');
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION public\./g) || []).length, 2, 'R9-01：隐私迁移公开 RPC 定义保持 2 个（全库 11 个 RPC）');
  assert.doesNotMatch(sql, /\^> 参考模板\[：:\]\[\^\\n\]/, '不得残留仅匹配单行的参考标注正则');
  // R5-01：主动分享到 team 时清洗指向私有参考模板的元数据与正文标注
  assert.match(sql, /v_structure := jsonb_set\(v_structure, '\{meta\}', v_meta - 'referenceTemplateId' - 'referenceTemplateName'\);/);
  assert.match(sql, /v_body_md := marketing_private\.strip_reference_annotation_names\(\s+COALESCE\(v_body_md, ''\),\s+ARRAY\[v_ref_name, COALESCE\(v_ref_db_name, ''\)\]\s+\);/);
  assert.match(sql, /AND \(r\.visibility = 'team' OR \(r\.source_asset = 'topic:' \|\| v_topic_id AND v_topic->>'visibility' = 'team'\)\)/);
  // R5-03：团队拆解写入边界在同一事务锁内复核参考模板及关联选题（FOR SHARE）仍为 team
  assert.match(sql, /FOR SHARE;\s+v_ref_ok := FOUND AND v_ref_topic_visibility = 'team';/);
  assert.match(sql, /SELECT r\.visibility, r\.source_asset INTO v_ref_visibility, v_ref_asset\s+FROM marketing_private\.marketing_templates r\s+WHERE r\.id = v_ref_id\s+FOR SHARE;/);
  assert.match(sql, /IF NOT v_ref_ok THEN\s+v_structure := jsonb_set\(v_structure, '\{meta\}', v_meta - 'referenceTemplateId' - 'referenceTemplateName'\);\s+v_body_md := marketing_private\.strip_reference_annotation_names\(\s+v_body_md,\s+ARRAY\[v_ref_name, COALESCE\(v_ref_db_name, ''\)\]\s+\);\s+END IF;/);
  assert.match(raw, /NOTIFY pgrst, 'reload schema';/);

  // 增量回滚：恢复旧函数与旧索引并删除新列，幂等；M9 冲突重复收藏隔离备份 + 引用归并
  assert.match(rollback, /DROP FUNCTION IF EXISTS public\.marketing_topic_share\(text, jsonb, jsonb\);/);
  assert.match(rollback, /DROP FUNCTION IF EXISTS marketing_private\.strip_reference_annotation\(text, text\);/);
  assert.match(rollback, /DROP FUNCTION IF EXISTS marketing_private\.strip_reference_annotation_names\(text, text\[\]\);/);
  assert.match(rollback, /CREATE TABLE IF NOT EXISTS marketing_private\.marketing_topics_privacy_rollback_backup/);
  assert.match(rollback, /kept_topic_id/);
  assert.match(rollback, /REVOKE ALL ON TABLE marketing_private\.marketing_topics_privacy_rollback_backup FROM PUBLIC, anon, authenticated, service_role, marketing_bff;/);
  assert.match(rollback, /SET source_asset = 'topic:' \|\| v_dup\.kept_id/);
  assert.match(rollback, /CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_uidx/);
  assert.match(rollback, /DROP INDEX IF EXISTS marketing_private\.marketing_topics_platform_item_owner_uidx/);
  assert.match(rollback, /DROP COLUMN IF EXISTS visibility/);
  assert.match(rollback, /DROP COLUMN IF EXISTS owner_id/);
  assert.match(rollback, /DROP COLUMN IF EXISTS shared_at/);
  assert.equal((rollback.match(/DROP COLUMN IF EXISTS/g) || []).length, 6, 'topics 4 列 + templates 2 列均使用 IF EXISTS 可重复执行');
});
