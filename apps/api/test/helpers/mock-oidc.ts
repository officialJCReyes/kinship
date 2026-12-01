// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A small OpenID Connect provider for the tests (step 56, ADR 0044). It never listens on a port: the api's openid-client is
// given this provider's `fetch`, which answers https://oidc.test/... in process. A test "signs in at the provider" with
// authorize(), which reads the address the api sent the browser to and answers like the provider would: a redirect back to
// the callback with a code and the state. Tokens are signed with `jose` (RS256). It can be told to misbehave: a wrong issuer,
// audience or nonce, an expired or unsigned ID token, groups as a list, a string or only in userinfo, or an unreachable
// discovery document.
import { createHash, randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { CryptoKey, JWK } from 'jose';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createOidcService, FlowStore } from '../../src/auth/oidc.js';
import type { EnabledOidc, OidcService } from '../../src/auth/oidc.js';
import { sql } from 'kysely';
import type { UntypedDb } from '../../src/db.js';
import { CSRF, SESSION_COOKIE } from './app.js';

export const ISSUER = 'https://oidc.test';
export const CLIENT_ID = 'kinship-hale';
export const CLIENT_SECRET = 'hale-test-client-secret-0001';
export const PROVIDER_NAME = 'Hale Sign-in';

export function oidcConfig(overrides: Partial<EnabledOidc> = {}): EnabledOidc {
  return {
    enabled: true,
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    providerName: PROVIDER_NAME,
    scopes: ['openid', 'profile', 'email', 'groups'],
    groupsClaim: 'groups',
    groups: { superadmin: [], familyadmin: [], member: [], user: [] },
    mapping: false,
    ...overrides,
  };
}

/** Group mapping as the docs suggest it (step 56b): exact names, a list for Member. */
export const GROUPS: EnabledOidc['groups'] = {
  superadmin: ['kinship-superadmins'],
  familyadmin: ['kinship-family-admins'],
  member: ['kinship-members', 'hale-cousins'],
  user: ['kinship-users'],
};
export const MAPPING: Partial<EnabledOidc> = { groups: GROUPS, mapping: true };

/** A person at the provider. */
export interface ProviderUser {
  sub: string;
  email?: string;
  email_verified?: unknown;
  name?: string;
  groups?: unknown;
  /** Send the groups (and the email) only from userinfo, not in the ID token. */
  claimsOnlyInUserinfo?: boolean;
}

export interface Misbehaviour {
  wrongIssuer?: boolean;
  wrongAudience?: boolean;
  wrongNonce?: boolean;
  expired?: boolean;
  unsigned?: boolean;
  discoveryDown?: boolean;
  /** The provider sends the browser back with ?error=... instead of a code. */
  authorizationError?: string;
}

export interface MockProvider {
  fetch: typeof fetch;
  /** Every URL the api fetched, in order. */
  requests: string[];
  misbehave: Misbehaviour;
  /** Signs `user` in at the provider: the path and query the browser is sent back to (the callback). */
  authorize(authorizationUrl: string, user: ProviderUser): string;
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

export async function createMockProvider(issuer = ISSUER): Promise<MockProvider> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'hale-key-1', alg: 'RS256', use: 'sig' };
  const codes = new Map<
    string,
    { user: ProviderUser; nonce: string; challenge: string; redirectUri: string; clientId: string }
  >();
  const tokens = new Map<string, ProviderUser>();
  const requests: string[] = [];
  const misbehave: Misbehaviour = {};

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const idToken = async (user: ProviderUser, nonce: string, key: CryptoKey) => {
    const claims: Record<string, unknown> = { nonce: misbehave.wrongNonce ? 'not-the-nonce' : nonce };
    if (!user.claimsOnlyInUserinfo) {
      if (user.email !== undefined) claims['email'] = user.email;
      if (user.email_verified !== undefined) claims['email_verified'] = user.email_verified;
      if (user.groups !== undefined) claims['groups'] = user.groups;
    }
    if (user.name !== undefined) claims['name'] = user.name;
    const now = Math.floor(Date.now() / 1000);
    const iat = misbehave.expired ? now - 7200 : now;
    const payload = {
      ...claims,
      iss: misbehave.wrongIssuer ? 'https://other.test' : issuer,
      aud: misbehave.wrongAudience ? 'someone-else' : CLIENT_ID,
      sub: user.sub,
      iat,
      exp: misbehave.expired ? now - 3600 : now + 300,
    };
    if (misbehave.unsigned) return `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify(payload))}.`;
    return new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: jwk.kid! }).sign(key);
  };

  const handle = async (url: URL, init: RequestInit | undefined): Promise<Response> => {
    if (misbehave.discoveryDown && url.pathname.startsWith('/.well-known/')) throw new TypeError('fetch failed');
    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        scopes_supported: ['openid', 'profile', 'email', 'groups'],
        claims_supported: ['sub', 'email', 'email_verified', 'name', 'groups'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      });
    }
    if (url.pathname === '/jwks') return json({ keys: [jwk] });
    if (url.pathname === '/token') {
      const body = new URLSearchParams(String(init?.body ?? ''));
      const auth = new Headers(init?.headers).get('authorization');
      let clientId = body.get('client_id');
      let secret = body.get('client_secret');
      if (auth?.startsWith('Basic ')) {
        const [id, pass] = Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':');
        clientId = decodeURIComponent(id ?? '');
        secret = decodeURIComponent(pass ?? '');
      }
      if (clientId !== CLIENT_ID || secret !== CLIENT_SECRET) return json({ error: 'invalid_client' }, 401);
      const code = codes.get(body.get('code') ?? '');
      codes.delete(body.get('code') ?? '');
      if (!code || code.redirectUri !== body.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
      const verifier = body.get('code_verifier') ?? '';
      if (b64url(createHash('sha256').update(verifier).digest()) !== code.challenge) {
        return json({ error: 'invalid_grant' }, 400);
      }
      const accessToken = randomBytes(16).toString('hex');
      tokens.set(accessToken, code.user);
      return json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 300,
        id_token: await idToken(code.user, code.nonce, privateKey),
      });
    }
    if (url.pathname === '/userinfo') {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const user = tokens.get(auth.replace(/^Bearer /, ''));
      if (!user) return json({ error: 'invalid_token' }, 401);
      const info: Record<string, unknown> = { sub: user.sub };
      if (user.email !== undefined) info['email'] = user.email;
      if (user.email_verified !== undefined) info['email_verified'] = user.email_verified;
      if (user.groups !== undefined) info['groups'] = user.groups;
      if (user.name !== undefined) info['name'] = user.name;
      return json(info);
    }
    return json({ error: 'not_found' }, 404);
  };

  const providerFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.href);
    if (url.origin !== new URL(issuer).origin) throw new TypeError(`the mock provider does not answer ${url.origin}`);
    return handle(url, init);
  }) as typeof fetch;

  return {
    fetch: providerFetch,
    requests,
    misbehave,
    authorize(authorizationUrl, user) {
      const url = new URL(authorizationUrl);
      const p = url.searchParams;
      const back = new URL(p.get('redirect_uri') ?? '');
      if (misbehave.authorizationError) {
        back.searchParams.set('error', misbehave.authorizationError);
        back.searchParams.set('state', p.get('state') ?? '');
        return `${back.pathname}${back.search}`;
      }
      const code = randomBytes(16).toString('hex');
      codes.set(code, {
        user,
        nonce: p.get('nonce') ?? '',
        challenge: p.get('code_challenge') ?? '',
        redirectUri: back.href,
        clientId: p.get('client_id') ?? '',
      });
      back.searchParams.set('code', code);
      back.searchParams.set('state', p.get('state') ?? '');
      back.searchParams.set('iss', issuer);
      return `${back.pathname}${back.search}`;
    },
  };
}

/** The api's OIDC service, talking to the mock provider. */
export function mockOidcService(
  provider: MockProvider,
  options: { config?: Partial<EnabledOidc>; now?: () => number; flows?: FlowStore; publicUrl?: string } = {},
): OidcService {
  return createOidcService({
    config: oidcConfig(options.config),
    publicUrl: options.publicUrl ?? 'http://localhost:8080',
    fetch: provider.fetch,
    log: () => undefined,
    ...(options.now ? { now: options.now } : {}),
    ...(options.flows ? { flows: options.flows } : {}),
  });
}

const FLOW = 'kinship_oidc';

/** The whole round trip: start (POST), the provider, the callback (GET). Returns both answers. */
export async function ssoRoundTrip(
  app: FastifyInstance,
  provider: MockProvider,
  user: ProviderUser,
  options: { invite?: string; returnTo?: string; headers?: Record<string, string> } = {},
): Promise<{ start: LightMyRequestResponse; callback: LightMyRequestResponse | null }> {
  const body: Record<string, string> = {};
  if (options.invite !== undefined) body['invite'] = options.invite;
  if (options.returnTo !== undefined) body['returnTo'] = options.returnTo;
  const start = await app.inject({
    method: 'POST',
    url: '/api/auth/oidc/start',
    payload: body,
    headers: { ...CSRF, ...options.headers },
  });
  if (start.statusCode !== 200) return { start, callback: null };
  const flow = start.cookies.find((c) => c.name === FLOW);
  const back = provider.authorize((start.json() as { url: string }).url, user);
  const cookie = [flow ? `${FLOW}=${flow.value}` : '', options.headers?.['cookie'] ?? ''].filter(Boolean).join('; ');
  const callback = await app.inject({ method: 'GET', url: back, headers: cookie ? { cookie } : {} });
  return { start, callback };
}

/**
 * Tests about something else while single sign-on is on: a full SSO session for this account, made directly as the owner (as
 * sso_sign_in would make it). Returns the Cookie header.
 */
export async function oidcSessionCookie(owner: UntypedDb, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await sql`
    insert into sessions (user_id, token_hash, expires_at, absolute_expires_at, stage, auth_method)
    values (${userId}, encode(sha256(convert_to(${token}, 'UTF8')), 'hex'), now() + interval '1 hour',
            now() + interval '1 day', 'full', 'oidc')`.execute(owner);
  return `${SESSION_COOKIE}=${token}`;
}
