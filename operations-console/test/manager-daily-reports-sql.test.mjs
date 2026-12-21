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
