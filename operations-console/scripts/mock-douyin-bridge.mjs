#!/opt/homebrew/bin/node
/**
 * 本地隔离冒烟专用 Mock 抖音桥（合成数据，绝不调用 douyin-open-cli，不连接任何真实账号）。
 * 用法：node scripts/mock-douyin-bridge.mjs [port]   （默认 18882，避免占用本机真实桥 18881）
 * 行为：begin 返回合成二维码 PNG data URL + verificationUrl；complete 首次 pending、再次 success 并标记已绑定；
 *       favorites/sync 仅已绑定 slot 返回 2 条合成收藏；未绑定返回 409 DOUYIN_NOT_BOUND。
 */
import { createServer } from 'node:http';

const port = Number(process.argv[2] || process.env.MOCK_DOUYIN_BRIDGE_PORT || 18882);
const host = '127.0.0.1';
const silent = process.env.MOCK_DOUYIN_BRIDGE_LOG !== '1';
// 1x1 透明 PNG（合成占位，不是真实登录二维码）
const MOCK_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==';
const bound = new Set();
const pending = new Map();

const MOCK_ITEMS = [
  {
    itemId: '7000000000000000101',
    title: '合成抖音收藏视频A：幼儿游泳第一课',
    desc: '合成测试文案，仅用于本地隔离 UI 冒烟。',
    publishDate: '2026-12-20',
    sourceUrl: 'https://www.douyin.com/video/7000000000000000101',
    authorName: '合成作者甲',
    likes: 1200,
    comments: 30,
    collects: 220,
    shares: 12,
    coverUrl: ''
  },
  {
    itemId: '7000000000000000102',
    title: '合成抖音收藏视频B：会籍沟通话术',
    desc: '合成测试文案 B，仅用于本地隔离 UI 冒烟。',
    publishDate: '2026-12-21',
    sourceUrl: 'https://www.douyin.com/video/7000000000000000102',
    authorName: '合成作者乙',
    likes: 860,
    comments: 18,
    collects: 90,
    shares: 6,
    coverUrl: ''
  }
];

function send(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${host}`);
  const method = String(request.method || 'GET').toUpperCase();
  if (url.pathname === '/healthz' && method === 'GET') {
    return send(response, 200, { ok: true, service: 'mock-douyin-bridge', status: 'ok', bound: [...bound] });
  }
  if (url.pathname === '/accounts/status' && method === 'GET') {
    const slot = String(url.searchParams.get('slot') || '').trim();
    const isBound = bound.has(slot);
    return send(response, 200, {
      ok: true,
      data: { slot, bound: isBound, status: isBound ? 'bound' : 'unbound', credentialStatus: isBound ? 'valid' : 'missing', expiresAt: isBound ? new Date(Date.now() + 6 * 3600 * 1000).toISOString() : null, reauthorizationRequired: !isBound }
    });
  }
  if (url.pathname === '/accounts/login/begin' && method === 'POST') {
    const body = await readJson(request);
    const slot = String(body.slot || '').trim();
    pending.set(slot, 0);
    return send(response, 200, {
      ok: true,
      data: {
        slot, status: 'pending',
        qrImageDataUrl: `data:image/png;base64,${MOCK_PNG_BASE64}`,
        verificationUrl: 'https://example.com/mock-douyin-scan',
        expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        retryAfterSeconds: 1
      }
    });
  }
  if (url.pathname === '/accounts/login/complete' && method === 'POST') {
    const body = await readJson(request);
    const slot = String(body.slot || '').trim();
    const polls = (pending.get(slot) ?? 0) + 1;
    pending.set(slot, polls);
    if (polls >= 2) {
      bound.add(slot);
      pending.delete(slot);
      return send(response, 200, { ok: true, data: { slot, status: 'success', expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString(), message: '绑定成功（合成）' } });
    }
    return send(response, 200, { ok: true, data: { slot, status: 'pending', expiresAt: null, message: '等待扫码确认中（合成）' } });
  }
  if (url.pathname === '/favorites/sync' && method === 'POST') {
    const body = await readJson(request);
    const slot = String(body.slot || '').trim();
    if (!bound.has(slot)) {
      return send(response, 409, { ok: false, code: 'DOUYIN_NOT_BOUND', message: '尚未绑定抖音账号（合成 Mock）' });
    }
    if (!silent) console.log(JSON.stringify({ event: 'mock.sync', slot, count: MOCK_ITEMS.length }));
    return send(response, 200, { ok: true, data: { slot, fetchedAt: new Date().toISOString(), count: MOCK_ITEMS.length, items: MOCK_ITEMS } });
  }
  return send(response, 404, { ok: false, code: 'NOT_FOUND', message: '接口不存在' });
});

server.listen(port, host, () => {
  console.log(JSON.stringify({ event: 'mock.douyin_bridge.started', host, port, data: 'synthetic' }));
});
