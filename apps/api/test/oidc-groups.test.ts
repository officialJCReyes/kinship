// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Group roles through the whole sign-in (step 56b, ADR 0044), against the in-process mock provider: the groups claim as a list,
// a single string, or only in userinfo; exact, case-sensitive names; the highest role wins; no mapped group gives User; a new
// account is made only with a verified email, with no person; an email match is linked with the role from the groups (a
// lowering held at the first link, applied at the next); an invitation takes its role from the groups; the SuperAdmin group
// needs a local password and an authenticator (and `me` says which are missing); the last SuperAdmin is never lowered, by a
// group or an admin action; two SuperAdmins lowered at the same moment keep one; an SSO sign-in never asks for a code; the log
// names roles, never an email or a group.
import { PassThrough } from 'node:stream';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateLinkToken, hashToken } from '../src/auth/tokens.js';
import { cookieHeader, createTestApp, CSRF, insertUser } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { createMockProvider, MAPPING, mockOidcService, ssoRoundTrip } from './helpers/mock-oidc.js';
import type { MockProvider, ProviderUser } from './helpers/mock-oidc.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

let provider: MockProvider;
let t: TestApp;
let logged = '';
let subjects = 0;

beforeAll(async () => {
  provider = await createMockProvider();
  const stream = new PassThrough();
  stream.on('data', (chunk: Buffer) => (logged += chunk.toString('utf8')));
  t = await createTestApp({
    oidc: mockOidcService(provider, { config: MAPPING }),
    logLevel: 'info',
    logStream: stream,
  });
  // A SuperAdmin made by the wizard, so no test here is about the last one by accident.
  await insertUser(t.owner, { email: 'founder@hale.example', role: 'superadmin' });
});
afterAll(async () => t.close());

/** A full round trip; the account's id and session cookie, or the error the sign-in page got. */
async function signIn(user: Partial<ProviderUser> & { email: string }, options: { invite?: string } = {}) {
  subjects += 1;
  const { callback } = await ssoRoundTrip(
    t.app,
    provider,
    { sub: `hale-${subjects}`, email_verified: true, ...user },
    options,
  );
  const location = String(callback?.headers['location'] ?? '');
  if (location.startsWith('/login?sso_error=')) return { error: location.slice('/login?sso_error='.length) };
  const cookie = cookieHeader(callback!);
  const me = await t.app.inject({ url: '/api/auth/me', headers: { cookie } });
  expect(me.statusCode).toBe(200);
  return {
    cookie,
    me: me.json() as { user: { id: string; role: string; personId: string | null } } & Record<string, unknown>,
  };
}
const roleOf = async (email: string) =>
  (await sql<{ role: string }>`select role from users where email = ${email}`.execute(t.owner)).rows[0]?.role;
const eventsOf = async (email: string) =>
  (
    await sql<{ kind: string; from_role: string | null; to_role: string | null; detail: string | null }>`
      select e.kind, e.from_role, e.to_role, e.detail from account_events e join users u on u.id = e.user_id
       where u.email = ${email} order by e.created_at, e.kind`.execute(t.owner)
  ).rows;
const withTotp = async (id: string) =>
  sql`insert into user_totp (user_id, secret, confirmed_at) values (${id}, ${SECRET}, now())`.execute(t.owner);

describe('the groups claim', () => {
  it('as a list: the highest mapped role wins, and a new account is made with it and no person', async () => {
    const result = await signIn({ email: 'leo@hale.example', groups: ['kinship-members', 'kinship-family-admins'] });
    expect(result.me?.user).toMatchObject({ role: 'familyadmin', personId: null });
    expect(await eventsOf('leo@hale.example')).toEqual([
      { kind: 'identity_linked', from_role: null, to_role: null, detail: 'new' },
    ]);
  });

  it('as a single string', async () => {
    const result = await signIn({ email: 'nora@hale.example', groups: 'hale-cousins' });
    expect(result.me?.user.role).toBe('member');
  });

  it('only in userinfo (not in the ID token)', async () => {
    const result = await signIn({
      email: 'elena@hale.example',
      groups: ['kinship-family-admins'],
      claimsOnlyInUserinfo: true,
    });
    expect(result.me?.user.role).toBe('familyadmin');
  });

  it('with no mapped group, or names that differ only in case, gives User', async () => {
    expect((await signIn({ email: 'theo@hale.example', groups: ['Kinship-Members', 'staff'] })).me?.user.role).toBe(
      'user',
    );
    expect((await signIn({ email: 'mira@hale.example' })).me?.user.role).toBe('user');
    expect((await signIn({ email: 'otto@hale.example', groups: 42 })).me?.user.role).toBe('user');
  });

  it('is read again at every sign-in: a change at the provider applies the next time', async () => {
    const sub = 'hale-recheck';
    const first = await ssoRoundTrip(t.app, provider, {
      sub,
      email: 'ada@hale.example',
      email_verified: true,
      groups: ['kinship-members'],
    });
    expect(first.callback?.statusCode).toBe(303);
    expect(await roleOf('ada@hale.example')).toBe('member');
    await ssoRoundTrip(t.app, provider, { sub, email: 'ada@hale.example', groups: ['kinship-family-admins'] });
    expect(await roleOf('ada@hale.example')).toBe('familyadmin');
    await ssoRoundTrip(t.app, provider, { sub, email: 'ada@hale.example', groups: [] });
    expect(await roleOf('ada@hale.example')).toBe('user');
    expect((await eventsOf('ada@hale.example')).filter((e) => e.kind === 'role_changed_by_provider')).toEqual([
      { kind: 'role_changed_by_provider', from_role: 'member', to_role: 'familyadmin', detail: null },
      { kind: 'role_changed_by_provider', from_role: 'familyadmin', to_role: 'user', detail: null },
    ]);
  });
});

describe('who gets an account', () => {
  it('refuses a new account whose email the provider did not verify, and makes none', async () => {
    for (const verified of [false, 'true', undefined]) {
      const result = await signIn({
        email: 'unverified@hale.example',
        email_verified: verified,
        groups: ['kinship-members'],
      });
      expect(result.error).toBe('email_not_verified');
    }
    expect(await roleOf('unverified@hale.example')).toBeUndefined();
  });

  it('links an existing account by verified email and raises its role from the groups at once', async () => {
    await insertUser(t.owner, { email: 'iris@hale.example', role: 'user' });
    const result = await signIn({ email: 'IRIS@hale.example', groups: ['kinship-members'] });
    expect(result.me?.user.role).toBe('member');
    expect((await eventsOf('iris@hale.example')).map((e) => e.kind)).toEqual([
      'identity_linked',
      'role_changed_by_provider',
    ]);
  });

  it('holds a lowered role at the first link by email, and lowers it at the next sign-in', async () => {
    await insertUser(t.owner, { email: 'priya@hale.example', role: 'familyadmin' });
    const sub = 'hale-priya';
    await ssoRoundTrip(t.app, provider, {
      sub,
      email: 'priya@hale.example',
      email_verified: true,
      groups: ['kinship-users'],
    });
    expect(await roleOf('priya@hale.example')).toBe('familyadmin');
    expect((await eventsOf('priya@hale.example')).at(-1)).toMatchObject({
      kind: 'role_lowering_held',
      from_role: 'familyadmin',
      to_role: 'user',
    });
    await ssoRoundTrip(t.app, provider, { sub, email: 'priya@hale.example', groups: ['kinship-users'] });
    expect(await roleOf('priya@hale.example')).toBe('user');
  });

  it('gives an invitation account the role from the groups, and the invited email and person', async () => {
    const owner = (
      await sql<{ id: string }>`select id from users where email = 'founder@hale.example'`.execute(t.owner)
    ).rows[0]!.id;
    const token = generateLinkToken();
    await sql`insert into account_links (kind, token_hash, email, role, created_by, expires_at)
              values ('invite', ${hashToken(token)}, 'gus@hale.example', 'member', ${owner},
                      now() + interval '7 days')`.execute(t.owner);
    const result = await signIn(
      { email: 'gus.private@provider.example', email_verified: false, groups: ['kinship-family-admins'] },
      { invite: token },
    );
    expect(result.me?.user.role).toBe('familyadmin');
    expect(await roleOf('gus@hale.example')).toBe('familyadmin');
  });

  it('gives an invitation with no mapped group User, like everyone else', async () => {
    const owner = (
      await sql<{ id: string }>`select id from users where email = 'founder@hale.example'`.execute(t.owner)
    ).rows[0]!.id;
    const token = generateLinkToken();
    await sql`insert into account_links (kind, token_hash, email, role, created_by, expires_at)
              values ('invite', ${hashToken(token)}, 'hugo@hale.example', 'member', ${owner},
                      now() + interval '7 days')`.execute(t.owner);
    const result = await signIn({ email: 'hugo@hale.example', groups: [] }, { invite: token });
    expect(result.me?.user.role).toBe('user');
  });
});

describe('the SuperAdmin group', () => {
  it('gives an account without a local password or an authenticator its highest other role, and me says what is missing', async () => {
    const result = await signIn({
      email: 'cass@hale.example',
      groups: ['kinship-superadmins', 'kinship-family-admins'],
    });
    expect(result.me?.user.role).toBe('familyadmin');
    expect(result.me?.['superAdminByGroup']).toEqual({ missing: ['localPassword', 'authenticator'] });
  });

  it('with a local password but no authenticator: still not, and me names the authenticator only', async () => {
    await insertUser(t.owner, { email: 'dora@hale.example', role: 'user' });
    const result = await signIn({ email: 'dora@hale.example', groups: ['kinship-superadmins'] });
    expect(result.me?.user.role).toBe('user');
    expect(result.me?.['superAdminByGroup']).toEqual({ missing: ['authenticator'] });
  });

  it('with an authenticator but no local password: still not', async () => {
    const id = await insertUser(t.owner, { email: 'eli@hale.example', role: 'user' });
    await sql`update users set password_hash = null where id = ${id}`.execute(t.owner);
    await withTotp(id);
    const result = await signIn({ email: 'eli@hale.example', groups: ['kinship-superadmins'] });
    expect(result.me?.user.role).toBe('user');
    expect(result.me?.['superAdminByGroup']).toEqual({ missing: ['localPassword'] });
  });

  it('with both: a SuperAdmin at once, with no code asked (SSO supersedes the code), and no superAdminByGroup', async () => {
    const id = await insertUser(t.owner, { email: 'faye@hale.example', role: 'member' });
    await withTotp(id);
    const result = await signIn({ email: 'faye@hale.example', groups: ['kinship-superadmins'] });
    expect(result.me?.user.role).toBe('superadmin');
    expect(result.me).not.toHaveProperty('superAdminByGroup');
    expect((await eventsOf('faye@hale.example')).map((e) => e.kind).sort()).toEqual([
      'identity_linked',
      'role_changed_by_provider',
      'superadmin_granted',
    ]);
  });

  it('never asks a SuperAdmin with an authenticator for a code at an SSO sign-in', async () => {
    const id = await insertUser(t.owner, { email: 'gwen@hale.example', role: 'superadmin' });
    await withTotp(id);
    const result = await signIn({ email: 'gwen@hale.example', groups: ['kinship-superadmins'] });
    expect(result.me?.user.role).toBe('superadmin');
    const stage = await sql`select stage from sessions where user_id = ${id}`.execute(t.owner);
    expect(stage.rows).toEqual([{ stage: 'full' }]);
  });

  it('is not given by a Family Admin or a Member role change (no route sets SuperAdmin)', async () => {
    const founder = (
      await sql<{ id: string }>`select id from users where email = 'founder@hale.example'`.execute(t.owner)
    ).rows[0]!.id;
    const local = await insertUser(t.owner, { email: 'hal@hale.example', role: 'member' });
    const cookie = await (await import('./helpers/mock-oidc.js')).oidcSessionCookie(t.owner, founder);
    const response = await t.app.inject({
      method: 'PATCH',
      url: `/api/admin/accounts/${local}/role`,
      payload: { role: 'superadmin', currentRole: 'member' },
      headers: { ...CSRF, cookie },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'role_not_allowed' });
  });
});

describe('the log', () => {
  it('names roles and classes, never an email or a group name', async () => {
    logged = '';
    await signIn({ email: 'quinn@hale.example', groups: ['kinship-superadmins', 'hale-cousins'] });
    expect(logged).toContain('waits for a local password and an authenticator');
    for (const secret of ['quinn@hale.example', 'kinship-superadmins', 'hale-cousins']) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('the last SuperAdmin', () => {
  let solo: TestApp;
  let soloProvider: MockProvider;
  let soloLog = '';

  beforeAll(async () => {
    soloProvider = await createMockProvider();
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => (soloLog += chunk.toString('utf8')));
    solo = await createTestApp({
      oidc: mockOidcService(soloProvider, { config: MAPPING }),
      logLevel: 'info',
      logStream: stream,
    });
  });
  afterAll(async () => solo.close());

  const role = async (email: string) =>
    (await sql<{ role: string }>`select role from users where email = ${email}`.execute(solo.owner)).rows[0]!.role;

  it('is never lowered by a group: the role is kept, the event written and a warning logged', async () => {
    const marcus = await insertUser(solo.owner, { email: 'marcus@hale.example', role: 'superadmin' });
    await sql`insert into user_totp (user_id, secret, confirmed_at) values (${marcus}, ${SECRET}, now())`.execute(
      solo.owner,
    );
    const user = { sub: 'marcus-1', email: 'marcus@hale.example', email_verified: true, groups: ['kinship-members'] };
    soloLog = '';
    await ssoRoundTrip(solo.app, soloProvider, user); // the first link: the last SuperAdmin rule comes before the hold
    await ssoRoundTrip(solo.app, soloProvider, user); // and every sign-in after
    expect(await role('marcus@hale.example')).toBe('superadmin');
    const kinds = await sql<{ kind: string }>`select kind from account_events where user_id = ${marcus}
                                              order by created_at`.execute(solo.owner);
    expect(kinds.rows.map((r) => r.kind)).toEqual([
      'identity_linked',
      'role_kept_last_superadmin',
      'role_kept_last_superadmin',
    ]);
    expect(soloLog).toContain('the role was kept higher than the groups give');
    expect(soloLog).toContain('"role":"superadmin"');
    expect(soloLog).toContain('"groupRole":"member"');
  });

  it('of two lowered at the same moment, exactly one is lowered and the other kept', async () => {
    const ines = await insertUser(solo.owner, { email: 'ines@hale.example', role: 'superadmin' });
    await sql`insert into user_totp (user_id, secret, confirmed_at) values (${ines}, ${SECRET}, now())`.execute(
      solo.owner,
    );
    const inesUser = {
      sub: 'ines-1',
      email: 'ines@hale.example',
      email_verified: true,
      groups: ['kinship-superadmins'],
    };
    await ssoRoundTrip(solo.app, soloProvider, inesUser);
    // Two SuperAdmins, both linked. Both lose the group at once.
    await Promise.all([
      ssoRoundTrip(solo.app, soloProvider, {
        sub: 'marcus-1',
        email: 'marcus@hale.example',
        groups: ['kinship-members'],
      }),
      ssoRoundTrip(solo.app, soloProvider, { ...inesUser, groups: ['kinship-family-admins'] }),
    ]);
    const roles = [await role('marcus@hale.example'), await role('ines@hale.example')].sort();
    expect(roles.filter((r) => r === 'superadmin')).toHaveLength(1);
    expect(roles.some((r) => r === 'member' || r === 'familyadmin')).toBe(true);
  });

  it('two accounts made SuperAdmin by the group at the same moment are both SuperAdmins', async () => {
    const ids = await Promise.all(
      ['sam@hale.example', 'tess@hale.example'].map(async (email) => {
        const id = await insertUser(solo.owner, { email, role: 'member' });
        await sql`insert into user_totp (user_id, secret, confirmed_at) values (${id}, ${SECRET}, now())`.execute(
          solo.owner,
        );
        return id;
      }),
    );
    await Promise.all(
      ['sam', 'tess'].map((name) =>
        ssoRoundTrip(solo.app, soloProvider, {
          sub: `${name}-1`,
          email: `${name}@hale.example`,
          email_verified: true,
          groups: ['kinship-superadmins'],
        }),
      ),
    );
    const rows = await sql<{ role: string }>`select role from users where id = any(${ids}::uuid[])`.execute(solo.owner);
    expect(rows.rows.map((r) => r.role)).toEqual(['superadmin', 'superadmin']);
  });
});
