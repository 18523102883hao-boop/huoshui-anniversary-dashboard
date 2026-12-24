import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationPath = new URL('../sql/20261221_manager_daily_reports.sql', import.meta.url);

test('manager_daily_reports 迁移具备 RLS、唯一键与最小权限契约', async () => {
  const sql = await readFile(migrationPath, 'utf8');

  assert.match(sql, /CREATE TABLE IF NOT EXISTS assessment_private\.manager_daily_reports/i);
  assert.match(sql, /UNIQUE\s*\(\s*manager_wecom_id\s*,\s*report_date\s*\)/i);
  assert.match(sql, /ALTER TABLE assessment_private\.manager_daily_reports ENABLE ROW LEVEL SECURITY;/i);
  assert.doesNotMatch(sql, /FORCE ROW LEVEL SECURITY/i);

  // 必需字段完整
  for (const column of [
    'manager_wecom_id', 'manager_name', 'dept', 'report_date',
    'self_daily_sales', 'self_mtd_sales', 'self_monthly_target',
    'today_work', 'tomorrow_plan', 'work_types',
    'estimated_hours', 'item_count', 'saturation',
    'raw_record', 'synced_at', 'created_at', 'updated_at'
  ]) {
    assert.match(sql, new RegExp(`\\b${column}\\b`), `缺少字段 ${column}`);
  }

  // dept 仅校验非空与长度（1..64），不枚举部门，市场部可直接写入，无需新增迁移
  assert.match(sql, /dept text NOT NULL CHECK \(length\(btrim\(dept\)\) BETWEEN 1 AND 64\)/i);
  assert.doesNotMatch(sql, /dept[^\n]*\bIN\s*\(\s*'泳训部'/i);

  // 两个最小权限 SECURITY DEFINER RPC 与权限矩阵
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.assessment_upsert_manager_daily_reports\(p_rows jsonb\)/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.assessment_director_manager_reports\(/i);
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path = pg_catalog/i);
  assert.match(sql, /REVOKE ALL ON TABLE assessment_private\.manager_daily_reports/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION/i);

  // 绝不得向 anon / authenticated / assessment_manager_reader 授权该表或两个 RPC
  const grantStatements = sql.match(/GRANT\s+[^;]+;/gi) || [];
  for (const stmt of grantStatements) {
    if (/manager_daily_reports|assessment_upsert_manager_daily_reports|assessment_director_manager_reports/i.test(stmt)) {
      const targetPart = stmt.split(/\bTO\b/i)[1] || '';
      assert.doesNotMatch(targetPart, /\b(anon|authenticated|assessment_manager_reader|PUBLIC)\b/i, `存在越权 GRANT: ${stmt}`);
    }
  }

  // 不修改既有业务表或现有 RPC
  assert.doesNotMatch(sql, /ALTER TABLE\s+public\.(wecom_deals|worklogs|staff|targets|settings|deals)/i);
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION public\.assessment_(director_snapshot|manager_snapshot|director_tasks_list|replace_deals)/i);
});

test('sales28_local_automation_grants 迁移符合最小权限与只读脱敏契约', async () => {
  const grantsPath = new URL('../sql/20261221_sales28_local_automation_grants.sql', import.meta.url);
  const sql = await readFile(grantsPath, 'utf8');

  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.assessment_sales28_report_deals\(/i);
  assert.match(sql, /\bSTABLE\b/i);
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path = pg_catalog/i);
  assert.match(sql, /\(p_to - p_from\)\s*>\s*62/i);
  assert.match(sql, /coalesce\(r\.is_test, false\) = false/i);
  assert.match(sql, /r\.revoked_at IS NULL/i);
  assert.match(sql, /'is_reconciled',\s*\(rd\.day IS NOT NULL\)/i);

  // 绝不得在返回字段中暴露 actor_id 或原始 input
  const fnMatch = sql.match(/jsonb_build_object\([\s\S]*?\)\s*ORDER BY/i);
  assert.ok(fnMatch, '未找到 jsonb_build_object 输出结构');
  assert.doesNotMatch(fnMatch[0], /'actor_id'|'input'|\br\.actor_id\b|\br\.input\b/i);

  // 精确授权核查
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_sales28_report_deals\(date, date\)\s+TO assessment_director_reader, assessment_task_ingester, service_role;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_upsert_manager_daily_reports\(jsonb\) TO assessment_task_ingester;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_director_manager_reports\(date, date\) TO assessment_task_ingester;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_director_tasks_list\(\) TO assessment_task_ingester;/i);

  // 严禁授予 mutate/report/bridge/tv 管理权或表直读权
  const grantStatements = sql.match(/GRANT\s+[^;]+;/gi) || [];
  for (const stmt of grantStatements) {
    assert.doesNotMatch(stmt, /\b(assessment_director_task_mutate|assessment_report|assessment_report_bridge|assessment_tv_manage_devices)\b/i, `禁止授权 RPC: ${stmt}`);
    assert.doesNotMatch(stmt, /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\s+ON\s+TABLE/i, `禁止表直读/直写授权: ${stmt}`);
    const targetPart = stmt.split(/\bTO\b/i)[1] || '';
    assert.doesNotMatch(targetPart, /\b(anon|authenticated|assessment_manager_reader|PUBLIC)\b/i, `存在越权 GRANT: ${stmt}`);
  }

  // 不修改既有表结构或既有 RPC 函数体
  assert.doesNotMatch(sql, /\b(ALTER TABLE|DROP TABLE|CREATE TABLE)\b/i);
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION public\.assessment_(?!sales28_report_deals)/i);
});
