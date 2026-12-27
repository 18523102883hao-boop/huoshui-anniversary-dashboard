/**
 * 事项 86 · 会议纪要与持久化白板配图 原生 PostgreSQL + 真实 BFF 隔离实测：
 *   在一次性本地临时库（禁止指向生产库）上执行：
 *   MEETING_NOTES_PG_URL=postgresql://<user>@127.0.0.1:<port>/<db> node test/meeting-notes-native-db.mjs
 * 脚本会创建测试角色并执行迁移/回滚，仅可用于全新空库/临时集群。
 */
import pg from 'pg';
import { runMeetingNotesDbSuite } from './meeting-notes-db-runner.mjs';

const connectionString = String(process.env.MEETING_NOTES_PG_URL || '').trim();
if (!connectionString) throw new Error('请设置 MEETING_NOTES_PG_URL 指向一次性本地 PostgreSQL 临时库');

const { Client } = pg;
const client = new Client({ connectionString, connectionTimeoutMillis: 10000 });
await client.connect();
const adapter = {
  exec: (sql) => client.query(sql),
  query: (sql, params) => client.query(sql, params)
};
try {
  await runMeetingNotesDbSuite(adapter, { label: 'native-postgresql', pgConnectionString: connectionString });
} finally {
  await client.end();
}
