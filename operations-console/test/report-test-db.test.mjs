import assert from 'node:assert/strict';
import test from 'node:test';
import { createReportTestDb } from '../src/report-test-db.mjs';

const ref = 'fixturetestprojectxx';
const caFile = new URL('../package.json', import.meta.url);
const project = `https://${ref}.supabase.co`;

test('acceptance transport validates role, project and TLS settings and binds SQL parameters', async (t) => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'report-test-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'fixture.pem');
  await writeFile(cert, '-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----');
  const queries = [];
  class Pool {
    constructor(options) {
      assert.equal(options.user, `assessment_report_test_login.${ref}`);
      assert.equal(options.ssl.rejectUnauthorized, true);
      assert.equal(options.ssl.servername, options.host);
      assert.equal(options.max, 2);
    }
    on(event) { assert.equal(event, 'error'); }
    query(sql, params) {
      queries.push({ sql, params });
      return Promise.resolve({ rows: [{ data: { testOnly: true } }] });
    }
  }
  const config = {
    connectionUrl: `postgresql://assessment_report_test_login.${ref}:fixture@aws-1-ap-east-1.pooler.supabase.com:5432/postgres`,
    caFile: cert,
    upstreamBase: project,
    Pool
  };
  const service = createReportTestDb(config);
  const actor = "fixture'actor";
  assert.deepEqual(await service.operate('context',actor), { testOnly: true });
  assert.deepEqual(queries,[{
    sql: 'SELECT assessment_private.report_test_session($1, $2, $3::jsonb) AS data',
    params: ['context',actor,'{}']
  }]);
  await assert.rejects(service.operate('submit',actor,{ proofPath:'fixture' }),{ status:400 });
  await assert.rejects(service.operate('submit',actor,{ customer:'fixture' }),{ status:400 });
  assert.throws(() => service.signProof(), { status:400 });
  assert.throws(() => createReportTestDb({ ...config, caFile }),{ status:503 });
  assert.throws(() => createReportTestDb({ ...config, connectionUrl:config.connectionUrl + '?sslmode=disable' }),{ status:503 });
  assert.throws(() => createReportTestDb({
    ...config, connectionUrl:config.connectionUrl.replace('assessment_report_test_login','postgres')
  }),{ status:503 });
  assert.equal(queries.length, 1);
});
