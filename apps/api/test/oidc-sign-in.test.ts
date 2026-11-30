// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Signing in through an OpenID Connect provider (step 56a, ADR 0044), against the in-process mock provider: the round trip,
// the checks openid-client makes on the provider's answer (each misbehaviour is refused), the flow cookie, where the browser
// goes afterwards, the 24-hour session on the database clock, and the log (no code, state or token in it).
import { PassThrough } from 'node:stream';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cookieHeader, createTestApp, CSRF, insertUser, sessionCookie } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { createMockProvider, ISSUER, mockOidcService, ssoRoundTrip } from './helpers/mock-oidc.js';
import type { MockProvider, ProviderUser } from './helpers/mock-oidc.js';

const MARCUS: ProviderUser = {
  sub: 'hale-0001',
  email: 'marcus@hale.example',
  email_verified: true,
  name: 'Marcus Hale',
};

let provider: MockProvider;
let t: TestApp;
let logged = '';

beforeAll(async () => {
  provider = await createMockProvider();
  const stream = new PassThrough();
  stream.on('data', (chunk: Buffer) => (logged += chunk.toString('utf8')));
  t = await createTestApp({ oidc: mockOidcService(provider), logLevel: 'info', logStream: stream });
  await insertUser(t.owner, { email: 'marcus@hale.example', displayName: 'Marcus Hale', role: 'member' });
});
afterAll(async () => t.close());

const resetMisbehaviour = () => {
  for (const key of Object.keys(provider.misbehave)) delete provider.misbehave[key as keyof typeof provider.misbehave];
};

describe('POST /api/auth/oidc/start', () => {
  it('answers the provider address (PKCE S256, state, nonce, the redirect URI from PUBLIC_URL) and sets the flow cookie', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/auth/oidc/start',
      payload: { returnTo: '/people' },
      headers: { ...CSRF, host: 'attacker.example' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const url = new URL((response.json() as { url: string }).url);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    const p = url.searchParams;
    expect(p.get('response_type')).toBe('code');
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.get('state')).toBeTruthy();
    expect(p.get('nonce')).toBeTruthy();
    expect(p.get('scope')).toBe('openid profile email groups');
    // Never the Host header: always PUBLIC_URL.
    expect(p.get('redirect_uri')).toBe('http://localhost:8080/api/auth/oidc/callback');
    // Nothing of the return path or an invitation in the provider's address.
    expect(url.href).not.toContain('people');
    const flow = response.cookies.find((c) => c.name === 'kinship_oidc');
    expect(flow).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/api/auth/oidc', maxAge: 600 });
    expect(flow?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('needs the request header and a matching Origin, like every POST', async () => {
    const bare = await t.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {} });
    expect(bare.statusCode).toBe(403);
    const foreign = await t.app.inject({
      method: 'POST',
      url: '/api/auth/oidc/start',
      payload: {},
      headers: { ...CSRF, origin: 'https://evil.example' },
    });
    expect(foreign.statusCode).toBe(403);
  });

  it('is 404 sso_off while single sign-on is off', async () => {
    const off = await createTestApp();
    try {
      const response = await off.app.inject({
        method: 'POST',
        url: '/api/auth/oidc/start',
        payload: {},
        headers: CSRF,
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'sso_off' });
    } finally {
      await off.close();
    }
  });

  it('is 503 sso_unavailable when the provider cannot be reached, and works once it can', async () => {
    const down = await createMockProvider();
    down.misbehave.discoveryDown = true;
    let now = Date.UTC(2026, 10, 30, 12);
    const app = await createTestApp({ oidc: mockOidcService(down, { now: () => now }) });
    try {
      const first = await app.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {}, headers: CSRF });
      expect(first.statusCode).toBe(503);
      expect(first.json()).toEqual({ error: 'sso_unavailable' });
      down.misbehave.discoveryDown = false;
      // The failure is remembered for a minute, then discovery is tried again.
      expect(
        (await app.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {}, headers: CSRF })).statusCode,
      ).toBe(503);
      now += 61_000;
      expect(
        (await app.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {}, headers: CSRF })).statusCode,
      ).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('the round trip', () => {
  it('signs in a local account with the same verified email, as a full session, and goes back to the page asked for', async () => {
    const { callback } = await ssoRoundTrip(t.app, provider, MARCUS, { returnTo: '/people?view=list' });
    expect(callback?.statusCode).toBe(303);
    expect(callback?.headers['location']).toBe('/people?view=list');
    expect(callback?.headers['cache-control']).toBe('no-store');
    // The flow cookie is cleared, and the session cookie set.
    expect(callback?.cookies.find((c) => c.name === 'kinship_oidc')?.value).toBe('');
    const cookie = sessionCookie(callback!);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });
    const me = await t.app.inject({ url: '/api/auth/me', headers: { cookie: cookieHeader(callback!) } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ user: { email: 'marcus@hale.example', role: 'member' } });
    const session = await sql<{ stage: string; auth_method: string; capped: boolean }>`
      select stage, auth_method, absolute_expires_at = created_at + interval '24 hours' as capped
        from sessions where token_hash = encode(sha256(convert_to(${cookie!.value}, 'UTF8')), 'hex')`.execute(t.owner);
    expect(session.rows).toEqual([{ stage: 'full', auth_method: 'oidc', capped: true }]);
  });

  it('a return path that leaves the site, or points at the api, becomes "/"', async () => {
    for (const bad of ['https://evil.example/', '//evil.example', '/\\evil', '/api/auth/me', 'people', '/login?x=1']) {
      const { callback } = await ssoRoundTrip(t.app, provider, MARCUS, { returnTo: bad });
      expect(callback?.headers['location'], bad).toBe('/');
    }
  });

  it('refuses every answer openid-client must refuse, and clears the flow cookie each time', async () => {
    const cases: Array<[keyof MockProvider['misbehave'], string]> = [
      ['wrongIssuer', 'sso_failed'],
      ['wrongAudience', 'sso_failed'],
      ['wrongNonce', 'sso_failed'],
      ['expired', 'sso_failed'],
      ['unsigned', 'sso_failed'],
    ];
    try {
      for (const [misbehaviour, code] of cases) {
        resetMisbehaviour();
        provider.misbehave[misbehaviour] = true as never;
        const { callback } = await ssoRoundTrip(t.app, provider, MARCUS);
        expect(callback?.statusCode, misbehaviour).toBe(303);
        expect(callback?.headers['location'], misbehaviour).toBe(`/login?sso_error=${code}`);
        expect(sessionCookie(callback!), misbehaviour).toBeUndefined();
        expect(callback?.cookies.find((c) => c.name === 'kinship_oidc')?.value, misbehaviour).toBe('');
      }
      resetMisbehaviour();
      provider.misbehave.authorizationError = 'access_denied';
      const { callback } = await ssoRoundTrip(t.app, provider, MARCUS);
      expect(callback?.headers['location']).toBe('/login?sso_error=sso_cancelled');
    } finally {
      resetMisbehaviour();
    }
  });

  it("refuses a callback without the flow cookie, with another browser's state, or used twice", async () => {
    const start = await t.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {}, headers: CSRF });
    const back = provider.authorize((start.json() as { url: string }).url, MARCUS);
    const noCookie = await t.app.inject({ url: back });
    expect(noCookie.headers['location']).toBe('/login?sso_error=sso_expired');

    const mine = await t.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {}, headers: CSRF });
    const theirs = await t.app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: {}, headers: CSRF });
    const theirBack = provider.authorize((theirs.json() as { url: string }).url, MARCUS);
    const myCookie = `kinship_oidc=${mine.cookies.find((c) => c.name === 'kinship_oidc')!.value}`;
    const crossed = await t.app.inject({ url: theirBack, headers: { cookie: myCookie } });
    expect(crossed.headers['location']).toBe('/login?sso_error=sso_failed');
    // The flow was used (and refused): the same cookie does not work a second time, even with its own answer.
    const myBack = provider.authorize((mine.json() as { url: string }).url, MARCUS);
    const again = await t.app.inject({ url: myBack, headers: { cookie: myCookie } });
    expect(again.headers['location']).toBe('/login?sso_error=sso_expired');
  });

  it('logs no code, state, nonce or token, only the redacted query', async () => {
    logged = '';
    const { start, callback } = await ssoRoundTrip(t.app, provider, MARCUS);
    expect(callback?.statusCode).toBe(303);
    const url = new URL((start.json() as { url: string }).url);
    const state = url.searchParams.get('state')!;
    const nonce = url.searchParams.get('nonce')!;
    const flowCookie = start.cookies.find((c) => c.name === 'kinship_oidc')!.value;
    const sessionToken = sessionCookie(callback!)!.value;
    expect(logged).toContain('/api/auth/oidc/callback?code=[redacted]&state=[redacted]');
    for (const secret of [state, nonce, flowCookie, sessionToken]) expect(logged).not.toContain(secret);
    expect(logged).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/); // no JWT
  });
});
