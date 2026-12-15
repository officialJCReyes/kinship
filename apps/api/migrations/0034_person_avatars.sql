-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- 0034: a per-person crop of the profile photo (step 58b, ADR 0046).
--
--   * person_avatars     at most one row per person: the square of their profile photo that makes their round picture, and the
--                        small encrypted file cut from it. The square is in pixels of the photo's stored full-size variant (at most
--                        2400 px, media_files.width and height). The photo itself, its own avatar and the Media grid thumbnail
--                        never change: the crop is a separate 192 px file, named by storage_id like every other file, sealed
--                        with the key in key_id. No row means "the automatic crop": the avatar made at upload is shown.
--                        Every saved crop is a new row with a new id, so the picture's address changes with it and a browser may
--                        keep it for a year.
--   * the crop belongs to THAT photo of THAT person. A composite foreign key to media_people drops it when the person is untagged
--     or the photo is deleted, and a trigger on people drops it when the profile photo changes or is removed (in a trigger, not
--     in the API, so no way of changing the photo can leave a crop of another picture behind). Its file is then an orphan, and
--     the hourly sweeper removes it.
--   * kinship_media_storage_ids() and kinship_media_key_ids() now name the crop files too, so the sweeper keeps them and the
--     start-up key check sees their key.
--
-- Who may do what (row-level security, enabled, not forced on the owner, as 0022 does for the photo tables):
--   read          every signed-in account, as photos (ADR 0034).
--   save / reset  whoever may change that person (kinship_can_edit_person_id), the same rule as setting the profile photo. A new
--                 row must be of the person's CURRENT profile photo, and the square must fit inside it.
--
-- Additive only (expand): one new table, one new trigger, two functions replaced with the same signature. The previous release
-- never reads the table; on a downgrade its photos still show (with the automatic crop).

CREATE TABLE person_avatars (
  person_id  uuid        PRIMARY KEY REFERENCES people (id) ON DELETE CASCADE,
  -- A new one for every saved crop: the address of the picture.
  id         uuid        NOT NULL UNIQUE DEFAULT uuidv7(),
  media_id   uuid        NOT NULL,
  -- The square, in pixels of the full-size variant.
  x          integer     NOT NULL CHECK (x >= 0),
  y          integer     NOT NULL CHECK (y >= 0),
  size       integer     NOT NULL CHECK (size BETWEEN 1 AND 100000),
  -- The crop's own encrypted file: 128 random bits as 32 hex characters, and its bytes on disk.
  storage_id text        NOT NULL UNIQUE CHECK (storage_id ~ '^[0-9a-f]{32}$'),
  bytes      bigint      NOT NULL CHECK (bytes > 0),
  key_id     text        NOT NULL CHECK (key_id ~ '^[0-9a-f]{16}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT person_avatars_linked_fk
    FOREIGN KEY (media_id, person_id) REFERENCES media_people (media_id, person_id) ON DELETE CASCADE
);
CREATE INDEX person_avatars_media_idx ON person_avatars (media_id);

-- The profile photo changed (another photo, or none): the crop of the old one goes. SECURITY DEFINER because the change can come
-- from a cascade (a photo deleted or unlinked) that the signed-in account's own policies would not let it follow.
CREATE FUNCTION public.kinship_drop_stale_avatar() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  DELETE FROM public.person_avatars WHERE person_id = NEW.id;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION public.kinship_drop_stale_avatar() FROM PUBLIC;

CREATE TRIGGER people_drop_stale_avatar
  AFTER UPDATE OF photo_media_id ON people
  FOR EACH ROW WHEN (OLD.photo_media_id IS DISTINCT FROM NEW.photo_media_id)
  EXECUTE FUNCTION public.kinship_drop_stale_avatar();

-- The crop files are files in use, sealed with a key, like the photos' own.
CREATE OR REPLACE FUNCTION public.kinship_media_key_ids() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$ SELECT key_id FROM public.media_files UNION SELECT key_id FROM public.person_avatars $fn$;

CREATE OR REPLACE FUNCTION public.kinship_media_storage_ids() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT storage_id FROM public.media_files
  UNION ALL SELECT avatar_storage_id FROM public.media_files
  UNION ALL SELECT storage_id FROM public.person_avatars
$fn$;

ALTER TABLE person_avatars ENABLE ROW LEVEL SECURITY;

CREATE POLICY person_avatars_select ON person_avatars FOR SELECT
  USING ((SELECT public.kinship_role()) IS NOT NULL);
CREATE POLICY person_avatars_insert ON person_avatars FOR INSERT
  WITH CHECK (
    public.kinship_can_edit_person_id(person_avatars.person_id)
    AND EXISTS (
      SELECT 1 FROM public.people p
       WHERE p.id = person_avatars.person_id AND p.photo_media_id = person_avatars.media_id)
    AND EXISTS (
      SELECT 1 FROM public.media_files m
       WHERE m.id = person_avatars.media_id
         AND person_avatars.x + person_avatars.size <= m.width
         AND person_avatars.y + person_avatars.size <= m.height)
  );
CREATE POLICY person_avatars_delete ON person_avatars FOR DELETE
  USING (public.kinship_can_edit_person_id(person_avatars.person_id));

DO $$
DECLARE
  app_role text := current_setting('kinship.app_role', true);
BEGIN
  IF app_role IS NULL OR app_role = '' THEN
    RAISE EXCEPTION 'kinship.app_role is not set; run migrations through the KinShip migration runner';
  END IF;
  -- New tables start with every privilege for the app role (0001's default privileges); take them back, then give what is needed.
  -- No UPDATE: a new crop is a new row.
  EXECUTE format('REVOKE ALL ON person_avatars FROM %I', app_role);
  EXECUTE format('GRANT SELECT, DELETE ON person_avatars TO %I', app_role);
  EXECUTE format(
    'GRANT INSERT (person_id, media_id, x, y, size, storage_id, bytes, key_id) ON person_avatars TO %I', app_role);
END
$$;
