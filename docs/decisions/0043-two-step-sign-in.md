# 0043. Two-step sign-in (TOTP) for every SuperAdmin

- Status: **Accepted** (JC, step 55: phase 1 report, answers and conditions in the step 55 prompts; built in 55a and 55b,
  2026-11-29, and 55c, the My settings card, 2026-11-30)
- Date: 2026-11-29
- Amends: [0003 Accounts, first-run setup and sessions](0003-accounts-and-sessions.md) (sessions get a stage; its
  "authenticator-app (TOTP) login for SuperAdmin accounts" follow-up is done), [0042 Sign-in limits](0042-sign-in-limits.md)
  (the code step's two blocking limiters), the `CLAUDE.md` rule "secrets … never in the database" (one exception, below)
- Issues: #302 (the 8-argument `kinship_mail_enqueue`, dropped in 0029)
- Migration: 0029 (`user_totp`, `user_recovery_codes`, `sessions.stage`), 0030 (the My settings functions, 55c)

## Context

A SuperAdmin can read and change everything, back it up, restore over it and see the server's settings. A password alone
is one secret that can be phished, reused or guessed. Release 0.4 adds a second step for every SuperAdmin: a 6-digit code
from an authenticator app (RFC 6238 TOTP), with recovery codes for a lost phone. Other roles keep the password alone (two-step
for them, and passkeys, are planned for 1.4).

## Decisions

### Who and when
- **Every SuperAdmin, always.** No setting turns it off. A SuperAdmin without an authenticator is sent to set one up at the
  next sign-in, and can do nothing else until it is done.
- **The stage rule lives in the database.** `kinship_auth.create_session` decides what a new session is: `full` for every
  other role; `totp` (waiting for the code) for a SuperAdmin with an authenticator; `enrol` (waiting for one to be set up)
  for a SuperAdmin without. Every way of starting a session goes through it: the password, the first-run setup, an accepted
  invitation and an accepted set-password link (by an admin or by email). So **having a SuperAdmin's email is never enough**:
  a reset link ends at the code step. An invitation never makes a SuperAdmin (the table refuses it).
- **Password and link sign-in only.** Single sign-on (step 56) decides its own rule in ADR 0044.
- **A promotion** to SuperAdmin (only the server owner can make one, in the database; no admin action does, ADR 0029) moves
  that account's full sessions to `totp` or `enrol` at once, by a trigger on `users.role`, so every path is covered.
- **The upgrade** (migration 0029) moves every SuperAdmin's live sessions to `enrol`.

### The half-signed-in session
- After a correct password a SuperAdmin's answer is `{ "next": "totp" }` or `{ "next": "enrol" }` with a session cookie
  (the same name and flags) that lives **10 minutes**, is never renewed, and gives **no user**: every route that needs a
  signed-in account refuses it, unchanged. It reaches only `POST /api/auth/totp`, `POST /api/auth/totp/enrol`,
  `POST /api/auth/totp/enrol/confirm`, `POST /api/auth/logout` and `GET /api/auth/me` (which answers 401
  `totp_required` or `enrolment_required`, so the web knows where to go). A test walks every registered route with such a
  cookie and fails on any new route until someone decides.
- Nothing about the account shows before the password is checked: a wrong password, an unknown email, a locked or a
  disabled account all get the same 401 as before. `{ next }` is only ever shown to someone who typed the right password.
- **A correct code ends that session and starts a full one with a new token** (a new cookie), so a cookie planted before
  the code is worth nothing after it.

### The code
- `otpauth` 9.6.0 (MIT, pinned; its only dependency is `@noble/hashes`, MIT) makes and checks codes: no hand-written crypto.
  SHA-1, 6 digits, 30-second steps (what every authenticator app supports), **one step either side** (up to 30 s of drift).
- **A code works once.** `user_totp.last_step` is the last step accepted; the database records a new one only if it is
  later (`UPDATE … WHERE last_step IS NULL OR last_step < $step`), atomically, so the guard holds across two api containers.
- **Clocks.** The step comes from the **api's** clock (injected in tests) and is stored and compared as an integer; the
  database never compares it with its own `now()`. Session times stay on the **database's** clock, like every session.

### Enrolment
- `POST /api/auth/totp/enrol` makes a 20-byte secret, keeps it as the **pending** secret and returns it once, as base32 and
  as the `otpauth://` address for the QR code (`Cache-Control: no-store`). Each call replaces the pending one.
- `POST /api/auth/totp/enrol/confirm { code }` checks the first code against the pending secret, then in one statement makes
  it the live secret (with that code's step as the last used), replaces the recovery codes with ten new ones, ends the
  account's other `enrol` sessions and turns this one into a full session with a new token. The ten codes are returned once.
- **A replacement never destroys the live secret.** The pending secret is a separate column (`pending_secret`); the live
  one changes only in that confirm. Abandoning a replacement ("Set up a new authenticator" in My settings, step 55c) keeps
  the old authenticator working; the hourly clean-up forgets a pending secret after a day. (Tested at the database level in
  55b and through the routes in 55c.)
- The first-run wizard ends on the same `/enrol` page: the setup session starts in `enrol`.

### Recovery codes
- Ten codes of 16 characters from an alphabet without 0, 1, I and O (`ABCD-EFGH-JKLM-NPQR`, about 80 bits), shown once,
  with Copy and a Download (`.txt`, built in the browser: what it is, the account, the site's address, "each code works
  once"). Each is stored as an argon2id hash with its first 4 characters in the clear as a lookup, so a try costs one argon2
  check, not ten; a try with an unknown lookup still costs one (against a dummy hash), so the time says nothing.
- The code step takes a recovery code in any spelling (spaces, dashes, small letters). It works once and completes the
  sign-in; two-step sign-in stays on, and the page says how many are left.

### Limits (ADR 0042's limiters, both blocking)
| Limiter | Key | Limit |
|---|---|---|
| `totpPair` | address + account | 5 wrong codes in 15 minutes |
| `totpAccount` | account | 10 wrong codes an hour |
| `enrolSession` | the enrolling session | 5 wrong first codes in 15 minutes |

The keys are account ids: the code step needs the password first, so there is nothing to enumerate. Recovery codes count
against the same limits. A success clears the pair, not the account. Blocked: 429 with `Retry-After`; the page says to try
later or ask the server owner for `kinship reset-totp`. The enrolment limiter is per session, so `reset-totp` and a new
sign-in are a way out even while the account's code step is blocked. Every new route also has the plain request cap
(`rateLimit: requestLimit`).

### Losing the phone
- With a recovery code: sign in with it, then set up a new authenticator in My settings (below).
- Without one: `docker compose exec api kinship reset-totp <email>` deletes the live and pending secrets, the recovery codes
  and every session of the account. The next sign-in enrols. The command says to sign in and enrol at once.
- **No self-disable in 0.4**, not even by another SuperAdmin: `reset-totp` is the only way to turn it off. A Users-page
  action for a SuperAdmin to reset another's two-step sign-in is a possible later issue (not opened).
- A password change by any route (an emailed reset, an admin's link, the CLI, the account's own change) keeps two-step
  sign-in and signs the account out everywhere, pending sessions included.

### My settings (step 55c)
A card **Two-step sign-in** in My settings, shown to SuperAdmins only (two-step sign-in is for SuperAdmins in 0.4; the api
answers 403 to anyone else). It shows the status (on, and since when **this** authenticator was set up: `confirmed_at`, which a
replacement moves), the recovery codes left (a plain warning at 3 or fewer, `RECOVERY_CODES_LOW`), and two actions. There is no
button to turn it off (above).

| Route | Body | Answer |
|---|---|---|
| `GET /api/auth/totp/status` | | `{ enabled, since, recoveryCodesLeft, replacementPending }` |
| `POST /api/auth/totp/recovery-codes` | `{ code }` | `{ recoveryCodes }`, ten new ones, all the old ones gone |
| `POST /api/auth/totp/replace` | `{ password, code }` | `{ secret, uri }`, kept as the **pending** secret |
| `POST /api/auth/totp/replace/confirm` | `{ code }` (the new app's) | `{ recoveryCodes, me }`, and a new cookie |

- **Proof.** Each action needs a current code from the app or an unused recovery code; "Set up a new authenticator" also
  needs the password (a wrong one counts against the Change-password limiters, ADR 0042). The api checks the code (otpauth)
  or the recovery code (argon2id, one check whether or not the lookup exists), and the database **spends** it in the same
  statement as the change (migration 0030: `regenerate_recovery_codes`, `begin_replacement`), with the same used-step guard
  as the code step. So a code works once across sign-in and My settings alike.
- **Limits.** Every code typed here counts against `totpPair` and `totpAccount`, the code step's limiters, so My settings is
  no way around them, and an account blocked at the code step cannot make new codes or a new authenticator either (429 with
  `Retry-After`) until the block ends or `reset-totp`. Each route also has the plain request cap and needs a full session (a
  half-signed-in one gets 401; the route walk covers them).
- **Confirming a replacement** uses 0029's `confirm_enrolment` unchanged: the new secret becomes the live one, **the recovery
  codes are replaced by ten new ones** (shown once; the old ones stop working, as they belonged to the old setup), the
  account's `enrol` sessions end, and this browser's session is replaced by a new one (a new cookie). The account's other
  full sessions stay signed in; changing the password is the way to sign out everywhere.
- **Never cached:** the two-step routes' scope answers `Cache-Control: no-store`. `password` joined the redacted query
  parameters in `log-redact.ts` (bodies are never logged); a test greps a debug log after a whole regenerate and replace.
- The web shows the codes with the same component as `/enrol` (Copy, Download `.txt`), and the new key with the same QR
  code, key and "Open in authenticator app". Results are in a `role="status"` line and errors in `role="alert"`, both kept
  in the layout when empty, and each panel replaces the buttons in place, so nothing above moves when the codes appear.
- Known limit: 0029's `begin_enrolment` still accepts a SuperAdmin's full session (as written for 55c before 0030); no
  route calls it that way (`POST /api/auth/totp/enrol` needs an `enrol` session), and the database cannot check a code or a
  password anyway, so the gate is the api's. **Closed in 0031: see [0044](0044-single-sign-on.md)** (`begin_enrolment` now
  accepts only an `enrol` session).
- See [0044](0044-single-sign-on.md) for single sign-on: an SSO sign-in is never asked for a code (its session is full at
  once), and the session trigger moves password sessions only.

### The window before enrolment
Until a SuperAdmin enrols, **the password alone reaches the enrolment page**, and whoever finishes it first owns the
second step. That is true right after the upgrade to 0.4.0, after `reset-totp`, and for a new SuperAdmin. UPGRADE.md says
so and tells every SuperAdmin to sign in and enrol straight after upgrading; the Users page shows SuperAdmins (only) the line
"SuperAdmins without two-step sign-in: N (names)" until there are none.

### The secret is stored in the database (an exception to "secrets never in the database")
`CLAUDE.md` says secrets live only in `.env` or Docker secrets. A TOTP secret is a per-account credential the server must
read at every sign-in, like a password hash, but it cannot be hashed (the server computes codes from it). Options weighed:
encrypting it with `FILE_ENCRYPTION_KEY` (the photos key) would tie sign-in to the files key (a lost or rotated key would
lock every SuperAdmin out, and a restore on a new install without that key would too) and protects nothing against an
attacker who has the database and the `.env` together. So the secret is stored as plain base32 in `user_totp.secret`, which
the app role cannot read (no grant, row-level security with no policy); only `SECURITY DEFINER` functions return it, and only
for the account of a session waiting for its code or enrolment. Recovery codes are argon2id hashes. KinShip's own backups and
safety copies are always passphrase-encrypted; a raw `pg_dump` taken by hand holds the secrets in the clear, as it holds
everything else. A restore brings the secrets back (on any install, with or without `FILE_ENCRYPTION_KEY`); a backup from
before 0.4 brings back SuperAdmins without two-step sign-in, who enrol again.

### The QR code
Compared for drawing the QR code in the browser:

| Library | Version | Licence | Dependencies | Notes |
|---|---|---|---|---|
| `qrcode` | 1.5.4 | MIT | `yargs@15`, `pngjs`, `dijkstrajs` (+ their trees) | last release 2024, many open issues |
| `qrcode-generator` | 2.0.4 | MIT | none | long-lived, older API |
| **`uqr`** | **0.1.3** | **MIT** | **none** | unjs; a port of Nayuki's QR generator; returns the module matrix; typed ESM |

**`uqr` 0.1.3, pinned**: no dependencies, MIT (AGPL-compatible; the licence check passes), and it returns the matrix, which
the web draws as **our own React `<svg>`** (one `<path>`, dark on white in every theme, no `innerHTML`, no image). A web test
decodes the drawn matrix with `jsqr` 1.4.0 (Apache-2.0, a dev dependency only) and checks it gives back exactly the
`otpauth://` address.

### What is logged
Never the secret, a code or a recovery code: they travel in request and response bodies, which are not logged. `code`,
`secret` and `recoveryCodes` are also redacted if they ever appear in a URL's query string (`log-redact.ts`). A test runs an
enrolment, a wrong code, a right code and a recovery code with debug logging and greps the log for each. The test scripts
pass the secret to the code helper on standard input only, with `set -x` tracing turned off around it (step 55a).

## Consequences
- Every SuperAdmin needs an authenticator app. The e2e run and the shell scripts enrol through the real API each run (no
  test-only secret, no test-only route).
- 0029 is expand-only for data: two tables, one column with a default, functions replaced (one form each); 0030 adds
  functions only. The CLI `reset-totp` runs as the owner role, like `set-password`.
- A database dump made by hand must be protected like the `.env`.

## Follow-ups
- Done in 55c: the My settings card (status, new recovery codes, a new authenticator), migration 0030.
- Release PR (0.4.0): the site's Features line for two-step sign-in (`site/`, by hand before tagging).
- A possible later issue, not opened: a Users-page action for a SuperAdmin to reset another's two-step sign-in.
