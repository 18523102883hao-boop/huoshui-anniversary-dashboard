-- S4 数据库回滚（L3）后只读核对（期望全部 ok = true；不修改任何对象/数据）
-- 用法：Supabase SQL Editor 执行，或 psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f 05-verify-rollback.sql

WITH checks(check_name, expected, actual) AS (
  VALUES
    ('brief_latest_rpc_removed', true,
      to_regprocedure('public.assessment_director_advisor_brief_latest(text)') IS NULL),
    ('job_submit_rpc_removed', true,
      to_regprocedure('public.assessment_director_advisor_job_submit(text,text,text,text,jsonb,jsonb,jsonb,integer)') IS NULL),
    ('job_status_rpc_removed', true,
      to_regprocedure('public.assessment_director_advisor_job_status(uuid,text)') IS NULL),
    ('bridge_claim_rpc_removed', true,
      to_regprocedure('public.assessment_advisor_bridge_claim(text)') IS NULL),
    ('bridge_complete_rpc_removed', true,
      to_regprocedure('public.assessment_advisor_bridge_complete(uuid,text,jsonb)') IS NULL),
    ('bridge_fail_rpc_removed', true,
      to_regprocedure('public.assessment_advisor_bridge_fail(uuid,text,text,text)') IS NULL),
    ('bridge_put_brief_rpc_removed', true,
      to_regprocedure('public.assessment_advisor_bridge_put_brief(jsonb)') IS NULL),
    ('bridge_put_effect_rpc_removed', true,
      to_regprocedure('public.assessment_advisor_bridge_put_effect(jsonb)') IS NULL),
    ('helper_jobs_maintain_removed', true,
      to_regprocedure('assessment_private.advisor_jobs_maintain()') IS NULL),
    ('advisor_briefs_table_removed', true, to_regclass('assessment_private.advisor_briefs') IS NULL),
    ('advisor_jobs_table_removed', true, to_regclass('assessment_private.advisor_jobs') IS NULL),
    ('advisor_effect_observations_table_removed', true,
      to_regclass('assessment_private.advisor_effect_observations') IS NULL),
    ('bridge_role_removed', true, NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'assessment_advisor_bridge')),
    ('task_mutate_signature_exists', true,
      to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NOT NULL),
    ('task_mutate_restored_without_dedupe', true,
      to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NOT NULL
      AND pg_get_functiondef('public.assessment_director_task_mutate(text,jsonb)'::regprocedure) NOT LIKE '%sourceDedupeKey%'),
    ('task_mutate_dir_grant_intact', true,
      CASE WHEN to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_director_reader', 'public.assessment_director_task_mutate(text,jsonb)', 'EXECUTE') END)
)
SELECT check_name, expected, actual, (expected = actual) AS ok
FROM checks
ORDER BY ok ASC, check_name ASC;
