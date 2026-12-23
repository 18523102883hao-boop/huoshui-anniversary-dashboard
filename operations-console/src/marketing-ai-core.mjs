import { StoreError } from './store-utils.mjs';
import { BUSINESS_LINE_LABELS, PLATFORM_LABELS } from './marketing-core.mjs';

/**
 * 新媒体营销中心 · AI 拆解与脚本生成（纯逻辑 + 本机 AI 桥客户端）。
 *
 * 数据流：BFF 取 topic + 业务知识(marketing_knowledge) + 内容模板(marketing_templates) → 组装 prompt
 * → 经本机 Mac mini 轻量 AI 桥（127.0.0.1:18883，现有 OpenCode Go 通道，不新增付费订阅）
 * → 结构化结果 → 截断/压缩到模板字段限制内 → 保存为 source_asset=`topic:<topicId>` 的 marketing_templates 记录。
 * 红线：密钥只存在本机钥匙串/桥进程中，BFF 与桥都不打印、不落盘、不写入任何仓库/日志/文档；
 *      AI 不可用时返回可重试错误，并按请求提供本地确定性模板降级（输出明确标注「模板降级（非AI）」）。
 */

export const MARKETING_AI_BRIDGE_TIMEOUT_MS = 120000; // ≥90s
export const MARKETING_AI_STRUCTURE_MAX_CHARS = 12000;
export const MARKETING_AI_STRUCTURE_BUDGET = 11600;
export const MARKETING_AI_BODY_MD_MAX = 8000;
export const MARKETING_AI_DETAIL_MAX = 1000;
export const MARKETING_AI_TEMPLATE_PREFIX = 'AI拆解·';
export const MARKETING_AI_FALLBACK_LABEL = '模板降级（非AI）';
export const MARKETING_AI_MODEL_DEFAULT = 'deepseek-v4.1-flash';

export function clipText(value, max) {
  const text = String(value ?? '').trim();
  if (!max || max <= 0) return '';
  if (text.length <= max) return text;
  return max === 1 ? '…' : `${text.slice(0, max - 1)}…`;
}

function toText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return ''; }
}

function toList(value, maxItems, maxLen) {
  let items = [];
  if (Array.isArray(value)) {
    items = value.map((item) => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        return Object.values(item).filter((v) => typeof v === 'string' || typeof v === 'number').map(String).join(' ');
      }
      return toText(item);
    });
  } else if (typeof value === 'string') {
    items = value.split(/\r?\n+/);
  }
  return items
    .map((item) => String(item ?? '').replace(/^\s*(?:[-*•·]|\d+[.、)])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((item) => clipText(item, maxLen));
}

export function isAiGeneratedTemplate(template) {
  return Boolean(template) && String(template.name || '').startsWith(MARKETING_AI_TEMPLATE_PREFIX) && String(template.source_asset || '').startsWith('topic:');
}

export function findAiTemplateForTopic(templates, topicId) {
  const key = `topic:${String(topicId ?? '')}`;
  const list = Array.isArray(templates) ? templates : [];
  return list.find((item) => isAiGeneratedTemplate(item) && String(item.source_asset || '') === key) || null;
}

/* ------------------------------ 本机 AI 桥客户端 ------------------------------ */

/**
 * 调用本机 AI 桥 POST /ai/breakdown。
 * 超时下限 90s；桥/上游不可用统一映射为可重试 StoreError（503/504），不泄露上游细节或密钥。
 */
export function createMarketingAiBridgeClient({ baseUrl = '', timeoutMs = MARKETING_AI_BRIDGE_TIMEOUT_MS, fetchImpl = null } = {}) {
  const root = String(baseUrl || '').trim().replace(/\/+$/, '');
  const timeout = Math.max(90000, Number(timeoutMs) || MARKETING_AI_BRIDGE_TIMEOUT_MS);
  const doFetch = fetchImpl || globalThis.fetch;

  async function generate({ system = '', prompt = '', requestId = '' } = {}) {
    if (!root) throw new StoreError('MARKETING_AI_UNAVAILABLE', 'AI 桥尚未配置，请联系运维', 503);
    if (!String(prompt || '').trim()) throw new StoreError('MARKETING_AI_UNAVAILABLE', 'AI 拆解提示词为空', 503);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let response;
    try {
      response = await doFetch(`${root}/ai/breakdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ system, prompt, requestId }),
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw new StoreError('MARKETING_AI_TIMEOUT', 'AI 拆解响应超时，请稍后重试或使用模板降级生成', 504);
      throw new StoreError('MARKETING_AI_UNAVAILABLE', 'AI 通道暂不可用，请稍后重试或使用模板降级生成', 503);
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (response.ok && payload && payload.ok === true && payload.data && typeof payload.data === 'object') {
      return payload.data;
    }
    const code = String(payload?.code || '').trim();
    if (code === 'AI_UPSTREAM_TIMEOUT') throw new StoreError('MARKETING_AI_TIMEOUT', 'AI 拆解响应超时，请稍后重试或使用模板降级生成', 504);
    throw new StoreError('MARKETING_AI_UNAVAILABLE', 'AI 通道暂不可用，请稍后重试或使用模板降级生成', 503);
  }

  return { configured: Boolean(root), timeoutMs: timeout, generate };
}

/* ------------------------------ 模板选择与 Prompt 组装 ------------------------------ */

/** 选取最适合当前选题的参考内容模板：抖音 + 分镜/口播 + 同业务线/通用优先，按 id 兜底保证确定性 */
export function selectReferenceTemplate(topic = {}, templates = []) {
  const active = (Array.isArray(templates) ? templates : []).filter((item) => item && item.status !== 'archived' && item.status !== 'draft' && !isAiGeneratedTemplate(item));
  if (!active.length) return null;
  const score = (item) => {
    let total = 0;
    if (item.platform === 'douyin') total += 4;
    if (item.platform === topic.platform) total += 2;
    if (item.format === '分镜') total += 3;
    else if (item.format === '口播') total += 2;
    if (item.business_line === topic.business_line) total += 4;
    else if (item.business_line === 'general') total += 2;
    return total;
  };
  return active.slice().sort((a, b) => score(b) - score(a) || String(a.id || '').localeCompare(String(b.id || '')))[0] || null;
}

export function buildBreakdownPrompt({ topic = {}, knowledge = [], templates = [] } = {}) {
  const referenceTemplate = selectReferenceTemplate(topic, templates);
  const system = [
    '你是「28度活水泳训」新媒体营销中心的内容拆解助手。基于给定选题事实、业务知识与内容模板，输出供市场部同事直接拍摄与改写使用的拆解、口播稿与分镜脚本。',
    '硬性要求：',
    '1. 只使用选题事实与业务知识中的信息；不编造价格、优惠、资质、检测数值、学员案例与效果数据。',
    '2. 合规红线：严禁绝对化/承诺性用语（最、第一、唯一、国家级、顶级、包学会、百分百、零风险、全网最低、永不、绝对安全等）；不承诺学会周期、提分或减脂具体斤数；不制造焦虑、不贬低同行；涉及价格/优惠/名额以门店当期公示为准；提醒使用已授权画面、不拍其他学员正脸。',
    '3. 只输出一个 JSON 对象，不要输出 Markdown 代码块、注释或额外解释。全部使用简体中文。',
    '4. JSON 字段必须完整且为以下结构：',
    '{"hook3s":["黄金3秒开场钩子（3条）","...","..."],"structure":["0-3s 开场...","..."],"whyItWorks":["为什么有效（3-5条）"],"copyablePoints":["普通员工可复制的要点（3-6条）"],"fit28du":"与28度活水泳训业务/产品/课程的结合点","complianceNotes":["发布前合规与隐私提醒"],"douyinScript":{"title":"抖音标题","oralScript":"完整口播稿，约30-45秒，口语化","storyboard":[{"shot":"1","visual":"画面内容","voiceover":"该镜口播或音效","subtitle":"该镜字幕"}],"cta":"行动引导"},"xhsRewrite":"小红书改写文案（含标题/正文/标签）","pyqCopy":"朋友圈转发文案"}',
    '5. storyboard 须为 4-6 个镜头；口播稿控制在 600 字内；各字段精炼，避免空话套话。'
  ].join('\n');

  const topicFacts = {
    title: String(topic.title || ''),
    platform: PLATFORM_LABELS[topic.platform] || topic.platform || '',
    source_type: String(topic.source_type || ''),
    business_line: BUSINESS_LINE_LABELS[topic.business_line] || topic.business_line || '通用',
    author_name: String(topic.author_name || ''),
    author_fans: topic.author_fans ?? '未知',
    likes: topic.likes ?? '未知',
    collects: topic.collects ?? '未知',
    comments_count: topic.comments_count ?? '未知',
    publish_date: String(topic.publish_date || ''),
    notes: clipText(String(topic.notes || '').replace(/\s+/g, ' '), 1200),
    evidence_note: clipText(String(topic.evidence_note || '').replace(/\s+/g, ' '), 300),
    source_url: clipText(String(topic.source_url || ''), 300)
  };

  const knowledgeLines = [];
  let knowledgeChars = 0;
  for (const item of Array.isArray(knowledge) ? knowledge : []) {
    if (!item || item.status === 'archived') continue;
    const content = clipText(String(item.content || '').replace(/\s+/g, ' '), 420);
    const line = `- [${item.category || '业务知识'}] ${clipText(String(item.title || ''), 60)}：${content}`;
    if (knowledgeChars + line.length > 5200) break;
    knowledgeLines.push(line);
    knowledgeChars += line.length;
  }

  let templateBlock = '（无可用内容模板，按抖音分镜+口播通用结构输出）';
  if (referenceTemplate) {
    const tplStructure = clipText(JSON.stringify(referenceTemplate.structure || {}), 1400);
    templateBlock = [
      `模板名称：${referenceTemplate.name}（平台 ${referenceTemplate.platform} / 形式 ${referenceTemplate.format} / 业务线 ${BUSINESS_LINE_LABELS[referenceTemplate.business_line] || '通用'}）`,
      `模板结构参考：${tplStructure}`,
      `模板正文参考：${clipText(String(referenceTemplate.body_md || '').replace(/\s+/g, ' '), 600)}`
    ].join('\n');
  }

  const prompt = [
    '请拆解以下选题，并生成可直接拍摄/改写的抖音口播分镜脚本、小红书改写与朋友圈文案。',
    '',
    '【选题事实】',
    JSON.stringify(topicFacts, null, 2),
    '',
    '【业务知识（28度活水泳训：四赛道/产品/课程/水质/师资/常见问题/合规词）】',
    knowledgeLines.join('\n') || '（暂无业务知识，请遵守合规要求并使用通用泳训表达）',
    '',
    '【参考内容模板】',
    templateBlock,
    '',
    '请严格按系统要求只输出一个 JSON 对象。'
  ].join('\n');

  return { system, prompt, referenceTemplate };
}

/* ------------------------------ 结果解析、规范化与截断 ------------------------------ */

export function parseAiJsonContent(text) {
  let value = String(text ?? '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(value);
  if (fence) value = fence[1].trim();
  if (!value.startsWith('{')) {
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start >= 0 && end > start) value = value.slice(start, end + 1);
  }
  return JSON.parse(value);
}

/** 把模型返回（对象或 JSON 文本）规范化并夹紧到各字段上限；核心字段缺失时抛 INVALID_AI_RESULT */
export function normalizeBreakdownResult(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = parseAiJsonContent(raw); } catch { throw new Error('INVALID_AI_RESULT'); }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('INVALID_AI_RESULT');

  const hook3s = toList(data.hook3s ?? data.hooks ?? data.gold3s, 3, 100);
  const structure = toList(data.structure ?? data.structurePoints, 8, 140);
  const whyItWorks = toList(data.whyItWorks ?? data.why_it_works, 6, 180);
  const copyablePoints = toList(data.copyablePoints ?? data.copyable_points, 8, 180);
  const fit28du = clipText(toText(data.fit28du ?? data.fit_28du ?? data.fit), 360);
  const complianceNotes = toList(data.complianceNotes ?? data.compliance_notes, 8, 180);

  const scriptSrc = data.douyinScript ?? data.douyin_script ?? data.script;
  const s = scriptSrc && typeof scriptSrc === 'object' && !Array.isArray(scriptSrc) ? scriptSrc : {};
  const title = clipText(toText(s.title ?? data.title), 60);
  const oralScript = clipText(toText(s.oralScript ?? s.oral_script ?? data.oralScript ?? data.oral_script), 900);
  const rawShots = Array.isArray(s.storyboard) ? s.storyboard
    : (Array.isArray(s.shots) ? s.shots : (Array.isArray(data.storyboard) ? data.storyboard : []));
  const storyboard = rawShots.slice(0, 6).map((row, index) => {
    const r = row && typeof row === 'object' && !Array.isArray(row) ? row : { visual: row };
    const shotRaw = String(r.shot ?? r.time ?? (index + 1)).replace(/^镜(?:头)?\s*/, '').trim() || String(index + 1);
    return {
      shot: clipText(shotRaw, 32),
      visual: clipText(toText(r.visual ?? r.scene ?? r.picture ?? r.frame), 110),
      voiceover: clipText(toText(r.voiceover ?? r.voice ?? r.line ?? r.audio), 190),
      subtitle: clipText(toText(r.subtitle ?? r.sub ?? r.caption ?? r.text), 90)
    };
  }).filter((row) => row.visual || row.voiceover || row.subtitle || row.subtitle);
  const cta = clipText(toText(s.cta ?? data.cta), 120);
  const xhsRewrite = clipText(toText(data.xhsRewrite ?? data.xhs_rewrite ?? data.xhs), 700);
  const pyqCopy = clipText(toText(data.pyqCopy ?? data.pyq_copy ?? data.pyq ?? data.moments), 420);

  if (!hook3s.length || !structure.length || (!oralScript && !storyboard.length)) {
    throw new Error('INVALID_AI_RESULT');
  }
  return {
    hook3s, structure, whyItWorks, copyablePoints, fit28du, complianceNotes,
    douyinScript: { title: title || clipText(hook3s[0], 40), oralScript, storyboard, cta },
    xhsRewrite, pyqCopy
  };
}

function scaleStrings(node, ratio) {
  if (typeof node === 'string') return clipText(node, Math.max(4, Math.floor(node.length * ratio)));
  if (Array.isArray(node)) return node.map((item) => scaleStrings(item, ratio));
  if (node && typeof node === 'object') {
    const next = {};
    for (const [key, value] of Object.entries(node)) next[key] = scaleStrings(value, ratio);
    return next;
  }
  return node;
}

/** 严格保证 JSON.stringify(structure).length <= maxChars（默认 11600，低于模板 12000 上限） */
export function fitStructureToBudget(structure, maxChars = MARKETING_AI_STRUCTURE_BUDGET) {
  const out = JSON.parse(JSON.stringify(structure ?? {}));
  const size = () => JSON.stringify(out).length;
  let guard = 0;
  while (size() > maxChars && guard < 32) {
    guard += 1;
    if (out.breakdown && typeof out.breakdown === 'object') out.breakdown = scaleStrings(out.breakdown, 0.82);
    if (out.script && typeof out.script === 'object') out.script = scaleStrings(out.script, 0.82);
    if (Array.isArray(out.script?.storyboard) && out.script.storyboard.length > 4) out.script.storyboard = out.script.storyboard.slice(0, 4);
    else if (Array.isArray(out.script?.storyboard) && out.script.storyboard.length > 3) out.script.storyboard = out.script.storyboard.slice(0, 3);
    if (Array.isArray(out.breakdown?.structure) && out.breakdown.structure.length > 4) out.breakdown.structure = out.breakdown.structure.slice(0, 4);
    if (Array.isArray(out.breakdown?.whyItWorks) && out.breakdown.whyItWorks.length > 3) out.breakdown.whyItWorks = out.breakdown.whyItWorks.slice(0, 3);
    if (Array.isArray(out.breakdown?.copyablePoints) && out.breakdown.copyablePoints.length > 3) out.breakdown.copyablePoints = out.breakdown.copyablePoints.slice(0, 3);
    if (Array.isArray(out.breakdown?.complianceNotes) && out.breakdown.complianceNotes.length > 3) out.breakdown.complianceNotes = out.breakdown.complianceNotes.slice(0, 3);
  }
  if (size() > maxChars) throw new Error('STRUCTURE_TOO_LARGE');
  return out;
}

/** 拆分后的模板 structure：{ breakdown, script, meta }，先按上限规范化再按 11600 字符预算压缩 */
export function buildTemplateStructure(result, meta, maxChars = MARKETING_AI_STRUCTURE_BUDGET) {
  const breakdown = {
    hook3s: [...(result.hook3s || [])],
    structure: [...(result.structure || [])],
    whyItWorks: [...(result.whyItWorks || [])],
    copyablePoints: [...(result.copyablePoints || [])],
    fit28du: String(result.fit28du || ''),
    complianceNotes: [...(result.complianceNotes || [])],
    xhsRewrite: String(result.xhsRewrite || ''),
    pyqCopy: String(result.pyqCopy || '')
  };
  const script = {
    title: String(result.douyinScript?.title || ''),
    oralScript: String(result.douyinScript?.oralScript || ''),
    storyboard: (result.douyinScript?.storyboard || []).map((shot) => ({
      shot: String(shot.shot ?? ''), visual: String(shot.visual ?? ''), voiceover: String(shot.voiceover ?? ''), subtitle: String(shot.subtitle ?? '')
    })),
    cta: String(result.douyinScript?.cta || '')
  };
  return fitStructureToBudget({ breakdown, script, meta: { ...(meta || {}) } }, maxChars);
}

/* ------------------------------ 本地确定性模板降级（非AI） ------------------------------ */

/** 不依赖任何网络/时间/随机数：同一 topic 永远生成同一份降级内容，明确标注为模板降级 */
export function generateTemplateFallback({ topic = {}, template = null } = {}) {
  void template;
  const title = clipText(String(topic.title || '未命名选题'), 60);
  const notes = clipText(String(topic.notes || '').replace(/\s+/g, ' '), 80);
  const lineLabel = BUSINESS_LINE_LABELS[topic.business_line] || '通用';
  const businessFocus = topic.business_line === 'huiji'
    ? '会籍到店体验与场馆参观'
    : topic.business_line === 'yongxun'
      ? '儿童/成人泳训课堂体验与教练引导'
      : '到店体验、课堂实拍与场馆环境展示';
  const hook3s = [
    `开场抛出选题场景：「${title}」`,
    notes ? `选题拆解要点：${notes}` : `先说结论：先体验、再决定，${businessFocus}看得见`,
    '别急着做决定，先看清这 3 个课堂细节'
  ].map((item) => clipText(item, 100));

  const structure = [
    '0-3s 黄金开场：还原选题对应的真实场景或家长疑问',
    '3-10s 痛点共情：说出家长/学员的具体顾虑（怕水、怕不适应、怕信息不透明）',
    '10-22s 方法与卖点：结合 28度恒温活水、分级课程与小班教学讲清 1 个可验证细节',
    '22-30s 行动引导：体验课/私信关键词/到店预约（以门店当期公示为准）'
  ];
  const whyItWorks = [
    '开场直接对应选题的高频痛点，降低划走率',
    '中段用课堂细节与场馆环境替代空泛口号，建立信任',
    '结尾只保留一个行动指令，便于评论与私信转化'
  ];
  const copyablePoints = [
    '前 3 秒用家长原话或真实场景做钩子（可直接沿用选题标题）',
    '每 3-5 秒切一次画面，口播与字幕同步',
    '卖点只讲 1 个核心差异 + 1 个课堂细节',
    '结尾统一引导：「评论区留『体验』」或私信预约'
  ];
  const fit28du = clipText(
    `贴合${lineLabel}业务：围绕 28度恒温活水泳池、分级泳训课程与小班教学，突出「先体验再决定」，不承诺学习周期与效果，价格与排期以门店当期公示为准。`,
    280
  );
  const complianceNotes = [
    '禁用绝对化/承诺性用语（最、第一、唯一、包学会、百分百、零风险等）',
    '不承诺学会周期、提分或减脂具体斤数，不制造焦虑、不贬低同行',
    '价格、优惠与名额以门店当期公示为准',
    '仅使用已授权画面，不拍摄其他学员/家长正脸与个人信息'
  ];
  const oralScript = clipText(
    '孩子一说下水就哭，先别急着给孩子贴「胆小」的标签。\n' +
    '在 28度活水恒温泳池，教练会先蹲下来和孩子平视，从吹泡泡、扶池边漂浮开始，让孩子先适应水性和呼吸节奏。\n' +
    '课堂采用小班教学，课前沟通、课中安全看护、课后反馈，家长在等候区也能看到孩子的每一步变化。\n' +
    '具体课程级别与排期以门店当期课表为准。想带孩子先感受一次，评论区留「体验」，我们帮你预约到店体验课。',
    700
  );
  const storyboard = [
    { shot: '1', visual: '泳池边，孩子拉着家长的手看向水面', voiceover: '孩子一说下水就哭，先别急着贴标签', subtitle: '孩子怕水不敢下水？' },
    { shot: '2', visual: '教练蹲下与孩子平视，示范吹泡泡', voiceover: '先适应水性，从吹泡泡和扶池边开始', subtitle: '先适应，不着急' },
    { shot: '3', visual: '孩子尝试扶池边漂浮，教练在旁保护', voiceover: '小班教学，教练全程看护与反馈', subtitle: '一步步建立安全感' },
    { shot: '4', visual: '恒温泳池与场馆环境空镜，家长在等候区', voiceover: '28度恒温活水，环境干净明亮', subtitle: '28度恒温活水 · 小班教学' },
    { shot: '5', visual: '教练与孩子击掌，画面出现引导字幕', voiceover: '想先体验一次，评论区留「体验」', subtitle: '评论区留「体验」预约到店' }
  ];
  return {
    hook3s, structure, whyItWorks, copyablePoints, fit28du, complianceNotes,
    douyinScript: {
      title: clipText(title, 40),
      oralScript,
      storyboard,
      cta: '评论区留「体验」，预约到店体验课（以门店当期安排为准）'
    },
    xhsRewrite: clipText(
      `标题：${title}\n` +
      '正文：带娃学游泳前，建议先到馆看看这 3 个细节——① 泳池是否恒温、水质检测是否每日公示；② 教练是否先做课前沟通、循序引导；③ 是否小班教学、课后有反馈。\n' +
      '到店先体验再决定，课程与价格以门店当期公示为准。\n' +
      '标签：#亲子游泳 #儿童泳训 #学游泳避坑 #本地生活',
      460
    ),
    pyqCopy: clipText(
      '今天在馆里看到一个小朋友，从一开始抓着家长的手不敢动，到愿意扶着池边吹泡泡。\n' +
      '28度恒温活水 + 小班教学，先体验再决定。\n' +
      '想带孩子来感受一次的，私信我预约时间。',
      220
    )
  };
}

/* ------------------------------ 可读版正文与任务草稿说明 ------------------------------ */

function modeText(meta = {}) {
  return meta.degraded ? MARKETING_AI_FALLBACK_LABEL : `AI 生成（${meta.model || meta.provider || '模型'}）`;
}

export function buildBreakdownBodyMd({ topic = {}, result = {}, meta = {}, maxChars = MARKETING_AI_BODY_MD_MAX } = {}) {
  const lines = [`# AI 拆解 · ${clipText(String(topic.title || '未命名选题'), 120)}`, ''];
  lines.push(`> 生成方式：${modeText(meta)} ｜ 生成人：${meta.generatedByName || meta.generatedBy || '—'} ｜ 时间：${meta.generatedAt || '—'}`);
  if (meta.referenceTemplateName) lines.push(`> 参考模板：${meta.referenceTemplateName}`);
  lines.push('');
  lines.push('## 一、选题拆解');
  lines.push('', '### 黄金3秒');
  (result.hook3s || []).forEach((item, index) => lines.push(`${index + 1}. ${item}`));
  lines.push('', '### 内容结构');
  (result.structure || []).forEach((item, index) => lines.push(`${index + 1}. ${item}`));
  if ((result.whyItWorks || []).length) {
    lines.push('', '### 为什么有效');
    (result.whyItWorks || []).forEach((item) => lines.push(`- ${item}`));
  }
  if ((result.copyablePoints || []).length) {
    lines.push('', '### 可复制要点');
    (result.copyablePoints || []).forEach((item) => lines.push(`- ${item}`));
  }
  if (result.fit28du) lines.push('', '### 契合 28 度业务', result.fit28du);
  if ((result.complianceNotes || []).length) {
    lines.push('', '### 合规与隐私提醒');
    (result.complianceNotes || []).forEach((item) => lines.push(`- ${item}`));
  }
  const script = result.douyinScript || {};
  lines.push('', '## 二、抖音口播与分镜脚本', '', '### 标题', script.title || '—', '', '### 口播稿', script.oralScript || '—', '', '### 分镜表');
  if ((script.storyboard || []).length) {
    lines.push('| 镜号 | 画面 | 口播/音效 | 字幕 |', '|---|---|---|---|');
    for (const shot of script.storyboard) {
      const cell = (value) => clipText(String(value ?? '').replace(/\|/g, '｜').replace(/\s+/g, ' '), 120) || '—';
      lines.push(`| ${cell(shot.shot)} | ${cell(shot.visual)} | ${cell(shot.voiceover)} | ${cell(shot.subtitle)} |`);
    }
  } else {
    lines.push('—');
  }
  lines.push('', '### 行动引导 CTA', script.cta || '—');
  lines.push('', '## 三、小红书改写', result.xhsRewrite || '—');
  lines.push('', '## 四、朋友圈文案', result.pyqCopy || '—');
  lines.push('', '---', '说明：AI 生成内容仅供参考，发布前须按业务知识与合规词人工审核；模板降级结果不代表 AI 生成。');
  return clipText(lines.join('\n'), maxChars);
}

/** 宣传任务草稿说明：含拆解要点/口播/分镜摘要，严格 <=1000 字 */
export function buildTaskDraftDetail({ topic = {}, breakdown = {}, script = {}, meta = {}, maxChars = MARKETING_AI_DETAIL_MAX } = {}) {
  const build = (limits) => {
    const hook = (breakdown.hook3s || [])[0] || '';
    const why = (breakdown.whyItWorks || []).slice(0, 2).map(String).join('；');
    const points = (breakdown.copyablePoints || []).slice(0, 2).map(String).join('；');
    const oral = String(script.oralScript || '').replace(/\s+/g, ' ');
    const shots = (Array.isArray(script.storyboard) ? script.storyboard : []).slice(0, limits.shots)
      .map((shot, index) => `镜${shot.shot || index + 1} ${clipText(String(shot.visual || ''), limits.visual)}/${clipText(String(shot.voiceover || shot.subtitle || ''), limits.voiceover)}`)
      .join('；');
    const compliance = (breakdown.complianceNotes || [])[0] || '';
    const modeLabel = meta.degraded ? `（${MARKETING_AI_FALLBACK_LABEL}）` : '';
    return [
      `${modeLabel ? `AI 拆解${modeLabel}` : 'AI 拆解要点'}`,
      `【拆解要点】${hook ? `${clipText(String(hook), limits.hook)}；` : ''}${clipText(why, limits.why)}${points ? `；可复制：${clipText(points, limits.points)}` : ''}`,
      oral ? `【口播摘要】${clipText(oral, limits.oral)}` : '',
      shots ? `【分镜摘要】${shots}` : '',
      script.cta ? `【CTA】${clipText(String(script.cta), limits.cta)}` : '',
      compliance ? `【合规提醒】${clipText(String(compliance), limits.compliance)}` : '',
      `【选题】${clipText(String(topic.title || ''), 60)}（${BUSINESS_LINE_LABELS[topic.business_line] || '通用'}）`
    ].filter(Boolean).join('\n');
  };
  const full = build({ hook: 80, why: 150, points: 150, oral: 260, shots: 4, visual: 28, voiceover: 32, cta: 80, compliance: 90 });
  if (full.length <= maxChars) return full;
  const compact = build({ hook: 50, why: 90, points: 90, oral: 180, shots: 3, visual: 20, voiceover: 24, cta: 50, compliance: 60 });
  return clipText(compact, maxChars);
}
