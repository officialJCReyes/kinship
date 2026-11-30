// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two-step sign-in (TOTP, RFC 6238) for every SuperAdmin (step 55, ADR 0043). The code is made and checked by `otpauth` (no
// hand-written crypto); this file holds our rules around it:
//   - 30-second steps, 6 digits, SHA-1 (what every authenticator app supports), one step either side of the api's clock;
//   - the step comes from the api's clock (createApp({ now }) in tests) and is stored as an integer; the database only compares
//     it with the last step used (migration 0029), never with its own now();
//   - ten recovery codes of 16 characters, argon2id-hashed, each found by its first 4 characters.
// Everything that reads or writes the tables goes through the SECURITY DEFINER functions of migration 0029.
import { randomInt } from 'node:crypto';
import {
  formatRecoveryCode,
  normalizeRecoveryCode,
  RECOVERY_CODE_ALPHABET,
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_LENGTH,
} from '@kinship/shared';
import type { SessionStage } from '@kinship/shared';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { Secret, TOTP } from 'otpauth';
import type { Database } from '../db.js';
import { hashPassword } from './passwords.js';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_ALGORITHM = 'SHA1';
/** Steps accepted either side of the api's clock: up to 30 seconds of drift on the phone. */
export const TOTP_WINDOW = 1;
/** The issuer an authenticator app shows above the code. */
export const TOTP_ISSUER = 'KinShip';
/** 20 random bytes, as RFC 4226 recommends: 32 base32 characters. */
const SECRET_BYTES = 20;

/** The step a time falls in. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

/** A new random secret, base32 without padding. */
export function newTotpSecret(): string {
  return new Secret({ size: SECRET_BYTES }).base32;
}

/** The otpauth:// address an authenticator app reads from the QR code. */
export function totpUri(secret: string, account: string): string {
  return new TOTP({
    issuer: TOTP_ISSUER,
    label: account,
    secret: Secret.fromBase32(secret),
    algorithm: TOTP_ALGORITHM,
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
  }).toString();
}

/**
 * The step of a correct 6-digit code at this time (one step either side), or null. A step at or before `lastStep` is
 * refused here too; the database has the last word (accept_totp_step), so a code works once even across two containers.
 */
export function checkTotpCode(secret: string, code: string, nowMs: number, lastStep: number | null): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const totp = new TOTP({
    secret: Secret.fromBase32(secret),
    algorithm: TOTP_ALGORITHM,
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
  });
  const delta = totp.validate({ token: code, timestamp: nowMs, window: TOTP_WINDOW });
  if (delta === null) return null;
  const step = totpStep(nowMs) + delta;
  return lastStep !== null && step <= lastStep ? null : step;
}

/** One new recovery code, 16 characters from the alphabet without 0, 1, I and O (about 80 bits). */
export function newRecoveryCode(): string {
  let code = '';
  for (let i = 0; i < RECOVERY_CODE_LENGTH; i += 1)
    code += RECOVERY_CODE_ALPHABET[randomInt(RECOVERY_CODE_ALPHABET.length)];
  return code;
}

/** Ten new codes with ten different lookups (their first 4 characters), and their hashes for the database. */
export async function newRecoveryCodes(): Promise<{ shown: string[]; stored: { lookup: string; hash: string }[] }> {
  const codes: string[] = [];
  const lookups = new Set<string>();
  while (codes.length < RECOVERY_CODE_COUNT) {
    const code = newRecoveryCode();
    if (lookups.has(code.slice(0, 4))) continue;
    lookups.add(code.slice(0, 4));
    codes.push(code);
  }
  const stored = await Promise.all(
    codes.map(async (code) => ({ lookup: code.slice(0, 4), hash: await hashPassword(code) })),
  );
  return { shown: codes.map(formatRecoveryCode), stored };
}

// --- the database side (migration 0029) ---------------------------------------------------------------------------------

export interface SessionTimes {
  idleSeconds: number;
  maxSeconds: number;
}

/** The live secret and the last step used, for a session waiting for its code. */
export async function totpForSession(
  db: Kysely<Database>,
  tokenHash: string,
): Promise<{ userId: string; secret: string; lastStep: number | null } | undefined> {
  const result = await sql<{ user_id: string; secret: string; last_step: string | null }>`
    select user_id, secret, last_step from kinship_auth.totp_for_session(${tokenHash})`.execute(db);
  const row = result.rows[0];
  return row
    ? { userId: row.user_id, secret: row.secret, lastStep: row.last_step === null ? null : Number(row.last_step) }
    : undefined;
}

/** Records the step and turns the session into a full one with the new token. Undefined: the step was used already. */
export async function acceptTotpStep(
  db: Kysely<Database>,
  input: { tokenHash: string; step: number; newTokenHash: string } & SessionTimes,
): Promise<Date | undefined> {
  const result = await sql<{ expires_at: Date }>`
    select expires_at from kinship_auth.accept_totp_step(
      ${input.tokenHash}, ${input.step}::bigint, ${input.newTokenHash}, ${input.idleSeconds}, ${input.maxSeconds})`.execute(
    db,
  );
  return result.rows[0]?.expires_at;
}

export async function recoveryCodeHash(
  db: Kysely<Database>,
  tokenHash: string,
  lookup: string,
): Promise<string | undefined> {
  const result = await sql<{ code_hash: string }>`
    select code_hash from kinship_auth.recovery_code_for_session(${tokenHash}, ${lookup})`.execute(db);
  return result.rows[0]?.code_hash;
}

export async function useRecoveryCode(
  db: Kysely<Database>,
  input: { tokenHash: string; lookup: string; newTokenHash: string } & SessionTimes,
): Promise<{ expiresAt: Date; codesLeft: number } | undefined> {
  const result = await sql<{ expires_at: Date; codes_left: number }>`
    select expires_at, codes_left from kinship_auth.use_recovery_code(
      ${input.tokenHash}, ${input.lookup}, ${input.newTokenHash}, ${input.idleSeconds}, ${input.maxSeconds})`.execute(
    db,
  );
  const row = result.rows[0];
  return row ? { expiresAt: row.expires_at, codesLeft: row.codes_left } : undefined;
}

export async function beginEnrolment(db: Kysely<Database>, tokenHash: string, secret: string): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`select kinship_auth.begin_enrolment(${tokenHash}, ${secret}) as ok`.execute(
    db,
  );
  return result.rows[0]?.ok === true;
}

export async function pendingEnrolment(
  db: Kysely<Database>,
  tokenHash: string,
): Promise<{ userId: string; secret: string } | undefined> {
  const result = await sql<{ user_id: string; pending_secret: string }>`
    select user_id, pending_secret from kinship_auth.pending_enrolment(${tokenHash})`.execute(db);
  const row = result.rows[0];
  return row ? { userId: row.user_id, secret: row.pending_secret } : undefined;
}

export async function confirmEnrolment(
  db: Kysely<Database>,
  input: {
    tokenHash: string;
    pendingSecret: string;
    step: number;
    codes: { lookup: string; hash: string }[];
    newTokenHash: string;
  } & SessionTimes,
): Promise<Date | undefined> {
  const result = await sql<{ expires_at: Date }>`
    select expires_at from kinship_auth.confirm_enrolment(
      ${input.tokenHash}, ${input.pendingSecret}, ${input.step}::bigint, ${JSON.stringify(input.codes)}::jsonb,
      ${input.newTokenHash}, ${input.idleSeconds}, ${input.maxSeconds})`.execute(db);
  return result.rows[0]?.expires_at;
}

export type PendingStage = Exclude<SessionStage, 'full'>;

// --- My settings (migration 0030): a signed-in SuperAdmin, with a current code or a recovery code as proof ---------------

/** The card in My settings, or undefined when the session is not a SuperAdmin's with a live authenticator. */
export async function totpStatus(
  db: Kysely<Database>,
  tokenHash: string,
): Promise<{ since: Date; codesLeft: number; replacementPending: boolean } | undefined> {
  const result = await sql<{ confirmed_at: Date; codes_left: number; replacement_pending: boolean }>`
    select confirmed_at, codes_left, replacement_pending from kinship_auth.totp_status(${tokenHash})`.execute(db);
  const row = result.rows[0];
  return row
    ? { since: row.confirmed_at, codesLeft: row.codes_left, replacementPending: row.replacement_pending }
    : undefined;
}

/** A proof checked by the api, to be spent by the database with the change: a step, or a recovery code's lookup. */
export type SecondFactor = { step: number; lookup: null } | { step: null; lookup: string };

/**
 * Checks a code typed by a signed-in SuperAdmin: 6 digits against the live secret (a step after the last one used), or a
 * recovery code (one argon2 check whether or not its lookup exists, as at the code step). Null: wrong, or not allowed.
 * Nothing is spent here; the database does that with the change, once.
 */
export async function checkSignedInFactor(
  db: Kysely<Database>,
  tokenHash: string,
  typed: string,
  nowMs: number,
  verify: (hash: string | undefined, plain: string) => Promise<boolean>,
): Promise<SecondFactor | null> {
  const code = typed.trim();
  if (/^\d{6}$/.test(code)) {
    const result = await sql<{ secret: string; last_step: string | null }>`
      select secret, last_step from kinship_auth.totp_signed_in(${tokenHash})`.execute(db);
    const row = result.rows[0];
    if (!row) return null;
    const step = checkTotpCode(row.secret, code, nowMs, row.last_step === null ? null : Number(row.last_step));
    return step === null ? null : { step, lookup: null };
  }
  const recovery = normalizeRecoveryCode(code);
  if (recovery === null) return null;
  const lookup = recovery.slice(0, 4);
  const result = await sql<{ code_hash: string }>`
    select code_hash from kinship_auth.recovery_code_signed_in(${tokenHash}, ${lookup})`.execute(db);
  return (await verify(result.rows[0]?.code_hash, recovery)) ? { step: null, lookup } : null;
}

/** Spends the proof and replaces all ten recovery codes. False: the proof was used meanwhile. */
export async function regenerateRecoveryCodes(
  db: Kysely<Database>,
  input: { tokenHash: string; factor: SecondFactor; codes: { lookup: string; hash: string }[] },
): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`
    select kinship_auth.regenerate_recovery_codes(${input.tokenHash}, ${input.factor.step}::bigint,
      ${input.factor.lookup}, ${JSON.stringify(input.codes)}::jsonb) as ok`.execute(db);
  return result.rows[0]?.ok === true;
}

/** Spends the proof and keeps a new pending secret; the live one keeps working. False: the proof was used meanwhile. */
export async function beginReplacement(
  db: Kysely<Database>,
  input: { tokenHash: string; factor: SecondFactor; secret: string },
): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`
    select kinship_auth.begin_replacement(${input.tokenHash}, ${input.factor.step}::bigint, ${input.factor.lookup},
      ${input.secret}) as ok`.execute(db);
  return result.rows[0]?.ok === true;
}
