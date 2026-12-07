create table if not exists public.ubm_poll_settings (
  singleton boolean primary key default true check (singleton),
  voting_open boolean not null default false,
  opened_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.ubm_poll_settings (singleton)
values (true)
on conflict (singleton) do nothing;

create table if not exists public.ubm_poll_songs (
  id uuid primary key default gen_random_uuid(),
  slot smallint not null unique check (slot between 1 and 3),
  artist text not null check (char_length(btrim(artist)) between 1 and 120),
  song_title text not null check (char_length(btrim(song_title)) between 1 and 160),
  performance_url text not null check (performance_url ~ '^https://'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ubm_poll_votes (
  id uuid primary key default gen_random_uuid(),
  voter_id uuid not null references public.profiles(id) on delete cascade,
  song_id uuid not null references public.ubm_poll_songs(id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint ubm_poll_one_vote_per_user unique (voter_id)
);

create index if not exists ubm_poll_votes_song_id_idx
  on public.ubm_poll_votes (song_id);

alter table public.ubm_poll_settings enable row level security;
alter table public.ubm_poll_songs enable row level security;
alter table public.ubm_poll_votes enable row level security;

revoke all on public.ubm_poll_settings from anon, authenticated;
revoke all on public.ubm_poll_songs from anon, authenticated;
revoke all on public.ubm_poll_votes from anon, authenticated;

grant all on public.ubm_poll_settings to service_role;
grant all on public.ubm_poll_songs to service_role;
grant all on public.ubm_poll_votes to service_role;
