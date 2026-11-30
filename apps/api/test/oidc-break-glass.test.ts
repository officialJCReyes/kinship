// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The break glass, end to end on one database (step 56a, ADR 0044): with single sign-on on, a SuperAdmin signs in through the
// provider (no code) and the password is refused. The deployer sets OIDC_ENABLED=false and restarts: the startup ends every
// SSO session, and the SuperAdmin signs in with the password and then the authenticator's code. Switching SSO on again ends
// the password sessions. "Restarting" is building the app again on the same database and running the startup step main.ts
// runs. Time-dependent (TOTP steps on the api's clock, sessions on the database's): T0 and a year either side.
import { sql } from 'kysely';
import { Secret, TOTP } from 'otpauth';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { AppOptions } from '../src/app.js';
import { endSessionsExcept } from '../src/auth/sso-store.js';
import { readVersion } from '../src/version.js';
import { PASSWORD, cookieHeader, createTestApp, insertUser, post, registerOwner } from './helpers/app.js';
import { createMockProvider, mockOidcService, ssoRoundTrip } from './helpers/mock-oidc.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const T0 = Date.UTC(2026, 10, 30, 12, 0, 10);
const YEAR = 365 * 86_400_000;

describe.each([
  ['T0', T0],
  ['a year before', T0 - YEAR],
  ['a year after', T0 + YEAR],
])('the break glass at %s', (_label, now) => {
  it('SSO on: provider only. OIDC_ENABLED=false and a restart: password and code. On again: password sessions end', async () => {
    const provider = await createMockProvider();
    const t = await createTestApp({ oidc: mockOidcService(provider, { now: () => now }), now: () => now });
    const restart = async (oidc: boolean) => {
      // main.ts: end the sessions of the method that is off, then serve.
      await endSessionsExcept(t.db, oidc ? 'oidc' : 'password');
      const options: AppOptions = {
        db: t.db,
        version: readVersion('abc1234', '2026-11-15T19:04:05Z'),
        logLevel: 'silent',
        sessions: { idleSeconds: 3600, maxSeconds: 86_400 },
        failureDelayMs: 0,
        pause: () => Promise.resolve(),
        now: () => now,
        ...(oidc ? { oidc: mockOidcService(provider, { now: () => now }) } : {}),
      };
      const app = buildApp(options);
      await app.ready();
      registerOwner(app, t.owner);
      return app;
    };
    try {
      const marcus = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      await sql`insert into user_totp (user_id, secret, confirmed_at) values (${marcus}, ${SECRET}, now())`.execute(
        t.owner,
      );

      // SSO on: the provider signs the SuperAdmin in, no code; the password is refused.
      const { callback } = await ssoRoundTrip(t.app, provider, {
        sub: 'marcus-1',
        email: 'marcus@hale.example',
        email_verified: true,
      });
      const ssoCookie = cookieHeader(callback!);
      expect((await t.app.inject({ url: '/api/auth/me', headers: { cookie: ssoCookie } })).statusCode).toBe(200);
      expect(
        (await post(t.app, '/api/auth/login', { email: 'marcus@hale.example', password: PASSWORD })).statusCode,
      ).toBe(403);

      // Break glass: OIDC_ENABLED=false, restart.
      const off = await restart(false);
      try {
        expect((await off.inject({ url: '/api/auth/me', headers: { cookie: ssoCookie } })).statusCode).toBe(401);
        const password = await post(off, '/api/auth/login', { email: 'marcus@hale.example', password: PASSWORD });
        expect(password.json()).toEqual({ next: 'totp' });
        const code = TOTP.generate({ secret: Secret.fromBase32(SECRET), timestamp: now });
        const signed = await post(off, '/api/auth/totp', { code }, { cookie: cookieHeader(password) });
        expect(signed.statusCode).toBe(200);
        const localCookie = cookieHeader(signed);
        expect((await off.inject({ url: '/api/auth/me', headers: { cookie: localCookie } })).json()).toMatchObject({
          user: { role: 'superadmin' },
        });
        expect((await post(off, '/api/auth/oidc/start', {})).statusCode).toBe(404);

        // SSO on again: the password session ends; the provider signs in again (the identity is known).
        const on = await restart(true);
        try {
          expect((await on.inject({ url: '/api/auth/me', headers: { cookie: localCookie } })).statusCode).toBe(401);
          const again = await ssoRoundTrip(on, provider, { sub: 'marcus-1', email: 'marcus@hale.example' });
          expect(
            (await on.inject({ url: '/api/auth/me', headers: { cookie: cookieHeader(again.callback!) } })).statusCode,
          ).toBe(200);
        } finally {
          await on.close();
        }
      } finally {
        await off.close();
      }
    } finally {
      await t.close();
    }
  }, 60_000);
});
