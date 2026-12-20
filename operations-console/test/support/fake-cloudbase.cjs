'use strict';
/**
 * 内存版 CloudBase 数据库替身，只实现 gateway/index.js 用到的查询子集。
 * 用途：在 node:test 中真实执行云函数逻辑（归属权、幂等、限流等），不连接任何真实环境。
 */

function matches(document, condition) {
  if (condition?.__cmd === 'and') return condition.value.every(item => matches(document, item));
  if (condition?.__cmd === 'or') return condition.value.some(item => matches(document, item));
  for (const [key, expected] of Object.entries(condition || {})) {
    const actual = document[key];
    if (expected && typeof expected === 'object' && expected.__cmd) {
      const { __cmd, value, values } = expected;
      if (__cmd === 'neq') { if (actual === value) return false; continue; }
      if (__cmd === 'eq') { if (actual !== value) return false; continue; }
      if (__cmd === 'in') { if (!values.map(String).includes(String(actual))) return false; continue; }
      if (__cmd === 'gt') { if (!(actual > value)) return false; continue; }
      if (__cmd === 'and') { if (!value.every((item) => matches(document, item))) return false; continue; }
      if (__cmd === 'or') { if (!value.some((item) => matches(document, item))) return false; continue; }
      throw new Error(`未支持的查询命令：${__cmd}`);
    }
    if (actual !== expected) return false;
  }
  return true;
}

function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }

function createFakeCloud({ data = {} } = {}) {
  const collections = new Map(Object.entries(data).map(([name, rows]) => [name, rows.map(clone)]));
  const notFound = () => Object.assign(new Error('document not exist'), { code: 'DATABASE_DOCUMENT_NOT_EXIST' });

  const command = {
    neq: (value) => ({ __cmd: 'neq', value }),
    eq: (value) => ({ __cmd: 'eq', value }),
    in: (values) => ({ __cmd: 'in', values }),
    gt: (value) => ({ __cmd: 'gt', value }),
    and: (...value) => ({ __cmd: 'and', value }),
    or: (...value) => ({ __cmd: 'or', value })
  };

  function table(name) {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name);
  }

  class Query {
    constructor(name, state = {}) {
      this.name = name;
      this.state = { condition: {}, order: null, limit: 500, projection: null, ...state };
    }
    where(condition) { return new Query(this.name, { ...this.state, condition }); }
    field(projection) { return new Query(this.name, { ...this.state, projection }); }
    orderBy(key, direction = 'asc') { return new Query(this.name, { ...this.state, order: { key, direction } }); }
    limit(value) { return new Query(this.name, { ...this.state, limit: value }); }
    rows() {
      let rows = table(this.name).filter((row) => matches(row, this.state.condition));
      if (this.state.order) {
        const { key, direction } = this.state.order;
        rows = [...rows].sort((a, b) => {
          const left = String(a[key] ?? ''); const right = String(b[key] ?? '');
          return direction === 'desc' ? right.localeCompare(left) : left.localeCompare(right);
        });
      }
      rows = rows.slice(0, this.state.limit);
      if (this.state.projection) {
        const keys = Object.keys(this.state.projection).filter((key) => this.state.projection[key]);
        rows = rows.map((row) => Object.fromEntries(keys.filter((key) => key in row).map((key) => [key, clone(row[key])])));
      }
      return rows.map(clone);
    }
    async get() { return { data: this.rows() }; }
    async count() { return { total: table(this.name).filter((row) => matches(row, this.state.condition)).length }; }
  }

  function collection(name) {
    const base = new Query(name);
    return Object.assign(base, {
      doc(id) {
        const key = String(id);
        return {
          field: (projection) => ({
            async get() {
              const row = table(name).find((item) => String(item._id) === key);
              if (!row) throw notFound();
              const keys = Object.keys(projection).filter((field) => projection[field]);
              return { data: clone(Object.fromEntries(keys.filter((field) => field in row).map((field) => [field, row[field]]))) };
            }
          }),
          async get() {
            const row = table(name).find((item) => String(item._id) === key);
            if (!row) throw notFound();
            return { data: clone(row) };
          },
          async set(payload) {
            const rows = table(name);
            const index = rows.findIndex((item) => String(item._id) === key);
            const document = { ...clone(payload.data || payload), _id: key };
            if (index >= 0) rows[index] = document; else rows.push(document);
            return { updated: index >= 0 ? 1 : 0 };
          },
          async update(payload) {
            const rows = table(name);
            const index = rows.findIndex((item) => String(item._id) === key);
            if (index < 0) throw notFound();
            rows[index] = { ...rows[index], ...clone(payload.data || payload), _id: key };
            return { updated: 1 };
          },
          async remove() {
            const rows = table(name);
            const index = rows.findIndex((item) => String(item._id) === key);
            if (index >= 0) rows.splice(index, 1);
            return { deleted: 1 };
          }
        };
      }
    });
  }

  return {
    db: {
      async startTransaction() {
        const snapshot = createFakeCloud({data: Object.fromEntries(collections)});
        return {
          collection(name) {
            return { doc(id) {
              const reference = snapshot.db.collection(name).doc(id);
              const read = async () => {
                try { return (await reference.get()).data; }
                catch (error) {
                  if (error.code === 'DATABASE_DOCUMENT_NOT_EXIST') return null;
                  throw error;
                }
              };
              return {
                async get() { return {data: await read()}; },
                async create(data) {
                  if (await read()) throw new Error('duplicate id');
                  return reference.set(data);
                },
                set: data => reference.set(data),
                async update(data) {
                  const existing = await read();
                  if (!existing) throw notFound();
                  return reference.set({...existing, ...data});
                }
              };
            }};
          },
          async commit() {
            for (const name of new Set([...collections.keys(), ...snapshot.names()])) {
              collections.set(name, snapshot.dump(name));
            }
          },
          async rollback() {}
        };
      },
      command,
      collection,
      async createCollection(name) {
        if (collections.has(name)) throw Object.assign(new Error('collection already exist'), { code: 'DATABASE_COLLECTION_EXIST' });
        collections.set(name, []);
        return { name };
      }
    },
    /** 测试断言用：读取原始集合 */
    names() { return [...collections.keys()]; },
    dump(name) { return clone(table(name)); }
  };
}

module.exports = { createFakeCloud };
