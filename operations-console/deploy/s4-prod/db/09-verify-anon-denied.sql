-- S4 收尾 · 匿名/登录用户公开表权限收回只读核对（期望全部 ok = true）
WITH targets(tbl) AS (
  VALUES ('deals'), ('staff'), ('products'), ('targets'), ('worklogs'), ('settings'), ('wecom_deals'), ('wecom_sync_meta')
),
checks(check_name, expected, actual) AS (
  SELECT 'anon_no_priv_' || tbl, false,
    CASE WHEN to_regclass('public.' || tbl) IS NULL THEN true
      ELSE has_table_privilege('anon', 'public.' || tbl, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR has_any_column_privilege('anon', 'public.' || tbl, 'SELECT, INSERT, UPDATE, REFERENCES') END
  FROM targets
  UNION ALL
  SELECT 'authenticated_no_priv_' || tbl, false,
    CASE WHEN to_regclass('public.' || tbl) IS NULL THEN true
      ELSE has_table_privilege('authenticated', 'public.' || tbl, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR has_any_column_privilege('authenticated', 'public.' || tbl, 'SELECT, INSERT, UPDATE, REFERENCES') END
  FROM targets
  UNION ALL
  SELECT 'anon_policy_count_' || tbl, 0::bigint,
    (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = tbl AND ('anon' = ANY (roles) OR 'public' = ANY (roles)))
  FROM targets
  UNION ALL
  SELECT 'storage_deal_media_anon_policies_removed', 0::bigint,
    (SELECT count(*) FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
      AND policyname IN ('deal_media_anon_insert', 'deal_media_anon_select'))
  UNION ALL
  SELECT 'sync_rpc_ingester_still_allowed', true,
    has_function_privilege('assessment_task_ingester', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
    AND has_function_privilege('assessment_task_ingester', 'public.assessment_sync_workload_upsert(jsonb)', 'EXECUTE')
    AND has_function_privilege('assessment_task_ingester', 'public.assessment_sync_staff_roster()', 'EXECUTE')
  UNION ALL
  SELECT 'sync_rpc_anon_denied', false,
    has_function_privilege('anon', 'public.assessment_sync_facts_tables(date,date)', 'EXECUTE')
)
SELECT check_name, expected, actual, (expected = actual) AS ok
FROM checks
ORDER BY ok ASC, check_name ASC;
