// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two-step sign-in (TOTP) for every SuperAdmin (step 55, ADR 0043). After a correct password (or setup, or an accepted
// invitation or set-password link) a SuperAdmin gets a half-signed-in session that reaches only the routes here, and the
// answer says what comes next instead of being the account.
import type { MeResponse } from './api.js';

/** What a session is: signed in, waiting for a code, or waiting for an authenticator to be set up. */
export const SESSION_STAGES = ['full', 'totp', 'enrol'] as const;
export type SessionStage = (typeof SESSION_STAGES)[number];

/** The answer to the password (or setup, or a link) when a SuperAdmin still has a step to take. */
export interface SignInNext {
  next: Exclude<SessionStage, 'full'>;
}

/** The answer to the password, setup or a link: the signed-in account, or the next step. */
export type SignInResult = MeResponse | SignInNext;

export function isSignInNext(value: unknown): value is SignInNext {
  return (
    typeof value === 'object' &&
    value !== null &&
    'next' in value &&
    ((value as { next: unknown }).next === 'totp' || (value as { next: unknown }).next === 'enrol')
  );
}

/** Body of POST /api/auth/totp: a 6-digit code from the authenticator app, or a recovery code. */
export interface TotpCodeRequest {
  code: string;
}

/** Answer of POST /api/auth/totp: the signed-in account; after a recovery code, how many are left. */
export type TotpSignedIn = MeResponse & { recoveryCodesLeft?: number };

/** Answer of POST /api/auth/totp/enrol: the new secret (base32) and the otpauth:// address for the QR code. Shown once. */
export interface TotpEnrolStart {
  secret: string;
  uri: string;
}

/** Body of POST /api/auth/totp/enrol/confirm: the first code from the new authenticator. */
export type TotpEnrolConfirmRequest = TotpCodeRequest;

/** Answer of POST /api/auth/totp/enrol/confirm: the ten recovery codes (shown once) and the signed-in account. */
export interface TotpEnrolConfirmed {
  recoveryCodes: string[];
  me: MeResponse;
}

/**
 * Answer of GET /api/auth/totp/status (a signed-in SuperAdmin; step 55c): two-step sign-in is on (always, for a SuperAdmin),
 * since when this authenticator was set up, the recovery codes left, and whether a new authenticator is being set up.
 */
export interface TotpStatus {
  enabled: true;
  since: string;
  recoveryCodesLeft: number;
  replacementPending: boolean;
}

/** From this many recovery codes left down, My settings warns. */
export const RECOVERY_CODES_LOW = 3;

/** Body of POST /api/auth/totp/recovery-codes: a current code from the app, or an unused recovery code. */
export type TotpRegenerateRequest = TotpCodeRequest;

/** Answer of POST /api/auth/totp/recovery-codes: ten new codes in place of all the old ones. Shown once. */
export interface TotpRecoveryCodes {
  recoveryCodes: string[];
}

/**
 * Body of POST /api/auth/totp/replace ("Set up a new authenticator"): the password, and a current code from the app or an
 * unused recovery code. The answer is a TotpEnrolStart; the old authenticator keeps working until
 * POST /api/auth/totp/replace/confirm (a TotpCodeRequest with the new app's first code, answered by a TotpEnrolConfirmed).
 */
export interface TotpReplaceRequest {
  password: string;
  code: string;
}

export const TOTP_ERROR_CODES = [
  // GET /api/auth/me with a half-signed-in session: which step is missing.
  'totp_required',
  'enrolment_required',
  // A wrong 6-digit code or recovery code (or a code already used).
  'invalid_code',
  // Confirm without a started enrolment (or one started more than a day ago).
  'enrolment_not_started',
] as const;

/** The characters of a recovery code: no 0, 1, I or O, so nothing is misread. */
export const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** A recovery code is 16 of those characters, shown in groups of four: ABCD-EFGH-JKLM-NPQR. */
export const RECOVERY_CODE_LENGTH = 16;
export const RECOVERY_CODE_COUNT = 10;

/** A typed recovery code without spaces or dashes, in capitals; null when it cannot be one. */
export function normalizeRecoveryCode(input: string): string | null {
  const plain = input.replace(/[\s-]/g, '').toUpperCase();
  if (plain.length !== RECOVERY_CODE_LENGTH) return null;
  for (const char of plain) if (!RECOVERY_CODE_ALPHABET.includes(char)) return null;
  return plain;
}

/** A recovery code in its four groups. */
export function formatRecoveryCode(plain: string): string {
  return plain.match(/.{1,4}/g)?.join('-') ?? plain;
}

/** A base32 secret in groups of four, for typing it into an app by hand. */
export function groupSecret(secret: string): string {
  return secret.match(/.{1,4}/g)?.join(' ') ?? secret;
}
