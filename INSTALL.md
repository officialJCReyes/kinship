# Installing KinShip

> **From 0.2, upgrades keep your data.** Migrations are forward-only and preserve every row, a safety copy of the database is made before each one, and backups are built in. Releases before 0.2 (the `0.1.0-alpha` ones) had no such promise: do not keep real family data in them. Upgrading from an alpha needs two changes first; read [UPGRADE.md](UPGRADE.md).

You need a machine that runs Docker (Linux, a Raspberry Pi, a NAS, or a cloud server) with Docker Compose v2. You do not need to build anything.

## 1. Get the files

Make a folder and put two files in it, from the [release page](https://github.com/officialJCReyes/kinship/releases) (each release has them attached as `compose.yml` and `env.example`; GitHub does not keep a leading dot in an attached file's name, so the settings file is called `env.example` there and `.env.example` in the repository):

```sh
mkdir kinship && cd kinship
# compose.yml and env.example, downloaded from the release you want
cp env.example .env
chmod 600 .env
```

## 2. Fill in `.env`

Open `.env`; every setting is explained in it. Four secrets must be set: `DB_OWNER_PASSWORD` and `DB_APP_PASSWORD` (two different database passwords), `BACKUP_PASSPHRASE` (encrypts every backup) and `FILE_ENCRYPTION_KEY` (encrypts every photo before it is stored). Let `openssl` make them. Run this in the folder that holds `.env`:

```sh
# Fill in the four secrets. Only a value that still says "change-me" is replaced,
# so running this again never changes a secret you have already set.
fill() {
  grep -q "^$1=change-me" .env || return 0
  tmp=$(mktemp) && awk -v k="$1" -v v="$(openssl rand -hex 32)" \
    'index($0, k "=") == 1 { print k "=" v; next } { print }' .env > "$tmp" && cat "$tmp" > .env && rm -f "$tmp"
}
fill DB_OWNER_PASSWORD
fill DB_APP_PASSWORD
fill BACKUP_PASSPHRASE
fill FILE_ENCRYPTION_KEY

# Show them, so you can copy BACKUP_PASSPHRASE and FILE_ENCRYPTION_KEY into your password manager now.
grep -E '^(DB_OWNER_PASSWORD|DB_APP_PASSWORD|BACKUP_PASSPHRASE|FILE_ENCRYPTION_KEY)=' .env
```

It only fills in values that still say `change-me`, so it is safe to run again. `openssl` is on macOS and most Linux; on Windows use WSL or Git Bash. To choose your own instead, keep the two database passwords different and the passphrase at least 16 characters.

**Copy `BACKUP_PASSPHRASE` and `FILE_ENCRYPTION_KEY` to a password manager now.** Backups do not contain either one. Without the passphrase a backup cannot be opened. **Without the file key the stored photos can never be opened again**: a lost or changed key is permanent loss, and nobody, including the KinShip project, can recover them. (To make a key yourself: `openssl rand -base64 32`, or 64 hex characters. Anything else is refused and KinShip does not start.) Do not change `DB_OWNER_PASSWORD` after the first start (see the note beside it in `.env`).

Worth a look before you start:

- `PUBLIC_URL`: the address people will type (for example `https://family.example.com`).
- `KINSHIP_PORT` and `KINSHIP_BIND`: the web port (default 8080). Use `KINSHIP_BIND=127.0.0.1` if your reverse proxy runs on the same machine.
- `TRUST_PROXY`: see "Behind a reverse proxy" below.

`.env` holds your passwords. Do not commit it or share it.

## 3. Create the backups and files folders

KinShip writes its backups to `./data/backups` and its encrypted photos to `./data/files`, both next to `compose.yml`. Create them before the first start so the api (user 1000, not root) can write to them:

```sh
mkdir -p data/backups data/files && sudo chown 1000:1000 data/backups data/files
```

Docker Desktop on macOS and Windows does not need the `chown`. Without a usable `BACKUP_PASSPHRASE` (step 2) KinShip still runs but makes no backups, and says so in Admin. Without `FILE_ENCRYPTION_KEY`, or without the `./data/files` mount, KinShip still runs but photos are off, and Admin → Storage & email says why.

## 4. Start it

```sh
docker compose up -d
docker compose ps        # wait until web, api and db say "healthy"
```

Only the `web` service publishes a port (plain HTTP, 8080 by default); the database and the api are not reachable from outside.

## 5. First run: create your account

Setup needs a one-time token, so a stranger who finds your site first cannot claim it. The token is printed in the api log:

```sh
docker compose logs api
```

Look for the box that says **"KinShip is not set up yet"** and copy the token. Open your site (for example `http://localhost:8080`) and the setup wizard starts. It has seven steps:

1. **Account**: the setup token, your name, your email (also your sign-in name) and a password of at least 12 characters.
2. **Tree**: a name for your tree and the color scheme.
3. **You**: your name, birth date and gender. This creates you as the first person on the tree and links your account to you.
4. **Partner**, 5. **Parents** and 6. **Children**: optional; press **Skip this step** to leave one out.
7. **Review**: press **Create my tree**.

Nothing is created until the last step, and then everything is created at once; if it fails, nothing is kept and your token still works. Refreshing or closing the tab restarts the wizard from step 1. You become the SuperAdmin and are signed in. The setup page never appears again once an account exists; if the connection drops right after **Create my tree**, sign in with the email and password you chose.

## 6. Add your family

Open **People** and **Add person**, or open your profile (**My profile**) and use **Add relative** to add parents, partners, children and brothers and sisters. **Family tree** draws them: drag to pan, scroll or pinch to zoom, and click a person to see their details. A small green leaf on someone opens their own family (a spouse's parents, or an adopted person's other family).

If you restart before finishing, a new token is made (look in the log again).

## Behind a reverse proxy

KinShip speaks plain HTTP on one port. Put a reverse proxy in front of it for HTTPS (Caddy, Nginx Proxy Manager, Traefik, a Cloudflare Tunnel) and point it at `http://<this machine>:8080`. Then:

- Set `PUBLIC_URL` to your `https://` address.
- Your proxy must pass on the original `Host` header (or send `X-Forwarded-Host`) and should send `X-Forwarded-Proto` and `X-Forwarded-For`. Common proxies do this by default.
- `TRUST_PROXY` tells KinShip which proxies to believe about those headers. The default trusts private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`). If your proxy reaches KinShip from a public address, add that address. Do not set it to `true` if the web port can be reached directly from the internet.
- If it is wrong you will see it: sign-in cookies are not marked `Secure` over HTTPS, every visitor shares one rate limit, or signing in fails with a "csrf" error. **Account menu → Deployment** (SuperAdmin only) warns when `PUBLIC_URL` is `https://` but your visit reached KinShip as plain http.
- **Photo uploads are up to 10 MB**, sent as the request body. KinShip's own web container allows that, but a reverse proxy in front of it may not: nginx and Nginx Proxy Manager refuse bodies over **1 MB** by default, so an upload fails with **413 Request Entity Too Large** before it reaches KinShip. Allow at least 12 MB for your KinShip address (nginx: `client_max_body_size 12m;`; Nginx Proxy Manager: add that line under Advanced; Caddy, Traefik and Cloudflare Tunnel allow it by default, though the free Cloudflare plan stops uploads over 100 MB, which is far above this). If you also let the proxy buffer requests, no change is needed beyond the size.

## Sending email

Email is optional. Without it KinShip works as before: invitation and set-password links are shown once for you to pass on.

**What is sent.** With email set up, KinShip sends:

- **Invitations**, when **Send by email** is ticked in **Invite user** (it is, by default, once email is set up). See "Inviting people".
- **Password reset links**, when someone uses **Forgot password?** on the sign-in page. See "Lost your password".
- **"Your password was changed"** to the account's owner whenever its password changes: by the owner, with a set-password link, or with `kinship set-password`. Not when the tree is set up or an invitation is accepted (that is the first password). It is a security notice and cannot be turned off. Its **Secure my account** button signs the account out everywhere, locks it, and emails a 1-hour link to choose a new password (see "Lost your password").
- **Test emails:** **Send test to me** on **Admin → Storage & email**, and the test button on **Admin → Emails** (where a SuperAdmin edits the wording of each email).

Every link in an email starts with `PUBLIC_URL`, and its secret part comes after a `#`, so it never reaches a server log.

### The settings

Everything is in `.env` (the **Email** section of `.env.example`, commented out). Nothing about email is stored in the database, and the key and the password are never shown in the app, returned by the API or written to a log. Restart KinShip after a change (`docker compose up -d`).

| Variable | What it is |
| --- | --- |
| `MAIL_PROVIDER` | `resend`, `smtp` or `off`. Optional: KinShip works it out (below). `off` turns email off even when the other settings are there. |
| `MAIL_FROM` | The sender: `tree@example.com` or `KinShip <tree@example.com>`, on one line. Required once a provider is set. |
| `RESEND_API_KEY` | Your [Resend](https://resend.com) API key (`re_...`). Or `RESEND_API_KEY_FILE`: the path of a file that holds it. |
| `SMTP_HOST` | The SMTP server's host name or address only (no `smtp://`, no user, no path). |
| `SMTP_PORT` | Optional. Default 587, or 465 with `SMTP_SECURE=tls`. |
| `SMTP_SECURE` | `starttls` (the default: the server must offer STARTTLS, or nothing is sent), `tls` (encrypted from the first byte, usually port 465), or `none` (no encryption; see below). |
| `SMTP_USER` | The SMTP user name. Optional. |
| `SMTP_PASSWORD` | The SMTP password. Or `SMTP_PASSWORD_FILE`: the path of a file that holds it. |
| `PUBLIC_URL` | Not an email setting, but every link and the logo in an email start with it: set it to the address people use. |

**The rules KinShip checks at start.** A setting that is only half there stops the api with `Configuration error:` and a sentence that says what is missing, so you never run with email half set up:

- **Which provider.** With `MAIL_PROVIDER` left out: `RESEND_API_KEY` (or its `_FILE`) means Resend, `SMTP_HOST` means SMTP, neither means "not set up". Both at once is refused: choose one with `MAIL_PROVIDER=resend` or `MAIL_PROVIDER=smtp`.
- **`MAIL_FROM`** is required once a provider is set, and must be one address, or a name and an address.
- **Resend** needs the key, as one word.
- **SMTP:** `SMTP_USER` and `SMTP_PASSWORD` go together: set both, or neither (a relay that needs no sign-in).
- **`SMTP_SECURE=none` with `SMTP_USER` is refused**: the password would cross the network in clear. `none` without a user and password is allowed, for a relay on a network you trust, and the api log warns about it at every start.
- A variable and its `_FILE` form together are refused (set one), and so is a value that still starts with `change-me`.
- **Certificates are always checked.** There is no setting to turn the check off.

### With Resend

1. In Resend, **add and verify your sending domain first** (Resend → Domains; it gives you DNS records to add). Until the domain is verified, Resend refuses every message.
2. Make an API key that can send (Resend → API Keys).
3. In `.env`:

   ```sh
   MAIL_FROM=Hale Family Tree <tree@hale.example>
   RESEND_API_KEY=re_your_key_here
   ```

KinShip talks to Resend's HTTPS API (`api.resend.com`), through `HTTPS_PROXY` if you set one.

### With an SMTP server

Your own mail server, your email host's SMTP service, or a relay. In `.env`:

```sh
MAIL_FROM=Hale Family Tree <tree@hale.example>
SMTP_HOST=smtp.hale.example
SMTP_PORT=587
SMTP_SECURE=starttls
SMTP_USER=tree@hale.example
SMTP_PASSWORD=your-smtp-password
```

For a provider that uses port 465, set `SMTP_SECURE=tls` (the port follows). For a relay on your own network that needs no password: `SMTP_SECURE=none` and no `SMTP_USER` or `SMTP_PASSWORD`.

**A server with a private certificate** (a home lab, a company's own certificate authority) cannot be used with `starttls` or `tls` yet: KinShip trusts only the usual public authorities, and there is no setting to turn the check off. See [#292](https://github.com/officialJCReyes/kinship/issues/292).

### Keeping the key or the password in a Docker secret

Instead of the value in `.env`, put it in a file and give KinShip the file's path with the `_FILE` variable. Next to `compose.yml`:

```sh
mkdir -p secrets
printf '%s' 'your-smtp-password' > secrets/smtp_password
sudo chown 1000:1000 secrets/smtp_password && chmod 600 secrets/smtp_password   # the api runs as user 1000
```

Then a `compose.override.yml` next to `compose.yml` (Docker Compose reads it by itself, and an update that replaces `compose.yml` leaves it alone):

```yaml
services:
  api:
    secrets:
      - smtp_password
secrets:
  smtp_password:
    file: ./secrets/smtp_password
```

and in `.env`, instead of `SMTP_PASSWORD=...`:

```sh
SMTP_PASSWORD_FILE=/run/secrets/smtp_password
```

The same works for `RESEND_API_KEY_FILE`. KinShip reads the file once at start; a final line break in it is ignored.

### Check it: Send test to me

Sign in as the SuperAdmin and open **Admin → Storage & email**. **Send test to me** sends a test email to **your own account's address** (never anyone else's), and the page shows within about half a minute whether it went. You can send 5 tests in 15 minutes, and 20 an hour for the whole install.

The same card shows what KinShip read from `.env` (a key or a password only as "set"), the sender, `PUBLIC_URL` (with a warning when it is still the default, or plain `http://` on an address that is not this computer), how many emails are **waiting to be sent**, how many **failed in the last 7 days**, the **last failure** and the **last test**.

A failure shows the provider's own words, cleaned: any key, password and email address in them is taken out, and they are cut at 300 characters. When KinShip recognises the usual cause it adds one plain sentence of advice: for Resend, a sending domain that is not verified, a key that is wrong or cannot send, or no connection to Resend; for SMTP, a user name or password the server refused, a certificate it could not check, a server that would not start encryption, or a server it could not reach (refused, not found or timed out).

### When the provider is down

Every email waits in an outbox in the database first, and the api sends it from there, so a slow or broken provider never slows KinShip down.

- A send that fails is **tried again: 7 attempts in all, waiting 1 minute, 5 minutes, 15 minutes, 1 hour, 3 hours and 6 hours** between them (about 10 hours). After the last one the email counts as failed and shows as the last failure.
- A refusal that can never succeed (the provider says so) fails at once, without retries.
- An email whose link stops working before it can be sent is cancelled, never sent late.
- **A restart loses nothing**: what was waiting is sent once the api is back.
- **Delivery is at least once.** If the api dies in the middle of a send, the email is sent again later, so in that rare case someone can get it twice (with Resend the duplicate is dropped).
- The text of an email is deleted from the outbox once it is sent, failed or cancelled; the rest of the row goes after 30 days.

### The logo in emails

Every email shows the KinShip logo, loaded from `PUBLIC_URL/email/logo.png` (the web container serves it without sign-in; it is the only image in an email, and there is no tracking pixel). While `PUBLIC_URL` is `localhost`, mail apps such as Gmail cannot load it and show the word "KinShip" instead. That is harmless.

## Inviting people

Sign in as a SuperAdmin or Family Admin, open the account menu (your name, top right) and choose **Admin**, then **Invite user**. Enter their email address, choose a role, optionally a person on the tree who has no account yet, and optionally a short note. The link works once and lasts 7 days. Whoever opens it chooses a password and is signed in. An account linked to nobody can be linked later under **Admin → Users → Link to a person**.

- **With email set up**, **Send by email** is ticked: KinShip emails the invitation (your name, the role and what it allows, the person if any, and your note) and does not show you the link. **Admin → Users** shows the invitation as **Sent by email**, with the state of the email: waiting, sent, or **Email failed** (the reason is on **Admin → Storage & email**). **Resend** sends a new email with a new link (the link in the earlier email stops working).
- **Without email**, or with the box unticked, KinShip makes a link to copy and send yourself; Users shows it as **Link shown once**. It is shown only once.
- Either way, **Make a new link** shows a fresh link to copy (it cancels the old one, emailed or not), and **Revoke** cancels it.

## Lost your password

**Forgot password?** The sign-in page has a **Forgot password?** link when email is set up and single sign-on is off (while it is on, the provider handles passwords; see "Single sign-on" below). It asks for the email address and always answers the same thing, "If that address has an account, a reset link is on its way", whether or not the address has an account, so it tells nobody who has one. An enabled account with a password gets a link that works once for **1 hour**; asking again cancels the earlier link, and so does an admin's set-password link (only one reset or set-password link per account is open at a time). Requests are limited quietly (3 an hour per address, 10 every 15 minutes per network address, 100 an hour for the whole server); past a limit the page answers the same but nothing is sent. Without email the sign-in page says "Forgot your password? Ask an admin for a set-password link." as before.

Someone can spend an address's 3 requests an hour, or cancel an admin's open set-password link, by asking for resets for that address. Nothing else happens to the account; the admin makes another link.

**Anyone who is not a SuperAdmin, or with no email:** ask an admin. On **Admin → Users**, **Set-password link** makes a 24-hour link for that account (a Family Admin can do this for Members and Users; a SuperAdmin for anyone but themselves). Using it signs the account out everywhere, and the account's **My settings** page shows that an admin set the password.

**An account locked by "Secure my account"** (the button in the "password changed" email): the page asks before it does anything, and only **Yes, secure my account** signs the account out everywhere, locks it and emails a 1-hour reset link to the account's own address. Any new password unlocks it, from that link, an admin's set-password link, or the command below. Until then it cannot sign in, and the sign-in page says "wrong password" as for any wrong password. If the reset email does not arrive (or email is down), an admin makes a set-password link; if the locked account is the only SuperAdmin, whoever runs the server uses the command below, which needs no email.

**A SuperAdmin who is locked out** (the only admin of a family always is one): whoever runs the server sets a new password from the command line; it asks twice, shows nothing, signs that account out everywhere and unlocks it. It works with email off too:

```sh
docker compose exec -it api kinship set-password you@example.com
```

For a script, pipe the password in: `printf '%s' "$NEW_PASSWORD" | docker compose exec -T api kinship set-password you@example.com --password-stdin`. This command exists only inside the container and cannot be reached over HTTP.

A new password does not turn off two-step sign-in: a SuperAdmin still needs the code (below).

## Two-step sign-in for SuperAdmins

Every SuperAdmin signs in with their password **and** a 6-digit code from an authenticator app on their phone (for example Aegis, 2FAS, Google Authenticator or Microsoft Authenticator). Other roles sign in with their password only. There is no setting to turn it off.

- **Setting it up.** The first time a SuperAdmin signs in (at the end of the first-run setup, after the upgrade to 0.4.0, or after being made a SuperAdmin) KinShip shows a QR code to scan (or a key to type into the app), asks for the first code, and then shows **ten recovery codes, once**. Copy or download them and keep them apart from the phone. Until a SuperAdmin has done this, **their password alone reaches that setup page**, so do it straight away. **Admin → Users** shows SuperAdmins who have not set it up yet.
- **Signing in.** After the password, enter the code the app shows. A code works once; a phone up to 30 seconds off is fine. After 5 wrong codes from one network address (15 minutes) or 10 for the account (an hour) the code step waits.
- **Lost phone, with a recovery code.** On the code step choose **Use a recovery code**. Each works once; the page says how many are left. Then set up the new phone in **My settings** (below).
- **My settings → Two-step sign-in** (SuperAdmins only) shows since when the current authenticator is set up and how many recovery codes are left, with a warning at 3 or fewer. Both of its actions ask for the code from the app or a recovery code, and wrong codes there count against the same limits as the code step:
  - **Make new recovery codes** replaces all ten (the old ones stop working) and shows the new ones once, with Copy and Download.
  - **Set up a new authenticator** (a new phone or another app) also asks for your password, then shows a new QR code. **The current authenticator keeps working until you enter the first code from the new one**, so stopping half-way changes nothing. Once it is confirmed the old app stops working and you get ten new recovery codes. Other devices stay signed in.
  - There is no button to turn two-step sign-in off; only `kinship reset-totp` (below) does that.
- **Lost phone and no recovery code.** Whoever runs the server turns two-step sign-in off for that account; it deletes the authenticator, the recovery codes and every session, and the next sign-in sets up a new authenticator. Sign in and set it up at once:

```sh
docker compose exec api kinship reset-totp you@example.com
```

The secret each authenticator app uses is stored in the database (not in `.env`): KinShip's own backups are encrypted with your backup passphrase, but a database dump you make by hand holds it in the clear, so protect such a dump like your `.env`. A restore brings the authenticators back; a backup from before 0.4.0 brings its SuperAdmins back without one, and they set it up again.

## Single sign-on (OpenID Connect)

KinShip can let people sign in with an OpenID Connect provider instead of a KinShip password: any standards-compliant provider is expected to work, and it is tested with Authentik. It is off unless you switch it on.

**While single sign-on is on, signing in with a KinShip password is switched off for everyone, SuperAdmins included.** The sign-in page shows only **Sign in with \<provider\>**; invitations are accepted only through the provider; set-password links, **Forgot password?** emails and an admin's **Set-password link** are refused. When the api starts with single sign-on on, everyone signed in with a password is signed out (and with it off, everyone signed in through the provider). An SSO session lasts at most 24 hours. Signing out of KinShip does not sign you out of the provider.

**Before you switch it on**, make sure every person who should keep using KinShip has an account at the provider with the **same email** as their KinShip account, and that the provider **verifies emails**. The first sign-in through the provider links to the KinShip account with the same email (case ignored) when the provider says the email is verified, the account is not disabled and it has no identity from this provider yet. An account that matches nobody at the provider cannot sign in while single sign-on is on.

> **Warning: an email match trusts the provider.** Anyone who can create an account with a given email at your provider can sign in as the KinShip account with that email. Use a provider that verifies email addresses, and do not let people pick an unverified email there.

**Set it up:**

1. At the provider, create an OpenID Connect application (a confidential client, Authorization Code flow; KinShip always uses PKCE). Register this **redirect URI**, with your `PUBLIC_URL`:
   ```
   https://tree.example.com/api/auth/oidc/callback
   ```
   `PUBLIC_URL` must be the address people use: the redirect URI is made from it, never from the request.
2. In `.env` (see the "Single sign-on" lines in `.env.example`):
   ```
   OIDC_ENABLED=true
   OIDC_ISSUER_URL=https://auth.example.com/application/o/kinship/
   OIDC_CLIENT_ID=kinship
   OIDC_CLIENT_SECRET=...
   OIDC_PROVIDER_NAME=Authentik
   ```
   `OIDC_ISSUER_URL` is the provider's issuer exactly as its discovery document (`/.well-known/openid-configuration`) names it, a trailing slash included, and must start with `https://`. The secret can be a Docker secret instead (`OIDC_CLIENT_SECRET_FILE`, as for the email settings). `OIDC_SCOPES` (default `openid profile email groups`) and `OIDC_GROUPS_CLAIM` (default `groups`) are optional.
3. Restart: `docker compose up -d`. The api's log says `single sign-on is on` and repeats the redirect URI. With `OIDC_ENABLED=true` and the issuer, client ID or secret missing, the api does not start, and its log says what is missing. A provider that cannot be reached does not stop KinShip; the sign-in page then says the provider cannot be reached.
4. Check it in **account menu → Admin → Sign-in & SSO** (SuperAdmin only). It shows what KinShip read from `.env` (never the client secret), the redirect URI with a **Copy** button, the group names, and whether your own break glass is ready. **Test discovery** fetches the provider's discovery document and says whether its issuer matches `OIDC_ISSUER_URL` exactly (a trailing slash included) and whether it advertises groups. The same page lists what the provider changed (links, unlinks and roles), newest first. While single sign-on is off, the page shows the settings that are in `.env` anyway and the steps to turn it on. **Deployment** (account menu) has a short single sign-on card too.

**In Admin → Users**, the Sign-in column names the provider for an account linked to it, or says **Local password**. While single sign-on is on, an account the provider matches with nobody is marked **Local only: cannot sign in while SSO is on**: add that person at the provider (with the same, verified email) or invite them again. An invitation sent while single sign-on is on tells the person to choose **Continue with \<provider\>** and to set no KinShip password.

**Invitations** still work: the invited person opens the link and chooses **Continue with \<provider\>**. The account gets the email the invitation was sent to (the link is the proof), the invited role (or the role from the groups, when group roles are on, below) and the person, whatever email the provider has.

### Group roles

With group roles, the provider's groups decide each SSO account's role. Name the groups in `.env`; setting at least one of these lines turns group roles on:

```
OIDC_GROUP_SUPERADMIN=kinship-superadmins
OIDC_GROUP_FAMILY_ADMIN=kinship-family-admins
OIDC_GROUP_MEMBER=kinship-members
OIDC_GROUP_USER=kinship-users
```

The names are examples, not defaults. Each line can list several groups, comma separated. KinShip reads the groups from the claim named by `OIDC_GROUPS_CLAIM` (default `groups`) in the ID token, or from the provider's userinfo answer when the token does not carry it, as a list or a single name. **Names are compared exactly, case included** (`Kinship-Members` is not `kinship-members`). A provider that sends group IDs instead of names works too: put the IDs in these lines.

- **The highest role wins**, SuperAdmin over Family Admin over Member over User, and **someone in none of these groups gets User** (read-only). To keep someone out of KinShip altogether, do not let them use the KinShip application at the provider (below).
- **The role is checked again at every sign-in.** A change at the provider applies the next time the person signs in, and at the latest within 24 hours (an SSO session lasts no longer). In **Admin → Users** the role of an account linked to the provider reads "Set by \<provider\>" and cannot be changed there. Local accounts keep roles managed in KinShip.
- **A new person** who signs in through the provider with a verified email, and matches no KinShip account, gets a new account with the role from the groups and no person; an admin links it to a person. Without group roles, such a sign-in is refused (invite the person instead).
- **The first sign-in that links an existing account by email never lowers its role**: KinShip keeps the old role that once and records it for the SuperAdmins, so a mistake in the group names cannot demote every admin at once. From the next sign-in, the groups apply.
- **The last SuperAdmin is never lowered**, by a group or anything else. Their sign-in keeps the role, KinShip records it and logs a warning.
- **SuperAdmin by group needs the break glass first.** A group makes an account SuperAdmin only when it already is one, or has a KinShip password **and** an authenticator app set up. Until then the account gets its highest other role, and **My settings** says what is missing. It sets both there while signed in through the provider: **Account → Set a local password**, then **Two-step sign-in → Set up authenticator app** (the recovery codes are shown once, with Copy and Download). The second step makes it a SuperAdmin at once. Neither is ever asked at a sign-in through the provider; they are for the break glass below.
- Every link, unlink and role the provider changed is kept a year for the SuperAdmins (**Admin → Sign-in & SSO**). A SuperAdmin can **Unlink** an account from the provider in **Admin → Users** (the row's menu, **Unlink from \<provider\>**; never their own account): it is signed out at once, and its next sign-in through the provider links it again by verified email.

**Restricting the application to chosen groups (Authentik):** open the KinShip application, then **Policy / Group / User Bindings**, and bind the groups that may use KinShip (for example the four above). Someone in none of them is then refused by Authentik before KinShip sees them. Other providers have a similar setting ("assigned users and groups", "access policy").

**Sending the groups (Authentik):** the default `profile` scope mapping of an OAuth2/OpenID provider already sends a `groups` claim with the group names. Keep `groups` in `OIDC_SCOPES` for providers that need a scope for it.

**The first-run setup** still makes the first SuperAdmin with a password, even with these settings in `.env`. It then asks you to sign in with the provider using the same email. Keep that password: it is your way back in (below).

**A private network or your own certificate authority.** The api reaches the provider directly, or through `HTTPS_PROXY` when that is set. If the provider's certificate is signed by your own certificate authority, give the api that CA's certificate: put it next to `compose.yml`, mount it with a `compose.override.yml`, and name it in `.env`:

```yaml
# compose.override.yml
services:
  api:
    volumes:
      - ./ca.pem:/run/secrets/ca.pem:ro
```

```
NODE_EXTRA_CA_CERTS=/run/secrets/ca.pem
```

### The break glass: when the provider is down or misconfigured

Switching single sign-on off is the only way to sign in with a password again, and it works when nobody can sign in:

1. In `.env`, set `OIDC_ENABLED=false` (leave the other `OIDC_` lines: switching back on is one edit).
2. `docker compose up -d`. Everyone signed in through the provider is signed out.
3. Sign in with your KinShip email and password; a SuperAdmin then enters the code from the authenticator app.
4. Fix the provider, set `OIDC_ENABLED=true` again and restart.

**Get the break glass ready before you need it.** Each SuperAdmin, while signed in through the provider, sets a local password and an authenticator app in **My settings** (**Account → Set a local password**, then **Two-step sign-in → Set up authenticator app**). Until both are set, a line at the top of every page says so; it blocks nothing. The first SuperAdmin has the password from setup. An account made through the provider has no KinShip password until it sets one; for it, **Download** and **Restore** in Admin → Backups say to set one first, since they ask for the password again. From the server, `docker compose exec -it api kinship set-password <email>` sets one for any account.

## Updating

**Admin → Updates** (SuperAdmin only) tells you when a new version exists, and **What's changing** shows what it brings. Read it, and [UPGRADE.md](UPGRADE.md), first. **Back up before every update** (Admin → Backups → Back up now, then copy it off the server). When a release changes the database or breaks something, the notice hides the steps until you have a backup from the last 24 hours.

1. Change `KINSHIP_VERSION` in `.env` to the new version (both images always share it).
2. `docker compose pull && docker compose up -d`.

KinShip never updates itself. The web and the api must be the same version; if they differ, KinShip shows a page that says so and works again once both match.

After an update, every admin sees a **What's new** popup once at their next sign-in. It can be opened again from **Account menu → About KinShip → What's new**.

Database changes are applied automatically when the api starts. **Before it applies any, it writes an encrypted safety copy of the database** to `data/backups/pre-upgrade-<from>-to-<to>.tar.enc` (the newest three are kept) and checks that it opens. It sits on the same server, so it does not replace your own backup. If the copy cannot be made the upgrade does not start and your data is untouched; the api log says why. On a big database the copy can take minutes, and `docker compose ps` says "starting" until it is done.

To go back after a database change there are no down-migrations: put the old version back and restore the backup you took (see "Back up and restore").

### The update check

Once a day KinShip reads GitHub's public list of releases for this project (`api.github.com`) and shows a notice to the SuperAdmin. It sends **nothing about your installation**; GitHub sees your server's address, as with any download. There is no email. The switch is **Admin → Updates → Check for new versions** (on by default), not a setting in `.env`. With no internet access the check fails quietly; turn it off if you like. **Include pre-releases** (off) also offers release candidates, and **Check now** runs it at once.

If your server reaches the internet through a proxy, set `HTTPS_PROXY` (and `NO_PROXY`) in `.env`. The only other outgoing web request KinShip makes is to Resend's API, and only when you set it up to send email that way (an SMTP server is reached directly, without the proxy).

## Back up and restore

**What a backup is.** One encrypted file, `data/backups/kinship-YYYY-MM-DD-HHMM.tar.enc` (UTC), holding a copy of the whole database and, unless you switch off "Include uploaded files" in Admin → Backups, **a full copy of every photo** (so the folder grows with your photos; Admin shows the size). It is encrypted with `BACKUP_PASSPHRASE`, which the backup does not contain: keep it somewhere other than this server. Without it nobody can open the backup. **The photos inside it are encrypted with your `FILE_ENCRYPTION_KEY`, which the backup does not contain either: keep that key too, or the photos in a backup can never be opened.** "Test the latest backup" reads about 20 of the photos back with the key on this server and says "N files, X MB, key OK".

**Making them.** Backups run on a schedule inside the api (every day at 03:00 by default; change the schedule, how many to keep and the time zone in **Admin → Backups**, SuperAdmin only). **Back up now** makes one at once, and **Test the latest backup** restores the newest one into a temporary database, compares it, and throws it away. **Download** asks for your password again. From the command line:

```sh
docker compose exec api kinship backup              # make one now
docker compose exec api kinship backup-list         # what is in the folder
docker compose exec api kinship backup-verify kinship-2026-11-14-0300.tar.enc --full
```

Copy `data/backups` (and your `.env`) somewhere else regularly: a backup on the same disk does not survive the disk.

**If a backup says the database owner cannot read every row.** KinShip's database owner role must be a superuser (the default in the `postgres` image) or have `BYPASSRLS`, otherwise a dump would silently miss rows hidden by row-level security. If you gave KinShip a plain owner role, a superuser must run this once: `docker compose exec db psql -U postgres -c 'ALTER ROLE "<DB_OWNER_USER>" BYPASSRLS;'`.

### Restoring

A restore **replaces everything**: people, accounts, settings. There are two ways.

**From the app (the usual way).** **Admin → Backups**, SuperAdmin only: press **Restore** next to a backup. KinShip first checks the backup (nothing changes) and tells you what it will do; then you type your password and the word `RESTORE`. KinShip makes a safety copy of what is there, pauses the site (people see a maintenance page), replaces the database in one transaction, and **restarts itself**; everyone is signed out, you too, and the page says how it ended. The password you sign in with afterwards is the one the account had when the backup was made, and accounts that were deleted or disabled since then come back active (review Admin → Users). To undo it, restore the `pre-restore-<time>.tar.enc` copy it made. It needs:

- **a restart policy**: the `compose.yml` in this repository has `restart: unless-stopped`. If you run KinShip with your own compose file or `docker run`, give the api container a restart policy, or it stays stopped after a restore;
- **a usable `BACKUP_PASSPHRASE`** in `.env` (it is never typed in the browser);
- **free space** in the backups folder of at least **twice the size of the database plus the photos** (the safety copy holds the photos that are here now, and the unpacked backup holds its own), and **at least the size of the database free on the PostgreSQL volume** (the old data stays until the new data is committed). If the backup carries photos, the **files folder** needs room for them too (the new photos are unpacked beside the current ones, then swapped in). The refusal gives each amount;
- **for a backup that carries photos, the same `FILE_ENCRYPTION_KEY` that sealed them.** The photos in a backup are encrypted with your key, which the backup does not hold. A different key is refused before anything changes (a restore would leave photos nobody can open), so keep the key with your other secrets.

**What happens to the photos.** If the backup carries photos, they replace the photos here: they are unpacked and checked first, the database is restored, and the files are swapped in right after (if KinShip is stopped in between, the next start finishes or abandons it by itself, and either way nothing is half-done). The safety copy holds the photos that were here, so restoring it undoes this. If the backup does **not** carry photos (a safety copy made before an upgrade, or one made with "Include uploaded files" off), the files folder is **left as it is**: photos uploaded since the backup lose their place in the family and are removed after **7 days**; a photo whose file is missing shows a placeholder.

It does not work for a brand-new server (nobody can sign in yet): use the command line below.

**From the command line** (a new server, a backup made with another passphrase, or when KinShip will not start). Done on the server with KinShip stopped:

```sh
docker compose stop web api
docker compose run --rm api kinship restore kinship-2026-11-14-0300.tar.enc   # asks you to type RESTORE
docker compose up -d
```

It checks the whole backup first, makes a safety copy of what is there (`pre-restore-<time>.tar.enc`), then replaces the database in **one transaction**; if anything fails, the database is exactly as it was. It refuses a backup made by a newer KinShip or PostgreSQL, one with other database role names, one whose photos were sealed with a different `FILE_ENCRYPTION_KEY` than the server's, one when the backups folder (or the files folder) does not have the room it needs, and any restore while KinShip is running. It puts the photos back and says how many. Afterwards everyone is signed out and open invitations and set-password links are cancelled. A backup from an older version is brought up to date at the next start. `--yes` skips the question (for scripts), and the passphrase comes from `.env` or `--passphrase-file`.

### A new machine, after a disaster

You need the backup file, your `.env` (**the same database and role names**, and the backup passphrase) and `compose.yml`.

1. Install Docker, put `compose.yml` and `.env` in a folder, `mkdir -p data/backups`, and copy the backup file into it (`chown 1000:1000` as in step 3).
2. `docker compose up -d db --wait` (a new, empty database).
3. `docker compose run --rm api kinship restore kinship-2026-11-14-0300.tar.enc --yes`. It creates the app role itself.
4. `docker compose up -d`.

### Opening a backup without KinShip

You need only the file and the passphrase. **Plain `openssl` cannot open it** (it does not do chunked AES-GCM). Use the stand-alone script, which needs only Node.js: `BACKUP_PASSPHRASE='…' node kinship-decrypt.mjs backup.tar.enc out.tar` ([docs/backup/kinship-decrypt.mjs](docs/backup/kinship-decrypt.mjs)), or the image: `docker run --rm -it -v "$PWD:/b" -e BACKUP_PASSPHRASE ghcr.io/officialjcreyes/kinship-api:<version> kinship backup-decrypt /b/backup.tar.enc /b/out.tar`. Then `tar -xf out.tar`; `database.dump` is a PostgreSQL custom-format dump for `pg_restore`. The format is written down in [docs/backup-format.md](docs/backup-format.md).

### A plain safety copy (`.sql.gz`)

Without a usable passphrase the safety copy before an upgrade is a plain `pre-upgrade-….sql.gz` (mode 0600, on the same disk). `kinship restore` never runs it: it has no password protecting it from being changed, and its SQL would run as the database owner. To use one by hand, into an **empty** database, as the person who trusts the file:

```sh
# The dump gives rights to the app role, but roles are not part of a dump: create it first
# (your DB_APP_USER from .env; kinship_app by default).
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE ROLE kinship_app LOGIN"'
# Use the name of your copy: from 0.2.1 to 0.3.0 it is pre-upgrade-0016-to-0024.sql.gz.
gunzip -c data/backups/pre-upgrade-0016-to-0024.sql.gz | docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -1 -q'
docker compose up -d      # KinShip sets the app role's password from .env when it starts
```

Set a passphrase so the safety copy is encrypted next time.

### A manual dump (no KinShip needed)

```sh
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' | gzip > "kinship-$(date +%F).sql.gz"
```

`.env` holds your passwords: keep it with your backups, somewhere other than this server.

## Stopping and removing

```sh
docker compose down        # stop; the data stays in the volume
docker compose down -v     # stop and DELETE the data
```

## Something wrong?

- `docker compose ps` shows which service is unhealthy; `docker compose logs api` explains why.
- `Configuration error: ... is still the placeholder` means a password in `.env` still starts with `change-me`. (The backup passphrase is the exception: the api starts without a usable one, makes no backups, and Admin → Backups says so.)
- **"KinShip did not start: The safety copy before the database upgrade could not be made"**: the log says why (the backups folder is missing or not writable, no free space, a failing `pg_dump`) and how to fix it. If you cannot, and you have your own backup and accept upgrading without the copy, start once with `KINSHIP_SAFETY_COPY=skip` added under `environment:` of the `api` service (or in `.env`), then remove it again. It is recorded in the upgrade log. Do not leave it set.
- **"The backups folder cannot be written to"** after updating from an earlier release: your `compose.yml` has no backups volume yet. Add the lines under `api:` shown in [UPGRADE.md](UPGRADE.md) and create the folder.
- Report bugs at <https://github.com/officialJCReyes/kinship/issues>. Security problems go through the private reporting form described in [SECURITY.md](SECURITY.md).
