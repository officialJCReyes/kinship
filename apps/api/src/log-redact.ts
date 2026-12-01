// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the request log may say about a URL. A few routes take a one-time secret in the query string because a browser download
// cannot send a header or a body (the backup download ticket, #74): the log keeps the path and the other parameters, and the
// secret's value is replaced. nginx keeps query strings out of its access log altogether (apps/web/nginx/default.conf).
import type { FastifyRequest } from 'fastify';

/**
 * Query parameters whose values are secrets. Compared without regard to case. The two-step routes (step 55) take the code and
 * return the secret in BODIES, which are never logged; `code`, `secret` and `recoveryCodes` are here in case one is ever sent
 * in a URL. Step 55c's My settings routes add `password` (with a code, to set up a new authenticator), in a body too. Step 56
 * adds the OpenID Connect parameters.
 */
export const SECRET_QUERY_PARAMS = [
  'ticket',
  'token',
  'code',
  'secret',
  'recoverycodes',
  'password',
  // Single sign-on (step 56): the provider sends `code` and `state` back to /api/auth/oidc/callback in the query string. The
  // others never come in a URL to us, and are here in case one ever does.
  'state',
  'nonce',
  'code_verifier',
  'id_token',
  'access_token',
  'refresh_token',
  'client_secret',
  'session_state',
  'invite',
  // Step 56b: the passwords of "Set a local password" and the provider's groups travel in bodies and claims, never in a URL;
  // here in case one ever does.
  'currentpassword',
  'newpassword',
  'groups',
] as const;

export const REDACTED = '[redacted]';

/** The URL with the value of every secret query parameter replaced; anything else is returned as it was. */
export function redactUrl(url: string): string {
  const mark = url.indexOf('?');
  if (mark === -1) return url;
  const query = url
    .slice(mark + 1)
    .split('&')
    .map((part) => {
      const eq = part.indexOf('=');
      const name = eq === -1 ? part : part.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name.replace(/\+/g, ' '));
      } catch {
        // a malformed name is compared as written
      }
      return (SECRET_QUERY_PARAMS as readonly string[]).includes(decoded.toLowerCase()) ? `${name}=${REDACTED}` : part;
    })
    .join('&');
  return `${url.slice(0, mark)}?${query}`;
}

/** Fastify's own request serializer, with the URL redacted. */
export function serializeRequest(request: FastifyRequest): Record<string, unknown> {
  return {
    method: request.method,
    url: redactUrl(request.url),
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}
