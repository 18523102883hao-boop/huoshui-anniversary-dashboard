-- 营销增长中心 · 隐私/分享迁移回退脚本（仅回退 sql/20261226_marketing_privacy_share.sql）
-- 范围：恢复旧版私有辅助函数（不含 visibility/owner_id/shared_* 列）、恢复全局作品唯一索引、删除新增列与索引。
--       不删除 marketing_private schema 或任何营销数据行；如需整库回退营销模块，请使用 deploy/marketing-rollback.sql。
-- 去重与隐私备份（M9/N2）：合法的跨归属人重复收藏不会被静默丢弃，私有/无主内容删除列前必须隔离：
--   1) 将全部私有/无主选题（含 legacy_unassigned 与私有重复行）完整隔离到私有表
--      marketing_private.marketing_topics_privacy_backup，将私有模板及关联私有选题的模板隔离到
--      marketing_private.marketing_templates_privacy_backup，并从活跃表移除（两表均 RLS 开启零 policy、撤销全部外部角色授权）；
--   2) 剩余团队选题的冲突重复行完整备份到 marketing_private.marketing_topics_privacy_rollback_backup，
--      并将模板/任务/点评对重复行的引用归并到保留行（备份表记录 kept_topic_id 供人工追溯/恢复）；
--   3) 仅在主表按 (platform, platform_item_id) 保留一条（优先团队可见、最早创建、id 最小）后恢复旧全局唯一索引，再删除新增列。
-- 正向迁移 sql/20261226_marketing_privacy_share.sql 重跑时自动从隐私备份表无损恢复全部被隔离记录并清理已还原行。
-- 备份表用于保留隐私与无损追溯，不随增量回滚删除；整库回退请使用 deploy/marketing-rollback.sql。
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

-- 2. 删除原子分享/拆解保存 RPC（增量能力，回退后不再存在）
DROP FUNCTION IF EXISTS public.marketing_topic_share(text, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.marketing_save_breakdown(text, text, jsonb, jsonb);
DROP FUNCTION IF EXISTS marketing_private.strip_reference_annotation(text, text);
DROP FUNCTION IF EXISTS marketing_private.strip_reference_annotation_names(text, text[]);

-- 3. 隐私隔离与重复收藏归并（全程单事务）
--    N2：删列前将全部私有/无主选题（含 legacy_unassigned 与私有重复行）及私有/关联私有选题的模板完整隔离到私有备份表，
--        并从活跃表移除；旧版 RPC 对经理返回 0 条私有/无主内容。正向迁移会从上述备份表无损恢复。
DO $quarantine_duplicates$
DECLARE
  v_has_visibility boolean;
  v_cols text;
  v_dup record;
  v_backup_exists boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'marketing_private' AND table_name = 'marketing_topics' AND column_name = 'visibility'
  ) INTO v_has_visibility;
  IF NOT v_has_visibility THEN
    RETURN;
  END IF;
  IF to_regclass('marketing_private.marketing_topics') IS NULL THEN
    RETURN;
  END IF;

  -- 3.1 私有隔离备份表：RLS 开启零 policy + 撤销全部外部角色；保留完整原始列（含 owner_id/visibility/shared_*）
  CREATE TABLE IF NOT EXISTS marketing_private.marketing_topics_privacy_backup (
    LIKE marketing_private.marketing_topics INCLUDING DEFAULTS,
    backup_seq bigserial PRIMARY KEY,
    backed_up_at timestamptz NOT NULL DEFAULT now(),
    backup_reason text NOT NULL DEFAULT 'private_or_unassigned_topic',
    kept_topic_id text NOT NULL DEFAULT ''
  );
  ALTER TABLE marketing_private.marketing_topics_privacy_backup ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE marketing_private.marketing_topics_privacy_backup FROM PUBLIC, anon, authenticated, service_role, marketing_bff;
  CREATE INDEX IF NOT EXISTS marketing_topics_privacy_backup_id_idx
    ON marketing_private.marketing_topics_privacy_backup (id);

  CREATE TABLE IF NOT EXISTS marketing_private.marketing_templates_privacy_backup (
    LIKE marketing_private.marketing_templates INCLUDING DEFAULTS,
    backup_seq bigserial PRIMARY KEY,
    backed_up_at timestamptz NOT NULL DEFAULT now(),
    backup_reason text NOT NULL DEFAULT 'private_template',
    kept_topic_id text NOT NULL DEFAULT ''
  );
  ALTER TABLE marketing_private.marketing_templates_privacy_backup ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE marketing_private.marketing_templates_privacy_backup FROM PUBLIC, anon, authenticated, service_role, marketing_bff;
  CREATE INDEX IF NOT EXISTS marketing_templates_privacy_backup_id_idx
    ON marketing_private.marketing_templates_privacy_backup (id);

  -- 3.2 私有/无主选题（含 legacy_unassigned 与私有重复行）完整备份后从活跃表移除
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'marketing_private' AND table_name = 'marketing_topics';
  EXECUTE format($sql$
    INSERT INTO marketing_private.marketing_topics_privacy_backup (%s, backup_reason)
    SELECT %s, %L FROM marketing_private.marketing_topics t
    WHERE (t.visibility = 'private' OR btrim(t.owner_id) IN ('', 'legacy_unassigned'))
      AND NOT EXISTS (
        SELECT 1 FROM marketing_private.marketing_topics_privacy_backup b WHERE b.id = t.id
      )
  $sql$, v_cols, v_cols, 'private_or_unassigned_topic');

  -- 3.3 私有模板与关联私有/无主选题的模板完整备份后从活跃表移除（旧 RPC 不再返回其正文/结构）
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'marketing_private' AND table_name = 'marketing_templates';
  EXECUTE format($sql$
    INSERT INTO marketing_private.marketing_templates_privacy_backup (%s, backup_reason)
    SELECT %s, %L FROM marketing_private.marketing_templates t
    WHERE (
      t.visibility = 'private'
      OR t.source_asset IN (
        SELECT 'topic:' || tp.id FROM marketing_private.marketing_topics tp
        WHERE tp.visibility = 'private' OR btrim(tp.owner_id) IN ('', 'legacy_unassigned')
      )
    )
      AND NOT EXISTS (
        SELECT 1 FROM marketing_private.marketing_templates_privacy_backup b WHERE b.id = t.id
      )
  $sql$, v_cols, v_cols, 'private_template');

  DELETE FROM marketing_private.marketing_templates t
  WHERE t.visibility = 'private'
     OR t.source_asset IN (
       SELECT 'topic:' || tp.id FROM marketing_private.marketing_topics tp
       WHERE tp.visibility = 'private' OR btrim(tp.owner_id) IN ('', 'legacy_unassigned')
     );
  DELETE FROM marketing_private.marketing_topics t
  WHERE t.visibility = 'private' OR btrim(t.owner_id) IN ('', 'legacy_unassigned');

  -- 3.4 剩余团队选题的跨归属人重复行仍备份到追溯表并归并引用（保留 3.2 私有行已独立隔离）
  CREATE TABLE IF NOT EXISTS marketing_private.marketing_topics_privacy_rollback_backup (
    LIKE marketing_private.marketing_topics INCLUDING DEFAULTS,
    backup_seq bigserial PRIMARY KEY,
    backed_up_at timestamptz NOT NULL DEFAULT now(),
    backup_reason text NOT NULL DEFAULT 'duplicate_platform_item_across_owners',
    kept_topic_id text NOT NULL DEFAULT ''
  );
  ALTER TABLE marketing_private.marketing_topics_privacy_rollback_backup ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE marketing_private.marketing_topics_privacy_rollback_backup FROM PUBLIC, anon, authenticated, service_role, marketing_bff;
  CREATE INDEX IF NOT EXISTS marketing_topics_rollback_backup_kept_idx
    ON marketing_private.marketing_topics_privacy_rollback_backup (kept_topic_id, id);

  CREATE TEMP TABLE _marketing_topic_dups ON COMMIT DROP AS
  SELECT id, platform, platform_item_id, kept_id
  FROM (
    SELECT id, platform, platform_item_id,
      first_value(id) OVER (
        PARTITION BY platform, platform_item_id
        ORDER BY (CASE WHEN visibility = 'team' THEN 0 ELSE 1 END), created_at ASC NULLS LAST, id ASC
      ) AS kept_id,
      row_number() OVER (
        PARTITION BY platform, platform_item_id
        ORDER BY (CASE WHEN visibility = 'team' THEN 0 ELSE 1 END), created_at ASC NULLS LAST, id ASC
      ) AS rn
    FROM marketing_private.marketing_topics
    WHERE platform_item_id <> ''
  ) ranked
  WHERE rn > 1;

  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'marketing_private' AND table_name = 'marketing_topics';

  FOR v_dup IN SELECT id, kept_id FROM _marketing_topic_dups ORDER BY id LOOP
    -- 备份完整原始行（含 owner_id/visibility/notes 等隐私字段；备份表仅数据库所有者可访问）
    EXECUTE format(
      'INSERT INTO marketing_private.marketing_topics_privacy_rollback_backup (%s, backup_reason, kept_topic_id)
       SELECT %s, %L, $2 FROM marketing_private.marketing_topics WHERE id = $1
         AND NOT EXISTS (
           SELECT 1 FROM marketing_private.marketing_topics_privacy_rollback_backup b
           WHERE b.id = $1 AND b.kept_topic_id = $2 AND b.backup_reason = %L
         )',
      v_cols, v_cols, 'duplicate_platform_item_across_owners', 'duplicate_platform_item_across_owners'
    ) USING v_dup.id, v_dup.kept_id;
    -- 归并引用到保留行，避免模板/任务/点评悬挂在已隔离行上
    UPDATE marketing_private.marketing_templates
      SET source_asset = 'topic:' || v_dup.kept_id
      WHERE source_asset = 'topic:' || v_dup.id;
    UPDATE marketing_private.marketing_tasks
      SET topic_id = v_dup.kept_id
      WHERE topic_id = v_dup.id;
    UPDATE marketing_private.marketing_comments
      SET target_id = v_dup.kept_id
      WHERE target_type = 'topic' AND target_id = v_dup.id;
  END LOOP;

  DELETE FROM marketing_private.marketing_topics t
  USING _marketing_topic_dups d
  WHERE t.id = d.id;

  -- 3.5 删列前强断言：活跃表不再含任何私有/无主选题或私有模板
  IF EXISTS (
    SELECT 1 FROM marketing_private.marketing_topics
    WHERE visibility = 'private' OR btrim(owner_id) IN ('', 'legacy_unassigned')
  ) THEN
    RAISE EXCEPTION '回滚隔离后活跃选题仍含私有/无主内容';
  END IF;
  IF EXISTS (SELECT 1 FROM marketing_private.marketing_templates WHERE visibility = 'private') THEN
    RAISE EXCEPTION '回滚隔离后活跃模板仍含私有内容';
  END IF;

  -- 备份表/临时表结构已就绪提示（仅 owner 可见）
  SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'marketing_private' AND c.relname = 'marketing_topics_privacy_rollback_backup') INTO v_backup_exists;
END
$quarantine_duplicates$;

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

-- 4. 删除新增列（backup 表保留隐私列与原始数据）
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
