# 0041. Sending email: environment-only settings, an outbox, two providers

- Status: **Accepted** (JC, step 48 decisions 11 to 14 and 18, and the step 53 answers, 2026-11-27; built in step 53)
- Date: 2026-11-27
- Migration: 0026 (`mail_outbox`, `mail_template_overrides`), 0027 (one clock), 0028 (the email flows of step 54)
- Amends: [0012 Account links](0012-account-links.md) (step 54: a set-password link sent by email lasts 1 hour, an admin's
  24 hours, and an account has one live set-password link of either kind, the newest replacing the older instead of being
  refused with `link_exists`; links can now be sent by email; a third kind, `secure`)
- Related: [0003 Accounts](0003-accounts-and-sessions.md), [0012 Account links](0012-account-links.md),
  [0014 Backups and owner access](0014-backup-and-owner-access.md), [0035 Restore with photos](0035-restore-with-photos.md),
  [0042 Sign-in limits](0042-sign-in-limits.md)
- Later in 0.4.0: step 54 (invitations, reset requests and the "password changed" notice by email) and step 57
  (notifications) send through what this ADR builds; 53b adds the templates and their editor (the api in 53b-api, the Emails
  tab in 53b-web), 53c the Deployment page.

## Context

Up to 0.3.0 KinShip sent no email: an admin passed on a show-once link. 0.4.0 adds invitations and reset links by email, the
"password changed" notice and notifications. They need one sender that is safe to leave misconfigured, never slows a request,
loses nothing on a restart, and never puts a secret in the database, the API or a log.

## Decisions

### Settings live only in the environment
`MAIL_FROM`, and either `RESEND_API_KEY` (or `_FILE`) or `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`
(or `_FILE`). `MAIL_PROVIDER` (`resend`, `smtp`, `off`) is optional: the provider is inferred from which key is set, and is
required only when both are. Links in emails start with `PUBLIC_URL`. The key and the password are removed from the process
environment once read, like the other secrets. Nothing about mail settings is stored in the database or editable in the app.

- **Nothing set: "not set up".** The app behaves exactly as 0.3.0 did. Step 54 asks `mail.isConfigured()` before offering
  "Send by email" or "Forgot password?".
- **Half set: KinShip refuses to start**, with a message that says what is missing (a provider with no `MAIL_FROM`, a user
  without a password or the other way round, both providers with no choice). Every other setting already works this way, and a
  mailer that is quietly off would make invitations fall back without the operator noticing. Nobody has these variables before
  0.4.0, so the rule cannot break an upgrade.
- **`SMTP_SECURE=none` with `SMTP_USER` is refused at start**: the password would cross the network in clear. `none` without
  credentials (a local relay on a trusted network) starts with a loud warning, and Storage & email shows "not encrypted".
- **Separate variables, not one `SMTP_URL`** (the mockup's): a password inside a URL cannot use `_FILE`, and ends up in process
  lists, logs and copy-pastes.

### Two providers
- **Resend**: plain `fetch` to the fixed address `https://api.resend.com/emails` (no SDK). Redirects are refused. Nothing in
  the environment or a request can change the address; only tests pass a local server. `HTTPS_PROXY` applies, as for the update
  check. The outbox id is sent as Resend's `Idempotency-Key`, so a retry after a lost answer is not a second email.
- **SMTP**: [nodemailer](https://nodemailer.com) 10.5.0, pinned exactly. It has no dependencies, no install scripts, and its
  own types (so no `@types/nodemailer`). Its licence is MIT-0, which was added to the Dependency licenses allow list for it
  (MIT without the attribution clause, compatible with the AGPL). 10.5.0 was the newest release at least two weeks old.
  - TLS: `starttls` (the default) requires STARTTLS, `tls` is TLS from the first byte, and `none` is above.
  - Certificates are always checked, TLS 1.2 is the oldest accepted, and there is no setting to turn checks off.
  - nodemailer is told never to read a file or a URL for a message part.
  - A server with a private certificate authority is not supported yet (#292).
- Every message carries `Auto-Submitted: auto-generated`. There are no tracking pixels and no remote images except the logo
  (53b).

### Every message goes through an outbox
`mail_outbox` holds each message from the moment it is queued until it is sent, given up or cancelled.

- **Queued in the caller's transaction**, through `kinship_mail_enqueue()` (SECURITY DEFINER), so a message exists only if
  the change that asked for it commits. Step 54 calls `mail.enqueue(trx, …)` inside its own transaction, then `mail.kick()`
  after the commit.
- **Sent by the api itself**: by a job in the existing runner every minute, and at once after a `kick()`. A slow or
  failing provider never holds up a request.
- **The lock is a row claim, not an advisory lock.** A sender takes up to 10 due rows at a time with
  `FOR UPDATE SKIP LOCKED`, marks them `sending`, and holds them for 5 minutes (`locked_until`).
  - With several api containers, each takes different rows instead of waiting on one lock.
  - A sender that dies mid-send leaves its rows to run out, and the next claim takes them back. Delivery is therefore
    **at least once**: a duplicate is possible in that rare case. Resend's idempotency key removes it there; SMTP has no
    such guard.
  - At most 50 messages are sent per pass.
- **Retries:** 7 attempts in all, waiting 1 min, 5 min, 15 min, 1 h, 3 h and 6 h between them (about 10 hours).
  - **Permanent** (fails at once): a refusal of this message itself. That is SMTP 5xx on the envelope or the message, and
    Resend 400 or 422.
  - **Temporary** (retried): anything the operator can fix, or that time can. That is a refused sign-in, a wrong key, an
    unverified sender domain, a missing STARTTLS, a certificate problem, no connection, 4xx, 429 and 5xx. So queued messages
    still go once the setting is fixed and KinShip restarted.
- **Expiry:** a message whose link stops working is cancelled rather than sent late: by `expires_at`, or (step 54, migration
  0028) because its account link is no longer open (`link_token_hash`, below).
- **Privacy:**
  - The subject and both bodies are cleared the moment a row is sent, given up or cancelled. A body can hold a one-time
    link, which is a credential, and the subject can hold a name. The table's CHECK makes that a rule, not a habit.
  - Finished rows (template, recipient, times, the cleaned error) are deleted after **30 days**.
  - Logs name the message id, its template and the attempt, never the address, subject or body.
- **Who sees it:**
  - The app role has no grant on the table at all. It queues through the function above.
  - The SuperAdmin's status page reads counts, the last failure and the last test through `kinship_mail_status()`. That
    returns no address, subject or body, and refuses anyone but the SuperAdmin.
  - The sending side connects as the owner role, like backups and the update check.
- **Errors are cleaned before they are stored or shown:**
  - the configured key and password, and their base64 and SMTP AUTH forms, are replaced;
  - `Authorization` and bearer values, `re_` keys and AUTH lines are removed;
  - every address is masked to its domain;
  - control characters go, and the text is cut at 300 characters.
  - A few common causes then get one plain sentence of advice on the page (fixed translation keys, never the provider's words):
    - Resend: domain not verified, key refused, no connection;
    - SMTP: sign-in refused, certificate not trusted, STARTTLS missing, no connection.

### One clock for the outbox (migration 0027)

Every time the outbox stores or compares (due, held, expired, finished, pruned) is the api's clock, never the database's
`now()`. In 0026 `kinship_mail_enqueue()` let a new row take `next_attempt_at` and `created_at` from `now()` while the sender
compared them with the time the api passed it. Two clocks: skew between the hosts could hold a just-queued email back until
the next tick, and the tests, which pass a fixed time, broke for good once the real date passed it (#298). 0027 replaces the
function with one that takes the time as an argument (required: a null is refused, never replaced by `now()`), and the service
passes its own clock. The 7-argument form is dropped rather than kept: 0026 is in no release. The outbox tests run twice, with
the real clock a year before and a year after the time they pass. `kinship_mail_status()` still counts "failed in the last 7
days" from the database's `now()`: it only shapes a number on a page, and seconds of skew do not change it.

### Backups leave the outbox rows out
The table is in every dump, but its rows are not. This covers the encrypted archives and the plain pre-upgrade copy, both
using `--exclude-table-data`. The backup manifest counts the outbox as empty, and a restore clears it as it clears
sessions.

Restoring old queued mail could send stale or duplicate messages, including links that no longer work. `mail_template_overrides`
is the family's own text and **is** backed up. A pre-0026 archive restores and then gains both tables, empty.

### Storage & email (53a) and "Send test to me"
`GET /api/admin/mail` and `POST /api/admin/mail/test` are **SuperAdmin only** (403 for everyone else) and never cached
(`Cache-Control: no-store`).

- **The status shows:**
  - the provider, `MAIL_FROM` and `PUBLIC_URL` (with a warning when it is still the default, or `http://` on a real host);
  - for SMTP, the host, port, TLS mode and user name, and whether a password is set;
  - for Resend, only that a key is set;
  - the queued count, the failures of the last week, the last failure and the last test.
- **The test goes only to the signed-in SuperAdmin's own account address.**
  - The recipient is never read from the request: a body with anything in it is refused with 400, and a query parameter is
    ignored.
  - Mail not set up answers 409 `mail_not_configured`.
- **Limits**, with ADR 0042's `FailureLimiter` in block mode, counting every test sent or not:
  - 5 per account in 15 minutes;
  - 20 an hour for the whole install;
  - a flat cap of 10 requests a minute per account on the route.
- **The limiters, the test-send limit included, are per process and forget everything on a restart**, as ADR 0042 says. The
  outbox itself is safe with several api containers (the row claims above). Only the counting of test sends is per container.

### The Storage & email page (53a-web)
- **Admin → Storage & email** (`/admin/storage`) is a SuperAdmin tab. Everyone else has no tab and gets the not-found page,
  as on Backups. The tabs follow the mockup's order: Users, Storage & email, Backups, Updates.
- It holds the **Photos and files** card, moved from Backups (`GET /api/admin/files` is unchanged; Backups still reads it
  for the photo size beside "Include uploaded files"), and the **Email** card with the status above.
- "Not set up" links to "Sending email" in INSTALL.md on `main`, and the test button is disabled with the reason beside it.
- After a 202 the page asks for the status every 2 seconds for at most 30 seconds, and stops as soon as the test is sent or
  failed. It does not ask while the page is hidden (a hidden tab runs no interval). A 429 shows `retryAfterSeconds`.
- Every value from the api is shown as text, never as HTML. The cleaned error is shown as the api returned it, with the
  plain-sentence hint (`mail.hint.<code>`) under it.

### Email text and translation
Email text is not UI text: emails are rendered by the api, and later per recipient. The built-in wording lives with the
templates in `apps/api/src/mail/` (English only, like the app at launch). The page around it uses translation keys as usual.
53b adds the templates, the editor and the rules for admin-edited text.

### Templates (53b)
**One source, two parts.** An email is a list of nodes: heading, paragraph, card (initials circle, title, detail), quote
(someone's own words and who wrote them), button, small print and list. `layout.ts` prints them once as HTML and once as plain
text, so the two parts always say the same thing. `render.ts` fills a template, and `templates/*.ts` holds one file per
template.

**The look** follows `design/kinship-email-templates.md`:
- one 560 px column on the cream page (#F6F4EC), a white card with a thin border (#D9E0DB);
- a deep teal header (#1E4D4A) with the logo, Georgia headings, a system sans body, text #17231F, muted #5B6A65;
- one teal button.

It is built for the strictest clients (Outlook on Windows draws with Word):
- tables for all layout, every style inline;
- no `<style>`, no `class`, explicit `width` and `bgcolor`;
- light theme only (`color-scheme: light`).

**Images and links:**
- The only image is the logo, `PUBLIC_URL/email/logo.png`, with alt text. It is the reversed (teal-background) logo from the
  brand kit, scaled to 258 × 96, and served by the web container without sign-in. There is no tracking pixel.
- A test checks the file is in `apps/web/public/`, and an e2e step checks the built web image serves it as `image/png`.
- Every button address must start with `PUBLIC_URL`, or rendering throws. Links come only from the caller (step 54 builds them),
  never from text.

**What ships in 0.4:**

| Template | Editable fields (besides subject and preview) | Fixed in code |
|---|---|---|
| `invitation` | heading, intro, extra "worth knowing" items, footer | the note, the person card, the role sentence, **Accept invitation**, the expiry and full link, the two privacy lines |
| `password_reset` | heading, intro, "good to know" items, footer | **Choose a new password**, the expiry and full link, "a new request cancels it", "KinShip never emails your password" |
| `password_changed` | heading, body, "if this was not you" (may be reworded, never emptied) | the family-admin line, the security-notice footer, and **Secure my account** |
| `test` | nothing: fixed text | everything |

- **"Secure my account"** in `password_changed` is drawn only when the caller passes a link. Step 54 decides whether that
  route exists; until it does, the email tells the reader to ask a family admin. It never promises a link "coming later".
- **Step 57's templates are reserved:** `birthday_today`, `birthday_tomorrow`, `birthday_week`, `weekly_digest` and
  `medical_edit`. They are listed as "Next", have no content, and answer 404 when opened. DNA-added is not in 0.4.
- **Wording:** sections 1 and 3 of the templates doc, with these changes:
  - the invitation link is the caller's `link`, and how long it works is the caller's `expires` ("7 days", "1 hour");
  - the reset email never says whether an address has an account (step 54 sends it only to an account that can use it).

**Placeholders.** A placeholder is `{name}`, and each field allows its own short list:

| Template | Placeholders |
|---|---|
| `invitation` | `inviter`, `tree`, `role`, `expires` |
| `password_reset` | `name`, `email`, `tree`, `expires` |
| `password_changed` | `name`, `tree`, `when` |

- No placeholder can carry health, DNA or a birth date, and the person and the note are code, not placeholders.
- Filling in is one pass: a value that contains `{tree}` is printed as written.
- **Literal braces** (left open by 53a): braces are for placeholders only. There is no way to write a literal `{` or `}`, and
  the editor's help text says so. Family text has no use for them, and an escape such as `{{` would be one more rule to learn.

**Admin text is always text.** It is escaped, a blank line starts a paragraph, and a single line break is kept. No HTML from
an admin ever reaches an email. The subject and preview become header-safe: line breaks and control characters turn into
spaces, and they are cut at 200 characters.

**Checks on a draft.** A failed check answers 400 `invalid_template` with every problem listed (`field`, `problem`, and
`placeholder` or `max`):
- an unknown placeholder;
- a stray brace;
- a subject or preview over 150 characters, or with a line break (a heading also stays on one line);
- a block over 1,000 characters;
- an empty subject, heading or security-notice text;
- an unknown field.

**Storage.**
- Only the fields that differ from the default are stored, so a default improved in a later release still reaches every family
  that did not change it.
- The subject goes in `mail_template_overrides.subject`, and every other field (the preview included) goes in `blocks`.
- Saving the defaults removes the row.
- **Reset to default** is `DELETE …/:id` for the whole template, or `?field=<key>` for one field.
- The fixed test email answers 409 `mail_template_fixed` to an edit, and its stored overrides would be ignored anyway.

**Routes** (SuperAdmin only, `no-store`, 403 for everyone else):

| Route | What it does |
|---|---|
| `GET /api/admin/mail/templates` | The list: id, editable, reserved, overridden. The web app names each template from its own translation keys, so the api sends no display name. |
| `GET /api/admin/mail/templates/:id` | The fields: key, kind, required, limit, allowed placeholders, default. Also the current overrides. |
| `PUT /api/admin/mail/templates/:id` | Saves `{ fields }`. |
| `DELETE /api/admin/mail/templates/:id` | Reset to default. |
| `POST /api/admin/mail/templates/:id/preview` | Renders a draft (or, with no body, the saved text) and returns `{ subject, html, text }`. |
| `POST /api/admin/mail/templates/:id/test` | Sends a test of the saved text. |

- **The preview** uses the Hale sample and a link on `PUBLIC_URL` with the token `SAMPLE-not-a-real-link`. It saves nothing,
  queues nothing and creates no invitation or reset.
- **The test** sends the saved text with the same sample, "Test: " in front of the subject, to the signed-in SuperAdmin's own
  address only. A body is refused, as on `POST /api/admin/mail/test`, and the two routes share one set of limits.
  - It is queued as template `test`, so it shows as "the last test" on Storage & email and never looks like a real
    invitation in the outbox.
  - With mail not set up it answers 409 `mail_not_configured`. Editing and previews still work.

**Queueing a templated email (for step 54).**
- `enqueueTemplate(trx, mail, publicUrl, { template, to, toUserId, params, expiresAt })` reads the overrides in the caller's
  transaction (any signed-in user may read them), renders, and queues through `mail.enqueue`.
- `params` is typed per template:
  - invitation: `inviter`, `tree`, `person`, `role`, `expires`, `link`, `note`;
  - reset: `name`, `email`, `tree`, `expires`, `link`;
  - changed: `name`, `tree`, `when`, `secureLink`.
- `mail.enqueue` from 53a is unchanged. It still takes a finished message, for callers that render their own.

**Privacy.** A test renders every template with Hale fixtures whose health, DNA and under-18 values are unique markers, and fails
if a marker appears. It also fails on a short list of words: diagnosis, medication, condition, haplogroup, centimorgan, ethnicity,
genetic, DNA, health and match. The one listed exception is the invitation's two fixed privacy lines, which say that health and
DNA stay private.

### The Emails tab (53b-web)

- A SuperAdmin tab right after Storage & email: Users, Storage & email, Emails, Backups, Updates. Prompt 12 places it there; the
  mockup puts Emails after Updates, among tabs not built yet. A Family Admin, a Member and a User get the not-found page, as on
  Storage & email. `/admin/emails` opens the invitation; each template has its own address (`/admin/emails/<id>`).
- The list names each template from the web app's translation keys (the API sends ids). It marks the changed ones and the fixed
  test email; the five reserved templates show "Next" as plain text, not links, and their addresses give the not-found page.
- Each field is a plain textarea with its rules (one line, or a blank line starts a paragraph or a list item), its note where
  KinShip keeps fixed lines around it, and its placeholders as buttons that put `{name}` at the cursor. The help text says that
  braces are only for placeholders.
- Live errors: 400 ms after the last key press the draft goes to `POST …/preview`. A 200 redraws the preview; a 400
  `invalid_template` marks each field it names, and the last good preview stays with a note. Nothing is saved until Save.
- Save sends the whole draft (the API keeps only what differs from the defaults). Reset to default deletes every change after
  a confirm. The status line ("Unsaved changes.", "Uses your family's text.", "Uses KinShip's default text.") and the saved,
  reset and error banners are elements of their own, so a test or a screen reader finds each one by its exact text.
- Send test to me sends the saved text, not the draft, and says so when there are unsaved changes. It is off with the reason
  when email is not set up, and shows the wait on a 429. It does not ask for the result: Storage & email shows the last test.
- The preview is the API's HTML in `<iframe srcdoc sandbox="">`: no script, no forms, no same-origin access, no navigation.
  The switches are Email / Plain text and Desktop / Phone (360 px). There is no "Copy HTML".
- A `srcdoc` frame takes the page's Content-Security-Policy, and an email is styled only with `style=""` attributes (mail
  apps drop `<style>` blocks). So the web image's policy adds `style-src-attr 'unsafe-inline'` and nothing more:
  - `<style>` blocks, stylesheets from elsewhere and every script stay blocked, in the frame and in the app;
  - the app's own code still uses classes only (apps/web/README.md).

  Without it the preview showed the email unstyled. Serving the preview as a page of its own, with its own policy, was set
  aside: it needs a form post into the frame and its own nginx block. Journey 11 checks both the header and that the
  email's heading is drawn at its own size.
- The UI around the email is translated; the email's own text is the API's and is not in `en.ts`.

Known gaps, left for [#297](https://github.com/officialJCReyes/kinship/issues/297) ("Emails tab polish"): choosing another
template drops an unsaved draft without asking, and there is no per-field reset button although the API takes `?field=`.

### The Deployment page (53c)

The account menu's **Deployment** page shows how this install runs, live. SuperAdmin only: the menu item is hidden for
everyone else, the page shows them a plain "only the SuperAdmin" message, and `GET /api/admin/deployment` answers them 403
(401 signed out). Never cached.

- **Where the facts come from.** Only from what the api already has: the version info About uses (and the web version the
  web container last reported), `PUBLIC_URL` and `TRUST_PROXY` from the config, the files service (`refresh()`, as
  `GET /api/admin/files`), the backup scheduler's `status()`, the mail service's config and `kinship_mail_status()` (as
  `GET /api/admin/mail`), the update settings, and the job runner. It adds no new source that reads secrets.
- **What it shows.** Versions (web, api, schema, build, build date); `PUBLIC_URL` and whether proxy headers are trusted (off,
  every address, or a list; the list itself is not shown); the Postgres version (the number only, "18.1", not the build
  text) and one yes or no with a sentence: the app role is safe when it is not a superuser, has no `BYPASSRLS`, and owns no
  relation in the `public` schema and cannot become the owner of one (`pg_has_role(..., 'MEMBER')`); photos and files
  (state, key id, files folder); backups (on or off, folder, schedule, passphrase set, missing or unusable); email
  (provider, sender, waiting and failed in 7 days); the update check (on or off); and each job's last run.
- **Warnings it already had a way to tell.** `PUBLIC_URL` still the default, or plain `http://` on an address that is not
  this computer (the same test as Storage & email). And: `PUBLIC_URL` is `https://` but this very request reached the api as
  plain http. That is exactly the test the session cookie uses for its `Secure` flag (`request.protocol`), which INSTALL.md
  already names as the sign of a wrong `TRUST_PROXY`; nothing new is guessed.
- **The app role check fails closed.** It runs in a transaction of its own; any error answers "not known, treated as not
  safe", never "safe".
- **What it never shows or returns.** No key, password or passphrase (only "set" or "missing"), no database host, port, name
  or role name, no connection string, no SMTP host, user or Resend key, no environment, and no path but the files and backups
  folders. The API test sets fake values for every secret (and a connection string and a database host) and checks that none
  appears in the answer or the log.
- **The job record.** The runner did not record runs, so it now keeps, **in memory only**, each job's last start, last end and
  the error its last run ended with. No table: a restart starts again from "not run yet", and two api containers each show
  their own. The jobs tick every minute, so a run that found nothing due counts as a run that ended well; "error" means the
  job threw. The error text is cleaned before it is kept: a URL carrying a user name or password goes whole, the database
  host is replaced, then the mail cleaner removes every configured secret (database passwords, backup passphrase, file key,
  Resend key, SMTP password, in their base64 forms too), every email address and control characters, and cuts at 300
  characters.
- **How it runs.** A short static section that is true: three containers (web, api, db), only web published on 8080 as plain
  http behind your own proxy, migrations at start by the owner role, and the jobs inside the api. The mockup's request-flow
  diagram and its untrue lines (Postgres 16, S3, map tiles, Cloudflare, `DATABASE_URL`, a daily job at 8:00) are not used.
- Every status sentence is an element of its own with stable text (`data-status`), so a test matches it exactly.

### Email flows (step 54, migration 0028)

What step 54 sends, and the rules around it. The web pages come in 54b; this is the api (54a).

**Invitations by email.**
- `POST /api/admin/invitations` takes `sendEmail`. With it, the link and its email are made in **one transaction** and the
  answer carries **no token** (`emailed: true`): a link that went by email is never also shown. Without it (or when an admin
  unticks the box), the answer is exactly 0.3's: the link is shown once. `sendEmail` with email not set up is
  `409 mail_not_configured`, and no link is made.
- **Resend** (`POST /api/admin/links/:id/resend`, invitations only, the same who-may rules as "Make a new link") gives the
  same row a **fresh token** and restarts its 7 days, then queues a new email. The old email's link stops working at once.
- Invitations open at the upgrade to 0.4 keep working as shown-once links; nothing is emailed for them. Resend sends one.
- The Users page says, per open link, how it went out (`delivery`: shown or email) and the state of its latest email
  (`mail`: waiting, sent, failed, cancelled), read through `kinship_auth.list_link_mail()` (admins only; status and time,
  never the address, subject or error, which stay on Storage & email). How a link went out is **not a column**: an invitation
  is "email" when an outbox row carries its current token's hash, so it cannot drift from what was really queued. A
  set-password link has an `origin` column (`admin`, `email`) because its lifetime and the password trace depend on it.

**Every email link is tied to its link.** `mail_outbox.link_token_hash` holds the SHA-256 of the token the email carries
(never the token). Before each claim the sender cancels any waiting message whose link is no longer open, that is used,
revoked, replaced (resend, "Make a new link", a newer reset) or expired. "Open" is judged in the database by the link's own
clock (`account_links.expires_at > now()`), so **each time is still stored and compared on one clock**: links keep the
database's (as since 0011), the outbox keeps the api's (0027), and an emailed link's expiry is never copied into the outbox's
`expires_at`. A link that dies in the second or two while its email is being handed to the provider cannot be recalled. The
tests run with the api's clock a year ahead of the database's and a year behind it.

**"Forgot password?"** (`POST /api/auth/reset-request {email}`, public).
- The answer is **202 `{"status":"sent"}` for every address**, with `no-store`, and it is sent **before anything is looked
  up**: the route replies, then does the work. Whether an account exists, is disabled or was emailed cannot show in the
  answer, its headers or its timing. The test proves the order with a gate in front of the lookup (the whole answer arrives
  while the gate is shut), not with a timing threshold, and compares the answers for every kind of address byte for byte.
- The work after the reply catches every error and logs only the outbox id or the error's class, never the address or a
  token.
- For an **enabled** account with that address, `request_password_reset()` replaces every open set-password link (an
  admin's included) with one that lasts **1 hour**, and the email is queued in the same transaction. Any other address
  changes nothing.
- **Silent limits** (in memory, nothing in the answer changes): 3 an hour per address (the normalised email, whether or not
  an account has it, so known and unknown addresses use memory the same way; at most 10,000 remembered), 10 in 15 minutes
  per IP address, 100 an hour for the install. The plain cap of 30 requests a minute per IP address stays; its 429 counts
  requests from one client only, whatever address they ask about.
- It sends only when `resetByEmailAvailable()`: email is set up, and sign-in is not by single sign-on only (step 56 passes
  its OIDC setting; until then it is never). `GET /api/auth/options` answers `{resetByEmail}` and nothing else about the
  install, with `no-store`, so the sign-in page can offer the link or keep 0.3's "ask an admin".

**One live set-password link per account (decision 10).** An emailed reset replaces an admin's open set-password link, and an
admin's new link replaces an emailed one: `create_reset_link` revokes the open one instead of answering `link_exists`. "Make
a new link" on an emailed reset turns it into an admin link (24 hours, shown once).

- **The abuse case, said plainly.** Anyone who knows an address can ask for resets for it, inside the silent limits. Each
  request cancels the account's open set-password link, an admin's included, and three of them use up the address's
  allowance for an hour, so the owner's own request in that hour sends nothing. Nobody gains access this way (the links go
  only to the account's own mailbox), but it can get in the way. The recovery: the admin makes another set-password link (an
  admin's link is not limited), or the person asks an admin, as in 0.3.

**The "password changed" notice.**
- Sent for **every** password change except setup and an accepted invitation (those are the first password): the owner's own
  change, an admin's set-password link used, an emailed reset used, and the CLI `kinship set-password` when email is set up.
  It is a security notice and cannot be turned off. It is queued in the same transaction as the change.
- It says when, in **UTC** (the api has no reader's time zone; step 57 may use `app_settings.time_zone`).
- The CLI queues it as the owner role and does not send: the api's job sends it within a minute.
- It carries a fresh **"Secure my account"** link, but it is **not tied to that link**: a security notice is always
  delivered, even when a newer notice has already replaced its button's link (that button then gets "this link does not
  work", and the newest notice's works).

**"Secure my account"** (lock, then reset).
- A third link kind, `secure`: 256 bits, only its hash stored, 7 days, **one open per account** (each notice's link replaces
  the one before), in the fragment (`/secure#<token>`). `issue_secure_link()` works only in the transaction that changed the
  password (`password_changed_at` is that transaction's time), so the app role cannot make one for an account whose password
  did not just change. No admin function lists, regenerates or revokes a secure link.
- **Using it** (`POST /api/links/secure {token}`, one atomic function, the link limiters as for every link): every session
  of the account is deleted, its open set-password and secure links are revoked, `users.password_locked_at` is set, and a
  1-hour set-password link is emailed to the account's own address. Nobody chooses a password on the secure page:
  whoever holds the link can only lock the account, and the way back in goes to the owner's mailbox. Used twice, expired,
  unknown, or for a disabled account: `invalid_link`.
- **The web page must not act on load** (54b): it reads the fragment, clears it, explains, and only a click on "Yes, secure my
  account" posts. Mail scanners and link previews that run scripts cannot lock anyone out by opening the link.
- **A locked account** signs in exactly like a wrong password: `find_login` gives no row, so sign-in runs the same dummy
  argon2 check as for an unknown address (tested the same way: the password check is counted and given the dummy hash).
- **Every way to set a password clears the lock**: the emailed reset, an admin's set-password link and the CLI. With email
  down, the CLI still gets a locked SuperAdmin back in.
- The lock touches nothing else: not the person link, the role or the data.

**Links in emails** are only `PUBLIC_URL` + `/invite#`, `/reset#` or `/secure#` + the token. A token travels in request
bodies only, which are not logged. The template samples use the same form.

**Housekeeping.** The hourly session clean-up also deletes set-password and secure links that finished (used, revoked or
expired) more than 30 days ago. Accepted invitations are kept ("Invited by" reads them). A restore still revokes every open
link, so no link from an archive works after a restore.

**Expand only.** 0028 adds the `secure` kind, `origin`, `users.password_locked_at`, `mail_outbox.link_token_hash` and
`reset_email` as a way a password changed, and replaces functions keeping their signatures. The old 8-argument
`kinship_mail_enqueue` stays beside the new 9-argument one.

## Consequences
- An install with no mail settings runs as before. The two new tables exist and stay empty.
- One new production dependency (nodemailer, MIT-0).
- The outbox can briefly hold a reset or invitation link in clear in the database, until it is sent, which is normally
  seconds. A backup never carries it.
- Delivery is at least once. A rare duplicate email is accepted over a lost one.
- Notification time zone (decision 14): `app_settings.time_zone` already exists for backups, and step 57 can use it. Nothing
  here blocks that.
