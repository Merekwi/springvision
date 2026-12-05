-- Five manually curated entries for the SpringVision delegation in the UBM selection.
-- Access is intentionally limited to the verified Edge Function using service_role.
create table if not exists public.ubm_delegation_entries (
  id uuid primary key default gen_random_uuid(),
  slot smallint not null,
  artist text not null,
  song_title text not null,
  performance_url text not null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ubm_delegation_entries_slot_check check (slot between 1 and 5),
  constraint ubm_delegation_entries_artist_check check (char_length(btrim(artist)) between 1 and 120),
  constraint ubm_delegation_entries_song_title_check check (char_length(btrim(song_title)) between 1 and 160),
  constraint ubm_delegation_entries_performance_url_check check (
    char_length(btrim(performance_url)) between 8 and 2048
    and performance_url ~ '^https://'
  ),
  constraint ubm_delegation_entries_slot_key unique (slot)
);

alter table public.ubm_delegation_entries enable row level security;
revoke all on table public.ubm_delegation_entries from anon, authenticated;
grant all on table public.ubm_delegation_entries to service_role;
