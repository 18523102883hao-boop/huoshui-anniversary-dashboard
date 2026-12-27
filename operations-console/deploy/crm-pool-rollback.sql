-- 模块 4 · CRM 客户公海回退脚本 —— 会删除 crm_pool_private 全部公海数据！
-- 用法：仅在撤销本迁移时由 DBA 在维护窗口执行；执行前先备份（pg_dump -n crm_pool_private 与依赖对象），
--       并把经营 BFF 的 CRM_POOL_STORE_MODE 切回 memory（显式）或停止 CRM 写入后重启。
-- 范围：只删除本迁移新增的 public.crm_pool_* RPC / crm_pool_private schema / 4 张表 / 私有函数 / crm_pool_bff 角色；
--       不触碰任何既有业务表、RPC、角色与数据。
-- 幂等：可重复执行；末尾 NOTIFY pgrst 重载 schema 缓存。

BEGIN;

DROP FUNCTION IF EXISTS public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz, text[], text[]);
DROP FUNCTION IF EXISTS public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz, text[]);
DROP FUNCTION IF EXISTS public.crm_pool_owner_transfer_all(text, text, text, text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_owner_return_all(text, text, text, text, timestamptz, text[], text[]);
DROP FUNCTION IF EXISTS public.crm_pool_owner_return_all(text, text, text, text, timestamptz, text[]);
DROP FUNCTION IF EXISTS public.crm_pool_owner_return_all(text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_rollback_batch(text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_import_context(text[], text[]);
DROP FUNCTION IF EXISTS public.crm_pool_import_context();
DROP FUNCTION IF EXISTS public.crm_pool_import_batch(jsonb, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_recycle(timestamptz, text, text[]);
DROP FUNCTION IF EXISTS public.crm_pool_recycle(timestamptz, text);
DROP FUNCTION IF EXISTS public.crm_pool_recycle(timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_action(text, jsonb, text[]);
DROP FUNCTION IF EXISTS public.crm_pool_action(text, jsonb);
DROP FUNCTION IF EXISTS public.crm_pool_followup(jsonb);
DROP FUNCTION IF EXISTS public.crm_pool_claim(text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_claim(text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_aggregate(jsonb);
DROP FUNCTION IF EXISTS public.crm_pool_detail(text, text, timestamptz, integer, integer, integer, integer);
DROP FUNCTION IF EXISTS public.crm_pool_detail(text, text, timestamptz);
DROP FUNCTION IF EXISTS public.crm_pool_list_page(jsonb);
DROP FUNCTION IF EXISTS public.crm_pool_list(text);

DROP FUNCTION IF EXISTS crm_pool_private.sanitize_source(text);
DROP FUNCTION IF EXISTS crm_pool_private.sanitize_ticket(text);
DROP FUNCTION IF EXISTS crm_pool_private.crm_fail(text);
DROP FUNCTION IF EXISTS crm_pool_private.new_id(text);

DROP TABLE IF EXISTS crm_pool_private.crm_lead_pool_logs;
DROP TABLE IF EXISTS crm_pool_private.crm_lead_followups;
DROP TABLE IF EXISTS crm_pool_private.crm_lead_orders;
DROP TABLE IF EXISTS crm_pool_private.crm_leads;

DROP SCHEMA IF EXISTS crm_pool_private;

DO $rollback_crm_pool_role$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'crm_pool_bff') THEN
    REVOKE ALL ON SCHEMA public FROM crm_pool_bff;
    REVOKE crm_pool_bff FROM authenticator;
    DROP ROLE crm_pool_bff;
  END IF;
END
$rollback_crm_pool_role$;

COMMIT;

NOTIFY pgrst, 'reload schema';
