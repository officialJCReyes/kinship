// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two-step sign-in in My settings (step 55c, ADR 0043, migration 0030), through the real API and database: the status card,
// new recovery codes, and "Set up a new authenticator" (the password and a current code; the old authenticator keeps working
// until the new one is confirmed, so an abandoned replacement changes nothing). Every code typed here counts against the code
// step's two limiters, and a blocked account can do none of it. The api's clock is injected and runs at a fixed moment and a
// year either side of it; session times stay on the database's clock.
import { Writable } from 'node:stream';
import { sql } from 'kysely';
import { Secret, TOTP } from 'otpauth';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF, PASSWORD, cookieHeader, createTestApp, insertUser, login, loginPending, post } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 10);
const YEAR = 365 * 24 * 60 * 60 * 1000;
const STEP_MS = 30_000;

const apps: TestApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

function codeAt(secret: string, ms: number): string {
  return TOTP.generate({ secret: Secret.fromBase32(secret), timestamp: ms });
}

interface Clock {
  ms: number;
}

async function install(clock: Clock, overrides: Parameters<typeof createTestApp>[0] = {}) {
  const t = await createTestApp({ now: () => clock.ms, ...overrides });
  apps.push(t);
  await insertUser(t.owner, { email: 'marcus@hale.example', displayName: 'Marcus Hale', role: 'superadmin' });
  await insertUser(t.owner, { email: 'elena@hale.example', displayName: 'Elena Hale', role: 'member' });
  await insertUser(t.owner, { email: 'ines@hale.example', displayName: 'Ines Hale', role: 'familyadmin' });
  await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(t.owner);
  return t;
}

/** Password, then enrolment through the API: the secret, the recovery codes and the full session's cookie. */
async function enrol(t: TestApp, clock: Clock) {
  const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
  const { secret } = (await post(t.app, '/api/auth/totp/enrol', {}, { cookie: pending })).json() as { secret: string };
  const confirmed = await post(
    t.app,
    '/api/auth/totp/enrol/confirm',
    { code: codeAt(secret, clock.ms) },
    { cookie: pending },
  );
  expect(confirmed.statusCode).toBe(200);
  return {
    secret,
    recoveryCodes: (confirmed.json() as { recoveryCodes: string[] }).recoveryCodes,
    cookie: cookieHeader(confirmed),
  };
}

const status = (t: TestApp, cookie: string) =>
  t.app.inject({ method: 'GET', url: '/api/auth/totp/status', headers: { cookie } });

/** A sign-in with the password and this code; the status of the code step. */
async function signInWith(t: TestApp, code: string): Promise<number> {
  const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
  return (await post(t.app, '/api/auth/totp', { code }, { cookie: pending })).statusCode;
}

for (const [label, start] of [
  ['T0', T0],
  ['a year before T0', T0 - YEAR],
  ['a year after T0', T0 + YEAR],
] as const) {
  describe(`two-step sign-in in My settings, ${label}`, () => {
    it('shows the status to the SuperAdmin only, never cached', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const { cookie } = await enrol(t, clock);
      const answer = await status(t, cookie);
      expect(answer.statusCode).toBe(200);
      expect(answer.headers['cache-control']).toBe('no-store');
      const body = answer.json() as { enabled: boolean; since: string; recoveryCodesLeft: number };
      expect(body).toMatchObject({ enabled: true, recoveryCodesLeft: 10, replacementPending: false });
      expect(Math.abs(new Date(body.since).getTime() - Date.now())).toBeLessThan(60_000);
      // A Member and an Admin: no card.
      for (const email of ['elena@hale.example', 'ines@hale.example']) {
        expect((await status(t, cookieHeader(await login(t.app, email)))).statusCode).toBe(403);
      }
      // A half-signed-in session and no session: 401.
      const pending = cookieHeader(await loginPending(t.app, 'marcus@hale.example'));
      expect((await status(t, pending)).statusCode).toBe(401);
      expect((await t.app.inject({ method: 'GET', url: '/api/auth/totp/status' })).statusCode).toBe(401);
    });

    it('makes ten new recovery codes with a current code or a recovery code; the old ones stop working', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const { secret, recoveryCodes, cookie } = await enrol(t, clock);
      // Use one at sign-in: 9 left.
      expect(await signInWith(t, recoveryCodes[0]!)).toBe(200);
      expect((await status(t, cookie)).json()).toMatchObject({ recoveryCodesLeft: 9 });

      // The code just used for enrolment is spent: refused. The next one works.
      const reused = await post(t.app, '/api/auth/totp/recovery-codes', { code: codeAt(secret, clock.ms) }, { cookie });
      expect(reused.statusCode).toBe(400);
      expect(reused.json()).toEqual({ error: 'invalid_code' });
      clock.ms += STEP_MS;
      const made = await post(t.app, '/api/auth/totp/recovery-codes', { code: codeAt(secret, clock.ms) }, { cookie });
      expect(made.statusCode).toBe(200);
      expect(made.headers['cache-control']).toBe('no-store');
      const fresh = (made.json() as { recoveryCodes: string[] }).recoveryCodes;
      expect(fresh).toHaveLength(10);
      for (const code of fresh) expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
      expect((await status(t, cookie)).json()).toMatchObject({ recoveryCodesLeft: 10 });
      // An old code no longer signs in; a new one does.
      expect(await signInWith(t, recoveryCodes[1]!)).toBe(400);
      expect(await signInWith(t, fresh[0]!)).toBe(200);

      // With a recovery code as the proof (in another spelling): it is spent with the rest.
      const again = await post(
        t.app,
        '/api/auth/totp/recovery-codes',
        { code: fresh[1]!.toLowerCase().replaceAll('-', ' ') },
        { cookie },
      );
      expect(again.statusCode).toBe(200);
      const third = (again.json() as { recoveryCodes: string[] }).recoveryCodes;
      expect(third.some((code) => fresh.includes(code))).toBe(false);
      expect(await signInWith(t, fresh[2]!)).toBe(400);
      expect(await signInWith(t, third[0]!)).toBe(200);
    });

    it('sets up a new authenticator: password and code first; abandoning it keeps the old one; confirming swaps them', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const { secret, recoveryCodes, cookie } = await enrol(t, clock);
      clock.ms += STEP_MS;
      const replace = (body: object, headers = { cookie }) => post(t.app, '/api/auth/totp/replace', body, headers);

      const wrongPassword = await replace({ password: 'not the password', code: codeAt(secret, clock.ms) });
      expect(wrongPassword.statusCode).toBe(400);
      expect(wrongPassword.json()).toEqual({ error: 'invalid_current_password' });
      const wrongCode = await replace({ password: PASSWORD, code: '000000' });
      expect(wrongCode.statusCode).toBe(400);
      expect(wrongCode.json()).toEqual({ error: 'invalid_code' });

      const begun = await replace({ password: PASSWORD, code: codeAt(secret, clock.ms) });
      expect(begun.statusCode).toBe(200);
      expect(begun.headers['cache-control']).toBe('no-store');
      const next = begun.json() as { secret: string; uri: string };
      expect(next.secret).not.toBe(secret);
      expect(next.uri).toContain(`secret=${next.secret}`);
      expect((await status(t, cookie)).json()).toMatchObject({ replacementPending: true });

      // Abandoned: the old authenticator and the old recovery codes still sign in; the new one does not yet.
      clock.ms += STEP_MS;
      expect(await signInWith(t, codeAt(next.secret, clock.ms))).toBe(400);
      expect(await signInWith(t, codeAt(secret, clock.ms))).toBe(200);
      expect(await signInWith(t, recoveryCodes[0]!)).toBe(200);

      // Confirmed with the new app's first code: the new secret is live, ten new codes, a new cookie for this browser.
      const confirm = (code: string) => post(t.app, '/api/auth/totp/replace/confirm', { code }, { cookie });
      expect((await confirm('000000')).statusCode).toBe(400);
      expect((await confirm(codeAt(secret, clock.ms + STEP_MS))).statusCode).toBe(400);
      const done = await confirm(codeAt(next.secret, clock.ms));
      expect(done.statusCode).toBe(200);
      expect(done.headers['cache-control']).toBe('no-store');
      const body = done.json() as { recoveryCodes: string[]; me: { user: { email: string } } };
      expect(body.recoveryCodes).toHaveLength(10);
      expect(body.me.user.email).toBe('marcus@hale.example');
      const newCookie = cookieHeader(done);
      expect(newCookie).not.toBe(cookie);
      expect((await status(t, cookie)).statusCode).toBe(401);
      expect((await status(t, newCookie)).json()).toMatchObject({ recoveryCodesLeft: 10, replacementPending: false });

      clock.ms += STEP_MS;
      expect(await signInWith(t, codeAt(secret, clock.ms))).toBe(400);
      expect(await signInWith(t, recoveryCodes[1]!)).toBe(400);
      expect(await signInWith(t, codeAt(next.secret, clock.ms))).toBe(200);
      expect(await signInWith(t, body.recoveryCodes[0]!)).toBe(200);
      // Nothing left to confirm.
      expect(
        (await post(t.app, '/api/auth/totp/replace/confirm', { code: '123456' }, { cookie: newCookie })).json(),
      ).toEqual({ error: 'enrolment_not_started' });
    });

    it('counts wrong codes here against the code-step limiters; a blocked account can do none of it', async () => {
      const clock = { ms: start };
      const t = await install(clock);
      const { secret, recoveryCodes, cookie } = await enrol(t, clock);
      const from = (ip: string, url: string, payload: object) =>
        t.app.inject({ method: 'POST', url, headers: { ...CSRF, cookie }, payload, remoteAddress: ip });
      const regenerate = (ip: string, code: string) => from(ip, '/api/auth/totp/recovery-codes', { code });
      const replace = (ip: string, code: string) => from(ip, '/api/auth/totp/replace', { password: PASSWORD, code });

      // 5 wrong from one address (regenerate and replace together): that address is blocked, even with the right code.
      for (let i = 0; i < 3; i += 1) expect((await regenerate('198.51.100.1', '000000')).statusCode).toBe(400);
      for (let i = 0; i < 2; i += 1) expect((await replace('198.51.100.1', '000000')).statusCode).toBe(400);
      clock.ms += STEP_MS;
      const blocked = await regenerate('198.51.100.1', codeAt(secret, clock.ms));
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      // 5 more from another address: the account (10 an hour) is blocked everywhere, the sign-in code step included.
      for (let i = 0; i < 5; i += 1)
        expect((await replace('198.51.100.2', 'AAAA-BBBB-CCCC-DDDD')).statusCode).toBe(400);
      expect((await regenerate('198.51.100.3', codeAt(secret, clock.ms))).statusCode).toBe(429);
      expect((await regenerate('198.51.100.3', recoveryCodes[0]!)).statusCode).toBe(429);
      expect((await replace('198.51.100.3', codeAt(secret, clock.ms))).statusCode).toBe(429);
      expect(
        (await from('198.51.100.3', '/api/auth/totp/replace/confirm', { code: codeAt(secret, clock.ms) })).statusCode,
      ).toBe(429);
      expect(await signInWith(t, codeAt(secret, clock.ms))).toBe(429);
      // Nothing was spent or changed while blocked.
      expect((await status(t, cookie)).json()).toMatchObject({ recoveryCodesLeft: 10, replacementPending: false });

      // An hour later it works again.
      clock.ms += 60 * 60 * 1000 + 1000;
      expect((await regenerate('198.51.100.4', codeAt(secret, clock.ms))).statusCode).toBe(200);
    });
  });
}

describe('the logs, in My settings', () => {
  it('never hold the password, a code, a secret or a recovery code', async () => {
    const clock = { ms: T0 };
    let logs = '';
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        logs += chunk.toString();
        done();
      },
    });
    const t = await install(clock, { logLevel: 'debug', logStream: stream });
    const { secret, recoveryCodes, cookie } = await enrol(t, clock);
    clock.ms += STEP_MS;
    const regenerated = await post(
      t.app,
      '/api/auth/totp/recovery-codes',
      { code: codeAt(secret, clock.ms) },
      { cookie },
    );
    const shown = (regenerated.json() as { recoveryCodes: string[] }).recoveryCodes;
    const begun = await post(t.app, '/api/auth/totp/replace', { password: PASSWORD, code: shown[0]! }, { cookie });
    const next = (begun.json() as { secret: string }).secret;
    clock.ms += STEP_MS;
    const done = await post(t.app, '/api/auth/totp/replace/confirm', { code: codeAt(next, clock.ms) }, { cookie });
    const last = (done.json() as { recoveryCodes: string[] }).recoveryCodes;
    // Sent in a URL by mistake: redacted too.
    await t.app.inject({ method: 'GET', url: `/api/auth/totp/status?password=${encodeURIComponent(PASSWORD)}` });
    expect(logs).toContain('/api/auth/totp/replace');
    for (const value of [PASSWORD, secret, next, codeAt(secret, clock.ms - STEP_MS), codeAt(next, clock.ms)]) {
      expect(logs).not.toContain(value);
    }
    for (const code of [...recoveryCodes, ...shown, ...last]) {
      expect(logs).not.toContain(code);
      expect(logs).not.toContain(code.replaceAll('-', ''));
    }
  });
});
