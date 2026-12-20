import pg from 'pg';
import { readFileSync } from 'node:fs';
import { StoreError } from './store-utils.mjs';
import { reportUpstreamError } from './report-upstream.mjs';

const ROLE = 'assessment_report_test_login';
const OPERATIONS = new Set(['context', 'submit', 'revoke']);
const unavailable = () => new StoreError('REPORT_UNAVAILABLE', '测试上报服务暂不可用', 503);
const noProof = () => new StoreError('REPORT_TEST_ONLY', '隔离测试上报不接收凭证或客户资料', 400);

export function createReportTestDb({ connectionUrl, caFile, upstreamBase, Pool = pg.Pool, onIdleError = () => {} }) {
  let target;
  let project;
  let ca;
  let user;
  let password;
  try {
    target = new URL(connectionUrl);
    const apiHost = new URL(upstreamBase).hostname;
    project = /^([a-z0-9]{20})\.supabase\.co$/.exec(apiHost)?.[1];
    user = decodeURIComponent(target.username);
    password = decodeURIComponent(target.password);
    ca = readFileSync(caFile, 'utf8');
  } catch { throw unavailable(); }
  const direct = target.hostname === 'db.' + project + '.supabase.co' && user === ROLE;
  const pooled = /^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(target.hostname) && user === ROLE + '.' + project;
  if (!project || !['postgres:', 'postgresql:'].includes(target.protocol) ||
      (!direct && !pooled) || (target.port && target.port !== '5432') || target.pathname !== '/postgres' ||
      target.search || target.hash || !password || !ca.includes('-----BEGIN CERTIFICATE-----')) throw unavailable();

  const pool = new Pool({
    host: target.hostname, port: 5432, database: 'postgres', user, password,
    ssl: { ca, rejectUnauthorized: true, servername: target.hostname },
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000,
    query_timeout: 6500, idleTimeoutMillis: 10000
  });
  pool.on('error', onIdleError);

  async function operate(action, actorId, input = {}) {
    if (!OPERATIONS.has(action)) throw unavailable();
    if (action === 'submit' && (input.proofPath || input.customer || input.note)) throw noProof();
    try {
      const { rows } = await pool.query(
        'SELECT assessment_private.report_test_session($1, $2, $3::jsonb) AS data',
        [action, actorId, JSON.stringify(input)]
      );
      if (!rows[0]?.data) throw unavailable();
      return rows[0].data;
    } catch (error) {
      throw reportUpstreamError(error?.code);
    }
  }

  return { operate, close: () => pool.end(), signProof() { throw noProof(); }, readProof() { throw noProof(); } };
}
