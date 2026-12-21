import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

test('sync least-privilege SQL: ingester-only RPCs, no anon revoke yet, idempotent transaction', async () => {
  const sql = await readFile(new URL('sql/20261223_sync_least_privilege.sql', root), 'utf8');
  assert.match(sql, /^BEGIN;/m);
  assert.match(sql, /^COMMIT;/m);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.assessment_sync_staff_roster\(\)/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.assessment_sync_facts_tables\(p_from date, p_to date\)/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.assessment_sync_workload_upsert\(p_records jsonb\)/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.assessment_sync_facts_tables\(date, date\) TO assessment_task_ingester, service_role;/);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  // 本迁移不得提前收回 anon（必须先迁移脚本并实际同步对账）
  assert.doesNotMatch(sql, /DROP POLICY/i);
  assert.doesNotMatch(sql, /REVOKE[^;]*FROM[^;]*\banon\b[^;]*;[\s\S]*public\.staff/i);
});

test('anon revoke SQL: precise 8-table + dependent view + storage policy revoke with verification', async () => {
  const sql = await readFile(new URL('sql/20261224_revoke_anon_public_reads.sql', root), 'utf8');
  assert.match(sql, /^BEGIN;/m);
  assert.match(sql, /^COMMIT;/m);
  for (const table of ['deals', 'staff', 'products', 'targets', 'worklogs', 'settings', 'wecom_deals', 'wecom_sync_meta']) {
    assert.match(sql, new RegExp(`public\\.${table}`), `缺少目标表 public.${table}`);
  }
  assert.match(sql, /DROP POLICY %I ON %I\.%I/);
  assert.match(sql, /deal_media_anon_insert/);
  assert.match(sql, /deal_media_anon_select/);
  assert.match(sql, /to_regprocedure\('public\.assessment_sync_facts_tables\(date,date\)'\) IS NULL/);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
});

test('advisor bridge lease TTL covers real responder latency', async () => {
  const sql = await readFile(new URL('sql/20261222_advisor_bridge_and_task_idempotency.sql', root), 'utf8');
  assert.match(sql, /lease_until = now\(\) \+ interval '150 seconds'/);
  const core = await readFile(new URL('src/advisor-core.mjs', root), 'utf8');
  assert.match(core, /leaseTtlMs: 150 \* 1000/);
});
