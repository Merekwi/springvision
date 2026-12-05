-- Enforce the three-applications-per-user cap at the database layer as well as in the API.
-- Lock each profile row so concurrent submissions cannot race past the limit.
create or replace function public.enforce_ubm_three_application_limit()
returns trigger
language plpgsql
set search_path = ''
as $
declare
  existing_count integer;
begin
  if new.entry_type <> 'community' then
    return new;
  end if;

  perform 1
  from public.profiles
  where id = new.user_id
  for update;

  select count(*) into existing_count
  from public.ubm_entries
  where entry_type = 'community'
    and user_id = new.user_id;

  if existing_count >= 3 then
    raise exception 'Можно отправить не более трёх заявок на одного участника.';
  end if;

  return new;
end;
$$;

drop trigger if exists ubm_three_application_limit on public.ubm_entries;
create trigger ubm_three_application_limit
before insert on public.ubm_entries
for each row
execute function public.enforce_ubm_three_application_limit();

revoke execute on function public.enforce_ubm_three_application_limit() from public, anon, authenticated;
grant execute on function public.enforce_ubm_three_application_limit() to service_role;
