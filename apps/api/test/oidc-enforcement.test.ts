// SPDX-License-Identifier: AGPL-3.0-or-later
//
// While single sign-on is on, local sign-in is off for every role, SuperAdmin included (step 56a, ADR 0044): every route that
// signs in with, or makes, a local password is refused on the server, and accepted again once SSO is off. Sessions follow the
// switch at startup. The first-run wizard still makes the first SuperAdmin with a password, but starts no session.
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLimiters } from '../src/app.js';
import { endSessionsExcept } from '../src/auth/sso-store.js';
import { hashToken } from '../src/auth/tokens.js';
import { ACCOUNTS } from './helpers/family.js';
import { PASSWORD, cookieHeader, createTestApp, login, post, sessionCookie } from './helpers/app.js';
import { flowSetup, outbox } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';
import { createMockProvider, mockOidcService, PROVIDER_NAME, ssoRoundTrip } from './helpers/mock-oidc.js';
import type { MockProvider } from './helpers/mock-oidc.js';

let provider: MockProvider;
let s: FlowSetup;
const limiters = createLimiters();

beforeAll(async () => {
  provider = await createMockProvider();
  s = await flowSetup({ app: { oidc: mockOidcService(provider), limiters } });
}, 90_000);
afterAll(() => s.close());

async function openLink(kind: 'invite' | 'reset', token: string, userId?: string) {
  if (kind === 'invite') {
    await sql`insert into account_links (kind, token_hash, expires_at, email, role, created_by)
              values ('invite', ${hashToken(token)}, now() + interval '1 day', 'ines@hale.example', 'member',
                      ${s.family.account.superadmin.id})`.execute(s.t.owner);
  } else {
    await sql`insert into account_links (kind, token_hash, expires_at, user_id, created_by)
              values ('reset', ${hashToken(token)}, now() + interval '1 day', ${userId!},
                      ${s.family.account.superadmin.id})`.execute(s.t.owner);
  }
}

describe('local sign-in while single sign-on is on', () => {
  it('POST /api/auth/login is 403 local_sign_in_disabled for every role, right password or not, and counts no failure', async () => {
    for (const key of ACCOUNTS) {
      for (const password of [PASSWORD, 'wrong password']) {
        const response = await post(s.t.app, '/api/auth/login', { email: s.family.account[key].email, password });
        expect(response.statusCode, key).toBe(403);
        expect(response.json()).toEqual({ error: 'local_sign_in_disabled' });
        expect(sessionCookie(response)).toBeUndefined();
      }
    }
    // Refused before the limiters: nothing was counted against any address or account.
    expect(limiters.loginIp.retryAfterMs('127.0.0.1')).toBe(0);
  });

  it('an invitation or a set-password link cannot set a password (403), and the link stays open', async () => {
    await openLink('invite', 'invite-token-enforcement-0001');
    await openLink('reset', 'reset-token-enforcement-0001', s.family.account.user.id);
    for (const token of ['invite-token-enforcement-0001', 'reset-token-enforcement-0001']) {
      const response = await post(s.t.app, '/api/links/accept', {
        token,
        password: 'a new password here',
        displayName: 'Ines',
      });
      expect(response.statusCode, token).toBe(403);
      expect(response.json()).toEqual({ error: 'local_sign_in_disabled' });
      // Lookup still answers, so the invitation page can offer "Continue with <provider>".
      expect((await post(s.t.app, '/api/links/lookup', { token })).statusCode).toBe(200);
    }
  });

  it('"Forgot password?" is 403 and queues nothing', async () => {
    const before = (await outbox(s.t)).length;
    const response = await post(s.t.app, '/api/auth/reset-request', { email: s.family.account.member.email });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'local_sign_in_disabled' });
    expect(await outbox(s.t)).toHaveLength(before);
  });

  it('an admin cannot make, renew or resend a set-password link (403, nothing changes); invitations still work', async () => {
    const made = await s.as('superadmin', 'POST', `/api/admin/accounts/${s.family.account.user.id}/set-password-link`);
    expect(made).toMatchObject({ status: 403, body: { error: 'local_sign_in_disabled' } });
    await openLink('reset', 'reset-token-enforcement-0002', s.family.account.member.id);
    const id = (
      await sql<{
        id: string;
      }>`select id from account_links where token_hash = ${hashToken('reset-token-enforcement-0002')}`.execute(
        s.t.owner,
      )
    ).rows[0]!.id;
    expect(await s.as('superadmin', 'POST', `/api/admin/links/${id}/regenerate`)).toMatchObject({
      status: 403,
      body: { error: 'local_sign_in_disabled' },
    });
    expect(await s.as('superadmin', 'POST', `/api/admin/links/${id}/resend`)).toMatchObject({
      status: 403,
      body: { error: 'local_sign_in_disabled' },
    });
    // Rolled back: the old token still opens the link.
    expect((await post(s.t.app, '/api/links/lookup', { token: 'reset-token-enforcement-0002' })).statusCode).toBe(200);
    const invited = await s.as('familyadmin', 'POST', '/api/admin/invitations', {
      email: 'nora@hale.example',
      role: 'user',
    });
    expect(invited.status).toBe(201);
  });

  it('Change password is 403 sso_session from an SSO session', async () => {
    const response = await s.as('member', 'POST', '/api/auth/password', {
      currentPassword: PASSWORD,
      newPassword: 'another long passphrase',
    });
    expect(response).toMatchObject({ status: 403, body: { error: 'sso_session' } });
  });

  it('"Secure my account" still signs out and locks, but sends no reset email', async () => {
    const token = 'secure-token-enforcement-0001';
    const userId = s.family.account.familyadmin.id;
    await sql`insert into account_links (kind, token_hash, expires_at, user_id, origin)
              values ('secure', ${hashToken(token)}, now() + interval '1 day', ${userId}, 'email')`.execute(s.t.owner);
    const before = (await outbox(s.t)).length;
    const response = await post(s.t.app, '/api/links/secure', { token });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'secured', emailed: false });
    expect(await outbox(s.t)).toHaveLength(before);
    const row = await sql<{ locked: boolean; sessions: number }>`
      select password_locked_at is not null as locked,
             (select count(*)::integer from sessions where user_id = ${userId}) as sessions
        from users where id = ${userId}`.execute(s.t.owner);
    expect(row.rows[0]).toEqual({ locked: true, sessions: 0 });
    // The lock is on the local password only: the provider still signs the account in.
    const { callback } = await ssoRoundTrip(s.t.app, provider, {
      sub: 'hale-fa-1',
      email: s.family.account.familyadmin.email,
      email_verified: true,
    });
    expect(callback?.headers['location']).toBe('/');
    expect(sessionCookie(callback!)).toBeDefined();
  });

  it('a SuperAdmin signed in through the provider has a full session at once, never asked for a code', async () => {
    const superId = s.family.account.superadmin.id;
    await sql`insert into user_totp (user_id, secret, confirmed_at) values (${superId}, 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', now())
              on conflict (user_id) do nothing`.execute(s.t.owner);
    const { callback } = await ssoRoundTrip(s.t.app, provider, {
      sub: 'hale-sa-1',
      email: s.family.account.superadmin.email,
      email_verified: true,
    });
    const me = await s.t.app.inject({ url: '/api/auth/me', headers: { cookie: cookieHeader(callback!) } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ user: { role: 'superadmin' } });
  });
});

describe('GET /api/auth/options', () => {
  it('names the provider and offers no reset email', async () => {
    const response = await s.t.app.inject({ url: '/api/auth/options' });
    expect(response.json()).toEqual({ resetByEmail: false, sso: { providerName: PROVIDER_NAME } });
  });
});

describe('sessions follow the switch at startup', () => {
  it('SSO on ends every password session (pending ones too); SSO off ends every SSO session', async () => {
    const t = await createTestApp();
    try {
      const userId = (
        await sql<{ id: string }>`insert into users (email, display_name, password_hash, role)
          values ('leo@hale.example', 'Leo Hale', 'x', 'member') returning id`.execute(t.owner)
      ).rows[0]!.id;
      await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at, stage, auth_method) values
        (${userId}, 'p1', now() + interval '1 hour', now() + interval '1 day', 'full', 'password'),
        (${userId}, 'p2', now() + interval '5 minutes', now() + interval '5 minutes', 'totp', 'password'),
        (${userId}, 'o1', now() + interval '1 hour', now() + interval '1 day', 'full', 'oidc')`.execute(t.owner);
      expect(await endSessionsExcept(t.db, 'oidc')).toBe(2);
      expect((await sql`select token_hash from sessions`.execute(t.owner)).rows).toEqual([{ token_hash: 'o1' }]);
      await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at) values
        (${userId}, 'p3', now() + interval '1 hour', now() + interval '1 day')`.execute(t.owner);
      expect(await endSessionsExcept(t.db, 'password')).toBe(1);
      expect((await sql`select token_hash from sessions`.execute(t.owner)).rows).toEqual([{ token_hash: 'p3' }]);
      await expect(endSessionsExcept(t.db, 'saml' as 'oidc')).rejects.toThrow();
    } finally {
      await t.close();
    }
  });
});

describe('the same install with single sign-on off (the break glass)', () => {
  it('signs in with the password again, and the options say so', async () => {
    const off = await flowSetup();
    try {
      const response = await login(off.t.app, off.family.account.superadmin.email);
      expect(response.statusCode).toBe(200);
      expect((await off.t.app.inject({ url: '/api/auth/options' })).json()).toEqual({ resetByEmail: true, sso: null });
      // An SSO start is refused while SSO is off.
      expect((await post(off.t.app, '/api/auth/oidc/start', {})).statusCode).toBe(404);
    } finally {
      await off.close();
    }
  }, 60_000);
});

describe('the first-run wizard while single sign-on is on', () => {
  it('makes the account, the tree and the family in one request, starts no session, and the provider then signs in', async () => {
    const wizardProvider = await createMockProvider();
    const t = await createTestApp({ oidc: mockOidcService(wizardProvider) });
    try {
      const token = 'setup-token-for-the-hale-wizard-0001';
      await sql`insert into setup_token (token_hash) values (${hashToken(token)})`.execute(t.owner);
      const response = await post(t.app, '/api/setup', {
        token,
        email: 'Marcus@Hale.example',
        displayName: 'Marcus Hale',
        password: PASSWORD,
        treeName: 'Hale Family',
        checkUpdates: false,
        family: {
          you: { givenName: 'Marcus', surname: 'Hale', birth: null, gender: 'male' },
          partner: null,
          parents: null,
          children: [],
        },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ signIn: 'sso', providerName: PROVIDER_NAME, email: 'marcus@hale.example' });
      expect(sessionCookie(response)).toBeUndefined();
      const made = await sql<{ role: string; has_password: boolean; people: number; sessions: number; tree: string }>`
        select u.role, u.password_hash is not null as has_password,
               (select count(*)::integer from people) as people, (select count(*)::integer from sessions) as sessions,
               (select name from family_tree) as tree
          from users u`.execute(t.owner);
      expect(made.rows).toEqual([
        { role: 'superadmin', has_password: true, people: 1, sessions: 0, tree: 'Hale Family' },
      ]);

      const { callback } = await ssoRoundTrip(t.app, wizardProvider, {
        sub: 'hale-wizard-1',
        email: 'marcus@hale.example',
        email_verified: true,
      });
      const me = await t.app.inject({ url: '/api/auth/me', headers: { cookie: cookieHeader(callback!) } });
      expect(me.json()).toMatchObject({
        user: { email: 'marcus@hale.example', role: 'superadmin' },
        treeName: 'Hale Family',
      });
    } finally {
      await t.close();
    }
  });
});
