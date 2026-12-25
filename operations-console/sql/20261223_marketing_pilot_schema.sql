-- 营销增长中心（S7）持久化迁移草案 —— 未执行！仅供上线前评审/备份后由 DBA 在维护窗口执行。
--
-- 定位：把 P1 首版进程内 marketing-store 的 8 类表 + 热点预留表落到 Supabase/Postgres，
--       并通过最小权限 RPC 供经营 BFF（operations-console）读写；经营仓线上库与生产配置不得由本仓库自动修改。
--
-- 命名隔离：
--   - 表与私有辅助函数全部位于独立 schema `marketing_private`（不进入 public，不使用 assessment_* 前缀，
--     不触碰既有 assessment_private / assessment_* 表、RPC、角色与授权）；
--   - 对外 RPC 位于 public，统一 `marketing_*` 前缀；专用角色 `marketing_bff`（NOLOGIN NOINHERIT），
--     仅授予 9 个 `marketing_*` RPC 的 EXECUTE，不授予任何表/Schema 权限；
--   - 默认 deny：全部 marketing_private 表启用 RLS 且零 policy；REVOKE PUBLIC/anon/authenticated/service_role/marketing_bff；
--     匿名与登录用户既不能直读/直写表，也不能执行 RPC。
--
-- 服务端强制口径（BFF 为第一道；本迁移 CHECK/唯一索引为第二道保险）：
--   - 缺粉丝/约数粉丝永不判低粉：CHECK low_fan_verified = false OR (fans_status='verified' AND low_fan_status='low_fan_verified')；
--   - 计数可追溯：填写 any count 时 source_url 必填；captured_by / captured_at 由 BFF 按登录身份注入；
--   - 同平台作品去重：(platform, platform_item_id) 部分唯一索引；
--   - 宣传任务状态机：pending_review 必须带 2–500 字成果说明与凭据；source_type 固定 marketing；
--   - 证据/导出/行级切片：行级切片（admin/marketing 全量、manager 本部门+general）仍由 BFF 服务端执行。
--
-- 隔离实测：PGLITE_MODULE=<本地 @electric-sql/pglite 入口> node test/marketing-db.mjs
-- 回滚脚本：deploy/marketing-rollback.sql（先备份数据！）

BEGIN;

DO $precheck$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticator') THEN
    RAISE EXCEPTION '缺少 Supabase 标准角色（anon/authenticated/service_role/authenticator），请在目标库确认后再执行';
  END IF;
END
$precheck$;

-- 0. 独立 schema 与专用最小权限角色
CREATE SCHEMA IF NOT EXISTS marketing_private;
REVOKE ALL ON SCHEMA marketing_private FROM PUBLIC, anon, authenticated, service_role;

DO $marketing_roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'marketing_bff') THEN
    CREATE ROLE marketing_bff NOLOGIN NOINHERIT;
  END IF;
END
$marketing_roles$;

ALTER ROLE marketing_bff NOLOGIN NOINHERIT;
GRANT marketing_bff TO authenticator;
GRANT USAGE ON SCHEMA public TO marketing_bff;

-- 1. 选题库
CREATE TABLE IF NOT EXISTS marketing_private.marketing_topics (
  id text PRIMARY KEY,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  source_type text NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual','hotspot','collection','benchmark','customer_question')),
  source_url text NOT NULL DEFAULT '' CHECK (length(source_url) <= 500),
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao','other')),
  platform_item_id text NOT NULL DEFAULT '' CHECK (length(platform_item_id) <= 120),
  author_name text NOT NULL DEFAULT '' CHECK (length(author_name) <= 80),
  author_fans jsonb,
  likes jsonb,
  collects jsonb,
  comments_count jsonb,
  publish_date text NOT NULL DEFAULT '',
  captured_at timestamptz NOT NULL DEFAULT now(),
  captured_by text NOT NULL CHECK (length(captured_by) <= 80),
  captured_by_name text NOT NULL DEFAULT '' CHECK (length(captured_by_name) <= 80),
  evidence_note text NOT NULL DEFAULT '' CHECK (length(evidence_note) <= 500),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  fans_status text NOT NULL DEFAULT 'missing' CHECK (fans_status IN ('verified','pending_verify','missing')),
  low_fan_status text NOT NULL DEFAULT 'pending_verify' CHECK (low_fan_status IN ('low_fan_verified','pending_verify','not_qualified')),
  low_fan_verified boolean NOT NULL DEFAULT false,
  low_fan_label text NOT NULL DEFAULT '优秀内容候选·粉丝待核' CHECK (length(low_fan_label) <= 60),
  low_fan_reasons jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(low_fan_reasons) = 'array'),
  low_fan_ratio numeric(18,4),
  is_preferred boolean NOT NULL DEFAULT false,
  is_zero_fans boolean NOT NULL DEFAULT false,
  fans_value numeric(14,0),
  likes_value numeric(14,0),
  days_since_publish integer,
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  status text NOT NULL DEFAULT 'idea' CHECK (status IN ('idea','selected','scripting','reviewing','publishing','published','archived')),
  scores jsonb,
  score_total numeric(6,2) NOT NULL DEFAULT 0 CHECK (score_total >= 0 AND score_total <= 100),
  score_breakdown jsonb,
  weight_label text NOT NULL DEFAULT '圆桌权重·待与原ICE口径对齐' CHECK (length(weight_label) <= 80),
  count_history jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(count_history) = 'array' AND jsonb_array_length(count_history) <= 20),
  created_by text NOT NULL DEFAULT '' CHECK (length(created_by) <= 80),
  created_by_name text NOT NULL DEFAULT '' CHECK (length(created_by_name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  -- 硬门禁双保险：未核实粉丝数绝不允许出现 low_fan_verified = true
  CONSTRAINT marketing_topics_low_fan_requires_verified_fans CHECK (
    low_fan_verified = false OR (fans_status = 'verified' AND low_fan_status = 'low_fan_verified')
  ),
  CONSTRAINT marketing_topics_counts_require_source CHECK (
    (author_fans IS NULL AND likes IS NULL AND collects IS NULL AND comments_count IS NULL) OR length(btrim(source_url)) > 0
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_uidx
  ON marketing_private.marketing_topics (platform, platform_item_id) WHERE platform_item_id <> '';
CREATE INDEX IF NOT EXISTS marketing_topics_business_line_idx ON marketing_private.marketing_topics (business_line, updated_at DESC);

-- 2. 对标账号
CREATE TABLE IF NOT EXISTS marketing_private.marketing_benchmarks (
  id text PRIMARY KEY,
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao','other')),
  account_name text NOT NULL CHECK (length(btrim(account_name)) BETWEEN 1 AND 80),
  account_id text NOT NULL DEFAULT '' CHECK (length(account_id) <= 120),
  url text NOT NULL CHECK (length(url) <= 500),
  followers jsonb,
  likes_total jsonb,
  followers_status text NOT NULL DEFAULT 'missing' CHECK (followers_status IN ('verified','pending_verify','missing')),
  followers_label text NOT NULL DEFAULT '粉丝待核' CHECK (length(followers_label) <= 40),
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 60),
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','official_cli','meabot','redfox')),
  last_checked_at timestamptz NOT NULL DEFAULT now(),
  evidence_url text NOT NULL DEFAULT '' CHECK (length(evidence_url) <= 500),
  captured_by text NOT NULL DEFAULT '' CHECK (length(captured_by) <= 80),
  captured_by_name text NOT NULL DEFAULT '' CHECK (length(captured_by_name) <= 80),
  captured_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL DEFAULT '' CHECK (length(created_by) <= 80),
  created_by_name text NOT NULL DEFAULT '' CHECK (length(created_by_name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT marketing_benchmarks_followers_status_label CHECK (
    (followers_status = 'verified') OR followers_label <> '粉丝已核实'
  )
);
CREATE INDEX IF NOT EXISTS marketing_benchmarks_business_line_idx ON marketing_private.marketing_benchmarks (business_line, updated_at DESC);

-- 3. 内容模板
CREATE TABLE IF NOT EXISTS marketing_private.marketing_templates (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao')),
  format text NOT NULL DEFAULT '口播' CHECK (format IN ('口播','分镜','图文','朋友圈')),
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','archived')),
  structure jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(structure) = 'object'),
  body_md text NOT NULL DEFAULT '' CHECK (length(body_md) <= 8000),
  source_asset text NOT NULL DEFAULT '' CHECK (length(source_asset) <= 200),
  updated_by text NOT NULL DEFAULT '' CHECK (length(updated_by) <= 80),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX IF NOT EXISTS marketing_templates_business_line_idx ON marketing_private.marketing_templates (business_line, updated_at DESC);

-- 4. 宣传任务（独立营销集合；状态机/校验与任务盯办一致，不写既有 assessment_private.tasks）
CREATE TABLE IF NOT EXISTS marketing_private.marketing_tasks (
  id uuid PRIMARY KEY,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 1000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','open','pending_review','done','canceled','discarded')),
  visibility text NOT NULL DEFAULT 'team' CHECK (visibility IN ('team','director_only')),
  due_date date,
  department text NOT NULL DEFAULT 'general' CHECK (department IN ('huiji','yongxun','general')),
  topic_id text NOT NULL DEFAULT '' CHECK (length(topic_id) <= 80),
  template_id text NOT NULL DEFAULT '' CHECK (length(template_id) <= 80),
  channel_code text NOT NULL DEFAULT '' CHECK (length(channel_code) <= 24),
  assignee_user_id text NOT NULL DEFAULT '' CHECK (length(assignee_user_id) <= 80),
  source_type text NOT NULL DEFAULT 'marketing' CHECK (source_type = 'marketing'),
  source_title text NOT NULL DEFAULT '' CHECK (length(source_title) <= 200),
  submit_note text NOT NULL DEFAULT '' CHECK (length(submit_note) <= 500),
  evidence text NOT NULL DEFAULT '' CHECK (length(evidence) <= 500),
  submitted_by text,
  submitted_by_name text NOT NULL DEFAULT '' CHECK (length(submitted_by_name) <= 80),
  submitted_at timestamptz,
  review_note text NOT NULL DEFAULT '' CHECK (length(review_note) <= 500),
  reviewed_by text,
  reviewed_by_name text NOT NULL DEFAULT '' CHECK (length(reviewed_by_name) <= 80),
  reviewed_at timestamptz,
  closed_at timestamptz,
  created_by text NOT NULL DEFAULT '' CHECK (length(created_by) <= 80),
  created_by_name text NOT NULL DEFAULT '' CHECK (length(created_by_name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT marketing_tasks_pending_review_requires_proof CHECK (
    status <> 'pending_review' OR (length(btrim(submit_note)) BETWEEN 2 AND 500 AND length(btrim(evidence)) BETWEEN 2 AND 500)
  )
);
CREATE INDEX IF NOT EXISTS marketing_tasks_department_idx ON marketing_private.marketing_tasks (department, status, updated_at DESC);

-- 5. 点评
CREATE TABLE IF NOT EXISTS marketing_private.marketing_comments (
  id text PRIMARY KEY,
  target_type text NOT NULL CHECK (target_type IN ('topic','task','template','benchmark')),
  target_id text NOT NULL CHECK (length(btrim(target_id)) BETWEEN 1 AND 80),
  author_id text NOT NULL CHECK (length(btrim(author_id)) BETWEEN 1 AND 80),
  author_name text NOT NULL DEFAULT '' CHECK (length(author_name) <= 80),
  author_role text NOT NULL CHECK (author_role IN ('admin','manager','marketing')),
  department text NOT NULL DEFAULT 'general' CHECK (department IN ('huiji','yongxun','general')),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX IF NOT EXISTS marketing_comments_target_idx ON marketing_private.marketing_comments (target_type, target_id, created_at);

-- 6. 渠道码
CREATE TABLE IF NOT EXISTS marketing_private.marketing_channels (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,23}$'),
  campaign text NOT NULL DEFAULT '' CHECK (length(campaign) <= 80),
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao','other')),
  department text NOT NULL DEFAULT 'general' CHECK (department IN ('huiji','yongxun','general')),
  active boolean NOT NULL DEFAULT true,
  task_id text NOT NULL DEFAULT '' CHECK (length(task_id) <= 80),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 500),
  created_by text NOT NULL DEFAULT '' CHECK (length(created_by) <= 80),
  created_by_name text NOT NULL DEFAULT '' CHECK (length(created_by_name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY
);

-- 7. 业务知识
CREATE TABLE IF NOT EXISTS marketing_private.marketing_knowledge (
  id text PRIMARY KEY,
  category text NOT NULL CHECK (category IN ('产品','课程','价格','水质','师资','常见问题','合规词','四赛道')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  content text NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 5000),
  source text NOT NULL DEFAULT '' CHECK (length(source) <= 200),
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','archived')),
  updated_by text NOT NULL DEFAULT '' CHECK (length(updated_by) <= 80),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY
);

-- 8. 评分/阈值配置（单行）
CREATE TABLE IF NOT EXISTS marketing_private.marketing_scoring_config (
  id integer PRIMARY KEY CHECK (id = 1),
  thresholds jsonb NOT NULL DEFAULT '{"fansMax":10000,"fansPreferredMax":3000,"likesMin":500,"withinDays":30}'::jsonb,
  weights jsonb NOT NULL DEFAULT '{"replicability":25,"businessRelevance":25,"leadValue":20,"contentPerformance":15,"productionEase":10,"timeliness":5}'::jsonb,
  weight_label text NOT NULL DEFAULT '圆桌权重·待与原ICE口径对齐' CHECK (length(weight_label) <= 80),
  dimensions jsonb NOT NULL DEFAULT '[{"key":"replicability","label":"普通员工可复制性","weight":25},{"key":"businessRelevance","label":"28度业务关联度","weight":25},{"key":"leadValue","label":"潜在获客价值","weight":20},{"key":"contentPerformance","label":"内容表现","weight":15},{"key":"productionEase","label":"制作便利性","weight":10},{"key":"timeliness","label":"时效性","weight":5}]'::jsonb CHECK (jsonb_typeof(dimensions) = 'array'),
  updated_by text NOT NULL DEFAULT 'seed' CHECK (length(updated_by) <= 80),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketing_scoring_config_shapes CHECK (
    jsonb_typeof(thresholds) = 'object' AND jsonb_typeof(weights) = 'object' AND
    coalesce((weights->>'replicability')::numeric, -1000) + coalesce((weights->>'businessRelevance')::numeric, -1000) +
    coalesce((weights->>'leadValue')::numeric, -1000) + coalesce((weights->>'contentPerformance')::numeric, -1000) +
    coalesce((weights->>'productionEase')::numeric, -1000) + coalesce((weights->>'timeliness')::numeric, -1000)
      BETWEEN 99.99 AND 100.01
  )
);
INSERT INTO marketing_private.marketing_scoring_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 9. 热点（可选预留，首版仅手工）
CREATE TABLE IF NOT EXISTS marketing_private.marketing_hotspots (
  id text PRIMARY KEY,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao','other')),
  rank integer CHECK (rank IS NULL OR rank >= 0),
  url text NOT NULL DEFAULT '' CHECK (length(url) <= 500),
  keyword text NOT NULL DEFAULT '' CHECK (length(keyword) <= 80),
  captured_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','trendradar')),
  created_at timestamptz NOT NULL DEFAULT now(),
  seq bigint GENERATED ALWAYS AS IDENTITY
);

-- 10. 内部元数据（首灌种子标记；不经任何 RPC 暴露）
CREATE TABLE IF NOT EXISTS marketing_private.marketing_meta (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 默认 deny：所有表启用 RLS 且不创建任何 policy；对 PUBLIC/anon/authenticated/service_role/marketing_bff 收回全部表权限
ALTER TABLE marketing_private.marketing_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_benchmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_knowledge ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_scoring_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_hotspots ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_private.marketing_meta ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  marketing_private.marketing_topics, marketing_private.marketing_benchmarks, marketing_private.marketing_templates,
  marketing_private.marketing_tasks, marketing_private.marketing_comments, marketing_private.marketing_channels,
  marketing_private.marketing_knowledge, marketing_private.marketing_scoring_config, marketing_private.marketing_hotspots,
  marketing_private.marketing_meta
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;

-- 11. 私有辅助函数（仅由 SECURITY DEFINER RPC 内部调用；不授予任何外部角色 EXECUTE）
CREATE OR REPLACE FUNCTION marketing_private.iso_ts(p_ts timestamptz)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT to_char(p_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
$fn$;

CREATE OR REPLACE FUNCTION marketing_private.resource_table(p_resource text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT CASE p_resource
    WHEN 'topics' THEN 'marketing_topics'
    WHEN 'benchmarks' THEN 'marketing_benchmarks'
    WHEN 'templates' THEN 'marketing_templates'
    WHEN 'tasks' THEN 'marketing_tasks'
    WHEN 'comments' THEN 'marketing_comments'
    WHEN 'channels' THEN 'marketing_channels'
    WHEN 'knowledge' THEN 'marketing_knowledge'
    WHEN 'hotspots' THEN 'marketing_hotspots'
    ELSE NULL
  END;
$fn$;

CREATE OR REPLACE FUNCTION marketing_private.resource_pk(p_resource text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT CASE p_resource WHEN 'channels' THEN 'code' ELSE 'id' END;
$fn$;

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
  marketing_private.iso_ts(timestamptz),
  marketing_private.resource_table(text),
  marketing_private.resource_pk(text),
  marketing_private.resource_columns(text),
  marketing_private.resource_defaults(text)
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;

-- 12. 对外最小权限 RPC（均 SECURITY DEFINER + 固定 search_path；仅 marketing_bff 可执行）

-- 12.1 列表（按插入顺序 seq；输出剔除内部列 seq）
CREATE OR REPLACE FUNCTION public.marketing_list(p_resource text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_resource text := lower(btrim(coalesce(p_resource, '')));
  v_table text := marketing_private.resource_table(v_resource);
  v_rows jsonb;
BEGIN
  IF v_table IS NULL THEN
    RAISE EXCEPTION '不支持的营销资源' USING ERRCODE = '22023';
  END IF;
  EXECUTE format(
    'SELECT coalesce(jsonb_agg(to_jsonb(t) - ''seq'' ORDER BY t.seq), ''[]''::jsonb) FROM marketing_private.%I t',
    v_table
  ) INTO v_rows;
  RETURN v_rows;
END
$fn$;

-- 12.2 按主键读取（topics/... 用 id；channels 用大写 code；tasks 的 uuid 以文本比较）
CREATE OR REPLACE FUNCTION public.marketing_get(p_resource text, p_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_resource text := lower(btrim(coalesce(p_resource, '')));
  v_table text := marketing_private.resource_table(v_resource);
  v_pk text;
  v_key text;
  v_row jsonb;
BEGIN
  IF v_table IS NULL THEN
    RAISE EXCEPTION '不支持的营销资源' USING ERRCODE = '22023';
  END IF;
  v_pk := marketing_private.resource_pk(v_resource);
  v_key := CASE WHEN v_resource = 'channels' THEN upper(btrim(coalesce(p_id, ''))) ELSE btrim(coalesce(p_id, '')) END;
  IF v_key = '' THEN
    RETURN NULL;
  END IF;
  EXECUTE format('SELECT to_jsonb(t) - ''seq'' FROM marketing_private.%I t WHERE t.%I::text = $1', v_table, v_pk)
    INTO v_row USING v_key;
  RETURN v_row;
END
$fn$;

-- 12.3 同平台作品去重查询（platform + platform_item_id）
CREATE OR REPLACE FUNCTION public.marketing_find_topic(p_platform text, p_item_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_platform text := lower(btrim(coalesce(p_platform, '')));
  v_item text := coalesce(p_item_id, '');
  v_row jsonb;
BEGIN
  IF v_item = '' OR v_platform = '' THEN
    RETURN NULL;
  END IF;
  SELECT to_jsonb(t) - 'seq' INTO v_row
  FROM marketing_private.marketing_topics t
  WHERE t.platform = v_platform AND t.platform_item_id = v_item
  ORDER BY t.seq
  LIMIT 1;
  RETURN v_row;
END
$fn$;

-- 12.4 新建（白名单列；jsonb_populate_record 自动忽略未知键；唯一/CHECK 约束失败按 SQLSTATE 返回）
CREATE OR REPLACE FUNCTION public.marketing_create(p_resource text, p_doc jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_resource text := lower(btrim(coalesce(p_resource, '')));
  v_table text := marketing_private.resource_table(v_resource);
  v_cols text[];
  v_col_sql text;
  v_doc jsonb;
  v_row jsonb;
BEGIN
  IF v_table IS NULL THEN
    RAISE EXCEPTION '不支持的营销资源' USING ERRCODE = '22023';
  END IF;
  IF p_doc IS NULL OR jsonb_typeof(p_doc) <> 'object' THEN
    RAISE EXCEPTION '营销数据格式无效' USING ERRCODE = '22023';
  END IF;
  -- 列默认值兜底：仅补 p_doc 缺失的键；p_doc 显式给出的 null 会覆盖默认值
  v_doc := marketing_private.resource_defaults(v_resource) || p_doc;
  v_cols := marketing_private.resource_columns(v_resource);
  SELECT string_agg(quote_ident(c), ', ') INTO v_col_sql FROM unnest(v_cols) AS c;
  EXECUTE format(
    'INSERT INTO marketing_private.%I AS t (%s) SELECT %s FROM jsonb_populate_record(NULL::marketing_private.%I, $1) RETURNING to_jsonb(t) - ''seq''',
    v_table, v_col_sql, v_col_sql, v_table
  ) INTO v_row USING v_doc;
  RETURN v_row;
END
$fn$;

-- 12.5 局部更新（仅更新 patch 中出现的列；id/code 不可改；不存在返回 NULL）
CREATE OR REPLACE FUNCTION public.marketing_update(p_resource text, p_id text, p_patch jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_resource text := lower(btrim(coalesce(p_resource, '')));
  v_table text := marketing_private.resource_table(v_resource);
  v_pk text;
  v_cols text[];
  v_set text;
  v_key text;
  v_row jsonb;
  v_guard jsonb;
BEGIN
  IF v_table IS NULL THEN
    RAISE EXCEPTION '不支持的营销资源' USING ERRCODE = '22023';
  END IF;
  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION '营销更新数据格式无效' USING ERRCODE = '22023';
  END IF;
  v_guard := p_patch -> '_capture_guard';
  IF v_guard IS NOT NULL AND (v_resource <> 'topics' OR jsonb_typeof(v_guard) <> 'object') THEN
    RAISE EXCEPTION '营销更新保护条件无效' USING ERRCODE = '22023';
  END IF;
  v_pk := marketing_private.resource_pk(v_resource);
  v_key := CASE WHEN v_resource = 'channels' THEN upper(btrim(coalesce(p_id, ''))) ELSE btrim(coalesce(p_id, '')) END;
  IF v_key = '' THEN
    RETURN NULL;
  END IF;
  v_cols := marketing_private.resource_columns(v_resource);
  SELECT string_agg(quote_ident(c), ', ') INTO v_set FROM unnest(v_cols) AS c WHERE c <> v_pk AND c <> 'seq';
  EXECUTE format(
    'UPDATE marketing_private.%I t SET (%s) = (SELECT %s FROM jsonb_populate_record(t, $1)) WHERE t.%I::text = $2 AND ($3 IS NULL OR (
      to_jsonb(t) @> ($3 - ''updated_at'' - ''count_history'')
      AND to_jsonb(t)->''count_history'' = $3->''count_history''
      AND (to_jsonb(t)->>''updated_at'')::timestamptz = ($3->>''updated_at'')::timestamptz
    )) RETURNING to_jsonb(t) - ''seq''',
    v_table, v_set, v_set, v_pk
  ) INTO v_row USING p_patch - '_capture_guard', v_key, v_guard;
  RETURN v_row;
END
$fn$;

-- 12.6 删除（当前 HTTP API 未开放删除；保留存储接口一致性，仅 marketing_bff 可调用）
CREATE OR REPLACE FUNCTION public.marketing_delete(p_resource text, p_id text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_resource text := lower(btrim(coalesce(p_resource, '')));
  v_table text := marketing_private.resource_table(v_resource);
  v_pk text;
  v_key text;
  v_count integer;
BEGIN
  IF v_table IS NULL THEN
    RAISE EXCEPTION '不支持的营销资源' USING ERRCODE = '22023';
  END IF;
  v_pk := marketing_private.resource_pk(v_resource);
  v_key := CASE WHEN v_resource = 'channels' THEN upper(btrim(coalesce(p_id, ''))) ELSE btrim(coalesce(p_id, '')) END;
  IF v_key = '' THEN
    RETURN false;
  END IF;
  EXECUTE format('DELETE FROM marketing_private.%I t WHERE t.%I::text = $1', v_table, v_pk) USING v_key;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END
$fn$;

-- 12.7 评分配置读取（camelCase 与 BFF/前端一致）
CREATE OR REPLACE FUNCTION public.marketing_get_scoring_config()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_row jsonb;
BEGIN
  SELECT jsonb_build_object(
    'thresholds', c.thresholds,
    'weights', c.weights,
    'weightLabel', c.weight_label,
    'dimensions', c.dimensions,
    'updatedAt', marketing_private.iso_ts(c.updated_at),
    'updatedBy', c.updated_by
  ) INTO v_row
  FROM marketing_private.marketing_scoring_config c
  WHERE c.id = 1;
  IF v_row IS NULL THEN
    RETURN jsonb_build_object(
      'thresholds', '{"fansMax":10000,"fansPreferredMax":3000,"likesMin":500,"withinDays":30}'::jsonb,
      'weights', '{"replicability":25,"businessRelevance":25,"leadValue":20,"contentPerformance":15,"productionEase":10,"timeliness":5}'::jsonb,
      'weightLabel', '圆桌权重·待与原ICE口径对齐',
      'dimensions', '[{"key":"replicability","label":"普通员工可复制性","weight":25},{"key":"businessRelevance","label":"28度业务关联度","weight":25},{"key":"leadValue","label":"潜在获客价值","weight":20},{"key":"contentPerformance","label":"内容表现","weight":15},{"key":"productionEase","label":"制作便利性","weight":10},{"key":"timeliness","label":"时效性","weight":5}]'::jsonb,
      'updatedAt', marketing_private.iso_ts(now()),
      'updatedBy', 'seed'
    );
  END IF;
  RETURN v_row;
END
$fn$;

-- 12.8 评分配置写入（仅总监经 BFF 校验后调用；权重合计=100 由 CHECK 兜底）
CREATE OR REPLACE FUNCTION public.marketing_set_scoring_config(p_config jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_config jsonb := p_config;
  v_updated_at timestamptz;
BEGIN
  IF v_config IS NULL OR jsonb_typeof(v_config) <> 'object' THEN
    RAISE EXCEPTION '评分配置格式无效' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_config->'thresholds') <> 'object' OR jsonb_typeof(v_config->'weights') <> 'object' THEN
    RAISE EXCEPTION '评分阈值或权重格式无效' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_updated_at := coalesce(nullif(btrim(coalesce(v_config->>'updatedAt', '')), '')::timestamptz, now());
  EXCEPTION WHEN others THEN
    v_updated_at := now();
  END;
  INSERT INTO marketing_private.marketing_scoring_config AS c (
    id, thresholds, weights, weight_label, dimensions, updated_by, updated_at
  ) VALUES (
    1,
    v_config->'thresholds',
    v_config->'weights',
    coalesce(nullif(btrim(coalesce(v_config->>'weightLabel', '')), ''), '圆桌权重·待与原ICE口径对齐'),
    CASE WHEN jsonb_typeof(v_config->'dimensions') = 'array' AND jsonb_array_length(v_config->'dimensions') > 0
      THEN v_config->'dimensions'
      ELSE coalesce((SELECT c.dimensions FROM marketing_private.marketing_scoring_config c WHERE c.id = 1), '[]'::jsonb)
    END,
    coalesce(nullif(btrim(coalesce(v_config->>'updatedBy', '')), ''), 'admin'),
    v_updated_at
  )
  ON CONFLICT (id) DO UPDATE SET
    thresholds = excluded.thresholds,
    weights = excluded.weights,
    weight_label = excluded.weight_label,
    dimensions = excluded.dimensions,
    updated_by = excluded.updated_by,
    updated_at = excluded.updated_at;
  RETURN public.marketing_get_scoring_config();
END
$fn$;

-- 12.9 首灌种子（仅当库完全为空且未标记时写入；事务内 advisory lock 防并发双灌；重启不覆盖）
CREATE OR REPLACE FUNCTION public.marketing_seed_if_empty(p_seed jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_resource text;
  v_table text;
  v_cols text[];
  v_col_sql text;
  v_resources text[] := ARRAY['topics','benchmarks','templates','tasks','comments','channels','knowledge','hotspots'];
BEGIN
  IF p_seed IS NULL OR jsonb_typeof(p_seed) <> 'object' THEN
    RAISE EXCEPTION '种子数据格式无效' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('marketing_seed_v1'));
  IF EXISTS (SELECT 1 FROM marketing_private.marketing_meta WHERE key = 'seed_version') THEN
    RETURN jsonb_build_object('seeded', false, 'reason', 'already_seeded');
  END IF;
  IF EXISTS (SELECT 1 FROM marketing_private.marketing_topics)
     OR EXISTS (SELECT 1 FROM marketing_private.marketing_benchmarks)
     OR EXISTS (SELECT 1 FROM marketing_private.marketing_templates)
     OR EXISTS (SELECT 1 FROM marketing_private.marketing_tasks)
     OR EXISTS (SELECT 1 FROM marketing_private.marketing_comments)
     OR EXISTS (SELECT 1 FROM marketing_private.marketing_channels)
     OR EXISTS (SELECT 1 FROM marketing_private.marketing_knowledge)
     OR EXISTS (SELECT 1 FROM marketing_private.marketing_hotspots) THEN
    RETURN jsonb_build_object('seeded', false, 'reason', 'not_empty');
  END IF;
  FOREACH v_resource IN ARRAY v_resources LOOP
    CONTINUE WHEN jsonb_typeof(p_seed->v_resource) IS DISTINCT FROM 'array';
    v_table := marketing_private.resource_table(v_resource);
    v_cols := marketing_private.resource_columns(v_resource);
    SELECT string_agg(quote_ident(c), ', ') INTO v_col_sql FROM unnest(v_cols) AS c;
    EXECUTE format(
      'INSERT INTO marketing_private.%I AS t (%s) SELECT %s FROM jsonb_array_elements($1) WITH ORDINALITY AS x(elem, ord) CROSS JOIN LATERAL jsonb_populate_record(NULL::marketing_private.%I, marketing_private.resource_defaults($2) || x.elem) AS r ORDER BY x.ord',
      v_table, v_col_sql, v_col_sql, v_table
    ) USING p_seed->v_resource, v_resource;
  END LOOP;
  INSERT INTO marketing_private.marketing_meta (key, value)
  VALUES ('seed_version', jsonb_build_object('version', 1, 'source', 'bff'))
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();
  RETURN jsonb_build_object('seeded', true);
END
$fn$;

-- 13. 权限矩阵：先全收回，再仅授予 marketing_bff 对 9 个 RPC 的 EXECUTE
REVOKE ALL ON FUNCTION
  public.marketing_list(text),
  public.marketing_get(text, text),
  public.marketing_find_topic(text, text),
  public.marketing_create(text, jsonb),
  public.marketing_update(text, text, jsonb),
  public.marketing_delete(text, text),
  public.marketing_get_scoring_config(),
  public.marketing_set_scoring_config(jsonb),
  public.marketing_seed_if_empty(jsonb)
FROM PUBLIC, anon, authenticated, service_role, marketing_bff;

GRANT EXECUTE ON FUNCTION
  public.marketing_list(text),
  public.marketing_get(text, text),
  public.marketing_find_topic(text, text),
  public.marketing_create(text, jsonb),
  public.marketing_update(text, text, jsonb),
  public.marketing_delete(text, text),
  public.marketing_get_scoring_config(),
  public.marketing_set_scoring_config(jsonb),
  public.marketing_seed_if_empty(jsonb)
TO marketing_bff;

-- 14. 迁移内自检：任何权限/RLS 不符合即抛错回滚整个事务
DO $verify_marketing_matrix$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'marketing_private' AND c.relkind = 'r' AND NOT c.relrowsecurity
  ) THEN
    RAISE EXCEPTION '营销持久化表未全部启用 RLS';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'marketing_private') THEN
    RAISE EXCEPTION 'marketing_private 不应存在任何 RLS policy';
  END IF;
  IF has_schema_privilege('anon', 'marketing_private', 'USAGE')
     OR has_schema_privilege('authenticated', 'marketing_private', 'USAGE')
     OR has_schema_privilege('service_role', 'marketing_private', 'USAGE')
     OR has_schema_privilege('marketing_bff', 'marketing_private', 'USAGE') THEN
    RAISE EXCEPTION 'marketing_private schema 不应向非所有者开放 USAGE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'marketing_private' AND c.relkind = 'r' AND (
      has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT') OR
      has_table_privilege('service_role', c.oid, 'SELECT') OR has_table_privilege('marketing_bff', c.oid, 'SELECT') OR
      has_table_privilege('anon', c.oid, 'INSERT') OR has_table_privilege('authenticated', c.oid, 'INSERT') OR
      has_table_privilege('marketing_bff', c.oid, 'INSERT') OR has_table_privilege('marketing_bff', c.oid, 'UPDATE') OR
      has_table_privilege('marketing_bff', c.oid, 'DELETE')
    )
  ) THEN
    RAISE EXCEPTION '营销持久化表存在越权直读/直写授权';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'marketing\_%' AND (
      has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') OR
      has_function_privilege('service_role', p.oid, 'EXECUTE') OR NOT has_function_privilege('marketing_bff', p.oid, 'EXECUTE')
    )
  ) THEN
    RAISE EXCEPTION '营销 RPC 权限矩阵异常（仅 marketing_bff 可执行）';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'marketing_private' AND (
      has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') OR
      has_function_privilege('service_role', p.oid, 'EXECUTE') OR has_function_privilege('marketing_bff', p.oid, 'EXECUTE')
    )
  ) THEN
    RAISE EXCEPTION '营销私有辅助函数不应可被外部角色直接执行';
  END IF;
END
$verify_marketing_matrix$;

COMMIT;

NOTIFY pgrst, 'reload schema';
