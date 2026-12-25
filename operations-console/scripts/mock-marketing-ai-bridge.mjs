#!/opt/homebrew/bin/node
/**
 * 本地隔离测试 / UI 冒烟专用 Mock AI 桥（合成数据，绝不调用任何真实模型通道与密钥）。
 * 用法：node scripts/mock-marketing-ai-bridge.mjs [port] [mode]
 *   port 默认 18883（与真实营销 AI 桥一致；不占用真实抖音桥 18881、也不与 mock 抖音桥默认 18882 冲突）
 *   mode: normal（默认）| fail（模拟上游不可用）| invalid（模拟模型输出非法）| oversized（超长输出，验证截断/压缩）
 * 接口：GET /healthz、POST /ai/breakdown { system, prompt, requestId } → { ok:true, data:{ result, model, provider, elapsedMs } }
 */
import { createServer } from 'node:http';

const MAX_BODY = 256 * 1024;

function extractTopicTitle(prompt) {
  const match = /"title":\s*"([^"]{1,200})"/.exec(String(prompt || ''));
  return match ? match[1].replace(/\\"/g, '"') : '合成选题';
}

export function buildMockResult(prompt = '', mode = 'normal') {
  const title = extractTopicTitle(prompt);
  if (mode === 'oversized') {
    const long = '合成超长文本。'.repeat(260);
    return {
      hook3s: [long, long, long],
      structure: Array.from({ length: 10 }, () => long),
      whyItWorks: Array.from({ length: 10 }, () => long),
      copyablePoints: Array.from({ length: 10 }, () => long),
      fit28du: long,
      complianceNotes: Array.from({ length: 10 }, () => long),
      douyinScript: {
        title: long,
        oralScript: long,
        storyboard: Array.from({ length: 10 }, (_, index) => ({ shot: String(index + 1), visual: long, voiceover: long, subtitle: long })),
        cta: long
      },
      xhsRewrite: long,
      pyqCopy: long
    };
  }
  return {
    hook3s: [
      `「${title}」——孩子一说下水就哭？先别急着报班`,
      '教练先做这 3 步，孩子才愿意下水',
      '怕水不是不适合，是还没建立安全感'
    ],
    structure: [
      '0-3s 开场痛点：还原孩子怕水哭闹的真实场景',
      '3-10s 共情与原因：先适应水性，再谈泳姿',
      '10-22s 方法展示：教练平视沟通、吹泡泡、扶池边漂浮',
      '22-30s 行动引导：评论区留「体验」，预约到店体验课'
    ],
    whyItWorks: [
      '开场还原家长真实场景，降低防御心理',
      '中段给出可验证的课堂细节，建立信任',
      '结尾只保留一个行动指令，便于转化'
    ],
    copyablePoints: [
      '前 3 秒用家长原话或真实场景做钩子',
      '每 3-5 秒切换一次画面，口播与字幕同步',
      '卖点只讲 1 个核心差异 + 1 个课堂细节'
    ],
    fit28du: '结合 28度恒温活水环境、分级儿童泳训课程与小班教学，突出先体验再决定。',
    complianceNotes: [
      '避免「包学会」「百分百」等承诺性用语',
      '使用本馆已授权画面，不拍其他学员正脸',
      '价格、优惠与名额以门店当期公示为准'
    ],
    douyinScript: {
      title: '孩子怕水不敢下水？教练先做这 3 步（合成 Mock）',
      oralScript: '孩子一说下水就哭，先别急着说孩子胆小。在 28度活水恒温泳池，教练会先蹲下来和孩子平视，从吹泡泡、扶池边漂浮开始，让孩子先适应水性和呼吸节奏。课堂采用小班教学，课前沟通、课中安全看护、课后反馈。具体课程与排期以门店当期课表为准。想带孩子先体验一次，评论区留「体验」。',
      storyboard: [
        { shot: '1', visual: '泳池边，孩子拉着家长的手看向水面', voiceover: '孩子一说下水就哭？', subtitle: '孩子怕水不敢下水？' },
        { shot: '2', visual: '教练蹲下与孩子平视，示范吹泡泡', voiceover: '先适应水性，从吹泡泡开始', subtitle: '先适应，不着急' },
        { shot: '3', visual: '孩子尝试扶池边漂浮，教练在旁保护', voiceover: '小班教学，教练全程看护', subtitle: '一步步建立安全感' },
        { shot: '4', visual: '恒温泳池环境空镜与家长等候区', voiceover: '28度恒温活水，环境干净明亮', subtitle: '28度恒温活水 · 小班教学' },
        { shot: '5', visual: '教练与孩子击掌，画面出现引导字幕', voiceover: '想先体验，评论区留「体验」', subtitle: '评论区留「体验」预约到店' }
      ],
      cta: '评论区留「体验」，预约到店体验课'
    },
    xhsRewrite: `标题：${title}\n正文：带娃学游泳前，先到馆看看这 3 个细节——恒温与水质公示、教练是否先沟通、是否小班教学。先体验再决定，课程与价格以门店当期公示为准。\n标签：#亲子游泳 #儿童泳训 #学游泳避坑`,
    pyqCopy: '今天在馆里看到一个小朋友，从抓着家长的手不敢动，到愿意扶着池边吹泡泡。28度恒温活水 + 小班教学，先体验再决定。想带孩子来感受的，私信我预约时间。'
  };
}

function send(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) return {};
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

export function createMockMarketingAiHandler({ mode = 'normal', silent = true, delayMs = 0 } = {}) {
  return async function handle(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1');
    const method = String(request.method || 'GET').toUpperCase();
    if (url.pathname === '/video/extract-transcript' && method === 'POST') {
      return send(response, 200, { ok: true, data: {
        mode: 'audio_asr', transcript: '合成测试口播，教练在浅水区示范扶池边。', durationSeconds: 52, elapsedMs: 40
      } });
    }
    if (url.pathname === '/healthz' && method === 'GET') {
      return send(response, 200, { ok: true, service: 'mock-marketing-ai-bridge', status: 'ok', mode, provider: 'mock-ai', model: 'mock-deepseek-flash' });
    }
    if (url.pathname === '/ai/breakdown' && method === 'POST') {
      const payload = await readJson(request);
      if (!silent) console.log(JSON.stringify({ event: 'mock.marketing_ai.request', mode, requestId: String(payload.requestId || '').slice(0, 80) }));
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (mode === 'fail') {
        return send(response, 503, { ok: false, code: 'AI_UPSTREAM_UNAVAILABLE', message: '模拟 AI 通道不可用（Mock）' });
      }
      if (mode === 'invalid') {
        return send(response, 200, { ok: true, data: { result: { hook3s: [], structure: [], douyinScript: {} }, model: 'mock-deepseek-flash', provider: 'mock-ai', elapsedMs: 1 } });
      }
      if (typeof payload.prompt !== 'string' || !payload.prompt.trim()) {
        return send(response, 400, { ok: false, code: 'INVALID_INPUT', message: '缺少 prompt（Mock）' });
      }
      const result = buildMockResult(payload.prompt, mode);
      return send(response, 200, {
        ok: true,
        data: { result, model: 'mock-deepseek-flash', provider: 'mock-ai', elapsedMs: 12 }
      });
    }
    return send(response, 404, { ok: false, code: 'NOT_FOUND', message: '接口不存在（Mock AI 桥）' });
  };
}

export function createMockMarketingAiServer({ mode = 'normal', silent = true, delayMs = 0 } = {}) {
  return createServer(createMockMarketingAiHandler({ mode, silent, delayMs }));
}

export async function startMockMarketingAiBridge({ port = 0, host = '127.0.0.1', mode = 'normal', silent = true } = {}) {
  const server = createMockMarketingAiServer({ mode, silent });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const base = `http://${host}:${address.port}`;
  return { server, base, port: address.port, mode, close: () => new Promise((resolve) => server.close(resolve)) };
}

const invokedPath = process.argv[1] ? String(process.argv[1]) : '';
if (invokedPath && import.meta.url === new URL(`file://${invokedPath}`).href) {
  const port = Number(process.argv[2] || process.env.MOCK_MARKETING_AI_PORT || 18883);
  const mode = String(process.argv[3] || process.env.MOCK_MARKETING_AI_MODE || 'normal');
  const host = '127.0.0.1';
  const server = createMockMarketingAiServer({ mode });
  server.listen(port, host, () => {
    console.log(JSON.stringify({ event: 'mock.marketing_ai_bridge.started', host, port, mode, data: 'synthetic' }));
  });
}
