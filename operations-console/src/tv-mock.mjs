import { randomUUID } from 'node:crypto';
import { StoreError } from './store-utils.mjs';
import { sanitizeTvSnapshot, TV_MANAGER_TARGET } from './tv-core.mjs';

/**
 * 默认经理口径本地合成数据（仅用于无 upstream 的本地演示与自动化测试）。
 * 绝不包含任何客户姓名或手机号，且严守经理 123,100 / 246,200 口径。
 */
function defaultManagerSeed() {
  return {
    scope: 'manager',
    today: '2026-12-16',
    staff: [
      { id: 'mgr-coach-1', name: '冯迪', role: 'coach', active: true, is_test: false, exclude_ranking: false },
      { id: 'mgr-coach-2', name: '周明', role: 'coach', active: true, is_test: false, exclude_ranking: false },
      { id: 'mgr-sales-1', name: '傅岩珂', role: 'sales', active: true, is_test: false, exclude_ranking: false },
      { id: 'mgr-sales-2', name: '林悦', role: 'sales', active: true, is_test: false, exclude_ranking: false }
    ],
    deals: [
      { dept: '泳训部', staff_name: '冯迪', deal_date: '2026-12-15', product: '少儿泳训私教 20 节', card_type: '泳训课', attribute: '新客', amount: '9200.20' },
      { dept: '泳训部', staff_name: '周明', deal_date: '2026-12-16', product: '寒假提高班', card_type: '泳训课', attribute: '老客', amount: '6800.00' },
      { dept: '会籍部', staff_name: '傅岩珂', deal_date: '2026-12-16', product: '家庭年卡', card_type: '会籍卡', attribute: '新客', amount: '8300.70' },
      { dept: '会籍部', staff_name: '林悦', deal_date: '2026-12-16', product: '季度畅游卡', card_type: '会籍卡', attribute: '老客', amount: '3980.00' },
      { dept: '定金', staff_name: '傅岩珂', deal_date: '2026-12-16', product: '年卡定金', card_type: '定金', attribute: '新客', amount: '1000.00' }
    ],
    targets: [
      { scope: 'person', staff_id: 'mgr-coach-1', target_value: '40000.00' },
      { scope: 'person', staff_id: 'mgr-coach-2', target_value: '35000.00' },
      { scope: 'person', staff_id: 'mgr-sales-1', target_value: '45000.00' },
      { scope: 'person', staff_id: 'mgr-sales-2', target_value: '35000.00' }
    ],
    logs: [
      {
        staff_name: '冯迪',
        log_date: '2026-12-16',
        metrics: { 资源: 12, 体验课: 5, 培训班出勤: 18, 私教课: 9, 电话: 24, 场地开发: 3, 明日预约: 6 }
      },
      {
        staff_name: '周明',
        log_date: '2026-12-16',
        metrics: { 资源: 8, 体验课: 4, 培训班出勤: 14, 私教课: 7, 电话: 18, 场地开发: 2, 明日预约: 5 }
      },
      {
        staff_name: '傅岩珂',
        log_date: '2026-12-16',
        metrics: { 资源: 15, 电话: 38, 到访: 7 }
      },
      {
        staff_name: '林悦',
        log_date: '2026-12-16',
        metrics: { 资源: 11, 电话: 29, 到访: 5 }
      }
    ],
    yesterdayLogs: [{ staff_name: '冯迪' }, { staff_name: '傅岩珂' }],
    meta: {
      synced_at: '2026-12-16T13:00:00+08:00',
      range_start: '2026-12-01',
      range_end: '2026-12-16'
    },
    policy: {
      tvTarget: TV_MANAGER_TARGET,
      workloadMetrics: {
        coach: ['资源', '体验课', '培训班出勤', '私教课', '电话', '场地开发', '明日预约'],
        sales: ['资源', '电话', '到访']
      }
    }
  };
}

/**
 * 内存版电视大屏上游模拟（完整镜像 deploy/tv-upstream.sql 的 5 个 RPC 语义）。
 */
export function createTvMock({ snapshotProvider = defaultManagerSeed, now = () => Date.now(), overlay = (snapshot) => snapshot } = {}) {
  const devices = new Map();
  const events = [];
  let seqCounter = 0;

  function toDeviceView(row) {
    const currentMs = now();
    const expiresMs = row.pair_expires_at ? Date.parse(row.pair_expires_at) : 0;
    let status = 'pending';
    if (row.revoked_at) status = 'revoked';
    else if (row.paired_at) status = 'paired';
    else if (expiresMs && expiresMs <= currentMs) status = 'expired';
    return {
      id: row.id,
      label: row.label,
      paired_at: row.paired_at,
      pair_expires_at: row.pair_expires_at,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at,
      revoked_at: row.revoked_at,
      status
    };
  }

  async function manageDevices(action, payload = {}) {
    if (action === 'list') {
      const list = [...devices.values()]
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .map(toDeviceView);
      return { devices: list };
    }
    if (action === 'create') {
      const id = randomUUID();
      const createdAt = new Date(now()).toISOString();
      const row = {
        id,
        label: String(payload.label || ''),
        token_hash: null,
        pair_code_hash: String(payload.pair_code_hash || ''),
        pair_expires_at: String(payload.pair_expires_at || ''),
        paired_at: null,
        created_by: String(payload.created_by || ''),
        created_at: createdAt,
        last_seen_at: null,
        revoked_at: null,
        revoked_by: null
      };
      devices.set(id, row);
      return { device: toDeviceView(row) };
    }
    if (action === 'revoke') {
      const row = devices.get(String(payload.id || ''));
      if (!row) throw new StoreError('NOT_FOUND', '未找到对应的电视设备', 404);
      if (!row.revoked_at) {
        row.revoked_at = new Date(now()).toISOString();
        row.revoked_by = String(payload.revoked_by || '');
      }
      row.pair_code_hash = null;
      return { device: toDeviceView(row) };
    }
    throw new StoreError('INVALID_INPUT', '无效的设备操作', 400);
  }

  async function redeemPair({ pairCodeHash, newTokenHash }) {
    const currentMs = now();
    let matched = null;
    for (const row of devices.values()) {
      if (
        row.pair_code_hash === pairCodeHash &&
        !row.revoked_at &&
        !row.paired_at &&
        Date.parse(row.pair_expires_at) > currentMs
      ) {
        matched = row;
        break;
      }
    }
    if (!matched) {
      throw new StoreError('INVALID_PAIR_CODE', '配对码无效、已使用或已过期，请重新生成', 401);
    }
    const ts = new Date(currentMs).toISOString();
    matched.token_hash = newTokenHash;
    matched.paired_at = ts;
    matched.last_seen_at = ts;
    matched.pair_code_hash = null;
    return { id: matched.id, label: matched.label, paired_at: matched.paired_at };
  }

  async function verifyDevice({ tokenHash }) {
    const currentMs = now();
    let matched = null;
    for (const row of devices.values()) {
      if (row.token_hash === tokenHash && !row.revoked_at && row.paired_at) {
        matched = row;
        break;
      }
    }
    if (!matched) return { valid: false };
    const lastMs = matched.last_seen_at ? Date.parse(matched.last_seen_at) : 0;
    if (!lastMs || currentMs - lastMs >= 60_000) {
      matched.last_seen_at = new Date(currentMs).toISOString();
    }
    return { valid: true, id: matched.id, label: matched.label, last_seen_at: matched.last_seen_at };
  }

  function appendEvent(payload, isTest) {
    const seq = ++seqCounter;
    const event = {
      seq,
      event_id: randomUUID(),
      source: isTest ? 'test' : 'realtime',
      is_test: isTest,
      dept: String(payload.dept),
      staff_name: String(payload.staff_name),
      product_name: String(payload.product_name),
      category: String(payload.category),
      deal_type: String(payload.deal_type || 'new'),
      attribute: isTest ? '测试单' : payload.attribute,
      amount: Number(payload.amount).toFixed(2),
      media_type: payload.media_type ?? null,
      media_url: payload.media_url ?? null,
      created_by: String(payload.created_by || 'console'),
      created_at: new Date(now()).toISOString()
    };
    events.push(event);
    return { seq: event.seq, event_id: event.event_id, created_at: event.created_at };
  }

  async function fetchSnapshot({ afterSeq = 0, initial = false, since = null } = {}) {
    const base = overlay(await snapshotProvider({ scope: 'manager', view: 'month', range: 'month' }));
    const after = Math.max(0, Number(afterSeq) || 0);
    const currentMs = now();
    const floorMs = currentMs - 5 * 60 * 1000;
    let sinceMs = floorMs;
    if (initial && typeof since === 'string' && since) {
      const parsed = Date.parse(since);
      if (Number.isFinite(parsed) && parsed <= currentMs && parsed >= floorMs) sinceMs = parsed;
    }
    const recentEvents = events.filter((item) => {
      if (item.seq <= after || item.revoked) return false;
      if (!initial) return true;
      const created = Date.parse(item.created_at);
      return Number.isFinite(created) && created >= sinceMs;
    }).slice(0, 20);
    const meta = base.meta
      ? {
        synced_at: base.meta.synced_at || '',
        range_start: base.meta.range_start || '',
        range_end: base.meta.range_end || ''
      }
      : null;
    const basePolicy = base.policy && typeof base.policy === 'object' ? base.policy : {};
    const keepProvidedPolicy = Boolean(
      basePolicy.tvTarget ||
      basePolicy.monthlyTargets ||
      String(base.today || '') >= '2027-01-01'
    );
    return sanitizeTvSnapshot({
      ...base,
      scope: 'manager',
      meta,
      policy: keepProvidedPolicy
        ? basePolicy
        : {
          ...basePolicy,
          tvTarget: TV_MANAGER_TARGET
        },
      tv: {
        latest_seq: seqCounter,
        events: recentEvents,
        ...(events.some((item) => item.revoked) ? { revoked_event_ids: events.filter((item) => item.revoked).slice(-200).map((item) => item.event_id) } : {})
      }
    });
  }

  return {
    manageDevices, redeemPair, verifyDevice, fetchSnapshot,
    emitTestEvent: (payload) => appendEvent(payload, true),
    emitReport: appendEvent,
    revokeReport(seq) {
      const event = events.find((item) => item.seq === seq);
      if (event) event.revoked = true;
    }
  };
}
