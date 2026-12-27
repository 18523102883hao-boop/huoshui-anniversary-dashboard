/**
 * 事项 86 · 会议纪要与持久化白板配图 PGlite 隔离实测（不连接任何线上库）：
 *   PGLITE_MODULE=<本机 @electric-sql/pglite 入口文件> node test/meeting-notes-db.mjs
 */
import { pathToFileURL } from 'node:url';
import { runMeetingNotesDbSuite } from './meeting-notes-db-runner.mjs';

if (!process.env.PGLITE_MODULE) {
  throw new Error('请设置 PGLITE_MODULE 指向本地 @electric-sql/pglite 入口文件');
}
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
const adapter = {
  exec: (sql) => db.exec(sql),
  query: (sql, params) => db.query(sql, params)
};
try {
  await runMeetingNotesDbSuite(adapter, { label: 'pglite' });
} finally {
  await db.close();
}
