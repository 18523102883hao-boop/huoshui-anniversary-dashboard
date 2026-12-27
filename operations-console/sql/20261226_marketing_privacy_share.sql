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

-- 5. 去重键改为按归属人；N2：先撤旧全局唯一索引，再从回滚隔离备份表无损恢复被隔离的私有选题与私有模板，最后建新唯一索引
DROP INDEX IF EXISTS marketing_private.marketing_topics_platform_item_uidx;

DO $restore_privacy_backups$
DECLARE
  v_cols text;
BEGIN
  IF to_regclass('marketing_private.marketing_topics_privacy_backup') IS NOT NULL THEN
    REVOKE ALL ON TABLE marketing_private.marketing_topics_privacy_backup FROM PUBLIC, anon, authenticated, service_role, marketing_bff;
    SELECT string_agg(quote_ident(a.column_name), ', ' ORDER BY a.ordinal_position)
      INTO v_cols
      FROM information_schema.columns a
      WHERE a.table_schema = 'marketing_private' AND a.table_name = 'marketing_topics' AND a.column_name <> 'seq'
        AND EXISTS (
          SELECT 1 FROM information_schema.columns b
          WHERE b.table_schema = 'marketing_private' AND b.table_name = 'marketing_topics_privacy_backup'
            AND b.column_name = a.column_name
        );
    IF v_cols IS NOT NULL THEN
      -- 已恢复到活跃表的同主键备份行清理
      DELETE FROM marketing_private.marketing_topics_privacy_backup b
        WHERE EXISTS (SELECT 1 FROM marketing_private.marketing_topics t WHERE t.id = b.id);
      -- R3-02：每次按当前活跃表重新评估冲突标记（幂等，不丢失历史备份）
      UPDATE marketing_private.marketing_topics_privacy_backup b
        SET backup_reason = 'private_or_unassigned_topic', kept_topic_id = ''
        WHERE b.backup_reason IN ('restore_conflict_kept_active', 'restore_conflict_superseded_backup');
      -- 业务唯一键 (platform, platform_item_id, owner_id) 与活跃行冲突：保留活跃行（回滚期重新收藏），旧备份行标记留存不硬插
      UPDATE marketing_private.marketing_topics_privacy_backup b
        SET backup_reason = 'restore_conflict_kept_active', kept_topic_id = c.kept_id
        FROM (
          SELECT b2.backup_seq,
                 (SELECT t2.id FROM marketing_private.marketing_topics t2
                   WHERE t2.platform = b2.platform
                     AND t2.platform_item_id = b2.platform_item_id
                     AND t2.id <> b2.id
                     AND t2.owner_id = COALESCE(NULLIF(btrim(b2.owner_id), ''), NULLIF(btrim(b2.created_by), ''), NULLIF(btrim(b2.captured_by), ''), 'legacy_unassigned')
                   ORDER BY t2.created_at ASC NULLS LAST, t2.id ASC
                   LIMIT 1) AS kept_id
            FROM marketing_private.marketing_topics_privacy_backup b2
           WHERE b2.platform_item_id <> ''
        ) c
        WHERE b.backup_seq = c.backup_seq AND c.kept_id IS NOT NULL;
      -- 同一业务键仅存在于多条备份（多次回滚累积）时保留最新一条，其余归档留存，确保新唯一索引 100% 可建
      UPDATE marketing_private.marketing_topics_privacy_backup b
        SET backup_reason = 'restore_conflict_superseded_backup', kept_topic_id = p.winner_id
        FROM (
          SELECT backup_seq,
                 FIRST_VALUE(id) OVER (PARTITION BY platform, platform_item_id, owner_key ORDER BY backup_seq DESC, id ASC) AS winner_id,
                 ROW_NUMBER() OVER (PARTITION BY platform, platform_item_id, owner_key ORDER BY backup_seq DESC, id ASC) AS rn
          FROM (
            SELECT b2.backup_seq, b2.id, b2.platform, b2.platform_item_id,
                   COALESCE(NULLIF(btrim(b2.owner_id), ''), NULLIF(btrim(b2.created_by), ''), NULLIF(btrim(b2.captured_by), ''), 'legacy_unassigned') AS owner_key
              FROM marketing_private.marketing_topics_privacy_backup b2
             WHERE b2.platform_item_id <> ''
               AND b2.backup_reason = 'private_or_unassigned_topic'
               AND NOT EXISTS (
                 SELECT 1 FROM marketing_private.marketing_topics t2
                  WHERE t2.platform = b2.platform AND t2.platform_item_id = b2.platform_item_id
                    AND t2.id <> b2.id
                    AND t2.owner_id = COALESCE(NULLIF(btrim(b2.owner_id), ''), NULLIF(btrim(b2.created_by), ''), NULLIF(btrim(b2.captured_by), ''), 'legacy_unassigned')
               )
          ) ranked
        ) p
        WHERE b.backup_seq = p.backup_seq AND p.rn > 1;
      -- 与旧备份冲突后保留的活跃行：未主动分享时必须保持 private，零隐私回退
      UPDATE marketing_private.marketing_topics t
        SET visibility = 'private'
        WHERE t.shared_at IS NULL AND t.visibility <> 'private'
          AND t.id IN (
            SELECT b.kept_topic_id FROM marketing_private.marketing_topics_privacy_backup b
             WHERE b.backup_reason = 'restore_conflict_kept_active' AND b.kept_topic_id <> ''
          );
      EXECUTE format(
        'INSERT INTO marketing_private.marketing_topics (%s)
         SELECT DISTINCT ON (b.id) %s
         FROM marketing_private.marketing_topics_privacy_backup b
         WHERE NOT EXISTS (SELECT 1 FROM marketing_private.marketing_topics t WHERE t.id = b.id)
           AND b.backup_reason NOT IN (''restore_conflict_kept_active'', ''restore_conflict_superseded_backup'')
         ORDER BY b.id, b.backup_seq
         ON CONFLICT (id) DO NOTHING',
        v_cols, v_cols
      );
      DELETE FROM marketing_private.marketing_topics_privacy_backup b
        WHERE EXISTS (SELECT 1 FROM marketing_private.marketing_topics t WHERE t.id = b.id);
    END IF;
  END IF;

  IF to_regclass('marketing_private.marketing_templates_privacy_backup') IS NOT NULL THEN
    REVOKE ALL ON TABLE marketing_private.marketing_templates_privacy_backup FROM PUBLIC, anon, authenticated, service_role, marketing_bff;
    SELECT string_agg(quote_ident(a.column_name), ', ' ORDER BY a.ordinal_position)
      INTO v_cols
      FROM information_schema.columns a
      WHERE a.table_schema = 'marketing_private' AND a.table_name = 'marketing_templates' AND a.column_name <> 'seq'
        AND EXISTS (
          SELECT 1 FROM information_schema.columns b
          WHERE b.table_schema = 'marketing_private' AND b.table_name = 'marketing_templates_privacy_backup'
            AND b.column_name = a.column_name
        );
    IF v_cols IS NOT NULL THEN
      DELETE FROM marketing_private.marketing_templates_privacy_backup b
        WHERE EXISTS (SELECT 1 FROM marketing_private.marketing_templates t WHERE t.id = b.id);
      UPDATE marketing_private.marketing_templates_privacy_backup b
        SET backup_reason = 'private_template', kept_topic_id = ''
        WHERE b.backup_reason = 'restore_conflict_archived_template';
      -- R3-02 / R4-01 / R5-02：仅当模板 source_asset 指向备份中真实发生业务键冲突的选题（restore_conflict_kept_active 或
      -- 多次回滚后备份间冲突的 restore_conflict_superseded_backup）且该选题未能恢复活跃时，才标记归档留存并记录可追溯的活跃选题 id；
      -- 无冲突私有模板（含 source_asset 为空、自定义文本或指向不存在选题）一律恢复活跃。
      IF to_regclass('marketing_private.marketing_topics_privacy_backup') IS NOT NULL THEN
        UPDATE marketing_private.marketing_templates_privacy_backup b
          SET backup_reason = 'restore_conflict_archived_template',
              kept_topic_id = COALESCE((
                SELECT k.kept_topic_id FROM marketing_private.marketing_topics_privacy_backup k
                 WHERE k.id = substr(b.source_asset, 7)
                   AND k.backup_reason IN ('restore_conflict_kept_active', 'restore_conflict_superseded_backup')
                   AND k.kept_topic_id <> ''
                 ORDER BY k.backup_seq DESC LIMIT 1), '')
          WHERE left(b.source_asset, 6) = 'topic:' AND length(b.source_asset) > 6
            AND NOT EXISTS (SELECT 1 FROM marketing_private.marketing_topics t WHERE t.id = substr(b.source_asset, 7))
            AND EXISTS (
              SELECT 1 FROM marketing_private.marketing_topics_privacy_backup k
               WHERE k.id = substr(b.source_asset, 7)
                 AND k.backup_reason IN ('restore_conflict_kept_active', 'restore_conflict_superseded_backup')
            );
      END IF;
      EXECUTE format(
        'INSERT INTO marketing_private.marketing_templates (%s)
         SELECT DISTINCT ON (b.id) %s
         FROM marketing_private.marketing_templates_privacy_backup b
         WHERE NOT EXISTS (SELECT 1 FROM marketing_private.marketing_templates t WHERE t.id = b.id)
           AND b.backup_reason <> ''restore_conflict_archived_template''
         ORDER BY b.id, b.backup_seq
         ON CONFLICT (id) DO NOTHING',
        v_cols, v_cols
      );
      DELETE FROM marketing_private.marketing_templates_privacy_backup b
        WHERE EXISTS (SELECT 1 FROM marketing_private.marketing_templates t WHERE t.id = b.id);
    END IF;
  END IF;
END
$restore_privacy_backups$;

CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_owner_uidx
  ON marketing_private.marketing_topics (platform, platform_item_id, owner_id) WHERE platform_item_id <> '';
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

-- 6.0.5 R7-01 / R8-01 / R8-02 / R9-01：参考模板标题标注完整剥离（精确匹配候选标题 + 历史未知标题兜底），仅内部调用
-- R8-02 / R9-01：候选标题同时覆盖 meta 记录标题与参考模板当前数据库标题，各自尝试原始形式（多行/LF/CRLF）、
--        ASCII 空白归一化形式（b9421b5）与完整 ECMAScript Unicode 空白归一化形式（13708b8 及历史生成器，
--        显式 Unicode 码点字符类而非 locale-dependent \s），去重后按从长到短匹配；命中即仅删除标注行。
CREATE OR REPLACE FUNCTION marketing_private.strip_reference_annotation_names(p_body text, p_names text[])
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_body text := coalesce(p_body, '');
  v_raw text;
  v_candidate text;
  v_candidates text[] := ARRAY[]::text[];
  v_name_regex text;
  v_pattern text;
  v_lines text[];
  v_kept text[] := ARRAY[]::text[];
  v_count integer;
  v_index integer;
  v_line text;
  v_trimmed text;
  v_skipping boolean := false;
BEGIN
  IF p_body IS NULL OR p_body = '' THEN
    RETURN p_body;
  END IF;
  IF p_names IS NOT NULL THEN
    FOREACH v_raw IN ARRAY p_names LOOP
      v_candidate := btrim(coalesce(v_raw, ''), E' \t\r\n\f\v');
      IF v_candidate <> '' THEN
        v_candidates := array_append(v_candidates, v_candidate);
      END IF;
      v_candidate := btrim(regexp_replace(coalesce(v_raw, ''), E'[ \t\r\n\f\v]+', ' ', 'g'), E' \t\r\n\f\v');
      IF v_candidate <> '' THEN
        v_candidates := array_append(v_candidates, v_candidate);
      END IF;
      -- R9-01：显式 Unicode 码点字符类折叠完整 ECMAScript Unicode 空白（U+00A0/U+1680/U+2000–U+200A/U+2028/U+2029/U+202F/U+205F/U+3000/U+FEFF + ASCII）
      v_candidate := pg_catalog.btrim(pg_catalog.regexp_replace(v_raw, E'[ \t\r\n\f\v\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+', ' ', 'g'), ' ');
      IF v_candidate <> '' THEN
        v_candidates := array_append(v_candidates, v_candidate);
      END IF;
    END LOOP;
  END IF;
  SELECT coalesce(array_agg(c ORDER BY length(c) DESC, c), ARRAY[]::text[])
    INTO v_candidates
    FROM (SELECT DISTINCT u AS c FROM unnest(v_candidates) AS u) AS d;
  FOREACH v_candidate IN ARRAY v_candidates LOOP
    SELECT array_to_string(ARRAY(
      SELECT regexp_replace(part, '([][(){}.^$*+?|\\])', '\\\1', 'g')
        FROM unnest(regexp_split_to_array(v_candidate, E'\r\n|\r|\n')) WITH ORDINALITY AS t(part, ord)
       ORDER BY ord
    ), E'(\\r\\n|\\r|\\n)') INTO v_name_regex;
    v_pattern := '(?n)^(?:[ \t]*>[ \t]*)*(?:[-*+][ \t]+)?参考模板[：:][ \t]*'
      || v_name_regex
      || '(?=[ \t]*(?:$|\r|\n|[｜|·•—–,，;；:：/（(【\[!！?？。.\-]))[^\r\n]*(\r\n|\r|\n|$)';
    v_body := regexp_replace(v_body, v_pattern, '', 'g');
  END LOOP;
  v_lines := string_to_array(v_body, E'\n');
  v_count := coalesce(array_length(v_lines, 1), 0);
  FOR v_index IN 1 .. v_count LOOP
    v_line := v_lines[v_index];
    -- R8-01：CRLF 行先剥离行尾 \r 再判空行/边界，确保 \r\n\r\n 空行与 \n\n 行为一致并立即终止跳过状态
    -- R9-01：btrim 字符集对齐完整 ECMAScript Unicode 空白符集（btrim 按字符集匹配，逐码点枚举 U+2000–U+200A），与 JS 兜底行为一致
    v_trimmed := btrim(coalesce(rtrim(v_line, E'\r'), ''), E' \t\r\n\f\v\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF');
    IF v_skipping THEN
      IF v_trimmed <> ''
         AND v_trimmed !~ '^#{1,6}([[:space:]]|$)'
         AND v_trimmed !~ '^([-*+]|[0-9]+[.)])[[:space:]]'
         AND v_trimmed !~ '^(-{3,}|\*{3,}|_{3,}|={3,})$'
         AND v_trimmed !~ '^(```|~~~)'
         AND left(v_trimmed, 1) <> '|'
         AND left(v_trimmed, 1) <> '>'
         AND v_trimmed !~ '^(?:>[ \t]*)*(?:[-*+][ \t]+)?参考模板[：:]'
      THEN
        CONTINUE;
      END IF;
      v_skipping := false;
    END IF;
    IF v_trimmed ~ '^(?:>[ \t]*)*(?:[-*+][ \t]+)?参考模板[：:]' THEN
      v_skipping := true;
      CONTINUE;
    END IF;
    v_kept := array_append(v_kept, v_line);
  END LOOP;
  RETURN array_to_string(v_kept, E'\n');
END
$fn$;

REVOKE ALL ON FUNCTION marketing_private.strip_reference_annotation_names(text, text[])
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;

CREATE OR REPLACE FUNCTION marketing_private.strip_reference_annotation(p_body text, p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT marketing_private.strip_reference_annotation_names(p_body, ARRAY[p_name]);
$fn$;

REVOKE ALL ON FUNCTION marketing_private.strip_reference_annotation(text, text)
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;

-- 6.1 原子分享/收回 RPC（M13）：在同一事务内更新选题可见性并同步关联 AI 拆解模板可见性
-- R5-01：同步改为 team 的关联模板若仍指向私有/不可见参考模板，落库前剥离 structure.meta 参考字段与 body_md 标题标注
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
  v_tpl marketing_private.marketing_templates%ROWTYPE;
  v_next_visibility text;
  v_next_owner text;
  v_next_updated timestamptz;
  v_structure jsonb;
  v_meta jsonb;
  v_body_md text;
  v_ref_id text;
  v_ref_name text;
  v_ref_db_name text := '';
  v_ref_valid boolean;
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
    FOR v_tpl IN
      SELECT t.* FROM marketing_private.marketing_templates t
       WHERE t.source_asset = 'topic:' || v_topic_id
       ORDER BY t.id
       FOR UPDATE
    LOOP
      v_next_visibility := CASE WHEN p_template_patch->>'visibility' IN ('private', 'team') THEN p_template_patch->>'visibility' ELSE v_tpl.visibility END;
      v_next_owner := COALESCE(NULLIF(btrim(v_tpl.owner_id), ''), NULLIF(btrim(coalesce(p_template_patch->>'owner_id', '')), ''), v_tpl.owner_id);
      v_next_updated := COALESCE((p_template_patch->>'updated_at')::timestamptz, v_tpl.updated_at);
      v_structure := v_tpl.structure;
      v_body_md := v_tpl.body_md;
      IF v_next_visibility = 'team' THEN
        v_meta := CASE WHEN jsonb_typeof(v_structure) = 'object' AND jsonb_typeof(v_structure->'meta') = 'object' THEN v_structure->'meta' ELSE '{}'::jsonb END;
        v_ref_id := btrim(coalesce(v_meta->>'referenceTemplateId', ''));
        v_ref_name := btrim(coalesce(v_meta->>'referenceTemplateName', ''), E' \t\r\n\f\v');
        IF v_ref_id <> '' OR v_ref_name <> '' THEN
          v_ref_valid := false;
          IF v_ref_id <> '' THEN
            SELECT true INTO v_ref_valid
              FROM marketing_private.marketing_templates r
             WHERE r.id = v_ref_id
               AND (r.visibility = 'team' OR (r.source_asset = 'topic:' || v_topic_id AND v_topic->>'visibility' = 'team'))
               AND (
                 left(coalesce(r.source_asset, ''), 6) <> 'topic:'
                 OR EXISTS (
                   SELECT 1 FROM marketing_private.marketing_topics lt
                    WHERE lt.id = substr(r.source_asset, 7)
                      AND (lt.visibility = 'team' OR (lt.id = v_topic_id AND v_topic->>'visibility' = 'team'))
                 )
               )
             LIMIT 1;
            v_ref_valid := COALESCE(v_ref_valid, false);
          END IF;
          IF NOT v_ref_valid THEN
            IF jsonb_typeof(v_structure) <> 'object' THEN
              v_structure := '{}'::jsonb;
            END IF;
            IF v_ref_id <> '' THEN
              SELECT r.name INTO v_ref_db_name
                FROM marketing_private.marketing_templates r
               WHERE r.id = v_ref_id;
            END IF;
            v_structure := jsonb_set(v_structure, '{meta}', v_meta - 'referenceTemplateId' - 'referenceTemplateName');
            v_body_md := marketing_private.strip_reference_annotation_names(
              COALESCE(v_body_md, ''),
              ARRAY[v_ref_name, COALESCE(v_ref_db_name, '')]
            );
          END IF;
        END IF;
      END IF;
      UPDATE marketing_private.marketing_templates
         SET visibility = v_next_visibility,
             owner_id = v_next_owner,
             updated_at = v_next_updated,
             structure = v_structure,
             body_md = v_body_md
       WHERE id = v_tpl.id;
    END LOOP;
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

-- 6.2 N11：AI 拆解模板写入与选题撤回原子鉴权（先 FOR UPDATE 锁选题，再按最新 visibility/owner 授权与落库）
-- R5-03：同一事务锁内复核 structure.meta.referenceTemplateId 对应参考模板及关联选题仍为 team；已撤回私有则剥离参考元数据与正文标题标注
CREATE OR REPLACE FUNCTION public.marketing_save_breakdown(
  p_topic_id text, p_template_id text, p_template_doc jsonb, p_actor jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_topic_id text := btrim(coalesce(p_topic_id, ''));
  v_template_id text := btrim(coalesce(p_template_id, ''));
  v_doc jsonb := coalesce(p_template_doc, '{}'::jsonb);
  v_actor jsonb := coalesce(p_actor, '{}'::jsonb);
  v_actor_id text := btrim(coalesce(v_actor->>'id', ''));
  v_actor_role text := lower(btrim(coalesce(v_actor->>'role', '')));
  v_actor_dept text := btrim(coalesce(v_actor->>'department', ''));
  v_is_admin boolean := coalesce((v_actor->>'isAdmin')::boolean, false);
  v_is_manager boolean := coalesce((v_actor->>'isManager')::boolean, false);
  v_topic marketing_private.marketing_topics%ROWTYPE;
  v_existing marketing_private.marketing_templates%ROWTYPE;
  v_topic_owner text;
  v_final_owner text;
  v_final_visibility text;
  v_created boolean := false;
  v_allowed boolean := false;
  v_structure jsonb;
  v_body_md text;
  v_meta jsonb;
  v_ref_id text;
  v_ref_name text;
  v_ref_db_name text := '';
  v_ref_asset text;
  v_ref_visibility text;
  v_ref_topic_visibility text;
  v_ref_ok boolean := false;
  v_now timestamptz := coalesce(nullif(btrim(coalesce(v_doc->>'updated_at', '')), '')::timestamptz, now());
BEGIN
  IF v_topic_id = '' OR v_template_id = '' OR v_actor_id = '' OR jsonb_typeof(v_doc) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_INPUT' USING ERRCODE = '22023';
  END IF;
  -- 与分享/收回事务同一行锁：选题被撤回为私有时，写模板必须看到最新 visibility 与归属人
  SELECT * INTO v_topic FROM marketing_private.marketing_topics WHERE id = v_topic_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TOPIC_ACCESS_REVOKED' USING ERRCODE = 'P0001';
  END IF;
  v_topic_owner := coalesce(nullif(btrim(v_topic.owner_id), ''), nullif(btrim(v_topic.created_by), ''), nullif(btrim(v_topic.captured_by), ''), 'legacy_unassigned');
  IF v_is_admin OR v_actor_role = 'admin' THEN
    v_allowed := true;
  ELSIF v_topic.visibility = 'private' THEN
    v_allowed := (v_topic_owner = v_actor_id);
  ELSIF v_actor_role = 'marketing' THEN
    v_allowed := true;
  ELSIF v_actor_role = 'manager' OR v_is_manager THEN
    v_allowed := v_topic.business_line IN ('general', v_actor_dept);
  ELSE
    v_allowed := false;
  END IF;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'TOPIC_ACCESS_REVOKED' USING ERRCODE = 'P0001';
  END IF;
  -- 同一选题的拆解写入按 topic 行锁串行化；R3-06：仅匹配该选题的 AI 拆解模板（source_asset=topic:<id> 且标题以 AI拆解· 开头），绝不覆盖手写模板
  SELECT * INTO v_existing FROM marketing_private.marketing_templates t
    WHERE t.source_asset = 'topic:' || v_topic_id
      AND left(t.name, 5) = 'AI拆解·'
    ORDER BY t.created_at ASC, t.id ASC LIMIT 1 FOR UPDATE;
  IF v_existing.id IS NULL THEN
    SELECT * INTO v_existing FROM marketing_private.marketing_templates t
      WHERE t.id = v_template_id
        AND t.source_asset = 'topic:' || v_topic_id
        AND left(t.name, 5) = 'AI拆解·'
      FOR UPDATE;
  END IF;
  IF v_existing.id IS NULL AND EXISTS (
    SELECT 1 FROM marketing_private.marketing_templates t WHERE t.id = v_template_id
  ) THEN
    -- 目标主键已被非 AI 手写模板占用时改用新主键，避免覆盖或主键冲突
    v_template_id := 'ml_ai_' || md5(v_topic_id || clock_timestamp()::text || v_template_id);
  END IF;
  IF v_topic.visibility = 'private' THEN
    v_final_visibility := 'private';
    v_final_owner := v_topic_owner;
  ELSE
    v_final_visibility := 'team';
    v_final_owner := coalesce(nullif(btrim(v_existing.owner_id), ''), nullif(v_topic_owner, ''), v_actor_id);
  END IF;
  v_structure := coalesce(v_doc->'structure', '{}'::jsonb);
  IF jsonb_typeof(v_structure) <> 'object' THEN
    v_structure := '{}'::jsonb;
  END IF;
  v_body_md := coalesce(v_doc->>'body_md', CASE WHEN v_existing.id IS NOT NULL THEN v_existing.body_md ELSE '' END, '');
  -- R5-03：团队可见写入边界复核参考模板本身及关联选题（source_asset='topic:<id>'）是否仍为 team；
  -- 若生成期间参考已被撤回私有，则在落库前彻底剥离参考元数据与 body_md 标题引用，返回行同样来自清洗后的写入结果。
  IF v_final_visibility = 'team' THEN
    v_meta := CASE WHEN jsonb_typeof(v_structure->'meta') = 'object' THEN v_structure->'meta' ELSE '{}'::jsonb END;
    v_ref_id := btrim(coalesce(v_meta->>'referenceTemplateId', ''));
    v_ref_name := btrim(coalesce(v_meta->>'referenceTemplateName', ''), E' \t\r\n\f\v');
    IF v_ref_id <> '' OR v_ref_name <> '' THEN
      v_ref_ok := false;
      IF v_ref_id <> '' THEN
        -- 与分享/收回事务保持一致的加锁顺序：先关联选题（FOR SHARE），再参考模板行（FOR SHARE），避免与撤回事务交叉死锁
        SELECT r.source_asset, r.name INTO v_ref_asset, v_ref_db_name FROM marketing_private.marketing_templates r WHERE r.id = v_ref_id;
        IF FOUND THEN
          IF left(coalesce(v_ref_asset, ''), 6) = 'topic:' THEN
            SELECT lt.visibility INTO v_ref_topic_visibility
              FROM marketing_private.marketing_topics lt
             WHERE lt.id = substr(v_ref_asset, 7)
             FOR SHARE;
            v_ref_ok := FOUND AND v_ref_topic_visibility = 'team';
          ELSE
            v_ref_ok := true;
          END IF;
          IF v_ref_ok THEN
            SELECT r.visibility, r.source_asset INTO v_ref_visibility, v_ref_asset
              FROM marketing_private.marketing_templates r
             WHERE r.id = v_ref_id
             FOR SHARE;
            IF NOT FOUND OR v_ref_visibility <> 'team' THEN
              v_ref_ok := false;
            ELSIF left(coalesce(v_ref_asset, ''), 6) = 'topic:' THEN
              SELECT lt.visibility INTO v_ref_topic_visibility
                FROM marketing_private.marketing_topics lt
               WHERE lt.id = substr(v_ref_asset, 7)
               FOR SHARE;
              v_ref_ok := FOUND AND v_ref_topic_visibility = 'team';
            END IF;
          END IF;
        END IF;
      END IF;
      IF NOT v_ref_ok THEN
        v_structure := jsonb_set(v_structure, '{meta}', v_meta - 'referenceTemplateId' - 'referenceTemplateName');
        v_body_md := marketing_private.strip_reference_annotation_names(
          v_body_md,
          ARRAY[v_ref_name, COALESCE(v_ref_db_name, '')]
        );
      END IF;
    END IF;
  END IF;
  IF v_existing.id IS NULL THEN
    INSERT INTO marketing_private.marketing_templates (
      id, name, platform, format, business_line, status, structure, body_md, source_asset,
      visibility, owner_id, updated_by, updated_at, created_at
    ) VALUES (
      v_template_id,
      left(coalesce(nullif(btrim(v_doc->>'name'), ''), 'AI拆解'), 120),
      coalesce(nullif(btrim(v_doc->>'platform'), ''), 'douyin'),
      coalesce(nullif(btrim(v_doc->>'format'), ''), '分镜'),
      coalesce(nullif(btrim(v_doc->>'business_line'), ''), 'general'),
      coalesce(nullif(btrim(v_doc->>'status'), ''), 'active'),
      v_structure,
      v_body_md,
      coalesce(nullif(btrim(v_doc->>'source_asset'), ''), 'topic:' || v_topic_id),
      v_final_visibility, v_final_owner,
      left(coalesce(nullif(btrim(v_doc->>'updated_by'), ''), v_actor_id), 80),
      v_now,
      coalesce(nullif(btrim(v_doc->>'created_at'), '')::timestamptz, v_now)
    ) RETURNING * INTO v_existing;
    v_created := true;
  ELSE
    UPDATE marketing_private.marketing_templates SET
      name = coalesce(nullif(btrim(v_doc->>'name'), ''), name),
      platform = coalesce(nullif(btrim(v_doc->>'platform'), ''), platform),
      format = coalesce(nullif(btrim(v_doc->>'format'), ''), format),
      business_line = coalesce(nullif(btrim(v_doc->>'business_line'), ''), business_line),
      status = coalesce(nullif(btrim(v_doc->>'status'), ''), status),
      structure = v_structure,
      body_md = v_body_md,
      source_asset = coalesce(nullif(btrim(v_doc->>'source_asset'), ''), source_asset),
      visibility = v_final_visibility,
      owner_id = v_final_owner,
      updated_by = left(coalesce(nullif(btrim(v_doc->>'updated_by'), ''), v_actor_id), 80),
      updated_at = v_now
    WHERE id = v_existing.id
    RETURNING * INTO v_existing;
  END IF;
  RETURN jsonb_build_object(
    'template', to_jsonb(v_existing) - 'seq',
    'topic', to_jsonb(v_topic) - 'seq',
    'created', v_created
  );
END
$fn$;

REVOKE ALL ON FUNCTION public.marketing_save_breakdown(text, text, jsonb, jsonb)
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;
GRANT EXECUTE ON FUNCTION public.marketing_save_breakdown(text, text, jsonb, jsonb) TO marketing_bff;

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
      AND p.proname IN ('resource_columns', 'resource_defaults', 'strip_reference_annotation', 'strip_reference_annotation_names')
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
  IF to_regprocedure('public.marketing_save_breakdown(text, text, jsonb, jsonb)') IS NULL THEN
    RAISE EXCEPTION '缺少原子 AI 拆解保存 RPC marketing_save_breakdown';
  END IF;
  IF has_function_privilege('anon', 'public.marketing_save_breakdown(text, text, jsonb, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.marketing_save_breakdown(text, text, jsonb, jsonb)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.marketing_save_breakdown(text, text, jsonb, jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('marketing_bff', 'public.marketing_save_breakdown(text, text, jsonb, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'marketing_save_breakdown 权限矩阵异常（仅 marketing_bff 可执行）';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'marketing_private'
      AND c.relname IN ('marketing_topics_privacy_backup', 'marketing_templates_privacy_backup', 'marketing_topics_privacy_rollback_backup')
      AND (c.relkind = 'r' AND NOT c.relrowsecurity)
  ) THEN
    RAISE EXCEPTION '营销隐私隔离备份表未启用 RLS';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'marketing_private'
      AND c.relname IN ('marketing_topics_privacy_backup', 'marketing_templates_privacy_backup', 'marketing_topics_privacy_rollback_backup')
      AND c.relkind = 'r' AND (
        has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT') OR
        has_table_privilege('service_role', c.oid, 'SELECT') OR has_table_privilege('marketing_bff', c.oid, 'SELECT') OR
        has_table_privilege('anon', c.oid, 'INSERT') OR has_table_privilege('authenticated', c.oid, 'INSERT') OR
        has_table_privilege('marketing_bff', c.oid, 'INSERT') OR has_table_privilege('marketing_bff', c.oid, 'UPDATE') OR
        has_table_privilege('marketing_bff', c.oid, 'DELETE')
      )
  ) THEN
    RAISE EXCEPTION '营销隐私隔离备份表存在越权授权';
  END IF;
END
$verify_marketing_privacy_share$;

COMMIT;

NOTIFY pgrst, 'reload schema';
