#!/opt/homebrew/bin/node
/**
 * 28° 抖音收藏桥接服务（Mac mini 本机，轻量 Node 标准库，仅监听 127.0.0.1:18881）。
 * 职责：
 *  - 按 slot 隔离调用本机 douyin-open-cli（DOUYIN_OPEN_CLI_AUTH_DIR 私有目录，700/600）；
 *  - 提供 /healthz、/accounts/status、/accounts/login/begin、/accounts/login/complete、/favorites/sync；
 *  - 将收藏作品标准化为 itemId/title/desc/publishDate/sourceUrl/authorName/likes/comments/collects/shares/coverUrl；
 * 红线：绝不记录/返回 token、私钥、原始 CLI 输出、二维码内容或 verification_url 到日志；
 *      二维码 data URL 仅通过 HTTP 响应返回给已登录的 BFF/网页本人扫码。
 * 说明：slot=primary 使用默认系统 Keychain 登录态（不设置 DOUYIN_OPEN_CLI_AUTH_DIR）；
 *      其余 slot 使用 <accountsRoot>/<slot>/auth（目录 700、文件 600）。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const BRIDGE_VERSION = '1.0.0';
export const DEFAULT_SLOTS = Object.freeze(['primary', 'sample_market', 'sample_staff', 'sample_sales', 'sample_coach']);
export const DEFAULT_ACCOUNTS_ROOT = join(homedir(), 'Library/Application Support/hermes-douyin/accounts');
export const DEFAULT_CLI_PATH = join(homedir(), '.local/bin/douyin-open-cli');
export const DEFAULT_DEFAULT_SLOT = 'primary';
export const MAX_FAVORITES_COUNT = 30;
const SLOT_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const MAX_CLI_STDOUT = 8 * 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024;

/** 解析 JSON 并保留 16 位以上大整数为字符串（抖音作品 ID 超出 JS 安全整数范围会被舍入） */
export function quoteBigInts(text) {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') { out += text[i + 1] || ''; i += 2; continue; }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i += 1; continue; }
    if (ch >= '0' && ch <= '9' && (i === 0 || !/[A-Za-z0-9_.]/.test(text[i - 1]))) {
      let j = i;
      while (j < text.length && text[j] >= '0' && text[j] <= '9') j += 1;
      const next = text[j];
      if (j - i >= 16 && next !== '.' && next !== 'e' && next !== 'E') {
        out += `"${text.slice(i, j)}"`;
        i = j;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseCliJson(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!raw) return null;
  const candidates = [];
  if (raw.startsWith('{')) candidates.push(raw);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) candidates.push(trimmed);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(quoteBigInts(candidate));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* try next */ }
  }
  return null;
}

function truncate(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function httpUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? text : '';
  } catch { return ''; }
}

function toCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

function pickCount(stats, keys) {
  for (const key of keys) {
    if (stats && Object.prototype.hasOwnProperty.call(stats, key)) {
      const value = toCount(stats[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

/** 秒/毫秒时间戳 → 上海时区 YYYY-MM-DD */
export function shanghaiDateFrom(createTime, fallbackMs = Date.now()) {
  let ms = null;
  if (createTime !== null && createTime !== undefined && createTime !== '') {
    if (typeof createTime === 'number' || /^\d+$/.test(String(createTime).trim())) {
      const num = Number(createTime);
      if (Number.isFinite(num) && num > 0) ms = num > 1e12 ? num : num * 1000;
    } else {
      const parsed = Date.parse(String(createTime));
      if (Number.isFinite(parsed)) ms = parsed;
    }
  }
  if (ms === null) ms = fallbackMs;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(ms));
}

function pickAuthor(item, openUserId) {
  const related = item?.RelatedUserInfo && typeof item.RelatedUserInfo === 'object' ? item.RelatedUserInfo : null;
  if (!related) return { authorName: '', authorOpenId: '' };
  const bases = [];
  for (const value of Object.values(related)) {
    if (value && typeof value === 'object' && value.BaseInfo && typeof value.BaseInfo === 'object') bases.push(value.BaseInfo);
  }
  if (!bases.length) return { authorName: '', authorOpenId: '' };
  let chosen = null;
  if (openUserId) chosen = bases.find((base) => String(base.OpenId ?? base.OpenIdStr ?? '') === String(openUserId)) || null;
  if (!chosen) chosen = bases[0];
  return { authorName: truncate(chosen.Nickname ?? chosen.Name ?? '', 80), authorOpenId: String(chosen.OpenId ?? '') };
}

/** 把 douyin-open-cli user favorites 的原始返回标准化（不含任何凭据/签名参数外的隐私字段） */
export function normalizeFavoritesPayload(payload, { nowMs = Date.now() } = {}) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const inner = root?.data?.data && typeof root.data.data === 'object' ? root.data.data : (root?.data && typeof root.data === 'object' ? root.data : root);
  const rawItems = Array.isArray(inner?.Items) ? inner.Items : (Array.isArray(inner?.items) ? inner.items : []);
  const items = [];
  for (const raw of rawItems) {
    const info = raw?.ItemInfo || raw?.itemInfo || {};
    const base = info.BaseInfo || info.baseInfo || {};
    const itemId = String(base.Id ?? base.ItemId ?? base.item_id ?? raw?.itemId ?? '').trim();
    if (!itemId) continue;
    const descRaw = String(base.Desc ?? base.Caption ?? '').trim();
    const titleRaw = String(base.ItemTitle ?? base.Title ?? '').trim();
    const firstDescLine = descRaw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
    const title = truncate(titleRaw || firstDescLine || `抖音收藏 ${itemId}`, 160);
    const stats = info.StatisticsInfo || info.statisticsInfo || {};
    const share = info.ShareInfo || info.shareInfo || {};
    const related = pickAuthor(raw, base.OpenUserId ?? base.open_user_id);
    const coverList = info.VideoInfo?.Cover?.UrlList || info.videoInfo?.cover?.urlList || [];
    const coverCandidate = Array.isArray(coverList) ? coverList.find((url) => httpUrl(url)) : '';
    items.push({
      itemId,
      title,
      desc: truncate(descRaw, 2000),
      publishDate: shanghaiDateFrom(base.CreateTime ?? base.create_time, nowMs),
      sourceUrl: httpUrl(share.Url ?? share.url) || `https://www.douyin.com/video/${itemId}`,
      authorName: related.authorName,
      likes: pickCount(stats, ['DiggCountI64', 'DiggCount', 'DiggCountI32', 'LikeCount', 'like_count']),
      comments: pickCount(stats, ['CommentCountI64', 'CommentCount', 'CommentCountI32', 'comment_count']),
      collects: pickCount(stats, ['CollectCountI64', 'CollectCount', 'CollectCountI32', 'collect_count']),
      shares: pickCount(stats, ['ShareCountI64', 'ShareCount', 'ShareCountI32', 'share_count']),
      coverUrl: httpUrl(coverCandidate) || ''
    });
  }
  return { items, totalRaw: rawItems.length, hasMore: Boolean(inner?.HasMore), cursor: inner?.Cursor ?? null };
}

/** 默认 CLI 执行器：不继承额外环境变量、不记录 stdout/stderr；超时杀进程 */
export function createCliRunner({ cliPath = DEFAULT_CLI_PATH, accountsRoot = DEFAULT_ACCOUNTS_ROOT, defaultSlot = DEFAULT_DEFAULT_SLOT, cliTimeoutMs = 45000 } = {}) {
  async function ensureAuthDir(slot) {
    const accountDir = join(accountsRoot, slot);
    const authDir = join(accountDir, 'auth');
    await mkdir(authDir, { recursive: true, mode: 0o700 });
    await chmod(accountDir, 0o700).catch(() => {});
    await chmod(authDir, 0o700).catch(() => {});
    return authDir;
  }
  async function tightenDir(dir) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await tightenDir(full);
        else if (entry.isFile()) await chmod(full, 0o600).catch(() => {});
      }
      await chmod(dir, 0o700).catch(() => {});
    } catch { /* best effort */ }
  }
  return {
    ensureAuthDir,
    tightenDir,
    async run(slot, args, { timeoutMs = cliTimeoutMs } = {}) {
      const env = { PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME || homedir(), LANG: 'en_US.UTF-8' };
      let authDir = null;
      if (slot !== defaultSlot) {
        authDir = await ensureAuthDir(slot);
        env.DOUYIN_OPEN_CLI_AUTH_DIR = authDir;
      }
      return await new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        let overflow = false;
        const child = spawn(cliPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => {
          if (settled) return;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          settled = true;
          resolve({ code: -1, timedOut: true, stdout: '', stderr: '', authDir });
        }, timeoutMs);
        child.stdout.on('data', (chunk) => {
          if (stdout.length + chunk.length > MAX_CLI_STDOUT) { overflow = true; return; }
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          // ASCII 二维码等噪声直接丢弃，不保留/不记录
          if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length);
        });
        child.on('error', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ code: -1, spawnError: true, stdout: '', stderr: '', authDir });
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ code: overflow ? -2 : (code ?? -1), stdout: overflow ? '' : stdout, stderr: overflow ? '' : stderr, authDir });
        });
      });
    }
  };
}

export function createDouyinBridge({
  cliPath = DEFAULT_CLI_PATH,
  accountsRoot = DEFAULT_ACCOUNTS_ROOT,
  defaultSlot = DEFAULT_DEFAULT_SLOT,
  allowedSlots = DEFAULT_SLOTS,
  cliTimeoutMs = 45000,
  now = () => Date.now(),
  runner = null,
  readFileImpl = readFile,
  logger = () => {}
} = {}) {
  const slots = new Set((Array.isArray(allowedSlots) ? allowedSlots : DEFAULT_SLOTS).map((item) => String(item).trim()).filter(Boolean));
  const cli = runner || createCliRunner({ cliPath, accountsRoot, defaultSlot, cliTimeoutMs });
  const log = (event, fields = {}) => {
    try { logger(JSON.stringify({ event, ...fields })); } catch { /* ignore */ }
  };

  function normalizeSlot(raw) {
    const slot = String(raw ?? '').trim().toLowerCase();
    if (!SLOT_PATTERN.test(slot) || !slots.has(slot)) return '';
    return slot;
  }

  async function fetchAuthStatus(slot) {
    const result = await cli.run(slot, ['auth', 'status', '--output', 'json']);
    const parsed = parseCliJson(result.stdout);
    if (result.spawnError || result.timedOut) {
      return { ok: false, code: 'DOUYIN_CLI_ERROR', error: result.timedOut ? 'timeout' : 'spawn_error' };
    }
    if (!parsed || parsed.ok !== true || !parsed.data) {
      const cliCode = String(parsed?.error?.code || '').trim();
      if (cliCode === 'AUTH_REQUIRED') {
        return { ok: true, data: { slot, bound: false, status: 'unbound', credentialStatus: 'missing', expiresAt: null, reauthorizationRequired: true } };
      }
      return { ok: false, code: 'DOUYIN_CLI_ERROR', error: 'invalid_status_output' };
    }
    const d = parsed.data || {};
    const expiresAt = d.expires_at ? String(d.expires_at) : null;
    const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
    const timeExpired = Number.isFinite(expiresMs) && expiresMs <= now();
    const credentialStatus = String(d.credential_status || '').trim() || 'unknown';
    const reason = String(d.reauthorization_reason || '');
    const missingScopes = Array.isArray(d.missing_scopes) && d.missing_scopes.length > 0
      ? d.missing_scopes.includes('user.video.engagement.records')
      : d.scope_insufficient === true || reason === 'scope_insufficient';
    const looksExpired = d.token_expired === true || reason === 'token_expired' || timeExpired || credentialStatus === 'expired';
    const missingCredential = credentialStatus === 'missing' ||
      (!looksExpired && credentialStatus === 'unknown' && d.logged_in !== true);
    const autoRenewable = !missingCredential && !missingScopes && looksExpired;
    const bound = autoRenewable || (!missingScopes && d.logged_in === true && credentialStatus === 'valid' && (d.reauthorization_required !== true || reason === 'scope_insufficient'));
    return { ok: true, data: {
      slot, bound, status: bound ? 'bound' : missingCredential ? 'unbound' : 'expired',
      credentialStatus, expiresAt, reauthorizationRequired: !bound, autoRenewable, scopeInsufficient: missingScopes
    } };
  }

  async function handleStatus(slot) {
    if (!slot) return { status: 400, body: { ok: false, code: 'INVALID_SLOT', message: '抖音账号标识无效' } };
    const status = await fetchAuthStatus(slot);
    if (!status.ok) {
      log('douyin.bridge.status_failed', { slot, code: status.code, reason: status.error });
      return { status: 502, body: { ok: false, code: status.code, message: '抖音授权状态查询失败' } };
    }
    log('douyin.bridge.status', { slot, status: status.data.status, bound: status.data.bound });
    return { status: 200, body: { ok: true, data: status.data } };
  }

  async function handleLoginBegin(slot) {
    if (!slot) return { status: 400, body: { ok: false, code: 'INVALID_SLOT', message: '抖音账号标识无效' } };
    const result = await cli.run(slot, ['auth', 'login', '--begin', '--output', 'json'], { timeoutMs: Math.max(cliTimeoutMs, 45000) });
    const parsed = parseCliJson(result.stdout);
    if (result.spawnError || result.timedOut || !parsed || parsed.ok !== true || !parsed.data) {
      log('douyin.bridge.login_begin_failed', { slot, code: 'DOUYIN_CLI_ERROR', timedOut: Boolean(result.timedOut), exit: result.code });
      return { status: 502, body: { ok: false, code: 'DOUYIN_CLI_ERROR', message: '生成登录二维码失败，请稍后再试' } };
    }
    const d = parsed.data || {};
    const qrPath = String(d.qr_image_path || '').trim();
    if (!qrPath) {
      log('douyin.bridge.login_begin_failed', { slot, code: 'DOUYIN_CLI_ERROR', reason: 'missing_qr_path' });
      return { status: 502, body: { ok: false, code: 'DOUYIN_CLI_ERROR', message: '生成登录二维码失败，请稍后再试' } };
    }
    let png;
    try {
      const fileStat = await stat(qrPath);
      if (!fileStat.isFile() || fileStat.size <= 0 || fileStat.size > 1024 * 1024) throw new Error('bad_qr_file');
      png = await readFileImpl(qrPath);
    } catch {
      log('douyin.bridge.login_begin_failed', { slot, code: 'DOUYIN_CLI_ERROR', reason: 'qr_unreadable' });
      return { status: 502, body: { ok: false, code: 'DOUYIN_CLI_ERROR', message: '读取登录二维码失败，请稍后再试' } };
    }
    const expiresAt = d.expires_at ? String(d.expires_at) : new Date(now() + 5 * 60 * 1000).toISOString();
    const verificationUrl = httpUrl(d.verification_url) || '';
    log('douyin.bridge.login_begin', { slot, status: d.status || 'pending' });
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          slot,
          status: 'pending',
          qrImageDataUrl: `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
          verificationUrl,
          expiresAt,
          retryAfterSeconds: Number(d.retry_after_seconds) || 2
        }
      }
    };
  }

  async function handleLoginComplete(slot) {
    if (!slot) return { status: 400, body: { ok: false, code: 'INVALID_SLOT', message: '抖音账号标识无效' } };
    const result = await cli.run(slot, ['auth', 'login', '--complete', '--output', 'json']);
    const parsed = parseCliJson(result.stdout);
    if (result.spawnError || result.timedOut) {
      log('douyin.bridge.login_complete_failed', { slot, code: 'DOUYIN_CLI_ERROR', timedOut: Boolean(result.timedOut) });
      return { status: 502, body: { ok: false, code: 'DOUYIN_CLI_ERROR', message: '查询登录状态失败，请稍后再试' } };
    }
    if (parsed && parsed.ok === true && parsed.data) {
      const d = parsed.data || {};
      const rawStatus = String(d.status || '').trim().toLowerCase();
      const status = ['pending', 'success', 'expired'].includes(rawStatus) ? rawStatus : 'pending';
      if (status === 'success' && result.authDir && typeof cli.tightenDir === 'function') await cli.tightenDir(result.authDir);
      const messages = { success: '抖音绑定成功', expired: '二维码已过期，请重新生成', pending: '等待抖音扫码确认中' };
      log('douyin.bridge.login_complete', { slot, status });
      return {
        status: 200,
        body: { ok: true, data: { slot, status, expiresAt: d.expires_at ? String(d.expires_at) : null, message: messages[status] } }
      };
    }
    const cliCode = String(parsed?.error?.code || '').trim();
    const cliMessage = String(parsed?.error?.message || '');
    if (cliCode === 'AUTH_REQUIRED' || /expired|pending/i.test(cliMessage)) {
      const expired = /expired/i.test(cliMessage) || /expired/i.test(cliCode);
      const status = expired ? 'expired' : 'pending';
      log('douyin.bridge.login_complete', { slot, status, source: 'cli_error' });
      return { status: 200, body: { ok: true, data: { slot, status, expiresAt: null, message: status === 'expired' ? '二维码已过期，请重新生成' : '等待抖音扫码确认中' } } };
    }
    log('douyin.bridge.login_complete_failed', { slot, code: 'DOUYIN_CLI_ERROR', exit: result.code });
    return { status: 502, body: { ok: false, code: 'DOUYIN_CLI_ERROR', message: '查询登录状态失败，请稍后再试' } };
  }

  async function handleFavoritesSync(slot) {
    if (!slot) return { status: 400, body: { ok: false, code: 'INVALID_SLOT', message: '抖音账号标识无效' } };
    const auth = await fetchAuthStatus(slot);
    if (!auth.ok) {
      log('douyin.bridge.sync_failed', { slot, code: auth.code, reason: auth.error });
      return { status: 502, body: { ok: false, code: auth.code, message: '抖音授权状态查询失败' } };
    }
    if (!auth.data.bound) {
      if (auth.data.scopeInsufficient) {
        return { status: 409, body: { ok: false, code: 'DOUYIN_SCOPE_REQUIRED', message: '抖音授权缺少读取收藏权限，请重新授权' } };
      }
      const expired = auth.data.status === 'expired';
      const code = expired ? 'DOUYIN_AUTH_EXPIRED' : 'DOUYIN_NOT_BOUND';
      log('douyin.bridge.sync_rejected', { slot, code });
      return { status: 409, body: { ok: false, code, message: expired ? '抖音授权已过期，请重新扫码绑定' : '尚未绑定抖音账号，请先扫码绑定' } };
    }
    const result = await cli.run(slot, ['user', 'favorites', '--count', String(MAX_FAVORITES_COUNT), '--output', 'json'], { timeoutMs: Math.max(cliTimeoutMs, 45000) });
    const parsed = parseCliJson(result.stdout);
    if (result.spawnError || result.timedOut || !parsed) {
      log('douyin.bridge.sync_failed', { slot, code: 'DOUYIN_CLI_ERROR', timedOut: Boolean(result.timedOut), exit: result.code });
      return { status: 502, body: { ok: false, code: 'DOUYIN_CLI_ERROR', message: '读取抖音收藏失败，请稍后再试' } };
    }
    if (parsed.ok !== true) {
      const cliCode = String(parsed?.error?.code || '').trim();
      if (cliCode === 'AUTH_REQUIRED') {
        log('douyin.bridge.sync_rejected', { slot, code: 'DOUYIN_AUTH_EXPIRED' });
        return { status: 409, body: { ok: false, code: 'DOUYIN_AUTH_EXPIRED', message: '抖音授权已过期，请重新扫码绑定' } };
      }
      if (cliCode === 'AUTH_REFRESH_FAILED') {
        return { status: 503, body: { ok: false, code: 'DOUYIN_AUTH_REFRESH_FAILED', message: '抖音授权暂未续期成功，请稍后重试同步' } };
      }
      log('douyin.bridge.sync_failed', { slot, code: 'DOUYIN_CLI_ERROR', });
      return { status: 502, body: { ok: false, code: 'DOUYIN_CLI_ERROR', message: '读取抖音收藏失败，请稍后再试' } };
    }
    const { items } = normalizeFavoritesPayload(parsed, { nowMs: now() });
    const latest = await fetchAuthStatus(slot).catch(() => null);
    log('douyin.bridge.sync_ok', { slot, count: items.length });
    return { status: 200, body: { ok: true, data: { slot, fetchedAt: new Date(now()).toISOString(), count: items.length, items, expiresAt: latest?.data?.expiresAt ?? null } } };
  }

  return {
    slots: [...slots],
    async route({ method, pathname, searchParams, body }) {
      if (pathname === '/healthz' && method === 'GET') {
        return { status: 200, body: { ok: true, service: 'douyin-bridge', version: BRIDGE_VERSION, status: 'ok', time: new Date(now()).toISOString() } };
      }
      if (pathname === '/accounts/status' && method === 'GET') {
        return handleStatus(normalizeSlot(searchParams?.get?.('slot')));
      }
      if (pathname === '/accounts/login/begin' && method === 'POST') {
        return handleLoginBegin(normalizeSlot(body?.slot));
      }
      if (pathname === '/accounts/login/complete' && method === 'POST') {
        return handleLoginComplete(normalizeSlot(body?.slot));
      }
      if (pathname === '/favorites/sync' && method === 'POST') {
        return handleFavoritesSync(normalizeSlot(body?.slot));
      }
      if (['/accounts/status', '/accounts/login/begin', '/accounts/login/complete', '/favorites/sync', '/healthz'].includes(pathname)) {
        return { status: 405, body: { ok: false, code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持' } };
      }
      return { status: 404, body: { ok: false, code: 'NOT_FOUND', message: '接口不存在' } };
    }
  };
}

/** 读取请求体（JSON，上限 16KB）；错误不返回原始内容 */
async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return { error: 'payload_too_large' };
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return { value: {} };
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? { value } : { error: 'invalid_json' };
  } catch { return { error: 'invalid_json' }; }
}

export function createHttpServer(bridge, { logger = null } = {}) {
  return createServer(async (request, response) => {
    const sendJson = (status, payload) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(JSON.stringify(payload));
    };
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const method = String(request.method || 'GET').toUpperCase();
      let body = {};
      if (method === 'POST') {
        const parsed = await readJsonBody(request);
        if (parsed.error === 'payload_too_large') return sendJson(413, { ok: false, code: 'PAYLOAD_TOO_LARGE', message: '请求内容过大' });
        if (parsed.error) return sendJson(400, { ok: false, code: 'INVALID_INPUT', message: '请求格式无效' });
        body = parsed.value;
      }
      const result = await bridge.route({ method, pathname: url.pathname, searchParams: url.searchParams, body });
      sendJson(result.status, result.body);
    } catch (error) {
      if (logger) logger(JSON.stringify({ event: 'douyin.bridge.unhandled', code: error?.code || 'ERROR' }));
      sendJson(500, { ok: false, code: 'DOUYIN_BRIDGE_ERROR', message: '抖音桥内部错误' });
    }
  });
}

export async function main() {
  const host = String(process.env.DOUYIN_BRIDGE_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const port = Number(process.env.DOUYIN_BRIDGE_PORT || 18881) || 18881;
  const cliPath = String(process.env.DOUYIN_CLI_PATH || DEFAULT_CLI_PATH).trim();
  const accountsRoot = String(process.env.DOUYIN_ACCOUNTS_ROOT || DEFAULT_ACCOUNTS_ROOT).trim();
  const defaultSlot = String(process.env.DOUYIN_DEFAULT_SLOT || DEFAULT_DEFAULT_SLOT).trim();
  const allowedSlots = String(process.env.DOUYIN_ALLOWED_SLOTS || '').split(',').map((item) => item.trim()).filter(Boolean);
  const cliTimeoutMs = Number(process.env.DOUYIN_CLI_TIMEOUT_MS) || 45000;
  const logger = (line) => console.log(line);
  const bridge = createDouyinBridge({
    cliPath, accountsRoot, defaultSlot, cliTimeoutMs, logger,
    allowedSlots: allowedSlots.length ? allowedSlots : [...DEFAULT_SLOTS]
  });
  const server = createHttpServer(bridge, { logger });
  server.listen(port, host, () => {
    console.log(JSON.stringify({ event: 'douyin.bridge.started', host, port, version: BRIDGE_VERSION, slots: bridge.slots.length, defaultSlot }));
  });
  const shutdown = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

const isMain = (() => {
  try {
    const entry = process.argv[1] ? realpathSync(process.argv[1]) : '';
    return entry && entry === realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (isMain) await main();
