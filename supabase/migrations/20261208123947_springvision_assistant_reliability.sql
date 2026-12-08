
ALTER TABLE public.springvision_assistant_updates
  ADD COLUMN IF NOT EXISTS status text;
UPDATE public.springvision_assistant_updates
SET status = 'processed'
WHERE status IS NULL;
ALTER TABLE public.springvision_assistant_updates
  ALTER COLUMN status SET DEFAULT 'processing',
  ALTER COLUMN status SET NOT NULL,
  ADD COLUMN IF NOT EXISTS processing_started_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS processed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.springvision_assistant_updates'::regclass
      AND conname = 'springvision_assistant_updates_status_check'
  ) THEN
    ALTER TABLE public.springvision_assistant_updates
      ADD CONSTRAINT springvision_assistant_updates_status_check
      CHECK (status IN ('processing', 'processed', 'failed'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS springvision_assistant_updates_status_started_idx
  ON public.springvision_assistant_updates (status, processing_started_at);

CREATE OR REPLACE FUNCTION public.replace_springvision_jury_ballot(p_season_id uuid, p_juror_id uuid, p_votes jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  vote_count integer;
  unique_points integer;
  unique_targets integer;
  valid_targets integer;
  assigned_submission_id uuid;
  existing_total integer;
BEGIN
  IF p_votes IS NULL OR jsonb_typeof(p_votes) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_votes) <> 10 THEN
    RAISE EXCEPTION 'A jury ballot must contain exactly 10 votes' USING ERRCODE = '22023';
  END IF;

  SELECT count(*)::integer,
         count(DISTINCT (item.value->>'points')::integer)::integer,
         count(DISTINCT (item.value->>'submissionId')::uuid)::integer
    INTO vote_count, unique_points, unique_targets
  FROM jsonb_array_elements(p_votes) AS item(value);

  IF vote_count <> 10 OR unique_points <> 10 OR unique_targets <> 10
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_votes) AS item(value)
       WHERE (item.value->>'points')::integer NOT IN (12, 10, 8, 7, 6, 5, 4, 3, 2, 1)
     ) THEN
    RAISE EXCEPTION 'A jury ballot must contain the exact SpringVision score set and 10 different targets' USING ERRCODE = '22023';
  END IF;

  SELECT sj.submission_id INTO assigned_submission_id
  FROM public.season_jury AS sj
  WHERE sj.season_id = p_season_id
    AND sj.user_id = p_juror_id
    AND sj.revoked_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Juror assignment is not active' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.jury_votes AS jv
    WHERE jv.season_id = p_season_id
      AND jv.juror_id = p_juror_id
      AND jv.is_random_fallback = true
  ) THEN
    RAISE EXCEPTION 'Automatic fallback scores cannot be replaced' USING ERRCODE = '55000';
  END IF;

  SELECT count(*)::integer INTO existing_total
  FROM public.jury_votes AS jv
  WHERE jv.season_id = p_season_id
    AND jv.juror_id = p_juror_id
    AND jv.is_random_fallback = false;

  -- A retry of an already stored identical ballot is a successful no-op,
  -- even if the voting window closed while Telegram was retrying the update.
  IF existing_total = 10
     AND NOT EXISTS (
       SELECT 1
       FROM jsonb_array_elements(p_votes) AS item(value)
       WHERE NOT EXISTS (
         SELECT 1 FROM public.jury_votes AS jv
         WHERE jv.season_id = p_season_id
           AND jv.juror_id = p_juror_id
           AND jv.is_random_fallback = false
           AND jv.target_submission_id = (item.value->>'submissionId')::uuid
           AND jv.points = (item.value->>'points')::integer
       )
     ) THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM public.seasons AS s
  WHERE s.id = p_season_id
    AND s.status = 'jury_voting'
    AND s.jury_voting_open = true
    AND (s.jury_deadline IS NULL OR now() <= s.jury_deadline)
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Jury voting is closed' USING ERRCODE = '55000';
  END IF;

  SELECT count(*)::integer INTO valid_targets
  FROM jsonb_array_elements(p_votes) AS item(value)
  JOIN public.submissions AS s
    ON s.id = (item.value->>'submissionId')::uuid
   AND s.season_id = p_season_id
   AND s.status = 'approved';

  IF valid_targets <> 10 THEN
    RAISE EXCEPTION 'Every jury target must be an approved submission in this season' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_votes) AS item(value)
    JOIN public.submissions AS s
      ON s.id = (item.value->>'submissionId')::uuid
    WHERE s.user_id = p_juror_id
       OR (assigned_submission_id IS NOT NULL AND s.id = assigned_submission_id)
  ) THEN
    RAISE EXCEPTION 'A juror cannot vote for their own or assigned submission' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.jury_votes AS jv
  WHERE jv.season_id = p_season_id
    AND jv.juror_id = p_juror_id
    AND jv.is_random_fallback = false;

  INSERT INTO public.jury_votes (
    season_id, juror_id, target_submission_id, points, is_random_fallback
  )
  SELECT p_season_id, p_juror_id,
         (item.value->>'submissionId')::uuid,
         (item.value->>'points')::integer,
         false
  FROM jsonb_array_elements(p_votes) AS item(value);

  INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (
    p_juror_id, 'jury_vote_submitted', 'season', p_season_id::text,
    jsonb_build_object('source', 'telegram_text_assistant')
  );
END;
$function$


CREATE OR REPLACE FUNCTION public.submit_springvision_assistant_registration(p_season_id uuid, p_user_id uuid, p_country_code text, p_artist text, p_song_title text, p_performance_url text, p_recap_storage_path text, p_performer_photo_storage_path text)
 RETURNS TABLE(id uuid, status text)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  season_status text;
  registration_opens_at timestamptz;
  registration_closes_at timestamptz;
  reservation_id uuid;
  reservation_country text;
  reservation_season uuid;
  reservation_expires_at timestamptz;
  reservation_user uuid;
  inserted_id uuid;
  inserted_status text;
  existing_row public.submissions%ROWTYPE;
BEGIN
  IF p_artist IS NULL OR length(btrim(p_artist)) = 0 OR length(p_artist) > 120
     OR p_song_title IS NULL OR length(btrim(p_song_title)) = 0 OR length(p_song_title) > 160
     OR p_performance_url IS NULL OR length(p_performance_url) > 2048
     OR p_recap_storage_path IS NULL OR p_performer_photo_storage_path IS NULL THEN
    RAISE EXCEPTION 'Registration data is incomplete or invalid' USING ERRCODE = '22023';
  END IF;

  -- Exact retries of a previously committed registration return its original record.
  SELECT s.* INTO existing_row
  FROM public.submissions AS s
  WHERE s.season_id = p_season_id
    AND s.user_id = p_user_id
    AND s.status IN ('pending', 'approved')
  FOR UPDATE;

  IF FOUND THEN
    IF existing_row.country_code = p_country_code
       AND existing_row.artist = p_artist
       AND existing_row.song_title = p_song_title
       AND existing_row.performance_url = p_performance_url
       AND existing_row.recap_storage_path = p_recap_storage_path
       AND existing_row.performer_photo_storage_path = p_performer_photo_storage_path THEN
      RETURN QUERY SELECT existing_row.id, existing_row.status;
      RETURN;
    END IF;
    RAISE EXCEPTION 'An active application already exists for this account' USING ERRCODE = '23505';
  END IF;

  SELECT s.status, s.registration_opens_at, s.registration_closes_at
    INTO season_status, registration_opens_at, registration_closes_at
  FROM public.seasons AS s
  WHERE s.id = p_season_id
  FOR SHARE;

  IF NOT FOUND OR season_status <> 'registration'
     OR registration_opens_at IS NULL OR registration_closes_at IS NULL
     OR now() < registration_opens_at OR now() > registration_closes_at THEN
    RAISE EXCEPTION 'Registration is closed' USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.countries AS c
    WHERE c.code = p_country_code AND c.enabled = true
  ) THEN
    RAISE EXCEPTION 'Selected country is unavailable' USING ERRCODE = '22023';
  END IF;

  SELECT r.id, r.country_code, r.target_season_id, r.expires_at
    INTO reservation_id, reservation_country, reservation_season, reservation_expires_at
  FROM public.season_country_reservations AS r
  WHERE r.user_id = p_user_id AND r.status = 'reserved'
  FOR UPDATE;

  IF FOUND THEN
    IF reservation_expires_at IS NOT NULL AND reservation_expires_at <= now() THEN
      UPDATE public.season_country_reservations AS r
      SET status = 'expired', updated_at = now()
      WHERE r.id = reservation_id AND r.status = 'reserved';
      reservation_id := NULL;
    ELSIF reservation_season <> p_season_id OR reservation_country <> p_country_code THEN
      RAISE EXCEPTION 'Selected country does not match the active reservation' USING ERRCODE = '23505';
    END IF;
  END IF;

  SELECT r.user_id, r.expires_at
    INTO reservation_user, reservation_expires_at
  FROM public.season_country_reservations AS r
  WHERE r.country_code = p_country_code AND r.status = 'reserved'
  FOR UPDATE;

  IF FOUND THEN
    IF reservation_expires_at IS NOT NULL AND reservation_expires_at <= now() THEN
      UPDATE public.season_country_reservations AS r
      SET status = 'expired', updated_at = now()
      WHERE r.country_code = p_country_code AND r.status = 'reserved';
    ELSIF reservation_user <> p_user_id THEN
      RAISE EXCEPTION 'Selected country is reserved by another participant' USING ERRCODE = '23505';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.submissions AS s
    WHERE s.season_id = p_season_id
      AND s.country_code = p_country_code
      AND s.status IN ('pending', 'approved')
  ) THEN
    RAISE EXCEPTION 'Selected country already has an active application' USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.submissions AS s
    WHERE s.season_id = p_season_id
      AND public.springvision_song_key(s.song_title) = public.springvision_song_key(p_song_title)
      AND s.status IN ('pending', 'approved')
  ) THEN
    RAISE EXCEPTION 'This song is already assigned in the season' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.submissions (
    season_id, user_id, country_code, artist, song_title, performance_url,
    recap_storage_path, performer_photo_storage_path, status
  )
  VALUES (
    p_season_id, p_user_id, p_country_code, p_artist, p_song_title, p_performance_url,
    p_recap_storage_path, p_performer_photo_storage_path, 'pending'
  )
  RETURNING submissions.id, submissions.status
    INTO inserted_id, inserted_status;

  IF reservation_id IS NOT NULL THEN
    UPDATE public.season_country_reservations AS r
    SET status = 'submitted', submission_id = inserted_id, updated_at = now()
    WHERE r.id = reservation_id AND r.status = 'reserved';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'The country reservation changed during submission' USING ERRCODE = '40001';
    END IF;
  END IF;

  INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (
    p_user_id, 'submission_created', 'submission', inserted_id::text,
    jsonb_build_object(
      'season_id', p_season_id,
      'country_code', p_country_code,
      'source', 'telegram_text_assistant'
    )
  );

  RETURN QUERY SELECT inserted_id, inserted_status;
END;
$function$


CREATE OR REPLACE FUNCTION public.submit_springvision_televote_ballot(p_season_id uuid, p_voter_id uuid, p_votes jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  vote_count integer;
  unique_points integer;
  unique_targets integer;
  valid_targets integer;
  v_ballot_id uuid;
  existing_total integer;
BEGIN
  IF p_votes IS NULL OR jsonb_typeof(p_votes) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_votes) <> 10 THEN
    RAISE EXCEPTION 'A televote ballot must contain exactly 10 votes' USING ERRCODE = '22023';
  END IF;

  SELECT count(*)::integer,
         count(DISTINCT (item.value->>'points')::integer)::integer,
         count(DISTINCT (item.value->>'submissionId')::uuid)::integer
    INTO vote_count, unique_points, unique_targets
  FROM jsonb_array_elements(p_votes) AS item(value);

  IF vote_count <> 10 OR unique_points <> 10 OR unique_targets <> 10
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_votes) AS item(value)
       WHERE (item.value->>'points')::integer NOT IN (12, 10, 8, 7, 6, 5, 4, 3, 2, 1)
     ) THEN
    RAISE EXCEPTION 'A televote ballot must contain the exact SpringVision score set and 10 different targets' USING ERRCODE = '22023';
  END IF;

  -- A repeated identical ballot is idempotent, including after the voting deadline.
  SELECT tb.id INTO v_ballot_id
  FROM public.televote_ballots AS tb
  WHERE tb.season_id = p_season_id
    AND tb.voter_id = p_voter_id
  FOR UPDATE;

  IF FOUND THEN
    SELECT count(*)::integer INTO existing_total
    FROM public.televote_points AS tp
    WHERE tp.ballot_id = v_ballot_id;

    IF existing_total = 10
       AND NOT EXISTS (
         SELECT 1
         FROM jsonb_array_elements(p_votes) AS item(value)
         WHERE NOT EXISTS (
           SELECT 1 FROM public.televote_points AS tp
           WHERE tp.ballot_id = v_ballot_id
             AND tp.target_submission_id = (item.value->>'submissionId')::uuid
             AND tp.points = (item.value->>'points')::integer
         )
       ) THEN
      RETURN;
    END IF;

    RAISE EXCEPTION 'A televote ballot has already been submitted' USING ERRCODE = '23505';
  END IF;

  PERFORM 1
  FROM public.seasons AS s
  WHERE s.id = p_season_id
    AND s.status = 'televoting'
    AND s.televote_open = true
    AND (s.televote_deadline IS NULL OR now() <= s.televote_deadline)
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Televoting is closed' USING ERRCODE = '55000';
  END IF;

  SELECT count(*)::integer INTO valid_targets
  FROM jsonb_array_elements(p_votes) AS item(value)
  JOIN public.submissions AS s
    ON s.id = (item.value->>'submissionId')::uuid
   AND s.season_id = p_season_id
   AND s.status = 'approved';

  IF valid_targets <> 10 THEN
    RAISE EXCEPTION 'Every televote target must be an approved submission in this season' USING ERRCODE = '22023';
  END IF;

  -- ON CONFLICT handles two identical deliveries arriving at nearly the same time.
  INSERT INTO public.televote_ballots (season_id, voter_id)
  VALUES (p_season_id, p_voter_id)
  ON CONFLICT (season_id, voter_id) DO NOTHING
  RETURNING id INTO v_ballot_id;

  IF v_ballot_id IS NULL THEN
    SELECT tb.id INTO v_ballot_id
    FROM public.televote_ballots AS tb
    WHERE tb.season_id = p_season_id
      AND tb.voter_id = p_voter_id
    FOR UPDATE;

    SELECT count(*)::integer INTO existing_total
    FROM public.televote_points AS tp
    WHERE tp.ballot_id = v_ballot_id;

    IF existing_total = 10
       AND NOT EXISTS (
         SELECT 1
         FROM jsonb_array_elements(p_votes) AS item(value)
         WHERE NOT EXISTS (
           SELECT 1 FROM public.televote_points AS tp
           WHERE tp.ballot_id = v_ballot_id
             AND tp.target_submission_id = (item.value->>'submissionId')::uuid
             AND tp.points = (item.value->>'points')::integer
         )
       ) THEN
      RETURN;
    END IF;

    RAISE EXCEPTION 'A televote ballot has already been submitted' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.televote_points (ballot_id, target_submission_id, points)
  SELECT v_ballot_id,
         (item.value->>'submissionId')::uuid,
         (item.value->>'points')::integer
  FROM jsonb_array_elements(p_votes) AS item(value);

  INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (
    p_voter_id, 'televote_submitted', 'season', p_season_id::text,
    jsonb_build_object('source', 'telegram_text_assistant')
  );
END;
$function$



REVOKE ALL ON FUNCTION public.replace_springvision_jury_ballot(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_springvision_jury_ballot(uuid, uuid, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.submit_springvision_televote_ballot(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_springvision_televote_ballot(uuid, uuid, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.submit_springvision_assistant_registration(uuid, uuid, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_springvision_assistant_registration(uuid, uuid, text, text, text, text, text, text) TO service_role;

