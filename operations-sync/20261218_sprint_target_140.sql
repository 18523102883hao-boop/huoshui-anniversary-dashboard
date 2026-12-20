-- 数据大屏冲刺目标统一为 140% 口径
-- 全馆基准 246,200，140% = 344,680；两部门基准各 123,100，140% = 172,340。
insert into public.settings (key, value)
values ('total_target', '344680')
on conflict (key) do update set value = excluded.value;

-- 确保两条部门业绩目标存在并统一为 172,340，保留个人目标与工作量目标。
insert into public.targets (scope, dept, metric, target_value)
select 'dept', d.dept, '业绩', 172340
from (values ('会籍部'), ('泳训部')) as d(dept)
where not exists (
  select 1 from public.targets t
  where t.scope = 'dept' and t.metric = '业绩' and t.dept = d.dept
);
update public.targets
set target_value = 172340
where scope = 'dept'
  and metric = '业绩'
  and dept in ('会籍部', '泳训部');
