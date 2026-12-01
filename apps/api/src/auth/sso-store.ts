// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The database side of single sign-on (migration 0031, ADR 0044). Matching, the role and the session are decided by
// kinship_auth.sso_sign_in in one transaction under the last-SuperAdmin lock; this file only calls it.
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { GroupRole } from '../config.js';
import type { Database } from '../db.js';

/** How a sign-in through the provider ended, as kinship_auth.sso_sign_in says it. */
export type SsoOutcome =
  'signed_in' | 'no_account' | 'email_not_verified' | 'not_allowed' | 'invalid_invitation' | 'identity_in_use';

export async function ssoSignIn(
  db: Kysely<Database>,
  input: {
    issuer: string;
    subject: string;
    email: string | null;
    emailVerified: boolean;
    displayName: string | null;
    inviteTokenHash: string | null;
    /** Group mapping (step 56b). While it is off the role is never touched and groupRoles is not stored. */
    mapping: boolean;
    groupRoles: GroupRole[] | null;
    tokenHash: string;
    idleSeconds: number;
    maxSeconds: number;
  },
): Promise<{ outcome: SsoOutcome; userId: string | null; expiresAt: Date | null }> {
  const result = await sql<{ outcome: SsoOutcome; user_id: string | null; expires_at: Date | null }>`
    select outcome, user_id, expires_at from kinship_auth.sso_sign_in(
      ${input.issuer}, ${input.subject}, ${input.email}, ${input.emailVerified}, ${input.displayName},
      ${input.inviteTokenHash}, ${input.mapping}, ${input.groupRoles}::text[],
      ${input.tokenHash}, ${input.idleSeconds}, ${input.maxSeconds})`.execute(db);
  const row = result.rows[0];
  if (!row) throw new Error('sso_sign_in returned nothing');
  return { outcome: row.outcome, userId: row.user_id, expiresAt: row.expires_at };
}

/** How a live full session was signed in, or undefined. */
export async function sessionAuthMethod(
  db: Kysely<Database>,
  tokenHash: string,
): Promise<'password' | 'oidc' | undefined> {
  const result = await sql<{ method: 'password' | 'oidc' | null }>`
    select kinship_auth.session_auth_method(${tokenHash}) as method`.execute(db);
  return result.rows[0]?.method ?? undefined;
}

/** At startup: ends the sessions of the sign-in method that is off. Returns how many ended. */
export async function endSessionsExcept(db: Kysely<Database>, method: 'password' | 'oidc'): Promise<number> {
  const result = await sql<{ n: number }>`select kinship_auth.end_sessions_except(${method}) as n`.execute(db);
  return result.rows[0]?.n ?? 0;
}

// --- The SSO side of the break glass (step 56b): a local password and an authenticator, set from an SSO session ------------

/** What the account of a live full SSO session has, or undefined when the session is not one. */
export async function ssoAccountState(
  db: Kysely<Database>,
  tokenHash: string,
): Promise<{ passwordHash: string | null; hasTotp: boolean; superAdminByGroup: boolean } | undefined> {
  const result = await sql<{ password_hash: string | null; has_totp: boolean; superadmin_by_group: boolean }>`
    select password_hash, has_totp, superadmin_by_group from kinship_auth.sso_account_state(${tokenHash})`.execute(db);
  const row = result.rows[0];
  return row
    ? { passwordHash: row.password_hash, hasTotp: row.has_totp, superAdminByGroup: row.superadmin_by_group }
    : undefined;
}

/** Sets the local password from an SSO session. False: not an SSO session. Ends no session. */
export async function ssoSetLocalPassword(
  db: Kysely<Database>,
  tokenHash: string,
  passwordHash: string,
): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`
    select kinship_auth.sso_set_local_password(${tokenHash}, ${passwordHash}) as ok`.execute(db);
  return result.rows[0]?.ok === true;
}

/** Keeps a new secret as the pending one. False: this session may not set one up. */
export async function ssoBeginTotpSetup(db: Kysely<Database>, tokenHash: string, secret: string): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`
    select kinship_auth.sso_begin_totp_setup(${tokenHash}, ${secret}) as ok`.execute(db);
  return result.rows[0]?.ok === true;
}

/** The pending secret this SSO session is setting up, or undefined. */
export async function ssoPendingTotpSetup(
  db: Kysely<Database>,
  tokenHash: string,
): Promise<{ userId: string; secret: string } | undefined> {
  const result = await sql<{ user_id: string; pending_secret: string }>`
    select user_id, pending_secret from kinship_auth.sso_pending_totp_setup(${tokenHash})`.execute(db);
  const row = result.rows[0];
  return row ? { userId: row.user_id, secret: row.pending_secret } : undefined;
}

/**
 * The first code was right: the authenticator is live, the recovery codes are stored, the session gets a new token, and the
 * account becomes a SuperAdmin when THIS session's groups say so. Undefined: the pending secret changed, or not allowed.
 */
export async function ssoConfirmTotpSetup(
  db: Kysely<Database>,
  input: {
    tokenHash: string;
    pendingSecret: string;
    step: number;
    codes: { lookup: string; hash: string }[];
    newTokenHash: string;
    idleSeconds: number;
    maxSeconds: number;
  },
): Promise<{ expiresAt: Date; promoted: boolean } | undefined> {
  const result = await sql<{ expires_at: Date; promoted: boolean }>`
    select expires_at, promoted from kinship_auth.sso_confirm_totp_setup(
      ${input.tokenHash}, ${input.pendingSecret}, ${input.step}::bigint, ${JSON.stringify(input.codes)}::jsonb,
      ${input.newTokenHash}, ${input.idleSeconds}, ${input.maxSeconds})`.execute(db);
  const row = result.rows[0];
  return row ? { expiresAt: row.expires_at, promoted: row.promoted } : undefined;
}
