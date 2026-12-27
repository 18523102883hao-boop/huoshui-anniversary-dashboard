#!/usr/bin/env node
/**
 * 模块 4 复用核实 · 最小集成探针（仅本机隔离 EspoCRM 10.1.8 / EmployeeBPilot 合成夹具，不连接生产、不接真实客户数据）
 *
 * 目的：验证“接口复用”候选 EspoCRM 10.1.8 的客户（Account/Contact）与跟进（挂在 Account 下的 Task）REST API
 *       经现有 espo-gate（127.0.0.1:18877，需 X-Pilot-Upstream 网关口令）可完成：
 *       App/user 鉴权 → 新建合成客户 → 新建合成联系人 → 创建合成跟进记录 → 回读校验 → 清理删除。
 *
 * 用法（口令不写入仓库/日志/文档，由本机环境变量传入）：
 *   PILOT_STATE=<本机试点状态目录> \
 *   PROBE_ESPO_AUTH='<合成夹具 Basic 账号:口令>' \
 *   node scripts/crm-reuse-probe.mjs
 *
 * 红线：只使用 `POOL-PROBE-` 前缀的合成数据，结束后逐个 DELETE 清理；不打印网关口令、Basic 口令或任何真实数据。
 */
const stateDir = String(process.env.PILOT_STATE || '').trim();
const espoBase = String(process.env.PROBE_ESPO_BASE || 'http://127.0.0.1:18877').replace(/\/+$/, '');
const auth = String(process.env.PROBE_ESPO_AUTH || '').trim();
if (!auth || !auth.includes(':')) {
  console.error('缺少 PROBE_ESPO_AUTH（本机合成夹具 Basic 账号:口令，见 EmployeeBPilot app/server.py，仅本地隔离环境）');
  process.exit(2);
}
if (!stateDir) {
  console.error('缺少 PILOT_STATE（本机试点状态目录，仅本地隔离环境）');
  process.exit(2);
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let gate = '';
try {
  const credentials = JSON.parse(readFileSync(join(stateDir, 'credentials.json'), 'utf8'));
  gate = String(credentials.gate || '');
} catch {
  console.error(`无法读取 ${join(stateDir, 'credentials.json')} 获取合成网关口令`);
  process.exit(2);
}
if (!gate) { console.error('合成网关口令为空'); process.exit(2); }

const basic = 'Basic ' + Buffer.from(auth, 'utf8').toString('base64');
const results = [];
async function call(method, route, body) {
  const started = Date.now();
  const response = await fetch(`${espoBase}/api/v1/${route}`, {
    method,
    headers: {
      Authorization: basic,
      'X-Pilot-Upstream': gate,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, json, ms: Date.now() - started };
}
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 200) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
}

const stamp = Date.now().toString(36);
const created = { taskId: '', contactId: '', accountId: '' };
let assigneeId = '';
try {
  const me = await call('GET', 'App/user');
  assigneeId = me.json?.user?.id || '';
  check('espo_auth_app_user', me.status === 200 && Boolean(assigneeId), `http=${me.status} user=${me.json?.user?.userName || '-'} (${me.ms}ms)`);

  const account = await call('POST', 'Account', {
    name: `POOL-PROBE-${stamp}`,
    description: JSON.stringify({ synthetic: true, source: 'crm-reuse-probe', owner: 'fixture_admin' })
  });
  created.accountId = account.json?.id || '';
  check('espo_create_account', [200, 201].includes(account.status) && Boolean(created.accountId), `http=${account.status} accountId=${created.accountId ? 'created' : 'missing'} (${account.ms}ms)`);

  const contact = await call('POST', 'Contact', {
    lastName: `公海探针客户-${stamp}`,
    accountId: created.accountId,
    description: '合成探针联系人（crm-reuse-probe）'
  });
  created.contactId = contact.json?.id || '';
  check('espo_create_contact', [200, 201].includes(contact.status) && Boolean(created.contactId), `http=${contact.status} contactId=${created.contactId ? 'created' : 'missing'} (${contact.ms}ms)`);

  // 跟进记录用 Account 关联的 Task 保存（与 EmployeeBPilot 现网试点同一数据契约）；EspoCRM 10.1.8 要求 assignedUserId 必填
  const followUp = { kind: 'record', result: 'connected', note: '合成探针：电话已接通，客户愿意了解体验课', next: '2026-12-28 10:00' };
  const task = await call('POST', 'Task', {
    name: 'Pilot record（合成探针）',
    status: 'Completed',
    parentType: 'Account',
    parentId: created.accountId,
    assignedUserId: assigneeId,
    description: JSON.stringify(followUp)
  });
  created.taskId = task.json?.id || '';
  check('espo_create_followup_task', [200, 201].includes(task.status) && Boolean(created.taskId), `http=${task.status} taskId=${created.taskId ? 'created' : 'missing'} (${task.ms}ms)`);

  const taskRead = await call('GET', `Task/${created.taskId}`);
  let parsed = null;
  try { parsed = JSON.parse(taskRead.json?.description || '{}'); } catch { parsed = null; }
  check('espo_read_followup_roundtrip', taskRead.status === 200 && taskRead.json?.parentType === 'Account' && taskRead.json?.parentId === created.accountId && parsed?.kind === 'record' && parsed?.result === 'connected', `http=${taskRead.status} (${taskRead.ms}ms)`);

  const contactRead = await call('GET', `Contact/${created.contactId}`);
  check('espo_contact_linked_to_account', contactRead.status === 200 && contactRead.json?.accountId === created.accountId, `http=${contactRead.status} (${contactRead.ms}ms)`);

  const query = new URLSearchParams({ 'where[0][type]': 'equals', 'where[0][attribute]': 'parentId', 'where[0][value]': created.accountId, maxSize: '10' });
  const list = await call('GET', `Task?${query.toString()}`);
  const listedIds = (list.json?.list || []).map((item) => item.id);
  check('espo_search_followups_by_account', list.status === 200 && listedIds.includes(created.taskId), `http=${list.status} count=${listedIds.length} (${list.ms}ms)`);
} finally {
  for (const [type, id] of [['Task', created.taskId], ['Contact', created.contactId], ['Account', created.accountId]]) {
    if (!id) continue;
    try {
      const removed = await call('DELETE', `${type}/${id}`);
      check(`espo_cleanup_${type.toLowerCase()}`, [200, 204].includes(removed.status), `http=${removed.status} (${removed.ms}ms)`);
    } catch (error) {
      check(`espo_cleanup_${type.toLowerCase()}`, false, error?.message || 'cleanup failed');
    }
  }
}

const failed = results.filter((item) => !item.ok);
console.log(JSON.stringify({ probe: 'espo-crm-10.1.8-synthetic', total: results.length, passed: results.length - failed.length, failed: failed.length }));
process.exit(failed.length ? 1 : 0);
