import { PerformanceError, sanitizePerformanceSnapshot } from './performance-core.mjs';

const RPC = Object.freeze({ director: 'assessment_director_snapshot', manager: 'assessment_manager_snapshot' });
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export function createPerformanceUpstream({ baseUrl, apiKey, tokens, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const configError = () => new PerformanceError('NOT_CONFIGURED', '业绩数据服务尚未配置', 503);
  let base;
  try { base = new URL(baseUrl); } catch { throw configError(); }
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' ||
      base.search || base.hash || !apiKey || !tokens?.director || !tokens?.manager ||
      tokens.director === tokens.manager || apiKey === tokens.director || apiKey === tokens.manager) throw configError();

  async function fetchSnapshot({ scope, view, range }) {
    if (!Object.hasOwn(RPC, scope)) throw new PerformanceError('FORBIDDEN', '无权读取业绩数据', 403);
    try {
      const response = await fetchImpl(new URL('/rest/v1/rpc/' + RPC[scope], base), {
        method: 'POST',
        headers: {
          Accept: 'application/json', 'Content-Type': 'application/json',
          apikey: apiKey, Authorization: 'Bearer ' + tokens[scope]
        },
        body: JSON.stringify({ p_view: view, p_range: range }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error();
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error();
        chunks.push(chunk);
      }
      return sanitizePerformanceSnapshot(JSON.parse(Buffer.concat(chunks).toString('utf8')), scope);
    } catch {
      throw new PerformanceError('UPSTREAM_UNAVAILABLE', '业绩数据服务暂不可用', 502);
    }
  }

  return { fetchSnapshot };
}
