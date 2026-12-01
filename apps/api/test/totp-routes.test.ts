// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two-step sign-in for every SuperAdmin (step 55, ADR 0043), through the real API and database: the stage rule for every way of
// starting a session, enrolment, the code step, recovery codes, the used-step guard (also across two api instances sharing one
// database), the limiters, a role promotion, a password reset keeping two-step sign-in, an abandoned replacement keeping the old
// authenticator, and no secret in the logs. The api's clock is injected and runs at a fixed moment and a year either side of it
// (nothing here depends on today's date); session times stay on the database's clock.
import { Writable } from 'node:stream';
import { RECOVERY_CODE_COUNT } from '@kinship/shared';
import { sql } from 'kysely';
import { Secret, TOTP } from 'otpauth';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, createLimiters } from '../src/app.js';
import { totpStep } from '../src/auth/totp.js';
import { generateLinkToken, hashToken } from '../src/auth/tokens.js';
import { runCli } from '../src/cli.js';
import type { CliDeps } from '../src/cli.js';
import { createAppDb } from '../src/db.js';
import { readVersion } from '../src/version.js';
import {
  CSRF,
  PASSWORD,
  cookieHeader,
  createTestApp,
  insertUser,
  login,
  loginPending,
  post,
  sessionCookie,
} from './helpers/app.js';
import type { TestApp } from './helpers/app.js';

const T0 = Date.UTC(2026, 10, 29, 12, 0, 10);
const YEAR = 365 * 24 * 60 * 60 * 1000;
const STEP_MS = 30_000;

const apps: TestApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

/** A code from an authenticator app holding `secret`, at `ms`. */
function codeAt(secret: string, ms: number): string {
  return TOTP.generate({ secret: Secret.fromBase32(secret), timestamp: ms });
}

interface Clock {
  ms: number;
}

async function install(clock: Clock, overrides: Parameters<typeof createTestApp>[0] = {}) {
  const t = await createTestApp({ now: () => clock.ms, ...overrides });
  apps.push(t);
  const superId = await insertUser(t.owner, {
    email: 'marcus@hale.example',
    displayName: 'Marcus Hale',
    role: 'superadmin',
  });
  const memberId = await insertUser(t.owner, {
    email: 'elena@hale.example',
    displayName: 'Elena Hale',
    role: 'member',
  });
  await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(t.owner);
  return { ...t, superId, memberId };
}

const get = (t: TestApp, url: string, cookie: string) => t.app.inject({ method: 'GET', url, headers: { cookie } });

/** Password, then enrolment through the API; returns the secret, the recovery codes and the full session's cookie. */
async function enrol(t: TestApp, clock: Clock, email = 'marcus@hale.example', password = PASSWORD) {
  const first = await loginPending(t.app, email, password);
  expect(first.json()).toEqual({ next: 'enrol' });
  const pending = cookieHeader(first);
  const started = await post(t.app, '/api/auth/totp/enrol', {}, { cookie: pending });
  expect(started.statusCode).toBe(200);
  const { secret } = started.json() as { secret: string };
  const confirmed = await post(
    t.app,
    '/api/auth/totp/enrol/confirm',
    { code: codeAt(secret, clock.ms) },
    { cookie: pending },
  );
  expect(confirmed.statusCode).toBe(200);
  const { recoveryCodes } = confirmed.json() as { recoveryCodes: string[] };
  return { secret, recoveryCodes, cookie: cookieHeader(confirmed), pending };
}

async function stages(t: TestApp, userId: string): Promise<string[]> {
  const rows = await sql<{
    stage: string;
  }>`select stage from sessions where user_id = ${userId} order by created_at`.execute(t.owner);
  return rows.rows.map((row) => row.stage);
}

for (const [label, start] of [
  ['T0', T0],
  ['a year before T0', T0 - YEAR],
  ['a year after T0', T0 + YEAR],
] as const) {
  describe(`two-step sign-in, ${label}`, () => {
    it('enrols a SuperAdmin after the password: a 10-minute pending session, then a full one with a new cookie', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const first = await loginPending(t.app, 'marcus@hale.example');
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({ next: 'enrol' });
      const pendingCookie = sessionCookie(first);
      const minutes = (new Date(pendingCookie!.expires!).getTime() - Date.now()) / 60_000;
      expect(minutes).toBeGreaterThan(9.8);
      expect(minutes).toBeLessThan(10.2);
      const pending = cookieHeader(first);
      // Not signed in: me says what is missing, and nothing else answers.
      expect((await get(t, '/api/auth/me', pending)).json()).toEqual({ error: 'enrolment_required' });
      expect((await get(t, '/api/auth/me', pending)).statusCode).toBe(401);
      expect((await get(t, '/api/people', pending)).statusCode).toBe(401);
      // The code step is for a session that has an authenticator; this one has none.
      expect((await post(t.app, '/api/auth/totp', { code: '123456' }, { cookie: pending })).statusCode).toBe(401);

      const started = await post(t.app, '/api/auth/totp/enrol', {}, { cookie: pending });
      expect(started.statusCode).toBe(200);
      expect(started.headers['cache-control']).toBe('no-store');
      const { secret, uri } = started.json() as { secret: string; uri: string };
      expect(secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(uri).toBe(
        `otpauth://totp/KinShip:marcus%40hale.example?issuer=KinShip&secret=${secret}&algorithm=SHA1&digits=6&period=30`,
      );
      // Nothing is live yet: still enrol, no secret, no codes.
      const row = await sql<{ secret: string | null; pending_secret: string }>`
        select secret, pending_secret from user_totp`.execute(t.owner);
      expect(row.rows).toEqual([{ secret: null, pending_secret: secret }]);

      // A wrong first code.
      const wrong = await post(t.app, '/api/auth/totp/enrol/confirm', { code: '000000' }, { cookie: pending });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json()).toEqual({ error: 'invalid_code' });

      // The right one, from a phone 25 seconds behind (one step of drift is allowed).
      const confirmed = await post(
        t.app,
        '/api/auth/totp/enrol/confirm',
        { code: codeAt(secret, clock.ms - 25_000) },
        { cookie: pending },
      );
      expect(confirmed.statusCode).toBe(200);
      expect(confirmed.headers['cache-control']).toBe('no-store');
      const body = confirmed.json() as { recoveryCodes: string[]; me: { user: { email: string } } };
      expect(body.me.user.email).toBe('marcus@hale.example');
      expect(body.recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
      for (const code of body.recoveryCodes) expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/);
      expect(new Set(body.recoveryCodes.map((c) => c.slice(0, 4))).size).toBe(RECOVERY_CODE_COUNT);
      const stored = await sql<{ code_hash: string }>`select code_hash from user_recovery_codes`.execute(t.owner);
      expect(stored.rows).toHaveLength(RECOVERY_CODE_COUNT);
      for (const { code_hash } of stored.rows) expect(code_hash).toMatch(/^\$argon2id\$/);

      // A new cookie; the pending one is gone.
      const full = cookieHeader(confirmed);
      expect(full).not.toBe(pending);
      expect((await get(t, '/api/auth/me', pending)).statusCode).toBe(401);
      expect((await get(t, '/api/auth/me', pending)).json()).toEqual({ error: 'unauthenticated' });
      expect((await get(t, '/api/auth/me', full)).statusCode).toBe(200);
      expect((await get(t, '/api/people', full)).statusCode).toBe(200);
      expect(await stages(t, t.superId)).toEqual(['full']);
      const live = await sql<{ secret: string; pending_secret: null; last_step: string }>`
        select secret, pending_secret, last_step from user_totp`.execute(t.owner);
      expect(live.rows).toEqual([{ secret, pending_secret: null, last_step: String(totpStep(clock.ms) - 1) }]);
      const signedIn = await sql<{
        at: Date | null;
      }>`select last_sign_in_at as at from users where id = ${t.superId}`.execute(t.owner);
      expect(signedIn.rows[0]?.at).not.toBeNull();
    });

    it('asks for a code at every later sign-in; a code works once, the next step works at once, and the cookie changes', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const { secret } = await enrol(t, clock);
      // Enrolment used the current step: the same code again is refused even though it is the right one.
      const again = await loginPending(t.app, 'marcus@hale.example');
      expect(again.json()).toEqual({ next: 'totp' });
      const pending = cookieHeader(again);
      expect((await get(t, '/api/auth/me', pending)).json()).toEqual({ error: 'totp_required' });
      expect((await post(t.app, '/api/auth/totp/enrol', {}, { cookie: pending })).statusCode).toBe(401);
      const replay = await post(t.app, '/api/auth/totp', { code: codeAt(secret, clock.ms) }, { cookie: pending });
      expect(replay.statusCode).toBe(400);
      expect(replay.json()).toEqual({ error: 'invalid_code' });
      // The next step's code (a phone a little ahead) works now.
      const ahead = await post(
        t.app,
        '/api/auth/totp',
        { code: codeAt(secret, clock.ms + STEP_MS) },
        { cookie: pending },
      );
      expect(ahead.statusCode).toBe(200);
      expect((ahead.json() as { user: { role: string } }).user.role).toBe('superadmin');
      const full = cookieHeader(ahead);
      expect(full).not.toBe(pending);
      expect((await get(t, '/api/people', full)).statusCode).toBe(200);
      // Two steps ahead is outside the window; after 60 seconds that same code is the current one.
      const third = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      const later = codeAt(secret, clock.ms + 2 * STEP_MS);
      expect((await post(t.app, '/api/auth/totp', { code: later }, { cookie: third })).statusCode).toBe(400);
      clock.ms += 2 * STEP_MS;
      expect((await post(t.app, '/api/auth/totp', { code: later }, { cookie: third })).statusCode).toBe(200);
      // Not a code at all.
      const fourth = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      for (const code of ['', '12345', '1234567', 'abcdef', 'ABCD-EFGH']) {
        expect((await post(t.app, '/api/auth/totp', { code }, { cookie: fourth })).statusCode).toBe(400);
      }
    });

    it('takes a recovery code once, in any spelling, and keeps two-step sign-in on', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const { recoveryCodes } = await enrol(t, clock);
      const code = recoveryCodes[3]!;
      const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      const used = await post(
        t.app,
        '/api/auth/totp',
        { code: ` ${code.toLowerCase().replaceAll('-', ' ')} ` },
        { cookie: pending },
      );
      expect(used.statusCode).toBe(200);
      expect(used.json()).toMatchObject({ recoveryCodesLeft: RECOVERY_CODE_COUNT - 1, user: { role: 'superadmin' } });
      expect(cookieHeader(used)).not.toBe(pending);
      // Used: refused next time; a made-up code with a real lookup is refused too.
      const next = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      expect((await post(t.app, '/api/auth/totp', { code }, { cookie: next })).statusCode).toBe(400);
      const forged = `${recoveryCodes[4]!.slice(0, 5)}AAAA-AAAA-AAAA`;
      expect((await post(t.app, '/api/auth/totp', { code: forged }, { cookie: next })).statusCode).toBe(400);
      // Still asked for a code after that.
      expect((await loginPending(t.app, 'marcus@hale.example')).json()).toEqual({ next: 'totp' });
    });

    it('blocks wrong codes per address and account (5 in 15 minutes) and per account (10 an hour)', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const { secret } = await enrol(t, clock);
      const from = (ip: string) => async () => {
        const response = await t.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: CSRF,
          payload: { email: 'marcus@hale.example', password: PASSWORD },
          remoteAddress: ip,
        });
        return cookieHeader(response);
      };
      const codeFrom = (ip: string, cookie: string, code: string) =>
        t.app.inject({
          method: 'POST',
          url: '/api/auth/totp',
          headers: { ...CSRF, cookie },
          payload: { code },
          remoteAddress: ip,
        });
      const a = await from('198.51.100.1')();
      for (let i = 0; i < 5; i += 1) expect((await codeFrom('198.51.100.1', a, '000000')).statusCode).toBe(400);
      const blocked = await codeFrom('198.51.100.1', a, codeAt(secret, clock.ms + STEP_MS));
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(blocked.json()).toMatchObject({ error: 'rate_limited' });
      // Another address may still try: the account has 5 failures of its 10.
      const b = await from('198.51.100.2')();
      for (let i = 0; i < 5; i += 1) expect((await codeFrom('198.51.100.2', b, '000000')).statusCode).toBe(400);
      // Now the account is blocked from everywhere, the right code included.
      const c = await from('198.51.100.3')();
      expect((await codeFrom('198.51.100.3', c, codeAt(secret, clock.ms + STEP_MS))).statusCode).toBe(429);
      // A recovery code counts against the same limits.
      expect((await codeFrom('198.51.100.3', c, 'AAAA-BBBB-CCCC-DDDD')).statusCode).toBe(429);
      // After an hour the account may try again.
      clock.ms += 60 * 60 * 1000 + 1000;
      const d = await from('198.51.100.4')();
      expect((await codeFrom('198.51.100.4', d, codeAt(secret, clock.ms))).statusCode).toBe(200);
    });

    it('limits wrong first codes per enrolling session, and that session only', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      const { secret } = (await post(t.app, '/api/auth/totp/enrol', {}, { cookie: pending })).json() as {
        secret: string;
      };
      for (let i = 0; i < 5; i += 1) {
        expect(
          (await post(t.app, '/api/auth/totp/enrol/confirm', { code: '000000' }, { cookie: pending })).statusCode,
        ).toBe(400);
      }
      expect(
        (await post(t.app, '/api/auth/totp/enrol/confirm', { code: codeAt(secret, clock.ms) }, { cookie: pending }))
          .statusCode,
      ).toBe(429);
      // A new sign-in (the password again) is a new session; its enrolment starts again with a new secret.
      const other = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      const fresh = (await post(t.app, '/api/auth/totp/enrol', {}, { cookie: other })).json() as { secret: string };
      expect(fresh.secret).not.toBe(secret);
      // The first session's secret is no longer the one being set up.
      expect(
        (await post(t.app, '/api/auth/totp/enrol/confirm', { code: codeAt(secret, clock.ms) }, { cookie: other }))
          .statusCode,
      ).toBe(400);
      expect(
        (await post(t.app, '/api/auth/totp/enrol/confirm', { code: codeAt(fresh.secret, clock.ms) }, { cookie: other }))
          .statusCode,
      ).toBe(200);
    });
  });
}

describe('the used-step guard', () => {
  it('holds across two api instances sharing one database', async () => {
    const clock = { ms: T0 };
    const t = await install(clock);
    const { secret } = await enrol(t, clock);
    const second = buildApp({
      db: t.test.track(createAppDb(t.test.config)),
      version: readVersion('abc1234'),
      logLevel: 'silent',
      sessions: { idleSeconds: 3600, maxSeconds: 86_400 },
      failureDelayMs: 0,
      loginRequestsPerMinute: 10_000,
      now: () => clock.ms,
      limiters: createLimiters(() => clock.ms),
    });
    await second.ready();
    try {
      const one = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      const two = cookieHeader(await loginPending(second, 'marcus@hale.example'));
      const code = codeAt(secret, clock.ms + STEP_MS);
      const [first, other] = await Promise.all([
        post(t.app, '/api/auth/totp', { code }, { cookie: one }),
        post(second, '/api/auth/totp', { code }, { cookie: two }),
      ]);
      expect([first.statusCode, other.statusCode].sort()).toEqual([200, 400]);
    } finally {
      await second.close();
    }
  });
});

describe('every way of starting a session follows the same rule', () => {
  it('setup, a set-password link (by an admin or by email) and a promotion never give a SuperAdmin a full session', async () => {
    const clock = { ms: T0 };
    const t = await install(clock);
    // A set-password link for the SuperAdmin, made by another SuperAdmin on the Users page.
    const otherId = await insertUser(t.owner, {
      email: 'ines@hale.example',
      displayName: 'Ines Hale',
      role: 'superadmin',
    });
    const admin = await login(t.app, 'ines@hale.example');
    const made = await post(
      t.app,
      `/api/admin/accounts/${t.superId}/set-password-link`,
      {},
      { cookie: cookieHeader(admin) },
    );
    expect(made.statusCode).toBe(201);
    const { token } = made.json() as { token: string };
    const accepted = await post(t.app, '/api/links/accept', { token, password: 'a brand new password' });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json()).toEqual({ next: 'enrol' });
    expect((await get(t, '/api/people', cookieHeader(accepted))).statusCode).toBe(401);
    expect(await stages(t, t.superId)).toEqual(['enrol']);

    // Once enrolled, a link ends at the code step. (An emailed link goes through the same acceptance route.)
    const { secret } = await enrol(t, clock, 'marcus@hale.example', 'a brand new password');
    const emailed = generateLinkToken();
    await sql`insert into account_links (kind, token_hash, expires_at, user_id, origin)
              values ('reset', ${hashToken(emailed)}, now() + interval '1 hour', ${t.superId}, 'email')`.execute(
      t.owner,
    );
    const viaEmail = await post(t.app, '/api/links/accept', { token: emailed, password: 'another new password' });
    expect(viaEmail.json()).toEqual({ next: 'totp' });
    // The new password signed out everything, and two-step sign-in is still on.
    expect(await stages(t, t.superId)).toEqual(['totp']);
    expect(
      (
        await post(
          t.app,
          '/api/auth/totp',
          { code: codeAt(secret, clock.ms + STEP_MS) },
          { cookie: cookieHeader(viaEmail) },
        )
      ).statusCode,
    ).toBe(200);

    // An invitation never makes a SuperAdmin (the table refuses it), and an invited account gets a full session.
    await expect(
      sql`insert into account_links (kind, token_hash, expires_at, email, role, created_by)
          values ('invite', 'x', now() + interval '1 day', 'nina@hale.example', 'superadmin', ${otherId})`.execute(
        t.owner,
      ),
    ).rejects.toThrow(/check constraint/);
    const invite = await post(
      t.app,
      '/api/admin/invitations',
      { email: 'nina@hale.example', role: 'familyadmin' },
      { cookie: cookieHeader(admin) },
    );
    expect(invite.statusCode).toBe(201);
    const invited = await post(t.app, '/api/links/accept', {
      token: (invite.json() as { token: string }).token,
      password: PASSWORD,
      displayName: 'Nina Hale',
    });
    expect(invited.statusCode).toBe(201);
    expect((invited.json() as { user: { role: string } }).user.role).toBe('familyadmin');
    const ninaCookie = cookieHeader(invited);
    expect((await get(t, '/api/people', ninaCookie)).statusCode).toBe(200);

    // Promoted to SuperAdmin: her signed-in session moves to enrolment at once. No admin action makes a SuperAdmin (ADR 0029);
    // the server owner does it in the database, and the trigger of migration 0029 catches every such path.
    await sql`update users set role = 'superadmin' where email = 'nina@hale.example'`.execute(t.owner);
    expect((await get(t, '/api/people', ninaCookie)).statusCode).toBe(401);
    expect((await get(t, '/api/auth/me', ninaCookie)).json()).toEqual({ error: 'enrolment_required' });
    // Every other session is untouched (the trigger moves only the promoted account's).
    expect((await get(t, '/api/people', cookieHeader(admin))).statusCode).toBe(200);
  });

  it('first-run setup ends at enrolment', async () => {
    const clock = { ms: T0 };
    const t = await createTestApp({ now: () => clock.ms });
    apps.push(t);
    const { prepareSetupToken } = await import('../src/auth/startup.js');
    let printed = '';
    await prepareSetupToken(t.db, 'http://kin.example', (text) => (printed = text));
    const token = /^\s{4}(\S+)$/m.exec(printed)?.[1] ?? '';
    const setup = await post(t.app, '/api/setup', {
      token,
      displayName: 'Marcus Hale',
      email: 'marcus@hale.example',
      password: PASSWORD,
      treeName: 'Hale Family',
    });
    expect(setup.statusCode).toBe(201);
    expect(setup.json()).toEqual({ next: 'enrol' });
    const pending = cookieHeader(setup);
    expect((await get(t, '/api/auth/me', pending)).json()).toEqual({ error: 'enrolment_required' });
    const { secret } = (await post(t.app, '/api/auth/totp/enrol', {}, { cookie: pending })).json() as {
      secret: string;
    };
    const done = await post(
      t.app,
      '/api/auth/totp/enrol/confirm',
      { code: codeAt(secret, clock.ms) },
      { cookie: pending },
    );
    expect(done.statusCode).toBe(200);
    expect((await get(t, '/api/auth/me', cookieHeader(done))).statusCode).toBe(200);
  });

  it('a Member signs in with the password alone, as before', async () => {
    const t = await install({ ms: T0 });
    const response = await loginPending(t.app, 'elena@hale.example');
    expect((response.json() as { user: { role: string } }).user.role).toBe('member');
    expect(await stages(t, t.memberId)).toEqual(['full']);
  });

  it('signs out a pending session, and a disabled or locked account loses it', async () => {
    const clock = { ms: T0 };
    const t = await install(clock);
    const { secret } = await enrol(t, clock);
    const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
    expect((await post(t.app, '/api/auth/logout', {}, { cookie: pending })).statusCode).toBe(204);
    expect(await stages(t, t.superId)).toEqual(['full']); // only the enrolment's own full session is left
    const again = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
    await sql`update users set password_locked_at = now() where id = ${t.superId}`.execute(t.owner);
    expect(
      (await post(t.app, '/api/auth/totp', { code: codeAt(secret, clock.ms + STEP_MS) }, { cookie: again })).statusCode,
    ).toBe(401);
  });
});

describe('a password change by any route keeps two-step sign-in', () => {
  it('the CLI sets a new password; the next sign-in still asks for a code', async () => {
    const clock = { ms: T0 };
    const t = await install(clock);
    await enrol(t, clock);
    const deps: CliDeps = {
      openDb: () => t.owner,
      readPassword: () => Promise.resolve('a brand new password'),
      out: () => {},
      err: () => {},
    };
    // The CLI closes the connection it opened: give it its own.
    const { createOwnerDb } = await import('../src/db.js');
    deps.openDb = () => createOwnerDb(t.test.config) as never;
    expect(await runCli(['set-password', 'marcus@hale.example'], deps)).toBe(0);
    expect(await stages(t, t.superId)).toEqual([]);
    expect((await loginPending(t.app, 'marcus@hale.example', 'a brand new password')).json()).toEqual({ next: 'totp' });
  });
});

describe('kinship reset-totp', () => {
  it('removes the authenticator, the codes, a pending one and every session; the next sign-in enrols', async () => {
    const clock = { ms: T0 };
    const t = await install(clock);
    const { cookie } = await enrol(t, clock);
    await sql`update user_totp set pending_secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', pending_created_at = now()`.execute(
      t.owner,
    );
    const out: string[] = [];
    const { createOwnerDb } = await import('../src/db.js');
    const deps: CliDeps = {
      openDb: () => createOwnerDb(t.test.config) as never,
      readPassword: () => Promise.reject(new Error('not asked')),
      out: (text) => out.push(text),
      err: (text) => out.push(text),
    };
    expect(await runCli(['reset-totp', ' Marcus@Hale.example '], deps)).toBe(0);
    expect(out.join('\n')).toMatch(/reset for marcus@hale\.example/);
    expect(out.join('\n')).toMatch(/set up a new authenticator at once/);
    for (const table of ['user_totp', 'user_recovery_codes']) {
      expect((await sql`select 1 from ${sql.table(table)}`.execute(t.owner)).rows).toEqual([]);
    }
    expect(await stages(t, t.superId)).toEqual([]);
    expect((await get(t, '/api/auth/me', cookie)).statusCode).toBe(401);
    expect((await loginPending(t.app, 'marcus@hale.example')).json()).toEqual({ next: 'enrol' });

    out.length = 0;
    expect(await runCli(['reset-totp', 'elena@hale.example'], deps)).toBe(0);
    expect(out.join('\n')).toMatch(/not a SuperAdmin/);
    expect(await runCli(['reset-totp', 'ghost@hale.example'], deps)).toBe(1);
    expect(await runCli(['reset-totp'], deps)).toBe(2);
    expect(await runCli(['reset-totp', 'a@hale.example', 'b@hale.example'], deps)).toBe(2);
  });
});

describe('replacing an authenticator (the database side of step 55c)', () => {
  it('an abandoned replacement keeps the old authenticator working, and the clean-up forgets it after a day', async () => {
    const clock = { ms: T0 };
    const t = await install(clock);
    const { secret, cookie } = await enrol(t, clock);
    // A full session can no longer start an enrolment without proof (migration 0031 closed the limit ADR 0043 recorded at 55c):
    // a replacement starts only through begin_replacement, which spends a later step (55c's route checks the code first).
    const tokenHash = hashToken(cookie.split('=')[1]!);
    const replacement = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const direct = await sql<{
      ok: boolean;
    }>`select kinship_auth.begin_enrolment(${tokenHash}, ${replacement}) as ok`.execute(t.db);
    expect(direct.rows[0]?.ok).toBe(false);
    const step = Math.floor(clock.ms / STEP_MS) + 5;
    const begun = await sql<{
      ok: boolean;
    }>`select kinship_auth.begin_replacement(${tokenHash}, ${step}::bigint, null, ${replacement}) as ok`.execute(t.db);
    expect(begun.rows[0]?.ok).toBe(true);
    const row = await sql`select secret, pending_secret from user_totp`.execute(t.owner);
    expect(row.rows).toEqual([{ secret, pending_secret: replacement }]);
    // Abandoned: the old authenticator still signs in (a few minutes later: the steps up to the one spent are used).
    clock.ms += 7 * STEP_MS;
    const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
    expect(
      (await post(t.app, '/api/auth/totp', { code: codeAt(secret, clock.ms) }, { cookie: pending })).statusCode,
    ).toBe(200);
    // A Member's session may not start one.
    const member = cookieHeader(await login(t.app, 'elena@hale.example'));
    const refused = await sql<{ ok: boolean }>`
      select kinship_auth.begin_enrolment(${hashToken(member.split('=')[1]!)}, ${replacement}) as ok`.execute(t.db);
    expect(refused.rows[0]?.ok).toBe(false);
    // The hourly clean-up forgets a pending secret older than a day, and keeps the live one.
    await sql`select kinship_auth.delete_expired_sessions()`.execute(t.db);
    expect((await sql`select pending_secret from user_totp`.execute(t.owner)).rows).toEqual([
      { pending_secret: replacement },
    ]);
    await sql`update user_totp set pending_created_at = now() - interval '25 hours'`.execute(t.owner);
    await sql`select kinship_auth.delete_expired_sessions()`.execute(t.db);
    expect((await sql`select secret, pending_secret from user_totp`.execute(t.owner)).rows).toEqual([
      { secret, pending_secret: null },
    ]);
    // An enrolment never confirmed, a day later: the row goes.
    const otherId = await insertUser(t.owner, { email: 'ines@hale.example', role: 'superadmin' });
    await sql`insert into user_totp (user_id, pending_secret, pending_created_at)
              values (${otherId}, ${replacement}, now() - interval '25 hours')`.execute(t.owner);
    await sql`select kinship_auth.delete_expired_sessions()`.execute(t.db);
    expect((await sql`select user_id from user_totp where user_id = ${otherId}`.execute(t.owner)).rows).toEqual([]);
  });
});

describe('the logs', () => {
  it('never hold a secret, a code or a recovery code', async () => {
    const clock = { ms: T0 };
    let logs = '';
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        logs += chunk.toString();
        done();
      },
    });
    const t = await install(clock, { logLevel: 'debug', logStream: stream });
    const { secret, recoveryCodes } = await enrol(t, clock);
    const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
    const code = codeAt(secret, clock.ms + STEP_MS);
    await post(t.app, '/api/auth/totp', { code: '000000' }, { cookie: pending });
    await post(t.app, '/api/auth/totp', { code }, { cookie: pending });
    const third = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
    await post(t.app, '/api/auth/totp', { code: recoveryCodes[0]! }, { cookie: third });
    // A code sent in a URL by mistake is redacted too.
    await t.app.inject({ method: 'GET', url: `/api/auth/me?code=${code}&secret=${secret}` });
    expect(logs).toContain('/api/auth/totp');
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(code);
    for (const recovery of recoveryCodes) {
      expect(logs).not.toContain(recovery);
      expect(logs).not.toContain(recovery.replaceAll('-', ''));
    }
  });
});
