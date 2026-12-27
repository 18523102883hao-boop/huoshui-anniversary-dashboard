-- 营销增长中心（S7）持久化回退脚本 —— 会删除 marketing_private 全部营销数据！
-- 用法：仅在撤销本迁移时由 DBA 在维护窗口执行；执行前必须先备份数据（pg_dump -n marketing_private），
--       并先把经营 BFF 的 MARKETING_STORE_MODE 切回 memory 或移除 MARKETING_UPSTREAM_TOKEN 后重启。
-- 范围：只删除本迁移新增的 marketing_* RPC / marketing_private schema / marketing_bff 角色；
--       不触碰任何既有 assessment_* 表、RPC、角色与数据。
-- 幂等：可重复执行；末尾 NOTIFY pgrst 重载 schema 缓存。

BEGIN;

DROP FUNCTION IF EXISTS public.marketing_topic_share(text, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.marketing_save_breakdown(text, text, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.marketing_seed_if_empty(jsonb);
DROP FUNCTION IF EXISTS public.marketing_set_scoring_config(jsonb);
DROP FUNCTION IF EXISTS public.marketing_get_scoring_config();
DROP FUNCTION IF EXISTS public.marketing_delete(text, text);
DROP FUNCTION IF EXISTS public.marketing_update(text, text, jsonb);
DROP FUNCTION IF EXISTS public.marketing_create(text, jsonb);
DROP FUNCTION IF EXISTS public.marketing_find_topic(text, text);
DROP FUNCTION IF EXISTS public.marketing_get(text, text);
DROP FUNCTION IF EXISTS public.marketing_list(text);

DROP FUNCTION IF EXISTS marketing_private.iso_ts(timestamptz);
DROP FUNCTION IF EXISTS marketing_private.resource_table(text);
DROP FUNCTION IF EXISTS marketing_private.resource_pk(text);
DROP FUNCTION IF EXISTS marketing_private.resource_columns(text);
DROP FUNCTION IF EXISTS marketing_private.resource_defaults(text);
DROP FUNCTION IF EXISTS marketing_private.strip_reference_annotation(text, text);
DROP FUNCTION IF EXISTS marketing_private.strip_reference_annotation_names(text, text[]);

DROP TABLE IF EXISTS marketing_private.marketing_topics_privacy_rollback_backup;
DROP TABLE IF EXISTS marketing_private.marketing_topics_privacy_backup;
DROP TABLE IF EXISTS marketing_private.marketing_templates_privacy_backup;
DROP TABLE IF EXISTS marketing_private.marketing_meta;
DROP TABLE IF EXISTS marketing_private.marketing_hotspots;
DROP TABLE IF EXISTS marketing_private.marketing_scoring_config;
DROP TABLE IF EXISTS marketing_private.marketing_knowledge;
DROP TABLE IF EXISTS marketing_private.marketing_channels;
DROP TABLE IF EXISTS marketing_private.marketing_comments;
DROP TABLE IF EXISTS marketing_private.marketing_tasks;
DROP TABLE IF EXISTS marketing_private.marketing_templates;
DROP TABLE IF EXISTS marketing_private.marketing_benchmarks;
DROP TABLE IF EXISTS marketing_private.marketing_topics;

DROP SCHEMA IF EXISTS marketing_private;

DO $rollback_marketing_role$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'marketing_bff') THEN
    REVOKE ALL ON SCHEMA public FROM marketing_bff;
    REVOKE marketing_bff FROM authenticator;
    DROP ROLE marketing_bff;
  END IF;
END
$rollback_marketing_role$;

COMMIT;

NOTIFY pgrst, 'reload schema';
