-- S4 收尾 · 同步最小权限 RPC 只读核对（期望全部 ok = true）
WITH fns(name, sig) AS (
  VALUES
    ('roster', 'public.assessment_sync_staff_roster()'),
    ('facts_tables', 'public.assessment_sync_facts_tables(date,date)'),
    ('workload_upsert', 'public.assessment_sync_workload_upsert(jsonb)')
),
checks(check_name, expected, actual) AS (
  SELECT 'rpc_exists_' || name, true, to_regprocedure(sig) IS NOT NULL FROM fns
  UNION ALL
  SELECT 'allow_ingester_' || name, true, to_regprocedure(sig) IS NOT NULL AND has_function_privilege('assessment_task_ingester', sig, 'EXECUTE') FROM fns
  UNION ALL
  SELECT 'allow_service_role_' || name, true, to_regprocedure(sig) IS NOT NULL AND has_function_privilege('service_role', sig, 'EXECUTE') FROM fns
  UNION ALL
  SELECT 'deny_anon_' || name, false, to_regprocedure(sig) IS NOT NULL AND has_function_privilege('anon', sig, 'EXECUTE') FROM fns
  UNION ALL
  SELECT 'deny_authenticated_' || name, false, to_regprocedure(sig) IS NOT NULL AND has_function_privilege('authenticated', sig, 'EXECUTE') FROM fns
  UNION ALL
  SELECT 'deny_director_' || name, false, to_regprocedure(sig) IS NOT NULL AND has_function_privilege('assessment_director_reader', sig, 'EXECUTE') FROM fns
  UNION ALL
  SELECT 'deny_manager_' || name, false, to_regprocedure(sig) IS NOT NULL AND has_function_privilege('assessment_manager_reader', sig, 'EXECUTE') FROM fns
  UNION ALL
  SELECT 'deny_bridge_' || name, false, to_regprocedure(sig) IS NOT NULL AND has_function_privilege('assessment_advisor_bridge', sig, 'EXECUTE') FROM fns
  UNION ALL
  SELECT 'worklogs_unique_index_exists', true,
    EXISTS (SELECT FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'worklogs' AND indexname = 'worklogs_staff_date_unique')
)
SELECT check_name, expected, actual, (expected = actual) AS ok
FROM checks
ORDER BY ok ASC, check_name ASC;
