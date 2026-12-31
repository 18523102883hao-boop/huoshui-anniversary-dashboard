import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CRM_SOURCE_CHANNELS, CRM_TICKET_TYPES, mapCrmPoolRpcError, sanitizeSourceChannel, sanitizeTicketType,
  toOwnedLeadDto, toPoolLeadDto, validateFollowupPayload
} from '../src/crm-pool-core.mjs';
import { createCrmPoolMemoryStore } from '../src/crm-pool-store.mjs';
import { createCrmPoolPostgrestStore } from '../src/crm-pool-postgrest-store.mjs';

const now = '2026-12-31T02:00:00.000Z';
const lead = { id: 'lead', pool_status: 'claimed', owner_id: 'owner', claimed_at: now, updated_at: now };

test('P3 摘要按时间微秒和相同时刻的 ID 降序，最多 120 字，公海 DTO 无摘要', () => {
  const note = '泳'.repeat(119) + '🏊' + '多余';
  const followups = [
    { id: 'a', lead_id: 'lead', created_at: now, note: '较旧' },
    { id: 'z', lead_id: 'lead', created_at: '2026-12-31T02:00:00.000123Z', kind: 'appointment', note },
    { id: 'b', lead_id: 'lead', created_at: '2026-12-31T02:00:00.000123Z', note: '同时间较小 ID' },
    { id: 'zz', lead_id: 'lead', created_at: '2026-12-31T02:00:00.000122Z', note: '同毫秒较旧' }
  ];
  const dto = toOwnedLeadDto(lead, { nowMs: Date.parse(now), followups });
  assert.equal(dto.last_followup_result, 'appointment');
  assert.equal(dto.last_followup_result_label, '预约到店');
  assert.equal(dto.last_followup_kind, 'appointment');
  assert.equal(dto.last_followup_note, '泳'.repeat(119) + '🏊');
  const fromList = toOwnedLeadDto({ ...lead, last_followup_note: note, last_followup_result: 'refused', last_followup_kind: 'followup' });
  assert.equal(fromList.last_followup_result_label, '明确拒联');
  assert.equal(fromList.last_followup_note, dto.last_followup_note);
  assert.ok(Object.keys(toPoolLeadDto(dto)).every((key) => !key.includes('followup')));
});

test('P3 最新版本支持同毫秒两步写入，严格过期冲突，未传版本兼容；摘要只随非公海列表返回', async () => {
  const store = createCrmPoolMemoryStore({ seed: { leads: [lead, { ...lead, id: 'pool', pool_status: 'pool', owner_id: '' }],
    followups: [{ id: 'historic', lead_id: 'pool', kind: 'followup', result: 'connected', note: '历史内部备注', created_at: now }] } });
  const input = { leadId: lead.id, actorId: lead.owner_id, result: 'connected', now };
  const allowed = await store.createFollowup({ ...input, expectedUpdatedAt: '2026-12-31T02:00:00.001Z', note: '有效跟进' });
  await assert.rejects(store.createFollowup({ ...input, expectedUpdatedAt: now }), { code: 'LEAD_VERSION_CONFLICT', status: 409 });
  await assert.rejects(store.createFollowup({ ...input, expectedUpdatedAt: '2026-02-30T01:00:00Z' }), { code: 'INVALID_FOLLOWUP', status: 400 });
  const claimed = (await store.listPage({ status: 'claimed', now })).items[0];
  assert.equal(claimed.last_followup_note, '有效跟进');
  assert.equal(claimed.last_followup_result, 'connected');
  assert.equal(claimed.last_followup_kind, 'followup');
  const appointment = await store.createFollowup({ ...input, kind: 'appointment', expectedUpdatedAt: allowed.lead.updated_at, appointmentAt: now });
  assert.ok(Date.parse(appointment.lead.updated_at) > Date.parse(allowed.lead.updated_at) + 1);
  const latest = (await store.listPage({ status: 'claimed', now })).items[0];
  assert.equal(latest.last_followup_result, 'appointment');
  assert.equal(latest.last_followup_kind, 'appointment');
  await store.createFollowup(input);
  assert.equal((await store.getLeadDetail({ leadId: lead.id, now })).followups_total, 3);
  for (const status of ['pool', 'all']) {
    const pool = (await store.listPage({ status, now })).items.find((item) => item.pool_status === 'pool');
    assert.ok(Object.keys(pool).every((key) => !key.includes('followup')));
  }
});

test('P3 BFF 校验和 PostgREST 适配器携带版本，SQL 冲突映射为 409', async () => {
  assert.equal(validateFollowupPayload({ result: 'connected' }).expectedUpdatedAt, null);
  assert.equal(validateFollowupPayload({ result: 'connected', expectedUpdatedAt: ' ' }).expectedUpdatedAt, null);
  for (const expectedUpdatedAt of [22, '2026-12-31', 'next Thursday', '2026-04-31T02:00:00Z']) {
    assert.throws(() => validateFollowupPayload({ result: 'connected', expectedUpdatedAt }), { code: 'INVALID_FOLLOWUP', status: 400 });
  }
  const received = [];
  const adapter = createCrmPoolPostgrestStore({
    baseUrl: 'https://mock.invalid', apiKey: 'test-key', token: 'test-role',
    fetchImpl: async (_url, init) => {
      received.push(JSON.parse(init.body).p_payload);
      return Response.json({ message: 'CRM_POOL:LEAD_VERSION_CONFLICT' }, { status: 400 });
    }
  });
  await assert.rejects(adapter.createFollowup({ expectedUpdatedAt: 'yesterday' }), { code: 'INVALID_FOLLOWUP' });
  assert.equal(received.length, 0);
  await assert.rejects(adapter.createFollowup({ expectedUpdatedAt: now }), { code: 'LEAD_VERSION_CONFLICT', status: 409 });
  assert.equal(received[0].expectedUpdatedAt, now);
  assert.match(mapCrmPoolRpcError({ message: 'CRM_POOL:LEAD_VERSION_CONFLICT' }).message, /备注内容已保留/);
});

test('P3 所有新增来源和票种受控放行，自由文本统一为其他', () => {
  const sources = ['抖音团购', '美团大众', '小红书', '转介绍'];
  const tickets = ['次卡', '周卡', '月卡', '年卡', '私教课', '泳训课'];
  for (const value of sources) {
    assert.ok(CRM_SOURCE_CHANNELS.includes(value));
    assert.equal(sanitizeSourceChannel(` ${value} `), value);
  }
  for (const value of tickets) {
    assert.ok(CRM_TICKET_TYPES.includes(value));
    assert.equal(sanitizeTicketType(` ${value} `), value);
  }
  assert.equal(sanitizeSourceChannel('自由来源'), '其他');
  assert.equal(sanitizeTicketType('自由票种'), '其他');
});
