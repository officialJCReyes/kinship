-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0031: single sign-on with OpenID Connect (step 56; docs/decisions/0044-single-sign-on.md).
--
--   * user_identities: one row per provider identity (issuer plus subject) linked to an account. `group_roles` holds the roles
--     the provider's groups gave at the last sign-in (NULL while group mapping is off).
--   * sessions.auth_method: `password` (every session before this migration, and every local sign-in) or `oidc`. An SSO
--     session is always `full` (an SSO sign-in is never asked for a KinShip code, ADR 0043/0044), lives at most 24 hours on the
--     database clock, and keeps that cap when it is turned into a new session (finish_session). `sso_group_roles` is what the
--     sign-in that made the session read from the groups: a promotion to SuperAdmin at authenticator setup reads only this.
--   * users.password_hash is nullable: an account made through SSO has no local password until it sets one. Every reader
--     treats NULL as "no password": find_login gives no row (the dummy check runs, as for an unknown address).
--   * account_events: what the provider changed (links, roles, holds), for the SuperAdmins. Kept a year, deleted with the
--     account, carried in backups like any table.
--   * sso_sign_in: matching, the role and the session in one transaction under lock_superadmins().
--   * The SSO side of setting a local password and an authenticator (used from step 56b), unlinking an identity, and ending
--     the sessions of the sign-in method that is off (called by the api at startup).
--   * Replaced (same signatures, no overloads): find_login, finish_session, begin_enrolment (an `enrol` session only: a full
--     session can no longer start an enrolment, which closes the limit ADR 0043 recorded at step 55c),
--     superadmin_sessions_need_totp (password sessions only) and delete_expired_sessions.
--
-- Clocks: as 0029. Session and event times are the database's now().
-- Expand only: two new tables, three new columns (with defaults or NULL), one NOT NULL dropped, functions added or replaced.

-- ---------------------------------------------------------------------------
-- Tables. No grants and row-level security with no policy: the app role reaches them only through the functions below.
-- ---------------------------------------------------------------------------
CREATE TABLE user_identities (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  issuer          text        NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048),
  subject         text        NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  group_roles     text[]      CHECK (group_roles <@ ARRAY['superadmin', 'familyadmin', 'member', 'user']::text[]),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_sign_in_at timestamptz,
  UNIQUE (issuer, subject),
  UNIQUE (user_id, issuer)
);

CREATE TABLE account_events (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind       text        NOT NULL CHECK (kind IN (
               'identity_linked', 'identity_unlinked', 'role_changed_by_provider', 'role_lowering_held',
               'role_kept_last_superadmin', 'superadmin_granted')),
  from_role  text        CHECK (from_role IN ('superadmin', 'familyadmin', 'member', 'user')),
  to_role    text        CHECK (to_role IN ('superadmin', 'familyadmin', 'member', 'user')),
  -- How an identity was linked (invitation, email, new) or who unlinked it (admin).
  detail     text        CHECK (detail IN ('invitation', 'email', 'new', 'admin')),
  issuer     text
);
CREATE INDEX account_events_created_idx ON account_events (created_at);
CREATE INDEX account_events_user_idx ON account_events (user_id);

ALTER TABLE user_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE sessions
  ADD COLUMN auth_method text NOT NULL DEFAULT 'password' CHECK (auth_method IN ('password', 'oidc')),
  ADD COLUMN sso_group_roles text[]
    CHECK (sso_group_roles <@ ARRAY['superadmin', 'familyadmin', 'member', 'user']::text[]),
  ADD CONSTRAINT sessions_oidc_is_full CHECK (auth_method = 'password' OR stage = 'full'),
  ADD CONSTRAINT sessions_group_roles_oidc CHECK (sso_group_roles IS NULL OR auth_method = 'oidc');

ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

-- ---------------------------------------------------------------------------
-- Small helpers. Internal.
-- ---------------------------------------------------------------------------
-- How SSO sessions are capped: 24 hours.
CREATE FUNCTION kinship_auth.sso_max_seconds() RETURNS integer
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$ SELECT 86400 $fn$;

CREATE FUNCTION kinship_auth.role_rank(p_role text) RETURNS integer
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT CASE p_role WHEN 'superadmin' THEN 4 WHEN 'familyadmin' THEN 3 WHEN 'member' THEN 2 WHEN 'user' THEN 1 END
$fn$;

CREATE FUNCTION kinship_auth.has_live_totp(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$ SELECT EXISTS (SELECT 1 FROM public.user_totp t WHERE t.user_id = p_user_id AND t.secret IS NOT NULL) $fn$;

-- The role the groups give this account. The highest role wins and nobody gets less than User. SuperAdmin is given only to
-- an account that is a SuperAdmin already, or has a local password and a live authenticator (the break glass); anyone else
-- gets the highest other role.
CREATE FUNCTION kinship_auth.sso_role_for(p_user_id uuid, p_current text, p_group_roles text[]) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT CASE
           WHEN 'superadmin' = ANY (coalesce(p_group_roles, '{}'))
                AND (p_current = 'superadmin'
                     OR (EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.password_hash IS NOT NULL)
                         AND kinship_auth.has_live_totp(p_user_id)))
             THEN 'superadmin'
           WHEN 'familyadmin' = ANY (coalesce(p_group_roles, '{}')) THEN 'familyadmin'
           WHEN 'member' = ANY (coalesce(p_group_roles, '{}')) THEN 'member'
           ELSE 'user'
         END
$fn$;

CREATE FUNCTION kinship_auth.add_account_event(
  p_user_id uuid, p_kind text, p_from text, p_to text, p_detail text, p_issuer text
) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO public.account_events (user_id, kind, from_role, to_role, detail, issuer)
  VALUES (p_user_id, p_kind, p_from, p_to, p_detail, p_issuer)
$fn$;

-- ---------------------------------------------------------------------------
-- Sign-in. The api has checked the provider's answer (signature, issuer, audience, nonce, state, expiry); this decides who it
-- is and starts the session.
--
-- Matching, in this order:
--   1. an identity this issuer and subject already have;
--   2. an open invitation, when the sign-in was started from one (its token hash): the account gets the INVITED email (the
--      link is the proof, as for a password invitation, so email_verified is not needed);
--   3. an account with the same email, when the provider says the email is verified, the account is not disabled and has no
--      identity of THIS issuer yet (identities of another issuer do not count);
--   4. a new account (no person, role from the groups), only when group mapping is on and the email is verified.
-- Otherwise: refused. The outcome names why; the api turns it into a line on the sign-in page.
--
-- Roles, when mapping is on: sso_role_for above. A change is written to account_events. Lowering a role:
--   * the last SuperAdmin is never lowered (role_kept_last_superadmin);
--   * at the sign-in that links an existing account by email, the old role is HELD (role_lowering_held), so a wrong group
--     mapping cannot demote every local admin at once; from the next sign-in on, the groups apply;
--   * otherwise it applies (role_changed_by_provider).
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.sso_sign_in(
  p_issuer text, p_subject text, p_email text, p_email_verified boolean, p_display_name text,
  p_invite_token_hash text, p_mapping boolean, p_group_roles text[],
  p_token_hash text, p_idle_seconds integer, p_absolute_seconds integer
) RETURNS TABLE (outcome text, user_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_user uuid;
  v_found boolean;
  v_linked_by_email boolean := false;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_name text;
  v_roles text[] := CASE WHEN p_mapping THEN coalesce(p_group_roles, '{}') ELSE NULL END;
  u record;
  l public.account_links;
  v_target text;
  v_absolute integer;
  v_expires timestamptz;
BEGIN
  IF coalesce(p_issuer, '') = '' OR coalesce(p_subject, '') = '' THEN
    RAISE EXCEPTION 'an issuer and a subject are needed';
  END IF;
  IF p_group_roles IS NOT NULL
     AND NOT p_group_roles <@ ARRAY['superadmin', 'familyadmin', 'member', 'user']::text[] THEN
    RAISE EXCEPTION 'unknown role in the group roles';
  END IF;
  PERFORM kinship_auth.lock_superadmins();

  SELECT i.user_id INTO v_user FROM public.user_identities i
   WHERE i.issuer = p_issuer AND i.subject = p_subject FOR UPDATE;
  v_found := FOUND;

  IF v_found THEN
    -- 1. Known. An invitation cannot be used by someone who already has an account.
    IF p_invite_token_hash IS NOT NULL THEN
      RETURN QUERY SELECT 'identity_in_use'::text, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
  ELSIF p_invite_token_hash IS NOT NULL THEN
    -- 2. An invitation: claimed and used in this transaction, or nothing changes.
    UPDATE public.account_links x SET accepted_at = now()
     WHERE x.token_hash = p_invite_token_hash AND x.kind = 'invite'
       AND x.accepted_at IS NULL AND x.revoked_at IS NULL AND x.expires_at > now()
    RETURNING x.* INTO l;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invalid_invitation'::text, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
    IF l.person_id IS NOT NULL THEN
      SELECT btrim(p.given_name || ' ' || p.surname) INTO v_name FROM public.people p WHERE p.id = l.person_id;
    END IF;
    v_name := left(coalesce(nullif(v_name, ''), nullif(btrim(p_display_name), ''), l.email), 200);
    BEGIN
      INSERT INTO public.users (email, display_name, password_hash, role, person_id)
      VALUES (l.email, v_name, NULL, l.role, l.person_id)
      RETURNING id INTO v_user;
    EXCEPTION WHEN unique_violation THEN
      -- The email or the person was taken meanwhile: the claim is rolled back with the rest.
      RAISE EXCEPTION 'invalid_link' USING ERRCODE = 'KS030';
    END;
    UPDATE public.account_links x SET accepted_user_id = v_user WHERE x.id = l.id;
    INSERT INTO public.user_identities (user_id, issuer, subject) VALUES (v_user, p_issuer, p_subject);
    PERFORM kinship_auth.add_account_event(v_user, 'identity_linked', NULL, NULL, 'invitation', p_issuer);
  ELSE
    IF p_email_verified IS NOT TRUE THEN
      RETURN QUERY SELECT 'email_not_verified'::text, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
    SELECT x.id, x.disabled_at INTO u FROM public.users x WHERE x.email = v_email FOR UPDATE;
    IF FOUND THEN
      -- 3. An account with this email.
      IF u.disabled_at IS NOT NULL
         OR EXISTS (SELECT 1 FROM public.user_identities i WHERE i.user_id = u.id AND i.issuer = p_issuer) THEN
        RETURN QUERY SELECT 'not_allowed'::text, NULL::uuid, NULL::timestamptz;
        RETURN;
      END IF;
      v_user := u.id;
      v_linked_by_email := true;
      INSERT INTO public.user_identities (user_id, issuer, subject) VALUES (v_user, p_issuer, p_subject);
      PERFORM kinship_auth.add_account_event(v_user, 'identity_linked', NULL, NULL, 'email', p_issuer);
    ELSIF p_mapping THEN
      -- 4. A new account, with no person. Its role is set from the groups below.
      IF length(v_email) NOT BETWEEN 3 AND 320 THEN
        RETURN QUERY SELECT 'not_allowed'::text, NULL::uuid, NULL::timestamptz;
        RETURN;
      END IF;
      v_name := left(coalesce(nullif(btrim(p_display_name), ''), v_email), 200);
      INSERT INTO public.users (email, display_name, password_hash, role)
      VALUES (v_email, v_name, NULL, kinship_auth.sso_role_for(NULL, 'user', v_roles))
      RETURNING id INTO v_user;
      INSERT INTO public.user_identities (user_id, issuer, subject) VALUES (v_user, p_issuer, p_subject);
      PERFORM kinship_auth.add_account_event(v_user, 'identity_linked', NULL, NULL, 'new', p_issuer);
    ELSE
      RETURN QUERY SELECT 'no_account'::text, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
  END IF;

  SELECT x.id, x.role, x.disabled_at INTO u FROM public.users x WHERE x.id = v_user FOR UPDATE;
  IF u.disabled_at IS NOT NULL THEN
    RETURN QUERY SELECT 'not_allowed'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_mapping THEN
    v_target := kinship_auth.sso_role_for(v_user, u.role, v_roles);
    IF v_target <> u.role THEN
      IF kinship_auth.role_rank(v_target) < kinship_auth.role_rank(u.role) THEN
        IF u.role = 'superadmin' AND kinship_auth.other_active_superadmins(v_user) = 0 THEN
          PERFORM kinship_auth.add_account_event(v_user, 'role_kept_last_superadmin', u.role, v_target, NULL, p_issuer);
        ELSIF v_linked_by_email THEN
          PERFORM kinship_auth.add_account_event(v_user, 'role_lowering_held', u.role, v_target, NULL, p_issuer);
        ELSE
          UPDATE public.users x SET role = v_target, updated_at = now() WHERE x.id = v_user;
          PERFORM kinship_auth.add_account_event(v_user, 'role_changed_by_provider', u.role, v_target, NULL, p_issuer);
        END IF;
      ELSE
        UPDATE public.users x SET role = v_target, updated_at = now() WHERE x.id = v_user;
        PERFORM kinship_auth.add_account_event(v_user, 'role_changed_by_provider', u.role, v_target, NULL, p_issuer);
        IF v_target = 'superadmin' THEN
          PERFORM kinship_auth.add_account_event(v_user, 'superadmin_granted', u.role, v_target, NULL, p_issuer);
        END IF;
      END IF;
    END IF;
  END IF;

  UPDATE public.user_identities i SET group_roles = v_roles, last_sign_in_at = now()
   WHERE i.issuer = p_issuer AND i.subject = p_subject;

  v_absolute := LEAST(p_absolute_seconds, kinship_auth.sso_max_seconds());
  INSERT INTO public.sessions (user_id, token_hash, expires_at, absolute_expires_at, stage, auth_method, sso_group_roles)
  VALUES (v_user, p_token_hash, now() + make_interval(secs => LEAST(p_idle_seconds, v_absolute)),
          now() + make_interval(secs => v_absolute), 'full', 'oidc', v_roles)
  RETURNING public.sessions.expires_at INTO v_expires;
  UPDATE public.users x SET last_sign_in_at = now() WHERE x.id = v_user;
  RETURN QUERY SELECT 'signed_in'::text, v_user, v_expires;
END
$fn$;

-- How a session was signed in ('password' or 'oidc'), for a live full session; NULL otherwise.
CREATE FUNCTION kinship_auth.session_auth_method(p_token_hash text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.auth_method FROM public.sessions s
   WHERE s.token_hash = p_token_hash AND s.stage = 'full' AND s.expires_at > now() AND s.absolute_expires_at > now()
$fn$;

-- At startup: ends every session made by the sign-in method that is now off (SSO on: password sessions, pending ones
-- included; SSO off: SSO sessions). Returns how many ended.
CREATE FUNCTION kinship_auth.end_sessions_except(p_method text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_count integer;
BEGIN
  IF p_method NOT IN ('password', 'oidc') THEN
    RAISE EXCEPTION 'unknown sign-in method';
  END IF;
  DELETE FROM public.sessions s WHERE s.auth_method <> p_method;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;

-- ---------------------------------------------------------------------------
-- The SSO side of the break glass (used from step 56b). Each takes the token hash of a live full SSO session.
-- ---------------------------------------------------------------------------
-- The SSO session, locked for the rest of the transaction. Internal.
CREATE FUNCTION kinship_auth.sso_session(p_token_hash text)
RETURNS TABLE (session_id uuid, user_id uuid, role text, sso_group_roles text[])
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.id, s.user_id, u.role, s.sso_group_roles
    FROM public.sessions s JOIN public.users u ON u.id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage = 'full' AND s.auth_method = 'oidc'
     AND s.expires_at > now() AND s.absolute_expires_at > now() AND u.disabled_at IS NULL
   FOR UPDATE OF s
$fn$;

-- What the account of an SSO session has: a local password (and its hash, to check a current password), a live
-- authenticator, and whether the groups of THIS session's sign-in make it a SuperAdmin. No row: not an SSO session.
CREATE FUNCTION kinship_auth.sso_account_state(p_token_hash text)
RETURNS TABLE (password_hash text, has_totp boolean, superadmin_by_group boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT u.password_hash, kinship_auth.has_live_totp(u.id), 'superadmin' = ANY (coalesce(s.sso_group_roles, '{}'))
    FROM public.sessions s JOIN public.users u ON u.id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage = 'full' AND s.auth_method = 'oidc'
     AND s.expires_at > now() AND s.absolute_expires_at > now() AND u.disabled_at IS NULL
$fn$;

-- Sets the account's local password from an SSO session (the api asked for the current one when there is one). It clears a
-- lock from a secure link and retires open set-password links, like any password change. It ends no session: the password is
-- for the break glass and cannot be used while SSO is on. False: not an SSO session.
CREATE FUNCTION kinship_auth.sso_set_local_password(p_token_hash text, p_password_hash text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  s record;
BEGIN
  IF coalesce(p_password_hash, '') NOT LIKE '$argon2id$%' THEN
    RAISE EXCEPTION 'an argon2id hash is needed';
  END IF;
  SELECT * INTO s FROM kinship_auth.sso_session(p_token_hash);
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.users u
     SET password_hash = p_password_hash, password_changed_at = now(), password_changed_via = 'self',
         password_locked_at = NULL, updated_at = now()
   WHERE u.id = s.user_id;
  UPDATE public.account_links l SET revoked_at = now()
   WHERE l.kind = 'reset' AND l.user_id = s.user_id AND l.accepted_at IS NULL AND l.revoked_at IS NULL;
  RETURN true;
END
$fn$;

-- May this SSO session set up a first authenticator? It has none yet, has a local password, and is a SuperAdmin or made one
-- by the groups of this session's sign-in. Internal.
CREATE FUNCTION kinship_auth.sso_may_set_up_totp(p_user_id uuid, p_role text, p_group_roles text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT NOT kinship_auth.has_live_totp(p_user_id)
     AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.password_hash IS NOT NULL)
     AND (p_role = 'superadmin' OR 'superadmin' = ANY (coalesce(p_group_roles, '{}')))
$fn$;

-- Keeps a new secret as the pending one. False: this session may not set one up.
CREATE FUNCTION kinship_auth.sso_begin_totp_setup(p_token_hash text, p_secret text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  s record;
BEGIN
  SELECT * INTO s FROM kinship_auth.sso_session(p_token_hash);
  IF NOT FOUND OR NOT kinship_auth.sso_may_set_up_totp(s.user_id, s.role, s.sso_group_roles) THEN
    RETURN false;
  END IF;
  INSERT INTO public.user_totp AS t (user_id, pending_secret, pending_created_at)
  VALUES (s.user_id, p_secret, now())
  ON CONFLICT (user_id) DO UPDATE SET pending_secret = excluded.pending_secret, pending_created_at = now();
  RETURN true;
END
$fn$;

-- The pending secret this SSO session is setting up (less than a day old), to check the first code.
CREATE FUNCTION kinship_auth.sso_pending_totp_setup(p_token_hash text) RETURNS TABLE (user_id uuid, pending_secret text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT t.user_id, t.pending_secret
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
    JOIN public.user_totp t ON t.user_id = s.user_id
   WHERE s.token_hash = p_token_hash AND s.stage = 'full' AND s.auth_method = 'oidc'
     AND s.expires_at > now() AND s.absolute_expires_at > now() AND u.disabled_at IS NULL
     AND t.secret IS NULL AND t.pending_secret IS NOT NULL AND t.pending_created_at > now() - interval '1 day'
$fn$;

-- The first code was right: the pending secret becomes the live one, the ten recovery codes are stored, and the session gets
-- a new token (same 24-hour cap). When the groups of THIS session's sign-in say SuperAdmin, the account becomes one in the same
-- transaction (superadmin_granted). No row: the pending secret changed meanwhile, or the session may not do this.
CREATE FUNCTION kinship_auth.sso_confirm_totp_setup(
  p_token_hash text, p_pending_secret text, p_step bigint, p_codes jsonb, p_new_token_hash text, p_idle_seconds integer,
  p_absolute_seconds integer
) RETURNS TABLE (expires_at timestamptz, promoted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  s record;
  v_expires timestamptz;
  v_promote boolean;
  v_issuer text;
BEGIN
  IF jsonb_typeof(p_codes) IS DISTINCT FROM 'array' OR jsonb_array_length(p_codes) <> 10 THEN
    RAISE EXCEPTION 'ten recovery codes are needed';
  END IF;
  PERFORM kinship_auth.lock_superadmins();
  SELECT * INTO s FROM kinship_auth.sso_session(p_token_hash);
  IF NOT FOUND OR NOT kinship_auth.sso_may_set_up_totp(s.user_id, s.role, s.sso_group_roles) THEN
    RETURN;
  END IF;
  UPDATE public.user_totp t
     SET secret = t.pending_secret, confirmed_at = now(), last_step = p_step,
         pending_secret = NULL, pending_created_at = NULL
   WHERE t.user_id = s.user_id AND t.secret IS NULL AND t.pending_secret = p_pending_secret
     AND t.pending_created_at > now() - interval '1 day';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  DELETE FROM public.user_recovery_codes c WHERE c.user_id = s.user_id;
  INSERT INTO public.user_recovery_codes (user_id, lookup, code_hash)
  SELECT s.user_id, x.lookup, x.hash FROM jsonb_to_recordset(p_codes) AS x(lookup text, hash text);
  v_promote := s.role <> 'superadmin' AND 'superadmin' = ANY (coalesce(s.sso_group_roles, '{}'));
  IF v_promote THEN
    SELECT i.issuer INTO v_issuer FROM public.user_identities i WHERE i.user_id = s.user_id
     ORDER BY i.last_sign_in_at DESC NULLS LAST LIMIT 1;
    UPDATE public.users u SET role = 'superadmin', updated_at = now() WHERE u.id = s.user_id;
    PERFORM kinship_auth.add_account_event(s.user_id, 'role_changed_by_provider', s.role, 'superadmin', NULL, v_issuer);
    PERFORM kinship_auth.add_account_event(s.user_id, 'superadmin_granted', s.role, 'superadmin', NULL, v_issuer);
  END IF;
  v_expires := kinship_auth.finish_session(s.session_id, s.user_id, p_new_token_hash, p_idle_seconds, p_absolute_seconds);
  RETURN QUERY SELECT v_expires, v_promote;
END
$fn$;

-- ---------------------------------------------------------------------------
-- For the SuperAdmins (Admin → Sign-in & SSO, step 56c).
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.require_superadmin() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_id uuid;
BEGIN
  SELECT u.id INTO v_id FROM public.users u
   WHERE u.id = public.kinship_user_id() AND u.role = 'superadmin' AND u.disabled_at IS NULL;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  RETURN v_id;
END
$fn$;

-- The newest events first, at most p_limit (1 to 500).
CREATE FUNCTION kinship_auth.account_events_recent(p_limit integer)
RETURNS TABLE (id uuid, created_at timestamptz, user_id uuid, display_name text, kind text, from_role text, to_role text,
               detail text, issuer text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
BEGIN
  PERFORM kinship_auth.require_superadmin();
  RETURN QUERY
    SELECT e.id, e.created_at, e.user_id, u.display_name, e.kind, e.from_role, e.to_role, e.detail, e.issuer
      FROM public.account_events e JOIN public.users u ON u.id = e.user_id
     ORDER BY e.created_at DESC, e.id
     LIMIT greatest(1, least(coalesce(p_limit, 50), 500));
END
$fn$;

-- Unlinks an account's identity of one issuer (no hand-linking: the next SSO sign-in links again by verified email). The
-- account's SSO sessions end. False: there was none.
CREATE FUNCTION kinship_auth.unlink_identity(p_user_id uuid, p_issuer text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM kinship_auth.require_superadmin();
  DELETE FROM public.user_identities i WHERE i.user_id = p_user_id AND i.issuer = p_issuer;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  DELETE FROM public.sessions s WHERE s.user_id = p_user_id AND s.auth_method = 'oidc';
  PERFORM kinship_auth.add_account_event(p_user_id, 'identity_unlinked', NULL, NULL, 'admin', p_issuer);
  RETURN true;
END
$fn$;

-- ---------------------------------------------------------------------------
-- Replaced functions (same signatures as before; CREATE OR REPLACE leaves no second form).
-- ---------------------------------------------------------------------------
-- Sign-in: an account with no local password is "no row", like an unknown address, a disabled or a locked account.
CREATE OR REPLACE FUNCTION kinship_auth.find_login(p_email text) RETURNS TABLE (user_id uuid, password_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT u.id, u.password_hash FROM public.users u
   WHERE u.email = lower(p_email) AND u.disabled_at IS NULL AND u.password_locked_at IS NULL
     AND u.password_hash IS NOT NULL
$fn$;

-- As 0029, but the new session keeps the old one's sign-in method and groups, and an SSO session keeps its absolute expiry
-- (the 24-hour cap survives setting up an authenticator).
CREATE OR REPLACE FUNCTION kinship_auth.finish_session(
  p_session_id uuid, p_user_id uuid, p_new_token_hash text, p_idle_seconds integer, p_absolute_seconds integer
) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_old public.sessions%ROWTYPE;
  v_absolute timestamptz;
  v_expires timestamptz;
BEGIN
  DELETE FROM public.sessions WHERE id = p_session_id RETURNING * INTO v_old;
  v_absolute := now() + make_interval(secs => p_absolute_seconds);
  IF v_old.auth_method = 'oidc' THEN
    v_absolute := LEAST(v_absolute, v_old.absolute_expires_at);
  END IF;
  INSERT INTO public.sessions (user_id, token_hash, expires_at, absolute_expires_at, stage, auth_method, sso_group_roles)
  VALUES (p_user_id, p_new_token_hash,
          LEAST(now() + make_interval(secs => p_idle_seconds), v_absolute), v_absolute, 'full',
          coalesce(v_old.auth_method, 'password'), v_old.sso_group_roles)
  RETURNING expires_at INTO v_expires;
  UPDATE public.users SET last_sign_in_at = now() WHERE id = p_user_id;
  RETURN v_expires;
END
$fn$;

-- As 0029, but only a session in `enrol` may start an enrolment. A SuperAdmin's full session sets up a NEW authenticator only
-- through begin_replacement (0030), which spends a proof first.
CREATE OR REPLACE FUNCTION kinship_auth.begin_enrolment(p_token_hash text, p_secret text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  e record;
BEGIN
  SELECT * INTO e FROM kinship_auth.enrolling_session(p_token_hash);
  IF NOT FOUND OR e.stage <> 'enrol' THEN
    RETURN false;
  END IF;
  INSERT INTO public.user_totp AS t (user_id, pending_secret, pending_created_at)
  VALUES (e.user_id, p_secret, now())
  ON CONFLICT (user_id) DO UPDATE SET pending_secret = excluded.pending_secret, pending_created_at = now();
  RETURN true;
END
$fn$;

-- As 0029, for password sessions only: an SSO session never waits for a code, so a promotion by the groups leaves it as it is.
CREATE OR REPLACE FUNCTION kinship_auth.superadmin_sessions_need_totp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.role = 'superadmin' AND OLD.role IS DISTINCT FROM 'superadmin' THEN
    UPDATE public.sessions s
       SET stage = kinship_auth.stage_for(NEW.id),
           expires_at = LEAST(s.expires_at, now() + make_interval(secs => kinship_auth.pending_seconds())),
           absolute_expires_at = LEAST(s.absolute_expires_at, now() + make_interval(secs => kinship_auth.pending_seconds()))
     WHERE s.user_id = NEW.id AND s.stage = 'full' AND s.auth_method = 'password';
  END IF;
  RETURN NULL;
END
$fn$;

-- The hourly clean-up (as 0029) also forgets account events older than a year.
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
  ), old_events AS (
    DELETE FROM public.account_events WHERE created_at < now() - interval '1 year'
  ), gone AS (
    DELETE FROM public.sessions WHERE expires_at <= now() OR absolute_expires_at <= now() RETURNING 1
  ) SELECT count(*)::integer FROM gone
$fn$;

-- ---------------------------------------------------------------------------
-- Rights. The tables: nothing for the app role (the default privileges of 0001 granted it the usual four). The functions:
-- the ones the api calls, for the app role only; the internal ones for nobody but the owner.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  kinship_auth.sso_max_seconds(),
  kinship_auth.role_rank(text),
  kinship_auth.has_live_totp(uuid),
  kinship_auth.sso_role_for(uuid, text, text[]),
  kinship_auth.add_account_event(uuid, text, text, text, text, text),
  kinship_auth.sso_sign_in(text, text, text, boolean, text, text, boolean, text[], text, integer, integer),
  kinship_auth.session_auth_method(text),
  kinship_auth.end_sessions_except(text),
  kinship_auth.sso_session(text),
  kinship_auth.sso_account_state(text),
  kinship_auth.sso_set_local_password(text, text),
  kinship_auth.sso_may_set_up_totp(uuid, text, text[]),
  kinship_auth.sso_begin_totp_setup(text, text),
  kinship_auth.sso_pending_totp_setup(text),
  kinship_auth.sso_confirm_totp_setup(text, text, bigint, jsonb, text, integer, integer),
  kinship_auth.require_superadmin(),
  kinship_auth.account_events_recent(integer),
  kinship_auth.unlink_identity(uuid, text)
FROM PUBLIC;

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  EXECUTE format('REVOKE ALL ON user_identities, account_events FROM %I', app_role);
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION '
    'kinship_auth.sso_sign_in(text, text, text, boolean, text, text, boolean, text[], text, integer, integer), '
    'kinship_auth.session_auth_method(text), kinship_auth.end_sessions_except(text), '
    'kinship_auth.sso_account_state(text), kinship_auth.sso_set_local_password(text, text), '
    'kinship_auth.sso_begin_totp_setup(text, text), kinship_auth.sso_pending_totp_setup(text), '
    'kinship_auth.sso_confirm_totp_setup(text, text, bigint, jsonb, text, integer, integer), '
    'kinship_auth.account_events_recent(integer), kinship_auth.unlink_identity(uuid, text) TO %I',
    app_role);
END
$$;
