# 0044. Single sign-on with OpenID Connect

- Status: **Accepted, in progress** (JC, step 56: phase 1 report, answers and conditions in the step 56 prompts; 56a built
  2026-11-30; 56b group roles and the SSO side of the break glass, and 56c the screens and the e2e stack, still to come)
- Date: 2026-11-30
- Amends: [0043 Two-step sign-in](0043-two-step-sign-in.md) (an SSO sign-in is never asked for a code; the 55c limit on
  `begin_enrolment` is closed), [0020 Link an account to a person](0020-link-account-to-person.md) (its SSO line),
  [0003 Accounts and sessions](0003-accounts-and-sessions.md) (sessions get a sign-in method; `users.password_hash` may be
  NULL)
- Design: `design/kinship-sso-oidc.md` (Nov 18). Where this ADR and that doc differ, this ADR records what was built and why.
- Migration: 0031 (`user_identities`, `account_events`, `sessions.auth_method` and `sso_group_roles`, `users.password_hash`
  nullable, the SSO functions)

## Context

Release 0.4 adds sign-in through an OpenID Connect provider. Decided by JC on Nov 18 (the SSO doc): provider-agnostic OIDC
(tested with Authentik), group claims decide roles, accounts are made at the first SSO sign-in when group mapping is on, SSO
sessions last at most 24 hours, settings live in `.env`, SSO supersedes the SuperAdmin's TOTP, the last SuperAdmin is never
demoted, an SSO sign-in links an existing local account by verified email, and **while SSO is on, local sign-in is off for
every role**. The break glass is `OIDC_ENABLED=false` and a restart.

## Decisions

### Library and protocol
- **`openid-client` 6.9.1, pinned exactly** (MIT, OpenID-certified; its dependencies `jose` 6.2.18 and `oauth4webapi` 3.8.9
  are MIT; `pnpm licenses:check` passes). No hand-written crypto. `jose` 6.2.18 is also a dev dependency, pinned, for the
  tests' mock provider.
- Authorization Code flow with **PKCE (S256)**, state and nonce; KinShip is a confidential client (`client_secret_post`,
  openid-client's default). openid-client checks the ID token's signature against the issuer's published keys, `iss`, `aud`,
  `exp` and the nonce, and refuses unsigned tokens; a test sends each of these wrong and one unsigned token.
- The **email and groups** come from the ID token, or from userinfo (with openid-client's subject check) when the ID token
  does not carry them. Only `email_verified === true` counts as verified. The tokens are then dropped: no access or refresh
  token is kept.
- **HTTPS issuers only**, checked in `config.ts`; shipped code never allows plain HTTP. Tests inject a `fetch` through
  `buildApp`'s options, never through the environment, and talk to an in-process mock provider (no network).
- **Discovery** runs in the background at startup and is kept an hour after a success and a minute after a failure. An
  unreachable provider never stops the api: `POST /api/auth/oidc/start` answers 503 `sso_unavailable` and the page names
  the break glass.
- **`HTTPS_PROXY`**: openid-client uses Node's `fetch`, which follows `HTTPS_PROXY` once `useProxyFromEnv()` (ADR 0015)
  ran; a fake-proxy test proves the CONNECT. A **private CA** is trusted with `NODE_EXTRA_CA_CERTS` (INSTALL.md); #292
  (`SMTP_CA_FILE`) stays separate.
- **Redirect URI**: always `PUBLIC_URL + /api/auth/oidc/callback`, never from the `Host` header. The callback's own URL is
  rebuilt the same way.

### The two routes
- **`POST /api/auth/oidc/start`** `{returnTo?, invite?}` → `{url}`. A POST, protected by the `X-KinShip-Request` header
  and Origin check like every POST, so **an invitation's token never travels in a URL, a query string, a cookie or the
  redirect URI**, and never reaches a log: the api checks it (404 `invalid_link` with the link limiters), and keeps only its
  SHA-256 beside the state. 404 `sso_off` while SSO is off.
- **`GET /api/auth/oidc/callback`** always clears the flow cookie and always answers with a 303 to a page of the web: the
  page asked for, or `/login?sso_error=<code>`. Codes: `no_account`, `email_not_verified`, `not_allowed`,
  `invalid_invitation`, `identity_in_use`, `sso_failed`, `sso_unavailable`, `sso_expired`, `sso_cancelled`. A session the
  browser had before is ended.
- **Return path**: kept only when it is a path of this site (one leading `/`, no `//`, no `\`, no control characters, not
  `/api/...` or `/login`), at most 512 characters; anything else becomes `/`.
- Both routes are in the route walk's public list. Both are never cached.

### Where a sign-in under way lives
- In **this api process's memory**: state, nonce, PKCE verifier, return path, the invitation's token hash, the address and
  the time, keyed by the SHA-256 of a random value in the `kinship_oidc` cookie (HttpOnly, SameSite=Lax, Secure over HTTPS,
  `Path=/api/auth/oidc`, 10 minutes). Used once; nothing of it is in the database or a backup.
- **Bounded**: at most 10,000 flows, 30 per address; a new one past a bound evicts the **oldest** first (the address's own
  oldest, then the oldest overall). A per-address **start limiter** of its own (`oidcStartIp`, 30 starts in 15 minutes,
  every start counts, blocks) sits in front, besides the plain request cap. A test shows a flood from one address cannot
  evict another browser's fresh flow.
- **More than one api container is not supported for SSO in 0.4**: a callback that lands on another container finds no flow
  and answers `sso_expired`. A restart only loses sign-ins under way.

### The identity and matching
- The identity is **issuer plus subject**, never email or username (`user_identities`, `UNIQUE (issuer, subject)` and
  `UNIQUE (user_id, issuer)`).
- `kinship_auth.sso_sign_in` decides, in **one transaction under `lock_superadmins()`**: matching, the role, the events and
  the session. Order:
  1. a known identity;
  2. an open **invitation**, when the sign-in started from one: the account is made with the **invited** email, role and
     person (the link is the proof, as for a password invitation, so `email_verified` is not needed); the invitation is
     claimed in the same transaction, or nothing changes;
  3. a local account with the **same verified email** (case ignored), not disabled, with **no identity of the configured
     issuer** yet (identities of another issuer do not count);
  4. a new account, only when group mapping is on (56b) **and the email is verified**: an unverified email is refused with
     "your provider did not confirm your email; ask an admin for an invitation"; `users.email` stays NOT NULL;
  5. otherwise refused (`no_account`).
- **A changed provider relinks by verified email.** After a move to another issuer (or a restore onto an install that uses
  one), the old identities never match, and the "no identity yet" safeguard counts only the configured issuer's, so the first
  sign-in links the same account by verified email. This trusts the new provider's email, as decided on Nov 18 ("an email
  match trusts the provider"); INSTALL.md carries the warning.
- **No hand-linking.** The SSO doc's "link an SSO identity by hand (ADR 0020)" is replaced: ADR 0020 links an account to a
  *person*, and an admin has no subject to type. Admins get **Unlink** only (`kinship_auth.unlink_identity`, SuperAdmin; the
  screen is 56c); the next sign-in links again by verified email.
- A disabled account is refused (`not_allowed`). A password lock from "Secure my account" does not block an SSO sign-in.
- Each link is written to `account_events` (`identity_linked`, with how: `invitation`, `email` or `new`).

### Sessions
- `sessions.auth_method` is `password` (every session before 0031, and every local sign-in) or `oidc`. An SSO session is
  **always `full`**: `sso_sign_in` never goes through `stage_for`, so an SSO sign-in is never asked for a KinShip code.
- **24 hours at most, on the database clock**: absolute expiry `now() + least(SESSION_MAX, 86400 s)`, idle the smaller of
  idle and absolute.
- `finish_session` (replaced, same signature) keeps the old session's method and groups, and for an SSO session keeps its
  absolute expiry, so the cap survives a new token.
- The trigger `superadmin_sessions_need_totp` (replaced) moves **password** sessions only: a promotion leaves SSO sessions
  as they are.
- **At startup** the api calls `end_sessions_except`: with SSO on every password session ends (pending ones too); with it off
  every SSO session ends. A switch is never undone by a leftover session.

### Enforcement while `OIDC_ENABLED=true`
| Route | While SSO is on |
|---|---|
| `POST /api/auth/login` | 403 `local_sign_in_disabled`, before the limiters and any database read |
| `POST /api/links/accept` | 403 `local_sign_in_disabled` (invitations and set-password links) |
| `POST /api/links/lookup` | still answers, so the invitation page can offer "Continue with \<provider\>" |
| `POST /api/auth/reset-request` | 403 `local_sign_in_disabled`, install-wide (says nothing about an address) |
| `POST /api/admin/accounts/:id/set-password-link` | 403 `local_sign_in_disabled` |
| `POST /api/admin/links/:id/regenerate`, `/resend` | 403 for a set-password link (rolled back) |
| `POST /api/links/secure` | still signs out, retires links and locks the local password; sends no reset email |
| `POST /api/admin/invitations` | allowed; accepted only through the provider |
| `POST /api/auth/password` | 403 `sso_session` for an SSO session (and whenever SSO is on) |
| `GET /api/auth/options` | gains `sso: {providerName} \| null`; `resetByEmail` is false |
| `POST /api/setup` | makes the SuperAdmin with a password, the tree and the family as before, starts **no** session, answers `{signIn: 'sso', providerName, email}` |
- The first-run wizard's whole family is written by `POST /api/setup` itself (since #308), so no later call needs a session.
- The web hides every password form while `sso` is set (sign-in, invitation, set-password link, "Forgot password?", the
  Change password card) and shows the provider's button or a line instead.

### Accounts without a local password
- `users.password_hash` is **nullable**. `find_login` gives no row for NULL, so the sign-in takes the unknown-address path
  (one dummy argon2 check, the same 401), and every "type your password again" (Change password, a new authenticator, a
  backup download ticket) answers `invalid_current_password`. `kinship set-password` gives such an account a password;
  `kinship reset-totp` says it has none. Backups and restores carry NULL like any value.

### Two-step sign-in (amends 0043)
- SSO supersedes the SuperAdmin's TOTP: an SSO session is full at once. A SuperAdmin signing in through the provider without
  an authenticator gets a **full session with a persistent prompt** to set one up (56b/56c), never a blocking page.
- **The 55c limit is closed**: `begin_enrolment` (replaced) accepts only an `enrol` session. A full session starts a new
  authenticator only through `begin_replacement` (0030), which spends a code first, so 55c's **My settings → Set up a new
  authenticator** works as before (it never called `begin_enrolment`; its confirm still goes through `confirm_enrolment`,
  which accepts a full session as 0029 wrote it).

### Group roles and the SuperAdmin rule (SQL in 0031, routes in 56b)
0031 holds the SQL whole, so 56b adds no migration:
- Groups map to roles by exact, case-sensitive names (`OIDC_GROUP_*`); **the highest role wins**; nobody gets less than
  User. The roles the groups gave are stored on the identity (`group_roles`) and on the session (`sso_group_roles`).
- **SuperAdmin by group** only for an account that is a SuperAdmin already, or has a local password **and** a live
  authenticator; anyone else gets the highest other role.
- **Lowering a role**: the **last SuperAdmin is never lowered** (`role_kept_last_superadmin`). At the **first sign-in that
  links an existing local account by email**, a lowered role is **held** (`role_lowering_held`, shown to the SuperAdmins),
  so a wrong group mapping cannot demote every local admin at once; from the next sign-in on the groups apply
  (`role_changed_by_provider`). JC's answer 7 and the SSO doc agree ("the first sign-in that would lower a linked account's
  role shows the SuperAdmins a warning instead of silently changing it").
- **Promotion at authenticator setup** (`sso_confirm_totp_setup`): at once, in the confirm transaction, but **only from the
  groups of the same session's sign-in** (`sessions.sso_group_roles`), so a stored `group_roles` that is up to 24 hours old
  never promotes; a test shows a stored SuperAdmin group without it on the session promotes nobody.
- `sso_set_local_password` (an SSO session; 56b asks for the current password only when the account has one, with the
  password limiters), `sso_account_state`, `sso_begin_totp_setup`, `sso_pending_totp_setup`.

### account_events
- What the provider changed: `identity_linked`, `identity_unlinked`, `role_changed_by_provider`, `role_lowering_held`,
  `role_kept_last_superadmin`, `superadmin_granted`. Read only through `kinship_auth.account_events_recent(limit)`
  (SuperAdmin; KS010 otherwise). Kept **one year** (the hourly clean-up), deleted with the account, carried in backups.
- It replaces the SSO doc's "change history", which does not exist.

### Settings
`OIDC_ENABLED` is on only for `true` (any case); anything else is off, and a value that is neither empty nor `false` logs a
warning. While off, no other `OIDC_` setting is read, so they can stay in `.env`. On, a missing `OIDC_ISSUER_URL`,
`OIDC_CLIENT_ID` or `OIDC_CLIENT_SECRET` (`_FILE`) stops the api with a message that names `OIDC_ENABLED=false`; it never
falls back to local sign-in. `OIDC_PROVIDER_NAME` (default "Single sign-on", one line of at most 60 characters),
`OIDC_SCOPES` (default `openid profile email groups`, must include `openid`), `OIDC_GROUPS_CLAIM` (default `groups`),
`OIDC_GROUP_SUPERADMIN`, `_FAMILY_ADMIN`, `_MEMBER`, `_USER` (comma separated; mapping is on when any is set). The client
secret is scrubbed from the environment and is in `secretTexts` (as written, base64, and as the Basic authorization value).
A default `PUBLIC_URL` with SSO on logs a warning.

### What is logged
Never a code, state, nonce, token, the flow cookie or the session token. `state`, `nonce`, `code_verifier`, `id_token`,
`access_token`, `refresh_token`, `client_secret`, `session_state` and `invite` joined the redacted query parameters (`code`
was there); a test greps the log of a whole round trip. Failures are logged by class and OAuth error code only.

### Tests and CI
- API: an in-process mock provider (`test/helpers/mock-oidc.ts`, `jose`, RS256) behind an injected `fetch`. The e2e SSO
  stack (its own database and compose project, an HTTPS mock provider in the runner with a test CA, `oidc.test`) is 56c.
- Upgrade and smoke tests run with SSO off: `.env.example`'s lines are commented out and `compose.yml` adds no `OIDC_`
  interpolation (the api reads `.env` through `env_file`).

## Consequences
- With SSO on, the provider is the only door; the break glass is an edit in `.env` and a restart, and each SuperAdmin needs a
  local password and an authenticator for it (the first SuperAdmin has them from setup).
- One api container for SSO in 0.4.
- An email match trusts the provider: INSTALL.md says so in a warning.

## Follow-ups
- 56b: group mapping in the callback, the SuperAdmin rule and holds in the routes, `POST /api/auth/local-password`,
  `POST /api/auth/totp/setup` and `/setup/confirm` for SSO sessions, `superAdminByGroup` on `me`, the 409
  `role_set_by_provider` in Users.
- 56c: Admin → Sign-in & SSO (Test discovery, events, break-glass steps), Users columns and markers, Unlink, My settings
  cards, the Deployment card, the e2e SSO stack, the invitation email's SSO wording.
- Single logout: later (decided).
