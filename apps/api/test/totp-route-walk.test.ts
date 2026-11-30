// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A half-signed-in SuperAdmin session (step 55, ADR 0043) reaches nothing but the two-step routes, sign-out and GET
// /api/auth/me. This walks EVERY registered route with such a cookie, in both stages (waiting for a code, waiting for
// enrolment), and expects 401 from each, except an explicit list. A route added later fails here until someone decides which
// list it belongs on. (No route reads the session cookie outside the one hook in app.ts; the photo and file downloads are
// inside the signed-in scope and are walked like the others.)
import { sql } from 'kysely';
import { Secret, TOTP } from 'otpauth';
import { describe, expect, it } from 'vitest';
import { CSRF, cookieHeader, createTestApp, insertUser, loginPending, post } from './helpers/app.js';

/** The routes a half-signed-in session may use. */
const PENDING_ROUTES = [
  'POST /api/auth/totp',
  'POST /api/auth/totp/enrol',
  'POST /api/auth/totp/enrol/confirm',
  'POST /api/auth/logout',
  'GET /api/auth/me', // answers 401 totp_required or enrolment_required
];

/** Routes for nobody in particular: they never read the session (sign-in, setup, links, health). */
const PUBLIC_ROUTES = [
  'GET /api/health',
  'GET /api/version',
  'GET /api/maintenance',
  'POST /api/setup',
  'GET /api/setup/status',
  'POST /api/setup/check',
  'POST /api/auth/login',
  'GET /api/auth/options',
  'POST /api/auth/reset-request',
  'POST /api/links/lookup',
  'POST /api/links/accept',
  'POST /api/links/secure',
  // Single sign-on (step 56): start answers the provider's address; the callback signs in and only ever redirects.
  'POST /api/auth/oidc/start',
  'GET /api/auth/oidc/callback',
];

const ID = '00000000-0000-4000-8000-000000000000';

describe('every route, with a half-signed-in cookie', () => {
  it('answers 401, except the two-step routes, sign-out, me and the public routes', async () => {
    const routes: string[] = [];
    const now = Date.UTC(2026, 10, 29, 12, 0, 10);
    const t = await createTestApp({ now: () => now }, (app) => {
      app.addHook('onRoute', (route) => {
        for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
      });
    });
    try {
      // The routes registered directly on the app before the hook was added: they must be in the lists too.
      routes.push('GET /api/health', 'GET /api/version');
      // Every route Fastify knows, counted from its own table, so none was missed above.
      const table = t.app.printRoutes({ commonPrefix: false });
      const known = [...table.matchAll(/\(([A-Z, ]+)\)/g)]
        .flatMap((m) => m[1]!.split(', '))
        .filter((m) => m !== 'HEAD');
      expect(routes).toHaveLength(known.length);
      for (const listed of [...PENDING_ROUTES, ...PUBLIC_ROUTES]) expect(routes).toContain(listed);

      await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      await insertUser(t.owner, { email: 'ines@hale.example', role: 'superadmin' });
      await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(t.owner);
      // Ines has an authenticator (her sign-in waits for a code); Marcus has none (his waits for enrolment).
      const pendingInes = cookieHeader(await loginPending(t.app, 'ines@hale.example'));
      const { secret } = (await post(t.app, '/api/auth/totp/enrol', {}, { cookie: pendingInes })).json() as {
        secret: string;
      };
      const code = TOTP.generate({ secret: Secret.fromBase32(secret), timestamp: now });
      expect((await post(t.app, '/api/auth/totp/enrol/confirm', { code }, { cookie: pendingInes })).statusCode).toBe(
        200,
      );

      for (const email of ['marcus@hale.example', 'ines@hale.example']) {
        const first = await loginPending(t.app, email);
        const cookie = cookieHeader(first);
        const stage = (first.json() as { next: string }).next;
        expect(['totp', 'enrol']).toContain(stage);
        const reached: string[] = [];
        // Sign-out last: it ends the session.
        const ordered = [...routes.filter((r) => r !== 'POST /api/auth/logout'), 'POST /api/auth/logout'];
        for (const route of ordered) {
          const [method, url] = route.split(' ') as [string, string];
          const path = url.replace(/:[A-Za-z]+/g, (param) =>
            param === ':variant' ? 'thumb' : param === ':kind' ? 'adoptive' : ID,
          );
          const response = await t.app.inject({
            method: method as 'GET',
            url: path,
            headers: { ...CSRF, cookie },
            ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
          });
          if (PUBLIC_ROUTES.includes(route)) {
            // A public route never answers as the account.
            expect(response.body, route).not.toContain(email);
            continue;
          }
          if (response.statusCode !== 401) reached.push(`${route} -> ${response.statusCode}`);
        }
        expect(reached.sort(), `stage ${stage}`).toEqual(
          (stage === 'enrol'
            ? [
                'POST /api/auth/totp/enrol -> 200',
                'POST /api/auth/totp/enrol/confirm -> 400',
                'POST /api/auth/logout -> 204',
              ]
            : ['POST /api/auth/totp -> 400', 'POST /api/auth/logout -> 204']
          ).sort(),
        );
      }
    } finally {
      await t.close();
    }
  }, 60_000);
});
