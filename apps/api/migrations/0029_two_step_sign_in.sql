-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0029: two-step sign-in (TOTP) for every SuperAdmin (step 55; docs/decisions/0043-two-step-sign-in.md).
--
--   * user_totp: one row per account that has started or finished setting up an authenticator. `secret` is the live one
--     (NULL until the first confirm), `pending_secret` a new one being set up. A new one never replaces the live one until its
--     first code is confirmed, and then the two are swapped in one statement, so abandoning a replacement keeps the old
--     authenticator working. `last_step` is the last 30-second step accepted (the used-step guard). The secret is stored as
--     base32, NOT encrypted: ADR 0043 records this exception to "secrets never in the database".
--   * user_recovery_codes: ten one-use codes per account, each an argon2id hash plus a 4-character lookup kept in the clear.
--   * sessions.stage: `full` (every session before this migration), `totp` (password correct, code still to come) or `enrol`
--     (password correct, no authenticator yet). A pending session lives 10 minutes, is never renewed, and reaches nothing but
--     the code and enrolment routes; the api gives it no user.
--   * create_session decides the stage itself, so every way of starting a session (password, setup, an invitation or a
--     set-password link) gets the same rule: a SuperAdmin never gets a `full` session without a code.
--   * The sessions of every SuperAdmin signed in at the upgrade move to `enrol`, as do an account's sessions when it becomes a
--     SuperAdmin (a trigger, so every path is covered).
--   * Housekeeping: the 8-argument public.kinship_mail_enqueue (0027) that 0028 kept is dropped (#302); nothing calls it.
--
-- Clocks: session times are set and compared by the database (now()), like every other session. TOTP steps come from the
-- api's clock and are stored and compared here only as integers, never against now().
--
-- Expand only for data: two new tables, a new column with a default, and functions replaced. create_session and
-- resolve_session change their result, so they are dropped and created again (one form each, no overloads).

-- ---------------------------------------------------------------------------
-- Tables. No grants and row-level security with no policy: the app role reaches them only through the functions below.
-- ---------------------------------------------------------------------------
CREATE TABLE user_totp (
  user_id            uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  secret             text        CHECK (secret ~ '^[A-Z2-7]{16,128}$'),
  confirmed_at       timestamptz,
  last_step          bigint      CHECK (last_step >= 0),
  pending_secret     text        CHECK (pending_secret ~ '^[A-Z2-7]{16,128}$'),
  pending_created_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((secret IS NULL) = (confirmed_at IS NULL)),
  CHECK ((pending_secret IS NULL) = (pending_created_at IS NULL)),
  CHECK (secret IS NOT NULL OR pending_secret IS NOT NULL)
);

CREATE TABLE user_recovery_codes (
  user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- The first 4 characters of the code, to find its hash without trying all ten.
  lookup     text        NOT NULL CHECK (lookup ~ '^[A-HJ-NP-Z2-9]{4}$'),
  -- argon2id of the whole code (16 characters, no dashes).
  code_hash  text        NOT NULL CHECK (code_hash LIKE '$argon2id$%'),
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lookup)
);

ALTER TABLE user_totp ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_recovery_codes ENABLE ROW LEVEL SECURITY;

ALTER TABLE sessions
  ADD COLUMN stage text NOT NULL DEFAULT 'full' CHECK (stage IN ('full', 'totp', 'enrol'));

-- ---------------------------------------------------------------------------
-- Sessions. The stage rule lives here, in one place.
-- ---------------------------------------------------------------------------
-- What a new session of this account starts as.
CREATE FUNCTION kinship_auth.stage_for(p_user_id uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT CASE
           WHEN u.role <> 'superadmin' THEN 'full'
           WHEN EXISTS (SELECT 1 FROM public.user_totp t WHERE t.user_id = u.id AND t.secret IS NOT NULL) THEN 'totp'
           ELSE 'enrol'
         END
    FROM public.users u WHERE u.id = p_user_id
$fn$;

-- How long a pending (totp or enrol) session lives: 10 minutes, never renewed.
CREATE FUNCTION kinship_auth.pending_seconds() RETURNS integer
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$ SELECT 600 $fn$;

DROP FUNCTION kinship_auth.create_session(uuid, text, integer, integer);
-- Same as 0019, plus the stage. A pending session does not count as a sign-in (last_sign_in_at is set when it becomes full).
CREATE FUNCTION kinship_auth.create_session(
  p_user_id uuid, p_token_hash text, p_idle_seconds integer, p_absolute_seconds integer
) RETURNS TABLE (expires_at timestamptz, stage text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_stage text;
  v_idle integer;
  v_absolute integer;
  v_expires timestamptz;
BEGIN
  PERFORM 1 FROM public.users x WHERE x.id = p_user_id AND x.disabled_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_stage := kinship_auth.stage_for(p_user_id);
  IF v_stage = 'full' THEN
    v_idle := LEAST(p_idle_seconds, p_absolute_seconds);
    v_absolute := p_absolute_seconds;
  ELSE
    v_idle := kinship_auth.pending_seconds();
    v_absolute := kinship_auth.pending_seconds();
  END IF;
  INSERT INTO public.sessions (user_id, token_hash, expires_at, absolute_expires_at, stage)
  VALUES (p_user_id, p_token_hash, now() + make_interval(secs => v_idle), now() + make_interval(secs => v_absolute), v_stage)
  RETURNING public.sessions.expires_at INTO v_expires;
  IF v_stage = 'full' THEN
    UPDATE public.users SET last_sign_in_at = now() WHERE id = p_user_id;
  END IF;
  RETURN QUERY SELECT v_expires, v_stage;
END
$fn$;

DROP FUNCTION kinship_auth.resolve_session(text, integer);
-- Same as 0019, plus the stage. A pending session is never renewed.
CREATE FUNCTION kinship_auth.resolve_session(p_token_hash text, p_idle_seconds integer)
RETURNS TABLE (user_id uuid, email text, display_name text, role text, expires_at timestamptz, renewed boolean, stage text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  s public.sessions%ROWTYPE;
  v_renewed boolean := false;
BEGIN
  SELECT * INTO s FROM public.sessions
    WHERE token_hash = p_token_hash AND expires_at > now() AND absolute_expires_at > now();
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF s.stage = 'full' AND s.last_seen_at < now() - interval '1 minute' THEN
    UPDATE public.sessions
       SET last_seen_at = now(),
           expires_at = LEAST(now() + make_interval(secs => p_idle_seconds), absolute_expires_at)
     WHERE id = s.id
     RETURNING public.sessions.expires_at INTO s.expires_at;
    v_renewed := true;
  END IF;
  RETURN QUERY
    SELECT u.id, u.email, u.display_name, u.role, s.expires_at, v_renewed, s.stage
    FROM public.users u WHERE u.id = s.user_id AND u.disabled_at IS NULL;
END
$fn$;

-- A live pending session of an enabled, unlocked account, locked for the rest of the transaction. Internal.
CREATE FUNCTION kinship_auth.pending_session(p_token_hash text, p_stage text)
RETURNS TABLE (session_id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.id, s.user_id
    FROM public.sessions s JOIN public.users u ON u.id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage = p_stage
     AND s.expires_at > now() AND s.absolute_expires_at > now()
     AND u.disabled_at IS NULL AND u.password_locked_at IS NULL
   FOR UPDATE OF s
$fn$;

-- Ends a session and starts a full one with a new token (a new cookie). Internal: only the functions below call it, after the
-- code was checked.
CREATE FUNCTION kinship_auth.finish_session(
  p_session_id uuid, p_user_id uuid, p_new_token_hash text, p_idle_seconds integer, p_absolute_seconds integer
) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_expires timestamptz;
BEGIN
  DELETE FROM public.sessions WHERE id = p_session_id;
  INSERT INTO public.sessions (user_id, token_hash, expires_at, absolute_expires_at, stage)
  VALUES (p_user_id, p_new_token_hash,
          now() + make_interval(secs => LEAST(p_idle_seconds, p_absolute_seconds)),
          now() + make_interval(secs => p_absolute_seconds), 'full')
  RETURNING expires_at INTO v_expires;
  UPDATE public.users SET last_sign_in_at = now() WHERE id = p_user_id;
  RETURN v_expires;
END
$fn$;

-- ---------------------------------------------------------------------------
-- The code step.
-- ---------------------------------------------------------------------------
-- The live secret and the last step used, for the account of a session waiting for its code. The api checks the code.
CREATE FUNCTION kinship_auth.totp_for_session(p_token_hash text)
RETURNS TABLE (user_id uuid, secret text, last_step bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.user_id, t.secret, t.last_step
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
    JOIN public.user_totp t ON t.user_id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage = 'totp'
     AND s.expires_at > now() AND s.absolute_expires_at > now()
     AND u.disabled_at IS NULL AND u.password_locked_at IS NULL
     AND t.secret IS NOT NULL
$fn$;

-- A correct code for step p_step: records the step (only if it is later than the last one used, atomically, so a code works
-- once even across two api containers) and turns the session into a full one. No row: the step was used, or the session is
-- gone.
CREATE FUNCTION kinship_auth.accept_totp_step(
  p_token_hash text, p_step bigint, p_new_token_hash text, p_idle_seconds integer, p_absolute_seconds integer
) RETURNS TABLE (expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  p record;
BEGIN
  SELECT * INTO p FROM kinship_auth.pending_session(p_token_hash, 'totp');
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.user_totp t SET last_step = p_step
   WHERE t.user_id = p.user_id AND t.secret IS NOT NULL AND (t.last_step IS NULL OR t.last_step < p_step);
  IF NOT FOUND THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT kinship_auth.finish_session(p.session_id, p.user_id, p_new_token_hash, p_idle_seconds,
                                                  p_absolute_seconds);
END
$fn$;

-- The hash of an unused recovery code with this lookup, for the account of a session waiting for its code.
CREATE FUNCTION kinship_auth.recovery_code_for_session(p_token_hash text, p_lookup text)
RETURNS TABLE (code_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.code_hash
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
    JOIN public.user_recovery_codes c ON c.user_id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage = 'totp'
     AND s.expires_at > now() AND s.absolute_expires_at > now()
     AND u.disabled_at IS NULL AND u.password_locked_at IS NULL
     AND c.lookup = p_lookup AND c.used_at IS NULL
$fn$;

-- A correct recovery code: marks it used (once, atomically) and turns the session into a full one. Two-step sign-in stays on.
CREATE FUNCTION kinship_auth.use_recovery_code(
  p_token_hash text, p_lookup text, p_new_token_hash text, p_idle_seconds integer, p_absolute_seconds integer
) RETURNS TABLE (expires_at timestamptz, codes_left integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  p record;
  v_expires timestamptz;
BEGIN
  SELECT * INTO p FROM kinship_auth.pending_session(p_token_hash, 'totp');
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.user_recovery_codes c SET used_at = now()
   WHERE c.user_id = p.user_id AND c.lookup = p_lookup AND c.used_at IS NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_expires := kinship_auth.finish_session(p.session_id, p.user_id, p_new_token_hash, p_idle_seconds, p_absolute_seconds);
  RETURN QUERY SELECT v_expires,
    (SELECT count(*)::integer FROM public.user_recovery_codes c WHERE c.user_id = p.user_id AND c.used_at IS NULL);
END
$fn$;

-- ---------------------------------------------------------------------------
-- Enrolment. Started by a session in `enrol` (a SuperAdmin without an authenticator) or, for "Set up a new authenticator"
-- (step 55c, which adds its own checks in the api), by a SuperAdmin's full session. Either way it only writes
-- pending_secret: the live secret is untouched until confirm_enrolment.
-- ---------------------------------------------------------------------------
-- The session that may enrol: an `enrol` session, or a full session of a SuperAdmin. Internal.
CREATE FUNCTION kinship_auth.enrolling_session(p_token_hash text)
RETURNS TABLE (session_id uuid, user_id uuid, stage text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.id, s.user_id, s.stage
    FROM public.sessions s JOIN public.users u ON u.id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage IN ('enrol', 'full')
     AND s.expires_at > now() AND s.absolute_expires_at > now()
     AND u.disabled_at IS NULL AND u.password_locked_at IS NULL AND u.role = 'superadmin'
   FOR UPDATE OF s
$fn$;

-- Keeps a new secret as the pending one (replacing an earlier pending one). False when the session may not enrol.
CREATE FUNCTION kinship_auth.begin_enrolment(p_token_hash text, p_secret text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  e record;
BEGIN
  SELECT * INTO e FROM kinship_auth.enrolling_session(p_token_hash);
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.user_totp AS t (user_id, pending_secret, pending_created_at)
  VALUES (e.user_id, p_secret, now())
  ON CONFLICT (user_id) DO UPDATE SET pending_secret = excluded.pending_secret, pending_created_at = now();
  RETURN true;
END
$fn$;

-- The pending secret being set up by this session's account (set up less than a day ago), for checking the first code.
CREATE FUNCTION kinship_auth.pending_enrolment(p_token_hash text) RETURNS TABLE (user_id uuid, pending_secret text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.user_id, t.pending_secret
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
    JOIN public.user_totp t ON t.user_id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage IN ('enrol', 'full')
     AND s.expires_at > now() AND s.absolute_expires_at > now()
     AND u.disabled_at IS NULL AND u.password_locked_at IS NULL AND u.role = 'superadmin'
     AND t.pending_secret IS NOT NULL AND t.pending_created_at > now() - interval '1 day'
$fn$;

-- The first code of the pending secret was correct: in one statement the pending secret becomes the live one (with the step
-- of that code as the last used), the recovery codes are replaced by the ten new ones (p_codes: [{lookup, hash}]), the
-- account's other `enrol` sessions end, and this session becomes a full one with a new token. No row: the pending secret
-- changed meanwhile (another tab started again), or the session is gone.
CREATE FUNCTION kinship_auth.confirm_enrolment(
  p_token_hash text, p_pending_secret text, p_step bigint, p_codes jsonb, p_new_token_hash text, p_idle_seconds integer,
  p_absolute_seconds integer
) RETURNS TABLE (expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  e record;
BEGIN
  IF jsonb_typeof(p_codes) IS DISTINCT FROM 'array' OR jsonb_array_length(p_codes) <> 10 THEN
    RAISE EXCEPTION 'ten recovery codes are needed';
  END IF;
  SELECT * INTO e FROM kinship_auth.enrolling_session(p_token_hash);
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.user_totp t
     SET secret = t.pending_secret, confirmed_at = now(), last_step = p_step,
         pending_secret = NULL, pending_created_at = NULL
   WHERE t.user_id = e.user_id AND t.pending_secret = p_pending_secret
     AND t.pending_created_at > now() - interval '1 day';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  DELETE FROM public.user_recovery_codes c WHERE c.user_id = e.user_id;
  INSERT INTO public.user_recovery_codes (user_id, lookup, code_hash)
  SELECT e.user_id, x.lookup, x.hash FROM jsonb_to_recordset(p_codes) AS x(lookup text, hash text);
  DELETE FROM public.sessions s WHERE s.user_id = e.user_id AND s.stage = 'enrol' AND s.id <> e.session_id;
  RETURN QUERY SELECT kinship_auth.finish_session(e.session_id, e.user_id, p_new_token_hash, p_idle_seconds,
                                                  p_absolute_seconds);
END
$fn$;

-- ---------------------------------------------------------------------------
-- For the Users page: the enabled SuperAdmins without two-step sign-in. Only a signed-in SuperAdmin may ask.
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.superadmins_without_totp() RETURNS TABLE (display_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = public.kinship_user_id() AND u.role = 'superadmin' AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  RETURN QUERY
    SELECT u.display_name FROM public.users u
     WHERE u.role = 'superadmin' AND u.disabled_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.user_totp t WHERE t.user_id = u.id AND t.secret IS NOT NULL)
     ORDER BY u.display_name, u.id;
END
$fn$;

-- ---------------------------------------------------------------------------
-- An account that becomes a SuperAdmin (by the Users page, the CLI or plain SQL) has its full sessions moved to the code
-- step, or to enrolment when it has no authenticator: it never keeps a SuperAdmin session that skipped the code.
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.superadmin_sessions_need_totp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.role = 'superadmin' AND OLD.role IS DISTINCT FROM 'superadmin' THEN
    UPDATE public.sessions s
       SET stage = kinship_auth.stage_for(NEW.id),
           expires_at = LEAST(s.expires_at, now() + make_interval(secs => kinship_auth.pending_seconds())),
           absolute_expires_at = LEAST(s.absolute_expires_at, now() + make_interval(secs => kinship_auth.pending_seconds()))
     WHERE s.user_id = NEW.id AND s.stage = 'full';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE TRIGGER users_superadmin_needs_totp AFTER UPDATE OF role ON users
  FOR EACH ROW EXECUTE FUNCTION kinship_auth.superadmin_sessions_need_totp();

-- ---------------------------------------------------------------------------
-- The hourly clean-up (same as 0028) also forgets pending secrets set up more than a day ago (and the row, when it has no
-- live secret either).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kinship_auth.delete_expired_sessions() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH links AS (
    DELETE FROM public.account_links
     WHERE kind IN ('reset', 'secure')
       AND coalesce(accepted_at, revoked_at, expires_at) < now() - interval '30 days'
  ), stale_rows AS (
    DELETE FROM public.user_totp WHERE secret IS NULL AND pending_created_at <= now() - interval '1 day'
  ), stale_pending AS (
    UPDATE public.user_totp SET pending_secret = NULL, pending_created_at = NULL
     WHERE secret IS NOT NULL AND pending_created_at <= now() - interval '1 day'
  ), gone AS (
    DELETE FROM public.sessions WHERE expires_at <= now() OR absolute_expires_at <= now() RETURNING 1
  ) SELECT count(*)::integer FROM gone
$fn$;

-- ---------------------------------------------------------------------------
-- Every SuperAdmin signed in at the upgrade sets up an authenticator before going on (ADR 0043).
-- ---------------------------------------------------------------------------
UPDATE sessions s
   SET stage = 'enrol',
       expires_at = LEAST(s.expires_at, now() + interval '10 minutes'),
       absolute_expires_at = LEAST(s.absolute_expires_at, now() + interval '10 minutes')
  FROM users u
 WHERE u.id = s.user_id AND u.role = 'superadmin';

-- ---------------------------------------------------------------------------
-- #302: the 8-argument enqueue (0027) that 0028 kept. The api has called the 9-argument form since 0028.
-- ---------------------------------------------------------------------------
DROP FUNCTION public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz, timestamptz);

-- ---------------------------------------------------------------------------
-- Rights. The tables: nothing for the app role (the default privileges of 0001 granted it the usual four). The functions:
-- the ones the api calls, for the app role only; the internal ones for nobody but the owner.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  kinship_auth.stage_for(uuid),
  kinship_auth.pending_seconds(),
  kinship_auth.create_session(uuid, text, integer, integer),
  kinship_auth.resolve_session(text, integer),
  kinship_auth.pending_session(text, text),
  kinship_auth.finish_session(uuid, uuid, text, integer, integer),
  kinship_auth.totp_for_session(text),
  kinship_auth.accept_totp_step(text, bigint, text, integer, integer),
  kinship_auth.recovery_code_for_session(text, text),
  kinship_auth.use_recovery_code(text, text, text, integer, integer),
  kinship_auth.enrolling_session(text),
  kinship_auth.begin_enrolment(text, text),
  kinship_auth.pending_enrolment(text),
  kinship_auth.confirm_enrolment(text, text, bigint, jsonb, text, integer, integer),
  kinship_auth.superadmins_without_totp(),
  kinship_auth.superadmin_sessions_need_totp()
FROM PUBLIC;

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  EXECUTE format('REVOKE ALL ON user_totp, user_recovery_codes FROM %I', app_role);
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION '
    'kinship_auth.create_session(uuid, text, integer, integer), kinship_auth.resolve_session(text, integer), '
    'kinship_auth.totp_for_session(text), kinship_auth.accept_totp_step(text, bigint, text, integer, integer), '
    'kinship_auth.recovery_code_for_session(text, text), '
    'kinship_auth.use_recovery_code(text, text, text, integer, integer), kinship_auth.begin_enrolment(text, text), '
    'kinship_auth.pending_enrolment(text), '
    'kinship_auth.confirm_enrolment(text, text, bigint, jsonb, text, integer, integer), '
    'kinship_auth.superadmins_without_totp() TO %I',
    app_role);
END
$$;
