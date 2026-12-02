// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Single sign-on with OpenID Connect (step 56, ADR 0044). The protocol is `openid-client` (OpenID-certified, no hand-written
// crypto): discovery, PKCE (S256), state and nonce, the token request, and the ID token checks (signature against the issuer's
// published keys, iss, aud, exp, nonce; unsigned tokens are refused). This file holds our rules around it:
//   - the issuer is HTTPS only (config.ts); nothing here ever allows plain HTTP;
//   - discovery runs in the background at start, is kept an hour after a success and a minute after a failure; a provider that
//     cannot be reached never stops the api, it makes a sign-in answer "sso_unavailable";
//   - the state of a sign-in under way (state, nonce, PKCE verifier, where to go back, the invitation's token HASH) is kept in
//     this process, keyed by the hash of a random value in the `kinship_oidc` cookie, used once, for 10 minutes. One api
//     container is the supported setup (ADR 0044); a restart only loses sign-ins under way;
//   - the tokens are used once and dropped: KinShip keeps the identity (issuer and subject), no access or refresh token;
//   - errors are logged by class and OAuth error code only, never a response body or a token.
import { createHash, randomBytes } from 'node:crypto';
import * as client from 'openid-client';
import type { GroupRole, OidcConfig } from '../config.js';

export type EnabledOidc = Extract<OidcConfig, { enabled: true }>;

/** Who the provider says signed in. */
export interface OidcIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  /** Only `true` from the provider counts; anything else (missing, "true" as text) is false. */
  emailVerified: boolean;
  name: string | null;
  /** The values of the groups claim, as sent (a single string becomes a list of one). Empty when mapping is off. */
  groups: string[];
}

export type OidcFailure = 'sso_unavailable' | 'sso_failed' | 'sso_expired' | 'sso_cancelled';

export class OidcError extends Error {
  override name = 'OidcError';
  readonly failure: OidcFailure;
  /** A class name or an OAuth error code, for the log. Never a body or a token. */
  readonly reason: string;

  constructor(failure: OidcFailure, reason: string) {
    super(`single sign-on failed: ${failure} (${reason})`);
    this.failure = failure;
    this.reason = reason;
  }
}

/** A sign-in under way. */
export interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  /** SHA-256 of the invitation's token, when the sign-in started from an invitation. */
  inviteTokenHash: string | null;
  ip: string;
  createdAt: number;
}

export const FLOW_COOKIE = 'kinship_oidc';
export const FLOW_COOKIE_PATH = '/api/auth/oidc';
export const FLOW_TTL_MS = 10 * 60 * 1000;

const hashFlowKey = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * The sign-ins under way, in memory, bounded. A new one past the limits evicts the OLDEST first: first the oldest of the same
 * address once that address has `perIpFlows` open, then the oldest overall once there are `maxFlows`. With the per-address
 * start limiter in front (app.ts), one address cannot push out another browser's fresh sign-in.
 */
export class FlowStore {
  private readonly flows = new Map<string, Flow>();
  private readonly maxFlows: number;
  private readonly perIpFlows: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: { maxFlows?: number; perIpFlows?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxFlows = options.maxFlows ?? 10_000;
    this.perIpFlows = options.perIpFlows ?? 30;
    this.ttlMs = options.ttlMs ?? FLOW_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.flows.size;
  }

  /** Keeps a flow; returns the random value for the cookie (only its hash is a key here). */
  add(flow: Omit<Flow, 'createdAt'>): string {
    const now = this.now();
    // Map keeps insertion order: the first entries are the oldest.
    for (const [key, entry] of this.flows) {
      if (now - entry.createdAt < this.ttlMs) break;
      this.flows.delete(key);
    }
    const sameIp = [...this.flows].filter(([, entry]) => entry.ip === flow.ip);
    if (sameIp.length >= this.perIpFlows) this.flows.delete(sameIp[0]![0]);
    while (this.flows.size >= this.maxFlows) {
      const oldest = this.flows.keys().next().value as string;
      this.flows.delete(oldest);
    }
    const cookie = randomBytes(32).toString('base64url');
    this.flows.set(hashFlowKey(cookie), { ...flow, createdAt: now });
    return cookie;
  }

  /** The flow of this cookie, once: it is removed whether or not it is still fresh. */
  take(cookie: string | undefined): Flow | undefined {
    if (!cookie || cookie.length > 128) return undefined;
    const key = hashFlowKey(cookie);
    const flow = this.flows.get(key);
    if (!flow) return undefined;
    this.flows.delete(key);
    return this.now() - flow.createdAt < this.ttlMs ? flow : undefined;
  }
}

/** A path of this site to go back to after signing in, or "/". Never another site, never the api. */
export function safeReturnPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/';
  if (raw === '/api' || raw.startsWith('/api/') || raw.startsWith('/login')) return '/';
  try {
    const url = new URL(raw, 'https://kinship.invalid');
    if (url.origin !== 'https://kinship.invalid') return '/';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/';
  }
}

/** The groups claim as a list: a list of strings, or one string. Anything else is no groups. */
export function readGroups(value: unknown): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item !== '');
  return [];
}

const GROUP_ROLES: readonly GroupRole[] = ['superadmin', 'familyadmin', 'member', 'user'];

/**
 * The roles the provider's groups give (step 56b): every role one of whose OIDC_GROUP_* names is among the groups, compared as
 * exact, case-sensitive text. The database takes the highest and applies the SuperAdmin rule (kinship_auth.sso_role_for);
 * an empty list means User.
 */
export function groupRolesFor(groups: readonly string[], map: Record<GroupRole, string[]>): GroupRole[] {
  const sent = new Set(groups);
  return GROUP_ROLES.filter((role) => map[role].some((name) => sent.has(name)));
}

export interface OidcServiceOptions {
  config: EnabledOidc;
  publicUrl: string;
  /** The fetch openid-client uses. Default: Node's own, which follows HTTPS_PROXY once useProxyFromEnv() ran (main.ts). */
  fetch?: typeof fetch;
  now?: () => number;
  log: (level: 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>) => void;
  /** Tests: smaller limits. */
  flows?: FlowStore;
  /** How long to keep the discovery document after a success and after a failure, in milliseconds. */
  discoveryTtlMs?: { ok: number; failed: number };
}

export interface OidcService {
  /** The settings (Admin → Sign-in & SSO reads them; the secret is never answered). */
  readonly config: EnabledOidc;
  /** The fetch it uses (Test discovery uses the same one). */
  readonly fetch: typeof fetch;
  readonly providerName: string;
  readonly issuer: string;
  /** Group mapping is on (at least one OIDC_GROUP_* is set): the groups set the role at every sign-in (step 56b). */
  readonly mapping: boolean;
  /** The roles these groups give (groupRolesFor with the configured names). */
  rolesFor(groups: readonly string[]): GroupRole[];
  /** What to register at the provider: PUBLIC_URL + /api/auth/oidc/callback. */
  readonly redirectUri: string;
  /** Starts discovery in the background (at startup). */
  warm(): void;
  /** How the last discovery went, for the Deployment page (step 56c): never a document or an error text. */
  discoveryState(): { status: 'ok' | 'failed' | 'unknown'; at: number | null };
  /** A new sign-in: the provider's address, and the value for the flow cookie. Throws OidcError('sso_unavailable'). */
  start(input: {
    ip: string;
    returnTo: string;
    inviteTokenHash: string | null;
  }): Promise<{ url: string; cookie: string }>;
  /** The provider's answer, checked. Throws OidcError. */
  finish(cookie: string | undefined, callbackPathAndQuery: string): Promise<{ identity: OidcIdentity; flow: Flow }>;
}

/** Why openid-client said no, as one short word for the log. */
function reasonOf(error: unknown): string {
  if (error instanceof client.AuthorizationResponseError) return `authorization:${error.error}`;
  if (error instanceof client.ResponseBodyError) return `token:${error.error}`;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${error.name}:${code}` : error.name;
  }
  return typeof error;
}

export function createOidcService(options: OidcServiceOptions): OidcService {
  const { config, log } = options;
  const now = options.now ?? Date.now;
  const flows = options.flows ?? new FlowStore({ now });
  const ttl = options.discoveryTtlMs ?? { ok: 60 * 60 * 1000, failed: 60 * 1000 };
  const redirectUri = `${options.publicUrl}/api/auth/oidc/callback`;
  const fetchFn = options.fetch ?? globalThis.fetch;

  let cached: { at: number; ok: true; value: client.Configuration } | { at: number; ok: false } | undefined;
  let pending: Promise<client.Configuration> | undefined;

  const discover = (): Promise<client.Configuration> => {
    if (cached && now() - cached.at < (cached.ok ? ttl.ok : ttl.failed)) {
      return cached.ok ? Promise.resolve(cached.value) : Promise.reject(new OidcError('sso_unavailable', 'discovery'));
    }
    pending ??= client
      .discovery(new URL(config.issuer), config.clientId, config.clientSecret, undefined, {
        [client.customFetch]: (url, init) => fetchFn(url, init as RequestInit),
        timeout: 10,
      })
      .then(
        (value) => {
          cached = { at: now(), ok: true, value };
          log('info', 'single sign-on: the provider was found');
          return value;
        },
        (error: unknown) => {
          cached = { at: now(), ok: false };
          log('warn', 'single sign-on: the provider could not be reached or its discovery document was refused', {
            reason: reasonOf(error),
          });
          throw new OidcError('sso_unavailable', reasonOf(error));
        },
      )
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };

  return {
    config,
    fetch: fetchFn,
    providerName: config.providerName,
    issuer: config.issuer,
    mapping: config.mapping,
    discoveryState: () =>
      cached ? { status: cached.ok ? 'ok' : 'failed', at: cached.at } : { status: 'unknown', at: null },
    rolesFor: (groups) => groupRolesFor(groups, config.groups),
    redirectUri,
    warm() {
      discover().catch(() => undefined);
    },
    async start(input) {
      const configuration = await discover();
      const verifier = client.randomPKCECodeVerifier();
      const state = client.randomState();
      const nonce = client.randomNonce();
      const url = client.buildAuthorizationUrl(configuration, {
        redirect_uri: redirectUri,
        scope: config.scopes.join(' '),
        response_type: 'code',
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      const cookie = flows.add({
        state,
        nonce,
        verifier,
        returnTo: input.returnTo,
        inviteTokenHash: input.inviteTokenHash,
        ip: input.ip,
      });
      return { url: url.href, cookie };
    },
    async finish(cookie, callbackPathAndQuery) {
      const flow = flows.take(cookie);
      if (!flow) throw new OidcError('sso_expired', 'no_flow');
      const configuration = await discover();
      const currentUrl = new URL(`${options.publicUrl}${callbackPathAndQuery}`);
      let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
      try {
        tokens = await client.authorizationCodeGrant(configuration, currentUrl, {
          pkceCodeVerifier: flow.verifier,
          expectedState: flow.state,
          expectedNonce: flow.nonce,
          idTokenExpected: true,
        });
      } catch (error) {
        const cancelled = error instanceof client.AuthorizationResponseError && error.error === 'access_denied';
        throw new OidcError(cancelled ? 'sso_cancelled' : 'sso_failed', reasonOf(error));
      }
      const claims = tokens.claims();
      if (!claims) throw new OidcError('sso_failed', 'no_id_token');
      let source: Record<string, unknown> = claims;
      const needGroups = config.mapping && claims[config.groupsClaim] === undefined;
      if (claims['email'] === undefined || needGroups) {
        try {
          // The userinfo answer must be for the same subject (openid-client checks it).
          const info = await client.fetchUserInfo(configuration, tokens.access_token, claims.sub);
          source = { ...info, ...claims };
          if (needGroups && info[config.groupsClaim] !== undefined) {
            source[config.groupsClaim] = info[config.groupsClaim];
          }
        } catch (error) {
          throw new OidcError('sso_failed', `userinfo:${reasonOf(error)}`);
        }
      }
      const email = typeof source['email'] === 'string' ? source['email'].trim() : null;
      const name =
        typeof source['name'] === 'string'
          ? source['name']
          : typeof source['preferred_username'] === 'string'
            ? source['preferred_username']
            : null;
      return {
        flow,
        identity: {
          issuer: claims.iss,
          subject: claims.sub,
          email: email === '' ? null : email,
          emailVerified: source['email_verified'] === true,
          name: name === null ? null : name.trim().slice(0, 200) || null,
          groups: config.mapping ? readGroups(source[config.groupsClaim]) : [],
        },
      };
    },
  };
}

/** What "Test discovery" found (step 56c). */
export type DiscoveryReport =
  | {
      ok: true;
      /** The document's `issuer` is exactly OIDC_ISSUER_URL, a trailing slash included (openid-client requires it). */
      issuerMatches: boolean;
      advertisedIssuer: string;
      /** `groups` is in scopes_supported. */
      groupsScope: boolean;
      /** The groups claim (OIDC_GROUPS_CLAIM) is in claims_supported. */
      groupsClaim: boolean;
    }
  | { ok: false; error: string };

const DISCOVERY_MAX_BYTES = 1024 * 1024;

/**
 * A fresh fetch of the issuer's discovery document, for Admin → Sign-in & SSO's "Test discovery" (step 56c). It does not use
 * or change the cached one sign-ins use, and it reports a mismatched issuer instead of refusing it. Errors are one line,
 * cleaned of every secret (`secretTexts`), never a response body.
 */
export async function testDiscovery(input: {
  issuer: string;
  groupsClaim: string;
  fetch?: typeof fetch;
  secrets: string[];
  timeoutMs?: number;
}): Promise<DiscoveryReport> {
  const clean = (message: string) => {
    let text = message.replace(/\s+/g, ' ').trim().slice(0, 300);
    for (const secret of input.secrets) if (secret !== '') text = text.split(secret).join('[redacted]');
    return text;
  };
  let url: URL;
  try {
    url = new URL(input.issuer);
  } catch {
    return { ok: false, error: 'The issuer is not a valid address.' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'The issuer must be an https:// address.' };
  const where = `${input.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  try {
    const response = await (input.fetch ?? globalThis.fetch)(where, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
    });
    if (!response.ok) return { ok: false, error: `The provider answered HTTP ${response.status}.` };
    const text = await response.text();
    if (text.length > DISCOVERY_MAX_BYTES) return { ok: false, error: 'The discovery document is too large.' };
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return { ok: false, error: 'The discovery document is not JSON.' };
    }
    const record = typeof doc === 'object' && doc !== null ? (doc as Record<string, unknown>) : {};
    const advertised = typeof record['issuer'] === 'string' ? record['issuer'] : '';
    const list = (key: string) =>
      Array.isArray(record[key]) ? (record[key] as unknown[]).filter((v): v is string => typeof v === 'string') : [];
    return {
      ok: true,
      issuerMatches: advertised === input.issuer,
      advertisedIssuer: clean(advertised),
      groupsScope: list('scopes_supported').includes('groups'),
      groupsClaim: list('claims_supported').includes(input.groupsClaim),
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: clean(`The provider could not be reached (${name}: ${message}${cause}).`) };
  }
}
