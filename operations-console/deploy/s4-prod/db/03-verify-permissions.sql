-- S4 迁移后只读权限与 RLS 核对（期望全部 ok = true；不修改任何对象/数据）
-- 用法：Supabase SQL Editor 执行，或 psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f 03-verify-permissions.sql
-- 若任何一行 ok = false：停止上线；不要继续切换应用；按 RUNBOOK L3 回滚或人工核对。

WITH checks(check_name, expected, actual) AS (
  VALUES
    -- 1) 新增 RPC 是否存在（总监 3 个 + 桥 5 个 + 私有维护函数 1 个 + 任务 mutate 原签名）
    ('rpc_director_brief_latest_exists', true,
      to_regprocedure('public.assessment_director_advisor_brief_latest(text)') IS NOT NULL),
    ('rpc_director_job_submit_exists', true,
      to_regprocedure('public.assessment_director_advisor_job_submit(text,text,text,text,jsonb,jsonb,jsonb,integer)') IS NOT NULL),
    ('rpc_director_job_status_exists', true,
      to_regprocedure('public.assessment_director_advisor_job_status(uuid,text)') IS NOT NULL),
    ('rpc_bridge_claim_exists', true,
      to_regprocedure('public.assessment_advisor_bridge_claim(text)') IS NOT NULL),
    ('rpc_bridge_complete_exists', true,
      to_regprocedure('public.assessment_advisor_bridge_complete(uuid,text,jsonb)') IS NOT NULL),
    ('rpc_bridge_fail_exists', true,
      to_regprocedure('public.assessment_advisor_bridge_fail(uuid,text,text,text)') IS NOT NULL),
    ('rpc_bridge_put_brief_exists', true,
      to_regprocedure('public.assessment_advisor_bridge_put_brief(jsonb)') IS NOT NULL),
    ('rpc_bridge_put_effect_exists', true,
      to_regprocedure('public.assessment_advisor_bridge_put_effect(jsonb)') IS NOT NULL),
    ('helper_jobs_maintain_exists', true,
      to_regprocedure('assessment_private.advisor_jobs_maintain()') IS NOT NULL),
    ('rpc_task_mutate_signature_exists', true,
      to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NOT NULL),
    ('task_mutate_supports_sourceDedupeKey', true,
      to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NOT NULL
      AND pg_get_functiondef('public.assessment_director_task_mutate(text,jsonb)'::regprocedure) LIKE '%sourceDedupeKey%'),
    ('task_mutate_supports_source_dedupe_key', true,
      to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NOT NULL
      AND pg_get_functiondef('public.assessment_director_task_mutate(text,jsonb)'::regprocedure) LIKE '%source_dedupe_key%'),

    -- 2) 三张新增表存在且开启 RLS
    ('table_advisor_briefs_exists', true, to_regclass('assessment_private.advisor_briefs') IS NOT NULL),
    ('table_advisor_briefs_rls_true', true,
      (SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'assessment_private' AND c.relname = 'advisor_briefs') IS TRUE),
    ('table_advisor_jobs_exists', true, to_regclass('assessment_private.advisor_jobs') IS NOT NULL),
    ('table_advisor_jobs_rls_true', true,
      (SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'assessment_private' AND c.relname = 'advisor_jobs') IS TRUE),
    ('table_advisor_effect_observations_exists', true, to_regclass('assessment_private.advisor_effect_observations') IS NOT NULL),
    ('table_advisor_effect_observations_rls_true', true,
      (SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'assessment_private' AND c.relname = 'advisor_effect_observations') IS TRUE),

    -- 3) 新增表零放开策略
    ('advisor_policies_count_zero', true,
      (SELECT count(*) FROM pg_policies WHERE schemaname = 'assessment_private' AND tablename LIKE 'advisor\_%') = 0),

    -- 4) 授权 EXECUTE 全为 true
    ('grant_dir_brief_latest', true,
      CASE WHEN to_regprocedure('public.assessment_director_advisor_brief_latest(text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_director_reader', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') END),
    ('grant_dir_job_submit', true,
      CASE WHEN to_regprocedure('public.assessment_director_advisor_job_submit(text,text,text,text,jsonb,jsonb,jsonb,integer)') IS NULL THEN false
        ELSE has_function_privilege('assessment_director_reader', 'public.assessment_director_advisor_job_submit(text,text,text,text,jsonb,jsonb,jsonb,integer)', 'EXECUTE') END),
    ('grant_dir_job_status', true,
      CASE WHEN to_regprocedure('public.assessment_director_advisor_job_status(uuid,text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_director_reader', 'public.assessment_director_advisor_job_status(uuid,text)', 'EXECUTE') END),
    ('grant_bridge_claim', true,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_claim(text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') END),
    ('grant_bridge_complete', true,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_complete(uuid,text,jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_complete(uuid,text,jsonb)', 'EXECUTE') END),
    ('grant_bridge_fail', true,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_fail(uuid,text,text,text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_fail(uuid,text,text,text)', 'EXECUTE') END),
    ('grant_bridge_put_brief', true,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_put_brief(jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_put_brief(jsonb)', 'EXECUTE') END),
    ('grant_bridge_put_effect', true,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_put_effect(jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_put_effect(jsonb)', 'EXECUTE') END),
    ('grant_task_mutate_dir', true,
      CASE WHEN to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_director_reader', 'public.assessment_director_task_mutate(text,jsonb)', 'EXECUTE') END),

    -- 5) 越权 EXECUTE 全为 false
    ('deny_dir_bridge_claim', false,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_claim(text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_director_reader', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') END),
    ('deny_bridge_dir_brief_latest', false,
      CASE WHEN to_regprocedure('public.assessment_director_advisor_brief_latest(text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') END),
    ('deny_bridge_task_mutate', false,
      CASE WHEN to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_director_task_mutate(text,jsonb)', 'EXECUTE') END),
    ('deny_mgr_dir_brief_latest', false,
      CASE WHEN to_regprocedure('public.assessment_director_advisor_brief_latest(text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_manager_reader', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') END),
    ('deny_mgr_bridge_claim', false,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_claim(text)') IS NULL THEN false
        ELSE has_function_privilege('assessment_manager_reader', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') END),
    ('deny_anon_dir_brief_latest', false,
      CASE WHEN to_regprocedure('public.assessment_director_advisor_brief_latest(text)') IS NULL THEN false
        ELSE has_function_privilege('anon', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') END),
    ('deny_anon_bridge_claim', false,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_claim(text)') IS NULL THEN false
        ELSE has_function_privilege('anon', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') END),
    ('deny_authenticated_dir_brief_latest', false,
      CASE WHEN to_regprocedure('public.assessment_director_advisor_brief_latest(text)') IS NULL THEN false
        ELSE has_function_privilege('authenticated', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') END),
    ('deny_authenticated_bridge_claim', false,
      CASE WHEN to_regprocedure('public.assessment_advisor_bridge_claim(text)') IS NULL THEN false
        ELSE has_function_privilege('authenticated', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') END),
    ('deny_task_mutate_anon', false,
      CASE WHEN to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NULL THEN false
        ELSE has_function_privilege('anon', 'public.assessment_director_task_mutate(text,jsonb)', 'EXECUTE') END),
    ('deny_task_mutate_mgr', false,
      CASE WHEN to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_manager_reader', 'public.assessment_director_task_mutate(text,jsonb)', 'EXECUTE') END),
    ('deny_task_mutate_bridge', false,
      CASE WHEN to_regprocedure('public.assessment_director_task_mutate(text,jsonb)') IS NULL THEN false
        ELSE has_function_privilege('assessment_advisor_bridge', 'public.assessment_director_task_mutate(text,jsonb)', 'EXECUTE') END),

    -- 6) 新增三表无直读授权
    ('deny_table_anon_briefs_select', false,
      CASE WHEN to_regclass('assessment_private.advisor_briefs') IS NULL THEN false
        ELSE has_table_privilege('anon', 'assessment_private.advisor_briefs', 'SELECT') END),
    ('deny_table_authenticated_jobs_select', false,
      CASE WHEN to_regclass('assessment_private.advisor_jobs') IS NULL THEN false
        ELSE has_table_privilege('authenticated', 'assessment_private.advisor_jobs', 'SELECT') END),
    ('deny_table_dir_jobs_select', false,
      CASE WHEN to_regclass('assessment_private.advisor_jobs') IS NULL THEN false
        ELSE has_table_privilege('assessment_director_reader', 'assessment_private.advisor_jobs', 'SELECT') END),
    ('deny_table_dir_briefs_select', false,
      CASE WHEN to_regclass('assessment_private.advisor_briefs') IS NULL THEN false
        ELSE has_table_privilege('assessment_director_reader', 'assessment_private.advisor_briefs', 'SELECT') END),
    ('deny_table_bridge_briefs_select', false,
      CASE WHEN to_regclass('assessment_private.advisor_briefs') IS NULL THEN false
        ELSE has_table_privilege('assessment_advisor_bridge', 'assessment_private.advisor_briefs', 'SELECT') END),
    ('deny_table_bridge_jobs_select', false,
      CASE WHEN to_regclass('assessment_private.advisor_jobs') IS NULL THEN false
        ELSE has_table_privilege('assessment_advisor_bridge', 'assessment_private.advisor_jobs', 'SELECT') END),
    ('deny_table_bridge_effects_select', false,
      CASE WHEN to_regclass('assessment_private.advisor_effect_observations') IS NULL THEN false
        ELSE has_table_privilege('assessment_advisor_bridge', 'assessment_private.advisor_effect_observations', 'SELECT') END),

    -- 7) 桥角色属性与成员关系
    ('role_bridge_exists', true, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'assessment_advisor_bridge')),
    ('role_bridge_nologin', false,
      (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'assessment_advisor_bridge') IS TRUE),
    ('role_bridge_noinherit', false,
      (SELECT rolinherit FROM pg_roles WHERE rolname = 'assessment_advisor_bridge') IS TRUE),
    ('role_bridge_member_of_authenticator', true,
      CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'assessment_advisor_bridge') THEN false
        ELSE pg_has_role('authenticator', 'assessment_advisor_bridge', 'MEMBER') END)
)
SELECT check_name, expected, actual, (expected = actual) AS ok
FROM checks
ORDER BY ok ASC, check_name ASC;
