-- 营销增长中心 · 隐私/分享迁移回退脚本（仅回退 sql/20261226_marketing_privacy_share.sql）
-- 范围：恢复旧版私有辅助函数（不含 visibility/owner_id/shared_* 列）、恢复全局作品唯一索引、删除新增列与索引。
--       不删除 marketing_private schema 或任何营销数据行；如需整库回退营销模块，请使用 deploy/marketing-rollback.sql。
-- 注意：若已出现不同归属人重复收藏同一作品（新唯一键允许），恢复旧全局唯一索引会失败；请先按需清理重复行后再执行。
-- 幂等：可重复执行；末尾 NOTIFY pgrst 重载 schema。

BEGIN;

-- 1. 先恢复旧版辅助函数（不再引用新列），再删除新增列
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
      'weight_label','count_history','created_by','created_by_name','created_at','updated_at'
    ]::text[]
    WHEN 'benchmarks' THEN ARRAY[
      'id','platform','account_name','account_id','url','followers','likes_total','followers_status','followers_label',
      'category','business_line','notes','source','last_checked_at','evidence_url','captured_by','captured_by_name',
      'captured_at','created_by','created_by_name','created_at','updated_at'
    ]::text[]
    WHEN 'templates' THEN ARRAY[
      'id','name','platform','format','business_line','status','structure','body_md','source_asset','updated_by',
      'updated_at','created_at'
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
      'body_md', '', 'source_asset', '', 'updated_by', '',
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

-- 2. 索引回退（先恢复旧全局唯一索引，再删新索引；重复收藏冲突时此处报错回滚，需人工清理）
DO $restore_index$
BEGIN
  IF to_regclass('marketing_private.marketing_topics') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_uidx
      ON marketing_private.marketing_topics (platform, platform_item_id) WHERE platform_item_id <> '';
    DROP INDEX IF EXISTS marketing_private.marketing_topics_platform_item_owner_uidx;
    DROP INDEX IF EXISTS marketing_private.marketing_topics_visibility_owner_idx;
  END IF;
END
$restore_index$;

-- 3. 删除新增列
ALTER TABLE marketing_private.marketing_topics
  DROP COLUMN IF EXISTS shared_at,
  DROP COLUMN IF EXISTS shared_by,
  DROP COLUMN IF EXISTS owner_id,
  DROP COLUMN IF EXISTS visibility;

ALTER TABLE marketing_private.marketing_templates
  DROP COLUMN IF EXISTS owner_id,
  DROP COLUMN IF EXISTS visibility;

COMMIT;

NOTIFY pgrst, 'reload schema';
