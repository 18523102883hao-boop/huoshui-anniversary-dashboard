import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationPath = new URL('../sql/20261222_advisor_bridge_and_task_idempotency.sql', import.meta.url);
const rollbackPath = new URL('../deploy/s4-advisor-rollback.sql', import.meta.url);

test('S4 经营参谋迁移：受限表 + RLS + 最小权限矩阵 + is_green 一致性约束', async () => {
  const sql = await readFile(migrationPath, 'utf8');

  for (const table of ['advisor_briefs', 'advisor_jobs', 'advisor_effect_observations']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS assessment_private\\.${table}`, 'i'), `缺少受限表 ${table}`);
    assert.match(sql, new RegExp(`ALTER TABLE assessment_private\\.${table} ENABLE ROW LEVEL SECURITY;`, 'i'), `${table} 必须启用 RLS`);
  }
  assert.doesNotMatch(sql, /CREATE POLICY|FORCE ROW LEVEL SECURITY/i, '默认不得创建放开策略或强制 RLS');
  assert.match(sql, /CREATE ROLE assessment_advisor_bridge NOLOGIN NOINHERIT/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION\s+public\.assessment_director_advisor_brief_latest\(text\),[\s\S]*?TO assessment_director_reader;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION\s+public\.assessment_advisor_bridge_claim\(text\),[\s\S]*?TO assessment_advisor_bridge;/i);
  assert.match(sql, /UNIQUE \(actor_id, idempotency_key\)/i);
  assert.match(sql, /UNIQUE \(task_id, issued_date\)/i);
  assert.match(sql, /run_key text NOT NULL UNIQUE/i);
  assert.match(sql, /advisor_brief_snapshot_green_consistency/i);
  assert.match(sql, /advisor_jobs.*status IN \('queued', 'leased', 'running', 'succeeded', 'failed', 'timed_out', 'canceled'\)/is);

  // 严禁把参谋/桥表或 RPC 授权给 anon / authenticated / manager / task_ingester
  const grantStatements = sql.match(/GRANT\s+[^;]+;/gi) || [];
  for (const stmt of grantStatements) {
    if (/advisor_|assessment_director_task_mutate/i.test(stmt)) {
      const targetPart = stmt.split(/\bTO\b/i)[1] || '';
      assert.doesNotMatch(targetPart, /\b(anon|authenticated|PUBLIC|assessment_manager_reader|assessment_task_ingester)\b/i, `存在越权 GRANT: ${stmt}`);
      assert.doesNotMatch(stmt, /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\s+ON\s+TABLE/i, `禁止表直读直写授权: ${stmt}`);
    }
  }
  assert.doesNotMatch(sql, /GRANT\s+[^;]*ON TABLE/i);
  // 不触碰既有业绩/电视/报单/体测表与函数体
  assert.doesNotMatch(sql, /ALTER TABLE\s+public\.|DROP TABLE\s+public\.|CREATE TABLE\s+public\./i);
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION public\.assessment_(director_snapshot|manager_snapshot|director_tasks_list|manager_tasks_list|replace_deals|director_manager_reports|sales28_report_deals)/i);

  // 任务确认入草稿幂等：create 分支支持 sourceDedupeKey + ON CONFLICT DO NOTHING + 返回既有 draft
  assert.match(sql, /sourceDedupeKey/);
  assert.match(sql, /ON CONFLICT \(source_dedupe_key\) DO NOTHING/i);
  assert.match(sql, /'deduped', true/i);
  assert.match(sql, /仅草稿支持幂等去重键/);
  // 回写护栏：快照绑定不一致与全绿误导均拒绝
  assert.match(sql, /回写结果绑定的快照与追问不一致/);
  assert.match(sql, /快照未全绿时答复不得宣称全绿/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/i);
});

test('S4 经营参谋回退脚本：完整撤销新增对象并还原任务 mutate 原行为', async () => {
  const sql = await readFile(rollbackPath, 'utf8');
  for (const fn of [
    'assessment_advisor_bridge_put_effect',
    'assessment_advisor_bridge_put_brief',
    'assessment_advisor_bridge_fail',
    'assessment_advisor_bridge_complete',
    'assessment_advisor_bridge_claim',
    'assessment_director_advisor_job_status',
    'assessment_director_advisor_job_submit',
    'assessment_director_advisor_brief_latest'
  ]) {
    assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS public\\.${fn}\\(`), `回退缺少 DROP ${fn}`);
  }
  for (const table of ['advisor_effect_observations', 'advisor_jobs', 'advisor_briefs']) {
    assert.match(sql, new RegExp(`DROP TABLE IF EXISTS assessment_private\\.${table};`), `回退缺少 DROP TABLE ${table}`);
  }
  assert.match(sql, /DROP ROLE assessment_advisor_bridge/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.assessment_director_task_mutate\(p_action text, p_payload jsonb\)/i);
  assert.doesNotMatch(sql, /sourceDedupeKey/, '回退后的原 mutate 不应保留幂等扩展');
});

test('正式 server.mjs 不引用任何模拟参谋模块/测试夹具', async () => {
  const server = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  const upstream = await readFile(new URL('../src/advisor-upstream.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /advisor-mock|tv-mock|mock-data|test\/support/i);
  assert.doesNotMatch(upstream, /advisor-mock|mock-data|test\/support/i);
  assert.match(server, /createAdvisorUpstream/);
  assert.match(server, /ADVISOR_BRIDGE_HMAC_SECRET/);
  assert.match(server, /ADVISOR_BRIDGE_TOKEN/);
});
