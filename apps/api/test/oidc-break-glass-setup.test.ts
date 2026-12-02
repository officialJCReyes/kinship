// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Preparing the break glass from an SSO session (step 56b, ADR 0044): "Set a local password" (the current one asked only when
// there is one, wrong ones counted, the password-changed notice, a secure-link lock cleared, no session ended) and "Set up
// authenticator app" (a local password first, only for a SuperAdmin or an account whose groups at THIS sign-in say SuperAdmin,
// wrong codes counted per session and blocked, recovery codes shown once, the promotion at once in the confirm transaction,
// never from groups stored on the identity). Both answer 403 sso_session_required to a password session. A backup download
// ticket from an SSO account with no local password says local_password_required. Time-dependent (TOTP steps on the api's
// clock, sessions and links on the database's): T0 and a year either side.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { Secret, TOTP } from 'otpauth';
import { describe, expect, it } from 'vitest';
import type { Scheduler } from '../src/backup/scheduler.js';
import { createMailService } from '../src/mail/outbox.js';
import { cookieHeader, createTestApp, CSRF, insertUser, login, PASSWORD, post } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { memoryTransport } from './helpers/fake-mail.js';
import { MAIL_ON, PUBLIC_URL } from './helpers/flows.js';
import { createMockProvider, MAPPING, mockOidcService, ssoRoundTrip } from './helpers/mock-oidc.js';
import type { MockProvider, ProviderUser } from './helpers/mock-oidc.js';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 10);
const YEAR = 365 * 86_400_000;
const NEW_PASSWORD = 'a hale break-glass password';

async function setUp(now: number): Promise<{ t: TestApp; provider: MockProvider; close: () => Promise<void> }> {
  const provider = await createMockProvider();
  const holder: { t?: TestApp } = {};
  const mail = createMailService({
    config: MAIL_ON,
    ownerDb: () => holder.t!.owner,
    transport: memoryTransport(),
    log: () => undefined,
  });
  const dir = mkdtempSync(join(tmpdir(), 'kinship-sso-backups-'));
  const t = await createTestApp({
    oidc: mockOidcService(provider, { config: MAPPING, now: () => now }),
    now: () => now,
    mail,
    publicUrl: PUBLIC_URL,
    backups: { scheduler: {} as Scheduler, dir },
  });
  holder.t = t;
  // Another SuperAdmin, so no test here is about the last one.
  await insertUser(t.owner, { email: 'founder@hale.example', role: 'superadmin' });
  await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(t.owner);
  return {
    t,
    provider,
    close: async () => {
      await t.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.each([
  ['T0', T0],
  ['a year before', T0 - YEAR],
  ['a year after', T0 + YEAR],
])('preparing the break glass from single sign-on at %s', (_label, now) => {
  const code = (secret: string, at = now) => TOTP.generate({ secret: Secret.fromBase32(secret), timestamp: at });
  const ssoIn = async (t: TestApp, provider: MockProvider, user: ProviderUser) => {
    const { callback } = await ssoRoundTrip(t.app, provider, { email_verified: true, ...user });
    expect(callback?.headers['location']).toBe('/');
    return cookieHeader(callback!);
  };
  const me = async (t: TestApp, cookie: string) => {
    const response = await t.app.inject({ url: '/api/auth/me', headers: { cookie } });
    return {
      status: response.statusCode,
      body: response.json() as Record<string, unknown> & { user: { role: string } },
    };
  };

  it('sets a local password: none asked the first time, then the current one, wrong ones counted; notice; no session ends', async () => {
    const { t, provider, close } = await setUp(now);
    try {
      const cookie = await ssoIn(t, provider, {
        sub: 'cass-1',
        email: 'cass@hale.example',
        groups: ['kinship-members'],
      });
      const id = (await sql<{ id: string }>`select id from users where email = 'cass@hale.example'`.execute(t.owner))
        .rows[0]!.id;
      // A lock from "Secure my account" is cleared by a new password, as by any password change.
      await sql`update users set password_locked_at = now() where id = ${id}`.execute(t.owner);

      expect((await post(t.app, '/api/auth/local-password', { newPassword: 'short' }, { cookie })).json()).toEqual({
        error: 'password_too_short',
        minLength: 12,
      });
      const first = await post(t.app, '/api/auth/local-password', { newPassword: NEW_PASSWORD }, { cookie });
      expect(first.statusCode).toBe(204);
      expect(first.headers['cache-control']).toBe('no-store');
      const row = await sql<{ locked: boolean; via: string; hash: string }>`
        select password_locked_at is not null as locked, password_changed_via as via, password_hash as hash
          from users where id = ${id}`.execute(t.owner);
      expect(row.rows[0]).toMatchObject({ locked: false, via: 'self' });
      expect(row.rows[0]!.hash).toMatch(/^\$argon2id\$/);
      const notices = await sql`select template from mail_outbox where to_user_id = ${id}`.execute(t.owner);
      expect(notices.rows).toEqual([{ template: 'password_changed' }]);
      // The SSO session goes on.
      expect((await me(t, cookie)).status).toBe(200);

      // Now there is one: it is asked for, and wrong ones count against the Change-password limiters (10 a session).
      expect(
        (await post(t.app, '/api/auth/local-password', { newPassword: 'another hale password' }, { cookie })).json(),
      ).toEqual({ error: 'invalid_current_password' });
      let blocked = 0;
      for (let i = 0; i < 12; i += 1) {
        const wrong = await post(
          t.app,
          '/api/auth/local-password',
          { currentPassword: 'not the password', newPassword: 'another hale password' },
          { cookie },
        );
        if (wrong.statusCode === 429) {
          blocked += 1;
          expect(wrong.headers['retry-after']).toBeTruthy();
        } else expect(wrong.statusCode).toBe(400);
      }
      expect(blocked).toBeGreaterThan(0);
      const right = await post(
        t.app,
        '/api/auth/local-password',
        { currentPassword: NEW_PASSWORD, newPassword: 'another hale password' },
        { cookie },
      );
      expect(right.statusCode).toBe(429); // still blocked: no switch turns the limit off
    } finally {
      await close();
    }
  }, 60_000);

  it('sets up an authenticator: a local password first; only with the SuperAdmin group; codes counted; promoted at once', async () => {
    const { t, provider, close } = await setUp(now);
    try {
      const user = { sub: 'dora-1', email: 'dora@hale.example', groups: ['kinship-superadmins', 'kinship-members'] };
      const cookie = await ssoIn(t, provider, user);
      expect((await me(t, cookie)).body).toMatchObject({
        user: { role: 'member' },
        superAdminByGroup: { missing: ['localPassword', 'authenticator'] },
      });
      expect((await post(t.app, '/api/auth/totp/setup', {}, { cookie })).json()).toEqual({
        error: 'local_password_required',
      });
      expect(
        (await post(t.app, '/api/auth/local-password', { newPassword: NEW_PASSWORD }, { cookie })).statusCode,
      ).toBe(204);
      expect((await me(t, cookie)).body['superAdminByGroup']).toEqual({ missing: ['authenticator'] });
      // My settings reads the break glass from `me` (step 56c).
      expect((await me(t, cookie)).body['ssoAccount']).toEqual({ hasLocalPassword: true, hasAuthenticator: false });

      const started = await post(t.app, '/api/auth/totp/setup', {}, { cookie });
      expect(started.statusCode).toBe(200);
      expect(started.headers['cache-control']).toBe('no-store');
      const { secret, uri } = started.json() as { secret: string; uri: string };
      expect(uri).toContain('dora%40hale.example');

      // Wrong codes count per session: the sixth is blocked, and a right one is then refused too.
      for (let i = 0; i < 5; i += 1) {
        const wrong = await post(t.app, '/api/auth/totp/setup/confirm', { code: '000000' }, { cookie });
        expect(wrong.json()).toEqual({ error: 'invalid_code' });
      }
      expect((await post(t.app, '/api/auth/totp/setup/confirm', { code: code(secret) }, { cookie })).statusCode).toBe(
        429,
      );

      // A new SSO sign-in (a new session, the same groups) starts again; its first right code promotes at once.
      const second = await ssoIn(t, provider, user);
      const restarted = (await post(t.app, '/api/auth/totp/setup', {}, { cookie: second })).json() as {
        secret: string;
      };
      const confirmed = await post(
        t.app,
        '/api/auth/totp/setup/confirm',
        { code: code(restarted.secret) },
        {
          cookie: second,
        },
      );
      expect(confirmed.statusCode).toBe(200);
      expect(confirmed.headers['cache-control']).toBe('no-store');
      const body = confirmed.json() as { recoveryCodes: string[]; me: { user: { role: string } } };
      expect(body.recoveryCodes).toHaveLength(10);
      expect(body.me.user.role).toBe('superadmin');
      // A new token; the old cookie of that session is gone; the new session is still an SSO one, never asked for a code.
      const fresh = cookieHeader(confirmed);
      expect(fresh).not.toBe(second);
      expect((await me(t, second)).status).toBe(401);
      const now2 = await me(t, fresh);
      expect(now2.body.user.role).toBe('superadmin');
      expect(now2.body).not.toHaveProperty('superAdminByGroup');
      expect(now2.body['ssoAccount']).toEqual({ hasLocalPassword: true, hasAuthenticator: true });
      const session = await sql`select stage, auth_method from sessions where token_hash in
        (select token_hash from sessions s join users u on u.id = s.user_id where u.email = 'dora@hale.example')`.execute(
        t.owner,
      );
      expect(session.rows.every((r) => (r as { stage: string }).stage === 'full')).toBe(true);
      // Once it has one, setting up another goes through My settings → Set up a new authenticator.
      expect((await post(t.app, '/api/auth/totp/setup', {}, { cookie: fresh })).statusCode).toBe(403);
    } finally {
      await close();
    }
  }, 60_000);

  it('never promotes from groups stored on the identity, only from the groups of this sign-in', async () => {
    const { t, provider, close } = await setUp(now);
    try {
      await ssoIn(t, provider, { sub: 'eli-1', email: 'eli@hale.example', groups: ['kinship-superadmins'] });
      // The next sign-in has no SuperAdmin group; the identity is then given one by hand (as an old sign-in left it).
      const cookie = await ssoIn(t, provider, { sub: 'eli-1', email: 'eli@hale.example', groups: ['kinship-members'] });
      await sql`update user_identities set group_roles = '{superadmin}' where subject = 'eli-1'`.execute(t.owner);
      expect(
        (await post(t.app, '/api/auth/local-password', { newPassword: NEW_PASSWORD }, { cookie })).statusCode,
      ).toBe(204);
      expect((await me(t, cookie)).body).not.toHaveProperty('superAdminByGroup');
      const setup = await post(t.app, '/api/auth/totp/setup', {}, { cookie });
      expect(setup.statusCode).toBe(403);
      expect(setup.json()).toEqual({ error: 'forbidden' });
      expect((await post(t.app, '/api/auth/totp/setup/confirm', { code: '123456' }, { cookie })).json()).toEqual({
        error: 'enrolment_not_started',
      });
      const role = await sql`select role from users where email = 'eli@hale.example'`.execute(t.owner);
      expect(role.rows).toEqual([{ role: 'member' }]);
    } finally {
      await close();
    }
  }, 60_000);

  it('says local_password_required for a backup download ticket from an SSO SuperAdmin with no local password', async () => {
    const { t, provider, close } = await setUp(now);
    try {
      const id = await insertUser(t.owner, { email: 'gwen@hale.example', role: 'superadmin' });
      await sql`update users set password_hash = null where id = ${id}`.execute(t.owner);
      const cookie = await ssoIn(t, provider, {
        sub: 'gwen-1',
        email: 'gwen@hale.example',
        groups: ['kinship-superadmins'],
      });
      const ticket = (password: string) =>
        post(
          t.app,
          '/api/admin/backups/download-ticket',
          { name: 'kinship-2026-11-30-1200.tar.enc', password },
          {
            cookie,
          },
        );
      const refused = await ticket('anything');
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toEqual({ error: 'local_password_required' });
      // With a local password the route asks for it as before.
      expect(
        (await post(t.app, '/api/auth/local-password', { newPassword: NEW_PASSWORD }, { cookie })).statusCode,
      ).toBe(204);
      expect((await ticket('not the password')).json()).toEqual({ error: 'invalid_current_password' });
    } finally {
      await close();
    }
  }, 60_000);
});

describe('from a password session (single sign-on off)', () => {
  it('both answer 403 sso_session_required; Change password is the way', async () => {
    const t = await createTestApp();
    try {
      await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const leo = await insertUser(t.owner, { email: 'leo@hale.example', role: 'member' });
      expect(leo).toBeTruthy();
      const cookie = cookieHeader(await login(t.app, 'leo@hale.example'));
      for (const [url, body] of [
        ['/api/auth/local-password', { newPassword: NEW_PASSWORD, currentPassword: PASSWORD }],
        ['/api/auth/totp/setup', {}],
        ['/api/auth/totp/setup/confirm', { code: '123456' }],
      ] as const) {
        const response = await t.app.inject({ method: 'POST', url, payload: body, headers: { ...CSRF, cookie } });
        expect(response.statusCode, url).toBe(403);
        expect(response.json(), url).toEqual({ error: 'sso_session_required' });
      }
    } finally {
      await t.close();
    }
  });
});
