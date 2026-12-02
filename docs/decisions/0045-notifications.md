# 0045. Notifications: the bell, birthdays and remembrance days, the weekly digest

- Status: **Accepted; 57a and 57b built** (JC, step 57: phase 1 report and the answers "all recommended"). 57a is the whole
  of migration 0033, the bell and the update notice; 57b is birthdays, remembrance days, the birthday emails and the two
  settings screens; 57c (the weekly digest) is still to build. Neither adds a migration.
- Date: 2026-12-02
- Design: `design/kinship-v2-requirements.md` (the Notifications bullet), `design/kinship-email-templates.md` (sections 2 and
  4), the mockup's bell, My settings and Admin → Storage & email screens, `design/kinship-0.4.0-plan-and-status.md`
  (decisions 14 and 15). Where this ADR and those differ, this ADR records what was built and why.
- Migration: 0033

## Context

Release 0.4 adds an in-app bell, birthday and remembrance reminders (in the bell and by email), and an optional weekly digest.
The SuperAdmin's bell also carries the update notice (in-app only, never email). A daily job in the api sends them; there is no
scheduler container. Today every enabled account may read the whole tree, but release 0.6 will hide living people, so
nothing built now may bake in "everyone can see everyone".

## Decisions

### What is stored, and what is computed
- **Stored:** one `notifications` row per account per thing (a birthday, a remembrance day, a digest). It holds ids and dates
  only: the account, the kind, the person, the day it is about, how far ahead it was sent (`day`, `1d`, `1w`, or `week` for a
  digest), whether it shows in the bell, when it was emailed and when it was read. **No name and no text is ever stored.** The
  words are written when the bell reads, from the people that account may see, in the account's own name form and date format.
- **Computed, never stored:** the update notice. It comes from `update_check` and the account's dismissed version, for a
  SuperAdmin only, and counts as one unread item. Dismissing it (the bell's button or the banner's) is the same action.
- **Why:** a stored sentence goes stale (a renamed person), cannot follow a person's privacy, and cannot be translated. Ids
  can.

### Idempotent and safe to run twice
The unique index is `(user, kind, person, day, lead)` with NULLs counting as equal, so a digest (no person) is once per week.
The job inserts with `ON CONFLICT DO NOTHING` and queues the email **in the same transaction, only when the insert won**. A
restart, a catch-up after downtime, or a second api container cannot tell anyone twice, and no new lock is needed. After
downtime the job makes only what is dated today or later: a missed "one week before" is not sent late. Rows older than 90
days are pruned (`prune_notifications`, owner only, by the time the job gives it; see "The daily job").

### Who may be mentioned: one function
`kinship_auth.notification_can_see_person(user, person)` is the one place that decides whether a notification may mention a
person to an account. Today it is true for any real (not placeholder) person and an enabled account. The release that hides
living people changes this function and nothing else. The readers and the job both go through it. It decides visibility only:
whose day it is, and the age rule, are in `packages/shared` (see below).

### Settings
Each account's own choices are six nullable columns on `users` (`notify_birthday_lead`, `_in_app`, `_email`,
`notify_remembrance_in_app`, `_email`, `notify_digest`). **NULL means "follow the install default"**, so changing a default
moves everyone who never chose. The defaults are `app_settings` keys `notifications.*` read through
`notification_defaults()`; the built-in values are decision 15's: birthdays in the bell on the day, email off, remembrance
days off, no digest. The choices are written through `set_notification_settings`, which replaces all six at once.

### The bell
- A disclosure (a button with `aria-expanded` and `aria-controls`), not a dialog: Escape closes it and returns the focus, a
  click outside or a change of page closes it. Items are links; unread is also said in words for screen readers. A new unread
  item is announced once, politely, never at the first load. At 360 px the panel spans the page and the button is 36 px.
- One read: `GET /api/notifications` gives the unread count, the update notice and a page (cursor on `created_at` and id, ten
  at a time, at most 99). The web asks on load, when the window gets focus and every five minutes: no websockets. The count
  is an indexed partial count.
- A person's name is shown with the existing `displayName` for the account's name form; a date with `formatDate`.

### Tables and rights
`notifications` has row-level security enabled and no policy, and the app role's default table privileges are revoked: it is
reached only through the `kinship_auth` functions, as `user_identities` is (0031). It is in backups (it holds no secret and
carries the sent state; without it a restore could send a birthday email again). It is **not** in `TABLES_WITHOUT_DATA`, which
holds only the outbox. After a restore, what was created since the backup may be sent once more.

## The daily job (57b)

- A job in the api's one runner. **One clock:** it reads the database's `now()` once per run, and the day, the send hour, the
  pruning and `emailed_at` all come from that value. (The outbox keeps the api's clock for its own sending, ADR 0041.)
- **When:** from 08:00 in the notification time zone (`app_settings` `notifications.time_zone`, else `TZ`, else UTC). It makes
  what is due that day once per process; a restart or a late start the same day makes it, a day the api missed altogether is
  not made up. A setting changed after the day's run takes effect the next day.
- **Who gets reminders:** every enabled account with a role. There is no "verified address" flag in KinShip: the sign-in
  address is the address (JC, step 57b). Email is off until the account or a SuperAdmin turns it on, and needs email set up.
- Each account is one transaction, run with that account as the signed-in user, so a non-superuser owner meets row-level
  security as that account. One account's failure does not cost the others theirs.
- **Birthdays:** a full birth date "exactly", a living person, certainly 18 or older on the day the reminder is made (so no
  "one day before" for an eighteenth birthday). The age rule is ADR 0040's, moved to `packages/shared` (`certainlyAdult`) so
  the research links and the reminders use one copy. 29 February is kept on 1 March in a year with no 29 February. Nobody is
  reminded of their own birthday.
- **Remembrance days:** a deceased person with a full death date "exactly", on the day only, from the first anniversary,
  whatever their age (as ADR 0040 allows for the dead). Off unless chosen. In the bell only: there is no designed
  remembrance email, so `notify_remembrance_email` is stored and nothing sends or offers it.
- **Corrections:** every tick, a reminder that no longer holds (a birth date corrected, a person marked deceased) is taken out
  of the bell. The row stays, so nothing is emailed twice. For up to a minute the bell can still show it.

## Birthday email (57b)

Three templates through the outbox: on the day and one day before (one email per person), one week before (one list). An admin
edits the text blocks only; the cards, the button, the footer and its **My settings** link are made by the code and must be on
`PUBLIC_URL`. A birthday email still waiting at the end of its day is cancelled by the outbox. It holds a name, the age being
turned, the day and the relationship to the receiving account's own person; never a birth date, health or DNA. The security
notices are other templates and no notification setting touches them.

## Not built yet (57c)
The weekly digest holds the week's birthdays, new photos and new people, never edits (there is no change history until 0.5)
and never health, DNA or who shared what; it is sent on Sunday at 18:00 in the notification time zone.

## Docs that disagree (corrections for JC; `design/` is not edited from the repo)
- The requirements doc and the mockup list "an admin edited my medical record" and "wedding anniversaries" among the
  notifications; neither is in 0.4.
- The mockup offers "Include children under 18" and "Birthday reminders for: everyone / direct family / nobody"; neither is
  built (children are always left out; "nobody" is a lead of none).
- The email-templates doc promises "new photos **and documents**" and "changes to the tree, by whom"; the digest can honestly
  list photos and new people only.
- The release plan still says "Admin → System status" (it is Storage & email); the backlog note says the legend setting
  "rides on migration 0030" (the migration is 0033 and the setting is not included).
