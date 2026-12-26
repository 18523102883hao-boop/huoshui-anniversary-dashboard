import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { TV_PUBLIC_ASSETS, parseTvPublicAsset } from '../../operations-console/src/tv-static.mjs';
import { TV_MANAGER_TARGET } from '../../operations-console/src/tv-core.mjs';
import { ROOT } from './helpers.mjs';

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const TV_APP_PATH = 'operations-console/tv/assets/tv-app.js';
const TV_APP = read(TV_APP_PATH);
const TV_INDEX = read('operations-console/tv/index.html');
const DUAL_SKIN = read('operations-console/tv/assets/dual-skin.js');

/**
 * 历史事故回归 2：电视喜报发声与固定版本护栏。
 * 事故背景：喜报被静音/被自动播放策略误吞且无提示；电视皮肤与构建版本标识漂移导致线上播旧页或丢锁版布局。
 */

test('锁版契约：固定新版皮肤、固定构建/资产版本、固定目标与音视频白名单不丢失', () => {
  // 固定新版布局：不再 15 分钟轮换皮肤、不再出现换肤按钮
  assert.match(DUAL_SKIN, /getSkin:\s*function \(\) \{ return 'modern'; \}/, '电视必须固定 modern 布局');
  assert.match(DUAL_SKIN, /data-skin', 'modern'/, '电视皮肤标记必须为 modern');
  assert.doesNotMatch(DUAL_SKIN, /ROTATION_MS|skinToggle|'legacy'|15 \* 60/, '不得恢复自动轮换/经典皮肤分支');
  assert.match(TV_INDEX, /<link id="modernTheme" rel="stylesheet" href="assets\/modern-theme\.css\?v=20261219tv4">/, 'modern 主题样式版本必须固定');
  assert.doesNotMatch(TV_INDEX, /skinToggle/, '页面不得出现换肤按钮');
  assert.match(TV_INDEX, /<script src="assets\/tv-app\.js\?v=20261219tv4"><\/script>/, 'tv-app 资产版本必须固定为 20261219tv4');
  assert.match(TV_INDEX, /<script src="assets\/dual-skin\.js\?v=20261225tv-modern1"><\/script>/, 'dual-skin 资产版本必须固定');
  assert.match(TV_APP, /var BUILD_VER = '20261219tv4';/, 'tv-app BUILD_VER 必须固定');
  assert.match(TV_APP, /\?v=20261219tv1'/, '喜报音频缓存版本标识必须保留');

  // 固定目标：344,680 / 每部门 172,340，隐藏档位名称与百分比文案
  assert.equal(TV_MANAGER_TARGET.sprintTotalTarget, '344680');
  assert.equal(TV_MANAGER_TARGET.sprintDeptTarget, '172340');
  assert.match(TV_APP, /sprintTotalTarget:\s*344680/, 'tv-app 默认总目标必须为 344,680');
  assert.match(TV_APP, /sprintDeptTarget:\s*172340/, 'tv-app 默认部门目标必须为 172,340');
  assert.match(TV_INDEX, /业绩目标 344,680/, '大屏静态目标文案必须为 344,680');
  assert.doesNotMatch(TV_INDEX, /140%|档位/, '大屏不得展示档位名称或百分比档位标签');
  assert.doesNotMatch(TV_APP, /['"][^'"]*140%/, '大屏脚本不得输出 140% 档位文案');

  // 音频与占位图：BGM_LIST 每首都在白名单且文件真实存在
  const bgmFiles = [...TV_APP.matchAll(/file:\s*'(assets\/bgm-\d+\.mp3)'/g)].map((m) => m[1]);
  assert.equal(bgmFiles.length, 8, '喜报音效池必须保留 8 首');
  for (const file of bgmFiles) {
    assert.ok(TV_PUBLIC_ASSETS.has(file), `BGM 必须在 TV 资产白名单: ${file}`);
    assert.equal(parseTvPublicAsset('/tv/' + file), file);
    assert.ok(existsSync(join(ROOT, 'operations-console/tv', file)), `BGM 文件必须存在: ${file}`);
  }
  const phFiles = [...TV_APP.matchAll(/file:\s*'(assets\/ph-\d+\.jpg)'/g)].map((m) => m[1]);
  assert.equal(phFiles.length, 3, '占位海报必须保留 3 张');
  for (const file of phFiles) {
    assert.ok(TV_PUBLIC_ASSETS.has(file), `占位海报必须在白名单: ${file}`);
    assert.ok(existsSync(join(ROOT, 'operations-console/tv', file)), `占位海报必须存在: ${file}`);
  }
});

test('发声语义静态约束：只走喜报音效、显式取消静音、拦截与失败分别给出可操作提示', () => {
  const playCalls = TV_APP.match(/\.play\(\)/g) || [];
  assert.equal(playCalls.length, 1, '只允许喜报音效一处 play()，平时不得常驻播放背景乐');
  assert.match(TV_APP, /audio\.muted = false;/, '播放前必须显式取消静音');
  assert.doesNotMatch(TV_APP, /audio\.muted = true/, '不得存在把喜报音效改成静音的代码');
  assert.match(TV_APP, /audio\.volume = item\.grand \? 0\.85 : 0\.72;/, '真实/测试喜报必须设置可听音量');
  assert.match(TV_APP, /audioBlocked \? '按确定键或点击启用本次喜报音效' : '音频加载失败，本次静音'/, '自动播放拦截与加载失败必须有清晰区分的提示');
  assert.match(TV_APP, /function unlockAudioFromGesture\(\) \{[\s\S]{0,180}startCelebrationTrack\(activeCelebration\)/, '被拦截后按键/点击必须能补播当前喜报');
  assert.match(TV_APP, /function triggerLocalTestCelebration\(\) \{[\s\S]{0,260}source: 'test',[\s\S]{0,120}is_test: true/, '测试喜报必须标记为测试单且不计入统计');
  assert.match(TV_APP, /function drainCelebrationQueue\(\)[\s\S]{0,700}popDeal\(next, finishOnce\)/, '真实与测试事件必须走同一喜报队列');
  assert.match(TV_APP, /function popDeal\(evt, onDone\)[\s\S]{0,4000}startCelebrationTrack\(item\);/, '喜报弹出必须启动发声');
});

/* ------------------------------ VM 行为测试 ------------------------------ */

const PARENT_SNAPSHOT_TARGET = 344680;

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const n of names) for (const part of String(n).split(/\s+/)) if (part) this.set.add(part); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = new FakeClassList();
    this.attributes = {};
    this.children = [];
    this.firstElementChild = null;
    this.parentNode = null;
    this.hidden = false;
    this.className = '';
    this.offsetWidth = 100;
    this.clientHeight = 100;
    this.scrollHeight = 100;
    this.listeners = new Map();
    this._innerHTML = '';
    this._textContent = '';
    this._selectorCache = new Map();
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) { this._innerHTML = String(value); }
  get textContent() { return this._textContent; }
  set textContent(value) { this._textContent = String(value); }
  getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null; }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  removeAttribute(key) { delete this.attributes[key]; }
  appendChild(child) { this.children.push(child); if (!this.firstElementChild) this.firstElementChild = child; child.parentNode = this; return child; }
  insertBefore(child) { this.children.unshift(child); this.firstElementChild = child; child.parentNode = this; return child; }
  removeChild(child) { const index = this.children.indexOf(child); if (index >= 0) this.children.splice(index, 1); if (this.firstElementChild === child) this.firstElementChild = this.children[0] || null; return child; }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener() {}
  dispatch(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) fn(event);
  }
  querySelector(selector) {
    if (!this._selectorCache.has(selector)) this._selectorCache.set(selector, new FakeElement('div'));
    return this._selectorCache.get(selector);
  }
  querySelectorAll() { return []; }
  getContext() { return null; }
  focus() {}
}

function createTvHarness({ events = [], deals = [], audioModes = [] } = {}) {
  const timers = new Map();
  let timerSeq = 1;
  const fakeSetTimeout = (fn, ms) => { const id = timerSeq++; timers.set(id, { fn, ms }); return id; };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const fakeSetInterval = (fn, ms) => { const id = timerSeq++; timers.set(id, { fn, ms, interval: true }); return id; };
  const fakeClearInterval = (id) => { timers.delete(id); };

  const elements = new Map();
  const elementFor = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
    return elements.get(id);
  };
  const audioLog = [];
  const modes = audioModes.slice();
  const audioInstances = [];
  class FakeAudio {
    constructor() {
      this.muted = true; // 故意以「静音」初值检测 tv-app 是否显式取消静音
      this.volume = 1;
      this.paused = true;
      this.readyState = 0;
      this.loop = false;
      this.src = '';
      this.preload = '';
      this.playCalls = [];
      audioInstances.push(this);
    }
    play() {
      const call = { muted: this.muted, volume: this.volume, src: this.src };
      this.playCalls.push(call);
      audioLog.push(call);
      const mode = modes.length ? modes.shift() : 'ok';
      if (mode === 'blocked') return Promise.reject(Object.assign(new Error('play blocked by autoplay policy'), { name: 'NotAllowedError' }));
      if (mode === 'error') return Promise.reject(Object.assign(new Error('unsupported media'), { name: 'NotSupportedError' }));
      this.paused = false;
      return Promise.resolve().then(() => { if (typeof this.onplaying === 'function') this.onplaying(); });
    }
    pause() { this.paused = true; }
    load() {}
    removeAttribute(name) { if (name === 'src') this.src = ''; }
    addEventListener() {}
    removeEventListener() {}
  }

  const today = '2026-12-26';
  const snapshot = {
    success: true,
    data: {
      today,
      policy: {
        tvTarget: {
          deptBaseline: 123100, totalBaseline: 246200, sprintTier: 140,
          sprintDeptTarget: 172340, sprintTotalTarget: PARENT_SNAPSHOT_TARGET, tiers: [100, 110, 120, 130, 140]
        },
        workloadMetrics: null, reportLive: false, reportPending: false
      },
      deals,
      staff: [{ name: '示例销售', role: 'sales' }, { name: '示例教练', role: 'coach' }],
      logs: [],
      meta: { synced_at: '2026-12-26T01:00:00.000Z' },
      ranking: [{ name: '示例销售', role: 'sales', actual: 1880, goal: 5000 }],
      tv: { latest_seq: events.length ? Math.max(...events.map((event) => Number(event.seq) || 0)) : 0, events, revoked_event_ids: [] }
    }
  };
  const fetchCalls = [];
  const replaced = [];
  const blobUrls = [];
  const documentListeners = new Map();
  const body = new FakeElement('body');
  body.setAttribute('data-shader-enabled', '1');
  const documentElement = new FakeElement('html');
  const documentStub = {
    title: '',
    hidden: false,
    body,
    documentElement,
    activeElement: null,
    getElementById: elementFor,
    createElement: (tag) => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { if (!documentListeners.has(type)) documentListeners.set(type, []); documentListeners.get(type).push(fn); }
  };

  const sandbox = {
    console,
    Date, Math, JSON, Promise, Object, Array, String, Number, Boolean, Error, RegExp, Map, Set, Symbol,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, queueMicrotask,
    document: documentStub,
    location: { pathname: '/assessment/tv/', replace: (target) => replaced.push(target) },
    navigator: { onLine: true },
    innerWidth: 1920,
    innerHeight: 1080,
    devicePixelRatio: 1,
    localStorage: {
      store: new Map(),
      getItem(key) { return this.store.has(key) ? this.store.get(key) : null; },
      setItem(key, value) { this.store.set(key, String(value)); },
      removeItem(key) { this.store.delete(key); }
    },
    Audio: FakeAudio,
    Blob: class FakeBlob { constructor(parts, options) { this.parts = parts; this.type = options?.type || ''; } },
    URL: { createObjectURL: (blob) => { blobUrls.push(blob); return `blob:p1-fanfare-${blobUrls.length}`; }, revokeObjectURL() {} },
    AbortController: class FakeAbortController { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; } },
    getComputedStyle: () => ({ fontSize: '16px' }),
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval
  };
  sandbox.window = sandbox;
  sandbox.requestAnimationFrame = (fn) => fakeSetTimeout(() => fn(Date.now()), 16);
  sandbox.cancelAnimationFrame = fakeClearTimeout;
  sandbox.addEventListener = (type, fn) => { if (!documentListeners.has(type)) documentListeners.set(type, []); documentListeners.get(type).push(fn); };
  sandbox.removeEventListener = () => {};
  sandbox.fetch = (url) => {
    fetchCalls.push(String(url));
    return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(snapshot)) });
  };

  vm.createContext(sandbox);
  vm.runInContext(TV_APP, sandbox, { filename: 'tv-app.js' });
  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  return { sandbox, elements, elementFor, audioLog, audioInstances, modes, fetchCalls, replaced, blobUrls, flush, documentListeners };
}

const REAL_EVENT = {
  seq: 7,
  event_id: 'evt-real-0001',
  source: 'realtime',
  dept: '会籍部',
  staff_name: '示例销售',
  product_name: '示例年卡',
  category: '会籍卡',
  deal_type: 'new',
  attribute: '新客',
  amount: 1880,
  created_at: new Date().toISOString()
};

test('VM 行为：真实成交快照事件触发喜报有声播放、取消静音并解锁音频', async () => {
  const harness = createTvHarness({ events: [REAL_EVENT], deals: [] });
  await harness.flush();

  assert.ok(harness.fetchCalls.length >= 1, '启动时必须请求同源电视快照');
  assert.match(harness.fetchCalls[0], /\/assessment\/api\/tv\/snapshot\?afterSeq=0&initial=1$/, '快照请求必须走同源 /assessment/api/tv');
  assert.ok(harness.audioLog.length >= 1, '真实成交事件必须触发 audio.play()');
  const call = harness.audioLog[0];
  assert.equal(call.muted, false, '喜报播放必须取消静音');
  assert.ok(call.volume > 0.5 && call.volume <= 1, `喜报音量必须在可听范围（实际 ${call.volume}）`);
  assert.match(call.src, /\/assessment\/tv\/assets\/bgm-\d+\.mp3\?v=20261219tv1$/, '必须播放白名单内的喜报音频资产');
  assert.equal(harness.sandbox.TV_DASHBOARD.isAudioUnlocked(), true, 'onplaying 后应解锁音频状态');
  assert.equal(harness.sandbox.TV_DASHBOARD.isAudioBlocked(), false, '正常播放不得标记拦截');
  assert.equal(harness.elementFor('pop').classList.contains('show'), true, '喜报弹窗必须展示');
  assert.match(harness.sandbox.localStorage.getItem('huoshui-tv-seen-events-v1') || '', /evt-real-0001/, '展示后必须持久化已见事件防止重播');
});

test('VM 行为：测试喜报与真实喜报走同一发声路径，且测试单不改正式金额', async () => {
  const todayDeal = { dept: '会籍部', staff_name: '示例销售', deal_date: '2026-12-26', product: '示例年卡', card_type: '会籍卡', amount: 1880 };
  const harness = createTvHarness({ events: [], deals: [todayDeal] });
  await harness.flush();
  assert.equal(harness.audioLog.length, 0, '普通数据刷新不得自动播放常驻背景乐');
  const totalBefore = harness.elementFor('totalSales').getAttribute('data-v');
  assert.equal(totalBefore, '1880', '统计只来自正式成交');

  harness.sandbox.TV_DASHBOARD.triggerLocalTestCelebration();
  await harness.flush();
  assert.equal(harness.audioLog.length, 1, '测试喜报必须触发有声播放');
  const call = harness.audioLog[0];
  assert.equal(call.muted, false, '测试喜报同样不得静音');
  assert.ok(call.volume >= 0.85, '大额测试喜报应使用较高音量');
  assert.equal(harness.elementFor('pop').classList.contains('show'), true, '测试喜报必须展示弹窗');
  assert.equal(harness.elementFor('popTest').className, 'tst on', '测试单角标必须开启');
  assert.equal(harness.elementFor('popAttr').textContent, '测试单', '测试单属性必须展示为测试单');
  assert.match(harness.elementFor('popAmt').innerHTML, /6,?688/, '测试喜报金额仅用于演示');
  assert.equal(harness.elementFor('totalSales').getAttribute('data-v'), totalBefore, '测试喜报不得改动正式业绩金额');
});

test('VM 行为：自动播放被拦截 → 明确提示并保留喜报，点击/按键后只补播一次', async () => {
  const harness = createTvHarness({ events: [REAL_EVENT], audioModes: ['blocked', 'ok'] });
  await harness.flush();

  assert.equal(harness.audioLog.length, 1);
  assert.equal(harness.sandbox.TV_DASHBOARD.isAudioBlocked(), true, 'NotAllowedError 必须标记为被拦截');
  assert.equal(harness.sandbox.TV_DASHBOARD.isAudioUnlocked(), false);
  assert.equal(harness.elementFor('pop').classList.contains('show'), true, '被拦截时不得吞掉喜报画面');
  assert.equal(harness.elementFor('audioPrompt').classList.contains('show'), true, '被拦截时必须显示补播提示');
  assert.equal(harness.elementFor('audioPrompt').textContent, '按确定键或点击启用本次喜报音效');

  // 模拟用户点击提示条补播
  harness.elementFor('audioPrompt').dispatch('click', { stopPropagation() {} });
  await harness.flush();
  assert.equal(harness.audioLog.length, 2, '用户手势后必须补播一次');
  assert.equal(harness.audioLog[1].muted, false, '补播同样不得静音');
  assert.equal(harness.sandbox.TV_DASHBOARD.isAudioUnlocked(), true);
  assert.equal(harness.sandbox.TV_DASHBOARD.isAudioBlocked(), false);
  assert.equal(harness.elementFor('audioPrompt').classList.contains('show'), false, '补播成功后隐藏提示');

  // 再点一次不得重复起播当前喜报
  harness.elementFor('audioPrompt').dispatch('click', { stopPropagation() {} });
  await harness.flush();
  assert.equal(harness.audioLog.length, 2, '已播放的喜报不得被重复补播');
});

test('VM 行为：媒体加载失败回退内置曲目；完全失败时明确提示静音但保留喜报（不静默吞掉）', async () => {
  const fallbackOk = createTvHarness({ events: [REAL_EVENT], audioModes: ['error', 'ok'] });
  await fallbackOk.flush();
  assert.equal(fallbackOk.audioLog.length, 2, 'MP3 失败后应回退内置提示音并再次尝试播放');
  assert.equal(fallbackOk.audioLog[0].muted, false);
  assert.match(fallbackOk.audioLog[1].src, /^blob:p1-fanfare-/, '回退音源必须是内存生成的内置曲目');
  assert.equal(fallbackOk.audioLog[1].muted, false, '回退曲目不得静音');
  assert.equal(fallbackOk.sandbox.TV_DASHBOARD.isAudioUnlocked(), true);

  const allFail = createTvHarness({ events: [REAL_EVENT], audioModes: ['error', 'error'] });
  await allFail.flush();
  assert.equal(allFail.audioLog.length, 2, '主音源与回退音源都尝试过一次');
  assert.equal(allFail.elementFor('pop').classList.contains('show'), true, '音频完全失败也必须展示喜报画面');
  assert.equal(allFail.elementFor('audioPrompt').classList.contains('show'), true);
  assert.equal(allFail.elementFor('audioPrompt').textContent, '音频加载失败，本次静音', '完全失败必须明确告知本次静音，不得假装成功');
  assert.equal(allFail.sandbox.TV_DASHBOARD.isAudioBlocked(), false, '媒体错误不得误标为自动播放拦截');
  const kinds = allFail.sandbox.TV_DASHBOARD.diagnostics().map((entry) => entry.kind);
  assert.ok(kinds.includes('fallback') && kinds.includes('play-error'), '诊断轨迹必须记录回退与失败原因');
});
