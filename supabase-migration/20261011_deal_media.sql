-- Additive migration for anniversary deal media. Existing photo data and deals remain intact.
alter table public.deals add column if not exists media_type text;
alter table public.deals add column if not exists media_path text;
alter table public.deals add column if not exists media_mime text;
alter table public.deals add column if not exists media_size bigint;
alter table public.deals add column if not exists media_duration numeric(8,2);
alter table public.deals add column if not exists media_upload_id uuid;

create unique index if not exists deals_media_upload_id_unique
  on public.deals (media_upload_id) where media_upload_id is not null;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'deal-media', 'deal-media', false, 31457280,
  array['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm']
)
on conflict (id) do update set
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname='storage' and tablename='objects' and policyname='deal_media_anon_insert') then
    create policy deal_media_anon_insert on storage.objects for insert to anon
      with check (bucket_id='deal-media' and name like 'deals/%');
  end if;
  if not exists (select 1 from pg_policies where schemaname='storage' and tablename='objects' and policyname='deal_media_anon_select') then
    create policy deal_media_anon_select on storage.objects for select to anon
      using (bucket_id='deal-media' and name like 'deals/%');
  end if;
end $$;
