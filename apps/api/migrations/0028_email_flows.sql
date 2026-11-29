-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0028: invitations, password resets and the "password changed" notice by email (step 54; docs/decisions/0041-email-foundation.md,
-- which amends docs/decisions/0012-invitations-and-set-password-links.md).
--
--   * account_links gets a third kind, `secure` ("Secure my account", from the notice), and an `origin` for set-password links:
--     `admin` (made on the Users page, shown once, 24 hours) or `email` (asked for on "Forgot password?" or made by a secure
--     link, sent by email, 1 hour). An account has at most one open set-password link of either origin: a new one replaces it.
--   * users.password_locked_at: set by a secure link. The account cannot sign in (find_login gives no row, as for an unknown
--     address) until a new password is set by any route: an emailed reset, an admin's set-password link or the CLI.
--   * mail_outbox.link_token_hash: the link a queued email carries. The sender cancels a message whose link is no longer open,
--     judged by the link's own clock (the database's), so a revoked, replaced, used or expired link is never sent. Each time is
--     still stored and compared on one clock: links on the database's, the outbox on the api's.
--   * password_changed_via gains `reset_email`.
--
-- Expand only: nothing is dropped and no row changes meaning. Links open at the upgrade keep working as shown-once links (origin
-- `admin`). The old forms of the functions that gain arguments stay; the api stops calling them.

-- ---------------------------------------------------------------------------
-- account_links: the `secure` kind and the origin of a set-password link.
-- The two CHECKs that list the kinds are found by what they say, not by a generated name.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.account_links'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%''reset''%'
  LOOP
    EXECUTE format('ALTER TABLE public.account_links DROP CONSTRAINT %I', c.conname);
  END LOOP;
END
$$;

ALTER TABLE account_links
  ADD COLUMN origin text NOT NULL DEFAULT 'admin' CHECK (origin IN ('admin', 'email')),
  ADD CONSTRAINT account_links_kind CHECK (kind IN ('invite', 'reset', 'secure')),
  ADD CONSTRAINT account_links_shape CHECK (
    (kind = 'invite' AND email IS NOT NULL AND email = lower(email) AND length(email) BETWEEN 3 AND 320
       AND role IN ('familyadmin', 'member', 'user') AND user_id IS NULL AND origin = 'admin')
    OR
    (kind IN ('reset', 'secure') AND user_id IS NOT NULL AND email IS NULL AND role IS NULL AND person_id IS NULL
       AND note IS NULL AND accepted_user_id IS NULL)
  );

-- One open secure link per account (a newer notice replaces it), as for set-password links.
CREATE UNIQUE INDEX account_links_open_secure ON account_links (user_id)
  WHERE kind = 'secure' AND accepted_at IS NULL AND revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- users: the lock, and the new way a password can change.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.users'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%password_changed_via%'
  LOOP
    EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I', c.conname);
  END LOOP;
END
$$;

ALTER TABLE users
  ADD CONSTRAINT users_password_changed_via CHECK (
    password_changed_via IN ('setup', 'self', 'admin_link', 'cli', 'invitation', 'reset_email')),
  ADD COLUMN password_locked_at timestamptz;

-- ---------------------------------------------------------------------------
-- mail_outbox: the link a message carries (the SHA-256 of its token, never the token).
-- ---------------------------------------------------------------------------
ALTER TABLE mail_outbox
  ADD COLUMN link_token_hash text CHECK (link_token_hash ~ '^[0-9a-f]{64}$');
CREATE INDEX mail_outbox_link_idx ON mail_outbox (link_token_hash) WHERE link_token_hash IS NOT NULL;

-- Queues one message tied to a link (0027's form plus the link). The 8-argument form stays for messages without one.
CREATE FUNCTION public.kinship_mail_enqueue(
  p_template text, p_to text, p_to_user uuid, p_subject text, p_text text, p_html text, p_expires timestamptz,
  p_now timestamptz, p_link_token_hash text
) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO public.mail_outbox (template, to_address, to_user_id, subject, body_text, body_html, expires_at, created_by,
                                  next_attempt_at, created_at, link_token_hash)
  VALUES (p_template, p_to, p_to_user, p_subject, p_text, p_html, p_expires, public.kinship_user_id(), p_now, p_now,
          p_link_token_hash)
  RETURNING id
$fn$;

-- ---------------------------------------------------------------------------
-- Sign-in: a locked account is "no row", like an unknown address or a disabled account, so it takes the same path (the
-- dummy password check) and gets the same answer as a wrong password.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kinship_auth.find_login(p_email text) RETURNS TABLE (user_id uuid, password_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT u.id, u.password_hash FROM public.users u
   WHERE u.email = lower(p_email) AND u.disabled_at IS NULL AND u.password_locked_at IS NULL
$fn$;

-- ---------------------------------------------------------------------------
-- Admin set-password link (same as 0019), except that an open link of either origin is replaced, not refused: one live link
-- per account, the newest wins (ADR 0041, decision 10).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kinship_auth.create_reset_link(p_user_id uuid, p_token_hash text)
RETURNS TABLE (id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  a record;
  v_target_role text;
  v_disabled timestamptz;
BEGIN
  SELECT * INTO a FROM kinship_auth.require_admin();
  SELECT u.role, u.disabled_at INTO v_target_role, v_disabled FROM public.users u WHERE u.id = p_user_id FOR UPDATE;
  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'KS025';
  END IF;
  IF NOT kinship_auth.can_reset_for(a.p_id, a.p_role, p_user_id, v_target_role) THEN
    RAISE EXCEPTION 'role_not_allowed' USING ERRCODE = 'KS020';
  END IF;
  IF v_disabled IS NOT NULL THEN
    RAISE EXCEPTION 'account_disabled' USING ERRCODE = 'KS047';
  END IF;
  UPDATE public.account_links l SET revoked_at = now()
   WHERE l.kind = 'reset' AND l.user_id = p_user_id AND l.accepted_at IS NULL AND l.revoked_at IS NULL;
  RETURN QUERY
    INSERT INTO public.account_links (kind, token_hash, expires_at, created_by, user_id, origin)
    VALUES ('reset', p_token_hash, now() + interval '24 hours', a.p_id, p_user_id, 'admin')
    RETURNING public.account_links.id, public.account_links.expires_at;
END
$fn$;

-- "Make a new link" (same as 0011): an admin's new link is shown once, so a set-password link becomes an admin one (24 hours)
-- whatever it was. A secure link is the account owner's alone: no admin function touches it.
CREATE OR REPLACE FUNCTION kinship_auth.regenerate_link(p_link_id uuid, p_token_hash text)
RETURNS TABLE (id uuid, expires_at timestamptz, kind text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  a record;
  l public.account_links;
BEGIN
  SELECT * INTO a FROM kinship_auth.require_admin();
  SELECT * INTO l FROM public.account_links x
   WHERE x.id = p_link_id AND x.kind <> 'secure' AND x.accepted_at IS NULL AND x.revoked_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'link_not_found' USING ERRCODE = 'KS026';
  END IF;
  PERFORM kinship_auth.check_can_touch(a.p_id, a.p_role, l);
  RETURN QUERY
    UPDATE public.account_links x
       SET token_hash = p_token_hash, origin = 'admin',
           expires_at = now() + CASE x.kind WHEN 'invite' THEN interval '7 days' ELSE interval '24 hours' END
     WHERE x.id = l.id
    RETURNING x.id, x.expires_at, x.kind;
END
$fn$;

CREATE OR REPLACE FUNCTION kinship_auth.revoke_link(p_link_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  a record;
  l public.account_links;
BEGIN
  SELECT * INTO a FROM kinship_auth.require_admin();
  SELECT * INTO l FROM public.account_links x
   WHERE x.id = p_link_id AND x.kind <> 'secure' AND x.accepted_at IS NULL AND x.revoked_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'link_not_found' USING ERRCODE = 'KS026';
  END IF;
  PERFORM kinship_auth.check_can_touch(a.p_id, a.p_role, l);
  UPDATE public.account_links x SET revoked_at = now() WHERE x.id = l.id;
END
$fn$;

-- The Users page's open links (same as 0011), without secure links: those are between the account and its owner.
CREATE OR REPLACE FUNCTION kinship_auth.list_open_links() RETURNS TABLE (
  id uuid, kind text, email text, role text, person_id uuid, note text, user_id uuid,
  created_at timestamptz, expires_at timestamptz, expired boolean,
  created_by uuid, created_by_name text, can_manage boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM kinship_auth.require_admin();
  RETURN QUERY
    SELECT l.id, l.kind, l.email, coalesce(l.role, t.role), l.person_id, l.note, l.user_id,
           l.created_at, l.expires_at, l.expires_at <= now(),
           l.created_by, c.display_name,
           CASE l.kind
             WHEN 'invite' THEN kinship_auth.can_invite_role(a.p_role, l.role)
             ELSE kinship_auth.can_reset_for(a.p_id, a.p_role, l.user_id, t.role)
           END
      FROM public.account_links l
      LEFT JOIN public.users c ON c.id = l.created_by
      LEFT JOIN public.users t ON t.id = l.user_id
     WHERE l.accepted_at IS NULL AND l.revoked_at IS NULL AND l.kind <> 'secure'
     ORDER BY l.created_at DESC, l.id;
END
$fn$;

-- How each open link on the Users page went out: its origin, and the latest email that carries its current token (none: the
-- link was shown once). Status only, never the address, subject or error text. Admins only.
CREATE FUNCTION kinship_auth.list_link_mail() RETURNS TABLE (
  link_id uuid, origin text, mail_status text, mail_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
BEGIN
  PERFORM kinship_auth.require_admin();
  RETURN QUERY
    SELECT l.id, l.origin, m.status, m.at
      FROM public.account_links l
      LEFT JOIN LATERAL (
        SELECT o.status, coalesce(o.finished_at, o.created_at) AS at
          FROM public.mail_outbox o
         WHERE o.link_token_hash = l.token_hash
         ORDER BY o.created_at DESC, o.id DESC
         LIMIT 1
      ) m ON true
     WHERE l.accepted_at IS NULL AND l.revoked_at IS NULL AND l.kind <> 'secure';
END
$fn$;

-- What a link is (same as 0011), and a link for a disabled account is no link at all.
CREATE OR REPLACE FUNCTION kinship_auth.lookup_link(p_token_hash text) RETURNS TABLE (
  kind text, tree_name text, email text, role text, person_given_name text, person_surname text,
  note text, invited_by_name text, display_name text, expires_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT l.kind, (SELECT f.name FROM public.family_tree f), l.email, l.role, p.given_name, p.surname, l.note,
         c.display_name, t.display_name, l.expires_at
    FROM public.account_links l
    LEFT JOIN public.people p ON p.id = l.person_id
    LEFT JOIN public.users c ON c.id = l.created_by
    LEFT JOIN public.users t ON t.id = l.user_id
   WHERE l.token_hash = p_token_hash
     AND l.accepted_at IS NULL AND l.revoked_at IS NULL AND l.expires_at > now()
     AND (l.user_id IS NULL OR t.disabled_at IS NULL)
$fn$;

-- Accepts a set-password link (same as 0019), from an admin or by email: records which, and clears a lock (a secure link's).
CREATE OR REPLACE FUNCTION kinship_auth.accept_reset(p_token_hash text, p_password_hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  l public.account_links;
BEGIN
  UPDATE public.account_links x SET accepted_at = now()
   WHERE x.token_hash = p_token_hash AND x.kind = 'reset'
     AND x.accepted_at IS NULL AND x.revoked_at IS NULL AND x.expires_at > now()
     AND EXISTS (SELECT 1 FROM public.users t WHERE t.id = x.user_id AND t.disabled_at IS NULL)
  RETURNING x.* INTO l;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_link' USING ERRCODE = 'KS030';
  END IF;
  UPDATE public.users u
     SET password_hash = p_password_hash, password_changed_at = now(),
         password_changed_via = CASE l.origin WHEN 'email' THEN 'reset_email' ELSE 'admin_link' END,
         password_locked_at = NULL, updated_at = now()
   WHERE u.id = l.user_id;
  DELETE FROM public.sessions s WHERE s.user_id = l.user_id;
  RETURN l.user_id;
END
$fn$;

-- ---------------------------------------------------------------------------
-- "Forgot password?" (public; the api answers before it calls this, so nothing here can change the answer).
-- For an enabled account with this address: every open set-password link is replaced by one that works for 1 hour, and the
-- account is returned so the api can email it. For any other address: no row, and nothing changes.
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.request_password_reset(p_email text, p_token_hash text)
RETURNS TABLE (user_id uuid, email text, display_name text, expires_at timestamptz, tree_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  u public.users;
  v_expires timestamptz;
BEGIN
  SELECT * INTO u FROM public.users x WHERE x.email = lower(btrim(p_email)) AND x.disabled_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.account_links l SET revoked_at = now()
   WHERE l.kind = 'reset' AND l.user_id = u.id AND l.accepted_at IS NULL AND l.revoked_at IS NULL;
  INSERT INTO public.account_links (kind, token_hash, expires_at, user_id, origin)
  VALUES ('reset', p_token_hash, now() + interval '1 hour', u.id, 'email')
  RETURNING public.account_links.expires_at INTO v_expires;
  RETURN QUERY SELECT u.id, u.email, u.display_name, v_expires, (SELECT f.name FROM public.family_tree f);
END
$fn$;

-- ---------------------------------------------------------------------------
-- "Secure my account" links, one per "password changed" notice.
--
-- issue_secure_link: only in the same transaction as a password change (password_changed_at is this transaction's time), so
-- the app role cannot make one for an account whose password did not just change. The account's older secure link stops
-- working: the newest notice's link is the one that counts. Returns when it expires and where the notice goes (the account's
-- own address and name, and the tree's name), or no row (no such change in this transaction, or a disabled account).
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.issue_secure_link(p_user_id uuid, p_token_hash text)
RETURNS TABLE (expires_at timestamptz, email text, display_name text, tree_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  u public.users;
  v_expires timestamptz;
BEGIN
  SELECT * INTO u FROM public.users x
   WHERE x.id = p_user_id AND x.password_changed_at = now() AND x.disabled_at IS NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.account_links l SET revoked_at = now()
   WHERE l.kind = 'secure' AND l.user_id = p_user_id AND l.accepted_at IS NULL AND l.revoked_at IS NULL;
  INSERT INTO public.account_links (kind, token_hash, expires_at, user_id, origin)
  VALUES ('secure', p_token_hash, now() + interval '7 days', p_user_id, 'email')
  RETURNING public.account_links.expires_at INTO v_expires;
  RETURN QUERY SELECT v_expires, u.email, u.display_name, (SELECT f.name FROM public.family_tree f);
END
$fn$;

-- use_secure_link (public; the link is the credential, once): signs the account out everywhere, retires its open links, locks
-- it and makes a 1-hour set-password link that the api emails to the account's own address. Nobody can choose a password
-- here: whoever opened the link only locks the account, and the owner's mailbox gets the way back in. Unknown, used, expired
-- and revoked links, and a disabled account's, are all KS030.
CREATE FUNCTION kinship_auth.use_secure_link(p_token_hash text, p_reset_token_hash text)
RETURNS TABLE (user_id uuid, email text, display_name text, reset_expires_at timestamptz, tree_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  l public.account_links;
  u public.users;
  v_expires timestamptz;
BEGIN
  UPDATE public.account_links x SET accepted_at = now()
   WHERE x.token_hash = p_token_hash AND x.kind = 'secure'
     AND x.accepted_at IS NULL AND x.revoked_at IS NULL AND x.expires_at > now()
     AND EXISTS (SELECT 1 FROM public.users t WHERE t.id = x.user_id AND t.disabled_at IS NULL)
  RETURNING x.* INTO l;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_link' USING ERRCODE = 'KS030';
  END IF;
  UPDATE public.users x SET password_locked_at = now(), updated_at = now() WHERE x.id = l.user_id RETURNING x.* INTO u;
  DELETE FROM public.sessions s WHERE s.user_id = l.user_id;
  UPDATE public.account_links x SET revoked_at = now()
   WHERE x.kind IN ('reset', 'secure') AND x.user_id = l.user_id AND x.accepted_at IS NULL AND x.revoked_at IS NULL;
  INSERT INTO public.account_links (kind, token_hash, expires_at, user_id, origin)
  VALUES ('reset', p_reset_token_hash, now() + interval '1 hour', l.user_id, 'email')
  RETURNING public.account_links.expires_at INTO v_expires;
  RETURN QUERY SELECT u.id, u.email, u.display_name, v_expires, (SELECT f.name FROM public.family_tree f);
END
$fn$;

-- ---------------------------------------------------------------------------
-- The hourly clean-up (same as 0002) also deletes set-password and secure links that finished (used, revoked or expired)
-- more than 30 days ago. Invitations are kept: "Invited by" on the Users page reads the accepted ones.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kinship_auth.delete_expired_sessions() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH links AS (
    DELETE FROM public.account_links
     WHERE kind IN ('reset', 'secure')
       AND coalesce(accepted_at, revoked_at, expires_at) < now() - interval '30 days'
  ), gone AS (
    DELETE FROM public.sessions WHERE expires_at <= now() OR absolute_expires_at <= now() RETURNING 1
  ) SELECT count(*)::integer FROM gone
$fn$;

-- ---------------------------------------------------------------------------
-- Rights: the new functions for the app role only, by name.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz, timestamptz, text),
  kinship_auth.list_link_mail(),
  kinship_auth.request_password_reset(text, text),
  kinship_auth.issue_secure_link(uuid, text),
  kinship_auth.use_secure_link(text, text)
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
    'public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz, timestamptz, text), '
    'kinship_auth.list_link_mail(), kinship_auth.request_password_reset(text, text), '
    'kinship_auth.issue_secure_link(uuid, text), kinship_auth.use_secure_link(text, text) TO %I',
    app_role);
END
$$;
