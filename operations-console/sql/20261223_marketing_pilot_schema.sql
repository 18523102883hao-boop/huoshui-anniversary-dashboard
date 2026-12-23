-- 营销增长中心（S7 · P1 MVP）表结构草案 —— 未执行，仅作后续持久化接入依据。
-- 说明：
-- 1. P1 首版由 operations-console/src/marketing-store.mjs 进程内实现同等结构（本地/隔离预览，合成数据）；
--    本文件不修改任何既有表/RPC/角色，不触碰生产库；接入 Supabase/CloudBase 前须另行评审与备份。
-- 2. 默认 deny：所有 marketing_* 表启用 RLS，不向 anon / authenticated 开放；写入仅经 BFF 最小权限角色。
-- 3. 服务端行级切片以 BFF 为准：admin / marketing 全量，manager 仅本部门（huiji/yongxun）+ general。

BEGIN;

CREATE TABLE IF NOT EXISTS marketing_topics (
  id text PRIMARY KEY,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  source_type text NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual','hotspot','collection','benchmark','customer_question')),
  source_url text NOT NULL DEFAULT '' CHECK (length(source_url) <= 500),
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao','other')),
  platform_item_id text NOT NULL DEFAULT '' CHECK (length(platform_item_id) <= 120),
  author_name text NOT NULL DEFAULT '' CHECK (length(author_name) <= 80),
  author_fans jsonb,           -- 精确非负整数，或约数/区间文本，或 null（缺失）
  likes jsonb,
  collects jsonb,
  comments_count jsonb,
  publish_date text NOT NULL DEFAULT '',
  captured_at timestamptz NOT NULL DEFAULT now(),
  captured_by text NOT NULL,
  captured_by_name text NOT NULL DEFAULT '',
  evidence_note text NOT NULL DEFAULT '' CHECK (length(evidence_note) <= 500),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  fans_status text NOT NULL DEFAULT 'missing' CHECK (fans_status IN ('verified','pending_verify','missing')),
  low_fan_status text NOT NULL DEFAULT 'pending_verify' CHECK (low_fan_status IN ('low_fan_verified','pending_verify','not_qualified')),
  low_fan_verified boolean NOT NULL DEFAULT false,
  low_fan_label text NOT NULL DEFAULT '优秀内容候选·粉丝待核',
  low_fan_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  low_fan_ratio numeric(12,4),
  is_preferred boolean NOT NULL DEFAULT false,
  is_zero_fans boolean NOT NULL DEFAULT false,
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  status text NOT NULL DEFAULT 'idea' CHECK (status IN ('idea','selected','scripting','reviewing','publishing','published','archived')),
  scores jsonb,
  score_total numeric(6,2) NOT NULL DEFAULT 0,
  score_breakdown jsonb,
  weight_label text NOT NULL DEFAULT '圆桌权重·待与原ICE口径对齐',
  count_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by text NOT NULL DEFAULT '',
  created_by_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- 硬门禁双保险：未核实粉丝数绝不允许出现 low_fan_verified = true
  CONSTRAINT marketing_topics_low_fan_requires_verified_fans CHECK (
    low_fan_verified = false OR (fans_status = 'verified' AND low_fan_status = 'low_fan_verified')
  ),
  CONSTRAINT marketing_topics_counts_require_source CHECK (
    (author_fans IS NULL AND likes IS NULL AND collects IS NULL AND comments_count IS NULL) OR length(btrim(source_url)) > 0
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS marketing_topics_platform_item_uidx
  ON marketing_topics (platform, platform_item_id) WHERE platform_item_id <> '';
CREATE INDEX IF NOT EXISTS marketing_topics_business_line_idx ON marketing_topics (business_line, updated_at DESC);

CREATE TABLE IF NOT EXISTS marketing_benchmarks (
  id text PRIMARY KEY,
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao','other')),
  account_name text NOT NULL CHECK (length(btrim(account_name)) BETWEEN 1 AND 80),
  account_id text NOT NULL DEFAULT '',
  url text NOT NULL CHECK (length(url) <= 500),
  followers jsonb,
  likes_total jsonb,
  followers_status text NOT NULL DEFAULT 'missing' CHECK (followers_status IN ('verified','pending_verify','missing')),
  followers_label text NOT NULL DEFAULT '粉丝待核',
  category text NOT NULL DEFAULT '',
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','official_cli','meabot','redfox')),
  last_checked_at timestamptz NOT NULL DEFAULT now(),
  evidence_url text NOT NULL DEFAULT '',
  captured_by text NOT NULL DEFAULT '',
  captured_by_name text NOT NULL DEFAULT '',
  captured_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL DEFAULT '',
  created_by_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketing_benchmarks_business_line_idx ON marketing_benchmarks (business_line, updated_at DESC);

CREATE TABLE IF NOT EXISTS marketing_templates (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao')),
  format text NOT NULL DEFAULT '口播' CHECK (format IN ('口播','分镜','图文','朋友圈')),
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','archived')),
  structure jsonb NOT NULL DEFAULT '{}'::jsonb,
  body_md text NOT NULL DEFAULT '' CHECK (length(body_md) <= 8000),
  source_asset text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS marketing_tasks (
  id uuid PRIMARY KEY,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  detail text NOT NULL DEFAULT '' CHECK (length(detail) <= 1000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','open','pending_review','done','canceled','discarded')),
  visibility text NOT NULL DEFAULT 'team' CHECK (visibility IN ('team','director_only')),
  due_date date,
  department text NOT NULL DEFAULT 'general' CHECK (department IN ('huiji','yongxun','general')),
  topic_id text NOT NULL DEFAULT '',
  template_id text NOT NULL DEFAULT '',
  channel_code text NOT NULL DEFAULT '',
  assignee_user_id text NOT NULL DEFAULT '',
  source_type text NOT NULL DEFAULT 'marketing' CHECK (source_type = 'marketing'),
  source_title text NOT NULL DEFAULT '',
  submit_note text NOT NULL DEFAULT '' CHECK (length(submit_note) <= 500),
  evidence text NOT NULL DEFAULT '' CHECK (length(evidence) <= 500),
  submitted_by text,
  submitted_by_name text NOT NULL DEFAULT '',
  submitted_at timestamptz,
  review_note text NOT NULL DEFAULT '' CHECK (length(review_note) <= 500),
  reviewed_by text,
  reviewed_by_name text NOT NULL DEFAULT '',
  reviewed_at timestamptz,
  closed_at timestamptz,
  created_by text NOT NULL DEFAULT '',
  created_by_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketing_tasks_pending_review_requires_proof CHECK (
    status <> 'pending_review' OR (length(btrim(submit_note)) BETWEEN 2 AND 500 AND length(btrim(evidence)) BETWEEN 2 AND 500)
  )
);
CREATE INDEX IF NOT EXISTS marketing_tasks_department_idx ON marketing_tasks (department, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS marketing_comments (
  id text PRIMARY KEY,
  target_type text NOT NULL CHECK (target_type IN ('topic','task','template','benchmark')),
  target_id text NOT NULL,
  author_id text NOT NULL,
  author_name text NOT NULL DEFAULT '',
  author_role text NOT NULL CHECK (author_role IN ('admin','manager','marketing')),
  department text NOT NULL DEFAULT 'general' CHECK (department IN ('huiji','yongxun','general')),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketing_comments_target_idx ON marketing_comments (target_type, target_id, created_at);

CREATE TABLE IF NOT EXISTS marketing_channels (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,23}$'),
  campaign text NOT NULL DEFAULT '',
  platform text NOT NULL DEFAULT 'douyin' CHECK (platform IN ('douyin','xhs','pyq','shipinhao','other')),
  department text NOT NULL DEFAULT 'general' CHECK (department IN ('huiji','yongxun','general')),
  active boolean NOT NULL DEFAULT true,
  task_id text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT '',
  created_by_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO marketing_channels (code, campaign, platform, department, notes) VALUES
  ('DY-HJ01', '抖音 · 会籍获客', 'douyin', 'huiji', '与 CRM 客户来源字段对齐预留'),
  ('XHS-ET01', '小红书 · 儿童泳训', 'xhs', 'yongxun', '与 CRM 客户来源字段对齐预留'),
  ('PYQ-01', '朋友圈 · 日常种草', 'pyq', 'general', '全员转发统一渠道码'),
  ('DT-01', '抖音 · 本地推/团购', 'douyin', 'general', '投放与团购线索统一渠道码'),
  ('ZJS-01', '直播间 · 到店转化', 'shipinhao', 'general', '直播与连麦活动使用'),
  ('GZH-01', '公众号 · 品牌信任', 'other', 'general', '长图文与活动公告使用')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS marketing_knowledge (
  id text PRIMARY KEY,
  category text NOT NULL CHECK (category IN ('产品','课程','价格','水质','师资','常见问题','合规词','四赛道')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  content text NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 5000),
  source text NOT NULL DEFAULT '',
  business_line text NOT NULL DEFAULT 'general' CHECK (business_line IN ('huiji','yongxun','general')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','archived')),
  updated_by text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS marketing_scoring_config (
  id integer PRIMARY KEY CHECK (id = 1),
  thresholds jsonb NOT NULL DEFAULT '{"fansMax":10000,"fansPreferredMax":3000,"likesMin":500,"withinDays":30}'::jsonb,
  weights jsonb NOT NULL DEFAULT '{"replicability":25,"businessRelevance":25,"leadValue":20,"contentPerformance":15,"productionEase":10,"timeliness":5}'::jsonb,
  weight_label text NOT NULL DEFAULT '圆桌权重·待与原ICE口径对齐',
  updated_by text NOT NULL DEFAULT 'seed',
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO marketing_scoring_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 默认 deny：启用 RLS 且不创建宽松 policy；后续接入时仅向 BFF 专用角色按最小权限授权。
ALTER TABLE marketing_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_benchmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_knowledge ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_scoring_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON marketing_topics, marketing_benchmarks, marketing_templates, marketing_tasks, marketing_comments, marketing_channels, marketing_knowledge, marketing_scoring_config FROM PUBLIC, anon, authenticated;

COMMIT;
