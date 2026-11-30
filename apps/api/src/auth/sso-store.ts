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
