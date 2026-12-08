create table if not exists public.springvision_assistant_link_challenges (
  token_hash text primary key,
  assistant_telegram_id bigint not null,
  linked_telegram_id bigint,
  linked_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint springvision_assistant_link_token_hash_format
    check (token_hash ~ '^[a-f0-9]{64}$')
);

create index if not exists springvision_assistant_link_challenges_expiry_idx
  on public.springvision_assistant_link_challenges (expires_at);

create table if not exists public.springvision_assistant_sessions (
  telegram_id bigint primary key,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '14 days')
);

create index if not exists springvision_assistant_sessions_expiry_idx
  on public.springvision_assistant_sessions (expires_at);

create table if not exists public.springvision_assistant_updates (
  update_id bigint primary key,
  received_at timestamptz not null default now()
);

alter table public.springvision_assistant_link_challenges enable row level security;
alter table public.springvision_assistant_sessions enable row level security;
alter table public.springvision_assistant_updates enable row level security;

revoke all on public.springvision_assistant_link_challenges from public, anon, authenticated;
revoke all on public.springvision_assistant_sessions from public, anon, authenticated;
revoke all on public.springvision_assistant_updates from public, anon, authenticated;
grant all on public.springvision_assistant_link_challenges to service_role;
grant all on public.springvision_assistant_sessions to service_role;
grant all on public.springvision_assistant_updates to service_role;
