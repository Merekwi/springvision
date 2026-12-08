
-- Ensure the transactional RPCs introduced for the assistant are present and restricted to the server role.
DO $$
BEGIN
  IF to_regprocedure('public.replace_springvision_jury_ballot(uuid,uuid,jsonb)') IS NULL
     OR to_regprocedure('public.submit_springvision_televote_ballot(uuid,uuid,jsonb)') IS NULL
     OR to_regprocedure('public.submit_springvision_assistant_registration(uuid,uuid,text,text,text,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'SpringVision assistant transactional functions are missing';
  END IF;
END $$;


REVOKE ALL ON FUNCTION public.replace_springvision_jury_ballot(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_springvision_jury_ballot(uuid, uuid, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.submit_springvision_televote_ballot(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_springvision_televote_ballot(uuid, uuid, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.submit_springvision_assistant_registration(uuid, uuid, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_springvision_assistant_registration(uuid, uuid, text, text, text, text, text, text) TO service_role;

