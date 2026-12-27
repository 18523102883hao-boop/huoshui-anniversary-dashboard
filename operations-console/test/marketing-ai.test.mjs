import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMarketingAiBridgeClient, buildBreakdownPrompt, normalizeBreakdownResult, generateTemplateFallback,
  buildTemplateStructure, fitStructureToBudget, buildBreakdownBodyMd, buildTaskDraftDetail, findAiTemplateForTopic,
  selectReferenceTemplate, playableScriptIssues, isPlayableVoiceover, MARKETING_AI_STRUCTURE_BUDGET, MARKETING_AI_FALLBACK_LABEL, MARKETING_AI_TEMPLATE_PREFIX
} from '../src/marketing-ai-core.mjs';
import { createHandler } from '../src/http-app.mjs';
import { normalizeReferenceTitle } from '../src/marketing-core.mjs';
import { createMarketingStore } from '../src/marketing-store.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { hashPassword } from '../src/auth-core.mjs';
import { startMockMarketingAiBridge } from '../scripts/mock-marketing-ai-bridge.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'MarketingTest2026';

function buildSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

// 合成 AI 拆解白名单：admin(张浩) + 会籍经理(傅岩珂) + 泳训经理(冯迪) + 市场部(冉梦婷/湛娟) 五类账号
const TEST_AI_PHONES = ['13800000000', '13800000004', '13800000005', '13800000006', '13800000007'];

async function startServer({ configOverrides = {}, wrapMarketingStore = null } = {}) {
  const store = createMemoryStore(buildSeed());
  const marketingStore = wrapMarketingStore ? wrapMarketingStore(createMarketingStore()) : null;
  const handler = createHandler({
    store,
    config: {
      secret: 'test-marketing-ai-secret',
      pepper: '',
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      marketingPhones: ['13800000006', '13800000007'],
      marketingAiPhones: TEST_AI_PHONES,
      managerDepartments: '13800000004=huiji,13800000005=yongxun',
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      ...(marketingStore ? { marketingStore } : {}),
      ...configOverrides
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, store, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function loginClient(base, phone, password) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password })
  });
  const loginJson = await loginRes.json().catch(() => ({}));
  assert.equal(loginRes.status, 200, '隔离测试登录失败');
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    cookie,
    user: loginJson.data?.user,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, text };
    }
  };
}

/* ============================== 单元测试：Prompt / 规范化 / 截断 / 降级 ============================== */

test('提示词包含选题事实、有效知识、目标赛道和真实口播', () => {
  const { prompt } = buildBreakdownPrompt({
    topic: { title: '真实标题', platform: 'douyin', business_line: 'general', notes: '官方文案',
      author_name: '公开作者', likes: 31, collects: 3, comments_count: 2, publish_date: '2026-12-20',
      evidence_note: '不发送运营备注' },
    knowledge: [{ title: '有效条目', content: '水质公示', status: 'active' },
      { title: '已归档知识', status: 'archived' }],
    sourceMaterial: { mode: 'audio_asr', transcript: '原视频口播', durationSeconds: 31 },
    targetBusinessLine: 'yongxun'
  });
  const data = JSON.parse(prompt);
  assert.equal(data.targetBusinessLine, '泳训部');
  assert.deepEqual(data.topic, { platform: '抖音', title: '真实标题', notes: '官方文案',
    author_name: '公开作者', likes: 31, collects: 3, comments_count: 2, publish_date: '2026-12-20' });
  assert.equal(data.sourceMaterial.transcript, '原视频口播');
  assert.deepEqual(data.marketing_knowledge, [{ title: '有效条目', content: '水质公示' }]);
});

test('旧配置仅有回环桥地址即可调用 AI，显式关闭时返回可重试错误', async () => {
  for (const disabled of [false, true]) {
    const mockAi = await startMockMarketingAiBridge({ mode: 'normal' });
    const srv = await startServer({ configOverrides: { marketingAiBridgeUrl: mockAi.base, marketingAiDisabled: disabled } });
    try {
      const actor = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const res = await actor.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: {} });
      assert.equal(res.status, disabled ? 503 : 200);
    } finally {
      await srv.close();
      await mockAi.close();
    }
  }
});

test('真实 AI 桥支持显式关闭和可选 Bearer，提取接口限制抖音域名', async () => {
  for (const [disabled, withToken, expected] of [['true', true, 503], ['false', true, 401], ['false', false, 400]]) {
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(process.execPath, [join(ROOT, 'deploy/marketing-ai-bridge/marketing-ai-bridge.mjs')], {
      env: {
        MARKETING_AI_BRIDGE_PORT: String(port),
        MARKETING_AI_DISABLED: disabled,
        ...(withToken ? { MARKETING_AI_BRIDGE_TOKEN: 'synthetic-bridge-token' } : {}),
        MARKETING_AI_UPSTREAM_URL: 'https://example.invalid/never-called'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const exited = once(child, 'exit');
    try {
      const started = await Promise.race([once(child.stdout, 'data'), exited]);
      assert.match(String(started[0]), /marketing_ai.started/);
      const response = await fetch(`http://127.0.0.1:${port}/ai/breakdown`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      });
      assert.equal(response.status, expected);
      const badLink = await fetch(`http://127.0.0.1:${port}/video/extract-transcript`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceUrl: 'https://www.douyin.com.example.invalid/video/123' })
      });
      assert.equal(badLink.status, expected);
    } finally {
      child.kill();
      await exited;
    }
  }
});

test('无粉丝选题复用口播、切换赛道并保存手动编辑', async () => {
  let extracts = 0;
  const prompts = [];
  const canonical = generateTemplateFallback({ topic: { business_line: 'yongxun' } });
  const bridge = {
    async extractTranscript() {
      extracts += 1;
      return { mode: 'audio_asr', transcript: '这段话来自测试音轨。', durationSeconds: 52 };
    },
    async generate({ prompt }) {
      prompts.push(JSON.parse(prompt));
      return { result: canonical };
    }
  };
  const srv = await startServer({ configOverrides: { marketingAiBridge: bridge } });
  try {
    const actor = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const created = await actor.request('/api/marketing/topics', { method: 'POST', body: {
      title: '未填粉丝数的收藏', platform: 'douyin', business_line: 'general',
      source_url: 'https://www.douyin.com/video/7000000000000000201'
    } });
    assert.equal(created.status, 200);
    const { topic } = created.body.data;
    assert.equal(topic.low_fan_status, 'pending_verify');
    const path = `/api/marketing/topics/${topic.id}/ai-breakdown`;
    const generate = body => actor.request(path, { method: 'POST', body });
    assert.equal((await generate({ targetBusinessLine: 'unsupported' })).status, 400);
    const first = await generate({ targetBusinessLine: 'yongxun' });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.sourceMaterial.mode, 'audio_asr');
    assert.equal(first.body.data.shootSpec.durationSeconds, 60);
    assert.equal(first.body.data.script.storyboard.length, 7);
    assert.deepEqual(playableScriptIssues(canonical), []);
    const reused = await generate({ targetBusinessLine: 'huiji' });
    assert.equal(reused.status, 200);
    assert.equal(reused.body.data.meta.targetBusinessLine, 'huiji');
    assert.equal(reused.body.data.sourceMaterial.mode, 'audio_asr');
    const edited = await generate({ manualTranscript: '这里是我校对后替换的新口播。' });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.data.sourceMaterial.mode, 'manual');
    assert.equal(edited.body.data.template.id, first.body.data.template.id);
    assert.equal(prompts.at(-1).sourceMaterial.transcript, '这里是我校对后替换的新口播。');
    assert.equal(extracts, 1);
  } finally {
    await srv.close();
  }
});

test('AI 拆解 Prompt：受控分类、选择本地参考模板与模型输出规范化', () => {
  const topic = {
    id: 'mt_t1', title: '孩子第一次下水怕水，教练用这 3 步安抚', platform: 'douyin', platform_item_id: 'demo-1',
    source_type: 'collection', source_url: 'https://example.com/demo/1', author_name: '示例作者', author_fans: 1200,
    likes: 860, collects: 120, comments_count: 36, publish_date: '2026-12-20', business_line: 'yongxun',
    status: 'selected', notes: '可改编为「家长最怕的3件事」口播 + 教练平视沟通分镜', evidence_note: '合成演示数据'
  };
  const knowledge = [
    { id: 'k1', category: '四赛道', title: '赛道一 · 硬核泳训', content: '关键词：孩子怕水、换气、泳姿纠正。', business_line: 'general', status: 'active' },
    { id: 'k2', category: '合规词', title: '发布前合规与隐私自查', content: '禁用绝对化/承诺性用语：最、第一、唯一、包学会、百分百等。', business_line: 'general', status: 'active' },
    { id: 'k3', category: '产品', title: '已归档知识', content: '归档内容不应进入 prompt。', business_line: 'general', status: 'archived' }
  ];
  const templates = [
    { id: 'ml_seed_douyin_oral', name: '抖音口播 · 30秒痛点开场', platform: 'douyin', format: '口播', business_line: 'general', status: 'active', structure: { gold3s: '痛点开场' }, body_md: '口播模板正文' },
    { id: 'ml_seed_douyin_storyboard', name: '抖音分镜 · 15秒课堂场景', platform: 'douyin', format: '分镜', business_line: 'yongxun', status: 'active', structure: { storyboard: [{ shot: '1' }] }, body_md: '分镜模板正文' },
    { id: 'ml_seed_xhs', name: '小红书图文', platform: 'xhs', format: '图文', business_line: 'yongxun', status: 'active', structure: {}, body_md: '图文' },
    { id: 'ml_ai_old', name: 'AI拆解·旧记录', platform: 'douyin', format: '分镜', business_line: 'yongxun', status: 'active', source_asset: 'topic:x', structure: {}, body_md: '' }
  ];
  const reference = selectReferenceTemplate(topic, templates);
  assert.equal(reference.id, 'ml_seed_douyin_storyboard', '同业务线 + 抖音 + 分镜的模板优先，且不把 AI 拆解记录当参考模板');

  const { system, prompt, referenceTemplate } = buildBreakdownPrompt({ topic, knowledge, templates });
  assert.equal(referenceTemplate.id, 'ml_seed_douyin_storyboard');
  assert.match(system, /只输出一个简体中文 JSON 对象/);
  assert.match(system, /hook3s/);
  assert.match(system, /storyboard/);
  assert.match(system, /包会/);
  assert.match(system, /反常识/);
  assert.match(system, /安全须知|流程说明书/);
  assert.match(system, /12–40字/);
  const input = JSON.parse(prompt);
  assert.equal(input.referenceFormat, '分镜');
  assert.equal(input.targetBusinessLine, '泳训部');
  assert.equal(input.marketing_knowledge.length, 2);

  // 规范化：支持 fenced JSON 文本，夹紧字段上限并过滤空 storyboard
  const long = '长'.repeat(2000);
  const raw = '```json\n' + JSON.stringify({
    hook3s: ['钩子一', '钩子二', '钩子三', '多余钩子'],
    structure: ['段落一', '段落二'],
    whyItWorks: ['原因一'],
    copyablePoints: ['要点一'],
    fit28du: long,
    complianceNotes: ['合规提醒'],
    douyinScript: {
      title: long,
      oralScript: long,
      storyboard: [
        { shot: '1', visual: '画面一', voiceover: '口播一', subtitle: '字幕一' },
        { time: '3-8s', scene: '', line: '', subtitle: '' }
      ],
      cta: '评论区留「体验」'
    },
    xhsRewrite: long,
    pyqCopy: long
  }) + '\n```';
  const normalized = normalizeBreakdownResult(raw);
  assert.deepEqual(normalized.hook3s, ['钩子一', '钩子二', '钩子三']);
  assert.equal(normalized.douyinScript.storyboard.length, 1);
  assert.equal(normalized.fit28du.length <= 360, true);
  assert.equal(normalized.douyinScript.oralScript.length <= 900, true);
  assert.equal(normalized.xhsRewrite.length <= 700, true);
  assert.equal(normalized.pyqCopy.length <= 420, true);
  assert.throws(() => normalizeBreakdownResult({ hook3s: [], structure: [], douyinScript: {} }), /INVALID_AI_RESULT/);

  // 模板 structure 总长严格 <= 12000；超限时自动压缩
  const meta = { mode: 'ai', degraded: false, provider: 'mock-ai', model: 'mock-deepseek-flash', topicId: topic.id };
  const structure = buildTemplateStructure(normalized, meta);
  assert.ok(JSON.stringify(structure).length <= MARKETING_AI_STRUCTURE_BUDGET);
  assert.ok(structure.breakdown && structure.script && structure.meta);
  const huge = {
    breakdown: { hook3s: Array.from({ length: 3 }, () => '钩'.repeat(500)), structure: Array.from({ length: 6 }, () => '段'.repeat(800)), whyItWorks: Array.from({ length: 6 }, () => '因'.repeat(800)), copyablePoints: Array.from({ length: 6 }, () => '点'.repeat(800)), fit28du: '合'.repeat(1500), complianceNotes: Array.from({ length: 6 }, () => '规'.repeat(800)), xhsRewrite: '红'.repeat(4000), pyqCopy: '圈'.repeat(4000) },
    script: { title: '标'.repeat(200), oralScript: '口'.repeat(6000), storyboard: Array.from({ length: 6 }, () => ({ shot: '1', visual: '画'.repeat(500), voiceover: '音'.repeat(500), subtitle: '字'.repeat(500) })), cta: '引'.repeat(500) },
    meta
  };
  const fitted = fitStructureToBudget(huge, MARKETING_AI_STRUCTURE_BUDGET);
  const fittedLen = JSON.stringify(fitted).length;
  assert.ok(fittedLen <= MARKETING_AI_STRUCTURE_BUDGET, `压缩后 ${fittedLen} 应 <= ${MARKETING_AI_STRUCTURE_BUDGET}`);
  assert.ok(fittedLen <= 12000);
  const bodyMd = buildBreakdownBodyMd({ topic, result: normalized, meta });
  assert.ok(bodyMd.length <= 8000);
  assert.match(bodyMd, /AI 拆解 · 孩子第一次下水怕水/);
  assert.match(bodyMd, /## 抖音口播与分镜脚本/);
  assert.match(bodyMd, /## 小红书改写/);

  // 任务草稿说明：含拆解要点/口播/分镜摘要，严格 <= 1000 字（超长输入同样截断）
  const detail = buildTaskDraftDetail({ topic, breakdown: normalized, script: structure.script, meta });
  assert.ok(detail.length <= 1000);
  assert.match(detail, /【拆解要点】/);
  assert.match(detail, /【口播摘要】/);
  assert.match(detail, /【分镜摘要】/);
  const hugeDetail = buildTaskDraftDetail({ topic, breakdown: huge.breakdown, script: huge.script, meta });
  assert.ok(hugeDetail.length <= 1000, `detail ${hugeDetail.length} 应 <= 1000`);
});

test('口播校验：12–40字、允许1–2句自然口语，仍禁感叹号/首先其次最后/承诺性用语', () => {
  for (const text of [
    '下班累成狗还逼自己跑步像受罪，来 28 度恒温池其实像换个地方放松。',
    '成人学游泳总等准备完美才下水，结果永远卡在岸边。',
    '下班累成狗还逼自己跑步像受罪。来 28 度恒温池其实像换个地方放松。'
  ]) assert.equal(isPlayableVoiceover(text), true, text);
  for (const text of [
    '先找扶手，再沿台阶下水，站稳后上岸擦干。', // 17字通过，但属平淡流程，由提示词约束
    '太短了。',
    '这句口播实在是太长了'.repeat(5),
    '第一句。第二句。第三句。',
    '下班来游泳吧！',
    '首先，扶池边练呼吸。',
    '包会，三节课学会游泳。',
    '提高免疫力，包会速成。'
  ]) {
    const expected = text.startsWith('先找扶手');
    assert.equal(isPlayableVoiceover(text), expected, text);
  }
});

test('模板降级（非AI）：本地确定性输出，同输入两次完全一致且可直接构成合法模板结构', () => {
  const topic = { id: 'mt_seed_1', title: '孩子第一次下水怕水，教练用这 3 步安抚', business_line: 'yongxun', notes: '可改编为口播 + 分镜', platform: 'douyin' };
  const first = generateTemplateFallback({ topic });
  const second = generateTemplateFallback({ topic });
  assert.deepEqual(first, second, '降级模板必须确定性（无随机/时间）');
  assert.equal(first.hook3s.length, 3);
  assert.ok(first.douyinScript.storyboard.length >= 4);
  assert.ok(first.douyinScript.oralScript.length > 20);
  assert.ok(first.xhsRewrite.length > 20);
  assert.ok(first.pyqCopy.length > 10);
  // 口播/分镜/改写正文不含绝对化承诺用语（complianceNotes 为「禁用词」提醒，不在此列）
  const { complianceNotes, ...copyFields } = first;
  assert.ok(complianceNotes.length > 0);
  const joined = JSON.stringify(copyFields);
  for (const banned of ['包学会', '百分百', '零风险', '全网最低', '绝对安全']) {
    assert.equal(joined.includes(banned), false, `降级文案不应包含「${banned}」`);
  }
  const meta = { mode: 'template_fallback', degraded: true, degradedLabel: MARKETING_AI_FALLBACK_LABEL, provider: 'local-template', model: 'deterministic-fallback', generatedAt: '2026-12-23T06:00:00.000Z' };
  const structure = buildTemplateStructure(normalizeBreakdownResult(first), meta);
  assert.ok(JSON.stringify(structure).length <= MARKETING_AI_STRUCTURE_BUDGET);
  assert.equal(structure.meta.degradedLabel, '模板降级（非AI）');
  const bodyMd = buildBreakdownBodyMd({ topic, result: first, meta });
  assert.match(bodyMd, /模板降级（非AI）/);
});

test('AI 桥客户端：超时/不可用映射为可重试 StoreError（504 / 503），超时下限 ≥ 90s', async () => {
  const timedOut = createMarketingAiBridgeClient({
    baseUrl: 'http://127.0.0.1:1',
    timeoutMs: 1000,
    fetchImpl: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }
  });
  assert.ok(timedOut.timeoutMs >= 90000, '超时配置下限应为 90s');
  await assert.rejects(() => timedOut.generate({ prompt: 'x' }), (error) => error.code === 'MARKETING_AI_TIMEOUT' && error.status === 504);
  const unavailable = createMarketingAiBridgeClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); }
  });
  await assert.rejects(() => unavailable.generate({ prompt: 'x' }), (error) => error.code === 'MARKETING_AI_UNAVAILABLE' && error.status === 503);
  for (const baseUrl of ['', 'https://example.invalid', 'http://127.0.0.1:18883/path', 'http://user@127.0.0.1']) {
    const unconfigured = createMarketingAiBridgeClient({ baseUrl,
      fetchImpl: () => assert.fail('不可向非回环桥地址发请求') });
    assert.equal(unconfigured.configured, false);
    await assert.rejects(() => unconfigured.generate({ prompt: 'x' }), (error) => error.code === 'MARKETING_AI_UNAVAILABLE' && error.status === 503);
  }
});

/* ============================== API / RBAC / 持久化集成测试 ============================== */

test('AI 拆解接口：白名单账号（张浩/傅岩珂/冯迪/冉梦婷/湛娟）可用、跨部门/教练/未登录拒绝、持久化字段与长度限制', async () => {
  const mockAi = await startMockMarketingAiBridge({ mode: 'normal' });
  const srv = await startServer({ configOverrides: { marketingAiBridgeToken: 'synthetic-bridge-token', marketingAiBridgeUrl: mockAi.base } });
  try {
    // 未登录 401
    for (const [method, path] of [
      ['POST', '/api/marketing/topics/mt_seed_1/ai-breakdown'],
      ['POST', '/api/marketing/topics/mt_seed_1/generate-task-draft']
    ]) {
      const res = await fetch(`${srv.base}${path}`, { method });
      assert.equal(res.status, 401, `${method} ${path} 未登录应 401`);
    }
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const huijiManager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const yongxunManager = await loginClient(srv.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone, DEMO_ACCOUNTS.coachA.password);

    const bootBefore = await marketing.request('/api/marketing/bootstrap');
    assert.equal(bootBefore.status, 200);
    assert.equal(bootBefore.body.data.actor.canAiBreakdown, true);
    const seedTemplateBefore = structuredClone(bootBefore.body.data.templates.find((item) => item.id === 'ml_seed_douyin_storyboard'));
    const templatesBefore = bootBefore.body.data.templates.length;
    assert.equal(findAiTemplateForTopic(bootBefore.body.data.templates, 'mt_seed_1'), null);
    const huijiBefore = await huijiManager.request('/api/marketing/bootstrap');
    assert.equal(huijiBefore.body.data.actor.canAiBreakdown, true, '白名单内经理可使用 AI 拆解');
    const yongxunBefore = await yongxunManager.request('/api/marketing/bootstrap');
    assert.equal(yongxunBefore.body.data.actor.canAiBreakdown, true);

    // 教练：任何 AI 拆解/草稿均 403
    for (const topicId of ['mt_seed_1', 'mt_seed_2', 'not_exist']) {
      const res = await coach.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(res.status, 403, `教练调用 AI 拆解 ${topicId} 应 403`);
      const draftRes = await coach.request(`/api/marketing/topics/${topicId}/generate-task-draft`, { method: 'POST', body: { department: 'general', channel_code: 'PYQ-01' } });
      assert.equal(draftRes.status, 403, `教练生成任务草稿 ${topicId} 应 403`);
    }
    // 会籍经理（傅岩珂）：跨部门泳训选题 403；不存在 404；经理仍不可生成任务草稿 403
    const crossDept = await huijiManager.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(crossDept.status, 403, '会籍经理不可拆解泳训部其他部门选题');
    assert.equal((await huijiManager.request('/api/marketing/topics/not_exist/ai-breakdown', { method: 'POST', body: {} })).status, 404);
    assert.equal((await huijiManager.request('/api/marketing/topics/mt_seed_2/generate-task-draft', { method: 'POST', body: { department: 'general', channel_code: 'PYQ-01' } })).status, 403);

    // 不存在 topic：admin/marketing → 404
    const missing = await marketing.request('/api/marketing/topics/not_exist/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(missing.status, 404);

    // 未生成拆解时直接生成任务草稿 → 409 提示先生成
    const noTemplateDraft = await marketing.request('/api/marketing/topics/mt_seed_1/generate-task-draft', {
      method: 'POST', body: { department: 'yongxun', due_date: '2026-12-30', channel_code: 'XHS-ET01' }
    });
    assert.equal(noTemplateDraft.status, 409);
    assert.equal(noTemplateDraft.body.code, 'TEMPLATE_REQUIRED');

    // market 为 mt_seed_1（yongxun）生成 AI 拆解
    const generated = await marketing.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(generated.status, 200, JSON.stringify(generated.body));
    const data = generated.body.data;
    assert.equal(data.degraded, false);
    assert.equal(data.updated, false);
    const tpl = data.template;
    assert.equal(tpl.name.startsWith(`${MARKETING_AI_TEMPLATE_PREFIX}孩子第一次下水怕水`), true, tpl.name);
    assert.ok(tpl.name.length <= 120);
    assert.equal(tpl.platform, 'douyin');
    assert.equal(tpl.format, '分镜');
    assert.equal(tpl.business_line, 'yongxun');
    assert.equal(tpl.source_asset, 'topic:mt_seed_1');
    assert.equal(tpl.updated_by, '市场部示例');
    assert.equal(tpl.status, 'active');
    assert.ok(JSON.stringify(tpl.structure).length <= 12000, 'structure 总长必须严格 <= 12000');
    assert.ok(tpl.body_md.length <= 8000, 'body_md 必须 <= 8000');
    assert.match(tpl.body_md, /AI 拆解 · 孩子第一次下水怕水/);
    assert.match(tpl.body_md, /口播稿/);
    assert.match(tpl.body_md, /分镜表/);
    // structure 含 breakdown + script + meta，且各字段齐全
    assert.ok(Array.isArray(tpl.structure.breakdown.hook3s) && tpl.structure.breakdown.hook3s.length > 0);
    assert.ok(Array.isArray(tpl.structure.breakdown.structure) && tpl.structure.breakdown.structure.length > 0);
    assert.ok(Array.isArray(tpl.structure.breakdown.whyItWorks));
    assert.ok(Array.isArray(tpl.structure.breakdown.copyablePoints));
    assert.ok(typeof tpl.structure.breakdown.fit28du === 'string' && tpl.structure.breakdown.fit28du.length > 0);
    assert.ok(Array.isArray(tpl.structure.breakdown.complianceNotes));
    assert.ok(typeof tpl.structure.breakdown.xhsRewrite === 'string' && tpl.structure.breakdown.xhsRewrite.length > 0);
    assert.ok(typeof tpl.structure.breakdown.pyqCopy === 'string' && tpl.structure.breakdown.pyqCopy.length > 0);
    assert.ok(typeof tpl.structure.script.title === 'string');
    assert.ok(typeof tpl.structure.script.oralScript === 'string' && tpl.structure.script.oralScript.length > 0);
    assert.ok(Array.isArray(tpl.structure.script.storyboard) && tpl.structure.script.storyboard.length >= 3);
    for (const shot of tpl.structure.script.storyboard) {
      assert.deepEqual(Object.keys(shot).sort(), ['shot', 'subtitle', 'visual', 'voiceover']);
    }
    assert.ok(typeof tpl.structure.script.cta === 'string' && tpl.structure.script.cta.length > 0);
    assert.equal(tpl.structure.meta.mode, 'ai');
    assert.equal(tpl.structure.meta.degraded, false);
    assert.equal(tpl.structure.meta.provider, 'mock-ai');
    assert.equal(tpl.structure.meta.topicId, 'mt_seed_1');
    assert.equal(tpl.structure.meta.generatedBy, 'demo_marketing');
    assert.equal(tpl.structure.meta.referenceTemplateId, 'ml_seed_douyin_storyboard');
    assert.equal(data.meta.generatedAt, tpl.structure.meta.generatedAt);
    assert.deepEqual(data.breakdown, tpl.structure.breakdown);
    assert.deepEqual(data.script, tpl.structure.script);

    // 原模板不被修改；bootstrap 可回看该模板；经理按业务线切片可见
    const bootAfter = await marketing.request('/api/marketing/bootstrap');
    assert.equal(bootAfter.body.data.templates.length, templatesBefore + 1);
    const seedTemplateAfter = bootAfter.body.data.templates.find((item) => item.id === 'ml_seed_douyin_storyboard');
    assert.deepEqual(seedTemplateAfter, seedTemplateBefore, '原有模板不得被修改');
    assert.ok(findAiTemplateForTopic(bootAfter.body.data.templates, 'mt_seed_1'));

    const huijiBoot = await huijiManager.request('/api/marketing/bootstrap');
    assert.equal(findAiTemplateForTopic(huijiBoot.body.data.templates, 'mt_seed_1'), null, '会籍经理看不到泳训选题的 AI 模板');
    const yongxunBoot = await yongxunManager.request('/api/marketing/bootstrap');
    const yongxunTpl = findAiTemplateForTopic(yongxunBoot.body.data.templates, 'mt_seed_1');
    assert.ok(yongxunTpl && yongxunTpl.id === tpl.id, '泳训经理可见本部门选题的 AI 拆解模板/结果');
    assert.equal(JSON.stringify(yongxunTpl.structure.breakdown).length > 0, true);

    // 泳训经理（冯迪，白名单内）可重新生成本部门选题的 AI 拆解
    const managerRegen = await yongxunManager.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: { regenerate: true } });
    assert.equal(managerRegen.status, 200, JSON.stringify(managerRegen.body));
    assert.equal(managerRegen.body.data.updated, true);
    assert.equal(managerRegen.body.data.template.id, tpl.id);
    assert.equal(managerRegen.body.data.template.updated_by, '钱经理');

    // 重复生成：更新同一条记录，不产生重复、不改原模板
    const regenerated = await marketing.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: { regenerate: true } });
    assert.equal(regenerated.status, 200);
    assert.equal(regenerated.body.data.updated, true);
    assert.equal(regenerated.body.data.template.id, tpl.id);
    const bootRegen = await marketing.request('/api/marketing/bootstrap');
    assert.equal(bootRegen.body.data.templates.length, templatesBefore + 1, '重复生成不应产生第二条记录');
    assert.equal(bootRegen.body.data.templates.filter((item) => item.source_asset === 'topic:mt_seed_1').length, 1);
    assert.deepEqual(bootRegen.body.data.templates.find((item) => item.id === 'ml_seed_douyin_storyboard'), seedTemplateBefore);

    // admin 也可拆解；通用业务线经理（本部门+通用）可见
    const adminGen = await admin.request('/api/marketing/topics/mt_seed_2/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(adminGen.status, 200, JSON.stringify(adminGen.body));
    assert.equal(adminGen.body.data.template.business_line, 'general');
    assert.equal(adminGen.body.data.template.updated_by, '杨馆长');
    assert.ok(findAiTemplateForTopic(huijiBoot.body.data.templates, 'mt_seed_2') === null);
    const huijiBoot2 = await huijiManager.request('/api/marketing/bootstrap');
    assert.ok(findAiTemplateForTopic(huijiBoot2.body.data.templates, 'mt_seed_2'), '通用选题的 AI 拆解模板对经理可见');

    // 会籍经理（傅岩珂，白名单内）也可对通用选题重新生成 AI 拆解
    const huijiRegen = await huijiManager.request('/api/marketing/topics/mt_seed_2/ai-breakdown', { method: 'POST', body: { regenerate: true } });
    assert.equal(huijiRegen.status, 200, JSON.stringify(huijiRegen.body));
    assert.equal(huijiRegen.body.data.updated, true);
    assert.equal(huijiRegen.body.data.template.id, adminGen.body.data.template.id);

    // 生成了模板之后，不存在 topic 生成草稿仍 404
    const missingDraft = await marketing.request('/api/marketing/topics/not_exist/generate-task-draft', { method: 'POST', body: { department: 'general', channel_code: 'PYQ-01' } });
    assert.equal(missingDraft.status, 404);
  } finally {
    await srv.close();
    await mockAi.close();
  }
});

test('AI 拆解白名单可配置且失败关闭：未列入名单的市场部同事被拒，未配置白名单时任何人不可拆解', async () => {
  // 仅允许 marketing（冉梦婷）与 admin/经理；同角色的另一市场部账号 marketingB 不在名单内
  const restricted = await startServer({
    configOverrides: {
      marketingAiPhones: ['13800000000', '13800000004', '13800000005', '13800000006'],
      marketingAiBridgeUrl: ''
    }
  });
  try {
    const marketingB = await loginClient(restricted.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const bootB = await marketingB.request('/api/marketing/bootstrap');
    assert.equal(bootB.status, 200);
    assert.equal(bootB.body.data.actor.canAiBreakdown, false);
    const denied = await marketingB.request('/api/marketing/topics/mt_seed_2/ai-breakdown', { method: 'POST', body: { fallback: true } });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'AI_BREAKDOWN_FORBIDDEN');
    // 未被允许的账号仍可正常查看/点评团队选题（不扩大封禁范围）
    assert.equal((await marketingB.request('/api/marketing/topics')).status, 200);
    const admin = await loginClient(restricted.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const adminBoot = await admin.request('/api/marketing/bootstrap');
    assert.equal(adminBoot.body.data.actor.canAiBreakdown, true);
  } finally {
    await restricted.close();
  }
  // 未配置白名单（空数组）→ 失败关闭：admin 也不可用
  const closed = await startServer({ configOverrides: { marketingAiPhones: [], marketingAiBridgeUrl: '' } });
  try {
    const admin = await loginClient(closed.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const boot = await admin.request('/api/marketing/bootstrap');
    assert.equal(boot.body.data.actor.canAiBreakdown, false);
    const denied = await admin.request('/api/marketing/topics/mt_seed_2/ai-breakdown', { method: 'POST', body: { fallback: true } });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'AI_BREAKDOWN_FORBIDDEN');
  } finally {
    await closed.close();
  }
});

test('AI 拆解超长输出：自动截断/压缩，structure 严格 <= 12000、body_md <= 8000 且保存成功', async () => {
  const mockAi = await startMockMarketingAiBridge({ mode: 'oversized' });
  const srv = await startServer({ configOverrides: { marketingAiBridgeToken: 'synthetic-bridge-token', marketingAiBridgeUrl: mockAi.base } });
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const res = await marketing.request('/api/marketing/topics/mt_seed_2/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const tpl = res.body.data.template;
    const len = JSON.stringify(tpl.structure).length;
    assert.ok(len <= 12000 && len <= MARKETING_AI_STRUCTURE_BUDGET, `structure 长度 ${len} 必须 <= 11600/12000`);
    assert.ok(tpl.body_md.length <= 8000);
    assert.ok(tpl.structure.script.oralScript.length > 0);
    assert.ok(tpl.structure.breakdown.hook3s.length > 0);
    assert.ok(tpl.structure.script.storyboard.length >= 3);
    const boot = await marketing.request('/api/marketing/bootstrap');
    const saved = boot.body.data.templates.find((item) => item.id === tpl.id);
    assert.ok(saved, '超长输出压缩后仍应保存成功');
    assert.ok(JSON.stringify(saved.structure).length <= 12000);
  } finally {
    await srv.close();
    await mockAi.close();
  }
});

test('AI 通道不可用：默认返回可重试 503；fallback=true 使用确定性模板降级（标注模板降级/非AI）并持久化', async () => {
  const mockFail = await startMockMarketingAiBridge({ mode: 'fail' });
  const srv = await startServer({ configOverrides: { marketingAiBridgeToken: 'synthetic-bridge-token', marketingAiBridgeUrl: mockFail.base } });
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const before = await marketing.request('/api/marketing/bootstrap');
    const countBefore = before.body.data.templates.length;

    const failed = await marketing.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(failed.status, 503);
    assert.equal(failed.body.code, 'MARKETING_AI_UNAVAILABLE');
    assert.match(failed.body.message, /重试|模板降级/);
    const afterFail = await marketing.request('/api/marketing/bootstrap');
    assert.equal(afterFail.body.data.templates.length, countBefore, 'AI 失败且未选择降级时不应写入记录');

    const degraded = await marketing.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: { fallback: true } });
    assert.equal(degraded.status, 200, JSON.stringify(degraded.body));
    const data = degraded.body.data;
    assert.equal(data.degraded, true);
    assert.equal(data.meta.mode, 'template_fallback');
    assert.equal(data.meta.degraded, true);
    assert.equal(data.meta.degradedLabel, '模板降级（非AI）');
    assert.equal(data.meta.provider, 'local-template');
    assert.match(data.warning, /模板降级（非AI）/);
    const tpl = data.template;
    assert.equal(tpl.source_asset, 'topic:mt_seed_1');
    assert.equal(tpl.name.startsWith('AI拆解·'), true);
    assert.equal(tpl.structure.meta.mode, 'template_fallback');
    assert.equal(tpl.structure.meta.degradedLabel, '模板降级（非AI）');
    assert.match(tpl.body_md, /模板降级（非AI）/);
    assert.ok(JSON.stringify(tpl.structure).length <= 12000);
    assert.ok(tpl.body_md.length <= 8000);
    assert.ok(tpl.structure.breakdown.hook3s.length === 3);
    assert.ok(tpl.structure.script.storyboard.length >= 4);

    // 确定性：再次降级生成更新同一记录，业务内容完全一致
    const degradedAgain = await marketing.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: { fallback: true, regenerate: true } });
    assert.equal(degradedAgain.status, 200);
    assert.equal(degradedAgain.body.data.updated, true);
    assert.equal(degradedAgain.body.data.template.id, tpl.id);
    assert.deepEqual(degradedAgain.body.data.breakdown, data.breakdown);
    assert.deepEqual(degradedAgain.body.data.script, data.script);
    const afterDeg = await marketing.request('/api/marketing/bootstrap');
    assert.equal(afterDeg.body.data.templates.length, countBefore + 1);

    // 模型输出非法（invalid 模式）同样按 AI 不可用处理
    const mockInvalid = await startMockMarketingAiBridge({ mode: 'invalid' });
    const srvInvalid = await startServer({ configOverrides: { marketingAiBridgeToken: 'synthetic-bridge-token', marketingAiBridgeUrl: mockInvalid.base } });
    try {
      const m2 = await loginClient(srvInvalid.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
      const invalidRes = await m2.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: {} });
      assert.equal(invalidRes.status, 503);
      assert.equal(invalidRes.body.code, 'MARKETING_AI_UNAVAILABLE');
      const fallbackRes = await m2.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: { fallback: true } });
      assert.equal(fallbackRes.status, 200);
      assert.equal(fallbackRes.body.data.degraded, true);
    } finally {
      await srvInvalid.close();
      await mockInvalid.close();
    }
  } finally {
    await srv.close();
    await mockFail.close();
  }
});

test('未配置 AI 桥：拆解默认 503，允许降级时返回模板降级结果；任务草稿仍可基于降级模板生成', async () => {
  const srv = await startServer();
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const noBridge = await marketing.request('/api/marketing/topics/mt_seed_3/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(noBridge.status, 503);
    assert.equal(noBridge.body.code, 'MARKETING_AI_UNAVAILABLE');
    const fallback = await marketing.request('/api/marketing/topics/mt_seed_3/ai-breakdown', { method: 'POST', body: { fallback: true } });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.data.degraded, true);
    assert.equal(fallback.body.data.meta.mode, 'template_fallback');
  } finally {
    await srv.close();
  }
});

test('首次并发拆解共用模板，重试读取已提交结果，主动重做更新原模板', async () => {
  let calls = 0;
  let fail = true;
  const srv = await startServer({ configOverrides: {
    marketingAiBridge: { async generate() {
      calls += 1;
      if (fail) throw new Error('synthetic failure');
      await new Promise(resolve => setTimeout(resolve, 30));
      return { result: { hook3s: ['开头'], structure: ['结构'], douyinScript: { oralScript: '口播' } } };
    } }
  } });
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const path = '/api/marketing/topics/mt_seed_1/ai-breakdown';
    const generate = (actor, body = {}) => actor.request(path, { method: 'POST', body });
    assert.equal((await generate(marketing)).status, 503);
    fail = false;
    const [a, b] = await Promise.all([generate(marketing), generate(admin)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.body.data.template.id, b.body.data.template.id);
    assert.equal(calls, 2);
    const replay = await generate(marketing);
    assert.equal(replay.body.data.template.id, a.body.data.template.id);
    assert.equal(calls, 2);
    const redo = await generate(admin, { regenerate: true });
    assert.equal(redo.body.data.template.id, a.body.data.template.id);
    assert.equal(redo.body.data.updated, true);
    assert.equal(calls, 3);
  } finally {
    await srv.close();
  }
});

test('一键生成宣传任务草稿：入参校验、字段限制、关联关系、status=draft 不自动下发、created_by 服务端注入', async () => {
  const mockAi = await startMockMarketingAiBridge({ mode: 'normal' });
  const srv = await startServer({ configOverrides: { marketingAiBridgeToken: 'synthetic-bridge-token', marketingAiBridgeUrl: mockAi.base } });
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);

    // 无模板 → 409
    const noTpl = await marketing.request('/api/marketing/topics/mt_seed_1/generate-task-draft', {
      method: 'POST', body: { department: 'yongxun', due_date: '2026-12-30', channel_code: 'XHS-ET01' }
    });
    assert.equal(noTpl.status, 409);
    assert.equal(noTpl.body.code, 'TEMPLATE_REQUIRED');
    assert.match(noTpl.body.message, /AI 拆解/);

    // 先生成模板
    const breakdown = await marketing.request('/api/marketing/topics/mt_seed_1/ai-breakdown', { method: 'POST', body: {} });
    assert.equal(breakdown.status, 200);
    const generatedTemplate = breakdown.body.data.template;

    const bootBefore = await marketing.request('/api/marketing/bootstrap');
    const openBefore = bootBefore.body.data.taskCounts.open;
    const draftBefore = bootBefore.body.data.taskCounts.draft;

    // 入参校验
    for (const [body, expectedStatus, field] of [
      [{ channel_code: 'XHS-ET01' }, 400, 'department'],
      [{ department: 'invalid', channel_code: 'XHS-ET01' }, 400, 'department'],
      [{ department: 'yongxun' }, 400, 'channel_code'],
      [{ department: 'yongxun', channel_code: 'NO-SUCH' }, 400, 'channel_code'],
      [{ department: 'yongxun', channel_code: 'XHS-ET01', due_date: '2026/12/30' }, 400, 'dueDate'],
      [{ department: 'yongxun', channel_code: 'XHS-ET01', template_id: 'ml_seed_douyin_oral' }, 400, 'template_id']
    ]) {
      const res = await marketing.request('/api/marketing/topics/mt_seed_1/generate-task-draft', { method: 'POST', body });
      assert.equal(res.status, expectedStatus, `${JSON.stringify(body)} → ${res.status} ${JSON.stringify(res.body)}`);
      if (res.body?.field) assert.equal(res.body.field, field, JSON.stringify(body));
      else assert.ok(field === 'department' || field === 'channel_code', '应返回字段定位');
    }

    // 正常生成（指定渠道码/部门/截止日/模板）
    const created = await marketing.request('/api/marketing/topics/mt_seed_1/generate-task-draft', {
      method: 'POST',
      body: { department: 'yongxun', due_date: '2026-12-30', channel_code: 'xhs-et01', template_id: generatedTemplate.id, created_by: 'spoofed', status: 'open' }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const task = created.body.data.task;
    assert.equal(task.status, 'draft', '必须为草稿，不得自动下发');
    assert.equal(task.source_type, 'marketing');
    assert.equal(task.visibility, 'team');
    assert.equal(task.title, '拍摄宣传任务：孩子第一次下水怕水，教练用这 3 步安抚');
    assert.ok(task.detail.length <= 1000, `detail ${task.detail.length} 应 <= 1000`);
    assert.match(task.detail, /【拆解要点】/);
    assert.match(task.detail, /【口播摘要】/);
    assert.match(task.detail, /【分镜摘要】/);
    assert.match(task.detail, /【CTA】/);
    assert.equal(task.department, 'yongxun');
    assert.equal(task.department_label, '泳训部');
    assert.equal(task.topic_id, 'mt_seed_1');
    assert.equal(task.template_id, generatedTemplate.id);
    assert.equal(task.channel_code, 'XHS-ET01');
    assert.equal(task.due_date, '2026-12-30');
    assert.equal(task.created_by, 'demo_marketing', 'created_by 由服务端注入，忽略伪造字段');
    assert.equal(task.created_by_name, '市场部示例');
    assert.equal(task.topic_title, '孩子第一次下水怕水，教练用这 3 步安抚');
    assert.equal(task.template_name, generatedTemplate.name);
    assert.equal(task.channel_campaign, '小红书 · 儿童泳训');
    assert.equal(task.assignee_user_id, '');
    assert.equal(task.submit_note, '');
    assert.equal(task.review_note, '');

    // 出现在宣传任务列表/草稿计数，不增加进行中数量
    const bootAfter = await marketing.request('/api/marketing/bootstrap');
    assert.equal(bootAfter.body.data.taskCounts.draft, draftBefore + 1);
    assert.equal(bootAfter.body.data.taskCounts.open, openBefore, '不得自动下发为进行中');
    const listed = bootAfter.body.data.tasks.find((item) => item.id === task.id);
    assert.ok(listed, '草稿应出现在宣传任务列表');
    assert.equal(listed.status, 'draft');
    const tasksApi = await marketing.request('/api/marketing/tasks');
    assert.equal(tasksApi.status, 200);
    assert.ok(tasksApi.body.data.items.some((item) => item.id === task.id && item.status === 'draft'));
    assert.equal(tasksApi.body.data.counts.open, openBefore);

    // 省略 template_id 时默认使用该选题已生成的模板
    const defaultTpl = await marketing.request('/api/marketing/topics/mt_seed_1/generate-task-draft', {
      method: 'POST', body: { department: 'yongxun', channel_code: 'XHS-ET01' }
    });
    assert.equal(defaultTpl.status, 200, JSON.stringify(defaultTpl.body));
    assert.equal(defaultTpl.body.data.task.template_id, generatedTemplate.id);
    assert.equal(defaultTpl.body.data.task.department, 'yongxun');
    assert.equal(defaultTpl.body.data.task.due_date, null);

    // 总监也不能把泳训选题下发给会籍
    const adminCreated = await admin.request('/api/marketing/topics/mt_seed_1/generate-task-draft', {
      method: 'POST', body: { department: 'huiji', channel_code: 'DY-HJ01' }
    });
    assert.equal(adminCreated.status, 400);
    assert.equal(adminCreated.body.field, 'topic_id');

    const draftUrl = '/api/marketing/topics/mt_seed_1/generate-task-draft';
    const intent = { department: 'yongxun', channel_code: 'XHS-ET01',
      request_id: 'a7ed8a39-cc13-4efd-90d2-6f261dee5b03' };
    const [first, second] = await Promise.all([marketing, marketing].map(client =>
      client.request(draftUrl, { method: 'POST', body: intent })));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.data.task.id, second.body.data.task.id);
    const replay = await marketing.request(draftUrl, { method: 'POST', body: intent });
    assert.equal(replay.body.data.task.id, first.body.data.task.id);
    const newDraft = await marketing.request(draftUrl, { method: 'POST',
      body: { ...intent, request_id: 'c3094a43-1cf2-4969-bb63-2c3d367da005' } });
    assert.notEqual(first.body.data.task.id, newDraft.body.data.task.id);

    const draftPath = `/api/marketing/tasks/${first.body.data.task.id}`;
    const yongxun = await loginClient(srv.base, DEMO_ACCOUNTS.managerMobile.phone, TEST_PASSWORD);
    const huiji = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone, TEST_PASSWORD);
    const published = await marketing.request(draftPath, { method: 'PATCH', body: { action: 'publish' } });
    assert.equal(published.body.data.task.status, 'open');
    assert.equal((await huiji.request(draftPath + '/submit', { method: 'POST', body: { submitNote: '越权尝试' } })).status, 403);
    assert.equal((await yongxun.request(draftPath + '/submit', { method: 'POST', body: { submitNote: '已完成拍摄', evidence: '合成素材' } })).body.data.task.status, 'pending_review');
    assert.equal((await admin.request(draftPath + '/review', { method: 'POST', body: { decision: 'approve' } })).body.data.task.status, 'done');
    const postHandoffReplay = await marketing.request(draftUrl, { method: 'POST', body: intent });
    assert.equal(postHandoffReplay.body.data.task.status, 'done');

    // 超长标题/超长模板内容：标题 <=160 且保留前缀，detail <=1000
    const longTitle = '超长选题标题'.repeat(30).slice(0, 160);
    const longTopicRes = await marketing.request('/api/marketing/topics', {
      method: 'POST',
      body: { title: longTitle, source_type: 'manual', platform: 'douyin', business_line: 'general', notes: '长'.repeat(2000) }
    });
    assert.equal(longTopicRes.status, 200, JSON.stringify(longTopicRes.body));
    const longTopic = longTopicRes.body.data.topic;
    assert.equal(longTopic.title.length, 160);
    const longBreakdown = await marketing.request(`/api/marketing/topics/${longTopic.id}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
    assert.equal(longBreakdown.status, 200, JSON.stringify(longBreakdown.body));
    const longTpl = longBreakdown.body.data.template;
    assert.ok(longTpl.name.length <= 120, `模板名 ${longTpl.name.length} 应 <= 120`);
    const longDraft = await marketing.request(`/api/marketing/topics/${longTopic.id}/generate-task-draft`, {
      method: 'POST', body: { department: 'general', due_date: '2026-12-31', channel_code: 'PYQ-01', template_id: longTpl.id }
    });
    assert.equal(longDraft.status, 200, JSON.stringify(longDraft.body));
    const longTask = longDraft.body.data.task;
    assert.ok(longTask.title.length <= 160, `标题 ${longTask.title.length} 应 <= 160`);
    assert.equal(longTask.title.startsWith('拍摄宣传任务：'), true);
    assert.ok(longTask.detail.length <= 1000, `说明 ${longTask.detail.length} 应 <= 1000`);
    assert.ok(JSON.stringify(longTpl.structure).length <= 12000);
  } finally {
    await srv.close();
    await mockAi.close();
  }
});

test('N11 进行中的 AI 拆解跨越选题撤回边界：暂停期间归属人收回私有，恢复后 403 TOPIC_ACCESS_REVOKED 且不落库不返回生成正文', async () => {
  const generated = generateTemplateFallback({ topic: { business_line: 'general' } });
  let releaseBridge;
  const keepPaused = new Promise((resolve) => { releaseBridge = resolve; });
  let signalArrived;
  const bridgeArrived = new Promise((resolve) => { signalArrived = resolve; });
  let generateCalls = 0;
  const srv = await startServer({ configOverrides: {
    marketingAiBridge: {
      async generate() {
        generateCalls += 1;
        signalArrived();
        await keepPaused;
        return { result: generated };
      }
    }
  } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, '13800000007', TEST_PASSWORD);
    const created = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R3 撤回竞态收藏', source_type: 'collection', platform: 'douyin',
      platform_item_id: 'r3-race-item', source_url: 'https://example.com/r3/race', business_line: 'general'
    } });
    assert.equal(created.status, 200, JSON.stringify(created.body).slice(0, 200));
    const topicId = created.body.data.topic.id;
    assert.equal(created.body.data.topic.visibility, 'private');
    const shared = await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(shared.status, 200, JSON.stringify(shared.body).slice(0, 200));
    const pending = peer.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
    await Promise.race([
      bridgeArrived,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`bridge not reached: ${generateCalls}`)), 5000))
    ]);
    const unshared = await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(unshared.status, 200, JSON.stringify(unshared.body).slice(0, 200));
    assert.equal(unshared.body.data.topic.visibility, 'private');
    releaseBridge();
    const res = await pending;
    assert.equal(res.status, 403, JSON.stringify(res.body).slice(0, 240));
    assert.equal(res.body.code, 'TOPIC_ACCESS_REVOKED');
    assert.equal(res.body.data, undefined, '撤回后绝不返回生成正文/模板');
    assert.equal(res.text.includes('AI拆解·'), false);
    assert.equal(JSON.stringify(res.body).includes('body_md'), false);
    const ownerTpls = await owner.request('/api/marketing/templates');
    const peerTpls = await peer.request('/api/marketing/templates');
    assert.equal((ownerTpls.body.data.items || []).some((item) => item.source_asset === `topic:${topicId}`), false, '失败请求不得留下新模板');
    assert.equal((peerTpls.body.data.items || []).some((item) => item.source_asset === `topic:${topicId}`), false);
    const again = await peer.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(again.status, 403, '撤回后该同事后续请求 403');
    assert.equal(generateCalls >= 1, true);
  } finally {
    releaseBridge();
    await srv.close();
  }
});

test('R3-01 归属人与非归属同事并发合并同一 AI 拆解：中途撤回后同事 403 无正文，归属人 200 私有模板', async () => {
  const generated = generateTemplateFallback({ topic: { business_line: 'general' } });
  let gate = { arrived: Promise.resolve(), signal: () => {}, release: () => {} };
  const makeGate = () => {
    let signal;
    let release;
    const arrived = new Promise((resolve) => { signal = resolve; });
    const promise = new Promise((resolve) => { release = resolve; });
    gate = { arrived, signal, release, promise };
    return gate;
  };
  let generateCalls = 0;
  const srv = await startServer({ configOverrides: {
    marketingAiBridge: {
      async generate() {
        generateCalls += 1;
        const current = gate;
        current.signal();
        await current.promise;
        return { result: generated };
      }
    }
  } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    async function setUpTopic(suffix) {
      const created = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: `R3-01 并发撤回 ${suffix}`, source_type: 'collection', platform: 'douyin',
        platform_item_id: `r3-01-${suffix}`, source_url: `https://example.com/r3/01/${suffix}`, business_line: 'general'
      } });
      assert.equal(created.status, 200, JSON.stringify(created.body).slice(0, 200));
      const topicId = created.body.data.topic.id;
      assert.equal((await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: true } })).status, 200);
      return topicId;
    }
    const breakdown = (client, topicId) => client.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });

    // 场景 A：归属人先发（执行保存者=归属人），同事合并同一 promise；撤回后同事不得拿到私有模板与正文
    const topicA = await setUpTopic('owner-first');
    const gateA = makeGate();
    const ownerA = breakdown(owner, topicA);
    await Promise.race([gateA.arrived, new Promise((_, reject) => setTimeout(() => reject(new Error('owner bridge not reached')), 4000))]);
    const peerA = breakdown(peer, topicA);
    await new Promise((resolve) => setTimeout(resolve, 40)); // 等待同事请求合并到进行中的 pending promise
    const unshareA = await owner.request(`/api/marketing/topics/${topicA}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(unshareA.status, 200);
    assert.equal(unshareA.body.data.topic.visibility, 'private');
    gateA.release();
    const [ownerResA, peerResA] = await Promise.all([ownerA, peerA]);
    assert.equal(ownerResA.status, 200, JSON.stringify(ownerResA.body).slice(0, 240));
    assert.equal(ownerResA.body.data.template.visibility, 'private');
    assert.equal(ownerResA.body.data.template.owner_id, 'demo_marketing');
    assert.ok(ownerResA.body.data.template.body_md.length > 0);
    assert.equal(peerResA.status, 403, JSON.stringify(peerResA.body).slice(0, 240));
    assert.equal(peerResA.body.code, 'TOPIC_ACCESS_REVOKED');
    assert.equal(peerResA.body.data, undefined);
    assert.equal(peerResA.text.includes('AI拆解·'), false);
    assert.equal(peerResA.text.includes('body_md'), false);
    assert.equal(peerResA.text.includes('hook3s'), false);
    assert.equal(generateCalls, 1);
    const ownerTplsA = await owner.request('/api/marketing/templates');
    const savedA = (ownerTplsA.body.data.items || []).filter((item) => item.source_asset === `topic:${topicA}`);
    assert.equal(savedA.length, 1);
    assert.equal(savedA[0].visibility, 'private');
    assert.equal(savedA[0].owner_id, 'demo_marketing');

    // 场景 B：非归属同事先发（执行保存者=同事），归属人合并同一 promise；撤回后同事 403，归属人以自身身份重试得到 200 私有模板
    const topicB = await setUpTopic('peer-first');
    const gateB = makeGate();
    const peerB = breakdown(peer, topicB);
    await Promise.race([gateB.arrived, new Promise((_, reject) => setTimeout(() => reject(new Error('peer bridge not reached')), 4000))]);
    const ownerB = breakdown(owner, topicB);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const unshareB = await owner.request(`/api/marketing/topics/${topicB}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(unshareB.status, 200);
    gateB.release();
    const [peerResB, ownerResB] = await Promise.all([peerB, ownerB]);
    assert.equal(peerResB.status, 403, JSON.stringify(peerResB.body).slice(0, 240));
    assert.equal(peerResB.body.code, 'TOPIC_ACCESS_REVOKED');
    assert.equal(peerResB.body.data, undefined);
    assert.equal(peerResB.text.includes('AI拆解·'), false);
    assert.equal(peerResB.text.includes('body_md'), false);
    assert.equal(ownerResB.status, 200, JSON.stringify(ownerResB.body).slice(0, 240));
    assert.equal(ownerResB.body.data.template.visibility, 'private');
    assert.equal(ownerResB.body.data.template.owner_id, 'demo_marketing');
    assert.ok(ownerResB.body.data.template.body_md.length > 0);
    assert.equal(generateCalls, 3, '场景A 1 次 + 场景B同事执行 1 次 + 归属人重试 1 次，不写入同事视角的过期响应');
    const ownerTplsB = await owner.request('/api/marketing/templates');
    const savedB = (ownerTplsB.body.data.items || []).filter((item) => item.source_asset === `topic:${topicB}`);
    assert.equal(savedB.length, 1);
    assert.equal(savedB[0].visibility, 'private');
    assert.equal(savedB[0].owner_id, 'demo_marketing');
  } finally {
    gate.release();
    await srv.close();
  }
});

test('R3-01 复用已有拆解返回路径按最新选题状态复核：撤回后非归属同事 403 不返回旧正文，归属人 200', async () => {
  let pause = null;
  const srv = await startServer({ wrapMarketingStore: (base) => ({
    ...base,
    async listTemplates() {
      if (pause) {
        const current = pause;
        pause = null;
        current.entered();
        await current.promise;
      }
      return base.listTemplates();
    }
  }) });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const created = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R3-01 复用路径撤回', source_type: 'collection', platform: 'douyin',
      platform_item_id: 'r3-01-reuse', source_url: 'https://example.com/r3/01/reuse', business_line: 'general'
    } });
    assert.equal(created.status, 200);
    const topicId = created.body.data.topic.id;
    assert.equal((await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: true } })).status, 200);
    const first = await owner.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
    assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 240));
    const templateId = first.body.data.template.id;
    const firstBody = first.body.data.template.body_md;
    assert.ok(firstBody.length > 0);
    let entered;
    let release;
    const enteredPromise = new Promise((resolve) => { entered = resolve; });
    const gatePromise = new Promise((resolve) => { release = resolve; });
    pause = { entered, promise: gatePromise };
    const peerPending = peer.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
    await Promise.race([enteredPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('reuse path not paused')), 4000))]);
    const unshare = await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(unshare.status, 200);
    assert.equal(unshare.body.data.topic.visibility, 'private');
    release();
    const peerRes = await peerPending;
    assert.equal(peerRes.status, 403, JSON.stringify(peerRes.body).slice(0, 240));
    assert.equal(peerRes.body.code, 'TOPIC_ACCESS_REVOKED');
    assert.equal(peerRes.body.data, undefined);
    assert.equal(peerRes.text.includes('AI拆解·'), false);
    assert.equal(peerRes.text.includes('body_md'), false);
    assert.equal(peerRes.text.includes(firstBody.slice(0, 24)), false, '撤回后不得回传已存私有拆解正文');
    const ownerRes = await owner.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(ownerRes.status, 200, JSON.stringify(ownerRes.body).slice(0, 240));
    assert.equal(ownerRes.body.data.template.id, templateId);
    assert.equal(ownerRes.body.data.template.visibility, 'private');
    assert.equal(ownerRes.body.data.template.body_md, firstBody);
    assert.equal(ownerRes.body.data.updated, false);
  } finally {
    await srv.close();
  }
});

test('R3-06 同选题已有手写模板时触发 AI 拆解：新建 AI 模板且手写模板逐字段保持不变', async () => {
  const srv = await startServer();
  try {
    const marketing = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const createdTopic = await marketing.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R3-06 手写模板保护', source_type: 'manual', platform: 'douyin', business_line: 'general'
    } });
    assert.equal(createdTopic.status, 200, JSON.stringify(createdTopic.body).slice(0, 200));
    const topicId = createdTopic.body.data.topic.id;
    const manualCreated = await marketing.request('/api/marketing/templates', { method: 'POST', body: {
      name: '手写口播模板（非AI）', platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
      source_asset: `topic:${topicId}`, body_md: '手写原正文：不得被 AI 拆解覆盖', structure: { hook: '手写结构', cta: '手写行动引导' }
    } });
    assert.equal(manualCreated.status, 200, JSON.stringify(manualCreated.body).slice(0, 200));
    const manualId = manualCreated.body.data.template.id;
    const listBefore = await marketing.request('/api/marketing/templates');
    const manualBefore = (listBefore.body.data.items || []).find((item) => item.id === manualId);
    assert.ok(manualBefore);
    assert.equal(manualBefore.name, '手写口播模板（非AI）');
    const breakdown = await marketing.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
    assert.equal(breakdown.status, 200, JSON.stringify(breakdown.body).slice(0, 240));
    const aiTemplate = breakdown.body.data.template;
    assert.notEqual(aiTemplate.id, manualId, 'AI 拆解必须新建独立模板，不得复用/覆盖手写模板');
    assert.equal(aiTemplate.name.startsWith(MARKETING_AI_TEMPLATE_PREFIX), true);
    assert.equal(aiTemplate.source_asset, `topic:${topicId}`);
    const listAfter = await marketing.request('/api/marketing/templates');
    const manualAfter = (listAfter.body.data.items || []).find((item) => item.id === manualId);
    assert.deepEqual(manualAfter, manualBefore, '手写模板所有字段必须保持不变');
    const aiItems = (listAfter.body.data.items || []).filter((item) => item.source_asset === `topic:${topicId}` && item.name.startsWith(MARKETING_AI_TEMPLATE_PREFIX));
    assert.equal(aiItems.length, 1);
    assert.equal(aiItems[0].id, aiTemplate.id);
    // 再次重做 AI 拆解只更新 AI 模板，仍不触碰手写模板
    const redo = await marketing.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: { fallback: true, regenerate: true } });
    assert.equal(redo.status, 200);
    assert.equal(redo.body.data.updated, true);
    assert.equal(redo.body.data.template.id, aiTemplate.id);
    const listFinal = await marketing.request('/api/marketing/templates');
    assert.deepEqual((listFinal.body.data.items || []).find((item) => item.id === manualId), manualBefore, '重做 AI 拆解后手写模板仍逐字段不变');
  } finally {
    await srv.close();
  }
});

test('R4-03 团队 AI 拆解参考池严守团队可见边界：归属人私有手写模板的标题/ID/正文绝不进入团队拆解', async () => {
  const privateId = 'ml_r403_private_manual';
  const privateTitle = 'R4-03 私有手写参考标题·仅本人可见';
  const privateBody = 'R4-03 私有手写正文哨兵';
  const generated = generateTemplateFallback({ topic: { business_line: 'huiji' } });
  const srv = await startServer({
    wrapMarketingStore: (base) => {
      base._db.templates.push({
        id: privateId, name: privateTitle, platform: 'douyin', format: '分镜', business_line: 'huiji', status: 'active',
        structure: { hook: 'R4-03 私有结构哨兵' }, body_md: privateBody, source_asset: 'topic:r403-nonexistent-private-topic',
        visibility: 'private', owner_id: 'demo_marketing', updated_by: '市场部示例',
        created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', seq: 1
      });
      return base;
    },
    configOverrides: { marketingAiBridge: { async generate() { return { result: generated }; } } }
  });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const ownerTemplates = await owner.request('/api/marketing/templates');
    assert.equal(ownerTemplates.status, 200);
    assert.equal((ownerTemplates.body.data.items || []).some((item) => item.id === privateId), true, '归属人本人应能看到自己的私有手写模板');
    const assertNoPrivateReference = (template, surfaces, label) => {
      assert.notEqual(template.structure.meta.referenceTemplateId, privateId, `${label} 不得引用私有模板 ID`);
      assert.notEqual(template.structure.meta.referenceTemplateName, privateTitle, `${label} 不得引用私有模板标题`);
      for (const surface of surfaces) {
        assert.equal(String(surface).includes(privateId), false, `${label} 不得出现私有模板 ID`);
        assert.equal(String(surface).includes(privateTitle), false, `${label} 不得出现私有模板标题`);
        assert.equal(String(surface).includes(privateBody), false, `${label} 不得出现私有模板正文`);
      }
    };

    // 归属人为团队选题生成 AI 拆解：私有手写模板即使同业务线同平台同分镜且语义上更匹配，也不得进入参考池
    const teamCreated = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R4-03 团队选题 AI 拆解', source_type: 'manual', platform: 'douyin', business_line: 'huiji'
    } });
    assert.equal(teamCreated.status, 200, JSON.stringify(teamCreated.body).slice(0, 200));
    const teamTopicId = teamCreated.body.data.topic.id;
    const teamBreakdown = await owner.request(`/api/marketing/topics/${teamTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(teamBreakdown.status, 200, JSON.stringify(teamBreakdown.body).slice(0, 240));
    const teamTpl = teamBreakdown.body.data.template;
    assert.equal(teamTpl.visibility, 'team');
    assert.equal(teamTpl.structure.meta.referenceTemplateId, 'ml_seed_douyin_oral', '团队拆解只能参考团队可见模板');
    assertNoPrivateReference(teamTpl, [teamTpl.body_md, JSON.stringify(teamTpl.structure), teamBreakdown.text], '归属人生成的团队拆解');
    const peerBoot = await peer.request('/api/marketing/bootstrap');
    const peerTpl = (peerBoot.body.data.templates || []).find((item) => item.id === teamTpl.id);
    assert.ok(peerTpl && peerTpl.source_asset === `topic:${teamTopicId}`, '非归属同事应可读取团队拆解');
    assertNoPrivateReference(peerTpl, [peerTpl.body_md, JSON.stringify(peerTpl.structure), peerBoot.text], '非归属同事读取团队拆解');

    // admin 触发团队选题同样只参考团队可见模板
    const adminCreated = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R4-03 管理员触发团队拆解', source_type: 'manual', platform: 'douyin', business_line: 'huiji'
    } });
    assert.equal(adminCreated.status, 200);
    const adminTopicId = adminCreated.body.data.topic.id;
    const adminBreakdown = await admin.request(`/api/marketing/topics/${adminTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(adminBreakdown.status, 200, JSON.stringify(adminBreakdown.body).slice(0, 240));
    assertNoPrivateReference(adminBreakdown.body.data.template, [adminBreakdown.body.data.template.body_md, JSON.stringify(adminBreakdown.body.data.template.structure), adminBreakdown.text], 'admin 触发的团队拆解');

    // 私有收藏先拆解再分享到团队：分享后的团队拆解同样不暴露任何私有参考元数据
    const privateCreated = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R4-03 私有收藏先拆解再分享', source_type: 'collection', platform: 'douyin',
      platform_item_id: 'r4-03-private-then-share', source_url: 'https://example.com/r4/03/share', business_line: 'huiji'
    } });
    assert.equal(privateCreated.status, 200, JSON.stringify(privateCreated.body).slice(0, 200));
    const privateTopicId = privateCreated.body.data.topic.id;
    assert.equal(privateCreated.body.data.topic.visibility, 'private');
    const privateBreakdown = await owner.request(`/api/marketing/topics/${privateTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(privateBreakdown.status, 200, JSON.stringify(privateBreakdown.body).slice(0, 240));
    assertNoPrivateReference(privateBreakdown.body.data.template, [privateBreakdown.body.data.template.body_md, JSON.stringify(privateBreakdown.body.data.template.structure), privateBreakdown.text], '私有收藏拆解');
    const shared = await owner.request(`/api/marketing/topics/${privateTopicId}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(shared.status, 200, JSON.stringify(shared.body).slice(0, 200));
    const peerAfterShare = await peer.request('/api/marketing/bootstrap');
    const sharedTpl = (peerAfterShare.body.data.templates || []).find((item) => item.source_asset === `topic:${privateTopicId}`);
    assert.ok(sharedTpl && sharedTpl.visibility === 'team', '分享后团队同事应可读取该拆解');
    assertNoPrivateReference(sharedTpl, [sharedTpl.body_md, JSON.stringify(sharedTpl.structure), peerAfterShare.text], '分享后的团队拆解');
  } finally {
    await srv.close();
  }
});

test('R5-03 生成期间参考选题被撤回：正常与降级路径下新团队拆解均零私有参考标题/ID/正文泄露', async () => {
  const generated = generateTemplateFallback({ topic: { business_line: 'general' } });
  let gate = null;
  let bridgeMode = 'result';
  let generateCalls = 0;
  let storeRef = null;
  const makeGate = () => {
    let signal;
    let release;
    const arrived = new Promise((resolve) => { signal = resolve; });
    const promise = new Promise((resolve) => { release = resolve; });
    gate = { arrived, signal, release, promise };
    return gate;
  };
  const srv = await startServer({
    wrapMarketingStore: (base) => { storeRef = base; return base; },
    configOverrides: {
      marketingAiBridge: {
        async generate() {
          generateCalls += 1;
          const current = gate;
          if (current) { current.signal(); await current.promise; }
          if (bridgeMode === 'throw') throw new Error('R5-03 synthetic upstream down');
          return { result: generated };
        }
      }
    }
  });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const assertNoMarkers = (surfaces, markers, label) => {
      for (const surface of surfaces) {
        for (const marker of markers) {
          assert.equal(String(surface).includes(marker), false, `${label} 不得出现私有参考标记 ${marker}`);
        }
      }
    };
    async function createReference(suffix, title, body) {
      const topicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: `R5-03 参考选题 ${suffix}`, source_type: 'collection', platform: 'douyin',
        platform_item_id: `r5-03-ref-${suffix}`, source_url: `https://example.com/r5/03/ref/${suffix}`, business_line: 'general'
      } });
      assert.equal(topicRes.status, 200, JSON.stringify(topicRes.body).slice(0, 200));
      const refTopicId = topicRes.body.data.topic.id;
      const shared = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(shared.status, 200, JSON.stringify(shared.body).slice(0, 200));
      const tplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
        name: title, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        source_asset: `topic:${refTopicId}`, body_md: body, structure: { hook: `${suffix} 参考结构` }
      } });
      assert.equal(tplRes.status, 200, JSON.stringify(tplRes.body).slice(0, 200));
      const template = tplRes.body.data.template;
      assert.equal(template.visibility, 'team');
      return { refTopicId, template };
    }
    async function runScenario(suffix, title, body, { degraded }) {
      const reference = await createReference(suffix, title, body);
      const peerBefore = await peer.request('/api/marketing/templates');
      assert.equal((peerBefore.body.data.items || []).some((item) => item.id === reference.template.id), true, '撤回前参考模板应对同事可见');
      const targetRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: `R5-03 团队目标选题 ${suffix}`, source_type: 'manual', platform: 'douyin', business_line: 'general'
      } });
      assert.equal(targetRes.status, 200, JSON.stringify(targetRes.body).slice(0, 200));
      const targetTopicId = targetRes.body.data.topic.id;
      bridgeMode = degraded ? 'throw' : 'result';
      const g = makeGate();
      const pending = owner.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, {
        method: 'POST', body: { manualTranscript: `R5-03 ${suffix} 口播文本`, ...(degraded ? { fallback: true } : {}) }
      });
      await Promise.race([g.arrived, new Promise((_, reject) => setTimeout(() => reject(new Error('R5-03 bridge not reached')), 4000))]);
      const unshare = await owner.request(`/api/marketing/topics/${reference.refTopicId}/share`, { method: 'POST', body: { shared: false } });
      assert.equal(unshare.status, 200, JSON.stringify(unshare.body).slice(0, 200));
      assert.equal(unshare.body.data.topic.visibility, 'private');
      const peerAfterRetract = await peer.request('/api/marketing/templates');
      assert.equal((peerAfterRetract.body.data.items || []).some((item) => item.id === reference.template.id), false, '参考选题撤回后参考模板应从同事列表消失');
      gate = null;
      g.release();
      const res = await pending;
      assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 240));
      const tpl = res.body.data.template;
      assert.equal(tpl.visibility, 'team');
      if (degraded) assert.equal(res.body.data.degraded, true);
      const markers = [reference.template.id, title, body];
      assertNoMarkers([res.text, JSON.stringify(tpl.structure), String(tpl.body_md || '')], markers, `R5-03 ${suffix} 生成响应`);
      assert.equal('referenceTemplateId' in tpl.structure.meta, false);
      assert.equal('referenceTemplateName' in tpl.structure.meta, false);
      assert.equal(String(tpl.body_md || '').includes('参考模板'), false);
      assert.equal(tpl.structure.meta.topicId, targetTopicId, '其他元数据保持完整');
      const raw = storeRef.getTemplate(tpl.id);
      assertNoMarkers([JSON.stringify(raw)], markers, `R5-03 ${suffix} 持久化记录`);
      const peerList = await peer.request('/api/marketing/templates');
      const peerBoot = await peer.request('/api/marketing/bootstrap');
      const peerReuse = await peer.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(peerReuse.status, 200, JSON.stringify(peerReuse.body).slice(0, 200));
      assertNoMarkers([peerList.text, peerBoot.text, peerReuse.text], markers, `R5-03 ${suffix} 同事读取`);
      const peerTpl = (peerList.body.data.items || []).find((item) => item.id === tpl.id);
      assert.ok(peerTpl && peerTpl.visibility === 'team');
      assert.equal('referenceTemplateId' in peerTpl.structure.meta, false);
      assert.equal('referenceTemplateName' in peerTpl.structure.meta, false);
      assert.equal(String(peerTpl.body_md || '').includes(title), false);
    }
    await runScenario('normal', 'R5-03 私有参考标题·正常路径', 'R5-03 私有参考正文·正常路径', { degraded: false });
    await runScenario('fallback', 'R5-03 私有参考标题·降级路径', 'R5-03 私有参考正文·降级路径', { degraded: true });
    assert.equal(generateCalls, 2);
  } finally {
    if (gate) gate.release();
    await srv.close();
  }
});

test('R5-01 旧版跨引用记录在列表、复用、主动分享出口按读者权限脱敏且不影响归属人/admin', async () => {
  let storeRef = null;
  const srv = await startServer({ wrapMarketingStore: (base) => { storeRef = base; return base; } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const refTopicId = 'mt_r501_ref_topic';
    const refId = 'ml_r501_private_ref';
    const refTitle = 'R5-01 私有参考标题哨兵';
    const refBody = 'R5-01 私有参考正文哨兵';
    const oldTeamTopicId = 'mt_r501_old_team_topic';
    const oldPrivateTopicId = 'mt_r501_old_private_topic';
    const oldTeamTplId = 'ml_r501_old_team_tpl';
    const oldPrivateTplId = 'ml_r501_old_private_tpl';
    const stamp = '2026-12-26T00:00:00.000Z';
    const oldBody = (title) => [
      `# AI 拆解 · ${title}`, '',
      '> 生成方式：AI 生成（old） ｜ 生成人：市场部示例 ｜ 时间：2026-12-26T00:00:00.000Z',
      `> 参考模板：${refTitle}`, '',
      '## 抖音口播与分镜脚本', '', '### 标题', '旧版生成标题', ''
    ].join('\n');
    const oldMeta = (topicId, topicTitle) => ({
      mode: 'ai', degraded: false, provider: 'old', model: 'old', topicId, topicTitle, targetBusinessLine: 'general', sourceKey: 'old',
      referenceTemplateId: refId, referenceTemplateName: refTitle,
      generatedAt: stamp, generatedBy: 'demo_marketing', generatedByName: '市场部示例'
    });
    const oldStructure = (topicId, topicTitle) => ({
      breakdown: { hook3s: ['旧版生成钩子'], structure: ['旧版生成结构'] },
      script: { title: '旧版生成标题', oralScript: '旧版生成口播', storyboard: [], cta: '' },
      meta: oldMeta(topicId, topicTitle)
    });
    storeRef._db.topics.push(
      { id: refTopicId, title: 'R5-01 私有参考关联选题', source_type: 'collection', platform: 'douyin', platform_item_id: 'r5-01-ref-item', owner_id: 'demo_marketing', visibility: 'private', captured_by: 'demo_marketing', captured_by_name: '市场部示例', created_by: 'demo_marketing', created_by_name: '市场部示例', business_line: 'general', status: 'idea', shared_by: '', shared_at: null, captured_at: stamp, created_at: stamp, updated_at: stamp },
      { id: oldTeamTopicId, title: 'R5-01 旧团队选题', source_type: 'manual', platform: 'douyin', platform_item_id: '', owner_id: 'demo_marketing', visibility: 'team', captured_by: 'demo_marketing', captured_by_name: '市场部示例', created_by: 'demo_marketing', created_by_name: '市场部示例', business_line: 'general', status: 'idea', shared_by: 'demo_marketing', shared_at: stamp, captured_at: stamp, created_at: stamp, updated_at: stamp },
      { id: oldPrivateTopicId, title: 'R5-01 旧私有选题', source_type: 'collection', platform: 'douyin', platform_item_id: 'r5-01-old-private-item', source_url: 'https://example.com/r5/01/old-private', owner_id: 'demo_marketing', visibility: 'private', captured_by: 'demo_marketing', captured_by_name: '市场部示例', created_by: 'demo_marketing', created_by_name: '市场部示例', business_line: 'general', status: 'idea', shared_by: '', shared_at: null, captured_at: stamp, created_at: stamp, updated_at: stamp }
    );
    storeRef._db.templates.push(
      { id: refId, name: refTitle, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active', structure: { hook: 'R5-01 私有结构哨兵' }, body_md: refBody, source_asset: `topic:${refTopicId}`, visibility: 'private', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp },
      { id: oldTeamTplId, name: 'AI拆解·R5-01 旧团队记录', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active', structure: oldStructure(oldTeamTopicId, 'R5-01 旧团队选题'), body_md: oldBody('R5-01 旧团队选题'), source_asset: `topic:${oldTeamTopicId}`, visibility: 'team', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp },
      { id: oldPrivateTplId, name: 'AI拆解·R5-01 旧私有记录', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active', structure: oldStructure(oldPrivateTopicId, 'R5-01 旧私有选题'), body_md: oldBody('R5-01 旧私有选题'), source_asset: `topic:${oldPrivateTopicId}`, visibility: 'private', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp }
    );
    const markers = [refId, refTitle, refBody];
    const assertNoMarkers = (surfaces, label) => {
      for (const surface of surfaces) {
        for (const marker of markers) assert.equal(String(surface).includes(marker), false, `${label} 不得出现私有参考标记 ${marker}`);
      }
    };
    const assertClean = (tpl, label) => {
      assert.ok(tpl, `${label} 模板应存在`);
      assert.equal('referenceTemplateId' in tpl.structure.meta, false, `${label} 应剥离 referenceTemplateId`);
      assert.equal('referenceTemplateName' in tpl.structure.meta, false, `${label} 应剥离 referenceTemplateName`);
      assert.equal(String(tpl.body_md || '').includes('参考模板：'), false, `${label} 应清洗正文参考标注`);
      assert.equal(tpl.structure.meta.topicId, tpl.source_asset.slice('topic:'.length), `${label} 其他元数据保留`);
    };

    // 出口 1：列表/导出（bootstrap、templates）
    const peerList = await peer.request('/api/marketing/templates');
    const peerBoot = await peer.request('/api/marketing/bootstrap');
    assert.equal(peerList.status, 200);
    const peerOldTeam = (peerList.body.data.items || []).find((item) => item.id === oldTeamTplId);
    assertClean(peerOldTeam, '同事列表读取旧团队记录');
    assert.equal(peerOldTeam.visibility, 'team');
    assertNoMarkers([peerList.text, peerBoot.text], '同事列表/bootstrap');
    const peerExport = await peer.request('/api/marketing/export?resource=templates&format=json');
    assert.equal(peerExport.status, 200);
    assertNoMarkers([peerExport.text], '同事模板导出');
    const ownerList = await owner.request('/api/marketing/templates');
    const ownerOldTeam = (ownerList.body.data.items || []).find((item) => item.id === oldTeamTplId);
    assert.equal(ownerOldTeam.structure.meta.referenceTemplateId, refId, '归属人仍可查看自己的私有参考元数据');
    assert.equal(ownerOldTeam.structure.meta.referenceTemplateName, refTitle);
    assert.equal(ownerOldTeam.body_md.includes(`> 参考模板：${refTitle}`), true);
    const adminList = await admin.request('/api/marketing/templates');
    const adminOldTeam = (adminList.body.data.items || []).find((item) => item.id === oldTeamTplId);
    assert.equal(adminOldTeam.structure.meta.referenceTemplateId, refId, 'admin 仍可查看私有参考元数据');

    // 出口 2：复用已有拆解
    const peerReuse = await peer.request(`/api/marketing/topics/${oldTeamTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(peerReuse.status, 200, JSON.stringify(peerReuse.body).slice(0, 200));
    const peerReuseTpl = peerReuse.body.data.template;
    assertClean(peerReuseTpl, '同事复用旧团队记录');
    assertNoMarkers([peerReuse.text], '同事复用旧团队记录');
    const ownerReuse = await owner.request(`/api/marketing/topics/${oldTeamTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(ownerReuse.status, 200, JSON.stringify(ownerReuse.body).slice(0, 200));
    assert.equal(ownerReuse.body.data.template.structure.meta.referenceTemplateId, refId, '归属人复用仍可看到私有参考元数据');

    // 出口 3：主动分享到团队时持久化清洗 + 分享后同事读取
    const shared = await owner.request(`/api/marketing/topics/${oldPrivateTopicId}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(shared.status, 200, JSON.stringify(shared.body).slice(0, 200));
    assert.equal(shared.body.data.topic.visibility, 'team');
    for (const row of [storeRef.getTemplate(oldPrivateTplId)]) {
      assert.equal(row.visibility, 'team');
      assertClean(row, '主动分享后持久化记录');
      assertNoMarkers([JSON.stringify(row)], '主动分享后持久化记录');
    }
    const peerAfterShare = await peer.request('/api/marketing/templates');
    const peerBootAfter = await peer.request('/api/marketing/bootstrap');
    const peerSharedTpl = (peerAfterShare.body.data.items || []).find((item) => item.id === oldPrivateTplId);
    assertClean(peerSharedTpl, '分享后同事列表读取旧私有记录');
    assert.equal(peerSharedTpl.visibility, 'team');
    assertNoMarkers([peerAfterShare.text, peerBootAfter.text], '分享后同事列表/bootstrap');
    const peerSharedReuse = await peer.request(`/api/marketing/topics/${oldPrivateTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(peerSharedReuse.status, 200, JSON.stringify(peerSharedReuse.body).slice(0, 200));
    assertClean(peerSharedReuse.body.data.template, '分享后同事复用旧私有记录');
    assertNoMarkers([peerSharedReuse.text], '分享后同事复用旧私有记录');
    const ownerAfterShare = await owner.request('/api/marketing/templates');
    const ownerSharedTpl = (ownerAfterShare.body.data.items || []).find((item) => item.id === oldPrivateTplId);
    assertClean(ownerSharedTpl, '分享持久化清洗后归属人读取');
  } finally {
    await srv.close();
  }
});

test('R6-01/R6-02 模板写接口响应按读者参考权限清洗，非归属同事更名/改正文保留隐藏参考信息', async () => {
  let storeRef = null;
  const srv = await startServer({ wrapMarketingStore: (base) => { storeRef = base; return base; } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const refTitle = 'R6-01 私有参考标题哨兵';
    const refBody = 'R6-01 私有参考正文哨兵';
    // 归属人创建参考选题并分享为团队可见，再建立关联该选题的团队参考模板
    const refTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R6-01 参考选题', source_type: 'collection', platform: 'douyin',
      platform_item_id: 'r6-01-ref-item', source_url: 'https://example.com/r6/01/ref', business_line: 'huiji'
    } });
    assert.equal(refTopicRes.status, 200, JSON.stringify(refTopicRes.body).slice(0, 200));
    const refTopicId = refTopicRes.body.data.topic.id;
    const refShare = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(refShare.status, 200, JSON.stringify(refShare.body).slice(0, 200));
    const refTplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
      name: refTitle, platform: 'douyin', format: '分镜', business_line: 'huiji', status: 'active',
      source_asset: `topic:${refTopicId}`, body_md: refBody, structure: { hook: 'R6-01 私有参考结构哨兵' }
    } });
    assert.equal(refTplRes.status, 200, JSON.stringify(refTplRes.body).slice(0, 200));
    const refTpl = refTplRes.body.data.template;
    // 归属人为无关的目标团队选题生成拆解（最高分参考即上面创建的团队参考模板）
    const targetTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R6-01 团队目标选题', source_type: 'manual', platform: 'douyin', business_line: 'huiji'
    } });
    assert.equal(targetTopicRes.status, 200, JSON.stringify(targetTopicRes.body).slice(0, 200));
    const targetTopicId = targetTopicRes.body.data.topic.id;
    const breakdown = await owner.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
    assert.equal(breakdown.status, 200, JSON.stringify(breakdown.body).slice(0, 240));
    const generated = breakdown.body.data.template;
    assert.equal(generated.visibility, 'team');
    assert.equal(generated.structure.meta.referenceTemplateId, refTpl.id, '团队拆解应引用当时团队可见的参考模板');
    assert.equal(generated.structure.meta.referenceTemplateName, refTitle);
    assert.equal(String(generated.body_md).includes(`> 参考模板：${refTitle}`), true, '候选版正文应含参考模板标注行');
    assert.equal(String(generated.body_md).includes(refBody), false);
    // 撤回无关参考选题：参考模板随之私有，生成时已落库的团队拆解仍保留参考元数据与标注
    const retract = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(retract.status, 200, JSON.stringify(retract.body).slice(0, 200));
    assert.equal(retract.body.data.topic.visibility, 'private');
    assert.equal(storeRef.getTemplate(refTpl.id).visibility, 'private');
    const markers = [refTpl.id, refTitle, refBody];
    const assertNoMarkers = (surfaces, label) => {
      for (const surface of surfaces) {
        for (const marker of markers) assert.equal(String(surface).includes(marker), false, `${label} 不得出现私有参考标记 ${marker}`);
      }
    };
    const assertCleanView = (tpl, label) => {
      assert.ok(tpl, `${label} 模板应存在`);
      const structure = tpl.structure && typeof tpl.structure === 'object' ? tpl.structure : {};
      const meta = structure.meta && typeof structure.meta === 'object' ? structure.meta : {};
      assert.equal('referenceTemplateId' in meta, false, `${label} 应剥离 referenceTemplateId`);
      assert.equal('referenceTemplateName' in meta, false, `${label} 应剥离 referenceTemplateName`);
      assert.equal(String(tpl.body_md || '').includes('参考模板：'), false, `${label} 应清洗正文参考标注`);
      assert.equal(String(tpl.body_md || '').includes(refTitle), false, `${label} 不得含私有参考标题`);
      assertNoMarkers([JSON.stringify(tpl)], label);
    };
    const peerView = async (label) => {
      const list = await peer.request('/api/marketing/templates');
      assert.equal(list.status, 200, `${label} ${list.text.slice(0, 160)}`);
      assertNoMarkers([list.text], `${label} 同事列表`);
      return (list.body.data.items || []).find((item) => item.id === generated.id);
    };
    const assertPeerClean = async (label) => {
      const list = await peer.request('/api/marketing/templates');
      const boot = await peer.request('/api/marketing/bootstrap');
      const exportJson = await peer.request('/api/marketing/export?resource=templates&format=json');
      assert.equal(list.status, 200);
      assert.equal(boot.status, 200);
      assert.equal(exportJson.status, 200);
      const tpl = (list.body.data.items || []).find((item) => item.id === generated.id);
      assertCleanView(tpl, `${label} 同事列表`);
      assertNoMarkers([list.text, boot.text, exportJson.text], `${label} 同事读取出口`);
    };
    const assertAuthorizedRetained = async (expectAnnotation, label) => {
      for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
        const list = await client.request('/api/marketing/templates');
        assert.equal(list.status, 200);
        const tpl = (list.body.data.items || []).find((item) => item.id === generated.id);
        assert.ok(tpl, `${label} ${who} 应能读取该团队拆解`);
        assert.equal(tpl.structure.meta.referenceTemplateId, refTpl.id, `${label} ${who} 保留参考 ID`);
        assert.equal(tpl.structure.meta.referenceTemplateName, refTitle, `${label} ${who} 保留参考标题`);
        if (expectAnnotation) assert.equal(tpl.body_md.includes(`> 参考模板：${refTitle}`), true, `${label} ${who} 保留正文参考标注`);
        const raw = storeRef.getTemplate(generated.id);
        assert.equal(raw.structure.meta.referenceTemplateId, refTpl.id, `${label} 落库保留参考 ID`);
        assert.equal(raw.structure.meta.referenceTemplateName, refTitle, `${label} 落库保留参考标题`);
        if (expectAnnotation) assert.equal(String(raw.body_md).includes(`> 参考模板：${refTitle}`), true, `${label} 落库保留正文参考标注`);
      }
    };

    // 编辑前基线：同事脱敏，归属人/管理员完整
    assertCleanView(await peerView('编辑前'), '编辑前同事视图');
    await assertPeerClean('编辑前');
    await assertAuthorizedRetained(true, '编辑前');

    // 场景 1：非归属同事只传 {name} 更名（R6-01 响应清洗 + R6-02 保留隐藏参考）
    const renameOnly = await peer.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, {
      method: 'PATCH', body: { name: 'AI拆解·R6 仅更名' }
    });
    assert.equal(renameOnly.status, 200, renameOnly.text.slice(0, 240));
    assert.equal(renameOnly.body.data.template.name, 'AI拆解·R6 仅更名');
    assertCleanView(renameOnly.body.data.template, 'PATCH {name} 响应');
    assertNoMarkers([renameOnly.text], 'PATCH {name} 响应');
    await assertAuthorizedRetained(true, 'PATCH {name} 后');
    await assertPeerClean('PATCH {name} 后');

    // 场景 2：非归属同事提交完整脱敏表单（与 TemplateFormModal 一致：改名 + body_md/structure 等全字段）
    const peerForm = await peerView('完整表单读取');
    assert.ok(peerForm);
    const formPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, { method: 'PATCH', body: {
      name: 'AI拆解·R6 表单更名', platform: peerForm.platform, format: peerForm.format, business_line: peerForm.business_line,
      body_md: peerForm.body_md, source_asset: peerForm.source_asset, structure: peerForm.structure, status: peerForm.status
    } });
    assert.equal(formPatch.status, 200, formPatch.text.slice(0, 240));
    assert.equal(formPatch.body.data.template.name, 'AI拆解·R6 表单更名');
    assertCleanView(formPatch.body.data.template, 'PATCH 完整脱敏表单响应');
    assertNoMarkers([formPatch.text], 'PATCH 完整脱敏表单响应');
    await assertAuthorizedRetained(true, 'PATCH 完整脱敏表单后');
    await assertPeerClean('PATCH 完整脱敏表单后');

    // 场景 3：非归属同事实质修改正文：新正文生效、响应零私有参考、隐藏元数据保留
    const peerFormBody = await peerView('实质改正文读取');
    const editedBody = `${peerFormBody.body_md}\n\n## R6-02 同事实质改写正文`;
    const bodyEdit = await peer.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, { method: 'PATCH', body: {
      name: peerFormBody.name, platform: peerFormBody.platform, format: peerFormBody.format, business_line: peerFormBody.business_line,
      body_md: editedBody, source_asset: peerFormBody.source_asset, structure: peerFormBody.structure, status: peerFormBody.status
    } });
    assert.equal(bodyEdit.status, 200, bodyEdit.text.slice(0, 240));
    assertCleanView(bodyEdit.body.data.template, 'PATCH 实质改正文响应');
    assertNoMarkers([bodyEdit.text], 'PATCH 实质改正文响应');
    assert.equal(bodyEdit.body.data.template.body_md.includes('R6-02 同事实质改写正文'), true, '响应应含新正文');
    const rawAfterBodyEdit = storeRef.getTemplate(generated.id);
    assert.equal(rawAfterBodyEdit.body_md.includes('R6-02 同事实质改写正文'), true, '新正文应生效落库');
    assert.equal(String(rawAfterBodyEdit.body_md).includes('参考模板：'), false, '实质改写正文不携带参考标注');
    assert.equal(rawAfterBodyEdit.structure.meta.referenceTemplateId, refTpl.id, '实质改正文后隐藏参考 ID 保留');
    assert.equal(rawAfterBodyEdit.structure.meta.referenceTemplateName, refTitle, '实质改正文后隐藏参考标题保留');
    assert.equal(rawAfterBodyEdit.structure.meta.topicId, targetTopicId, '其他元数据保持完整');
    await assertAuthorizedRetained(false, 'PATCH 实质改正文后');
    await assertPeerClean('PATCH 实质改正文后');

    // 归属人与管理员编辑的写后响应仍保留其授权参考视图
    const ownerEdit = await owner.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, {
      method: 'PATCH', body: { name: 'AI拆解·R6 归属人更名' }
    });
    assert.equal(ownerEdit.status, 200, ownerEdit.text.slice(0, 240));
    assert.equal(ownerEdit.body.data.template.structure.meta.referenceTemplateId, refTpl.id, '归属人编辑响应保留参考 ID');
    assert.equal(ownerEdit.body.data.template.structure.meta.referenceTemplateName, refTitle, '归属人编辑响应保留参考标题');
    const adminEdit = await admin.request(`/api/marketing/templates/${encodeURIComponent(generated.id)}`, {
      method: 'PATCH', body: { name: 'AI拆解·R6 管理员更名' }
    });
    assert.equal(adminEdit.status, 200, adminEdit.text.slice(0, 240));
    assert.equal(adminEdit.body.data.template.structure.meta.referenceTemplateId, refTpl.id, '管理员编辑响应保留参考 ID');

    // 场景 4：POST /api/marketing/templates 关联私有参考回归：响应按读者参考权限清洗
    const createWithPrivateRef = await peer.request('/api/marketing/templates', { method: 'POST', body: {
      name: 'R6 同事新建模板引用私有参考', platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
      structure: { hook: 'R6 新模板结构', meta: { topicId: 'mt_r6_created', referenceTemplateId: refTpl.id, referenceTemplateName: refTitle } },
      body_md: `# R6 同事新建模板\n\n> 参考模板：${refTitle}\n\n正文内容`
    } });
    assert.equal(createWithPrivateRef.status, 200, createWithPrivateRef.text.slice(0, 240));
    assertCleanView(createWithPrivateRef.body.data.template, 'POST 关联私有参考响应');
    assertNoMarkers([createWithPrivateRef.text], 'POST 关联私有参考响应');
    assert.equal(createWithPrivateRef.body.data.template.structure.hook, 'R6 新模板结构');
    assert.equal(createWithPrivateRef.body.data.template.structure.meta.topicId, 'mt_r6_created');
    const peerAfterCreate = await peer.request('/api/marketing/templates');
    const createdPeerView = (peerAfterCreate.body.data.items || []).find((item) => item.id === createWithPrivateRef.body.data.template.id);
    assertCleanView(createdPeerView, 'POST 后同事列表读取新建模板');
    assertNoMarkers([peerAfterCreate.text], 'POST 后同事列表');
  } finally {
    await srv.close();
  }
});

test('R7-01 生成侧参考标注归一化：多行标题写为单行标注且不改原始 meta 多行标题', () => {
  const topic = { id: 'mt_r7_gen', title: 'R7 生成侧目标选题', business_line: 'general' };
  const rawTitle = 'R7 多行参考标题\r\n第二行 .*+?()[]\n第三行\t续行';
  const meta = {
    mode: 'ai', provider: 'test', model: 'test-model', degraded: false,
    generatedByName: '市场部示例', generatedAt: '2026-12-27T00:00:00.000Z',
    referenceTemplateId: 'ml_r7_gen_ref', referenceTemplateName: rawTitle
  };
  const result = {
    hook3s: ['R7 钩子'], structure: ['R7 结构'], whyItWorks: [], copyablePoints: [],
    complianceNotes: [], complianceChecklist: [],
    douyinScript: { title: 'R7 标题', oralScript: 'R7 口播', storyboard: [], cta: '' }
  };
  const bodyMd = buildBreakdownBodyMd({ topic, result, meta });
  assert.equal(bodyMd.includes('> 参考模板：R7 多行参考标题 第二行 .*+?()[] 第三行 续行\n'), true, '生成标注应归一化为单行并折叠空白');
  assert.equal(bodyMd.includes('> 参考模板：R7 多行参考标题\r\n'), false, '写库正文不得含多行参考标注');
  assert.equal(bodyMd.includes('\n第二行 .*+?()[]'), false, '参考标题续行不得写入正文独立行');
  assert.equal(meta.referenceTemplateName, rawTitle, 'meta 原始多行标题保持不变');
  const whitespaceBody = buildBreakdownBodyMd({
    topic, result, meta: { ...meta, referenceTemplateName: '  空白\r\n\r\n标题\t\t多空格  ' }
  });
  assert.equal(whitespaceBody.includes('> 参考模板：空白 标题 多空格\n'), true);
});

test('R7-01 多行参考标题：列表/bootstrap/导出/复用/PATCH/POST 全出口零续行泄露且授权视图与库中原样保留', async () => {
  let storeRef = null;
  const srv = await startServer({ wrapMarketingStore: (base) => { storeRef = base; return base; } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const titleLines = ['R7 多行私有参考标题第一行', '第二行 .*+?()[] 续行', '第三行 CRLF 续行'];
    const refTitle = `${titleLines[0]}\r\n${titleLines[1]}\n${titleLines[2]}`;
    const refBody = 'R7 多行私有参考正文哨兵';
    const refBodyKept = 'R7 正文分段保留哨兵';
    const refTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R7 多行参考关联选题', source_type: 'collection', platform: 'douyin',
      platform_item_id: 'r7-ai-ref-item', source_url: 'https://example.com/r7/ai/ref', business_line: 'general'
    } });
    assert.equal(refTopicRes.status, 200, refTopicRes.text.slice(0, 200));
    const refTopicId = refTopicRes.body.data.topic.id;
    const refShare = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(refShare.status, 200, refShare.text.slice(0, 200));
    const refTplRes = await owner.request('/api/marketing/templates', { method: 'POST', body: {
      name: refTitle, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
      source_asset: `topic:${refTopicId}`, body_md: refBody, structure: { hook: 'R7 参考结构哨兵' }
    } });
    assert.equal(refTplRes.status, 200, refTplRes.text.slice(0, 240));
    const refTpl = refTplRes.body.data.template;
    const targetTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R7 多行团队目标选题', source_type: 'manual', platform: 'douyin', business_line: 'general'
    } });
    assert.equal(targetTopicRes.status, 200, targetTopicRes.text.slice(0, 200));
    const targetTopicId = targetTopicRes.body.data.topic.id;
    const originalBody = `# AI 拆解 · R7 多行团队目标\n\n> 生成方式：AI 生成（old） ｜ 生成人：市场部示例 ｜ 时间：t\n> 参考模板：${refTitle}\n\n## 正文分段\n${refBodyKept}\n第二段`;
    const legacyCreate = await owner.request('/api/marketing/templates', { method: 'POST', body: {
      name: 'AI拆解·R7 多行团队目标', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
      source_asset: `topic:${targetTopicId}`,
      structure: { hook: 'R7 目标结构', meta: { topicId: targetTopicId, referenceTemplateId: refTpl.id, referenceTemplateName: refTitle } },
      body_md: originalBody
    } });
    assert.equal(legacyCreate.status, 200, legacyCreate.text.slice(0, 240));
    const targetTpl = legacyCreate.body.data.template;
    assert.equal(legacyCreate.body.data.template.body_md, originalBody, '归属人写入多行标注正文应原样落库');
    // 生成侧归一化路径：真实拆解引用多行参考 → 正文标注单行化，meta 保留原始多行标题
    const genTargetTopicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R7 多行生成路径目标选题', source_type: 'manual', platform: 'douyin', business_line: 'general'
    } });
    assert.equal(genTargetTopicRes.status, 200, genTargetTopicRes.text.slice(0, 200));
    const genTargetTopicId = genTargetTopicRes.body.data.topic.id;
    const genRes = await owner.request(`/api/marketing/topics/${genTargetTopicId}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
    assert.equal(genRes.status, 200, genRes.text.slice(0, 240));
    const genTpl = genRes.body.data.template;
    assert.equal(genTpl.structure.meta.referenceTemplateId, refTpl.id, '生成拆解应引用多行参考模板');
    assert.equal(genTpl.structure.meta.referenceTemplateName, refTitle, '生成拆解 meta 保留原始多行参考标题');
    assert.equal(String(genTpl.body_md).includes(`> 参考模板：${titleLines.join(' ')}`), true, '生成正文标注归一化为单行');
    assert.equal(String(genTpl.body_md).includes(`> 参考模板：${titleLines[0]}\r\n`), false, '生成正文不得含多行标注');
    assert.equal(String(genTpl.body_md).includes(`\n${titleLines[1]}`), false, '生成正文不得含标题续行独立行');
    // 撤回多行参考：参考模板私有，目标团队拆解仍 team
    const retract = await owner.request(`/api/marketing/topics/${refTopicId}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(retract.status, 200, retract.text.slice(0, 200));
    assert.equal(storeRef.getTemplate(refTpl.id).visibility, 'private');

    const markers = [refTpl.id, ...titleLines, refBody, '参考模板：'];
    const assertNoMarkers = (surfaces, label) => {
      for (const surface of surfaces) {
        for (const marker of markers) assert.equal(String(surface).includes(marker), false, `${label} 不得出现 ${marker}`);
      }
    };
    const assertCleanView = (tpl, label, expectedSection = `## 正文分段\n${refBodyKept}\n第二段`) => {
      assert.ok(tpl, `${label} 模板应存在`);
      const meta = tpl.structure?.meta || {};
      assert.equal('referenceTemplateId' in meta, false, `${label} 不含 referenceTemplateId`);
      assert.equal('referenceTemplateName' in meta, false, `${label} 不含 referenceTemplateName`);
      assert.equal(String(tpl.body_md || '').includes('参考模板：'), false, `${label} 不含标注前缀`);
      for (const line of titleLines) assert.equal(String(tpl.body_md || '').includes(line), false, `${label} 不含标题行/续行 ${line}`);
      assert.equal(String(tpl.body_md || '').includes(expectedSection), true, `${label} 保留标注后正文`);
      assertNoMarkers([JSON.stringify(tpl)], label);
    };
    const dbRow = () => storeRef.getTemplate(targetTpl.id);

    // 场景 1：列表/bootstrap/导出/复用出口
    const peerList = await peer.request('/api/marketing/templates');
    const peerBoot = await peer.request('/api/marketing/bootstrap');
    const peerExportJson = await peer.request('/api/marketing/export?resource=templates&format=json');
    const peerExportCsv = await peer.request('/api/marketing/export?resource=templates&format=csv');
    for (const [label, res] of [['列表', peerList], ['bootstrap', peerBoot], ['JSON 导出', peerExportJson], ['CSV 导出', peerExportCsv]]) {
      assert.equal(res.status, 200, `${label} ${res.text.slice(0, 160)}`);
      assertNoMarkers([res.text], `同事${label}`);
    }
    assertCleanView((peerList.body.data.items || []).find((item) => item.id === targetTpl.id), '同事列表目标模板');
    assertCleanView((peerBoot.body.data.templates || []).find((item) => item.id === targetTpl.id), '同事 bootstrap 目标模板');
    const peerGenView = (peerList.body.data.items || []).find((item) => item.id === genTpl.id);
    assert.ok(peerGenView, '撤回后同事列表应可读取生成目标团队拆解');
    assert.equal('referenceTemplateId' in (peerGenView.structure?.meta || {}), false);
    assert.equal('referenceTemplateName' in (peerGenView.structure?.meta || {}), false);
    assert.equal(String(peerGenView.body_md).includes('参考模板：'), false, '生成正文单行标注在撤回后同事视图被完整移除');
    for (const line of titleLines) assert.equal(String(peerGenView.body_md).includes(line), false, `同事生成视图不含 ${line}`);
    assert.equal(String(peerGenView.body_md).includes('## 选题拆解'), true, '生成正文主体保留');
    assert.equal(storeRef.getTemplate(genTpl.id).body_md, genTpl.body_md, '生成拆解落库正文与写后授权响应逐字一致');
    assert.equal(storeRef.getTemplate(genTpl.id).structure.meta.referenceTemplateName, refTitle);
    assert.equal((peerList.body.data.items || []).some((item) => item.id === refTpl.id), false, '撤回后同事列表不含私有参考模板');
    const peerReuse = await peer.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(peerReuse.status, 200, peerReuse.text.slice(0, 200));
    assertCleanView(peerReuse.body.data.template, '同事复用目标模板');
    assertNoMarkers([peerReuse.text], '同事复用响应');
    for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
      for (const path of ['/api/marketing/templates', '/api/marketing/bootstrap']) {
        const res = await client.request(path);
        assert.equal(res.status, 200);
        const items = path.includes('templates') ? res.body.data.items : res.body.data.templates;
        const targetView = (items || []).find((item) => item.id === targetTpl.id);
        assert.equal(targetView.structure.meta.referenceTemplateId, refTpl.id, `${who} 保留参考 ID`);
        assert.equal(targetView.structure.meta.referenceTemplateName, refTitle, `${who} 保留完整多行参考标题`);
        assert.equal(targetView.body_md, originalBody, `${who} 完整读取原多行标注正文`);
        const refView = (items || []).find((item) => item.id === refTpl.id);
        assert.equal(refView?.name, refTitle, `${who} 仍可读取原多行参考模板`);
        assert.equal(refView?.body_md, refBody, `${who} 仍可读取独立参考正文`);
      }
    }
    const ownerReuse = await owner.request(`/api/marketing/topics/${targetTopicId}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(ownerReuse.status, 200);
    const ownerGenView = (await owner.request('/api/marketing/templates')).body.data.items.find((item) => item.id === genTpl.id);
    assert.equal(ownerGenView.structure.meta.referenceTemplateId, refTpl.id);
    assert.equal(ownerGenView.structure.meta.referenceTemplateName, refTitle);
    assert.equal(ownerGenView.body_md, genTpl.body_md, '归属人读取生成拆解保留单行标注正文');
    const adminGenView = (await admin.request('/api/marketing/templates')).body.data.items.find((item) => item.id === genTpl.id);
    assert.equal(adminGenView.structure.meta.referenceTemplateName, refTitle);
    assert.equal(adminGenView.body_md, genTpl.body_md);
    assert.equal(ownerReuse.body.data.template.body_md, originalBody, '归属人复用保留完整多行标注正文');
    assert.equal(ownerReuse.body.data.template.structure.meta.referenceTemplateName, refTitle);
    assert.equal(dbRow().body_md, originalBody, '撤回后数据库正文逐字不变');
    assert.equal(dbRow().structure.meta.referenceTemplateId, refTpl.id);
    assert.equal(dbRow().structure.meta.referenceTemplateName, refTitle);

    // 场景 2：非归属同事 PATCH 仅 {name}、完整 8 字段脱敏表单、实质改写正文
    const renameOnly = await peer.request(`/api/marketing/templates/${encodeURIComponent(targetTpl.id)}`, {
      method: 'PATCH', body: { name: 'AI拆解·R7 多行仅更名' }
    });
    assert.equal(renameOnly.status, 200, renameOnly.text.slice(0, 240));
    assertCleanView(renameOnly.body.data.template, 'PATCH {name} 响应');
    assertNoMarkers([renameOnly.text], 'PATCH {name} 响应');
    assert.equal(dbRow().body_md, originalBody, 'PATCH {name} 后库中原正文逐字保留');
    assert.equal(dbRow().structure.meta.referenceTemplateName, refTitle, 'PATCH {name} 后库中多行元数据保留');
    assert.equal(dbRow().name, 'AI拆解·R7 多行仅更名');

    const peerFormRes = await peer.request('/api/marketing/bootstrap');
    const peerForm = (peerFormRes.body.data.templates || []).find((item) => item.id === targetTpl.id);
    assert.ok(peerForm);
    assertCleanView(peerForm, '同事 bootstrap 表单');
    const formPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(targetTpl.id)}`, { method: 'PATCH', body: {
      name: 'AI拆解·R7 多行表单更名', platform: peerForm.platform, format: peerForm.format,
      business_line: peerForm.business_line, body_md: peerForm.body_md, source_asset: peerForm.source_asset,
      structure: peerForm.structure, status: peerForm.status
    } });
    assert.equal(formPatch.status, 200, formPatch.text.slice(0, 240));
    assertCleanView(formPatch.body.data.template, 'PATCH 完整脱敏表单响应');
    assertNoMarkers([formPatch.text], 'PATCH 完整脱敏表单响应');
    assert.equal(dbRow().body_md, originalBody, 'PATCH 脱敏表单后库中原正文逐字保留');
    assert.equal(dbRow().structure.meta.referenceTemplateId, refTpl.id);
    assert.equal(dbRow().structure.meta.referenceTemplateName, refTitle);
    assert.equal(dbRow().name, 'AI拆解·R7 多行表单更名');
    const ownerAfterForm = await owner.request('/api/marketing/templates');
    const ownerFormView = (ownerAfterForm.body.data.items || []).find((item) => item.id === targetTpl.id);
    assert.equal(ownerFormView.body_md, originalBody, '归属人仍读到完整原正文');
    assert.equal(ownerFormView.structure.meta.referenceTemplateName, refTitle);

    const peerForm2Res = await peer.request('/api/marketing/bootstrap');
    const peerForm2 = (peerForm2Res.body.data.templates || []).find((item) => item.id === targetTpl.id);
    const editedBody = `${peerForm2.body_md}\n\n## R7 同事实质改写\nR7_EDITED_BODY_KEPT`;
    const bodyEdit = await peer.request(`/api/marketing/templates/${encodeURIComponent(targetTpl.id)}`, { method: 'PATCH', body: {
      name: peerForm2.name, platform: peerForm2.platform, format: peerForm2.format,
      business_line: peerForm2.business_line, body_md: editedBody, source_asset: peerForm2.source_asset,
      structure: peerForm2.structure, status: peerForm2.status
    } });
    assert.equal(bodyEdit.status, 200, bodyEdit.text.slice(0, 240));
    assertCleanView(bodyEdit.body.data.template, 'PATCH 实质改正文响应');
    assert.equal(bodyEdit.body.data.template.body_md.includes('R7_EDITED_BODY_KEPT'), true);
    assertNoMarkers([bodyEdit.text], 'PATCH 实质改正文响应');
    assert.equal(dbRow().body_md, editedBody, '实质改写保存新正文');
    assert.equal(dbRow().body_md.includes('参考模板：'), false, '新正文不含旧参考标注');
    assert.equal(dbRow().body_md.includes(refTitle.split(/\r\n|\r|\n/)[0]), false, '新正文不含旧参考标题');
    assert.equal(dbRow().structure.meta.referenceTemplateId, refTpl.id, '实质改正文保留隐藏参考 ID');
    assert.equal(dbRow().structure.meta.referenceTemplateName, refTitle, '实质改正文保留隐藏多行参考标题');

    // 场景 3：POST 引用已撤回多行私有参考（同事、归属人、管理员）
    const postBody = `# R7 同事新建模板\n\n> 参考模板：${refTitle}\n\n## 标注后标题\nR7_POST_BODY_KEPT`;
    const postPayload = {
      name: 'R7 多行授权视图对照模板', platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
      structure: { hook: 'R7 POST 结构', meta: { topicId: 'mt_r7_post_target', referenceTemplateId: refTpl.id, referenceTemplateName: refTitle } },
      body_md: postBody
    };
    const postedIds = [];
    for (const [index, actor] of [peer, owner, admin].entries()) {
      const posted = await actor.request('/api/marketing/templates', { method: 'POST', body: postPayload });
      assert.equal(posted.status, 200, posted.text.slice(0, 240));
      const item = posted.body.data.template;
      postedIds.push(item.id);
      const stored = storeRef.getTemplate(item.id);
      assert.equal(stored.body_md, postBody, '落库保留原始多行标注正文');
      assert.equal(stored.structure.meta.referenceTemplateId, refTpl.id);
      assert.equal(stored.structure.meta.referenceTemplateName, refTitle);
      if (index === 0) {
        assertCleanView(item, '同事 POST 多行私有参考响应', '## 标注后标题\nR7_POST_BODY_KEPT');
        assertNoMarkers([posted.text], '同事 POST 多行私有参考响应');
      } else {
        assert.equal(item.structure.meta.referenceTemplateId, refTpl.id, '授权读取者 POST 响应保留参考 ID');
        assert.equal(item.structure.meta.referenceTemplateName, refTitle, '授权读取者 POST 响应保留多行参考标题');
        assert.equal(item.body_md, postBody, '授权读取者 POST 响应保留完整多行标注正文');
      }
    }
    const peerFinalList = await peer.request('/api/marketing/templates');
    const ownerFinalList = await owner.request('/api/marketing/templates');
    assertNoMarkers([peerFinalList.text], 'POST 后同事列表');
    for (const id of postedIds) {
      assertCleanView((peerFinalList.body.data.items || []).find((item) => item.id === id), 'POST 后同事列表项', '## 标注后标题\nR7_POST_BODY_KEPT');
      const ownerItem = (ownerFinalList.body.data.items || []).find((item) => item.id === id);
      assert.equal(ownerItem.structure.meta.referenceTemplateId, refTpl.id);
      assert.equal(ownerItem.structure.meta.referenceTemplateName, refTitle);
      assert.equal(ownerItem.body_md, postBody);
    }
  } finally {
    await srv.close();
  }
});

test('R7-01 多行参考标题：私有拆解主动分享与并发撤回全路径零续行泄露且授权视图保留', async () => {
  // 场景 4：私有拆解引用多行私有参考后主动分享到团队
  let storeRef = null;
  const srv = await startServer({ wrapMarketingStore: (base) => { storeRef = base; return base; } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const stamp = '2026-12-26T00:00:00.000Z';
    const refTitle4 = 'R7 私有分享多行参考标题\n续行 SHARE-SECRET-LINE';
    const refBody4 = 'R7 私有分享参考正文';
    const keptSection = '## 私有分享正文分段\nR7_S4_KEPT_PARAGRAPH';
    const refTopicId4 = 'mt_r7s4_ref_topic';
    const refTplId4 = 'ml_r7s4_ref';
    const privTopicId4 = 'mt_r7s4_private_topic';
    const privTplId4 = 'ml_r7s4_private_tpl';
    const privateBody4 = `# AI 拆解 · R7 私有拆解\n\n> 生成方式：AI 生成（old）\n> 参考模板：${refTitle4}\n\n${keptSection}`;
    storeRef._db.topics.push(
      { id: refTopicId4, title: 'R7 私有分享参考选题', source_type: 'collection', platform: 'douyin', platform_item_id: 'r7-s4-ref-item', source_url: 'https://example.com/r7/s4/ref', owner_id: 'demo_marketing', visibility: 'private', captured_by: 'demo_marketing', captured_by_name: '市场部示例', created_by: 'demo_marketing', created_by_name: '市场部示例', business_line: 'general', status: 'idea', shared_by: '', shared_at: null, captured_at: stamp, created_at: stamp, updated_at: stamp },
      { id: privTopicId4, title: 'R7 私有分享私有选题', source_type: 'collection', platform: 'douyin', platform_item_id: 'r7-s4-private-item', source_url: 'https://example.com/r7/s4/private', owner_id: 'demo_marketing', visibility: 'private', captured_by: 'demo_marketing', captured_by_name: '市场部示例', created_by: 'demo_marketing', created_by_name: '市场部示例', business_line: 'general', status: 'idea', shared_by: '', shared_at: null, captured_at: stamp, created_at: stamp, updated_at: stamp }
    );
    storeRef._db.templates.push(
      { id: refTplId4, name: refTitle4, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active', structure: { hook: 'R7 私有分享参考结构' }, body_md: refBody4, source_asset: `topic:${refTopicId4}`, visibility: 'private', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp },
      { id: privTplId4, name: 'AI拆解·R7 私有分享拆解', platform: 'douyin', format: '分镜', business_line: 'general', status: 'active', structure: { breakdown: { hook3s: ['R7 私有钩子'] }, meta: { topicId: privTopicId4, referenceTemplateId: refTplId4, referenceTemplateName: refTitle4 } }, body_md: privateBody4, source_asset: `topic:${privTopicId4}`, visibility: 'private', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp }
    );
    const shared = await owner.request(`/api/marketing/topics/${privTopicId4}/share`, { method: 'POST', body: { shared: true } });
    assert.equal(shared.status, 200, shared.text.slice(0, 200));
    assert.equal(shared.body.data.topic.visibility, 'team');
    const persisted4 = storeRef.getTemplate(privTplId4);
    assert.equal(persisted4.visibility, 'team');
    assert.equal('referenceTemplateId' in persisted4.structure.meta, false, '分享后持久化剥离参考 ID');
    assert.equal('referenceTemplateName' in persisted4.structure.meta, false, '分享后持久化剥离参考标题');
    assert.equal(persisted4.body_md.includes('参考模板：'), false, '分享后持久化剥离标注前缀');
    assert.equal(persisted4.body_md.includes('续行 SHARE-SECRET-LINE'), false, '分享后持久化剥离多行续行');
    assert.equal(persisted4.body_md.includes(refTitle4.split('\n')[0]), false, '分享后持久化剥离标题首行');
    assert.equal(persisted4.body_md.includes(keptSection), true, '分享后保留正文分段');
    for (const [label, res] of [
      ['同事列表', await peer.request('/api/marketing/templates')],
      ['同事 bootstrap', await peer.request('/api/marketing/bootstrap')],
      ['同事导出', await peer.request('/api/marketing/export?resource=templates&format=csv')],
      ['同事复用', await peer.request(`/api/marketing/topics/${privTopicId4}/ai-breakdown`, { method: 'POST', body: {} })]
    ]) {
      assert.equal(res.status, 200, `${label} ${res.text.slice(0, 160)}`);
      for (const marker of [refTplId4, '续行 SHARE-SECRET-LINE', refTitle4.split('\n')[0], refBody4, '参考模板：']) {
        assert.equal(res.text.includes(marker), false, `${label} 不得出现 ${marker}`);
      }
    }
    const peerSharedView = (await peer.request('/api/marketing/templates')).body.data.items.find((item) => item.id === privTplId4);
    assert.equal(String(peerSharedView.body_md).includes(keptSection), true);
    // 归属人仍可读取自己私有的多行参考模板原样
    const ownerList4 = await owner.request('/api/marketing/templates');
    const ownerRef4 = (ownerList4.body.data.items || []).find((item) => item.id === refTplId4);
    assert.equal(ownerRef4?.name, refTitle4);
    assert.equal(ownerRef4?.body_md, refBody4);
    const adminList4 = await admin.request('/api/marketing/templates');
    assert.equal((adminList4.body.data.items || []).find((item) => item.id === refTplId4)?.name, refTitle4);
  } finally {
    await srv.close();
  }

  // 场景 5：生成团队拆解与撤回多行参考并发重叠
  let storeRef5 = null;
  const refTitle5 = 'R7 并发多行参考标题\n并发续行 CONCURRENT-SECRET-LINE\n第三行并发续行';
  const refBody5 = 'R7 并发参考正文';
  let signalArrived;
  let releaseGate;
  const arrived = new Promise((resolve) => { signalArrived = resolve; });
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let gateHit = false;
  const srv5 = await startServer({
    wrapMarketingStore: (base) => { storeRef5 = base; return base; },
    configOverrides: {
      marketingAiBridge: {
        async generate() {
          gateHit = true;
          signalArrived();
          await gate;
          return { result: { hook3s: ['R7 并发钩子'], structure: ['R7 并发结构'], douyinScript: { title: 'R7 并发标题', oralScript: 'R7 并发口播稿' } } };
        }
      }
    }
  });
  try {
    const owner = await loginClient(srv5.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv5.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv5.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const refTopicRes5 = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R7 并发参考关联选题', source_type: 'collection', platform: 'douyin',
      platform_item_id: 'r7-s5-ref-item', source_url: 'https://example.com/r7/s5/ref', business_line: 'huiji'
    } });
    assert.equal(refTopicRes5.status, 200, refTopicRes5.text.slice(0, 200));
    const refTopicId5 = refTopicRes5.body.data.topic.id;
    assert.equal((await owner.request(`/api/marketing/topics/${refTopicId5}/share`, { method: 'POST', body: { shared: true } })).status, 200);
    const refTplRes5 = await owner.request('/api/marketing/templates', { method: 'POST', body: {
      name: refTitle5, platform: 'douyin', format: '分镜', business_line: 'huiji', status: 'active',
      source_asset: `topic:${refTopicId5}`, body_md: refBody5, structure: { hook: 'R7 并发参考结构' }
    } });
    assert.equal(refTplRes5.status, 200, refTplRes5.text.slice(0, 240));
    const refTpl5 = refTplRes5.body.data.template;
    const targetRes5 = await owner.request('/api/marketing/topics', { method: 'POST', body: {
      title: 'R7 并发团队目标选题', source_type: 'manual', platform: 'douyin', business_line: 'huiji'
    } });
    assert.equal(targetRes5.status, 200, targetRes5.text.slice(0, 200));
    const targetTopicId5 = targetRes5.body.data.topic.id;
    const pending = owner.request(`/api/marketing/topics/${targetTopicId5}/ai-breakdown`, {
      method: 'POST', body: { manualTranscript: 'R7 并发口播文本' }
    });
    await Promise.race([arrived, new Promise((_, reject) => setTimeout(() => reject(new Error('R7 并发 AI bridge 未到达')), 4000))]);
    assert.equal(gateHit, true);
    const unshare = await owner.request(`/api/marketing/topics/${refTopicId5}/share`, { method: 'POST', body: { shared: false } });
    assert.equal(unshare.status, 200, unshare.text.slice(0, 200));
    assert.equal(storeRef5.getTemplate(refTpl5.id).visibility, 'private');
    releaseGate();
    const generated = await pending;
    assert.equal(generated.status, 200, generated.text.slice(0, 240));
    const tpl5 = generated.body.data.template;
    assert.equal(tpl5.visibility, 'team');
    const markers5 = [refTpl5.id, ...refTitle5.split('\n'), refBody5, '参考模板：'];
    const assertNoMarkers5 = (surfaces, label) => {
      for (const surface of surfaces) for (const marker of markers5) assert.equal(String(surface).includes(marker), false, `${label} 不得出现 ${marker}`);
    };
    assertNoMarkers5([generated.text, JSON.stringify(tpl5)], '并发撤回生成响应');
    assert.equal('referenceTemplateId' in tpl5.structure.meta, false);
    assert.equal('referenceTemplateName' in tpl5.structure.meta, false);
    assert.equal(tpl5.structure.meta.topicId, targetTopicId5);
    const raw5 = storeRef5.getTemplate(tpl5.id);
    assertNoMarkers5([JSON.stringify(raw5)], '并发撤回落库记录');
    for (const [label, res] of [
      ['同事列表', await peer.request('/api/marketing/templates')],
      ['同事 bootstrap', await peer.request('/api/marketing/bootstrap')],
      ['同事导出', await peer.request('/api/marketing/export?resource=templates&format=json')],
      ['同事复用', await peer.request(`/api/marketing/topics/${targetTopicId5}/ai-breakdown`, { method: 'POST', body: {} })]
    ]) {
      assert.equal(res.status, 200, `${label} ${res.text.slice(0, 160)}`);
      assertNoMarkers5([res.text], label);
    }
    for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
      const listRes = await client.request('/api/marketing/templates');
      const refView5 = (listRes.body.data.items || []).find((item) => item.id === refTpl5.id);
      assert.equal(refView5?.name, refTitle5, `${who} 保留自己私有参考模板原多行标题`);
      assert.equal(refView5?.body_md, refBody5, `${who} 保留自己私有参考正文`);
      const targetView5 = (listRes.body.data.items || []).find((item) => item.id === tpl5.id);
      assert.ok(targetView5, `${who} 可读团队拆解`);
      assertNoMarkers5([JSON.stringify(targetView5)], `${who} 团队拆解授权视图`);
    }
  } finally {
    releaseGate();
    await srv5.close();
  }
});

test('R8-01 历史缺失参考标题 + CRLF 空行：分享与读视图逐字保留空行和后续正文', async () => {
  let storeRef = null;
  const srv = await startServer({ wrapMarketingStore: (base) => { storeRef = base; return base; } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const stamp = '2026-12-26T00:00:00.000Z';
    const refId = 'ml_r8a_ref_private';
    const refTitle = 'R8-01 参考模板  标题\r\nR8-01 参考第二行';
    const refBody = 'R8-01 私有参考正文哨兵';
    storeRef._db.templates.push({
      id: refId, name: refTitle, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
      structure: { hook: 'R8-01 参考结构' }, body_md: refBody, source_asset: '', visibility: 'private',
      owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp
    });
    const kept = 'R8-01 普通正文第一段\r\n第二行\r\n\r\n## R8-01 后续分节\r\n后续正文';
    const variants = [
      { label: '未知旧标题兜底 CRLF', key: 'legacy-crlf', annotation: 'R8-01 历史旧标题第一行\r\n历史旧标题续行', nl: '\r\n', extraMarkers: ['R8-01 历史旧标题第一行', '历史旧标题续行'] },
      { label: '数据库当前标题候选 CRLF', key: 'dbname-crlf', annotation: refTitle, nl: '\r\n', extraMarkers: refTitle.split(/\r\n|\r|\n/) },
      { label: 'LF 对照', key: 'legacy-lf', annotation: 'R8-01 历史旧标题第一行\n历史旧标题续行', nl: '\n', extraMarkers: ['R8-01 历史旧标题第一行', '历史旧标题续行'], kept: kept.replace(/\r\n/g, '\n') }
    ];
    for (const [index, variant] of variants.entries()) {
      const nl = variant.nl;
      const expectedKept = variant.kept || kept;
      const topicTitle = `R8-01 历史缺失标题目标 ${variant.key}`;
      const prefix = `# AI 拆解 · ${topicTitle}${nl}${nl}> 生成方式：旧版 ｜ 生成人：市场部示例${nl}`;
      const rawBody = `${prefix}> 参考模板：${variant.annotation}${nl}${nl}${expectedKept}`;
      const expectedBody = `${prefix}${nl}${expectedKept}`;
      const topicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: topicTitle, source_type: 'collection', platform: 'douyin',
        platform_item_id: `r8-01-share-${variant.key}`, source_url: `https://example.com/r8/01/${variant.key}`, business_line: 'general'
      } });
      assert.equal(topicRes.status, 200, topicRes.text.slice(0, 200));
      const topicId = topicRes.body.data.topic.id;
      const tplId = `ml_r8a_tpl_${index}`;
      storeRef._db.templates.push({
        id: tplId, name: `AI拆解·${topicTitle}`, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        structure: { breakdown: { hook3s: ['R8-01 钩子'] }, meta: { topicId, referenceTemplateId: refId } },
        body_md: rawBody, source_asset: `topic:${topicId}`, visibility: 'private',
        owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp
      });
      const shared = await owner.request(`/api/marketing/topics/${topicId}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(shared.status, 200, `${variant.label} ${shared.text.slice(0, 200)}`);
      assert.equal(shared.body.data.topic.visibility, 'team');
      const persisted = storeRef.getTemplate(tplId);
      assert.equal(persisted.visibility, 'team', variant.label);
      assert.equal(persisted.body_md, expectedBody, `${variant.label} 分享落库逐字保留空行、普通正文与后续分节`);
      assert.equal('referenceTemplateId' in persisted.structure.meta, false, `${variant.label} 分享落库剥离参考 ID`);
      assert.equal('referenceTemplateName' in persisted.structure.meta, false, `${variant.label} 分享落库剥离参考标题`);
      const markers = [refId, refBody, '参考模板：', ...variant.extraMarkers];
      const assertClean = (surface, label) => {
        for (const marker of markers) assert.equal(String(surface).includes(marker), false, `${variant.label} ${label} 不得出现 ${marker}`);
      };
      assertClean(persisted.body_md, '落库正文');
      const peerList = await peer.request('/api/marketing/templates');
      const peerBoot = await peer.request('/api/marketing/bootstrap');
      const peerExport = await peer.request('/api/marketing/export?resource=templates&format=json');
      const peerReuse = await peer.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
      for (const [label, res] of [['列表', peerList], ['bootstrap', peerBoot], ['导出', peerExport], ['复用', peerReuse]]) {
        assert.equal(res.status, 200, `${variant.label} 同事${label} ${res.text.slice(0, 160)}`);
        assertClean(res.text, `同事${label}`);
      }
      for (const item of [
        (peerList.body.data.items || []).find((row) => row.id === tplId),
        (peerBoot.body.data.templates || []).find((row) => row.id === tplId),
        (peerExport.body.items || []).find((row) => row.id === tplId),
        peerReuse.body.data.template
      ]) {
        assert.ok(item, `${variant.label} 同事视图应存在`);
        assert.equal(item.body_md, expectedBody, `${variant.label} 同事视图逐字保留空行与正文`);
        assert.equal('referenceTemplateId' in (item.structure?.meta || {}), false);
        assert.equal('referenceTemplateName' in (item.structure?.meta || {}), false);
      }
      for (const client of [owner, admin]) {
        const listRes = await client.request('/api/marketing/templates');
        const refView = (listRes.body.data.items || []).find((row) => row.id === refId);
        assert.equal(refView?.name, refTitle);
        assert.equal(refView?.body_md, refBody);
      }
    }
  } finally {
    await srv.close();
  }
});

test('R8-02 原始/归一化单行标题：读取/导出/复用/PATCH/POST/分享精确剥离并逐字保留紧邻正文', async () => {
  let storeRef = null;
  const srv = await startServer({ wrapMarketingStore: (base) => { storeRef = base; return base; } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const stamp = '2026-12-26T00:00:00.000Z';
    const refId = 'ml_r8b_ref_private';
    const refTitle = 'R8-02 数据库  多行参考标题\r\nR8-02 第二行  SPACE\r\nR8-02 第三行';
    const refNormalized = normalizeReferenceTitle(refTitle);
    assert.equal(refNormalized, 'R8-02 数据库 多行参考标题 R8-02 第二行 SPACE R8-02 第三行');
    const refBody = 'R8-02 私有参考正文哨兵';
    const spacedRefId = 'ml_r8b_ref_spaced';
    const spacedTitle = 'R8-02 单行  连续空格   参考标题';
    const spacedNormalized = normalizeReferenceTitle(spacedTitle);
    assert.equal(spacedNormalized, 'R8-02 单行 连续空格 参考标题');
    const spacedBody = 'R8-02 单行参考正文哨兵';
    storeRef._db.templates.push(
      { id: refId, name: refTitle, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active', structure: { hook: 'R8-02 参考结构' }, body_md: refBody, source_asset: '', visibility: 'private', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp },
      { id: spacedRefId, name: spacedTitle, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active', structure: { hook: 'R8-02 单行参考结构' }, body_md: spacedBody, source_asset: '', visibility: 'private', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp }
    );
    const cases = [
      { key: 'multiline-normalized-adjacent', refId, metaName: refTitle, annotation: refNormalized, markers: [refId, refBody, ...refTitle.split(/\r\n|\r|\n/), refNormalized] },
      { key: 'single-spaced-normalized-adjacent', refId: spacedRefId, metaName: spacedTitle, annotation: spacedNormalized, markers: [spacedRefId, spacedBody, spacedTitle, spacedNormalized] },
      { key: 'meta-name-differs-db-current', refId, metaName: 'R8-02 旧 meta 参考标题\n旧续行', annotation: refNormalized, markers: [refId, refBody, 'R8-02 旧 meta 参考标题', '旧续行', refNormalized] },
      { key: 'meta-name-missing-db-current', refId, metaName: null, annotation: refNormalized, markers: [refId, refBody, ...refTitle.split(/\r\n|\r|\n/), refNormalized] }
    ];
    const adjacent = '紧跟正文段落\n第二行\n## 后续分节\n分节正文';
    for (const testCase of cases) {
      const prefix = `# AI 拆解 · R8-02 ${testCase.key}\n\n> 生成方式：旧版\n`;
      const rawBody = `${prefix}> 参考模板：${testCase.annotation}\n${adjacent}`;
      const expectedBody = `${prefix}${adjacent}`;
      const meta = { referenceTemplateId: testCase.refId, ...(testCase.metaName === null ? {} : { referenceTemplateName: testCase.metaName }) };
      const assertClean = (surface, label) => {
        for (const marker of [...testCase.markers, '参考模板：']) {
          assert.equal(String(surface).includes(marker), false, `${testCase.key} ${label} 不得出现 ${marker}`);
        }
      };
      const topicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: `R8-02 读取目标 ${testCase.key}`, source_type: 'manual', platform: 'douyin', business_line: 'general'
      } });
      assert.equal(topicRes.status, 200, topicRes.text.slice(0, 200));
      const topicId = topicRes.body.data.topic.id;
      const tplId = `ml_r8b_tpl_${testCase.key}`;
      const baseTpl = {
        id: tplId, name: `AI拆解·R8-02 ${testCase.key}`, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        structure: { breakdown: { hook3s: ['R8-02 钩子'] }, meta: { topicId, ...meta } }, body_md: rawBody,
        source_asset: `topic:${topicId}`, visibility: 'team', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp
      };
      storeRef._db.templates.push(baseTpl);

      // 场景 1：非归属同事列表 / bootstrap / 导出 / 复用
      const peerList = await peer.request('/api/marketing/templates');
      const peerBoot = await peer.request('/api/marketing/bootstrap');
      const peerExportJson = await peer.request('/api/marketing/export?resource=templates&format=json');
      const peerExportCsv = await peer.request('/api/marketing/export?resource=templates&format=csv');
      for (const [label, res] of [['列表', peerList], ['bootstrap', peerBoot], ['JSON 导出', peerExportJson], ['CSV 导出', peerExportCsv]]) {
        assert.equal(res.status, 200, `${testCase.key} 同事${label} ${res.text.slice(0, 160)}`);
        assertClean(res.text, `同事${label}`);
      }
      for (const [label, item] of [
        ['列表', (peerList.body.data.items || []).find((row) => row.id === tplId)],
        ['bootstrap', (peerBoot.body.data.templates || []).find((row) => row.id === tplId)],
        ['JSON 导出', (peerExportJson.body.items || []).find((row) => row.id === tplId)]
      ]) {
        assert.ok(item, `${testCase.key} 同事${label}应存在`);
        assert.equal(item.body_md, expectedBody, `${testCase.key} 同事${label}逐字保留紧邻正文与后续分节`);
        assert.equal('referenceTemplateId' in (item.structure?.meta || {}), false);
        assert.equal('referenceTemplateName' in (item.structure?.meta || {}), false);
      }
      const peerReuse = await peer.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
      assert.equal(peerReuse.status, 200, `${testCase.key} 同事复用 ${peerReuse.text.slice(0, 160)}`);
      assertClean(peerReuse.text, '同事复用');
      assert.equal(peerReuse.body.data.template.body_md, expectedBody);
      assert.equal('referenceTemplateId' in (peerReuse.body.data.template.structure?.meta || {}), false);
      for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
        const listRes = await client.request('/api/marketing/templates');
        const bootRes = await client.request('/api/marketing/bootstrap');
        for (const item of [
          (listRes.body.data.items || []).find((row) => row.id === tplId),
          (bootRes.body.data.templates || []).find((row) => row.id === tplId)
        ]) {
          assert.equal(item.body_md, rawBody, `${testCase.key} ${who} 保留原始正文`);
          assert.equal(item.structure.meta.referenceTemplateId, testCase.refId);
          if (testCase.metaName !== null) assert.equal(item.structure.meta.referenceTemplateName, testCase.metaName);
        }
        const refItem = (listRes.body.data.items || []).find((row) => row.id === testCase.refId);
        assert.equal(refItem?.name, testCase.refId === spacedRefId ? spacedTitle : refTitle);
      }
      const dbMeta = () => storeRef.getTemplate(tplId).structure.meta;
      assert.equal(storeRef.getTemplate(tplId).body_md, rawBody);

      // 场景 2：非归属同事 PATCH {name}、完整脱敏表单、实质改写正文
      const rename = await peer.request(`/api/marketing/templates/${encodeURIComponent(tplId)}`, { method: 'PATCH', body: { name: `${baseTpl.name} 改名` } });
      assert.equal(rename.status, 200, `${testCase.key} PATCH {name} ${rename.text.slice(0, 200)}`);
      assertClean(rename.text, 'PATCH {name} 响应');
      assert.equal(rename.body.data.template.body_md, expectedBody);
      assert.equal(storeRef.getTemplate(tplId).body_md, rawBody, `${testCase.key} PATCH {name} 后库中原正文逐字保留`);
      assert.equal(dbMeta().referenceTemplateId, testCase.refId);
      if (testCase.metaName !== null) assert.equal(dbMeta().referenceTemplateName, testCase.metaName);
      const peerForm = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((row) => row.id === tplId);
      assert.equal(peerForm.body_md, expectedBody);
      const formPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(tplId)}`, { method: 'PATCH', body: {
        name: `${baseTpl.name} 表单`, platform: peerForm.platform, format: peerForm.format, business_line: peerForm.business_line,
        body_md: peerForm.body_md, source_asset: peerForm.source_asset, structure: peerForm.structure, status: peerForm.status
      } });
      assert.equal(formPatch.status, 200, `${testCase.key} PATCH 表单 ${formPatch.text.slice(0, 200)}`);
      assertClean(formPatch.text, 'PATCH 完整脱敏表单响应');
      assert.equal(formPatch.body.data.template.body_md, expectedBody);
      assert.equal(storeRef.getTemplate(tplId).body_md, rawBody, `${testCase.key} PATCH 完整脱敏表单后库中原正文逐字保留`);
      assert.equal(dbMeta().referenceTemplateId, testCase.refId);
      const peerForm2 = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((row) => row.id === tplId);
      const editedBody = `${expectedBody}\n\n## R8-02 同事实质改写\nR8_02_EDITED_KEPT`;
      const bodyEdit = await peer.request(`/api/marketing/templates/${encodeURIComponent(tplId)}`, { method: 'PATCH', body: {
        name: peerForm2.name, platform: peerForm2.platform, format: peerForm2.format, business_line: peerForm2.business_line,
        body_md: editedBody, source_asset: peerForm2.source_asset, structure: peerForm2.structure, status: peerForm2.status
      } });
      assert.equal(bodyEdit.status, 200, `${testCase.key} PATCH 实质改写 ${bodyEdit.text.slice(0, 200)}`);
      assertClean(bodyEdit.text, 'PATCH 实质改写响应');
      assert.equal(bodyEdit.body.data.template.body_md, editedBody);
      const dbAfterEdit = storeRef.getTemplate(tplId);
      assert.equal(dbAfterEdit.body_md, editedBody);
      assert.equal(dbAfterEdit.structure.meta.referenceTemplateId, testCase.refId);

      // 场景 3：POST 新建模板（同事脱敏响应，归属人/管理员保留原样）
      const postPayload = {
        name: `R8-02 ${testCase.key} POST`, platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
        structure: { hook: 'R8-02 POST 结构', meta: { topicId: `mt_r8b_post_${testCase.key}`, ...meta } }, body_md: rawBody
      };
      const peerPost = await peer.request('/api/marketing/templates', { method: 'POST', body: postPayload });
      assert.equal(peerPost.status, 200, `${testCase.key} 同事 POST ${peerPost.text.slice(0, 200)}`);
      assertClean(peerPost.text, '同事 POST 响应');
      assert.equal(peerPost.body.data.template.body_md, expectedBody);
      assert.equal('referenceTemplateId' in (peerPost.body.data.template.structure?.meta || {}), false);
      assert.equal(storeRef.getTemplate(peerPost.body.data.template.id).body_md, rawBody, `${testCase.key} 同事 POST 落库保留原文`);
      for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
        const posted = await client.request('/api/marketing/templates', { method: 'POST', body: postPayload });
        assert.equal(posted.status, 200, `${testCase.key} ${who} POST ${posted.text.slice(0, 200)}`);
        assert.equal(posted.body.data.template.body_md, rawBody, `${testCase.key} ${who} POST 保留原文`);
        assert.equal(posted.body.data.template.structure.meta.referenceTemplateId, testCase.refId);
        if (testCase.metaName !== null) assert.equal(posted.body.data.template.structure.meta.referenceTemplateName, testCase.metaName);
      }

      // 场景 4：私有拆解主动分享到团队（SQL/内存持久化剥离）与分享后读取
      const shareTopic = await owner.request('/api/marketing/topics', { method: 'POST', body: {
        title: `R8-02 私有分享目标 ${testCase.key}`, source_type: 'collection', platform: 'douyin',
        platform_item_id: `r8-02-share-${testCase.key}`, source_url: `https://example.com/r8/02/${testCase.key}`, business_line: 'general'
      } });
      assert.equal(shareTopic.status, 200, shareTopic.text.slice(0, 200));
      const shareTopicId = shareTopic.body.data.topic.id;
      const shareTplId = `ml_r8b_share_${testCase.key}`;
      storeRef._db.templates.push({
        ...baseTpl, id: shareTplId, name: `AI拆解·R8-02 分享 ${testCase.key}`,
        structure: { breakdown: { hook3s: ['R8-02 分享钩子'] }, meta: { topicId: shareTopicId, ...meta } },
        body_md: rawBody, source_asset: `topic:${shareTopicId}`, visibility: 'private', created_at: stamp, updated_at: stamp
      });
      const shared = await owner.request(`/api/marketing/topics/${shareTopicId}/share`, { method: 'POST', body: { shared: true } });
      assert.equal(shared.status, 200, `${testCase.key} 分享 ${shared.text.slice(0, 200)}`);
      assert.equal(shared.body.data.topic.visibility, 'team');
      const persisted = storeRef.getTemplate(shareTplId);
      assert.equal(persisted.visibility, 'team');
      assert.equal(persisted.body_md, expectedBody, `${testCase.key} 分享落库逐字保留紧邻正文`);
      assert.equal('referenceTemplateId' in persisted.structure.meta, false);
      assert.equal('referenceTemplateName' in persisted.structure.meta, false);
      assertClean(persisted.body_md, '分享落库正文');
      for (const [label, res] of [
        ['同事列表', await peer.request('/api/marketing/templates')],
        ['同事 bootstrap', await peer.request('/api/marketing/bootstrap')],
        ['同事导出', await peer.request('/api/marketing/export?resource=templates&format=json')],
        ['同事复用', await peer.request(`/api/marketing/topics/${shareTopicId}/ai-breakdown`, { method: 'POST', body: {} })]
      ]) {
        assert.equal(res.status, 200, `${testCase.key} 分享后${label} ${res.text.slice(0, 160)}`);
        assertClean(res.text, `分享后${label}`);
      }
      const sharedPeerView = (await peer.request('/api/marketing/templates')).body.data.items.find((row) => row.id === shareTplId);
      assert.equal(sharedPeerView?.body_md, expectedBody, `${testCase.key} 分享后同事视图逐字保留紧邻正文`);
    }
  } finally {
    await srv.close();
  }
});

test('R9-01 Unicode 空白参考标题（旧生成器折叠标注/原始未折叠）：读取/导出/复用/PATCH/POST/分享逐字保留紧邻正文', async () => {
  let storeRef = null;
  const srv = await startServer({ wrapMarketingStore: (base) => { storeRef = base; return base; } });
  try {
    const owner = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone, TEST_PASSWORD);
    const peer = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone, TEST_PASSWORD);
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone, DEMO_ACCOUNTS.admin.password);
    const stamp = '2026-12-26T00:00:00.000Z';
    const specimens = [
      { key: 'u3000-inner', title: 'R9甲\u3000乙', folded: 'R9甲 乙', nl: '\n' },
      { key: 'nbsp-inner', title: 'R9\u00A0NBSP\u00A0参考标题', folded: 'R9 NBSP 参考标题', nl: '\r\n' },
      { key: 'u3000-edges', title: '\u3000R9 首尾全角\u3000', folded: 'R9 首尾全角', nl: '\n' },
      { key: 'u2003-u2028', title: 'R9\u2003EM\u2028LS\u2029PS', folded: 'R9 EM LS PS', nl: '\r\n' },
      { key: 'raw-u3000', title: 'R9原样\u3000未折叠\u3000标题', folded: 'R9原样 未折叠 标题', nl: '\n' },
      { key: 'raw-nbsp-crlf', title: 'R9原样\u00A0NBSP\u00A0标题', folded: 'R9原样 NBSP 标题', nl: '\r\n' }
    ];
    for (const specimen of specimens) {
      const { key, title, folded, nl } = specimen;
      assert.equal(normalizeReferenceTitle(title), folded, `${key} 归一化等于旧生成器折叠结果`);
      const refId = `ml_r9_unit_ref_${key}`;
      const refBody = `R9-01 私有参考正文哨兵 ${key}`;
      storeRef._db.templates.push({
        id: refId, name: title, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
        structure: { hook: 'R9-01 参考结构' }, body_md: refBody, source_asset: '', visibility: 'private',
        owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp
      });
      for (const annotationKind of ['folded', 'raw']) {
        if (annotationKind === 'raw' && folded === title) continue;
        const annotation = annotationKind === 'folded' ? folded : title;
        const caseKey = `${key}-${annotationKind}`;
        const prefix = `# AI 拆解 · R9-01 ${caseKey}${nl}${nl}> 生成方式：旧版${nl}`;
        const prose = ['紧跟正文第一行', '紧跟正文第二行', '', '## R9 后续分节', '分节正文'].join(nl);
        const rawBody = `${prefix}> 参考模板：${annotation}${nl}${prose}`;
        const expectedBody = `${prefix}${prose}`;
        const markers = [refId, refBody, title, folded, annotation, '参考模板：'].filter(Boolean);
        const assertClean = (surface, label) => {
          for (const marker of markers) assert.equal(String(surface).includes(marker), false, `${caseKey} ${label} 不得出现 ${marker}`);
        };
        const topicRes = await owner.request('/api/marketing/topics', { method: 'POST', body: {
          title: `R9-01 读取目标 ${caseKey}`, source_type: 'manual', platform: 'douyin', business_line: 'general'
        } });
        assert.equal(topicRes.status, 200, topicRes.text.slice(0, 200));
        const topicId = topicRes.body.data.topic.id;
        const tplId = `ml_r9_unit_tpl_${caseKey}`;
        const meta = { referenceTemplateId: refId, referenceTemplateName: title };
        const baseTpl = {
          id: tplId, name: `AI拆解·R9-01 ${caseKey}`, platform: 'douyin', format: '分镜', business_line: 'general', status: 'active',
          structure: { breakdown: { hook3s: ['R9-01 钩子'] }, meta: { topicId, ...meta } }, body_md: rawBody,
          source_asset: `topic:${topicId}`, visibility: 'team', owner_id: 'demo_marketing', updated_by: '市场部示例', created_at: stamp, updated_at: stamp
        };
        storeRef._db.templates.push(baseTpl);
        // 非归属同事：列表 / bootstrap / 导出 / 复用
        const peerList = await peer.request('/api/marketing/templates');
        const peerBoot = await peer.request('/api/marketing/bootstrap');
        const peerExportJson = await peer.request('/api/marketing/export?resource=templates&format=json');
        const peerExportCsv = await peer.request('/api/marketing/export?resource=templates&format=csv');
        for (const [label, res] of [['列表', peerList], ['bootstrap', peerBoot], ['JSON 导出', peerExportJson], ['CSV 导出', peerExportCsv]]) {
          assert.equal(res.status, 200, `${caseKey} 同事${label} ${res.text.slice(0, 160)}`);
          assertClean(res.text, `同事${label}`);
        }
        for (const [label, item] of [
          ['列表', (peerList.body.data.items || []).find((row) => row.id === tplId)],
          ['bootstrap', (peerBoot.body.data.templates || []).find((row) => row.id === tplId)],
          ['JSON 导出', (peerExportJson.body.items || []).find((row) => row.id === tplId)]
        ]) {
          assert.ok(item, `${caseKey} 同事${label}应存在`);
          assert.equal(item.body_md, expectedBody, `${caseKey} 同事${label}逐字保留紧邻正文与后续分节`);
          assert.equal('referenceTemplateId' in (item.structure?.meta || {}), false);
          assert.equal('referenceTemplateName' in (item.structure?.meta || {}), false);
        }
        const peerReuse = await peer.request(`/api/marketing/topics/${topicId}/ai-breakdown`, { method: 'POST', body: {} });
        assert.equal(peerReuse.status, 200, `${caseKey} 同事复用 ${peerReuse.text.slice(0, 160)}`);
        assertClean(peerReuse.text, '同事复用');
        assert.equal(peerReuse.body.data.template.body_md, expectedBody);
        // 归属人 / 管理员保留原元数据与正文
        for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
          const listRes = await client.request('/api/marketing/templates');
          const bootRes = await client.request('/api/marketing/bootstrap');
          for (const item of [
            (listRes.body.data.items || []).find((row) => row.id === tplId),
            (bootRes.body.data.templates || []).find((row) => row.id === tplId)
          ]) {
            assert.equal(item.body_md, rawBody, `${caseKey} ${who} 保留原始正文`);
            assert.equal(item.structure.meta.referenceTemplateId, refId);
            assert.equal(item.structure.meta.referenceTemplateName, title);
          }
        }
        assert.equal(storeRef.getTemplate(tplId).body_md, rawBody);
        // 非归属同事 PATCH {name} / 完整脱敏表单：响应脱敏，库中原正文与元数据逐字保留
        const rename = await peer.request(`/api/marketing/templates/${encodeURIComponent(tplId)}`, { method: 'PATCH', body: { name: `${baseTpl.name} 改名` } });
        assert.equal(rename.status, 200, `${caseKey} PATCH {name} ${rename.text.slice(0, 200)}`);
        assertClean(rename.text, 'PATCH {name} 响应');
        assert.equal(rename.body.data.template.body_md, expectedBody);
        assert.equal(storeRef.getTemplate(tplId).body_md, rawBody, `${caseKey} PATCH {name} 后库中原正文逐字保留`);
        const peerForm = (await peer.request('/api/marketing/bootstrap')).body.data.templates.find((row) => row.id === tplId);
        assert.equal(peerForm.body_md, expectedBody);
        const formPatch = await peer.request(`/api/marketing/templates/${encodeURIComponent(tplId)}`, { method: 'PATCH', body: {
          name: `${baseTpl.name} 表单`, platform: peerForm.platform, format: peerForm.format, business_line: peerForm.business_line,
          body_md: peerForm.body_md, source_asset: peerForm.source_asset, structure: peerForm.structure, status: peerForm.status
        } });
        assert.equal(formPatch.status, 200, `${caseKey} PATCH 表单 ${formPatch.text.slice(0, 200)}`);
        assertClean(formPatch.text, 'PATCH 完整脱敏表单响应');
        assert.equal(formPatch.body.data.template.body_md, expectedBody);
        const afterForm = storeRef.getTemplate(tplId);
        assert.equal(afterForm.body_md, rawBody, `${caseKey} PATCH 完整脱敏表单后库中原正文逐字保留`);
        assert.equal(afterForm.structure.meta.referenceTemplateId, refId);
        assert.equal(afterForm.structure.meta.referenceTemplateName, title);
        // POST：同事响应脱敏且落库原文，归属人/管理员原样
        const postPayload = {
          name: `R9-01 ${caseKey} POST`, platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
          structure: { hook: 'R9-01 POST 结构', meta: { topicId: `mt_r9_post_${caseKey}`, ...meta } }, body_md: rawBody
        };
        const peerPost = await peer.request('/api/marketing/templates', { method: 'POST', body: postPayload });
        assert.equal(peerPost.status, 200, `${caseKey} 同事 POST ${peerPost.text.slice(0, 200)}`);
        assertClean(peerPost.text, '同事 POST 响应');
        assert.equal(peerPost.body.data.template.body_md, expectedBody);
        assert.equal(storeRef.getTemplate(peerPost.body.data.template.id).body_md, rawBody, `${caseKey} 同事 POST 落库保留原文`);
        for (const [who, client] of [['归属人', owner], ['管理员', admin]]) {
          const posted = await client.request('/api/marketing/templates', { method: 'POST', body: postPayload });
          assert.equal(posted.status, 200, `${caseKey} ${who} POST ${posted.text.slice(0, 200)}`);
          assert.equal(posted.body.data.template.body_md, rawBody);
          assert.equal(posted.body.data.template.structure.meta.referenceTemplateId, refId);
          assert.equal(posted.body.data.template.structure.meta.referenceTemplateName, title);
        }
        // 私有拆解主动分享：落库与分享后同事读取逐字保留紧邻正文
        const shareTopic = await owner.request('/api/marketing/topics', { method: 'POST', body: {
          title: `R9-01 私有分享目标 ${caseKey}`, source_type: 'collection', platform: 'douyin',
          platform_item_id: `r9-01-share-${caseKey}`, source_url: `https://example.com/r9/01/${caseKey}`, business_line: 'general'
        } });
        assert.equal(shareTopic.status, 200, shareTopic.text.slice(0, 200));
        const shareTopicId = shareTopic.body.data.topic.id;
        const shareTplId = `ml_r9_unit_share_${caseKey}`;
        storeRef._db.templates.push({
          ...baseTpl, id: shareTplId, name: `AI拆解·R9-01 分享 ${caseKey}`,
          structure: { breakdown: { hook3s: ['R9-01 分享钩子'] }, meta: { topicId: shareTopicId, ...meta } },
          body_md: rawBody, source_asset: `topic:${shareTopicId}`, visibility: 'private'
        });
        const shared = await owner.request(`/api/marketing/topics/${shareTopicId}/share`, { method: 'POST', body: { shared: true } });
        assert.equal(shared.status, 200, `${caseKey} 分享 ${shared.text.slice(0, 200)}`);
        assert.equal(shared.body.data.topic.visibility, 'team');
        const persisted = storeRef.getTemplate(shareTplId);
        assert.equal(persisted.visibility, 'team');
        assert.equal(persisted.body_md, expectedBody, `${caseKey} 分享落库逐字保留紧邻正文`);
        assert.equal('referenceTemplateId' in persisted.structure.meta, false);
        assert.equal('referenceTemplateName' in persisted.structure.meta, false);
        assertClean(persisted.body_md, '分享落库正文');
        const sharedPeerView = (await peer.request('/api/marketing/templates')).body.data.items.find((row) => row.id === shareTplId);
        assert.equal(sharedPeerView?.body_md, expectedBody, `${caseKey} 分享后同事视图逐字保留紧邻正文`);
        assertClean(JSON.stringify(sharedPeerView), '分享后同事视图');
      }
    }
  } finally {
    await srv.close();
  }
});
