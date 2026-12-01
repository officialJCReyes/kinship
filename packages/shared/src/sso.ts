// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Single sign-on with OpenID Connect (step 56, ADR 0044). While it is on, the only way in is the provider: the web asks the api
// for the provider's address (a POST, so an invitation token never travels in a URL), the browser goes there, and the provider
// sends it back to GET /api/auth/oidc/callback, which signs in and sends the browser on to a page of the web.
import type { Role } from './api.js';
import type { SignInResult } from './totp.js';

/** Body of POST /api/auth/oidc/start. */
export interface OidcStartRequest {
  /** Where to go after signing in: a path of this site ("/people/..."). Anything else becomes "/". */
  returnTo?: string;
  /** An invitation's token, when the sign-in starts from the invitation page. Kept by the api, never put in a URL. */
  invite?: string;
}

/** Answer to POST /api/auth/oidc/start: the provider's sign-in address, for the browser to go to. */
export interface OidcStartResponse {
  url: string;
}

/**
 * Why a sign-in through the provider did not work. The callback sends the browser to /login?sso_error=<code>, and the sign-in
 * page says what it means.
 */
export const SSO_ERRORS = [
  'no_account',
  'email_not_verified',
  'not_allowed',
  'invalid_invitation',
  'identity_in_use',
  'sso_failed',
  'sso_unavailable',
  'sso_expired',
  'sso_cancelled',
] as const;
export type SsoError = (typeof SSO_ERRORS)[number];

export function isSsoError(value: unknown): value is SsoError {
  return typeof value === 'string' && (SSO_ERRORS as readonly string[]).includes(value);
}

/**
 * The answer to the first-run setup while single sign-on is on: the account and the tree are made, but no session starts (that
 * would be a local sign-in). The person signs in with the provider, using the same email.
 */
export interface SetupSignInWithProvider {
  signIn: 'sso';
  providerName: string;
  email: string;
}

/** The answer to POST /api/setup. */
export type SetupResult = SignInResult | SetupSignInWithProvider;

export function isSetupSignInWithProvider(value: unknown): value is SetupSignInWithProvider {
  return typeof value === 'object' && value !== null && (value as { signIn?: unknown }).signIn === 'sso';
}

/** The api's error codes for single sign-on (see api.ts). */
export const SSO_ERROR_CODES = [
  // A local password route (sign-in, an invitation or set-password link, "Forgot password?", an admin's set-password link)
  // while single sign-on is on: 403.
  'local_sign_in_disabled',
  // "Change password" from a session signed in through the provider: 403.
  'sso_session',
  // POST /api/auth/oidc/start while single sign-on is off: 404.
  'sso_off',
  // The provider cannot be reached (its discovery document): 503.
  'sso_unavailable',
  // Step 56b. Admin → Users: the role of an account the provider's groups set (group mapping on, and the account has an
  // identity of the provider): 409. It would be overwritten at the next sign-in.
  'role_set_by_provider',
  // A route that asks for the password again (a backup download ticket, a restore), or authenticator setup, from an SSO
  // account that has no local password yet: 403. My settings → Set a local password first.
  'local_password_required',
  // "Set a local password" or "Set up authenticator app" for SSO accounts, from a session that was not signed in through the
  // provider: 403.
  'sso_session_required',
  // Unlink: the account has no identity of the configured provider: 404.
  'identity_not_found',
  // Test discovery with no issuer in .env: 404.
  'sso_not_configured',
] as const;

/** Body of POST /api/auth/local-password (from an SSO session): the current password only when the account has one. */
export interface LocalPasswordRequest {
  currentPassword?: string;
  newPassword: string;
}

/**
 * On GET /api/auth/me for an SSO session whose groups say SuperAdmin while the account is not one yet: what it still needs
 * before the groups can make it one (step 56b, ADR 0044). Until then it has the highest other role the groups give.
 */
export interface SuperAdminByGroup {
  missing: ('localPassword' | 'authenticator')[];
}

export const ACCOUNT_EVENT_KINDS = [
  'identity_linked',
  'identity_unlinked',
  'role_changed_by_provider',
  'role_lowering_held',
  'role_kept_last_superadmin',
  'superadmin_granted',
] as const;
export type AccountEventKind = (typeof ACCOUNT_EVENT_KINDS)[number];

/** One thing the provider (or an Unlink) changed, for the SuperAdmins. */
export interface AccountEvent {
  id: string;
  at: string;
  accountId: string;
  displayName: string;
  kind: AccountEventKind;
  fromRole: Role | null;
  toRole: Role | null;
  /** How an identity was linked (invitation, email, new), or that an admin unlinked it. */
  detail: 'invitation' | 'email' | 'new' | 'admin' | null;
  issuer: string | null;
}

/** Answer to GET /api/admin/account-events: newest first. `next` is the cursor for the page after, or null at the end. */
export interface AccountEventsResponse {
  events: AccountEvent[];
  next: string | null;
}

/** The group names for each role, as OIDC_GROUP_* lists them (step 56c). */
export interface SsoGroupNames {
  superadmin: string[];
  familyadmin: string[];
  member: string[];
  user: string[];
}

/**
 * GET /api/admin/sso (SuperAdmin only, never cached): what Admin → Sign-in & SSO shows (step 56c). The client secret is never
 * in it, only whether one is set. While single sign-on is off, the settings that are in .env anyway are shown as written.
 */
export interface SsoAdminStatus {
  enabled: boolean;
  issuer: string | null;
  providerName: string | null;
  /** What to register at the provider: PUBLIC_URL + /api/auth/oidc/callback. */
  redirectUri: string;
  clientIdSet: boolean;
  clientSecretSet: boolean;
  /** The scopes requested; null while off (not read). */
  scopes: string[] | null;
  groupsClaim: string;
  groups: SsoGroupNames;
  /** Group mapping is on (at least one group name set). */
  mapping: boolean;
  /** The signed-in SuperAdmin's own break glass. */
  you: { hasLocalPassword: boolean; hasAuthenticator: boolean };
}

/** POST /api/admin/sso/test-discovery: a fresh fetch of the issuer's discovery document. */
export type SsoDiscoveryReport =
  | { ok: true; issuerMatches: boolean; advertisedIssuer: string; groupsScope: boolean; groupsClaim: boolean }
  | { ok: false; error: string };

export const SSO_ADMIN_ROUTES = [
  { method: 'GET', path: '/api/admin/sso', access: 'superadmin' },
  { method: 'POST', path: '/api/admin/sso/test-discovery', access: 'superadmin' },
] as const;
