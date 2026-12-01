// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who a sign-in through the provider is (step 56a, ADR 0044), in this order: a known identity (issuer and subject), an open
// invitation (started from /invite), a local account with the same VERIFIED email (with its safeguards), and otherwise a
// refusal while group mapping is off. Each link is written to account_events.
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/tokens.js';
import { cookieHeader, createTestApp, CSRF, insertUser, sessionCookie } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { createMockProvider, ISSUER, mockOidcService, ssoRoundTrip } from './helpers/mock-oidc.js';
import type { MockProvider, ProviderUser } from './helpers/mock-oidc.js';

let provider: MockProvider;
let t: TestApp;
let admin: string;

beforeAll(async () => {
  provider = await createMockProvider();
  t = await createTestApp({ oidc: mockOidcService(provider) });
  admin = await insertUser(t.owner, { email: 'admin@hale.example', role: 'superadmin' });
  await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(t.owner);
});
afterAll(async () => t.close());

beforeEach(async () => {
  await sql`delete from user_identities`.execute(t.owner);
  await sql`delete from account_events`.execute(t.owner);
  await sql`delete from users where id <> ${admin}`.execute(t.owner);
  await sql`delete from account_links`.execute(t.owner);
  await sql`delete from people`.execute(t.owner);
});

const signIn = (user: ProviderUser, options: { invite?: string } = {}) =>
  ssoRoundTrip(t.app, provider, user, options).then((r) => r.callback!);
const refusal = (response: Awaited<ReturnType<typeof signIn>>) =>
  new URLSearchParams(String(response.headers['location']).split('?')[1] ?? '').get('sso_error');
const events = async () =>
  (
    await sql<{ kind: string; detail: string | null; issuer: string | null }>`
      select kind, detail, issuer from account_events order by created_at, id`.execute(t.owner)
  ).rows;

async function invitation(token: string, fields: { email?: string; role?: string; personId?: string } = {}) {
  await sql`insert into account_links (kind, token_hash, expires_at, email, role, person_id, created_by)
            values ('invite', ${hashToken(token)}, now() + interval '1 day', ${fields.email ?? 'ines@hale.example'},
                    ${fields.role ?? 'member'}, ${fields.personId ?? null}, ${admin})`.execute(t.owner);
}

describe('a local account with the same email', () => {
  it('is linked when the email is verified (case ignored), keeps its role and password, and the link is recorded', async () => {
    const id = await insertUser(t.owner, { email: 'priya@hale.example', role: 'familyadmin' });
    const response = await signIn({ sub: 'p-1', email: 'Priya@Hale.Example', email_verified: true });
    expect(response.headers['location']).toBe('/');
    const me = await t.app.inject({ url: '/api/auth/me', headers: { cookie: cookieHeader(response) } });
    expect(me.json()).toMatchObject({ user: { id, role: 'familyadmin' } });
    const row = await sql<{ issuer: string; subject: string; has_password: boolean }>`
      select i.issuer, i.subject, u.password_hash is not null as has_password
        from user_identities i join users u on u.id = i.user_id`.execute(t.owner);
    expect(row.rows).toEqual([{ issuer: ISSUER, subject: 'p-1', has_password: true }]);
    expect(await events()).toEqual([{ kind: 'identity_linked', detail: 'email', issuer: ISSUER }]);
    // The next sign-in finds the identity, even when the provider's email changed since.
    const again = await signIn({ sub: 'p-1', email: 'priya.new@hale.example', email_verified: true });
    expect(sessionCookie(again)).toBeDefined();
    expect(await events()).toHaveLength(1);
  });

  it('is never linked when the email is not verified (missing, false or the text "true")', async () => {
    await insertUser(t.owner, { email: 'priya@hale.example' });
    for (const verified of [undefined, false, 'true']) {
      const response = await signIn({ sub: 'p-2', email: 'priya@hale.example', email_verified: verified });
      expect(refusal(response), String(verified)).toBe('email_not_verified');
      expect(sessionCookie(response)).toBeUndefined();
    }
    expect((await sql`select 1 from user_identities`.execute(t.owner)).rows).toEqual([]);
  });

  it('is never linked when disabled, or when it has an identity of this issuer already', async () => {
    const disabled = await insertUser(t.owner, { email: 'leo@hale.example' });
    await sql`update users set disabled_at = now() where id = ${disabled}`.execute(t.owner);
    expect(refusal(await signIn({ sub: 'l-1', email: 'leo@hale.example', email_verified: true }))).toBe('not_allowed');

    const taken = await insertUser(t.owner, { email: 'elena@hale.example' });
    await sql`insert into user_identities (user_id, issuer, subject) values (${taken}, ${ISSUER}, 'e-old')`.execute(
      t.owner,
    );
    expect(refusal(await signIn({ sub: 'e-new', email: 'elena@hale.example', email_verified: true }))).toBe(
      'not_allowed',
    );
  });

  it('is linked when its only identity is of ANOTHER issuer (a changed provider relinks by verified email)', async () => {
    const id = await insertUser(t.owner, { email: 'daniel@hale.example' });
    await sql`insert into user_identities (user_id, issuer, subject)
              values (${id}, 'https://old-provider.test', 'd-old')`.execute(t.owner);
    const response = await signIn({ sub: 'd-new', email: 'daniel@hale.example', email_verified: true });
    expect(sessionCookie(response)).toBeDefined();
    const rows = await sql<{
      issuer: string;
    }>`select issuer from user_identities where user_id = ${id} order by issuer`.execute(t.owner);
    expect(rows.rows.map((r) => r.issuer)).toEqual([ISSUER, 'https://old-provider.test']);
  });

  it('a disabled account with an identity is refused too', async () => {
    const id = await insertUser(t.owner, { email: 'nora@hale.example' });
    await signIn({ sub: 'n-1', email: 'nora@hale.example', email_verified: true });
    await sql`update users set disabled_at = now() where id = ${id}`.execute(t.owner);
    expect(refusal(await signIn({ sub: 'n-1', email: 'nora@hale.example', email_verified: true }))).toBe('not_allowed');
  });
});

describe('nobody matches', () => {
  it('is refused while group mapping is off, and no account is made', async () => {
    const response = await signIn({ sub: 'x-1', email: 'stranger@hale.example', email_verified: true });
    expect(refusal(response)).toBe('no_account');
    expect((await sql`select count(*)::integer as n from users`.execute(t.owner)).rows).toEqual([{ n: 1 }]);
  });
});

describe('an invitation', () => {
  it('makes the account with the INVITED email, role and person; the provider email need not be verified', async () => {
    const person = (
      await sql<{ id: string }>`insert into people (given_name, surname, gender) values ('Ines', 'Hale', 'female')
        returning id`.execute(t.owner)
    ).rows[0]!.id;
    await invitation('invite-matching-0001', { role: 'familyadmin', personId: person });
    const response = await signIn(
      { sub: 'i-1', email: 'ines.personal@other.example', email_verified: false },
      { invite: 'invite-matching-0001' },
    );
    expect(response.headers['location']).toBe('/');
    const me = await t.app.inject({ url: '/api/auth/me', headers: { cookie: cookieHeader(response) } });
    expect(me.json()).toMatchObject({
      user: { email: 'ines@hale.example', role: 'familyadmin', personId: person, displayName: 'Ines Hale' },
    });
    const made = await sql<{ has_password: boolean; accepted: boolean }>`
      select u.password_hash is not null as has_password,
             (select accepted_at is not null and accepted_user_id = u.id from account_links) as accepted
        from users u where u.email = 'ines@hale.example'`.execute(t.owner);
    expect(made.rows).toEqual([{ has_password: false, accepted: true }]);
    expect(await events()).toEqual([{ kind: 'identity_linked', detail: 'invitation', issuer: ISSUER }]);
  });

  it('is checked at the start (404 for a bad token), works once, and is refused for someone who already has an account', async () => {
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/auth/oidc/start',
      payload: { invite: 'no-such-invitation' },
      headers: CSRF,
    });
    expect(bad.statusCode).toBe(404);
    expect(bad.json()).toEqual({ error: 'invalid_link' });

    await invitation('invite-matching-0002');
    // Two sign-ins started from the same invitation: the first uses it, the second finds it gone.
    const first = await t.app.inject({
      method: 'POST',
      url: '/api/auth/oidc/start',
      payload: { invite: 'invite-matching-0002' },
      headers: CSRF,
    });
    const second = await t.app.inject({
      method: 'POST',
      url: '/api/auth/oidc/start',
      payload: { invite: 'invite-matching-0002' },
      headers: CSRF,
    });
    const back = (r: typeof first, sub: string) =>
      t.app.inject({
        url: provider.authorize((r.json() as { url: string }).url, { sub, email: 'x@hale.example' }),
        headers: { cookie: `kinship_oidc=${r.cookies.find((c) => c.name === 'kinship_oidc')!.value}` },
      });
    expect(sessionCookie(await back(first, 'i-2'))).toBeDefined();
    expect(refusal(await back(second, 'i-3'))).toBe('invalid_invitation');

    await invitation('invite-matching-0003', { email: 'other@hale.example' });
    const used = await signIn({ sub: 'i-2', email: 'x@hale.example' }, { invite: 'invite-matching-0003' });
    expect(refusal(used)).toBe('identity_in_use');
    // Nothing changed: the invitation is still open.
    const open = await sql<{ open: boolean }>`select accepted_at is null as open from account_links
      where token_hash = ${hashToken('invite-matching-0003')}`.execute(t.owner);
    expect(open.rows).toEqual([{ open: true }]);
  });

  it('whose email was taken meanwhile is refused and stays unused', async () => {
    await invitation('invite-matching-0004', { email: 'taken@hale.example' });
    await insertUser(t.owner, { email: 'taken@hale.example' });
    const response = await signIn({ sub: 'i-4', email: 'i4@hale.example' }, { invite: 'invite-matching-0004' });
    expect(refusal(response)).toBe('invalid_invitation');
    const open = await sql<{ open: boolean }>`select accepted_at is null as open from account_links
      where token_hash = ${hashToken('invite-matching-0004')}`.execute(t.owner);
    expect(open.rows).toEqual([{ open: true }]);
  });
});
