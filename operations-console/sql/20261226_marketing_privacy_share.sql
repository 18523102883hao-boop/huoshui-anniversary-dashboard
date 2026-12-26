-- 营销增长中心 · 抖音收藏私有化与主动分享迁移（模块 3，2026-12-26）
-- 适用基线：已执行 sql/20261223_marketing_pilot_schema.sql 的环境（含生产已有 8 类营销表）。
-- 变更内容：
--   1) marketing_topics 增加 visibility('private'|'team')、owner_id、shared_by、shared_at；
--   2) marketing_templates 增加 visibility('private'|'team')、owner_id（AI 拆解模板跟随关联选题）；
--   3) 旧收藏（source_type='collection' 且从未分享 shared_at IS NULL）统一回落为 private，归属人取 created_by/captured_by；
--      旧 AI 拆解模板（source_asset='topic:<id>' 且关联选题为 private）回落为 private 并继承归属人；
--   4) 同平台作品去重键由全局 (platform, platform_item_id) 调整为按归属人 (platform, platform_item_id, owner_id)，
--      避免两位同事收藏同一视频时后者被静默丢弃；空 platform_item_id 仍不参与唯一索引；
--   5) 同步替换私有辅助函数 resource_columns / resource_defaults 以纳入新列。
-- 安全口径：表 RLS 保持开启且零 policy；不向任何角色新增表权限；不改动任何 assessment_* 对象。
-- 幂等：可重复执行；末尾 NOTIFY pgrst 重载 schema 缓存。执行前请先备份（pg_dump -n marketing_private）。

BEGIN;

-- 1. 新列（幂等）
ALTER TABLE marketing_private.marketing_topics
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'team' CHECK (visibility IN ('private', 'team')),
  ADD COLUMN IF NOT EXISTS owner_id text NOT NULL DEFAULT '' CHECK (length(owner_id) <= 80),
  ADD COLUMN IF NOT EXISTS shared_by text NOT NULL DEFAULT '' CHECK (length(shared_by) <= 80),
  ADD COLUMN IF NOT EXISTS shared_at timestamptz;

ALTER TABLE marketing_private.marketing_templates
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'team' CHECK (visibility IN ('private', 'team')),
  ADD COLUMN IF NOT EXISTS owner_id text NOT NULL DEFAULT '' CHECK (length(owner_id) <= 80);

-- 2. 归属人回填（先补归属，再判定旧收藏私有）
UPDATE marketing_private.marketing_topics
SET owner_id = COALESCE(NULLIF(btrim(owner_id), ''), NULLIF(btrim(created_by), ''), NULLIF(btrim(captured_by), ''), 'legacy_unassigned')
WHERE btrim(owner_id) = '';

-- 3. 旧收藏默认私有：仅当从未主动分享（shared_at 为空）且当前仍为 team 时回落；重复执行不会覆盖已分享记录
UPDATE marketing_private.marketing_topics
SET visibility = 'private'
WHERE source_type = 'collection' AND visibility = 'team' AND shared_at IS NULL;

-- 4. AI 拆解模板归属与私有状态跟随关联选题
UPDATE marketing_private.marketing_templates t
SET owner_id = COALESCE(NULLIF(btrim(t.owner_id), ''), NULLIF(btrim(tp.owner_id), ''), 'legacy_unassigned')
FROM marketing_private.marketing_topics tp
WHERE t.source_asset = 'topic:' || tp.id AND btrim(t.owner_id) = '';

UPDATE marketing_private.marketing_templates t
SET visibility = 'private'
FROM marketing_private.marketing_topics tp
WHERE t.source_asset = 'topic:' || tp.id AND tp.visibility = 'private';

-- 5. 去重键改为按归属人（先建新索引再删旧索引，避免空窗）
CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_owner_uidx
  ON marketing_private.marketing_topics (platform, platform_item_id, owner_id) WHERE platform_item_id <> '';
DROP INDEX IF EXISTS marketing_private.marketing_topics_platform_item_uidx;
CREATE INDEX IF NOT EXISTS marketing_topics_visibility_owner_idx
  ON marketing_private.marketing_topics (visibility, owner_id, updated_at DESC);

-- 6. 更新私有辅助函数（列白名单 + 默认值），供 marketing_create/update/seed_if_empty 使用
CREATE OR REPLACE FUNCTION marketing_private.resource_columns(p_resource text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT CASE p_resource
    WHEN 'topics' THEN ARRAY[
      'id','title','source_type','source_url','platform','platform_item_id','author_name','author_fans','likes','collects',
      'comments_count','publish_date','captured_at','captured_by','captured_by_name','evidence_note','notes','fans_status',
      'low_fan_status','low_fan_verified','low_fan_label','low_fan_reasons','low_fan_ratio','is_preferred','is_zero_fans',
      'fans_value','likes_value','days_since_publish','business_line','status','scores','score_total','score_breakdown',
      'weight_label','count_history','visibility','owner_id','shared_by','shared_at',
      'created_by','created_by_name','created_at','updated_at'
    ]::text[]
    WHEN 'benchmarks' THEN ARRAY[
      'id','platform','account_name','account_id','url','followers','likes_total','followers_status','followers_label',
      'category','business_line','notes','source','last_checked_at','evidence_url','captured_by','captured_by_name',
      'captured_at','created_by','created_by_name','created_at','updated_at'
    ]::text[]
    WHEN 'templates' THEN ARRAY[
      'id','name','platform','format','business_line','status','structure','body_md','source_asset',
      'visibility','owner_id','updated_by','updated_at','created_at'
    ]::text[]
    WHEN 'tasks' THEN ARRAY[
      'id','title','detail','status','visibility','due_date','department','topic_id','template_id','channel_code',
      'assignee_user_id','source_type','source_title','submit_note','evidence','submitted_by','submitted_by_name',
      'submitted_at','review_note','reviewed_by','reviewed_by_name','reviewed_at','closed_at','created_by',
      'created_by_name','created_at','updated_at'
    ]::text[]
    WHEN 'comments' THEN ARRAY[
      'id','target_type','target_id','author_id','author_name','author_role','department','body','created_at'
    ]::text[]
    WHEN 'channels' THEN ARRAY[
      'code','campaign','platform','department','active','task_id','notes','created_by','created_by_name','created_at','updated_at'
    ]::text[]
    WHEN 'knowledge' THEN ARRAY[
      'id','category','title','content','source','business_line','status','updated_by','updated_at','created_at'
    ]::text[]
    WHEN 'hotspots' THEN ARRAY[
      'id','title','platform','rank','url','keyword','captured_at','source','created_at'
    ]::text[]
    ELSE NULL
  END;
$fn$;

CREATE OR REPLACE FUNCTION marketing_private.resource_defaults(p_resource text)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $fn$
  SELECT CASE p_resource
    WHEN 'topics' THEN jsonb_build_object(
      'source_type', 'manual', 'source_url', '', 'platform', 'douyin', 'platform_item_id', '', 'author_name', '',
      'author_fans', NULL, 'likes', NULL, 'collects', NULL, 'comments_count', NULL, 'publish_date', '',
      'captured_at', marketing_private.iso_ts(now()), 'captured_by', '', 'captured_by_name', '', 'evidence_note', '', 'notes', '',
      'fans_status', 'missing', 'low_fan_status', 'pending_verify', 'low_fan_verified', false,
      'low_fan_label', '优秀内容候选·粉丝待核', 'low_fan_reasons', '[]'::jsonb, 'low_fan_ratio', NULL,
      'is_preferred', false, 'is_zero_fans', false, 'fans_value', NULL, 'likes_value', NULL, 'days_since_publish', NULL,
      'business_line', 'general', 'status', 'idea', 'scores', NULL, 'score_total', 0, 'score_breakdown', NULL,
      'weight_label', '圆桌权重·待与原ICE口径对齐', 'count_history', '[]'::jsonb,
      'visibility', 'team', 'owner_id', '', 'shared_by', '', 'shared_at', NULL,
      'created_by', '', 'created_by_name', '', 'created_at', marketing_private.iso_ts(now()), 'updated_at', marketing_private.iso_ts(now())
    )
    WHEN 'benchmarks' THEN jsonb_build_object(
      'platform', 'douyin', 'account_id', '', 'followers', NULL, 'likes_total', NULL, 'followers_status', 'missing',
      'followers_label', '粉丝待核', 'category', '', 'business_line', 'general', 'notes', '', 'source', 'manual',
      'last_checked_at', marketing_private.iso_ts(now()), 'evidence_url', '', 'captured_by', '', 'captured_by_name', '',
      'captured_at', marketing_private.iso_ts(now()), 'created_by', '', 'created_by_name', '',
      'created_at', marketing_private.iso_ts(now()), 'updated_at', marketing_private.iso_ts(now())
    )
    WHEN 'templates' THEN jsonb_build_object(
      'platform', 'douyin', 'format', '口播', 'business_line', 'general', 'status', 'active', 'structure', '{}'::jsonb,
      'body_md', '', 'source_asset', '', 'visibility', 'team', 'owner_id', '', 'updated_by', '',
      'updated_at', marketing_private.iso_ts(now()), 'created_at', marketing_private.iso_ts(now())
    )
    WHEN 'tasks' THEN jsonb_build_object(
      'detail', '', 'status', 'draft', 'visibility', 'team', 'due_date', NULL, 'department', 'general',
      'topic_id', '', 'template_id', '', 'channel_code', '', 'assignee_user_id', '', 'source_type', 'marketing',
      'source_title', '', 'submit_note', '', 'evidence', '', 'submitted_by', NULL, 'submitted_by_name', '', 'submitted_at', NULL,
      'review_note', '', 'reviewed_by', NULL, 'reviewed_by_name', '', 'reviewed_at', NULL, 'closed_at', NULL,
      'created_by', '', 'created_by_name', '', 'created_at', marketing_private.iso_ts(now()), 'updated_at', marketing_private.iso_ts(now())
    )
    WHEN 'comments' THEN jsonb_build_object(
      'author_name', '', 'department', 'general', 'created_at', marketing_private.iso_ts(now())
    )
    WHEN 'channels' THEN jsonb_build_object(
      'campaign', '', 'platform', 'douyin', 'department', 'general', 'active', true, 'task_id', '', 'notes', '',
      'created_by', '', 'created_by_name', '', 'created_at', marketing_private.iso_ts(now()), 'updated_at', marketing_private.iso_ts(now())
    )
    WHEN 'knowledge' THEN jsonb_build_object(
      'source', '', 'business_line', 'general', 'status', 'active', 'updated_by', '',
      'updated_at', marketing_private.iso_ts(now()), 'created_at', marketing_private.iso_ts(now())
    )
    WHEN 'hotspots' THEN jsonb_build_object(
      'platform', 'douyin', 'rank', NULL, 'url', '', 'keyword', '', 'captured_at', marketing_private.iso_ts(now()),
      'source', 'manual', 'created_at', marketing_private.iso_ts(now())
    )
    ELSE NULL
  END;
$fn$;

REVOKE ALL ON FUNCTION
  marketing_private.resource_columns(text),
  marketing_private.resource_defaults(text)
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;

-- 6.1 原子分享/收回 RPC（M13）：在同一事务内更新选题可见性并同步关联 AI 拆解模板可见性
CREATE OR REPLACE FUNCTION public.marketing_topic_share(p_topic_id text, p_topic_patch jsonb, p_template_patch jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_topic_id text := btrim(coalesce(p_topic_id, ''));
  v_topic jsonb;
  v_templates jsonb := '[]'::jsonb;
BEGIN
  IF v_topic_id = '' THEN
    RAISE EXCEPTION '营销选题编号无效' USING ERRCODE = '22023';
  END IF;
  IF p_topic_patch IS NULL OR jsonb_typeof(p_topic_patch) <> 'object' THEN
    RAISE EXCEPTION '营销分享参数无效' USING ERRCODE = '22023';
  END IF;
  v_topic := public.marketing_update('topics', v_topic_id, p_topic_patch - '_capture_guard');
  IF v_topic IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_template_patch IS NOT NULL AND jsonb_typeof(p_template_patch) = 'object' THEN
    UPDATE marketing_private.marketing_templates t
    SET visibility = CASE WHEN p_template_patch->>'visibility' IN ('private', 'team') THEN p_template_patch->>'visibility' ELSE t.visibility END,
        owner_id = COALESCE(NULLIF(btrim(t.owner_id), ''), NULLIF(btrim(coalesce(p_template_patch->>'owner_id', '')), ''), t.owner_id),
        updated_at = COALESCE((p_template_patch->>'updated_at')::timestamptz, t.updated_at)
    WHERE t.source_asset = 'topic:' || v_topic_id;
    SELECT coalesce(jsonb_agg(to_jsonb(t) - 'seq' ORDER BY t.id), '[]'::jsonb)
    INTO v_templates
    FROM marketing_private.marketing_templates t
    WHERE t.source_asset = 'topic:' || v_topic_id;
  END IF;
  RETURN jsonb_build_object('topic', v_topic, 'templates', v_templates);
END
$fn$;

REVOKE ALL ON FUNCTION public.marketing_topic_share(text, jsonb, jsonb)
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;
GRANT EXECUTE ON FUNCTION public.marketing_topic_share(text, jsonb, jsonb) TO marketing_bff;

-- 7. 迁移自检：新列/约束/索引存在，权限矩阵不回归（异常则回滚）
DO $verify_marketing_privacy_share$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'marketing_private' AND table_name = 'marketing_topics' AND column_name = 'visibility')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'marketing_private' AND table_name = 'marketing_topics' AND column_name = 'owner_id')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'marketing_private' AND table_name = 'marketing_topics' AND column_name = 'shared_at')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'marketing_private' AND table_name = 'marketing_templates' AND column_name = 'visibility') THEN
    RAISE EXCEPTION '营销隐私迁移缺少新列';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'marketing_private' AND indexname = 'marketing_topics_platform_item_owner_uidx') THEN
    RAISE EXCEPTION '缺少按归属人唯一的作品去重索引';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'marketing_private' AND indexname = 'marketing_topics_platform_item_uidx') THEN
    RAISE EXCEPTION '旧全局作品唯一索引仍存在';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'marketing_private' AND c.relkind = 'r' AND NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION '营销表 RLS 被关闭';
  END IF;
  IF has_schema_privilege('anon', 'marketing_private', 'USAGE')
     OR has_schema_privilege('authenticated', 'marketing_private', 'USAGE')
     OR has_schema_privilege('service_role', 'marketing_private', 'USAGE')
     OR has_schema_privilege('marketing_bff', 'marketing_private', 'USAGE') THEN
    RAISE EXCEPTION 'marketing_private schema 不应向非所有者开放 USAGE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'marketing_private'
      AND p.proname IN ('resource_columns', 'resource_defaults')
      AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
        OR has_function_privilege('service_role', p.oid, 'EXECUTE') OR has_function_privilege('marketing_bff', p.oid, 'EXECUTE'))
  ) THEN
    RAISE EXCEPTION '营销私有辅助函数不应可被外部角色执行';
  END IF;
  IF to_regprocedure('public.marketing_topic_share(text, jsonb, jsonb)') IS NULL THEN
    RAISE EXCEPTION '缺少原子分享/收回 RPC marketing_topic_share';
  END IF;
  IF has_function_privilege('anon', 'public.marketing_topic_share(text, jsonb, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.marketing_topic_share(text, jsonb, jsonb)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.marketing_topic_share(text, jsonb, jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('marketing_bff', 'public.marketing_topic_share(text, jsonb, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'marketing_topic_share 权限矩阵异常（仅 marketing_bff 可执行）';
  END IF;
END
$verify_marketing_privacy_share$;

COMMIT;

NOTIFY pgrst, 'reload schema';
