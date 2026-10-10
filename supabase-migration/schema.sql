-- ============================================================
-- 28度活水六周年庆数据大屏 · Supabase 建表脚本
-- 用法：Supabase Dashboard → SQL Editor → 粘贴全部 → Run
-- 与原 WorkBuddy Cloud 库结构对齐（自代码反推）
-- ============================================================

-- 1. 成交记录 ------------------------------------------------
create table if not exists public.deals (
  id            bigint generated always as identity primary key,
  staff_id      bigint,
  staff_name    text,
  product_id    bigint,
  product_name  text,
  category      text,                -- 会籍卡 / 泳训课 / 健身 / 定金
  amount        numeric(12,2) not null,
  deal_type     text,                -- 新单 / 续费 等
  quantity      int default 1,
  customer_name text,
  note          text,
  photo         text,                -- 成交照片 dataURL（客户端压缩≤900KB）
  voided        boolean default false,
  created_at    timestamptz default now()
);
create index if not exists idx_deals_created on public.deals (created_at);
create index if not exists idx_deals_voided on public.deals (voided);

-- 2. 员工 ----------------------------------------------------
create table if not exists public.staff (
  id      bigint generated always as identity primary key,
  name    text not null,
  role    text,                      -- coach 泳训教练 / sales 会籍销售
  sort    int default 0,
  active  boolean default true,
  avatar  text,                      -- 头像 dataURL（≤320px JPEG）
  is_test boolean default false      -- 测试账号，不计入统计
);

-- 3. 产品 ----------------------------------------------------
create table if not exists public.products (
  id       bigint generated always as identity primary key,
  category text,                     -- 会籍卡 / 泳训课 / 健身 / 定金
  name     text not null,
  price    numeric(12,2),
  sort     int default 0,
  active   boolean default true
);

-- 4. 目标 ----------------------------------------------------
create table if not exists public.targets (
  id           bigint generated always as identity primary key,
  scope        text,                -- dept 部门 / person 个人
  staff_id     bigint,
  metric       text,                -- 业绩 等
  period       text,                -- 如 2026-10
  target_value numeric(14,2) default 0,
  dept         text                 -- 部门目标时：会籍部 / 泳训部
);

-- 5. 工作量日志 ----------------------------------------------
create table if not exists public.worklogs (
  id         bigint generated always as identity primary key,
  staff_name text,
  log_date   date,
  metrics    jsonb default '{}',     -- {"电话":12,"体验课":3,...}
  created_at timestamptz default now()
);
create index if not exists idx_worklogs_date on public.worklogs (log_date);

-- 6. 设置（键值对） ------------------------------------------
create table if not exists public.settings (
  key   text primary key,            -- total_target / activity_end / show_deposit / activity_name
  value text
);

-- ============================================================
-- RLS 权限：匿名读写全开（与大屏原"公开上报"架构等价）
-- 说明：本项目为活动型大屏，上报端无账号体系；如需收紧可在
--       Supabase Dashboard 中按需调整策略。
-- ============================================================
alter table public.deals    enable row level security;
alter table public.staff    enable row level security;
alter table public.products enable row level security;
alter table public.targets  enable row level security;
alter table public.worklogs enable row level security;
alter table public.settings enable row level security;

do $$
declare t text;
begin
  foreach t in array array['deals','staff','products','targets','worklogs','settings'] loop
    execute format(
      'create policy %I on public.%I for all to anon using (true) with check (true);', t || '_anon_all', t);
  end loop;
end $$;

-- 初始设置（可按需修改后执行） --------------------------------
insert into public.settings (key, value) values
  ('total_target', '1800000'),
  ('activity_end', '2026-11-01')
on conflict (key) do nothing;
