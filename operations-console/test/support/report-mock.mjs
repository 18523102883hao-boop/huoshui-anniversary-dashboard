import { randomUUID } from 'node:crypto';
import { StoreError } from '../../src/store-utils.mjs';

const today = '2026-12-16';
const products = [
  { id: '59711247-7d97-4efa-962c-d7a5376c4032', dept: '会籍部', group: '会籍卡', name: '验收年卡' },
  { id: '1bca611b-83a1-4765-8c56-b376d38c9cb5', dept: '定金', group: '定金', name: '验收定金' },
  { id: 'c6141b14-acfa-4d3b-8046-a9c460d2745a', dept: '泳训部', group: '培训班', name: '验收泳训课' },
  { id: '8f6e1b92-5e5a-4a8d-9b6c-2f7b9d4c1001', dept: '会籍部', group: '其他', name: '其他产品', custom: true },
  { id: '8f6e1b92-5e5a-4a8d-9b6c-2f7b9d4c1002', dept: '泳训部', group: '其他', name: '其他产品', custom: true },
  { id: '8f6e1b92-5e5a-4a8d-9b6c-2f7b9d4c1003', dept: '定金', group: '其他', name: '其他产品', custom: true }
];
const users = {
  demo_coach_a: { name: '验收员工', isTest: false },
  demo_coach_b: { name: '验收测试员工', isTest: true }
};

export function createReportMock(tv) {
  const records = new Map();

  function receipt(record) {
    return {
      id: record.id, product: record.productName, amountCents: record.input.amountCents,
      status: record.revoked ? 'revoked' : 'active', canRevoke: !record.revoked,
      createdAt: today + 'T12:00:00+08:00', isTest: record.actor.isTest
    };
  }

  async function operate(action, actorId, input = {}) {
    const actor = users[actorId];
    if (!actor) throw new StoreError('REPORT_ACCESS', '账号未开通业绩上报', 403);
    const own = [...records.values()].filter((item) => item.actorId === actorId);
    if (action === 'context') return { ...actor, accepting: true, testOnly: actor.isTest, today, products: products.filter(p => p.dept !== '定金' || !p.custom), records: own.map(receipt) };
    if (action === 'revoke') {
      const record = own.find((item) => item.id === input.id);
      if (!record) throw new StoreError('REPORT_NOT_FOUND', '仅可撤销本人当日上报', 404);
      record.revoked = true;
      tv.revokeReport(record.seq);
      return receipt(record);
    }
    const key = actorId + ':' + input.requestId;
    if (records.has(key)) {
      const old = records.get(key);
      if (JSON.stringify(old.input) !== JSON.stringify(input)) throw new StoreError('REPORT_CONFLICT', '该上报编号已保存不同内容', 409);
      return receipt(old);
    }
    const product = products.find((item) => item.id === input.productId);
    if (!product || (product.dept === '定金' && product.custom)) throw new StoreError('INVALID_REPORT', '产品不可用', 400);
    let productName = product.name;
    if (product.custom === true) {
      const custom = typeof input.customProductName === 'string' ? input.customProductName.trim() : '';
      if (!custom || custom.length > 120 || /[\u0000-\u001f\u007f]/.test(custom)) {
        throw new StoreError('INVALID_REPORT', '请检查上报字段', 400);
      }
      productName = custom;
    } else if (input.customProductName) {
      throw new StoreError('INVALID_REPORT', '请检查上报字段', 400);
    }
    const event = tv.emitReport({
      dept: product.dept, staff_name: actor.name, product_name: productName,
      category: product.dept === '定金' ? '定金' : product.dept === '会籍部' ? '会籍卡' : '泳训课', deal_type: input.dealType,
      attribute: input.attribute, amount: input.amountCents / 100
    }, actor.isTest);
    const record = { id: randomUUID(), input, actor, actorId, product, productName, seq: event.seq, revoked: false };
    records.set(key, record);
    return receipt(record);
  }

  function overlay(snapshot, selection = {}) {
    if (selection.range === 'yesterday' || selection.view === 'year') return snapshot;
    const relevant = [...records.values()].filter((r) => !r.actor.isTest && !r.revoked);
    const staff = [...new Map(relevant.map((r) => [r.actorId, {
      id: r.actorId, name: r.actor.name, role: 'sales', active: true
    }])).values()];
    return {
      ...snapshot, staff: [...snapshot.staff, ...staff], policy: { ...snapshot.policy, reportLive: true },
      deals: [...snapshot.deals, ...relevant.map((r) => ({
        dept: r.product.dept, staff_name: r.actor.name, deal_date: today, product: r.productName,
        card_type: r.product.dept === '定金' ? '定金' : r.product.dept === '会籍部' ? '会籍卡' : '泳训课',
        attribute: r.input.attribute, amount: (r.input.amountCents / 100).toFixed(2)
      }))]
    };
  }

  return { operate, overlay, signProof() { throw new StoreError('REPORT_UNAVAILABLE', '本地模拟未配置对象存储', 503); } };
}
