create policy "Service role manages UBM poll settings"
  on public.ubm_poll_settings
  for all to service_role
  using (true) with check (true);

create policy "Service role manages UBM poll songs"
  on public.ubm_poll_songs
  for all to service_role
  using (true) with check (true);

create policy "Service role manages UBM poll votes"
  on public.ubm_poll_votes
  for all to service_role
  using (true) with check (true);
