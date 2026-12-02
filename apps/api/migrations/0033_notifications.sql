-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0033: notifications (step 57; docs/decisions/0045-notifications.md). The whole schema of the bell, the birthday and
-- remembrance reminders and the weekly digest, so 57b and 57c add no migration.
--
--   * notifications       one row per account, per thing to tell it about (a birthday, a remembrance day, a digest). It holds
--                         ids and dates only, never a name or any text: the bell writes the words when it reads, joined to the
--                         people the reader may see. The unique key is what keeps a job that runs twice, or in two api
--                         containers, from telling anyone twice: the job inserts with ON CONFLICT DO NOTHING and queues the
--                         email in the same transaction only when the insert won. The update notice is not stored (it is
--                         computed from update_check and the account's dismissed version).
--   * users.notify_*      the account's own choices. NULL means "follow the install default"; the defaults live in app_settings
--                         under notifications.* and are read through notification_defaults().
--   * functions           everything the app role does with these goes through kinship_auth functions: the page of items, the
--                         unread count, mark read, the account's settings and the install defaults. One more, owner-only,
--                         prunes old rows (called by the job in 57b with the api's clock).
--   * notification_can_see_person(user, person): the ONE place that decides whether a notification may mention a person to an
--                         account. Today every enabled account may read the whole tree, so it is true for any real person; the
--                         release that hides living people (0.6) changes this function and nothing else.
--
-- Clocks: created_at and read_at are the database's now(), as for every row an account's own request writes; the job passes the
-- api's clock for its own comparisons (the prune takes it as a parameter, as the outbox does since 0027).
-- Expand only: one new table, six new nullable columns on users, functions added. Nothing existing changes.

-- ---------------------------------------------------------------------------
-- Table. No grants and row-level security with no policy: the app role reaches it only through the functions below.
-- ---------------------------------------------------------------------------
CREATE TABLE notifications (
  id                uuid        PRIMARY KEY DEFAULT uuidv7(),
  user_id           uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind              text        NOT NULL CHECK (kind IN ('birthday', 'remembrance', 'digest')),
  -- NULL only for a digest.
  subject_person_id uuid        REFERENCES people (id) ON DELETE CASCADE,
  -- The day it is about: the birthday or the day of passing in the year it falls, or the Monday of the digest's week.
  occurrence_date   date        NOT NULL,
  -- How far ahead it was sent: on the day, one day before, a week before; a digest is 'week'.
  lead              text        NOT NULL CHECK (lead IN ('day', '1d', '1w', 'week')),
  -- Whether it shows in the bell. A row can exist only to record an email that was sent.
  in_app            boolean     NOT NULL DEFAULT true,
  emailed_at        timestamptz,
  read_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notifications_digest_shape CHECK ((kind = 'digest') = (subject_person_id IS NULL) AND (kind = 'digest') = (lead = 'week'))
);

-- A second row for the same thing cannot exist (NULL subjects count as equal: a digest has none).
CREATE UNIQUE INDEX notifications_once_idx
  ON notifications (user_id, kind, subject_person_id, occurrence_date, lead) NULLS NOT DISTINCT;
-- The bell: this account's newest items; and the unread count.
CREATE INDEX notifications_user_new_idx ON notifications (user_id, created_at DESC, id DESC) WHERE in_app;
CREATE INDEX notifications_user_unread_idx ON notifications (user_id) WHERE in_app AND read_at IS NULL;
CREATE INDEX notifications_occurrence_idx ON notifications (occurrence_date);

-- Enabled, not forced: the owner role (the job, backups) works with every row; the app role has no policy and no grant.
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- The account's own choices. NULL = follow the install default.
-- ---------------------------------------------------------------------------
ALTER TABLE users
  ADD COLUMN notify_birthday_lead   text    CHECK (notify_birthday_lead IN ('none', 'day', '1d', '1w')),
  ADD COLUMN notify_birthday_in_app boolean,
  ADD COLUMN notify_birthday_email  boolean,
  ADD COLUMN notify_remembrance_in_app boolean,
  ADD COLUMN notify_remembrance_email  boolean,
  ADD COLUMN notify_digest          boolean;

-- ---------------------------------------------------------------------------
-- May a notification to this account mention this person? Internal (the job and the readers below).
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.notification_can_see_person(p_user uuid, p_person uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM public.users u, public.people p
     WHERE u.id = p_user AND u.disabled_at IS NULL AND u.role IS NOT NULL
       AND p.id = p_person AND NOT p.is_placeholder);
$fn$;

-- ---------------------------------------------------------------------------
-- The signed-in account's items, newest first, a page at a time (keyset on created_at and id; both parts or neither; at most
-- 100 a page). Only what shows in the bell and only people the account may see. `years` is the age being turned, or the number
-- of years since a passing, worked out from the year of the date and the year of the occurrence.
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.notifications_page(p_limit integer, p_before_at timestamptz, p_before_id uuid)
RETURNS TABLE (id uuid, created_at timestamptz, kind text, lead text, occurrence_date date, read_at timestamptz,
               person_id uuid, given_name text, surname text, second_surname text, married_surname text, name_prefix text,
               name_suffix text, nickname text, years integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_me uuid := public.kinship_user_id();
BEGIN
  IF v_me IS NULL OR public.kinship_role() IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  IF (p_before_at IS NULL) <> (p_before_id IS NULL) THEN
    RAISE EXCEPTION 'a cursor needs both its time and its id';
  END IF;
  RETURN QUERY
    SELECT n.id, n.created_at, n.kind, n.lead, n.occurrence_date, n.read_at,
           p.id, p.given_name, p.surname, p.second_surname, p.married_surname, p.name_prefix, p.name_suffix, p.nickname,
           CASE n.kind
             WHEN 'birthday' THEN extract(year FROM n.occurrence_date)::integer - left(p.birth_date::text, 4)::integer
             WHEN 'remembrance' THEN extract(year FROM n.occurrence_date)::integer - left(p.death_date::text, 4)::integer
           END
      FROM public.notifications n
      LEFT JOIN public.people p ON p.id = n.subject_person_id
     WHERE n.user_id = v_me AND n.in_app
       AND (n.subject_person_id IS NULL OR kinship_auth.notification_can_see_person(v_me, n.subject_person_id))
       AND (p_before_at IS NULL OR (n.created_at, n.id) < (p_before_at, p_before_id))
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT greatest(1, least(coalesce(p_limit, 20), 100));
END
$fn$;

-- The number of unread items (what the bell's badge shows), counting only what the page would show.
CREATE FUNCTION kinship_auth.notifications_unread_count()
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := public.kinship_user_id();
BEGIN
  IF v_me IS NULL OR public.kinship_role() IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  RETURN (SELECT count(*)::integer
            FROM public.notifications n
           WHERE n.user_id = v_me AND n.in_app AND n.read_at IS NULL
             AND (n.subject_person_id IS NULL OR kinship_auth.notification_can_see_person(v_me, n.subject_person_id)));
END
$fn$;

-- Marks the account's own items read: the given ids, or every unread one when the list is NULL. Other accounts' ids are ignored.
-- Returns how many it changed.
CREATE FUNCTION kinship_auth.notifications_mark_read(p_ids uuid[])
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := public.kinship_user_id();
  v_count integer;
BEGIN
  IF v_me IS NULL OR public.kinship_role() IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  UPDATE public.notifications n SET read_at = now()
   WHERE n.user_id = v_me AND n.read_at IS NULL AND (p_ids IS NULL OR n.id = ANY (p_ids));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;

-- ---------------------------------------------------------------------------
-- The install's defaults (app_settings, SuperAdmin-only to read directly) and the account's own choices. The defaults are
-- those of decision 15: birthdays in the bell on the day, email reminders off, remembrance days off, no digest. The value of a
-- key that is missing or of the wrong kind is the built-in default.
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.notification_defaults()
RETURNS TABLE (birthday_lead text, birthday_in_app boolean, birthday_email boolean, remembrance_in_app boolean,
               remembrance_email boolean, digest boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_lead text;
BEGIN
  IF public.kinship_user_id() IS NULL OR public.kinship_role() IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  SELECT s.value #>> '{}' INTO v_lead FROM public.app_settings s
   WHERE s.key = 'notifications.birthday_lead' AND jsonb_typeof(s.value) = 'string';
  RETURN QUERY SELECT
    CASE WHEN v_lead IN ('none', 'day', '1d', '1w') THEN v_lead ELSE 'day' END,
    coalesce((SELECT (s.value)::boolean FROM public.app_settings s
               WHERE s.key = 'notifications.birthday_in_app' AND jsonb_typeof(s.value) = 'boolean'), true),
    coalesce((SELECT (s.value)::boolean FROM public.app_settings s
               WHERE s.key = 'notifications.birthday_email' AND jsonb_typeof(s.value) = 'boolean'), false),
    coalesce((SELECT (s.value)::boolean FROM public.app_settings s
               WHERE s.key = 'notifications.remembrance_in_app' AND jsonb_typeof(s.value) = 'boolean'), false),
    coalesce((SELECT (s.value)::boolean FROM public.app_settings s
               WHERE s.key = 'notifications.remembrance_email' AND jsonb_typeof(s.value) = 'boolean'), false),
    coalesce((SELECT (s.value)::boolean FROM public.app_settings s
               WHERE s.key = 'notifications.digest' AND jsonb_typeof(s.value) = 'boolean'), false);
END
$fn$;

-- The signed-in account's own choices; NULL = follow the default.
CREATE FUNCTION kinship_auth.notification_settings()
RETURNS TABLE (birthday_lead text, birthday_in_app boolean, birthday_email boolean, remembrance_in_app boolean,
               remembrance_email boolean, digest boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.kinship_user_id() IS NULL OR public.kinship_role() IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  RETURN QUERY
    SELECT u.notify_birthday_lead, u.notify_birthday_in_app, u.notify_birthday_email, u.notify_remembrance_in_app,
           u.notify_remembrance_email, u.notify_digest
      FROM public.users u WHERE u.id = public.kinship_user_id();
END
$fn$;

-- Replaces all six choices at once (the settings form sends them all); NULL puts one back to "follow the default".
CREATE FUNCTION kinship_auth.set_notification_settings(
  p_birthday_lead text, p_birthday_in_app boolean, p_birthday_email boolean, p_remembrance_in_app boolean,
  p_remembrance_email boolean, p_digest boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.kinship_user_id() IS NULL OR public.kinship_role() IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'KS010';
  END IF;
  IF p_birthday_lead IS NOT NULL AND p_birthday_lead NOT IN ('none', 'day', '1d', '1w') THEN
    RAISE EXCEPTION 'invalid_notification_lead' USING ERRCODE = 'KS051';
  END IF;
  UPDATE public.users u
     SET notify_birthday_lead = p_birthday_lead, notify_birthday_in_app = p_birthday_in_app,
         notify_birthday_email = p_birthday_email, notify_remembrance_in_app = p_remembrance_in_app,
         notify_remembrance_email = p_remembrance_email, notify_digest = p_digest, updated_at = now()
   WHERE u.id = public.kinship_user_id();
END
$fn$;

-- ---------------------------------------------------------------------------
-- Old rows. Owner only (the job calls it with the api's clock; nobody else has the right): everything whose day is more than
-- 90 days before p_now, read or not. Returns how many it deleted.
-- ---------------------------------------------------------------------------
CREATE FUNCTION kinship_auth.prune_notifications(p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.notifications n WHERE n.occurrence_date < (p_now - interval '90 days')::date;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;

-- ---------------------------------------------------------------------------
-- Rights, in the 0029 pattern: nobody by default, then the app role for what an account's own request needs. The two internal
-- functions (can_see_person, prune) stay with the owner.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  kinship_auth.notification_can_see_person(uuid, uuid),
  kinship_auth.notifications_page(integer, timestamptz, uuid),
  kinship_auth.notifications_unread_count(),
  kinship_auth.notifications_mark_read(uuid[]),
  kinship_auth.notification_defaults(),
  kinship_auth.notification_settings(),
  kinship_auth.set_notification_settings(text, boolean, boolean, boolean, boolean, boolean),
  kinship_auth.prune_notifications(timestamptz)
FROM PUBLIC;

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION kinship_auth.notifications_page(integer, timestamptz, uuid), '
    'kinship_auth.notifications_unread_count(), kinship_auth.notifications_mark_read(uuid[]), '
    'kinship_auth.notification_defaults(), kinship_auth.notification_settings(), '
    'kinship_auth.set_notification_settings(text, boolean, boolean, boolean, boolean, boolean) TO %I',
    app_role);
  -- The default privileges (0001) give the app role every new table; this one is reached through the functions only.
  EXECUTE format('REVOKE ALL ON notifications FROM %I', app_role);
END
$$;
