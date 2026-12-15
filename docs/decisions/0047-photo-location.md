# 0047. Photos: where a photo was taken

- Status: **Accepted** (JC, step 59: phase 1 report and the answer "go with all other recommendations", with one change: a location
  can also be typed in after the upload, for a scanned photo). 59a is the API and migration 0035; 59b is the web interface.
- Date: 2026-12-15
- Amends: [0034 Photos](0034-photos-and-media.md) ("no GPS" is still true of every stored and served file, but the position read
  from the original may now be kept, apart from the file, when the uploader says so)
- Design: `design/kinship-backlog-and-rc-findings.md` (item 7, "Photo location"), `design/kinship-0.4.0-plan-and-status.md`
  (decisions 1, 2 and 4). Where this ADR and those differ, this ADR records what was built and why.
- Migration: 0035 (`media_locations`).

## Context

Testing 0.3.0-rc.1 (Nov 23) asked to keep where a photo was taken, so that 0.5 can place photos on a map with the Places library.
ADR 0034 drops every piece of metadata at upload, GPS above all, and the original is never stored, so a position not kept at upload
is gone for good. A position is also personal data about the people in the picture: where they live, where the children go to
school. So it is kept only by choice, coarsely by default, shown to few, and never for children.

## Decisions

### What is read, and when
- **The upload reads the GPS position from the original's EXIF**, with the date taken, before the metadata is dropped
  (`media/exif.ts`, the same checked-offset reader; questions 5 and 6): GPSLatitude and GPSLongitude (three rationals each) and their
  N/S and E/W references, nothing else (no altitude, direction or GPS time). A missing part, a zero denominator, minutes or seconds of
  60 or more, a value off the map and **exactly 0,0** (what a camera with no fix often writes) give no position. It never throws.
  JPEG, PNG and WebP alike.
- **Nothing is saved by the upload.** Its answer carries `suggestedLocation` (to 6 decimals, about 0.1 m), for the uploader only,
  like `suggestedTakenOn`. The stored and served files never carry it (ADR 0034, unchanged).
- **A location can also be typed in later** (JC's change to question 7): a scanned photo has none. The API takes any real position
  from the uploader at any time; the interface (59b) offers it in the photo viewer.

### Kept only by the uploader's choice, rounded unless exact
- `PUT /api/media/:id/location {latitude, longitude, exact}`. **The uploader only** (question 2), as a Member or admin; an admin may
  see and remove a location but never set one, having never seen the original.
- **Rounded to 2 decimals (about 1 km) unless `exact`**, by the API before it writes (half away from zero, in decimal, as Postgres
  rounds a numeric); `exact` keeps 6. **The unrounded value is never written otherwise**, and the database holds it so too: a CHECK
  refuses a row with `exact = false` and more than 2 decimals. Changing a location replaces it (back to rounded drops the exact one).
- 400 `invalid_location` for a position off the map, not a number, 0,0, or one that rounds to 0,0.

### Seen by few
- **The uploader and admins see and remove it** (decision 1); every other account is refused (403). The uploader keeps this after a
  role change; after their account is deleted (`uploaded_by` becomes null), only admins.
- **Its own table, so the database decides who reads it** (question 1): every signed-in account may read `media_files`, and
  row-level security cannot hide one column. `media_locations` has at most one row per photo, goes with the photo
  (`ON DELETE CASCADE`), and its policies are the rule above.
- **Never in a photo's info or a list** (`GET /api/media`, a person's photos, a tag's answer). The photo's `permissions.location`
  says whether the account may see it; the viewer asks `GET /api/media/:id/location`.
- Coordinates are never logged.

### Never for children
A **possible child** is a living person who is not certainly 18 or over: the youngest they could be counts (the shared
`certainlyAdult`, as for birthday reminders and the digest), and no birth date counts as possibly a child. The day it is judged on
is the earliest calendar day anywhere on Earth (UTC-12) on the database's clock, so nobody is counted older than they are wherever
the family lives, whatever the install's time zone. The dead always allow a location.
- **At upload** the position is offered only when the person the photo is uploaded to allows it. Otherwise it never leaves the server,
  and the answer says only `locationWithheld: true`, so the form can say why (question 3).
- **The answer to GET and PUT says `allowed`** (59b): false while the photo shows any possible child, so the viewer offers nothing.
- **Keeping one** is refused (409 `location_not_allowed`) while the photo shows any possible child.
- **Tagging a possible child** into a photo drops its location in the same transaction (question 4), also when the one tagging may
  not see it: the database function `kinship_drop_media_location()` (SECURITY DEFINER) does it for anyone who may change a person
  the photo shows, the same people who may tag.
- **A later change to someone in the photo** (a birth date removed or made later, "deceased" unticked) **hides** the location
  (`{location: null, allowed: false}`) until it allows it again (question 4). An edit somewhere else never deletes it.

### In the web interface (59b)
- **After an upload** whose picture carries a position, the date step also asks **"Keep this photo's location"**, off until ticked.
  Ticking it shows **"Exact place"** (also off) and the position exactly as it would be stored, in numbers: no map and no link to an
  outside one. Someone living gets a one-line note that this records where they were. The buttons then say **Save** (the date and
  the choice) and **Skip** (nothing). When the position was withheld, a line says it was not kept because the person may be under 18.
- **The photo viewer** has a **Location** line for the uploader and admins. The uploader gets **Add location** or **Change
  location**: latitude and longitude as decimal degrees (a pair copied from a map fills both), and "Exact place". Both get **Remove
  location…**, which asks first. An admin sees no line on someone else's photo that has none, since they cannot add one.
- **A photo of a possible child shows no line at all**, to anyone; a location stored earlier and hidden since is not mentioned.
- The date and the location are two requests. If the second fails, the date is saved, the error is shown, and saving again repeats both.

### Backups and restore
- The rows are in the encrypted database dump like every other table; the per-table counts and the fingerprint cover the new table
  without a code change. No files, so the files index and the sweeper are unchanged.
- An archive from before 0035 (0.3.0 is schema 24) restores, then the newer migrations add the empty table. Nothing in backup, test
  or restore names `media_locations`; if something ever does, it asks `to_regclass` first, as 0034 does.

## Consequences
- The privacy promise changes from "GPS is never kept" to "GPS is never kept in a photo file, and its position only by choice".
  The requirements doc ("GPS is always dropped") and the storage-encryption doc are stale until the `design/` mirror is updated.
- A backup can hold exact positions where an uploader chose them; `docs/backup-format.md` says so.
- 0.5 shows locations on a map and links them to Places; nothing is linked in 0.4.
