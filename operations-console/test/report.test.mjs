import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createReportUpstream, reportInput, reportProofPath } from '../src/report-upstream.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const id = 'ee316ec1-2d8b-4357-b314-36b3da4adb79';
const actor = 'reporter-fixture';
const proofPath = reportProofPath(actor, id, 'image/jpeg');
const upload = '/object/upload/sign/assessment-report-proof/' + proofPath;
const download = '/object/sign/assessment-report-proof/' + proofPath;

test('report whitelists payload and binds proof to the authenticated actor and request', () => {
  const input = { requestId: id, productId: id, amountCents: 300012, quantity: 1, dealType: 'renewal',
    attribute: '老客', isTest: false, staffId: 'spoofed', proofMime: 'image/jpeg', proofPath: 'foreign' };
  assert.deepEqual(reportInput(input, actor), {
    requestId: id, productId: id, amountCents: 300012, quantity: 1, dealType: 'renewal',
    attribute: '老客', customer: '', note: '', proofPath
  });
  assert.notEqual(reportProofPath('different-actor', id, 'image/jpeg'), proofPath);
  assert.throws(() => reportInput({ ...input, amountCents: 12.99 }, actor), { status: 400 });
  assert.throws(() => reportInput({ ...input, proofMime: 'image/svg+xml' }, actor), { status: 400 });
});

test('report input accepts a trimmed custom product name only when provided and rejects unsafe names', () => {
  const base = { requestId: id, productId: id, amountCents: 225000, quantity: 1, dealType: 'new', attribute: '新客' };
  const expected = {
    requestId: id, productId: id, amountCents: 225000, quantity: 1, dealType: 'new',
    attribute: '新客', customer: '', note: '', proofPath: null
  };
  assert.deepEqual(reportInput({ ...base, customProductName: '  一对一15节  ' }, actor), {
    ...expected, customProductName: '一对一15节'
  });
  assert.deepEqual(reportInput({ ...base, customProductName: '' }, actor), expected);
  assert.deepEqual(reportInput(base, actor), expected);
  assert.throws(() => reportInput({ ...base, customProductName: '   ' }, actor), { status: 400 });
  assert.throws(() => reportInput({ ...base, customProductName: 'x'.repeat(121) }, actor), { status: 400 });
  assert.throws(() => reportInput({ ...base, customProductName: '一对一\u0000私教' }, actor), { status: 400 });
  assert.throws(() => reportInput({ ...base, customProductName: 123 }, actor), { status: 400 });
});

test('report SQL adds an idempotent custom-name column, custom catalog rows and dual-table normalized writes', async () => {
  const upstream = await readFile(join(ROOT, 'deploy/report-upstream.sql'), 'utf8');
  const products = await readFile(join(ROOT, 'deploy/report-products.sql'), 'utf8');
  const testDb = await readFile(join(ROOT, 'deploy/report-test-db.sql'), 'utf8');

  assert.match(upstream, /allow_custom_name boolean NOT NULL DEFAULT false/i);
  assert.match(upstream, /ADD COLUMN IF NOT EXISTS allow_custom_name boolean NOT NULL DEFAULT false/i);
  assert.match(upstream, /'custom',\s*p\.allow_custom_name/i);
  assert.match(upstream, /Custom product name required/i);
  assert.match(upstream, /Custom product name not allowed/i);
  assert.match(upstream, /\[\[:cntrl:\]\]/i);
  assert.match(upstream, /jsonb_set\(v_input, '\{customProductName\}'/i);
  assert.match(upstream, /INSERT INTO assessment_private\.tv_celebration_events[\s\S]{0,500}VALUES[\s\S]{0,500}v_product_name/i);
  assert.match(upstream, /INSERT INTO assessment_private\.report_deals[\s\S]{0,500}VALUES[\s\S]{0,500}v_input,product\.dept,v_product_name/i);

  // 旧产品目录保持原插入与去重语义
  assert.match(products, /SET enabled=false WHERE dept='定金' AND .*allow_custom_name/);
  assert.match(products, /'定金', '定金', '定金', '定金'/);
  assert.equal(upstream.match(/p.dept = '定金' AND .*p.allow_custom_name/g).length, 2);
  assert.match(products, /ON CONFLICT \(dept,name\) DO NOTHING;/);
  assert.match(products, /ADD COLUMN IF NOT EXISTS allow_custom_name boolean NOT NULL DEFAULT false/i);
  for (const dept of ['会籍部', '泳训部']) {
    assert.match(products, new RegExp(`\\('${dept}', '[^']+', '其他', '其他产品', true\\)`));
  }
  assert.match(products, /ON CONFLICT \(dept,name\) DO UPDATE SET[\s\S]*allow_custom_name = true/i);
  assert.match(testDb, /customProductName/);
});

test('proof signing uses the separate token, scopes download to the owner RPC and recovers uploaded retries', async () => {
  const calls = [];
  let uploaded = false;
  const client = createReportUpstream({
    baseUrl: 'https://example.invalid', apiKey: 'key', reportToken: 'report-token',
    tokens: { director: 'director', manager: 'manager' },
    fetchImpl: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer report-token');
      const body = JSON.parse(options.body);
      calls.push({ path: url.pathname, body });
      if (body.p_action === 'proof_exists') return Response.json({ exists: uploaded });
      if (body.p_action === 'proof') {
        if (body.p_actor_id !== actor) return Response.json({ code: 'P0002' }, { status: 404 });
        return Response.json({ path: proofPath });
      }
      if (url.pathname.endsWith(upload)) return Response.json({ url: upload + '?token=uploadFixture' });
      if (url.pathname.endsWith(download)) return Response.json({ signedURL: download + '?token=downloadFixture' });
      throw new Error('Unexpected request');
    }
  });

  assert.deepEqual(await client.signProof(actor, { requestId: id, mime: 'image/jpeg' }), {
    url: 'https://example.invalid/storage/v1' + upload + '?token=uploadFixture'
  });
  uploaded = true;
  assert.deepEqual(await client.signProof(actor, { requestId: id, mime: 'image/jpeg' }), { uploaded: true });
  assert.equal(await client.readProof(actor, id).then((result) => result.url),
    'https://example.invalid/storage/v1' + download + '?token=downloadFixture');
  await assert.rejects(client.readProof('other-actor', id), { status: 404 });
  assert.deepEqual(calls.at(-2).body, { expiresIn: 60 });
});
