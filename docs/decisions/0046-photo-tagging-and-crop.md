# 0046. Photos: tag a person in any family photo, and a per-person crop

- Status: **Accepted; 58a built** (JC, step 58: phase 1 report and the answer "go with all recommendations"). 58a is tagging and
  choosing any family photo as a profile photo, with no migration. 58b (migration 0034, the per-person crop and avatar) and
  58c (the crop dialog) add their sections here when they are built.
- Date: 2026-12-14
- Amends: [0034 Photos](0034-photos-and-media.md) (who a photo shows, and which photos can be a profile photo)
- Design: `design/kinship-backlog-and-rc-findings.md` (items 3b and 5, "Non-destructive crop"), `design/kinship-0.4.0-plan-and-status.md`
  (decisions 5 and 6). Where this ADR and those differ, this ADR records what was built and why.
- Migration: none for 58a; 0034 in 58b.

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

## Consequences
- Several people per photo now happens through the screens; the tables always allowed it (0021).
- The tag and the profile photo are two requests from the browser. If the second fails, the person stays tagged, which is true
  and harmless; the error is shown and the choice can be repeated.
