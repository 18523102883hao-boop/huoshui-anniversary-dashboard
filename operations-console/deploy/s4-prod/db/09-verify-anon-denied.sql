-- 只读核对生产五张同步源表的匿名读权限（期望全部 ok = true）。
WITH targets(tbl) AS (
  VALUES ('staff'), ('targets'), ('worklogs'), ('wecom_deals'), ('wecom_sync_meta')
)
SELECT tbl, NOT has_any_column_privilege('anon', ('public.' || tbl)::regclass, 'SELECT') AS ok
FROM targets
ORDER BY tbl;
