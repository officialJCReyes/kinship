// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The mock OpenID Connect provider for the e2e SSO stack (step 56c, ADR 0044). It runs in the Playwright runner's own process
// (started by global-setup, like the SMTP catcher), over HTTPS with a certificate from a throwaway test CA, at
// https://oidc.test:<port>. The browser reaches it through Chromium's --host-resolver-rules (oidc.test → 127.0.0.1), the api's
// container through extra_hosts (oidc.test → the host gateway); the api trusts the CA through NODE_EXTRA_CA_CERTS, the same
// path a private-CA install takes. No real provider and no network.
//
// It is just enough of a provider: discovery, the signing key (RS256, made fresh each run), an authorize page with a
// username field (the people below), the token endpoint (authorization code, PKCE S256, client_secret_post or _basic) and
// userinfo. The ID token is signed with node:crypto, the maintained implementation; nothing here is a reimplementation of a
// cipher or a signature.
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { createServer } from 'node:https';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export const PROVIDER_HOST = 'oidc.test';
export const PROVIDER_PORT = Number(process.env['E2E_OIDC_PORT'] ?? 18443);
export const ISSUER = `https://${PROVIDER_HOST}:${PROVIDER_PORT}`;
export const CLIENT_ID = 'kinship-e2e';
/** Throwaway, for this run's stack only. */
export const CLIENT_SECRET = `e2e-client-${randomBytes(12).toString('hex')}`;
export const PROVIDER_NAME = 'Hale ID';

/** A person at the provider. Fictional Hale family only. */
export interface ProviderPerson {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  groups: string[];
}

/** Who can sign in at the mock provider, by username. Each journey uses its own people, so the order does not matter. */
export const PEOPLE: Record<string, ProviderPerson> = {
  // The first SuperAdmin, made by the wizard with this email; the SuperAdmin group.
  iris: {
    sub: 'hale-iris',
    email: 'iris@hale.example',
    emailVerified: true,
    name: 'Iris Hale',
    groups: ['kinship-superadmins'],
  },
  nora: {
    sub: 'hale-nora',
    email: 'nora@hale.example',
    emailVerified: true,
    name: 'Nora Hale',
    groups: ['kinship-family-admins', 'kinship-members'],
  },
  leo: {
    sub: 'hale-leo',
    email: 'leo@hale.example',
    emailVerified: true,
    name: 'Leo Hale',
    groups: ['kinship-members'],
  },
  otto: {
    sub: 'hale-otto',
    email: 'otto@hale.example',
    emailVerified: true,
    name: 'Otto Hale',
    groups: ['kinship-users'],
  },
  mira: { sub: 'hale-mira', email: 'mira@hale.example', emailVerified: true, name: 'Mira Hale', groups: [] },
  theo: {
    sub: 'hale-theo',
    email: 'theo@hale.example',
    emailVerified: false,
    name: 'Theo Hale',
    groups: ['kinship-members'],
  },
  // An existing local account (made before single sign-on) with this email is linked by verified email.
  elena: {
    sub: 'hale-elena',
    email: 'elena@hale.example',
    emailVerified: true,
    name: 'Elena Hale',
    groups: ['kinship-members'],
  },
  // Accepts an invitation sent to ines@hale.example; her provider email differs and is not verified (the link is the proof).
  ines: {
    sub: 'hale-ines',
    email: 'ines.private@provider.example',
    emailVerified: false,
    name: 'Ines Hale',
    groups: ['kinship-members'],
  },
  // Made by the provider in the SuperAdmin group: a User until she sets a local password and an authenticator.
  gwen: {
    sub: 'hale-gwen',
    email: 'gwen@hale.example',
    emailVerified: true,
    name: 'Gwen Hale',
    groups: ['kinship-superadmins'],
  },
};

export const GROUP_SETTINGS = {
  OIDC_GROUP_SUPERADMIN: 'kinship-superadmins',
  OIDC_GROUP_FAMILY_ADMIN: 'kinship-family-admins',
  OIDC_GROUP_MEMBER: 'kinship-members',
  OIDC_GROUP_USER: 'kinship-users',
};

interface PendingCode {
  person: ProviderPerson;
  nonce: string | null;
  challenge: string;
  redirectUri: string;
  at: number;
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');
const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

function sign(payload: Record<string, unknown>, key: KeyObject, kid: string): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const body = b64url(JSON.stringify(payload));
  const signature = createSign('RSA-SHA256').update(`${head}.${body}`).sign(key);
  return `${head}.${body}.${b64url(signature)}`;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Starts the provider on each address (the loopback for the browser, the Docker gateway for the api). */
export async function startProvider(options: {
  addresses: string[];
  key: string;
  cert: string;
  redirectUri: string;
}): Promise<Server[]> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomBytes(8).toString('hex');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  const codes = new Map<string, PendingCode>();
  const tokens = new Map<string, ProviderPerson>();

  const send = (response: ServerResponse, status: number, body: unknown, type = 'application/json') => {
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const claims = (person: ProviderPerson) => ({
    sub: person.sub,
    email: person.email,
    email_verified: person.emailVerified,
    name: person.name,
    groups: person.groups,
  });

  const page = (params: URLSearchParams, error = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${PROVIDER_NAME}</title></head>
<body><main><h1>Sign in to ${PROVIDER_NAME}</h1>
${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/authorize">
${[...params.entries()].map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('\n')}
<label for="username">Username</label> <input id="username" name="username" autocomplete="username">
<button type="submit">Sign in</button>
</form></main></body></html>`;

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', ISSUER);
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(response, 200, {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
        jwks_uri: `${ISSUER}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        scopes_supported: ['openid', 'profile', 'email', 'groups'],
        claims_supported: ['sub', 'email', 'email_verified', 'name', 'groups'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      });
    }
    if (url.pathname === '/jwks') return send(response, 200, { keys: [jwk] });
    if (url.pathname === '/authorize' && request.method === 'GET') {
      const p = url.searchParams;
      if (p.get('client_id') !== CLIENT_ID || p.get('redirect_uri') !== options.redirectUri) {
        return send(response, 400, 'unknown client or redirect URI', 'text/plain');
      }
      if (p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) {
        return send(response, 400, 'PKCE S256 is required', 'text/plain');
      }
      return send(response, 200, page(p), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/authorize' && request.method === 'POST') {
      const form = new URLSearchParams(await readBody(request));
      const person = PEOPLE[(form.get('username') ?? '').trim()];
      form.delete('username');
      if (!person)
        return send(response, 200, page(form, 'No such person at this provider.'), 'text/html; charset=utf-8');
      const code = randomBytes(24).toString('base64url');
      codes.set(code, {
        person,
        nonce: form.get('nonce'),
        challenge: form.get('code_challenge') ?? '',
        redirectUri: form.get('redirect_uri') ?? '',
        at: Date.now(),
      });
      const back = new URL(form.get('redirect_uri') ?? options.redirectUri);
      back.searchParams.set('code', code);
      const state = form.get('state');
      if (state !== null) back.searchParams.set('state', state);
      response.writeHead(302, { location: back.toString() });
      return response.end();
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      const form = new URLSearchParams(await readBody(request));
      let id = form.get('client_id');
      let secret = form.get('client_secret');
      const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? '');
      if (basic?.[1]) {
        const [user, pass] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
        id = decodeURIComponent(user ?? '');
        secret = decodeURIComponent(pass ?? '');
      }
      if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return send(response, 401, { error: 'invalid_client' });
      const code = form.get('code') ?? '';
      const pending = codes.get(code);
      codes.delete(code);
      if (!pending || Date.now() - pending.at > 60_000 || form.get('redirect_uri') !== pending.redirectUri) {
        return send(response, 400, { error: 'invalid_grant' });
      }
      const verifier = form.get('code_verifier') ?? '';
      if (b64url(createHash('sha256').update(verifier).digest()) !== pending.challenge) {
        return send(response, 400, { error: 'invalid_grant' });
      }
      const now = Math.floor(Date.now() / 1000);
      const accessToken = randomBytes(24).toString('base64url');
      tokens.set(accessToken, pending.person);
      const idToken = sign(
        {
          iss: ISSUER,
          aud: CLIENT_ID,
          iat: now,
          exp: now + 300,
          ...(pending.nonce ? { nonce: pending.nonce } : {}),
          ...claims(pending.person),
        },
        privateKey,
        kid,
      );
      return send(response, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 300,
        id_token: idToken,
      });
    }
    if (url.pathname === '/userinfo') {
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
      const person = tokens.get(bearer);
      if (!person) return send(response, 401, { error: 'invalid_token' });
      return send(response, 200, claims(person));
    }
    return send(response, 404, 'not found', 'text/plain');
  };

  const servers: Server[] = [];
  for (const address of [...new Set(options.addresses)]) {
    const server = createServer({ key: options.key, cert: options.cert }, (request, response) => {
      handle(request, response).catch(() => send(response, 500, 'error', 'text/plain'));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(PROVIDER_PORT, address, () => resolve());
    });
    server.unref();
    servers.push(server);
  }
  return servers;
}
