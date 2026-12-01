// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Admin → Users while single sign-on is on (step 56b, ADR 0044, migration 0032): the listing's sign-in fields (how each account
// signs in, "Local only", "Set by provider", and the local-password flag for a SuperAdmin only), the role route answering 409
// role_set_by_provider for an account the groups set (and only while mapping is on), Unlink (SuperAdmin only, never yourself,
// the SSO sessions end, the next sign-in links again by verified email), and the account events a page at a time (SuperAdmin
// only).
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountEventsResponse, AccountsResponse, AccountSummary } from '@kinship/shared';
import { createTestApp, CSRF, insertUser } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import {
  createMockProvider,
  ISSUER,
  MAPPING,
  mockOidcService,
  oidcSessionCookie,
  ssoRoundTrip,
} from './helpers/mock-oidc.js';
import type { MockProvider } from './helpers/mock-oidc.js';

interface Family {
  marcus: string;
  priya: string;
  leo: string;
  nora: string;
  elena: string;
}

async function family(t: TestApp, provider: MockProvider): Promise<Family> {
  const marcus = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
  const priya = await insertUser(t.owner, { email: 'priya@hale.example', role: 'familyadmin' });
  // Leo was made by the provider (no local password); Nora links by email; Elena stays local.
  const leo = await insertUser(t.owner, { email: 'leo@hale.example', role: 'member' });
  await sql`update users set password_hash = null where id = ${leo}`.execute(t.owner);
  const nora = await insertUser(t.owner, { email: 'nora@hale.example', role: 'member' });
  const elena = await insertUser(t.owner, { email: 'elena@hale.example', role: 'user' });
  for (const [sub, email] of [
    ['leo-1', 'leo@hale.example'],
    ['nora-1', 'nora@hale.example'],
  ] as const) {
    const { callback } = await ssoRoundTrip(t.app, provider, {
      sub,
      email,
      email_verified: true,
      groups: ['kinship-members'],
    });
    expect(callback?.headers['location']).toBe('/');
  }
  return { marcus, priya, leo, nora, elena };
}

const listing = async (t: TestApp, cookie: string) => {
  const response = await t.app.inject({ url: '/api/admin/accounts', headers: { cookie } });
  expect(response.statusCode).toBe(200);
  const byEmail = new Map(
    (response.json() as AccountsResponse).accounts.map((a) => [a.email, a] as [string, AccountSummary]),
  );
  return (email: string) => byEmail.get(email)!;
};
const changeRole = (t: TestApp, cookie: string, id: string, role: string, currentRole: string) =>
  t.app.inject({
    method: 'PATCH',
    url: `/api/admin/accounts/${id}/role`,
    payload: { role, currentRole },
    headers: { ...CSRF, cookie },
  });

describe('with single sign-on on and group mapping on', () => {
  let provider: MockProvider;
  let t: TestApp;
  let f: Family;
  let sa: string;
  let fa: string;

  beforeAll(async () => {
    provider = await createMockProvider();
    t = await createTestApp({ oidc: mockOidcService(provider, { config: MAPPING }) });
    f = await family(t, provider);
    sa = await oidcSessionCookie(t.owner, f.marcus);
    fa = await oidcSessionCookie(t.owner, f.priya);
  });
  afterAll(async () => t.close());

  it('lists how each account signs in; a SuperAdmin sees the local-password flag', async () => {
    const of = await listing(t, sa);
    expect(of('leo@hale.example')).toMatchObject({
      signIn: 'sso',
      localOnly: false,
      roleSetByProvider: true,
      hasLocalPassword: false,
      allowedRoles: [],
    });
    expect(of('nora@hale.example')).toMatchObject({ signIn: 'sso', roleSetByProvider: true, hasLocalPassword: true });
    expect(of('elena@hale.example')).toMatchObject({
      signIn: 'local',
      localOnly: true,
      roleSetByProvider: false,
      hasLocalPassword: true,
    });
    expect(of('elena@hale.example').allowedRoles).toContain('member');
    expect(of('marcus@hale.example')).toMatchObject({ signIn: 'local', localOnly: true, hasLocalPassword: true });
  });

  it('a Family Admin sees the markers but never the local-password flag', async () => {
    const of = await listing(t, fa);
    expect(of('leo@hale.example')).toMatchObject({
      signIn: 'sso',
      roleSetByProvider: true,
      hasLocalPassword: null,
      allowedRoles: [],
    });
    expect(of('elena@hale.example')).toMatchObject({ localOnly: true, hasLocalPassword: null });
    expect(of('elena@hale.example').allowedRoles).toEqual(['member', 'user']);
  });

  it('refuses a role change on an account the groups set (409 role_set_by_provider), for either admin', async () => {
    for (const cookie of [sa, fa]) {
      const response = await changeRole(t, cookie, f.leo, 'user', 'member');
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: 'role_set_by_provider' });
    }
    expect((await sql`select role from users where id = ${f.leo}`.execute(t.owner)).rows).toEqual([{ role: 'member' }]);
    // A local account's role is still changed in KinShip.
    expect((await changeRole(t, fa, f.elena, 'member', 'user')).statusCode).toBe(200);
  });

  it('never lowers the last SuperAdmin by an admin action (and a SuperAdmin is never a role-change target)', async () => {
    const response = await changeRole(t, fa, f.marcus, 'member', 'superadmin');
    expect(response.statusCode).toBe(403);
    const self = await changeRole(t, sa, f.marcus, 'familyadmin', 'superadmin');
    expect(self.json()).toEqual({ error: 'self_not_allowed' });
    expect((await sql`select role from users where id = ${f.marcus}`.execute(t.owner)).rows).toEqual([
      { role: 'superadmin' },
    ]);
  });

  describe('Unlink', () => {
    const unlink = (cookie: string, id: string) =>
      t.app.inject({ method: 'DELETE', url: `/api/admin/accounts/${id}/identity`, headers: { ...CSRF, cookie } });

    it('is for SuperAdmins only, never on yourself, and 404 when there is nothing to unlink', async () => {
      expect((await unlink(fa, f.nora)).statusCode).toBe(403);
      const self = await unlink(sa, f.marcus);
      expect(self.statusCode).toBe(403);
      expect(self.json()).toEqual({ error: 'self_not_allowed' });
      const none = await unlink(sa, f.elena);
      expect(none.statusCode).toBe(404);
      expect(none.json()).toEqual({ error: 'identity_not_found' });
      expect((await unlink(sa, 'not-an-id')).statusCode).toBe(404);
    });

    it('unlinks, ends the SSO sessions, writes the event; the next sign-in links again by verified email', async () => {
      const nora = await oidcSessionCookie(t.owner, f.nora);
      expect((await t.app.inject({ url: '/api/auth/me', headers: { cookie: nora } })).statusCode).toBe(200);
      const response = await unlink(sa, f.nora);
      expect(response.statusCode).toBe(204);
      expect((await t.app.inject({ url: '/api/auth/me', headers: { cookie: nora } })).statusCode).toBe(401);
      const of = await listing(t, sa);
      expect(of('nora@hale.example')).toMatchObject({ signIn: 'local', localOnly: true, roleSetByProvider: false });
      // The same person signs in again: linked by verified email, as a first link.
      const again = await ssoRoundTrip(t.app, provider, {
        sub: 'nora-1',
        email: 'nora@hale.example',
        email_verified: true,
        groups: ['kinship-members'],
      });
      expect(again.callback?.headers['location']).toBe('/');
      const kinds = await sql<{ kind: string; detail: string | null }>`
        select kind, detail from account_events where user_id = ${f.nora} order by created_at, kind`.execute(t.owner);
      expect(kinds.rows).toEqual([
        { kind: 'identity_linked', detail: 'email' },
        { kind: 'identity_unlinked', detail: 'admin' },
        { kind: 'identity_linked', detail: 'email' },
      ]);
    });
  });

  describe('the account events', () => {
    const events = (cookie: string, query = '') =>
      t.app.inject({ url: `/api/admin/account-events${query}`, headers: { cookie } });

    it('are refused to a Family Admin and a Member', async () => {
      expect((await events(fa)).statusCode).toBe(403);
      const member = await oidcSessionCookie(t.owner, f.leo);
      expect((await events(member)).statusCode).toBe(403);
    });

    it('come newest first, a page at a time, with no row skipped or repeated (two in the same millisecond too)', async () => {
      await sql`delete from account_events`.execute(t.owner);
      await sql`insert into account_events (user_id, kind, from_role, to_role, issuer, created_at) values
        (${f.leo}, 'role_changed_by_provider', 'member', 'user', ${ISSUER}, '2026-11-30 12:00:00.000100+00'),
        (${f.leo}, 'role_changed_by_provider', 'user', 'member', ${ISSUER}, '2026-11-30 12:00:00.000200+00'),
        (${f.nora}, 'identity_linked', null, null, ${ISSUER}, '2026-11-30 12:00:00.000300+00'),
        (${f.nora}, 'role_lowering_held', 'familyadmin', 'member', ${ISSUER}, '2026-11-30 12:00:00.000300+00'),
        (${f.marcus}, 'role_kept_last_superadmin', 'superadmin', 'member', ${ISSUER}, '2026-11-30 12:00:01+00')
      `.execute(t.owner);
      const seen: string[] = [];
      let query = '?limit=2';
      let pages = 0;
      for (;;) {
        const response = await events(sa, query);
        expect(response.statusCode, response.body + query).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        const body = response.json() as AccountEventsResponse;
        seen.push(...body.events.map((e) => e.id));
        pages += 1;
        if (!body.next) break;
        query = `?limit=2&before=${body.next}`;
      }
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(5);
      const all = (await events(sa)).json() as AccountEventsResponse;
      expect(all.next).toBeNull();
      expect(all.events.map((e) => e.id)).toEqual(seen);
      expect(all.events[0]).toMatchObject({
        accountId: f.marcus,
        displayName: 'marcus@hale.example',
        kind: 'role_kept_last_superadmin',
        fromRole: 'superadmin',
        toRole: 'member',
        detail: null,
        issuer: ISSUER,
        at: '2026-11-30T12:00:01.000Z',
      });
      expect(all.events.at(-1)?.kind).toBe('role_changed_by_provider');
    });

    it('refuse a bad cursor or limit (400)', async () => {
      for (const query of ['?before=nonsense', '?before=e30', '?limit=0', '?limit=500', '?other=1']) {
        expect((await events(sa, query)).statusCode, query).toBe(400);
      }
    });
  });
});

describe('with single sign-on on and group mapping off', () => {
  let provider: MockProvider;
  let t: TestApp;

  beforeAll(async () => {
    provider = await createMockProvider();
    t = await createTestApp({ oidc: mockOidcService(provider) });
  });
  afterAll(async () => t.close());

  it('lists the identity but the role is not set by the provider, and the role route works as before', async () => {
    const marcus = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
    const leo = await insertUser(t.owner, { email: 'leo@hale.example', role: 'member' });
    await ssoRoundTrip(t.app, provider, { sub: 'leo-1', email: 'leo@hale.example', email_verified: true });
    const sa = await oidcSessionCookie(t.owner, marcus);
    const of = await listing(t, sa);
    expect(of('leo@hale.example')).toMatchObject({ signIn: 'sso', localOnly: false, roleSetByProvider: false });
    expect(of('leo@hale.example').allowedRoles.length).toBeGreaterThan(0);
    expect((await changeRole(t, sa, leo, 'user', 'member')).statusCode).toBe(200);
  });
});

describe('with single sign-on off', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => t.close());

  it('lists every account as local, none local-only, and Unlink answers 404 sso_off', async () => {
    const marcus = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
    const leo = await insertUser(t.owner, { email: 'leo@hale.example', role: 'member' });
    await sql`insert into user_identities (user_id, issuer, subject) values (${leo}, ${ISSUER}, 'leo-1')`.execute(
      t.owner,
    );
    const sa = await oidcSessionCookie(t.owner, marcus);
    const of = await listing(t, sa);
    expect(of('leo@hale.example')).toMatchObject({
      signIn: 'local',
      localOnly: false,
      roleSetByProvider: false,
      hasLocalPassword: true,
    });
    const response = await t.app.inject({
      method: 'DELETE',
      url: `/api/admin/accounts/${leo}/identity`,
      headers: { ...CSRF, cookie: sa },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'sso_off' });
    expect((await changeRole(t, sa, leo, 'user', 'member')).statusCode).toBe(200);
  });
});
