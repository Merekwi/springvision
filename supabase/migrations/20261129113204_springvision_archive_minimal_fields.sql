
update public.springvision_archive_seasons a
set entries = coalesce((
  select jsonb_agg(e - 'country_code' order by e->>'country_name')
  from jsonb_array_elements(coalesce(a.entries, '[]'::jsonb)) as e
), '[]'::jsonb);
