// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Secure my account" (step 54, ADR 0041): the link in the "password changed" notice. Using it signs the account out
// everywhere, retires its links, locks it and emails a 1-hour set-password link to its own address. A locked account signs in
// like a wrong password (the same dummy argon2 check as an unknown address). Every way to set a password clears the lock:
// the emailed reset, an admin's set-password link and the CLI, which also works with email off. The lock touches nothing
// else: not the person link, not the role, not the data.
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as passwordModule from '../src/auth/passwords.js';
import { runCli } from '../src/cli.js';
import type { CliDeps } from '../src/cli.js';
import { createOwnerDb } from '../src/db.js';
import { createMailService } from '../src/mail/outbox.js';
import { PASSWORD, cookieHeader, login, post } from './helpers/app.js';
import { flowSetup, linkIn, MAIL_ON, outbox, PUBLIC_URL } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';

// Count password checks without changing them (the method auth.test.ts uses for an unknown address).
vi.mock('../src/auth/passwords.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/auth/passwords.js')>();
  return { ...original, verifyPassword: vi.fn(original.verifyPassword) };
});

const NEW = 'a brand new passphrase';
const DUMMY = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/;

let s: FlowSetup;
beforeAll(async () => {
  s = await flowSetup();
}, 90_000);
afterAll(() => s.close());
afterEach(() => vi.mocked(passwordModule.verifyPassword).mockClear());

const who = () => s.family.account.member;
const lookup = (token: string) => post(s.t.app, '/api/links/lookup', { token });
const secure = (token: string) => post(s.t.app, '/api/links/secure', { token });

/** Changes the member's password (so a notice with a secure link goes) and returns that link's token. */
async function noticeLink(): Promise<string> {
  const cookie = cookieHeader(await login(s.t.app, who().email, PASSWORD));
  const changed = await post(
    s.t.app,
    '/api/auth/password',
    { currentPassword: PASSWORD, newPassword: NEW },
    { cookie },
  );
  expect(changed.statusCode).toBe(204);
  const notice = (await s.flush()).find((m) => m.subject === 'Your KinShip password was changed');
  // Back to the usual password for the next steps (as the owner role, so no second notice).
  await sql`update users set password_hash = (select password_hash from users where id = ${s.family.account.user.id})
             where id = ${who().id}`.execute(s.t.owner);
  return linkIn(notice, 'secure');
}

const state = async () =>
  (
    await sql<{
      password_locked_at: Date | null;
      role: string;
      person_id: string | null;
      sessions: number;
      open_links: number;
    }>`
      select u.password_locked_at, u.role, u.person_id,
             (select count(*)::int from sessions x where x.user_id = u.id) as sessions,
             (select count(*)::int from account_links l
               where l.user_id = u.id and l.accepted_at is null and l.revoked_at is null) as open_links
        from users u where u.id = ${who().id}`.execute(s.t.owner)
  ).rows[0]!;

beforeEach(async () => {
  await s.flush();
  await sql`update users set password_locked_at = null where id = ${who().id}`.execute(s.t.owner);
  await sql`delete from account_links where kind in ('reset', 'secure')`.execute(s.t.owner);
});

describe('using a secure link', () => {
  it('signs out everywhere, retires the links, locks, and emails a 1-hour reset; the person link and role stay', async () => {
    const before = await state();
    const token = await noticeLink();
    const other = cookieHeader(await login(s.t.app, who().email));
    const adminLink = await s.as('superadmin', 'POST', `/api/admin/accounts/${who().id}/set-password-link`);
    expect((await lookup(token)).json()).toMatchObject({ kind: 'secure', displayName: 'member' });

    const used = await secure(token);
    expect(used.statusCode).toBe(200);
    expect(used.json()).toEqual({ status: 'secured', emailed: true });
    expect(used.headers['cache-control']).toBe('no-store');

    const after = await state();
    expect(after.password_locked_at).toBeInstanceOf(Date);
    expect(after.sessions).toBe(0);
    expect(after.role).toBe(before.role);
    expect(after.person_id).toBe(before.person_id);
    expect(after.open_links).toBe(1); // only the new emailed reset
    expect((await s.t.app.inject({ url: '/api/auth/me', headers: { cookie: other } })).statusCode).toBe(401);
    expect((await lookup(adminLink.body?.['token'] as string)).statusCode).toBe(404);

    const reset = (await s.flush()).find((m) => m.subject === 'Reset your KinShip password');
    expect(reset?.to).toBe(who().email);
    expect(reset?.text).toContain('expires in 1 hour');
    expect((await lookup(linkIn(reset, 'reset'))).statusCode).toBe(200);
  });

  it('works once: a second use, a used, expired or unknown link, and a disabled account all get invalid_link', async () => {
    const token = await noticeLink();
    expect((await secure(token)).statusCode).toBe(200);
    expect((await secure(token)).json()).toEqual({ error: 'invalid_link' });
    expect((await secure('A'.repeat(43))).statusCode).toBe(404);

    await sql`update users set password_locked_at = null where id = ${who().id}`.execute(s.t.owner);
    const expired = await noticeLink();
    await sql`update account_links set expires_at = now() - interval '1 second' where kind = 'secure'
               and accepted_at is null`.execute(s.t.owner);
    expect((await secure(expired)).statusCode).toBe(404);

    const disabled = await noticeLink();
    await sql`update users set disabled_at = now() where id = ${who().id}`.execute(s.t.owner);
    try {
      expect((await lookup(disabled)).statusCode).toBe(404);
      expect((await secure(disabled)).statusCode).toBe(404);
      expect((await state()).password_locked_at).toBeNull();
    } finally {
      await sql`update users set disabled_at = null where id = ${who().id}`.execute(s.t.owner);
    }
  });

  it('is replaced by the next notice’s link', async () => {
    const first = await noticeLink();
    const second = await noticeLink();
    expect((await secure(first)).statusCode).toBe(404);
    expect((await secure(second)).statusCode).toBe(200);
  });

  it('never sets a password: the accept route refuses a secure link', async () => {
    const token = await noticeLink();
    const tried = await post(s.t.app, '/api/links/accept', { token, password: 'attacker chosen password' });
    expect(tried.json()).toEqual({ error: 'invalid_link' });
    expect((await login(s.t.app, who().email, 'attacker chosen password')).statusCode).toBe(401);
  });

  it('locks even with email off (nothing is sent) and says so', async () => {
    const token = await noticeLink();
    // A second app on the same database, with email off (as if it had been turned off since the notice went).
    const { buildApp } = await import('../src/app.js');
    const { readVersion } = await import('../src/version.js');
    const app = buildApp({
      db: s.t.db,
      version: readVersion('abc1234', '2026-11-15T19:04:05Z'),
      logLevel: 'silent',
      sessions: { idleSeconds: 3600, maxSeconds: 86_400 },
      failureDelayMs: 0,
      mail: createMailService({ config: { provider: 'off' }, ownerDb: s.t.owner, log: () => undefined }),
      publicUrl: PUBLIC_URL,
    });
    try {
      const used = await post(app, '/api/links/secure', { token });
      expect(used.json()).toEqual({ status: 'secured', emailed: false });
      expect((await state()).password_locked_at).toBeInstanceOf(Date);
      expect((await outbox(s.t)).filter((r) => r.status === 'queued')).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('a locked account signing in', () => {
  it('gets the same answer as a wrong password, after the same dummy argon2 check as an unknown address', async () => {
    await sql`update users set password_locked_at = now() where id = ${who().id}`.execute(s.t.owner);
    const verify = vi.mocked(passwordModule.verifyPassword);
    verify.mockClear();
    const locked = await login(s.t.app, who().email, PASSWORD); // even the right password
    expect(verify).toHaveBeenCalledTimes(1);
    expect(String(verify.mock.calls[0]?.[0])).toMatch(DUMMY);

    verify.mockClear();
    const unknown = await login(s.t.app, 'nobody@hale.example', PASSWORD);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(String(verify.mock.calls[0]?.[0])).toMatch(DUMMY);

    const wrong = await login(s.t.app, s.family.account.unlinked.email, 'not the password');
    for (const response of [locked, unknown]) {
      expect(response.statusCode).toBe(401);
      expect(response.body).toBe(wrong.body);
      expect(Object.keys(response.headers).sort()).toEqual(Object.keys(wrong.headers).sort());
    }
  });
});

describe('every way to set a password clears the lock', () => {
  const lock = () => sql`update users set password_locked_at = now() where id = ${who().id}`.execute(s.t.owner);

  it('the emailed reset (from the secure link)', async () => {
    const token = await noticeLink();
    await secure(token);
    const reset = linkIn(
      (await s.flush()).find((m) => m.subject === 'Reset your KinShip password'),
      'reset',
    );
    const done = await post(s.t.app, '/api/links/accept', { token: reset, password: NEW });
    expect(done.statusCode).toBe(201);
    expect((await state()).password_locked_at).toBeNull();
    expect((await login(s.t.app, who().email, NEW)).statusCode).toBe(200);
    const via = await sql`select password_changed_via from users where id = ${who().id}`.execute(s.t.owner);
    expect(via.rows).toEqual([{ password_changed_via: 'reset_email' }]);
    await sql`update users set password_hash = (select password_hash from users where id = ${s.family.account.user.id})
               where id = ${who().id}`.execute(s.t.owner);
  });

  it('an admin’s set-password link', async () => {
    await lock();
    const made = await s.as('superadmin', 'POST', `/api/admin/accounts/${who().id}/set-password-link`);
    expect((await post(s.t.app, '/api/links/accept', { token: made.body?.['token'], password: NEW })).statusCode).toBe(
      201,
    );
    expect((await state()).password_locked_at).toBeNull();
    await sql`update users set password_hash = (select password_hash from users where id = ${s.family.account.user.id})
               where id = ${who().id}`.execute(s.t.owner);
  });

  const cli = (mail?: CliDeps['mail']): CliDeps => ({
    openDb: () => s.t.test.track(createOwnerDb(s.t.test.config)),
    readPassword: () => Promise.resolve(NEW),
    out: () => undefined,
    err: () => undefined,
    ...(mail ? { mail } : {}),
  });

  it('the CLI, which also sends the notice when email is set up', async () => {
    await lock();
    const out: string[] = [];
    const mail = createMailService({ config: MAIL_ON, log: () => undefined });
    const deps = { ...cli(() => ({ mail, publicUrl: PUBLIC_URL })), out: (text: string) => void out.push(text) };
    expect(await runCli(['set-password', who().email], deps)).toBe(0);
    expect(out.join('\n')).toContain('The new password unlocks it');
    expect(out.join('\n')).toContain('"password changed" email');
    expect((await state()).password_locked_at).toBeNull();
    const via = await sql`select password_changed_via from users where id = ${who().id}`.execute(s.t.owner);
    expect(via.rows).toEqual([{ password_changed_via: 'cli' }]);
    // Queued by the CLI; the api's job sends it.
    const notice = (await s.flush()).find((m) => m.subject === 'Your KinShip password was changed');
    expect(notice?.to).toBe(who().email);
    linkIn(notice, 'secure');
    await sql`update users set password_hash = (select password_hash from users where id = ${s.family.account.user.id})
               where id = ${who().id}`.execute(s.t.owner);
  });

  it('locked account, email off: the CLI still gets the owner back in', async () => {
    await lock();
    const off = createMailService({ config: { provider: 'off' }, log: () => undefined });
    expect(
      await runCli(
        ['set-password', who().email],
        cli(() => ({ mail: off, publicUrl: PUBLIC_URL })),
      ),
    ).toBe(0);
    expect((await state()).password_locked_at).toBeNull();
    expect((await login(s.t.app, who().email, NEW)).statusCode).toBe(200);
    expect(await outbox(s.t).then((rows) => rows.filter((r) => r.status === 'queued'))).toEqual([]);
    await sql`update users set password_hash = (select password_hash from users where id = ${s.family.account.user.id})
               where id = ${who().id}`.execute(s.t.owner);
  });
});

describe('who can make a secure link', () => {
  it('the app role only right after a password change in the same transaction', async () => {
    const tried = await s.t.db.transaction().execute((trx) =>
      sql<{
        n: number;
      }>`select count(*)::int as n from kinship_auth.issue_secure_link(${who().id}::uuid, ${'a'.repeat(64)})`.execute(
        trx,
      ),
    );
    expect(tried.rows[0]?.n).toBe(0);
    expect((await sql`select 1 from account_links where kind = 'secure'`.execute(s.t.owner)).rows).toEqual([]);
  });

  it('no admin route lists, regenerates or revokes one', async () => {
    await noticeLink();
    const id = (await sql<{ id: string }>`select id from account_links where kind = 'secure'`.execute(s.t.owner))
      .rows[0]?.id;
    const list = await s.as('superadmin', 'GET', '/api/admin/accounts');
    expect(JSON.stringify(list.body)).not.toContain(id);
    expect((await s.as('superadmin', 'POST', `/api/admin/links/${id}/regenerate`)).status).toBe(404);
    expect((await s.as('superadmin', 'POST', `/api/admin/links/${id}/revoke`)).status).toBe(404);
  });
});
