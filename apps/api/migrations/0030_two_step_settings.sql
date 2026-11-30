-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0030: two-step sign-in in My settings (step 55c; docs/decisions/0043-two-step-sign-in.md).
--
-- A signed-in SuperAdmin (a FULL session) can now see how many recovery codes are left, make ten new ones, and set up a new
-- authenticator. Each of those asks for proof first: a current code from the app, or an unused recovery code. The api checks
-- the code (otpauth) or the recovery code (argon2id); these functions SPEND that proof in the same statement as the change, so
-- a code works once here too (the same used-step guard as the code step) and a recovery code works once.
--
--   * totp_status: when the live authenticator was set up, the recovery codes left, and whether a replacement is waiting.
--   * totp_signed_in / recovery_code_signed_in: what the api needs to check a code from a full session.
--   * regenerate_recovery_codes: spends the proof and replaces all ten codes.
--   * begin_replacement: spends the proof and keeps a new pending secret. The live secret is untouched; 0029's
--     confirm_enrolment swaps it in once the new app's first code is right (and replaces the recovery codes, as at enrolment).
--
-- Clocks: as 0029. Steps are integers from the api's clock; the database never compares them with now().
-- Expand only: new functions, no table or row changes.

-- The full session of an enabled, unlocked SuperAdmin with a live authenticator. Internal.
CREATE FUNCTION kinship_auth.totp_full_session(p_token_hash text) RETURNS TABLE (user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.user_id
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
    JOIN public.user_totp t ON t.user_id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage = 'full'
     AND s.expires_at > now() AND s.absolute_expires_at > now()
     AND u.disabled_at IS NULL AND u.password_locked_at IS NULL AND u.role = 'superadmin'
     AND t.secret IS NOT NULL
$fn$;

-- Spends a proof for this account: a step later than the last one used (p_step), or the unused recovery code with this lookup
-- (p_lookup). Exactly one of the two. False when it was used already. Internal.
CREATE FUNCTION kinship_auth.spend_second_factor(p_user_id uuid, p_step bigint, p_lookup text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF (p_step IS NULL) = (p_lookup IS NULL) THEN
    RAISE EXCEPTION 'a step or a recovery code lookup, not both';
  END IF;
  IF p_step IS NOT NULL THEN
    UPDATE public.user_totp t SET last_step = p_step
     WHERE t.user_id = p_user_id AND t.secret IS NOT NULL AND (t.last_step IS NULL OR t.last_step < p_step);
  ELSE
    UPDATE public.user_recovery_codes c SET used_at = now()
     WHERE c.user_id = p_user_id AND c.lookup = p_lookup AND c.used_at IS NULL;
  END IF;
  RETURN FOUND;
END
$fn$;

-- The card in My settings. No row: not a SuperAdmin with a live authenticator (or not a full session).
CREATE FUNCTION kinship_auth.totp_status(p_token_hash text)
RETURNS TABLE (confirmed_at timestamptz, codes_left integer, replacement_pending boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.confirmed_at,
         (SELECT count(*)::integer FROM public.user_recovery_codes c WHERE c.user_id = t.user_id AND c.used_at IS NULL),
         t.pending_secret IS NOT NULL AND t.pending_created_at > now() - interval '1 day'
    FROM kinship_auth.totp_full_session(p_token_hash) f
    JOIN public.user_totp t ON t.user_id = f.user_id
$fn$;

-- The live secret and the last step used, for checking a code typed in My settings.
CREATE FUNCTION kinship_auth.totp_signed_in(p_token_hash text)
RETURNS TABLE (user_id uuid, secret text, last_step bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.user_id, t.secret, t.last_step
    FROM kinship_auth.totp_full_session(p_token_hash) f
    JOIN public.user_totp t ON t.user_id = f.user_id
$fn$;

-- The hash of an unused recovery code with this lookup, for checking one typed in My settings.
CREATE FUNCTION kinship_auth.recovery_code_signed_in(p_token_hash text, p_lookup text) RETURNS TABLE (code_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.code_hash
    FROM kinship_auth.totp_full_session(p_token_hash) f
    JOIN public.user_recovery_codes c ON c.user_id = f.user_id
   WHERE c.lookup = p_lookup AND c.used_at IS NULL
$fn$;

-- Ten new recovery codes (p_codes: [{lookup, hash}]) in place of all the old ones, after spending the proof. False: the proof
-- was used already, or the session may not do this.
CREATE FUNCTION kinship_auth.regenerate_recovery_codes(p_token_hash text, p_step bigint, p_lookup text, p_codes jsonb)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_user uuid;
BEGIN
  IF jsonb_typeof(p_codes) IS DISTINCT FROM 'array' OR jsonb_array_length(p_codes) <> 10 THEN
    RAISE EXCEPTION 'ten recovery codes are needed';
  END IF;
  SELECT f.user_id INTO v_user FROM kinship_auth.totp_full_session(p_token_hash) f;
  IF v_user IS NULL THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.user_totp t WHERE t.user_id = v_user FOR UPDATE;
  IF NOT kinship_auth.spend_second_factor(v_user, p_step, p_lookup) THEN
    RETURN false;
  END IF;
  DELETE FROM public.user_recovery_codes c WHERE c.user_id = v_user;
  INSERT INTO public.user_recovery_codes (user_id, lookup, code_hash)
  SELECT v_user, x.lookup, x.hash FROM jsonb_to_recordset(p_codes) AS x(lookup text, hash text);
  RETURN true;
END
$fn$;

-- "Set up a new authenticator": after spending the proof, keeps p_secret as the pending secret (replacing an earlier pending
-- one). The live secret keeps working until confirm_enrolment (0029) swaps the new one in. False: the proof was used already,
-- or the session may not do this.
CREATE FUNCTION kinship_auth.begin_replacement(p_token_hash text, p_step bigint, p_lookup text, p_secret text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_user uuid;
BEGIN
  SELECT f.user_id INTO v_user FROM kinship_auth.totp_full_session(p_token_hash) f;
  IF v_user IS NULL THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.user_totp t WHERE t.user_id = v_user FOR UPDATE;
  IF NOT kinship_auth.spend_second_factor(v_user, p_step, p_lookup) THEN
    RETURN false;
  END IF;
  UPDATE public.user_totp t SET pending_secret = p_secret, pending_created_at = now() WHERE t.user_id = v_user;
  RETURN true;
END
$fn$;

-- ---------------------------------------------------------------------------
-- Rights: the api's functions for the app role only; the internal ones for nobody but the owner.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  kinship_auth.totp_full_session(text),
  kinship_auth.spend_second_factor(uuid, bigint, text),
  kinship_auth.totp_status(text),
  kinship_auth.totp_signed_in(text),
  kinship_auth.recovery_code_signed_in(text, text),
  kinship_auth.regenerate_recovery_codes(text, bigint, text, jsonb),
  kinship_auth.begin_replacement(text, bigint, text, text)
FROM PUBLIC;

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION '
    'kinship_auth.totp_status(text), kinship_auth.totp_signed_in(text), '
    'kinship_auth.recovery_code_signed_in(text, text), '
    'kinship_auth.regenerate_recovery_codes(text, bigint, text, jsonb), '
    'kinship_auth.begin_replacement(text, bigint, text, text) TO %I',
    app_role);
END
$$;
