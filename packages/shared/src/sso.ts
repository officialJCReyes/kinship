// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Single sign-on with OpenID Connect (step 56, ADR 0044). While it is on, the only way in is the provider: the web asks the api
// for the provider's address (a POST, so an invitation token never travels in a URL), the browser goes there, and the provider
// sends it back to GET /api/auth/oidc/callback, which signs in and sends the browser on to a page of the web.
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
] as const;
