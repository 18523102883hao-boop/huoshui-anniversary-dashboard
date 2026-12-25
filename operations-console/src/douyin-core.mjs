import { normalizePhone } from './auth-core.mjs';
import { StoreError } from './store-utils.mjs';

/**
 * 抖音收藏同步（S7 · 手动收藏抓取）BFF 侧核心：
 * - 手机号 → 抖音账号 slot 映射（仅来自部署环境变量 DOUYIN_ACCOUNT_MAP，绝不硬编码真实手机号）；
 * - 腾讯云 127.0.0.1:18881 抖音桥客户端（仅回环 / SSH 反向隧道）；
 * - 桥错误码 → 明确的业务错误码（绝不把原始 CLI 输出/token 透传给前端）。
 */

export const DOUYIN_SLOTS = Object.freeze(['primary', 'sample_market', 'sample_staff', 'sample_sales', 'sample_coach']);
export const SLOT_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const DOUYIN_BRIDGE_TIMEOUT_MS = 60000;
export const DOUYIN_EVIDENCE_NOTE = '来自抖音收藏同步·粉丝数待核';

export function isValidDouyinSlot(slot) {
  const text = String(slot ?? '').trim();
  return SLOT_PATTERN.test(text);
}

/**
 * 解析 DOUYIN_ACCOUNT_MAP：
 * 支持 "13800000006=sample_market,13800000004=sample_sales" 字符串、数组或 { phone: slot } 对象。
 * 手机号统一 normalizePhone；slot 必须符合安全命名；非法项忽略（不抛错、不打印手机号）。
 */
export function inspectDouyinAccountMap(raw) {
  const entries = new Map();
  let invalid = 0;
  let conflicts = 0;
  const put = (key, value) => {
    const phone = normalizePhone(key);
    const slot = String(value ?? '').trim().toLowerCase();
    if (!/^\d{6,15}$/.test(phone) || !isValidDouyinSlot(slot)) { invalid += 1; return; }
    if (entries.has(phone) && entries.get(phone) !== slot) conflicts += 1;
    entries.set(phone, slot);
  };
  if (raw instanceof Map || (raw && typeof raw === 'object' && !Array.isArray(raw))) {
    for (const [key, value] of raw instanceof Map ? raw : Object.entries(raw)) put(key, value);
  } else {
    const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    for (const part of parts) {
      const text = String(part ?? '').trim();
      if (!text) continue;
      const index = text.search(/[=:]/);
      if (index > 0) put(text.slice(0, index), text.slice(index + 1));
      else invalid += 1;
    }
  }
  return { entries, invalid, conflicts };
}

export function parseDouyinAccountMap(raw) {
  return inspectDouyinAccountMap(raw).entries;
}

/** 当前 actor 手机号对应的抖音 slot；未配置返回空串 */
export function resolveActorDouyinSlot(phone, accountMap) {
  const normalized = normalizePhone(phone);
  if (!normalized) return '';
  const entries = accountMap instanceof Map ? accountMap : parseDouyinAccountMap(accountMap);
  return entries.get(normalized) || '';
}

/** 桥业务错误码 → BFF HTTP 状态与对用户友好的提示（不含任何上游细节） */
const BRIDGE_ERROR_MAP = Object.freeze({
  DOUYIN_SCOPE_REQUIRED: { status: 409, message: '抖音授权缺少读取收藏权限，请重新授权' },
  DOUYIN_AUTH_REFRESH_FAILED: { status: 503, message: '抖音授权暂未续期成功，请稍后重试同步' },
  DOUYIN_NOT_BOUND: { status: 409, message: '尚未绑定抖音账号，请先扫码绑定' },
  DOUYIN_AUTH_EXPIRED: { status: 409, message: '抖音授权已过期，请重新扫码绑定' },
  DOUYIN_LOGIN_EXPIRED: { status: 409, message: '二维码已过期，请重新生成' },
  DOUYIN_LOGIN_PENDING: { status: 409, message: '等待抖音扫码确认中' },
  INVALID_SLOT: { status: 400, message: '抖音账号标识无效' },
  DOUYIN_CLI_ERROR: { status: 502, message: '抖音授权服务暂时异常，请稍后再试' },
  DOUYIN_BRIDGE_UNAVAILABLE: { status: 503, message: '抖音桥暂不可用，请稍后再试' },
  DOUYIN_BRIDGE_TIMEOUT: { status: 503, message: '抖音桥响应超时，请稍后再试' },
  DOUYIN_BRIDGE_ERROR: { status: 502, message: '抖音桥返回异常，请稍后再试' }
});

export function toDouyinStoreError(code, fallbackMessage = '') {
  const mapped = BRIDGE_ERROR_MAP[code];
  if (mapped) return new StoreError(code, fallbackMessage || mapped.message, mapped.status);
  return new StoreError('DOUYIN_BRIDGE_ERROR', '抖音桥返回异常，请稍后再试', 502);
}

export function isDouyinBridgeErrorCode(code) {
  return Boolean(BRIDGE_ERROR_MAP[code]);
}

/**
 * 抖音桥 HTTP 客户端（BFF → 127.0.0.1:18881）。
 * 超时默认 60s（≥45s 要求）；所有错误只暴露受控 code/message，绝不回显原始响应体。
 */
export function createDouyinBridgeClient({ baseUrl = '', timeoutMs = DOUYIN_BRIDGE_TIMEOUT_MS, fetchImpl = null, now = () => Date.now() } = {}) {
  const root = String(baseUrl || '').trim().replace(/\/+$/, '');
  const timeout = Math.max(45000, Number(timeoutMs) || DOUYIN_BRIDGE_TIMEOUT_MS);
  const doFetch = fetchImpl || globalThis.fetch;

  async function call(method, path, { query = '', body = undefined } = {}) {
    if (!root) throw new StoreError('DOUYIN_BRIDGE_UNAVAILABLE', '抖音桥尚未配置，请联系运维', 503);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let response;
    try {
      response = await doFetch(`${root}${path}${query}`, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw toDouyinStoreError('DOUYIN_BRIDGE_TIMEOUT');
      throw toDouyinStoreError('DOUYIN_BRIDGE_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (payload && payload.ok === true && typeof payload === 'object') {
      return payload.data ?? payload;
    }
    const code = String(payload?.code || '').trim();
    if (code) throw toDouyinStoreError(code);
    if (response.status === 404 || response.status === 405) {
      throw new StoreError('DOUYIN_BRIDGE_ERROR', '抖音桥接口不匹配，请确认桥版本', 502);
    }
    throw new StoreError('DOUYIN_BRIDGE_ERROR', '抖音桥返回异常，请稍后再试', 502);
  }

  return {
    configured: Boolean(root),
    timeoutMs: timeout,
    now,
    async status(slot) {
      return call('GET', '/accounts/status', { query: `?slot=${encodeURIComponent(slot)}` });
    },
    async loginBegin(slot) {
      return call('POST', '/accounts/login/begin', { body: { slot } });
    },
    async loginComplete(slot) {
      return call('POST', '/accounts/login/complete', { body: { slot } });
    },
    async syncFavorites(slot) {
      return call('POST', '/favorites/sync', { body: { slot } });
    }
  };
}
