// PGLITE_MODULE=<本地 PGlite 模块入口> node test/crm-pool-p3-db.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

if (!process.env.PGLITE_MODULE) throw new Error('请设置 PGLITE_MODULE 指向本地 PGlite 模块入口');
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
const script = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const rpc = async (name, payload) => (await one(`SELECT public.${name}($1::jsonb) AS data`, [JSON.stringify(payload)])).data;
const list = (status) => rpc('crm_pool_list_page', { status });
const followup = (input) => rpc('crm_pool_followup', { leadId: 'claimed', actorId: 'owner', result: 'connected', now: '2026-12-31T03:00:00.000Z', ...input });
const functions = ['public.crm_pool_list_page(jsonb)', 'public.crm_pool_followup(jsonb)',
  'crm_pool_private.sanitize_source(text)', 'crm_pool_private.sanitize_ticket(text)'];
const contracts = () => db.query(`
  SELECT oid::regprocedure::text AS signature, pg_get_functiondef(oid) AS definition, proacl::text AS acl
  FROM pg_proc WHERE oid IN (SELECT to_regprocedure(x) FROM unnest($1::text[]) AS x)
  ORDER BY signature`, [functions]).then((result) => result.rows);
const privileges = () => db.query(`
  SELECT role, signature, has_function_privilege(role, signature, 'EXECUTE') AS allowed
  FROM unnest(ARRAY['anon','authenticated','service_role','crm_pool_bff','unrelated_reader']) AS role
  CROSS JOIN unnest($1::text[]) AS signature ORDER BY role, signature`, [functions]).then((result) => result.rows);

try {
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE authenticator; CREATE ROLE unrelated_reader;');
  await db.exec(await script('../sql/20261226_crm_pool_schema.sql'));
  const rollback = await script('../deploy/crm-pool-p3-rollback.sql');
  const migration = await script('../sql/20261231_crm_pool_p3_enhancements.sql');
  const before = await contracts();
  const acl = await privileges();

  await db.exec(`
    INSERT INTO crm_pool_private.crm_leads (id, phone, phone_masked, name, name_masked, pool_status, owner_id, claimed_at, updated_at)
    VALUES ('claimed', '13900080001', '139****0001', '合成在库', '合**库', 'claimed', 'owner', '2026-12-31 02:00:00Z', '2026-12-31 02:00:00.000999Z'),
           ('pool', '13900080002', '139****0002', '合成公海', '合**海', 'pool', '', NULL, '2026-12-31 02:00:00Z');
    INSERT INTO crm_pool_private.crm_lead_followups (id, lead_id, kind, result, note, actor_id, created_at)
    VALUES ('pool-history', 'pool', 'followup', 'connected', '内部备注', 'owner', '2026-12-31 02:00:00Z'),
           ('other-tie', 'claimed', 'followup', 'no_answer', '同时间旧条目', 'owner', '2026-12-31 02:00:00Z'),
           ('z-tie', 'claimed', 'followup', 'connected', repeat('泳', 119) || '🏊更多', 'owner', '2026-12-31 02:00:00Z');
  `);

  await db.exec(migration);
  await db.exec(migration);
  assert.deepEqual(await privileges(), acl);
  assert.deepEqual((await contracts()).map((item) => item.acl), before.map((item) => item.acl));
  await db.exec('SET ROLE crm_pool_bff');
  await assert.rejects(db.query('SELECT * FROM crm_pool_private.crm_leads'), /permission denied/);
  console.log('PASS 两次 P3 迁移、RPC ACL 与私表最小权限');

  const pool = (await list('pool')).items[0];
  assert.equal(pool.name_masked, '合**海');
  for (const field of ['phone', 'name', 'appointment_note', 'last_followup_at', 'last_followup_note', 'last_followup_result', 'last_followup_kind']) {
    assert.ok(!(field in pool));
    assert.ok(!(field in (await list('all')).items.find((item) => item.id === 'pool')));
  }
  const claimed = (await list('claimed')).items[0];
  assert.equal(claimed.last_followup_note, '泳'.repeat(119) + '🏊');
  assert.equal(claimed.last_followup_result, 'connected');
  assert.equal(claimed.last_followup_kind, 'followup');
  console.log('PASS 公海字段隔离、在库持久摘要、同时间 ID 排序与 120 字截断');

  const initial = await followup({ id: 'version-matched', expectedUpdatedAt: '2026-12-31T02:00:00.000999Z' });
  await assert.rejects(followup({ id: 'stale', expectedUpdatedAt: '2026-12-31T02:00:00.000999Z' }), /LEAD_VERSION_CONFLICT/);
  await assert.rejects(followup({ id: 'invalid', expectedUpdatedAt: 'invalid' }), /invalid input syntax.*timestamp/);
  const tolerant = await followup({ id: 'tolerant', expectedUpdatedAt: '2026-12-31T02:59:59.999Z' });
  assert.ok(Date.parse(tolerant.lead.updated_at) - Date.parse(initial.lead.updated_at) > 1);
  await assert.rejects(followup({ id: 'same-tick-stale', expectedUpdatedAt: initial.lead.updated_at }), /LEAD_VERSION_CONFLICT/);
  const appt = await followup({ id: 'appointment', kind: 'appointment', appointmentAt: '2027-01-01T02:00:00Z', expectedUpdatedAt: tolerant.lead.updated_at });
  const summary = (await list('claimed')).items[0];
  assert.equal(summary.last_followup_result, 'appointment');
  assert.equal(summary.last_followup_kind, 'appointment');
  assert.ok(Date.parse(appt.lead.updated_at) > Date.parse(tolerant.lead.updated_at));
  await followup({ id: 'legacy' });
  await followup({ id: 'blank-version', expectedUpdatedAt: ' ' });
  await db.exec('RESET ROLE');
  assert.equal((await one("SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_followups WHERE id IN ('stale', 'invalid', 'same-tick-stale')")).n, 0);
  console.log('PASS 精确版本、1ms 容差、同刻度冲突、后续预约、非法与旧客户端兼容');

  const newSources = ['抖音团购', '美团大众', '小红书', '转介绍'];
  const newTickets = ['次卡', '周卡', '月卡', '年卡', '私教课', '泳训课'];
  const enums = async (source, ticket) => await one('SELECT crm_pool_private.sanitize_source($1) AS source, crm_pool_private.sanitize_ticket($2) AS ticket', [source, ticket]);
  for (const [index, ticket] of newTickets.entries()) {
    const source = newSources[index % newSources.length];
    assert.deepEqual(await enums(source, ticket), { source, ticket });
    await db.query("UPDATE crm_pool_private.crm_leads SET source_channel=$1, ticket_types=$2::jsonb WHERE id='pool'", [source, JSON.stringify(newTickets)]);
    await db.query(`INSERT INTO crm_pool_private.crm_lead_orders
      (id, lead_id, phone, order_no, dedupe_key, ticket_type, source)
      VALUES ($1, 'pool', '13900080002', $1, $1, $2, $3)`, [`synthetic-${index}`, ticket, source]);
  }
  assert.deepEqual(await enums('自由来源', '自由票种'), { source: '其他', ticket: '其他' });
  await assert.rejects(db.exec("UPDATE crm_pool_private.crm_leads SET source_channel='自由来源' WHERE id='pool'"), /crm_leads_source_enum_check/);
  await assert.rejects(db.exec("UPDATE crm_pool_private.crm_lead_orders SET ticket_type='自由票种'"), /crm_lead_orders_ticket_enum_check/);
  console.log('PASS 新枚举的清洗与表 CHECK、自定义文本回退或拒绝');

  await assert.rejects(db.exec(rollback), /violated by some row/);
  await db.exec('ROLLBACK');
  assert.deepEqual(await enums('转介绍', '次卡'), { source: '转介绍', ticket: '次卡' });
  assert.equal((await one('SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_orders')).n, newTickets.length);
  // 仅本合成库，将测试写入的新枚举显式改回旧值，验证维护预案。
  await db.exec(`
    UPDATE crm_pool_private.crm_leads SET source_channel='其他', ticket_types='["其他"]'::jsonb WHERE id='pool';
    UPDATE crm_pool_private.crm_lead_orders SET ticket_type='其他', source='其他';
  `);
  await db.exec(rollback);
  await db.exec(rollback);
  assert.deepEqual(await contracts(), before);
  assert.deepEqual(await privileges(), acl);
  assert.deepEqual(await enums('转介绍', '次卡'), { source: '其他', ticket: '其他' });
  await assert.rejects(db.exec("UPDATE crm_pool_private.crm_lead_orders SET ticket_type='次卡'"), /crm_lead_orders_ticket_enum_check/);
  assert.equal((await one('SELECT count(*)::int AS n FROM crm_pool_private.crm_lead_orders')).n, newTickets.length);
  console.log('PASS 回滚兼容性保护、旧函数逐一定义匹配、旧 ACL/CHECK 恢复与订单行保留');
} finally {
  await db.close();
}
