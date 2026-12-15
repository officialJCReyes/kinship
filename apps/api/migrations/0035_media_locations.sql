-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0035: a photo's location (step 59, ADR 0047, amends ADR 0034).
--
--   * media_locations    at most one row per photo: where it was taken, in signed degrees. Kept only when the uploader says so,
--                        from the picture's GPS at upload or typed in later. It is never written into the stored or served file
--                        (those carry no metadata at all, ADR 0034).
--   * rounded unless exact: with exact = false the position has at most 2 decimals (about 1 km). The API rounds before it writes;
--                        a CHECK makes the database refuse an unrounded value too. An exact position has at most 6 decimals.
--   * it goes with the photo (ON DELETE CASCADE), so deleting a photo, or a person whose photos show only them, takes it along.
--   * kinship_drop_media_location(): when someone who may be under 18 is tagged in a photo, the API drops its location. The one
--                        tagging may not see it, so the drop is a SECURITY DEFINER function, allowed to anyone who may change a
--                        person the photo shows (the same people who may tag).
--
-- Who may do what (row-level security, enabled, not forced on the owner, as 0022 and 0034 do for the photo tables). Every signed-in
-- account may see a photo; its location is the uploader's to share, so it has its own table where the database decides who reads
-- it (a column of media_files could not be hidden):
--   read          admins, and the photo's uploader.
--   keep / change the photo's uploader, as a Member or admin (a User cannot upload).
--   remove        admins, and the photo's uploader.
-- The API checks the rule about children on top: never kept, offered or shown for a photo of a living person who may be under 18.
--
-- Additive only (expand): one new table and one new function. The previous release never reads them; on a downgrade the photos
-- are unchanged.

CREATE TABLE media_locations (
  media_id   uuid         PRIMARY KEY REFERENCES media_files (id) ON DELETE CASCADE,
  latitude   numeric(8,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude  numeric(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  -- false: rounded to 2 decimals, and the database holds it to that.
  exact      boolean      NOT NULL,
  created_at timestamptz  NOT NULL DEFAULT now(),
  updated_at timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT media_locations_not_null_island CHECK (NOT (latitude = 0 AND longitude = 0)),
  CONSTRAINT media_locations_rounded CHECK (
    exact OR (latitude = round(latitude, 2) AND longitude = round(longitude, 2))
  )
);

ALTER TABLE media_locations ENABLE ROW LEVEL SECURITY;

-- Is the signed-in account this photo's uploader? (media_files is readable by every signed-in account.)
CREATE POLICY media_locations_select ON media_locations FOR SELECT
  USING (
    (SELECT public.kinship_is_admin())
    OR EXISTS (SELECT 1 FROM public.media_files m
                WHERE m.id = media_locations.media_id AND m.uploaded_by = public.kinship_user_id())
  );
CREATE POLICY media_locations_insert ON media_locations FOR INSERT
  WITH CHECK (
    (SELECT public.kinship_role()) IN ('superadmin', 'familyadmin', 'member')
    AND EXISTS (SELECT 1 FROM public.media_files m
                 WHERE m.id = media_locations.media_id AND m.uploaded_by = public.kinship_user_id())
  );
CREATE POLICY media_locations_update ON media_locations FOR UPDATE
  USING (
    (SELECT public.kinship_role()) IN ('superadmin', 'familyadmin', 'member')
    AND EXISTS (SELECT 1 FROM public.media_files m
                 WHERE m.id = media_locations.media_id AND m.uploaded_by = public.kinship_user_id())
  )
  WITH CHECK (
    (SELECT public.kinship_role()) IN ('superadmin', 'familyadmin', 'member')
    AND EXISTS (SELECT 1 FROM public.media_files m
                 WHERE m.id = media_locations.media_id AND m.uploaded_by = public.kinship_user_id())
  );
CREATE POLICY media_locations_delete ON media_locations FOR DELETE
  USING (
    (SELECT public.kinship_is_admin())
    OR EXISTS (SELECT 1 FROM public.media_files m
                WHERE m.id = media_locations.media_id AND m.uploaded_by = public.kinship_user_id())
  );

-- Drops a photo's location for someone who may tag a person in it. True when there was one. Refuses (false, nothing dropped) an
-- account that may change nobody the photo shows.
CREATE FUNCTION public.kinship_drop_media_location(p_media uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  gone integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.media_people mp
                  WHERE mp.media_id = p_media AND public.kinship_can_edit_person_id(mp.person_id)) THEN
    RETURN false;
  END IF;
  DELETE FROM public.media_locations WHERE media_id = p_media;
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone > 0;
END
$fn$;
REVOKE ALL ON FUNCTION public.kinship_drop_media_location(uuid) FROM PUBLIC;

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  -- New tables start with every privilege for the app role (0001's default privileges); take them back, then give what is needed.
  EXECUTE format('REVOKE ALL ON media_locations FROM %I', app_role);
  EXECUTE format('GRANT SELECT, DELETE ON media_locations TO %I', app_role);
  EXECUTE format('GRANT INSERT (media_id, latitude, longitude, exact) ON media_locations TO %I', app_role);
  EXECUTE format('GRANT UPDATE (latitude, longitude, exact, updated_at) ON media_locations TO %I', app_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.kinship_drop_media_location(uuid) TO %I', app_role);
END
$$;
