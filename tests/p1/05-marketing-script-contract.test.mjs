import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_THRESHOLDS, evaluateLowFan, validateTopicPayload, defaultScoringConfig
} from '../../operations-console/src/marketing-core.mjs';
import {
  generateTemplateFallback, isPlayableVoiceover, normalizeBreakdownResult, playableScriptIssues, buildTemplateStructure
} from '../../operations-console/src/marketing-ai-core.mjs';
import { ACCOUNTS, loginClient, startAppServer } from './helpers.mjs';

/**
 * 历史事故回归 5：新媒体一线直拍业务契约。
 * 事故背景：粉丝数缺失/为空被当成必填阻断选题入库或 AI 拆解；拆解结果缺少可拍字段；
 *          机械校验过度设防把正常一线口播/分镜全部拦下，导致市场部无法产出可拍脚本。
 */

const CREATED_TOPIC_BASE = {
  platform: 'douyin',
  business_line: 'yongxun',
  source_type: 'manual',
  source_url: 'https://www.douyin.com/video/7000000000000000001',
  notes: '家长担心孩子怕水，想看看第一节课怎么引导'
};

test('粉丝数缺失/为空/待核不阻断选题入库，门禁只标记待核而永不误判低粉高赞', () => {
  const scoring = defaultScoringConfig('2026-12-26T00:00:00.000Z');
  for (const authorFans of [undefined, null, '', '   ', '待核', '约1.5万']) {
    const validated = validateTopicPayload({
      title: `粉丝数可选-${String(authorFans)}`,
      ...CREATED_TOPIC_BASE,
      author_fans: authorFans
    }, { actor: { id: 'demo_admin', name: '杨馆长' }, nowMs: Date.parse('2026-12-26T02:00:00.000Z'), scoringConfig: scoring });
    assert.equal(validated.title.startsWith('粉丝数可选-'), true);
    if (authorFans === undefined || authorFans === null || String(authorFans).trim() === '') {
      assert.equal(validated.author_fans, null, '空粉丝数应归一化为 null，不得抛错');
    }
    const gate = evaluateLowFan({ authorFans: validated.author_fans, likes: 900, publishDate: '2026-12-20' }, scoring, Date.parse('2026-12-26T02:00:00.000Z'));
    assert.equal(gate.low_fan_verified, false, '粉丝缺失/约数绝不可判为低粉高赞');
    assert.equal(gate.low_fan_status, 'pending_verify', '粉丝缺失/约数应进入待核');
    assert.match(gate.low_fan_label, /待核/);
  }
  // 精确粉丝数仍按原硬门禁工作，未被放宽
  const precise = evaluateLowFan({ authorFans: 2000, likes: 900, publishDate: '2026-12-20' }, scoring, Date.parse('2026-12-26T02:00:00.000Z'));
  assert.equal(precise.low_fan_status, 'low_fan_verified');
  const highFans = evaluateLowFan({ authorFans: DEFAULT_THRESHOLDS.fansMax, likes: 900, publishDate: '2026-12-20' }, scoring, Date.parse('2026-12-26T02:00:00.000Z'));
  assert.equal(highFans.low_fan_status, 'not_qualified');
});

test('模板降级脚本满足 28 度可拍契约：反常识钩子、7 镜连续分镜、可念口播、画面与拍摄信息齐全且不被误拦', () => {
  for (const businessLine of ['yongxun', 'huiji']) {
    const fallback = generateTemplateFallback({
      topic: { title: '孩子怕水第一次下水怎么拍', business_line: businessLine, notes: '先体验再决定' }
    });
    const result = normalizeBreakdownResult(fallback);
    const issues = playableScriptIssues(result);
    assert.deepEqual(issues, [], `${businessLine} 降级脚本不应被可拍校验误拦: ${issues.join('; ')}`);

    // 钩子：3 条非空反常识/场景钩子
    assert.equal(result.hook3s.length, 3, '必须提供 3 条钩子候选');
    assert.ok(result.hook3s.every((hook) => typeof hook === 'string' && hook.trim().length >= 6), '每条钩子必须可读');

    // 分镜：7 镜，首镜 0–3 秒，时间连续，末镜结束等于拍摄时长
    const script = result.douyinScript;
    assert.ok(script.title && script.title.length > 0, '必须有抖音标题');
    assert.equal(script.storyboard.length, 7, '必须是 7 镜完整分镜');
    assert.match(script.storyboard[0].shot, /^0\s*[-–—~～至]\s*3\s*秒?$/, '首镜必须是 0–3 秒钩子');
    let end = 0;
    for (const [index, shot] of script.storyboard.entries()) {
      const timing = /^(\d+)\s*[-–—~～至]\s*(\d+)\s*秒?$/.exec(shot.shot);
      assert.ok(timing, `第 ${index + 1} 镜时间格式无效: ${shot.shot}`);
      assert.equal(Number(timing[1]), end, `第 ${index + 1} 镜时间必须与上一镜连续`);
      end = Number(timing[2]);
      assert.ok(shot.visual.trim().length > 0, `第 ${index + 1} 镜必须有可拍画面`);
      assert.ok(shot.subtitle.trim().length > 0, `第 ${index + 1} 镜必须有字幕`);
      assert.equal(isPlayableVoiceover(shot.voiceover), true, `第 ${index + 1} 镜口播必须可直接念: ${shot.voiceover}`);
    }
    assert.ok(script.cta && script.cta.trim().length > 0, '必须保留唯一评论/行动引导');

    // 拍摄信息：时长 45–65 秒且等于分镜末镜；人设/场景/封面/话题/道具/禁拍/授权齐全
    assert.ok(result.shootSpec, '必须输出 shootSpec 拍摄信息');
    assert.ok(result.shootSpec.durationSeconds >= 45 && result.shootSpec.durationSeconds <= 65);
    assert.equal(end, result.shootSpec.durationSeconds, '末镜结束时间必须等于成片时长');
    for (const field of ['persona', 'setting', 'coverText']) {
      assert.ok(result.shootSpec[field] && String(result.shootSpec[field]).trim().length > 0, `shootSpec.${field} 不能为空`);
    }
    assert.ok(result.shootSpec.hashtags.length >= 4, '话题标签至少 4 个');
    assert.ok(result.shootSpec.props.length >= 1, '必须给出可落地道具');
    assert.ok(result.shootSpec.avoidFilming.length >= 1, '必须给出禁拍项');
    assert.ok(result.shootSpec.permissions.length >= 1, '必须给出授权项');
    assert.ok(result.complianceChecklist.length >= 3, '必须带合规核对清单');

    // 可落库到模板结构且不超预算
    const structure = buildTemplateStructure(result, { mode: 'template_fallback', degraded: true });
    assert.ok(Array.isArray(structure.script.storyboard) && structure.script.storyboard.length === 7);
    assert.equal(structure.shootSpec.durationSeconds, result.shootSpec.durationSeconds);
    assert.ok(JSON.stringify(structure).length <= 11600);
  }
});

test('可拍校验只拦真正不可拍/违规内容，不过度机械设防，旧结果缺 shootSpec 仍可读', () => {
  // 正常一线口语（12–40 字、1–2 句、带逗号停顿、反问收尾）必须放行
  for (const line of [
    '孩子第一次下水别急着拉他，先让他坐在池边看一会儿。',
    '你以为学游泳要先会憋气吗？其实先学会放松更重要。',
    '换好泳衣才发现泳池不合适，进馆先走这条路线。'
  ]) {
    assert.equal(isPlayableVoiceover(line), true, `自然口语不应被误拦: ${line}`);
  }
  // 真正的违规/不可拍内容必须拦截：感叹号、承诺性用语、过短、超长
  for (const line of [
    '包学会！三天速成游泳。',
    '首先我们要做好热身，其次再下水。',
    '太短了',
    '这一句话故意写得非常非常非常长已经远远超过了单镜口播字数上限四十个字的要求所以必须被校验拦下来才对。'
  ]) {
    assert.equal(isPlayableVoiceover(line), false, `不可拍/违规口播必须拦截: ${line}`);
  }

  const fallback = generateTemplateFallback({ topic: { title: '孩子怕水先这样拍', business_line: 'yongxun' } });
  const good = normalizeBreakdownResult(fallback);
  assert.deepEqual(playableScriptIssues(good), [], '正常可拍脚本不应有阻断项');

  // 真正缺字段（分镜不足 7 镜）才报问题
  const brokenShots = JSON.parse(JSON.stringify(good));
  brokenShots.douyinScript.storyboard = brokenShots.douyinScript.storyboard.slice(0, 5);
  assert.ok(playableScriptIssues(brokenShots).some((msg) => msg.includes('七行完整分镜')), '分镜缺失必须被拦截');

  // 旧结果没有 shootSpec：保持可读，不被机械校验阻断
  const legacy = normalizeBreakdownResult({
    hooks: ['先别急着让孩子下水'],
    structure: ['开场抛问题', '中段给方法', '结尾给引导'],
    douyinScript: {
      title: '旧版脚本',
      storyboard: [{ shot: '0–3秒', visual: '教练站在池边', voiceover: '孩子第一次下水别急着拉他，先让他坐在池边看一会儿。', subtitle: '先坐池边' }],
      cta: '评论：体验'
    }
  });
  assert.equal(legacy.shootSpec, undefined, '旧结果不强行补 shootSpec');
  assert.deepEqual(playableScriptIssues(legacy), [], '旧结果缺 shootSpec 时必须保持可读');

  // 别名输入（hooks/shots/visual）仍可规范化为标准字段
  assert.equal(legacy.hook3s.length, 1);
  assert.equal(legacy.douyinScript.storyboard[0].visual, '教练站在池边');
});

test('HTTP 全链路：缺粉丝/空粉丝选题可入库并完成 AI 拆解（降级），返回可直接拍摄的脚本结构', async () => {
  const srv = await startAppServer();
  try {
    const admin = await loginClient(srv.base, ACCOUNTS.admin.phone, ACCOUNTS.admin.password);
    assert.equal(admin.result.status, 200, '总监测试账号登录失败');

    const createdTopics = [];
    for (const authorFans of [null, '', '待核']) {
      const created = await admin.request('/api/marketing/topics', {
        method: 'POST',
        body: {
          ...CREATED_TOPIC_BASE,
          title: `一线缺粉丝选题-${JSON.stringify(authorFans)}`,
          author_fans: authorFans,
          likes: 1280,
          publish_date: '2026-12-20'
        }
      });
      assert.equal(created.status, 200, `粉丝数为 ${JSON.stringify(authorFans)} 时选题入库不得被阻断: ${created.text}`);
      assert.equal(created.body.success, true);
      const topic = created.body.data.topic;
      assert.ok(topic?.id, '应返回新建选题');
      assert.equal(topic.low_fan_status, 'pending_verify', '缺粉丝/待核样本必须进入待核');
      assert.equal(topic.low_fan_verified, false);
      createdTopics.push(topic);
    }

    // 缺 AI 桥且未允许降级：必须返回明确可重试 503，不当假成功
    const noFallback = await admin.request(`/api/marketing/topics/${createdTopics[0].id}/ai-breakdown`, { method: 'POST', body: {} });
    assert.equal(noFallback.status, 503);
    assert.equal(noFallback.body.success, false);
    assert.ok(['MARKETING_AI_UNAVAILABLE', 'MARKETING_AI_TIMEOUT'].includes(noFallback.body.code));

    // 允许降级：缺粉丝选题成功产出可拍脚本（模板降级明确标注，不伪装成 AI）
    const breakdown = await admin.request(`/api/marketing/topics/${createdTopics[0].id}/ai-breakdown`, { method: 'POST', body: { fallback: true } });
    assert.equal(breakdown.status, 200, `缺粉丝选题 AI 拆解降级不得被阻断: ${breakdown.text}`);
    assert.equal(breakdown.body.success, true);
    const data = breakdown.body.data;
    assert.equal(data.degraded, true);
    assert.match(String(data.warning || ''), /模板降级（非AI）/);
    assert.ok(Array.isArray(data.breakdown.hook3s) && data.breakdown.hook3s.length === 3, '返回结构必须含 3 条钩子');
    assert.equal(data.script.storyboard.length, 7, '返回结构必须含 7 镜分镜');
    for (const shot of data.script.storyboard) {
      assert.ok(shot.visual && shot.voiceover && shot.subtitle, '每镜必须含画面/口播/字幕');
      assert.equal(isPlayableVoiceover(shot.voiceover), true, `口播必须可直接拍摄: ${shot.voiceover}`);
    }
    assert.ok(data.shootSpec && data.shootSpec.durationSeconds >= 45 && data.shootSpec.durationSeconds <= 65, '必须返回拍摄信息');
    assert.ok(data.shootSpec.persona && data.shootSpec.setting && data.shootSpec.hashtags.length >= 4);
    assert.ok(data.template?.id, '拆解结果应持久化为模板记录');
    assert.equal(data.template.source_asset, `topic:${createdTopics[0].id}`, '模板来源应绑定选题');
    assert.deepEqual(playableScriptIssues({
      shootSpec: data.shootSpec,
      douyinScript: data.script
    }), [], 'HTTP 返回的拆解结果必须通过可拍校验');
  } finally {
    await srv.close();
  }
});
