// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Admin → Sign-in & SSO (step 56c, ADR 0044): GET /api/admin/sso (SuperAdmin only, never cached, never the client secret; with
// SSO off, the settings that are in .env anyway), POST /api/admin/sso/test-discovery (a fresh fetch: the issuer matched
// exactly, a trailing slash included, groups advertised, and an error cleaned of every secret; rate limited), the Deployment
// page's SSO card, and the invitation email's wording while SSO is on (chosen when the message is queued).
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeploymentStatus, SsoAdminStatus, SsoDiscoveryReport } from '@kinship/shared';
import { invitation } from '../src/mail/templates/invitation.js';
import { render } from '../src/mail/render.js';
import { createTestApp, CSRF, insertUser } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import {
  CLIENT_SECRET,
  createMockProvider,
  ISSUER,
  MAPPING,
  mockOidcService,
  oidcConfig,
  oidcSessionCookie,
  PROVIDER_NAME,
  ssoRoundTrip,
} from './helpers/mock-oidc.js';
import type { MockProvider } from './helpers/mock-oidc.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

const status = async (t: TestApp, cookie: string) => {
  const response = await t.app.inject({ url: '/api/admin/sso', headers: { cookie } });
  return response;
};
const testDiscovery = (t: TestApp, cookie: string) =>
  t.app.inject({ method: 'POST', url: '/api/admin/sso/test-discovery', payload: {}, headers: { ...CSRF, cookie } });

describe('with single sign-on on', () => {
  let provider: MockProvider;
  let t: TestApp;
  let sa: string;
  let marcus: string;

  beforeAll(async () => {
    provider = await createMockProvider();
    t = await createTestApp({
      oidc: mockOidcService(provider, { config: MAPPING }),
      ssoAdmin: { config: { enabled: false }, secrets: [CLIENT_SECRET] },
    });
    marcus = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
    await sql`insert into user_totp (user_id, secret, confirmed_at) values (${marcus}, ${SECRET}, now())`.execute(
      t.owner,
    );
    sa = await oidcSessionCookie(t.owner, marcus);
  });
  afterAll(async () => t.close());

  it('shows the settings and your break glass, never the client secret, never cached', async () => {
    const response = await status(t, sa);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      enabled: true,
      issuer: ISSUER,
      providerName: PROVIDER_NAME,
      redirectUri: 'http://localhost:8080/api/auth/oidc/callback',
      clientIdSet: true,
      clientSecretSet: true,
      scopes: ['openid', 'profile', 'email', 'groups'],
      groupsClaim: 'groups',
      groups: MAPPING.groups!,
      mapping: true,
      you: { hasLocalPassword: true, hasAuthenticator: true },
    } satisfies SsoAdminStatus);
    expect(response.body).not.toContain(CLIENT_SECRET);
  });

  it('says when your own break glass is not ready', async () => {
    const ines = await insertUser(t.owner, { email: 'ines@hale.example', role: 'superadmin' });
    await sql`update users set password_hash = null where id = ${ines}`.execute(t.owner);
    const cookie = await oidcSessionCookie(t.owner, ines);
    expect((await status(t, cookie)).json()).toMatchObject({
      you: { hasLocalPassword: false, hasAuthenticator: false },
    });
  });

  it('is for SuperAdmins only: 403 for a Family Admin and a Member, 401 signed out', async () => {
    for (const role of ['familyadmin', 'member']) {
      const id = await insertUser(t.owner, { email: `${role}@hale.example`, role });
      const cookie = await oidcSessionCookie(t.owner, id);
      expect((await status(t, cookie)).statusCode, role).toBe(403);
      expect((await testDiscovery(t, cookie)).statusCode, role).toBe(403);
    }
    expect((await t.app.inject({ url: '/api/admin/sso' })).statusCode).toBe(401);
  });

  it('Test discovery: the issuer matches and groups are advertised', async () => {
    const response = await testDiscovery(t, sa);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      ok: true,
      issuerMatches: true,
      advertisedIssuer: ISSUER,
      groupsScope: true,
      groupsClaim: true,
    } satisfies SsoDiscoveryReport);
  });

  it('Test discovery: the provider cannot be reached, said in one line', async () => {
    provider.misbehave.discoveryDown = true;
    try {
      const report = (await testDiscovery(t, sa)).json() as SsoDiscoveryReport;
      expect(report.ok).toBe(false);
      if (!report.ok) expect(report.error).toMatch(/^The provider could not be reached \(TypeError: fetch failed\)\.$/);
    } finally {
      delete provider.misbehave.discoveryDown;
    }
  });
});

describe('Test discovery against a provider that answers differently', () => {
  const app = async (issuer: string, fetchFn: typeof fetch, groupsClaim = 'groups') => {
    const provider = await createMockProvider();
    return createTestApp({
      oidc: mockOidcService(provider, { config: { issuer, groupsClaim } }),
      ssoAdmin: { config: { enabled: false }, secrets: [CLIENT_SECRET, 'hale-db-password'], fetch: fetchFn },
    });
  };

  it('a trailing slash the provider does not write is a mismatch, and the advertised issuer is shown', async () => {
    const provider = await createMockProvider();
    const t = await app(`${ISSUER}/`, provider.fetch, 'roles');
    try {
      const id = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const report = (await testDiscovery(t, await oidcSessionCookie(t.owner, id))).json() as SsoDiscoveryReport;
      expect(report).toEqual({
        ok: true,
        issuerMatches: false,
        advertisedIssuer: ISSUER,
        groupsScope: true,
        groupsClaim: false,
      });
    } finally {
      await t.close();
    }
  });

  it('an error text is cleaned of every secret, and an HTTP error or a body that is not JSON is named', async () => {
    const answers: (() => Promise<Response>)[] = [
      () => Promise.reject(new Error(`connect refused, client ${CLIENT_SECRET} via hale-db-password`)),
      () => Promise.resolve(new Response('nope', { status: 503 })),
      () => Promise.resolve(new Response('<html>', { status: 200 })),
    ];
    let next = 0;
    const t = await app(ISSUER, () => answers[next++]!());
    try {
      const id = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const cookie = await oidcSessionCookie(t.owner, id);
      const errors: string[] = [];
      for (let i = 0; i < answers.length; i += 1) {
        const response = await testDiscovery(t, cookie);
        expect(response.body).not.toContain(CLIENT_SECRET);
        expect(response.body).not.toContain('hale-db-password');
        errors.push((response.json() as { error: string }).error);
      }
      expect(errors).toEqual([
        'The provider could not be reached (Error: connect refused, client [redacted] via [redacted]).',
        'The provider answered HTTP 503.',
        'The discovery document is not JSON.',
      ]);
    } finally {
      await t.close();
    }
  });

  it('is rate limited per address', async () => {
    const provider = await createMockProvider();
    const t = await createTestApp({
      oidc: mockOidcService(provider),
      loginRequestsPerMinute: 3,
    });
    try {
      const id = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const cookie = await oidcSessionCookie(t.owner, id);
      const codes: number[] = [];
      for (let i = 0; i < 4; i += 1) codes.push((await testDiscovery(t, cookie)).statusCode);
      expect(codes).toEqual([200, 200, 200, 429]);
    } finally {
      await t.close();
    }
  });
});

describe('with single sign-on off', () => {
  it('shows the settings that are in .env anyway; Test discovery uses that issuer, or says there is none', async () => {
    const provider = await createMockProvider();
    const present = {
      issuer: ISSUER,
      clientIdSet: true,
      clientSecretSet: false,
      providerName: 'Hale Sign-in',
      groupsClaim: 'groups',
      groups: { superadmin: ['kinship-superadmins'], familyadmin: [], member: [], user: [] },
    };
    const t = await createTestApp({
      ssoAdmin: { config: { enabled: false, present }, secrets: [], fetch: provider.fetch },
    });
    const none = await createTestApp();
    try {
      const id = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const cookie = await oidcSessionCookie(t.owner, id);
      expect((await status(t, cookie)).json()).toEqual({
        enabled: false,
        issuer: ISSUER,
        providerName: 'Hale Sign-in',
        redirectUri: 'http://localhost:8080/api/auth/oidc/callback',
        clientIdSet: true,
        clientSecretSet: false,
        scopes: null,
        groupsClaim: 'groups',
        groups: present.groups,
        mapping: true,
        you: { hasLocalPassword: true, hasAuthenticator: false },
      });
      expect((await testDiscovery(t, cookie)).json()).toMatchObject({ ok: true, issuerMatches: true });

      const other = await insertUser(none.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const otherCookie = await oidcSessionCookie(none.owner, other);
      expect((await status(none, otherCookie)).json()).toMatchObject({
        enabled: false,
        issuer: null,
        providerName: null,
        mapping: false,
      });
      const missing = await testDiscovery(none, otherCookie);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: 'sso_not_configured' });
    } finally {
      await t.close();
      await none.close();
    }
  });
});

describe('the Deployment page', () => {
  it('has an SSO card: on, the issuer host, the redirect URI and how the last discovery went; off without SSO', async () => {
    const provider = await createMockProvider();
    const t = await createTestApp({ oidc: mockOidcService(provider, { config: { issuer: ISSUER } }) });
    const off = await createTestApp();
    try {
      const id = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const cookie = await oidcSessionCookie(t.owner, id);
      const read = async (app: TestApp, c: string) =>
        ((await app.app.inject({ url: '/api/admin/deployment', headers: { cookie: c } })).json() as DeploymentStatus)
          .sso;
      expect(await read(t, cookie)).toEqual({
        enabled: true,
        issuerHost: 'oidc.test',
        redirectUri: 'http://localhost:8080/api/auth/oidc/callback',
        discovery: 'unknown',
        discoveryAt: null,
      });
      // A sign-in runs discovery.
      await ssoRoundTrip(t.app, provider, { sub: 'x-1', email: 'nobody@hale.example', email_verified: true });
      const after = await read(t, cookie);
      expect(after.discovery).toBe('ok');
      expect(after.discoveryAt).not.toBeNull();
      const offId = await insertUser(off.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      expect(await read(off, await oidcSessionCookie(off.owner, offId))).toMatchObject({
        enabled: false,
        issuerHost: null,
        discovery: 'unknown',
      });
    } finally {
      await t.close();
      await off.close();
    }
  });
});

describe('the invitation email while single sign-on is on', () => {
  it('says to continue with the provider and set no KinShip password; without it, nothing changes', () => {
    const sample = invitation.sample('https://tree.hale.example');
    const sso = render(invitation, { ...sample, provider: 'Hale Sign-in' }, {}, 'https://tree.hale.example');
    expect(sso.text).toContain(
      'You sign in with Hale Sign-in. Open the invitation, choose “Continue with Hale Sign-in” and sign in there. You do not set a KinShip password.',
    );
    for (const params of [sample, { ...sample, provider: null }]) {
      const plain = render(invitation, params, {}, 'https://tree.hale.example');
      expect(plain.text).not.toContain('Continue with');
    }
  });

  it('is chosen when the message is queued: the rendered message in the outbox has it', async () => {
    const { createMailService } = await import('../src/mail/outbox.js');
    const { memoryTransport } = await import('./helpers/fake-mail.js');
    const { MAIL_ON, PUBLIC_URL } = await import('./helpers/flows.js');
    const provider = await createMockProvider();
    const holder: { t?: TestApp } = {};
    const mail = createMailService({
      config: MAIL_ON,
      ownerDb: () => holder.t!.owner,
      transport: memoryTransport(),
      log: () => undefined,
    });
    const t = await createTestApp({
      oidc: mockOidcService(provider, { config: oidcConfig({ providerName: 'Hale Sign-in' }) }),
      mail,
      publicUrl: PUBLIC_URL,
    });
    holder.t = t;
    try {
      const id = await insertUser(t.owner, { email: 'marcus@hale.example', role: 'superadmin' });
      const cookie = await oidcSessionCookie(t.owner, id);
      // Held in the outbox: a message that went out keeps no body (migration 0026), and the sender may be quicker than this test.
      mail.pause();
      const sent = await t.app.inject({
        method: 'POST',
        url: '/api/admin/invitations',
        payload: { email: 'nina@hale.example', role: 'user', sendEmail: true },
        headers: { ...CSRF, cookie },
      });
      expect(sent.statusCode).toBe(201);
      // The outbox keeps the rendered message (migration 0026): the SSO line is in it from the moment it is queued.
      const row = await sql<{ body_text: string }>`
        select body_text from mail_outbox where template = 'invitation'`.execute(t.owner);
      expect(row.rows[0]?.body_text).toContain('choose “Continue with Hale Sign-in”');
    } finally {
      await t.close();
    }
  });
});
