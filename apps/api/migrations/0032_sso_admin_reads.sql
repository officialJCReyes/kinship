-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0032: what Admin → Users and the account events need from single sign-on (step 56b; docs/decisions/0044-single-sign-on.md).
-- New functions only: no table, column or row changes, so nothing the 0.3.0 app relies on changes.
--
--   * sso_account_flags(p_issuer): for every account, whether it has an identity of the configured issuer, and (for a
--     SuperAdmin only) whether it has a local password. Booleans only: the app role still cannot read user_identities or
--     users.password_hash. A Family Admin gets has_local_password NULL. Anyone else: KS010.
--   * change_account_role: replaced with the same signature. When the api says group mapping is on (the transaction-local
--     setting kinship.sso_role_issuer holds the configured issuer), an account with an identity of that issuer is refused with
--     KS050 role_set_by_provider: its role comes from the provider's groups at every sign-in and would be overwritten. With the
--     setting unset (mapping off, or the 0.3.0 app) it behaves exactly as in 0019. The lock order (require_admin, the
--     last-SuperAdmin lock, the account row) and the last-SuperAdmin guard are unchanged.
--   * account_events_page(p_limit, p_before_at, p_before_id): the events, newest first, a page at a time (keyset cursor on
--     created_at and id, at most 200 a page). SuperAdmin only. It replaces account_events_recent (0031), which is dropped.
--
-- Error codes: KS010 forbidden, KS050 role_set_by_provider (new).

-- ---------------------------------------------------------------------------
-- Flags for Admin → Users.
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.sso_account_flags(p_issuer text)
RETURNS TABLE (user_id uuid, has_identity boolean, has_local_password boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM kinship_auth.require_admin();
  RETURN QUERY
    SELECT u.id,
           EXISTS (SELECT 1 FROM public.user_identities i WHERE i.user_id = u.id AND i.issuer = p_issuer),
           CASE WHEN a.p_role = 'superadmin' THEN u.password_hash IS NOT NULL END
      FROM public.users u;
END
$fn$;

-- ---------------------------------------------------------------------------
-- Role change (as 0019), refusing an account whose role the provider sets.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kinship_auth.change_account_role(p_user_id uuid, p_role text, p_expected text)
RETURNS TABLE (previous_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  a record;
  v_role text;
  v_issuer text := nullif(current_setting('kinship.sso_role_issuer', true), '');
BEGIN
  SELECT * INTO a FROM kinship_auth.require_admin();
  PERFORM kinship_auth.lock_superadmins();
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'KS025';
  END IF;
  IF a.p_id = p_user_id THEN
    RAISE EXCEPTION 'self_not_allowed' USING ERRCODE = 'KS045';
  END IF;
  IF NOT kinship_auth.can_change_role_for(a.p_role, v_role, p_role) THEN
    RAISE EXCEPTION 'role_not_allowed' USING ERRCODE = 'KS020';
  END IF;
  -- Group mapping is on and the provider sets this account's role. Read under the last-SuperAdmin lock, which every SSO
  -- sign-in also takes, so an identity linked at the same moment cannot slip past.
  IF v_issuer IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.user_identities i WHERE i.user_id = p_user_id AND i.issuer = v_issuer) THEN
    RAISE EXCEPTION 'role_set_by_provider' USING ERRCODE = 'KS050';
  END IF;
  IF v_role = 'superadmin' AND p_role <> 'superadmin' AND kinship_auth.other_active_superadmins(p_user_id) = 0 THEN
    RAISE EXCEPTION 'last_superadmin' USING ERRCODE = 'KS044';
  END IF;
  IF v_role IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'account_role_changed' USING ERRCODE = 'KS046';
  END IF;
  IF v_role <> p_role THEN
    UPDATE public.users u SET role = p_role, updated_at = now() WHERE u.id = p_user_id;
  END IF;
  RETURN QUERY SELECT v_role;
END
$fn$;

-- ---------------------------------------------------------------------------
-- The account events, a page at a time. The cursor is the last row of the page before (its created_at and id); both or
-- neither. Newest first; two events at the same moment are ordered by id, so no row is skipped or repeated.
-- ---------------------------------------------------------------------------
DROP FUNCTION kinship_auth.account_events_recent(integer);

CREATE FUNCTION kinship_auth.account_events_page(p_limit integer, p_before_at timestamptz, p_before_id uuid)
RETURNS TABLE (id uuid, created_at timestamptz, user_id uuid, display_name text, kind text, from_role text, to_role text,
               detail text, issuer text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
BEGIN
  PERFORM kinship_auth.require_superadmin();
  IF (p_before_at IS NULL) <> (p_before_id IS NULL) THEN
    RAISE EXCEPTION 'a cursor needs both its time and its id';
  END IF;
  RETURN QUERY
    SELECT e.id, e.created_at, e.user_id, u.display_name, e.kind, e.from_role, e.to_role, e.detail, e.issuer
      FROM public.account_events e JOIN public.users u ON u.id = e.user_id
     WHERE p_before_at IS NULL OR (e.created_at, e.id) < (p_before_at, p_before_id)
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT greatest(1, least(coalesce(p_limit, 50), 200));
END
$fn$;

-- ---------------------------------------------------------------------------
-- Rights, in the 0029 pattern: nobody by default, then the app role for the two new functions. change_account_role keeps
-- the rights it had (CREATE OR REPLACE does not change them).
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  kinship_auth.sso_account_flags(text),
  kinship_auth.account_events_page(integer, timestamptz, uuid)
FROM PUBLIC;

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION kinship_auth.sso_account_flags(text), '
    'kinship_auth.account_events_page(integer, timestamptz, uuid) TO %I',
    app_role);
END
$$;
