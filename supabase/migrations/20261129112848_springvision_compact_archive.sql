
update public.springvision_archive_seasons a
set entries = coalesce((
  select jsonb_agg(
    jsonb_build_object(
      'country_name', coalesce(nullif(e->>'country_name',''), nullif(e->>'country_code','')),
      'artist', coalesce(e->>'artist',''),
      'song_title', coalesce(e->>'song_title',''),
      'placement', e->'placement'
    )
    order by coalesce(e->>'country_name', e->>'country_code', '')
  )
  from jsonb_array_elements(coalesce(a.entries, '[]'::jsonb)) as e
), '[]'::jsonb);
