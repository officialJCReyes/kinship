# 0046. Photos: tag a person in any family photo, and a per-person crop

- Status: **Accepted; built** (JC, step 58: phase 1 report and the answer "go with all recommendations"). 58a is tagging and
  choosing any family photo as a profile photo, with no migration. 58b is migration 0034, the per-person crop and its picture,
  and the API. 58c is the crop dialog and where it opens.
- Date: 2026-12-14
- Amends: [0034 Photos](0034-photos-and-media.md) (who a photo shows, and which photos can be a profile photo)
- Design: `design/kinship-backlog-and-rc-findings.md` (items 3b and 5, "Non-destructive crop"), `design/kinship-0.4.0-plan-and-status.md`
  (decisions 5 and 6). Where this ADR and those differ, this ADR records what was built and why.
- Migration: none for 58a; 0034 (`person_avatars`) in 58b.

## Context

Testing 0.3.0-rc.1 (Nov 23) asked for any family photo to be usable as someone's profile photo, and for a crop that does not
change the photo. Since 0021 a profile photo must be one of the person's own linked photos (a composite foreign key), and only
an upload links a photo to a person. So picking any family photo needs a way to say "this person is in this photo" first.

## Decisions

### Tagging (58a)
- **`POST /api/media/:id/people {personId}`** links a person to a photo. **The rule is the person's, `canEditPerson`**
  (decision 6): admins anyone, a Member their own person and the people in their line they added, a User and the signed-out
  never. Who uploaded the photo does not matter. 201 when the tag is new, **200 when the person was already in it** (not an
  error), with the photo as `GET /api/people/:id/photos` shows it. 404 `photo_not_found` or `person_not_found`; **a placeholder
  is never tagged** (404 `person_not_found`, as #271 decided for parents).
- **No migration and no SECURITY DEFINER function.** The plan expected a tagging function in 0034, on the belief that
  `media_people` was written only through functions. It is not: since 0021 the app role has `INSERT` on `media_people`, and
  row-level security checks `kinship_can_edit_person_id(person_id)`, the same question the API asks. A test proves that an
  insert past the API is refused by row-level security.
- **Untagging** is the existing `DELETE /api/people/:id/photos/:mediaId` (it already clears the profile photo when it was that
  one).
- **Side effects, by design:** a Member tagged into a photo may change its date taken (ADR 0034: "anyone who may change a person
  the photo shows"), but deleting it stays with admins and the uploader. Deleting a person deletes only the photos that show
  **only** them, so a tagged photo outlives the person who uploaded it. The weekly digest counts photos by upload date, so a tag
  on an older photo never notifies anyone (decided, question 7).
- **Privacy:** no extra rule for living people under 18 (decided, question 6). Photos are visible to every signed-in account
  (ADR 0034), and only someone who may change a person can tag them. Location rules belong to step 59 (ADR 0047).

### Choosing a person: `GET /api/people?editable=true`
- The tagging picker offers only the people the account may change. The people search takes `editable=true`, which adds
  `kinship_can_edit_person(id, created_by)` (the people UPDATE policy's own function, 0005). The API still checks the tag itself.

### In the web interface (58a)
- **The Media viewer** (and the profile's viewer, the same dialog) gets **"Tag a person…"** and **"Use as profile photo of…"**
  for admins and Members (decision 5, question 3). Both open a person picker limited as above; "Tag a person…" leaves out the
  people already in the photo. "Use as profile photo of…" tags first when the person is not in it yet, then sets it. A User sees
  neither.
- **The camera menu** on the profile and the person panel: "Choose from their photos" becomes **"Choose a photo"**, with two
  views: **Photos of {name}** (first, when there are any) and **All family photos**. Picking a family photo the person is not
  in tags them, then sets it. The item is greyed out only while the whole family has no photo.
- 58c adds: any new profile photo opens the crop dialog with the automatic crop filled in.

### The per-person crop (58b, migration 0034)
- **The crop is the person's, never the photo's** (decision 5, "non-destructive"). A separate table, `person_avatars`
  (question 1), holds at most one row per person: the square `x`, `y`, `size` in pixels of the photo's **full-size variant**
  (at most 2400 px, the photo's `width` and `height`), and a **192 px picture cut from it, a file of its own**: encrypted with
  the current key like every other file (ADR 0033), named by `storage_id`, with its `bytes` and `key_id`. The photo, its own
  avatar and the Media grid thumbnail never change, and one person's crop changes nobody else's picture. **No row is the
  automatic crop**: the photo's own avatar, made at upload, is shown, as before 0.4.0.
- **Each saved crop is a new row with a new `id`**, and that id is the picture's address (`GET /api/avatars/:id`). So the
  picture can be cached for a year like a photo's, and a new crop is never hidden behind an old cached one.
- **A crop belongs to that photo of that person, and the database keeps it so.** A composite foreign key to `media_people`
  drops it when the person is untagged or the photo is deleted; a trigger on `people` (SECURITY DEFINER, since the change can
  come from those cascades) drops it when the profile photo changes or is removed. Setting the same photo again keeps it. The
  row-level security INSERT policy refuses a crop of anything but the person's **current** profile photo, or a square that does
  not fit inside it. The app role may read, insert and delete, never update (a new crop is a new row).
- **Who:** read, every signed-in account (as photos, ADR 0034); save and reset, `canEditPerson` (the rule for setting a profile
  photo). No extra rule for minors (question 6).
- **The API:**
  - `GET /api/people/:id/avatar-crop` answers the saved crop, or the automatic one (`automatic: true`): sharp's `attention`
    strategy (the one the upload's avatar used) run on the full-size variant with a square as big as its short side, read back
    from the offsets sharp reports. 404 `photo_not_found` without a profile photo.
  - `PUT` `{mediaId, x, y, size}` saves one: whole pixels, inside the photo, at least **96 px** (question 2), or the short side
    when the photo is smaller. 400 `invalid_crop` otherwise; **409 `photo_changed`** when `mediaId` is not the profile photo
    any more (checked before the work, and again with the person's row locked before the save). The picture is cut in the same
    one-at-a-time queue as uploads, written before the commit (a rollback leaves only an orphan) and the last crop's file is
    removed after it.
  - `DELETE` goes back to automatic (204, also when it already was).
  - `GET /api/avatars/:id` serves the picture with the photos' headers and in their rate-limit bucket.
  - **Every person the API sends carries `avatarId`** (people, the tree, the relationship answer, a photo's people), read with
    the person in the same query. `null` means "show `/api/media/:photoMediaId/avatar`", as today.
- **Files:** deleting a photo removes its crops' files with its own; deleting a person removes their crop's file. A crop dropped
  by the trigger or by untagging leaves its file to the hourly sweeper: `kinship_media_storage_ids()` and
  `kinship_media_key_ids()` now name the crop files and their keys, so the sweeper keeps a live crop and the start-up key check
  sees its key.
- **Backups and restore:** a backup with files carries the crop files and counts them in the manifest; the test of a backup
  checks they are covered. An archive from before 0034 (0.3.0 is schema 24) has no `person_avatars` table until its newer
  migrations run, and SQL that names a missing table fails, so every query of the crops in backup, test and restore asks
  `to_regclass('public.person_avatars')` first (the restore's files check, inside psql, with `\gexec`).

### The crop dialog (58c)
- **One dialog for the whole app**, mounted once beside the routes (`CropProvider`; `useOpenCrop()` opens it). So a flow whose
  own dialog has already closed (the viewer, the tag picker, a grid's Photo actions) can still open it after its change.
- **The window:** the full-size variant behind a square window (at most 280 px, narrower on a phone), darkened outside the circle
  that becomes the picture. The photo follows a drag (pointer events, so mouse, pen and touch alike), so the square moves the other
  way; the **Zoom** slider runs from the whole short side to the smallest crop (96 px, or the short side of a smaller photo),
  around the square's centre. The window takes the keyboard: the **arrow keys** move a fiftieth of the square (Shift five times as
  far), **+** and **−** zoom. The maths is pure (`lib/crop.ts`) and always gives whole pixels inside the photo, the square the
  API accepts.
- **Save crop** sends the square for the photo it was opened on (`PUT`, 409 `photo_changed` is shown in words). **Save with
  nothing moved sends nothing**: an automatic crop stays automatic (no file is made), and a saved one stays as it is. **Use the
  automatic crop** (only when one is saved) deletes it. **Cancel changes nothing.**
- **Where it opens:**
  - **"Adjust crop"** in the camera menu (profile header and the tree's person panel), whenever there is a profile photo, and in
    the photo viewer on the person's profile photo, for someone who may change them.
  - **"Use the automatic crop"** in the camera menu, only when a crop is saved: it goes back without opening the dialog.
  - **By itself after any new profile photo**, with the automatic crop filled in: the camera's upload (after the date step), its
    "Choose a photo", the viewer's "Set as profile photo", "Use as profile photo of…", and a grid's Photo actions. Its text then
    says that Cancel keeps the automatic crop (question 5).
- **The picture everywhere:** every round picture of a person (the profile, the panel, the tree's cards, the People list, the
  account menu, the relationship diagram) shows `/api/avatars/:avatarId` when the person has a saved crop, and the photo's own
  avatar otherwise (`avatarUrl()`). Photo grids and the Media page keep showing each photo's own avatar: a thumbnail is the
  photo's, not a person's.

## Consequences
- Several people per photo now happens through the screens; the tables always allowed it (0021).
- The tag and the profile photo are two requests from the browser. If the second fails, the person stays tagged, which is true
  and harmless; the error is shown and the choice can be repeated.
