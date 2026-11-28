-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0027: the outbox keeps one clock (docs/decisions/0041-email-foundation.md).
--
-- In 0026, kinship_mail_enqueue() let a new row take next_attempt_at and created_at from the database's now(), while the sender
-- decides what is due by comparing next_attempt_at with the time the api passes it. Two clocks: a sender whose time is behind the
-- database's (a few seconds of skew between hosts, or a test's fixed time) saw a message it had just queued as not due yet.
-- The function now takes the time from its caller, and every time the outbox stores or compares comes from the api.
--
-- The 7-argument form is dropped, not kept beside the new one: 0026 is in no release, so no running api calls it. Nothing in the
-- table changes; rows already queued keep their times.
DROP FUNCTION public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz);

-- Queues one message, in the caller's transaction (so it is sent only if the change that asked for it commits), due at p_now.
-- Returns its id. p_now is required: a null is refused by next_attempt_at's NOT NULL, never replaced by the database's clock.
CREATE FUNCTION public.kinship_mail_enqueue(
  p_template text, p_to text, p_to_user uuid, p_subject text, p_text text, p_html text, p_expires timestamptz,
  p_now timestamptz
) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO public.mail_outbox (template, to_address, to_user_id, subject, body_text, body_html, expires_at, created_by,
                                  next_attempt_at, created_at)
  VALUES (p_template, p_to, p_to_user, p_subject, p_text, p_html, p_expires, public.kinship_user_id(), p_now, p_now)
  RETURNING id
$fn$;

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  REVOKE ALL ON FUNCTION public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz, timestamptz) FROM PUBLIC;
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz, timestamptz) TO %I',
    app_role);
END
$$;
