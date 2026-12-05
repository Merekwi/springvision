-- Dedicated United By Music selection: submissions, finalist management and 50-point televote.
-- All reads and writes go through the Telegram-authenticated API Edge Function.
create table if not exists public.ubm_settings (
  singleton boolean primary key default true check (singleton),
  applications_open boolean not null default false,
  voting_open boolean not null default false,
  current_round integer not null default 0 check (current_round >= 0),
  stage text not null default 'preparing'
    check (stage in ('preparing','registration','shortlisting','voting','results','extra_round','completed')),
  results_published boolean not null default false,
  updated_by uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.ubm_settings (singleton) values (true) on conflict (singleton) do nothing;

create table if not exists public.ubm_entries (
  id uuid primary key default gen_random_uuid(),
  entry_type text not null check (entry_type in ('community','delegation')),
  delegation_slot smallint,
  user_id uuid references public.profiles(id) on delete set null,
  artist text not null check (char_length(btrim(artist)) between 1 and 120),
  song_title text not null check (char_length(btrim(song_title)) between 1 and 160),
  performance_url text not null check (
    char_length(btrim(performance_url)) between 8 and 2048
    and performance_url ~ '^https://'
  ),
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','finalist','eliminated','winner')),
  moderation_comment text,
  reviewed_by uuid references public.profiles(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ubm_entries_origin_check check (
    (entry_type = 'community' and user_id is not null and delegation_slot is null)
    or
    (entry_type = 'delegation' and user_id is null and delegation_slot between 1 and 5)
  )
);

create unique index if not exists ubm_entries_delegation_slot_key
  on public.ubm_entries (delegation_slot) where entry_type = 'delegation';
create index if not exists ubm_entries_user_created_idx
  on public.ubm_entries (user_id, created_at desc) where entry_type = 'community';
create index if not exists ubm_entries_status_idx
  on public.ubm_entries (status, entry_type);

create table if not exists public.ubm_ballots (
  id uuid primary key default gen_random_uuid(),
  round_number integer not null check (round_number > 0),
  voter_id uuid not null references public.profiles(id) on delete cascade,
  allocations jsonb not null,
  total_points integer not null default 50 check (total_points = 50),
  submitted_at timestamptz not null default now(),
  constraint ubm_ballots_allocations_array check (jsonb_typeof(allocations) = 'array'),
  unique (round_number, voter_id)
);

create index if not exists ubm_ballots_round_idx
  on public.ubm_ballots (round_number, submitted_at);

alter table public.ubm_settings enable row level security;
alter table public.ubm_entries enable row level security;
alter table public.ubm_ballots enable row level security;

revoke all on table public.ubm_settings from anon, authenticated;
revoke all on table public.ubm_entries from anon, authenticated;
revoke all on table public.ubm_ballots from anon, authenticated;

grant all on table public.ubm_settings to service_role;
grant all on table public.ubm_entries to service_role;
grant all on table public.ubm_ballots to service_role;

-- Preserve the existing five manually managed delegation slots and make them votable entries.
insert into public.ubm_entries (
  id, entry_type, delegation_slot, user_id, artist, song_title,
  performance_url, status, created_at, updated_at
)
select
  d.id, 'delegation', d.slot, null, d.artist, d.song_title,
  d.performance_url, 'approved', d.created_at, d.updated_at
from public.ubm_delegation_entries d
on conflict (id) do update set
  delegation_slot = excluded.delegation_slot,
  artist = excluded.artist,
  song_title = excluded.song_title,
  performance_url = excluded.performance_url,
  updated_at = excluded.updated_at;
