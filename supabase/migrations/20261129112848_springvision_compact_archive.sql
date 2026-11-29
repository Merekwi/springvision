
update public.springvision_archive_seasons a
set entries = coalesce((
  select jsonb_agg(
    jsonb_build_object(
      'country_code', e->>'country_code',
      'country_name', coalesce(nullif(e->>'country_name',''), nullif(e->>'country_code','')),
      'artist', coalesce(e->>'artist',''),
      'song_title', coalesce(e->>'song_title',''),
      'placement', e->'placement'
    )
    order by coalesce(e->>'country_name', e->>'country_code', '')
  )
  from jsonb_array_elements(coalesce(a.entries, '[]'::jsonb)) as e
), '[]'::jsonb);

alter table public.springvision_archive_seasons
  drop column if exists logo_url,
  drop column if exists description,
  drop column if exists season_status,
  drop column if exists contest_at,
  drop column if exists entry_count,
  drop column if exists participant_count,
  drop column if exists standings,
  drop column if exists recording_storage_path,
  drop column if exists combined_recap_storage_path,
  drop column if exists twitch_url,
  drop column if exists twitch_published,
  drop column if exists recording_published;

comment on table public.springvision_archive_seasons is
  'Compact text-only SpringVision history: season title and per-entry country, artist, song and placement.';
