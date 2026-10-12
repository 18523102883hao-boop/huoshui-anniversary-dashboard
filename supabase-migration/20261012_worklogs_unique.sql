-- 日报同步使用原子 UPSERT，同一员工同一天仅一条。
create unique index if not exists worklogs_staff_date_unique
  on public.worklogs (staff_name, log_date);
