#!/opt/homebrew/bin/node
/**
 * 28° 活水泳训 · 新媒体营销中心 AI 桥（Mac mini 本机轻量 Node 标准库服务，仅监听 127.0.0.1:18883）。
 *
 * 作用：腾讯云 BFF（MARKETING_AI_BRIDGE_URL=http://127.0.0.1:18883）经 SSH 反向隧道（127.0.0.1:18883 -> 本机 127.0.0.1:18883）
 *      调用本服务；本服务复用本机既有 OpenCode Go 订阅通道（opencode.ai/zen/go，模型 deepseek-v4.1-flash），
 *      不新增任何付费订阅。
 *
 * 密钥红线：优先读取环境变量 MARKETING_AI_API_KEY（仅 root/用户可读的私有 env 文件可提供），
 *          否则在本机运行时经 `security find-generic-password` 从 macOS 钥匙串读取既有服务（默认 opencode-go）；
 *          密钥只保存在进程内存中，不打印、不写日志、不写入仓库或任何文档；日志只记事件/状态/耗时/模型名。
 *
 * 接口：
 *   GET  /healthz        → { ok:true, service, status, provider, model, credentialSource }
 *   POST /ai/breakdown   → body { system?, prompt, requestId? } → { ok:true, data:{ result, model, provider, elapsedMs } }
 */
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';

const HOST = String(process.env.MARKETING_AI_BRIDGE_HOST || '127.0.0.1');
const PORT = Number(process.env.MARKETING_AI_BRIDGE_PORT || 18883);
const UPSTREAM_URL = String(process.env.MARKETING_AI_UPSTREAM_URL || 'https://opencode.ai/zen/go/v1/chat/completions');
const MODEL = String(process.env.MARKETING_AI_MODEL || 'deepseek-v4.1-flash');
const MAX_TOKENS = Number(process.env.MARKETING_AI_MAX_TOKENS || 8000);
const TIMEOUT_MS = Math.max(30000, Number(process.env.MARKETING_AI_UPSTREAM_TIMEOUT_MS || 110000));
const KEYCHAIN_SERVICE = String(process.env.MARKETING_AI_KEYCHAIN_SERVICE || 'opencode-go');
const MAX_BODY = 128 * 1024;
const PROVIDER = 'opencode-go';

let cachedKey = null;
let cachedKeyAt = 0;
const KEY_CACHE_MS = 5 * 60 * 1000;

function log(event, fields = {}) {
  try { console.log(JSON.stringify({ event, ts: new Date().toISOString(), ...fields })); } catch { /* ignore */ }
}

function keyFromKeychain() {
  return new Promise((resolve, reject) => {
    const account = String(process.env.MARKETING_AI_KEYCHAIN_ACCOUNT || userInfo().username || '');
    execFile('/usr/bin/security', ['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w'], { timeout: 5000 }, (error, stdout) => {
      if (error) return reject(Object.assign(new Error('KEYCHAIN_READ_FAILED'), { code: 'AI_CREDENTIAL_MISSING' }));
      const value = String(stdout || '').trim();
      if (!value) return reject(Object.assign(new Error('KEYCHAIN_EMPTY'), { code: 'AI_CREDENTIAL_MISSING' }));
      resolve(value);
    });
  });
}

async function getCredential() {
  const envKey = String(process.env.MARKETING_AI_API_KEY || '').trim();
  if (envKey) return { key: envKey, source: 'env' };
  const now = Date.now();
  if (cachedKey && now - cachedKeyAt < KEY_CACHE_MS) return { key: cachedKey, source: 'keychain' };
  const key = await keyFromKeychain();
  cachedKey = key;
  cachedKeyAt = now;
  return { key, source: 'keychain' };
}

class BridgeError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function parseModelJson(text) {
  let value = String(text ?? '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(value);
  if (fence) value = fence[1].trim();
  if (!value.startsWith('{')) {
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start >= 0 && end > start) value = value.slice(start, end + 1);
  }
  const parsed = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('NOT_OBJECT');
  return parsed;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : String(part?.text ?? ''))).join('');
  return '';
}

async function callUpstream({ system, prompt, requestId }) {
  let credential;
  try {
    credential = await getCredential();
  } catch (error) {
    throw new BridgeError(error?.code === 'AI_CREDENTIAL_MISSING' ? 'AI_CREDENTIAL_MISSING' : 'AI_CREDENTIAL_MISSING', 'AI 通道凭证未就绪，请联系管理员检查本机钥匙串配置', 503);
  }
  const messages = [];
  if (String(system || '').trim()) messages.push({ role: 'system', content: String(system) });
  messages.push({ role: 'user', content: String(prompt || '') });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const sessionId = randomUUID();
  let response;
  try {
    response = await fetch(UPSTREAM_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credential.key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'hermes-marketing-ai-bridge/1.0',
        'x-opencode-session': sessionId
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        stream: false,
        temperature: 0.4,
        max_tokens: MAX_TOKENS
      }),
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    if (error?.name === 'AbortError') throw new BridgeError('AI_UPSTREAM_TIMEOUT', 'AI 通道响应超时，请稍后重试或使用模板降级生成', 504);
    throw new BridgeError('AI_UPSTREAM_UNAVAILABLE', 'AI 通道暂不可用，请稍后重试或使用模板降级生成', 503);
  }
  clearTimeout(timer);
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const upstreamCode = String(payload?.error?.type || payload?.error?.code || '').slice(0, 60);
    if (response.status === 401 || response.status === 403) throw new BridgeError('AI_CREDENTIAL_INVALID', 'AI 通道凭证无效或已过期，请联系管理员', 502);
    if (response.status === 429) throw new BridgeError('AI_RATE_LIMITED', 'AI 通道繁忙（限流），请稍后重试或使用模板降级生成', 503);
    log('marketing_ai.upstream_error', { status: response.status, upstreamCode, model: MODEL, requestId: String(requestId || '').slice(0, 80) });
    throw new BridgeError('AI_UPSTREAM_ERROR', 'AI 通道返回异常，请稍后重试或使用模板降级生成', 502);
  }
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const content = contentToText(choice?.message?.content);
  if (!content.trim()) {
    log('marketing_ai.empty_content', { model: MODEL, finishReason: String(choice?.finish_reason || ''), requestId: String(requestId || '').slice(0, 80) });
    throw new BridgeError('AI_EMPTY_CONTENT', 'AI 通道未返回有效内容，请稍后重试或使用模板降级生成', 502);
  }
  try {
    return parseModelJson(content);
  } catch {
    log('marketing_ai.json_invalid', { model: MODEL, finishReason: String(choice?.finish_reason || ''), contentLength: content.length, requestId: String(requestId || '').slice(0, 80) });
    throw new BridgeError('AI_JSON_INVALID', 'AI 通道返回内容无法解析为 JSON，请稍后重试或使用模板降级生成', 502);
  }
}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BridgeError('PAYLOAD_TOO_LARGE', '请求内容过大', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

const server = createServer(async (request, response) => {
  const startedAt = Date.now();
  const url = new URL(request.url, `http://${HOST}:${PORT}`);
  const method = String(request.method || 'GET').toUpperCase();
  if (url.pathname === '/healthz' && method === 'GET') {
    return send(response, 200, {
      ok: true, service: 'marketing-ai-bridge', status: 'ok',
      provider: PROVIDER, model: MODEL,
      credentialSource: process.env.MARKETING_AI_API_KEY ? 'env' : 'keychain'
    });
  }
  if (url.pathname === '/ai/breakdown' && method === 'POST') {
    try {
      const body = await readJson(request);
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        return send(response, 400, { ok: false, code: 'INVALID_INPUT', message: '缺少 prompt' });
      }
      const result = await callUpstream({ system: body.system, prompt: body.prompt, requestId: body.requestId });
      const elapsedMs = Date.now() - startedAt;
      log('marketing_ai.breakdown', { ok: true, model: MODEL, elapsedMs, requestId: String(body.requestId || '').slice(0, 80) });
      return send(response, 200, { ok: true, data: { result, model: MODEL, provider: PROVIDER, elapsedMs } });
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'AI_BRIDGE_ERROR';
      const status = error instanceof BridgeError ? error.status : 502;
      const message = error instanceof BridgeError ? error.message : 'AI 桥内部错误，请稍后重试';
      log('marketing_ai.breakdown', { ok: false, code, status, elapsedMs: Date.now() - startedAt, model: MODEL });
      return send(response, status, { ok: false, code, message });
    }
  }
  return send(response, 404, { ok: false, code: 'NOT_FOUND', message: '接口不存在' });
});

server.listen(PORT, HOST, () => {
  log('marketing_ai.started', { host: HOST, port: PORT, provider: PROVIDER, model: MODEL, credentialSource: process.env.MARKETING_AI_API_KEY ? 'env' : 'keychain' });
});

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
