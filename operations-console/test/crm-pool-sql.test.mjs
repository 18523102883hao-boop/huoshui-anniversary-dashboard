import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CRM_POOL_RPC_NAMES } from '../src/crm-pool-postgrest-store.mjs';

const migrationPath = new URL('../sql/20261226_crm_pool_schema.sql', import.meta.url);
const rollbackPath = new URL('../deploy/crm-pool-rollback.sql', import.meta.url);
const adapterPath = new URL('../src/crm-pool-postgrest-store.mjs', import.meta.url);

const TABLES = ['crm_leads', 'crm_lead_orders', 'crm_lead_followups', 'crm_lead_pool_logs'];
const PUBLIC_RPCS = [
  'crm_pool_list_page', 'crm_pool_detail', 'crm_pool_aggregate', 'crm_pool_claim', 'crm_pool_followup',
  'crm_pool_action', 'crm_pool_recycle', 'crm_pool_import_batch', 'crm_pool_import_context',
  'crm_pool_rollback_batch', 'crm_pool_owner_return_all', 'crm_pool_owner_transfer_all'
];
const PRIVATE_HELPERS = ['crm_fail', 'new_id', 'sanitize_source', 'sanitize_ticket'];

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

test('CRM 公海迁移：独立 schema、4 张表、RLS 默认 deny、仅 crm_pool_bff 可执行 12 个 RPC、不触碰既有表', async () => {
  const raw = await readFile(migrationPath, 'utf8');
  const sql = stripComments(raw);

  // 与既有 assessment_* / wecom_* 体系隔离
  assert.equal(/assessment_|wecom_/i.test(sql), false, '迁移不得引用或修改 assessment_*/wecom_* 体系');
  assert.doesNotMatch(sql, /\b(?:staff|targets|worklogs|wecom_deals|deals|settings|manager_daily_reports)\b/i);
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS crm_pool_private;/);
  assert.match(sql, /REVOKE ALL ON SCHEMA crm_pool_private FROM PUBLIC, anon, authenticated, service_role;/);
  assert.match(sql, /CREATE ROLE crm_pool_bff NOLOGIN NOINHERIT/);
  assert.match(sql, /GRANT crm_pool_bff TO authenticator;/);
  assert.match(sql, /GRANT USAGE ON SCHEMA public TO crm_pool_bff;/);

  // 4 张表 + RLS 全开 + 零 policy
  for (const table of TABLES) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS crm_pool_private\\.${table}\\b`), `缺少表 ${table}`);
    assert.match(sql, new RegExp(`ALTER TABLE crm_pool_private\\.${table} ENABLE ROW LEVEL SECURITY;`), `未启用 RLS: ${table}`);
  }
  assert.equal((sql.match(/CREATE TABLE IF NOT EXISTS crm_pool_private\./g) || []).length, 4, '仅允许 4 张 CRM 公海表');
  assert.doesNotMatch(sql, /CREATE POLICY|FORCE ROW LEVEL SECURITY|DISABLE ROW LEVEL SECURITY/i);
  const tableRevoke = sql.match(/REVOKE ALL ON TABLE([\s\S]*?)FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;/);
  assert.ok(tableRevoke, '缺少表级 REVOKE');
  for (const table of TABLES) assert.match(tableRevoke[1], new RegExp(`crm_pool_private\\.${table}`), `表级 REVOKE 缺少 ${table}`);
  assert.match(sql, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA crm_pool_private FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;/);
  assert.doesNotMatch(sql, /GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL)[^;]*\sON\s+(?:TABLE\s+)?crm_pool_private/i, '禁止向任何角色授予表级权限');

  // GRANT 仅允许：角色成员授予 authenticator、public schema USAGE、12 个 RPC 给 crm_pool_bff
  const grants = sql.match(/\bGRANT\s+[^;]+;/gi) || [];
  assert.ok(grants.length >= 3);
  for (const stmt of grants) {
    const target = stmt.split(/\bTO\b/i)[1] || '';
    assert.doesNotMatch(target, /\b(anon|authenticated|service_role|PUBLIC)\b/i, `存在越权 GRANT: ${stmt}`);
    assert.match(stmt, /TO\s+(crm_pool_bff|authenticator)\s*;/i, `未知授权目标: ${stmt}`);
  }

  // 7 个 RPC：适配器名一致、SECURITY DEFINER、固定 search_path、仅 crm_pool_bff 可执行
  assert.deepEqual(Object.values(CRM_POOL_RPC_NAMES).sort(), [...PUBLIC_RPCS].sort());
  for (const rpc of PUBLIC_RPCS) assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${rpc}\\(`), `缺少 RPC ${rpc}`);
  const fnBlocks = sql.split(/CREATE OR REPLACE FUNCTION /).slice(1);
  const publicBlocks = fnBlocks.filter((block) => block.startsWith('public.crm_pool_'));
  assert.equal(publicBlocks.length, PUBLIC_RPCS.length);
  for (const block of publicBlocks) {
    const name = block.slice('public.'.length, block.indexOf('('));
    assert.match(block, /SECURITY DEFINER/i, `${name} 必须 SECURITY DEFINER`);
    assert.match(block, /SET search_path = pg_catalog/i, `${name} 必须固定 search_path = pg_catalog`);
  }
  const revokeBlocks = [...sql.matchAll(/REVOKE ALL ON FUNCTION([\s\S]*?)FROM PUBLIC, anon, authenticated, service_role, crm_pool_bff;/g)].map((m) => m[1]).join('\n');
  const grantBlocks = [...sql.matchAll(/GRANT EXECUTE ON FUNCTION([\s\S]*?)TO crm_pool_bff;/g)].map((m) => m[1]).join('\n');
  for (const rpc of PUBLIC_RPCS) {
    assert.match(revokeBlocks, new RegExp(`public\\.${rpc}\\(`), `RPC REVOKE 缺少 ${rpc}`);
    assert.match(grantBlocks, new RegExp(`public\\.${rpc}\\(`), `RPC GRANT 缺少 ${rpc}`);
  }
  for (const helper of PRIVATE_HELPERS) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION crm_pool_private\\.${helper}\\(`), `缺少私有辅助函数 ${helper}`);
    assert.match(revokeBlocks, new RegExp(`crm_pool_private\\.${helper}\\(`), `私有函数未收回权限: ${helper}`);
    assert.doesNotMatch(grantBlocks, new RegExp(`crm_pool_private\\.${helper}\\(`), `私有函数不得授予 crm_pool_bff: ${helper}`);
  }

  // 核心数据库第二道保险约束
  assert.match(sql, /phone text NOT NULL UNIQUE CHECK \(phone ~ '\^1\[3-9\]\[0-9\]\{9\}\$'\)/);
  assert.match(sql, /CONSTRAINT crm_leads_status_owner_check CHECK/);
  assert.match(sql, /CONSTRAINT crm_leads_invalid_frozen_check CHECK/);
  assert.match(sql, /CONSTRAINT crm_leads_claim_times_check CHECK/);
  assert.match(sql, /dedupe_key text NOT NULL UNIQUE/);
  assert.match(sql, /CONSTRAINT crm_lead_followups_kind_shape CHECK/);
  assert.match(sql, /action text NOT NULL CHECK \(action IN \('import_batch', 'rollback_batch', 'claim', 'return', 'recycle', 'invalid_stop', 'convert', 'transfer', 'admin_return'\)\)/);
  // 关键规则在 SQL 中强校验：条件更新影响行数=0、advisory lock、冷却 3 天/7 天、24h/7d 回收、库容 20
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\('crm_pool_capacity:' \|\| v_actor\)\)/);
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\('crm_pool_capacity:' \|\| v_target\)\)/);
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\('crm_pool_capacity:' \|\| v_key\)\)/);
  assert.match(sql, /UPDATE crm_pool_private\.crm_leads SET[\s\S]*?WHERE id = v_lead\.id AND pool_status = 'pool' AND \(cooldown_until IS NULL OR cooldown_until <= v_now\);/);
  assert.match(sql, /IF NOT FOUND THEN[\s\S]*?LEAD_ALREADY_CLAIMED/);
  assert.match(sql, /l\.action IN \('return', 'recycle'\)[\s\S]*?l\.before_owner_id = v_actor AND l\.created_at > v_now - interval '168 hours'/);
  assert.match(sql, /IF v_count >= 20 THEN[\s\S]*?CAPACITY_LIMIT_REACHED/);
  assert.match(sql, /OVERDUE_CLAIM_BLOCKED/);
  assert.match(sql, /claimed_at <= v_now - interval '24 hours'/);
  assert.match(sql, /x\.first_followup_at IS NULL AND x\.claimed_at <= v_now - interval '24 hours'/);
  assert.match(sql, /coalesce\(l\.last_followup_at, l\.first_followup_at\) <= v_now - interval '168 hours'/);
  assert.match(sql, /cooldown_until = v_now \+ interval '72 hours'/);
  assert.match(sql, /ROLLBACK_BLOCKED/);
  assert.match(sql, /ROLLBACK_MISMATCH/);
  assert.match(sql, /BATCH_ROLLED_BACK/);
  assert.match(sql, /BATCH_CONFLICT/);
  assert.match(sql, /EMPTY_IMPORT_BATCH/);
  // B1：回滚先按固定顺序锁定整批客户行，再复查状态/跟进/所有非 import_batch 日志
  assert.match(sql, /FOR v_lock IN\s+SELECT l\.id FROM crm_pool_private\.crm_leads l WHERE l\.import_batch_id = v_batch ORDER BY l\.id FOR UPDATE/);
  assert.match(sql, /lg\.lead_id = l\.id AND lg\.action <> 'import_batch'/);
  // M1/M3：批量转交先按固定顺序锁涉及归属人容量锁，再按 id 锁客户行
  assert.match(sql, /SELECT DISTINCT k FROM unnest\(ARRAY\[v_owner, v_target\]\) AS k ORDER BY k/);
  assert.match(sql, /WHERE l\.owner_id = v_owner AND l\.pool_status = 'claimed' ORDER BY l\.id FOR UPDATE/);
  // m6：不得再出现日历日 interval，统一固定小时 UTC 时长
  assert.doesNotMatch(sql, /interval '\d+ days?'/i);
  assert.match(sql, /interval '168 hours'/);
  assert.match(sql, /interval '72 hours'/);
  // m5：聚合函数区分当前周期与累计口径，严格 < 24h 达标
  assert.match(sql, /'current_cycle'/);
  assert.match(sql, /'cumulative'/);
  assert.match(sql, /l\.first_followup_at < l\.claimed_at \+ interval '24 hours'/);
  // B2：来源渠道与票种白名单清洗 + 数据库 CHECK
  assert.match(sql, /crm_pool_private\.sanitize_source\(/);
  assert.match(sql, /crm_pool_private\.sanitize_ticket\(/);
  assert.match(sql, /ADD CONSTRAINT crm_leads_source_enum_check\s+CHECK/);
  assert.match(sql, /ADD CONSTRAINT crm_lead_orders_ticket_enum_check\s+CHECK/);

  // 幂等标记与 schema 缓存刷新
  for (const marker of [/CREATE OR REPLACE FUNCTION/g, /CREATE TABLE IF NOT EXISTS/g, /CREATE INDEX IF NOT EXISTS/g]) {
    assert.ok((sql.match(marker) || []).length >= 1, `缺少幂等标记 ${marker}`);
  }
  assert.match(raw, /NOTIFY pgrst, 'reload schema';/);
  // 末尾自检
  assert.match(sql, /DO \$verify_crm_pool_matrix\$/);
  assert.match(sql, /has_table_privilege\('crm_pool_bff', c\.oid, 'SELECT'\)/);
  assert.match(sql, /NOT has_function_privilege\('crm_pool_bff', p\.oid, 'EXECUTE'\)/);
});

test('CRM 公海回滚脚本：幂等移除 12 个 RPC（含旧签名）/ 4 张表 / schema / 角色，不触碰既有对象', async () => {
  const raw = await readFile(rollbackPath, 'utf8');
  const sql = stripComments(raw);
  assert.equal(/assessment_|wecom_/i.test(sql), false, '回滚脚本不得触碰 assessment_*/wecom_* 体系');
  for (const rpc of PUBLIC_RPCS) assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS public\\.${rpc}\\(`), `回滚缺少 ${rpc}`);
  for (const helper of PRIVATE_HELPERS) assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS crm_pool_private\\.${helper}\\(`), `回滚缺少私有函数 ${helper}`);
  for (const table of TABLES) assert.match(sql, new RegExp(`DROP TABLE IF EXISTS crm_pool_private\\.${table};`), `回滚缺少表 ${table}`);
  assert.match(sql, /DROP SCHEMA IF EXISTS crm_pool_private;/);
  assert.match(sql, /IF EXISTS \(SELECT FROM pg_roles WHERE rolname = 'crm_pool_bff'\)/);
  assert.match(sql, /DROP ROLE crm_pool_bff;/);
  assert.match(raw, /NOTIFY pgrst, 'reload schema';/);
});

test('CRM 公海 PostgREST 适配器安全契约：仅经 /rest/v1/rpc/ 最小权限 RPC，不直连表、不打印令牌', async () => {
  const source = await readFile(adapterPath, 'utf8');
  assert.match(source, /'\/rest\/v1\/rpc\/' \+ rpcName/);
  assert.doesNotMatch(source, /\/rest\/v1\/(?!rpc)/, '适配器不得直连 PostgREST 表端点');
  assert.match(source, /apikey: key, Authorization: 'Bearer ' \+ bearer/);
  assert.match(source, /redirect: 'error'/);
  assert.match(source, /AbortSignal\.timeout\(timeoutMs\)/);
  assert.doesNotMatch(source, /console\.(?:log|error|warn|info)\(/, '适配器不得打印令牌或上游细节');
  assert.doesNotMatch(source, /createUnavailable|process\.env/, '适配器不直接读取进程环境，由 server.mjs 统一装配');
});
