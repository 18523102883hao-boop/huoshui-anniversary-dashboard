import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { sanitizeTvSnapshot } from '../src/tv-core.mjs';
import { createTvMock } from '../src/tv-mock.mjs';

const JAN_MGR = Object.freeze({
  sales: ['70000', '76000', '83000', '90000', '97000'],
  coach: ['77000', '85000', '93000', '100000', '108000']
});
const FEB_MGR = Object.freeze({
  sales: ['54000', '59000', '65000', '70000', '76000'],
  coach: ['62000', '68000', '74000', '80000', '86000']
});

function makeRawTvSnapshot({ today = '2027-01-02', policy = {}, deals = null } = {}) {
  const defaultDeals = [
    { dept: '会籍部', staff_name: '顾问甲', deal_date: '2027-01-01', product: '月卡', card_type: '会籍卡', attribute: '新客', amount: '1000.00', customer_name: '绝密客户' },
    { dept: '泳训部', staff_name: '教练甲', deal_date: '2027-01-01', product: '私教课', card_type: '泳训课', attribute: '老客', amount: '2000.00' }
  ];
  return {
    scope: 'manager',
    today,
    staff: [
      { id: 's1', name: '顾问甲', role: 'sales', active: true, is_test: false, exclude_ranking: false },
      { id: 'c1', name: '教练甲', role: 'coach', active: true, is_test: false, exclude_ranking: false }
    ],
    deals: deals ?? defaultDeals,
    targets: [
      { scope: 'person', staff_id: 's1', target_value: '30000.00' },
      { scope: 'person', staff_id: 'c1', target_value: '35000.00' }
    ],
    logs: [{ staff_name: '顾问甲', log_date: today, metrics: { 资源: 5, 电话: 10, 到访: 2 } }],
    yesterdayLogs: [],
    meta: { synced_at: `${today}T01:00:00Z`, range_start: `${today.slice(0, 7)}-01`, range_end: today, anomalies: { secret: true } },
    policy: {
      workloadMetrics: { sales: ['资源', '电话', '到访'], coach: ['资源', '体验课', '培训班出勤', '私教课', '电话', '场地开发', '明日预约'] },
      ...policy
    },
    tv: { latest_seq: 0, events: [] }
  };
}

test('sanitizeTvSnapshot: 2027-01/02 非对称目标、覆盖旧 tvTarget、单部门、失配与 2028 失败关闭', () => {
  // 1. 即使数据库 tv_snapshot 尚未打补丁仍下发旧 12 月 tvTarget，只要有 2027-01 monthlyTargets 就必须算出非对称目标
  const jan = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2027-01-02',
    policy: {
      targetPeriod: '2027-01',
      monthlyTargets: {
        ...JAN_MGR,
        market: ['7000', '8000', '9000', '9000', '10000'],
        fitness: ['7000', '8000', '9000', '10000', '10000']
      },
      managerMonthlyTargets: { sales: ['64000', '71000', '77000', '84000', '90000'] },
      monthlyTargetsByMonth: { '2027-01': JAN_MGR },
      managerMonthlyTargetsByMonth: { '2027-01': JAN_MGR },
      annualTargets: { sales: ['1', '2', '3', '4', '5'] },
      annualPersonalTargets: { 顾问甲: '99999' },
      tvTarget: {
        deptBaseline: '123100',
        totalBaseline: '246200',
        sprintTier: 140,
        sprintDeptTarget: '172340',
        sprintTotalTarget: '344680',
        tiers: [100, 110, 120, 130, 140]
      }
    }
  }));
  assert.equal(jan.policy.targetPeriod, '2027-01');
  assert.deepEqual(Object.keys(jan.policy.monthlyTargets).sort(), ['coach', 'sales']);
  assert.equal(jan.policy.tvTarget.configured, true);
  assert.equal(jan.policy.tvTarget.period, '2027-01');
  assert.equal(jan.policy.tvTarget.totalBaseline, '147000');
  assert.equal(jan.policy.tvTarget.sprintTotalTarget, '205000');
  assert.equal(jan.policy.tvTarget.deptBaseline, '73500');
  assert.equal(jan.policy.tvTarget.sprintDeptTarget, '102500');
  assert.equal(jan.policy.tvTarget.departments.sales.baseline, '70000');
  assert.equal(jan.policy.tvTarget.departments.sales.sprintTarget, '97000');
  assert.equal(jan.policy.tvTarget.departments.coach.baseline, '77000');
  assert.equal(jan.policy.tvTarget.departments.coach.sprintTarget, '108000');
  assert.equal('managerMonthlyTargets' in jan.policy, false);
  assert.equal('monthlyTargetsByMonth' in jan.policy, false);
  assert.equal('managerMonthlyTargetsByMonth' in jan.policy, false);
  assert.equal('annualTargets' in jan.policy, false);
  assert.equal('annualPersonalTargets' in jan.policy, false);
  assert.equal(JSON.stringify(jan).includes('绝密客户'), false);
  assert.equal(JSON.stringify(jan).includes('anomalies'), false);

  // 2. 2027-02 通过 monthlyTargets 与通过 patched tvTarget.departments 两种路径
  const febFromMonthly = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2027-02-02',
    policy: { targetPeriod: '2027-02', monthlyTargets: FEB_MGR }
  }));
  assert.equal(febFromMonthly.policy.tvTarget.configured, true);
  assert.equal(febFromMonthly.policy.tvTarget.totalBaseline, '116000');
  assert.equal(febFromMonthly.policy.tvTarget.sprintTotalTarget, '162000');
  assert.equal(febFromMonthly.policy.tvTarget.deptBaseline, '58000');
  assert.equal(febFromMonthly.policy.tvTarget.sprintDeptTarget, '81000');

  const febFromPatchedTv = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2027-02-02',
    policy: {
      tvTarget: {
        period: '2027-02',
        configured: true,
        departments: {
          sales: { baseline: '54000', sprintTarget: '76000', tiers: FEB_MGR.sales },
          coach: { baseline: '62000', sprintTarget: '86000', tiers: FEB_MGR.coach }
        }
      }
    }
  }));
  assert.equal(febFromPatchedTv.policy.tvTarget.configured, true);
  assert.equal(febFromPatchedTv.policy.tvTarget.sprintTotalTarget, '162000');
  assert.equal(febFromPatchedTv.policy.tvTarget.departments.sales.sprintTarget, '76000');
  assert.equal(febFromPatchedTv.policy.tvTarget.departments.coach.sprintTarget, '86000');

  // 3. 单部门 2027-01
  const single = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2027-01-02',
    policy: { targetPeriod: '2027-01', monthlyTargets: { sales: JAN_MGR.sales } }
  }));
  assert.equal(single.policy.tvTarget.configured, true);
  assert.equal(single.policy.tvTarget.totalBaseline, '70000');
  assert.equal(single.policy.tvTarget.sprintTotalTarget, '97000');
  assert.equal(single.policy.tvTarget.deptBaseline, '70000');
  assert.equal(single.policy.tvTarget.sprintDeptTarget, '97000');
  assert.deepEqual(Object.keys(single.policy.tvTarget.departments), ['sales']);

  // 4. 跨月失配、缺失、零金额、2028+ 一律失败关闭（绝不回落 12 月）
  for (const raw of [
    makeRawTvSnapshot({
      today: '2027-02-02',
      policy: { targetPeriod: '2027-01', monthlyTargets: JAN_MGR, tvTarget: { period: '2027-02', configured: true, departments: { sales: { baseline: '54000', sprintTarget: '76000' } } } }
    }),
    makeRawTvSnapshot({
      today: '2027-01-02',
      policy: { tvTarget: { deptBaseline: '123100', totalBaseline: '246200', sprintDeptTarget: '172340', sprintTotalTarget: '344680' } }
    }),
    makeRawTvSnapshot({
      today: '2027-01-02',
      policy: { targetPeriod: '2027-01', monthlyTargets: { sales: ['0', '0', '0', '0', '0'] } }
    }),
    makeRawTvSnapshot({
      today: '2028-01-02',
      policy: {}
    })
  ]) {
    const out = sanitizeTvSnapshot(raw);
    assert.equal(out.policy.tvTarget.configured, false);
    assert.equal(out.policy.tvTarget.deptBaseline, null);
    assert.equal(out.policy.tvTarget.totalBaseline, null);
    assert.equal(out.policy.tvTarget.sprintDeptTarget, null);
    assert.equal(out.policy.tvTarget.sprintTotalTarget, null);
    assert.deepEqual(out.policy.tvTarget.departments, {});
  }

  // 5. 2026-12 历史回落
  const dec = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2026-12-16',
    deals: [{ dept: '会籍部', staff_name: '顾问甲', deal_date: '2026-12-16', product: '年卡', card_type: '会籍卡', attribute: '新客', amount: '5000.00' }]
  }));
  assert.equal(dec.policy.targetPeriod, '');
  assert.deepEqual(dec.policy.monthlyTargets, {});
  assert.equal(dec.policy.tvTarget.configured, true);
  assert.equal(dec.policy.tvTarget.period, '2026-12');
  assert.equal(dec.policy.tvTarget.deptBaseline, '123100');
  assert.equal(dec.policy.tvTarget.totalBaseline, '246200');
  assert.equal(dec.policy.tvTarget.sprintDeptTarget, '172340');
  assert.equal(dec.policy.tvTarget.sprintTotalTarget, '344680');
  assert.equal(dec.policy.tvTarget.departments.sales.sprintTarget, '172340');
  assert.equal(dec.policy.tvTarget.departments.coach.sprintTarget, '172340');

  // 6. 非法输入 502
  for (const badPolicy of [
    { targetPeriod: '2026-12' },
    { targetPeriod: '2027-01', monthlyTargets: { sales: ['70000', '76000'] } },
    { targetPeriod: '2027-01', monthlyTargets: { sales: ['-1', '2', '3', '4', '5'] } },
    { tvTarget: { period: 'bad-period' } },
    { tvTarget: { period: '2027-01', departments: { sales: { baseline: 'abc', sprintTarget: '97000' } } } }
  ]) {
    assert.throws(() => sanitizeTvSnapshot(makeRawTvSnapshot({ today: '2027-01-02', policy: badPolicy })), { status: 502 });
  }
});

test('tv-mock: 自定义 2027 snapshotProvider 不被旧 12 月常量覆写', async () => {
  const mock = createTvMock({
    now: () => Date.parse('2027-01-02T05:00:00Z'),
    snapshotProvider: async () => makeRawTvSnapshot({
      today: '2027-01-02',
      policy: { targetPeriod: '2027-01', monthlyTargets: JAN_MGR }
    })
  });
  const snap = await mock.fetchSnapshot({ afterSeq: 0 });
  assert.equal(snap.policy.tvTarget.configured, true);
  assert.equal(snap.policy.tvTarget.sprintTotalTarget, '205000');
  assert.equal(snap.policy.tvTarget.departments.sales.sprintTarget, '97000');
  assert.equal(snap.policy.tvTarget.departments.coach.sprintTarget, '108000');
});

test('tv/index.html 无 2026-12 目标金额硬编码且升级 tv-app 缓存版本号', async () => {
  const html = await readFile(new URL('../tv/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /344,680|172,340|123,100|246,200/);
  assert.match(html, /assets\/tv-app\.js\?v=20270102tv5/);
  assert.match(html, /id="sprintBadge">业绩目标 --</);
  assert.match(html, /id="totalFoot">业绩目标 --</);
});

async function runTvAppScenario(snapshot) {
  const code = await readFile(new URL('../tv/assets/tv-app.js', import.meta.url), 'utf8');
  const elements = new Map();
  const makeEl = (id = '') => {
    const attrs = new Map();
    return {
      id,
      textContent: '',
      innerHTML: '',
      hidden: false,
      style: {},
      className: '',
      classList: {
        add() {},
        remove() {},
        contains: () => false
      },
      firstElementChild: null,
      clientHeight: 200,
      scrollHeight: 100,
      offsetWidth: 100,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      appendChild() {},
      removeChild() {},
      getContext: () => null
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  let pendingFetch = null;
  const doc = {
    title: '',
    hidden: false,
    activeElement: null,
    documentElement: { clientWidth: 1920, clientHeight: 1080, style: {} },
    body: makeEl('body'),
    getElementById: getEl,
    createElement: () => makeEl(),
    querySelectorAll: () => [],
    addEventListener() {}
  };
  const win = {
    location: { pathname: '/assessment/tv/', search: '', replace() {} },
    innerWidth: 1920,
    innerHeight: 1080,
    devicePixelRatio: 1,
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
    getComputedStyle: () => ({ fontSize: '16px' }),
    fetch: () => new Promise((resolve) => {
      pendingFetch = () => resolve({
        status: 200,
        text: async () => JSON.stringify({ success: true, data: snapshot })
      });
    }),
    Audio: class {
      constructor() { this.paused = true; this.readyState = 0; }
      play() { return Promise.resolve(); }
      pause() {}
      load() {}
      removeAttribute() {}
      addEventListener() {}
      removeEventListener() {}
    },
    AbortController: class { abort() {} }
  };
  const sandbox = {
    window: win,
    document: doc,
    navigator: { onLine: true },
    Audio: win.Audio,
    Date, Math, Number, String, Array, Object, JSON, RegExp, Error, Promise,
    isFinite, isNaN, encodeURIComponent, decodeURIComponent, parseFloat,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    console
  };
  vm.runInNewContext(code, sandbox, { filename: 'tv-app.js' });
  assert.ok(pendingFetch, 'tv-app should issue initial snapshot fetch');
  pendingFetch();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return { elements, doc, win };
}

test('tv-app.js DOM 沙箱: 2027-01 / 未打补丁回退 monthlyTargets / 2027-02 / 2027 待配置 / 2026-12', async () => {
  // 1. 2027-01 已打补丁（非对称目标）
  const janSnap = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2027-01-02',
    policy: { targetPeriod: '2027-01', monthlyTargets: JAN_MGR }
  }));
  const janRes = await runTvAppScenario(janSnap);
  assert.equal(janRes.doc.title, '28度活水馆 · 1月实时业绩大屏');
  assert.equal(janRes.elements.get('actName').textContent, '28度活水馆 · 1月实时业绩大屏');
  assert.equal(janRes.elements.get('sprintBadge').textContent, '业绩目标 205,000');
  assert.equal(janRes.elements.get('totalFoot').textContent, '业绩目标 205,000');
  assert.equal(janRes.elements.get('daysLeft').textContent, '30');
  assert.equal(janRes.elements.get('gap').textContent, '202,000');
  assert.equal(janRes.elements.get('dpGapM').textContent, '差 96,000');
  assert.equal(janRes.elements.get('dpGapS').textContent, '差 106,000');
  const janHero = janRes.elements.get('deptHero').innerHTML;
  assert.match(janHero, /业绩目标 97,000/);
  assert.match(janHero, /业绩目标 108,000/);
  assert.match(janHero, /3,200/); // (97000 - 1000) / 30 = 3200
  assert.match(janHero, /3,533/); // Math.round((108000 - 2000) / 30) = 3533
  assert.doesNotMatch(janHero, /344,680|172,340|140%|130%|基线|冲刺|客户 /);

  // 2. 2027-01 模拟未打 SQL 补丁直接下发 legacy tvTarget + monthlyTargets
  const unpatchedJan = makeRawTvSnapshot({
    today: '2027-01-02',
    policy: {
      targetPeriod: '2027-01',
      monthlyTargets: JAN_MGR,
      tvTarget: { deptBaseline: '123100', totalBaseline: '246200', sprintDeptTarget: '172340', sprintTotalTarget: '344680' }
    }
  });
  const unpatchedRes = await runTvAppScenario(unpatchedJan);
  assert.equal(unpatchedRes.elements.get('sprintBadge').textContent, '业绩目标 205,000');
  assert.match(unpatchedRes.elements.get('deptHero').innerHTML, /业绩目标 97,000/);
  assert.match(unpatchedRes.elements.get('deptHero').innerHTML, /业绩目标 108,000/);

  // 3. 2027-02
  const febSnap = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2027-02-02',
    policy: { targetPeriod: '2027-02', monthlyTargets: FEB_MGR }
  }));
  const febRes = await runTvAppScenario(febSnap);
  assert.equal(febRes.doc.title, '28度活水馆 · 2月实时业绩大屏');
  assert.equal(febRes.elements.get('sprintBadge').textContent, '业绩目标 162,000');
  assert.equal(febRes.elements.get('daysLeft').textContent, '27');
  assert.match(febRes.elements.get('deptHero').innerHTML, /业绩目标 76,000/);
  assert.match(febRes.elements.get('deptHero').innerHTML, /业绩目标 86,000/);

  // 4. 2027 待配置（失败关闭，不回落 12 月）
  const missingSnap = sanitizeTvSnapshot(makeRawTvSnapshot({ today: '2027-02-02', policy: {} }));
  const missingRes = await runTvAppScenario(missingSnap);
  assert.equal(missingRes.elements.get('sprintBadge').textContent, '业绩目标 待配置');
  assert.equal(missingRes.elements.get('totalFoot').textContent, '业绩目标 待配置');
  assert.equal(missingRes.elements.get('totalPct').textContent, '--');
  assert.equal(missingRes.elements.get('gap').textContent, '--');
  assert.equal(missingRes.elements.get('dpPctM').textContent, '--');
  assert.equal(missingRes.elements.get('dpPctS').textContent, '--');
  assert.equal(missingRes.elements.get('dpGapM').textContent, '待配置');
  assert.equal(missingRes.elements.get('dpGapS').textContent, '待配置');
  assert.match(missingRes.elements.get('deptHero').innerHTML, /目标待配置/);
  assert.doesNotMatch(missingRes.elements.get('deptHero').innerHTML, /344,680|172,340/);

  // 5. 2026-12 历史回落
  const decSnap = sanitizeTvSnapshot(makeRawTvSnapshot({
    today: '2026-12-16',
    deals: [{ dept: '会籍部', staff_name: '顾问甲', deal_date: '2026-12-16', product: '年卡', card_type: '会籍卡', attribute: '新客', amount: '5000.00' }]
  }));
  const decRes = await runTvAppScenario(decSnap);
  assert.equal(decRes.doc.title, '28度活水馆 · 12月实时业绩大屏');
  assert.equal(decRes.elements.get('sprintBadge').textContent, '业绩目标 344,680');
  assert.equal(decRes.elements.get('daysLeft').textContent, '16');
  assert.match(decRes.elements.get('deptHero').innerHTML, /业绩目标 172,340/);
});

test('SQL 补丁与回滚静态安全及脱敏合规', async () => {
  for (const file of ['20270102_tv_snapshot_targets.sql', '20270102_tv_snapshot_targets_rollback.sql']) {
    const content = await readFile(new URL(`../sql/${file}`, import.meta.url), 'utf8');
    assert.match(content, /^BEGIN;/m, `${file} 必须 BEGIN`);
    assert.match(content, /^COMMIT;/m, `${file} 必须 COMMIT`);
    assert.match(content, /NOTIFY pgrst, 'reload schema'/);
    assert.doesNotMatch(content, /(?:ALTER|UPDATE|DELETE FROM|INSERT INTO)\s+(?:public\.targets|assessment_private\.annual_targets|assessment_private\.target_reader_function_backup)/i);
    assert.doesNotMatch(content, /\/Users\/|\/Volumes\/|43\.161\.\d+\.\d+|1[3-9]\d{9}/);
  }
  const patchSql = await readFile(new URL('../sql/20270102_tv_snapshot_targets.sql', import.meta.url), 'utf8');
  assert.match(patchSql, /f0f369244d9110729dae03570b96df90/);
  assert.match(patchSql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(patchSql, /REVOKE ALL ON TABLE assessment_private\.tv_target_function_backup/);
  assert.match(patchSql, /REVOKE ALL ON FUNCTION assessment_private\.tv_target_policy\(jsonb\)/);
  assert.match(patchSql, /pg_advisory_xact_lock/);
  const rollbackSql = await readFile(new URL('../sql/20270102_tv_snapshot_targets_rollback.sql', import.meta.url), 'utf8');
  assert.match(rollbackSql, /DROP FUNCTION IF EXISTS assessment_private\.tv_target_policy\(jsonb\)/);
  assert.match(rollbackSql, /pg_advisory_xact_lock/);
});
