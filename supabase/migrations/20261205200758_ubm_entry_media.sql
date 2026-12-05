alter table public.ubm_entries
  add column if not exists recap_storage_path text,
  add column if not exists performer_photo_storage_path text;

comment on column public.ubm_entries.recap_storage_path is
  'Private Supabase Storage path for the UBM recap video.';
comment on column public.ubm_entries.performer_photo_storage_path is
  'Private Supabase Storage path for the UBM performer portrait.';
