// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Role } from '@kinship/shared';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import type { Database } from '../db.js';

/**
 * Invitations and set-password links (migration 0011). The app role has no access to the account_links table;
 * everything goes through the SECURITY DEFINER functions in kinship_auth. The admin functions check who is asking
 * themselves, so they must run inside a user transaction (request.withTransaction). The public ones do not.
 */
type Db = Kysely<Database> | Transaction<Database>;

export interface Created {
  id: string;
  expiresAt: Date;
}

export async function createInvitation(
  trx: Db,
  input: { email: string; role: Role; personId: string | null; note: string | null; tokenHash: string },
): Promise<Created> {
  const result = await sql<{ id: string; expires_at: Date }>`
    select id, expires_at from kinship_auth.create_invitation(
      ${input.email}, ${input.role}, ${input.personId}::uuid, ${input.note}, ${input.tokenHash})`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('create_invitation returned nothing');
  return { id: row.id, expiresAt: row.expires_at };
}

export async function createResetLink(trx: Db, userId: string, tokenHash: string): Promise<Created> {
  const result = await sql<{ id: string; expires_at: Date }>`
    select id, expires_at from kinship_auth.create_reset_link(${userId}::uuid, ${tokenHash})`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('create_reset_link returned nothing');
  return { id: row.id, expiresAt: row.expires_at };
}

export async function regenerateLink(
  trx: Db,
  linkId: string,
  tokenHash: string,
): Promise<Created & { kind: 'invite' | 'reset' }> {
  const result = await sql<{ id: string; expires_at: Date; kind: 'invite' | 'reset' }>`
    select id, expires_at, kind from kinship_auth.regenerate_link(${linkId}::uuid, ${tokenHash})`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('regenerate_link returned nothing');
  return { id: row.id, expiresAt: row.expires_at, kind: row.kind };
}

export async function revokeLink(trx: Db, linkId: string): Promise<void> {
  await sql`select kinship_auth.revoke_link(${linkId}::uuid)`.execute(trx);
}

export interface OpenLinkRow {
  id: string;
  kind: 'invite' | 'reset';
  email: string | null;
  role: Role;
  person_id: string | null;
  note: string | null;
  user_id: string | null;
  created_at: Date;
  expires_at: Date;
  expired: boolean;
  created_by: string | null;
  created_by_name: string | null;
  can_manage: boolean;
}

export async function listOpenLinks(trx: Db): Promise<OpenLinkRow[]> {
  return (await sql<OpenLinkRow>`select * from kinship_auth.list_open_links()`.execute(trx)).rows;
}

export async function listInviters(trx: Db): Promise<Map<string, string | null>> {
  const result = await sql<{ user_id: string; invited_by_name: string | null }>`
    select user_id, invited_by_name from kinship_auth.list_inviters()`.execute(trx);
  return new Map(result.rows.map((row) => [row.user_id, row.invited_by_name]));
}

/** How an open link went out (migration 0028): its origin, and the latest email carrying its current token. */
export interface LinkMailRow {
  link_id: string;
  origin: 'admin' | 'email';
  mail_status: 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled' | null;
  mail_at: Date | null;
}

export async function listLinkMail(trx: Db): Promise<Map<string, LinkMailRow>> {
  const result = await sql<LinkMailRow>`select * from kinship_auth.list_link_mail()`.execute(trx);
  return new Map(result.rows.map((row) => [row.link_id, row]));
}

/** Who a link email goes to, and until when the link works. */
export interface LinkRecipient {
  userId: string;
  email: string;
  displayName: string;
  expiresAt: Date;
  /** The tree's name, for the email (the request has nobody signed in, so it cannot read it itself). */
  treeName: string | null;
}

/**
 * "Forgot password?" (migration 0028): for an enabled account with this address, replaces any open set-password link with a
 * 1-hour one and returns where to send it; for any other address, undefined and nothing changes.
 */
export async function requestPasswordReset(
  db: Db,
  email: string,
  tokenHash: string,
): Promise<LinkRecipient | undefined> {
  const result = await sql<{
    user_id: string;
    email: string;
    display_name: string;
    expires_at: Date;
    tree_name: string | null;
  }>`
    select user_id, email, display_name, expires_at, tree_name
      from kinship_auth.request_password_reset(${email}, ${tokenHash})`.execute(db);
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    expiresAt: row.expires_at,
    treeName: row.tree_name,
  };
}

/**
 * A "Secure my account" link for the "password changed" notice. Works only in the transaction that changed the password;
 * undefined otherwise (or for a disabled account).
 */
export async function issueSecureLink(
  db: Db,
  userId: string,
  tokenHash: string,
): Promise<Omit<LinkRecipient, 'userId'> | undefined> {
  const result = await sql<{ expires_at: Date; email: string; display_name: string; tree_name: string | null }>`
    select expires_at, email, display_name, tree_name
      from kinship_auth.issue_secure_link(${userId}::uuid, ${tokenHash})`.execute(db);
  const row = result.rows[0];
  if (!row) return undefined;
  return { email: row.email, displayName: row.display_name, expiresAt: row.expires_at, treeName: row.tree_name };
}

/**
 * Uses a secure link: signs the account out everywhere, locks it, and makes a 1-hour set-password link (resetTokenHash) to
 * email to it. A bad link raises invalid_link (KS030).
 */
export async function useSecureLink(db: Db, tokenHash: string, resetTokenHash: string): Promise<LinkRecipient> {
  const result = await sql<{
    user_id: string;
    email: string;
    display_name: string;
    reset_expires_at: Date;
    tree_name: string | null;
  }>`
    select user_id, email, display_name, reset_expires_at, tree_name
      from kinship_auth.use_secure_link(${tokenHash}, ${resetTokenHash})`.execute(db);
  const row = result.rows[0];
  if (!row) throw new Error('use_secure_link returned nothing');
  return {
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    expiresAt: row.reset_expires_at,
    treeName: row.tree_name,
  };
}

export type LinkRow =
  | {
      kind: 'invite';
      treeName: string | null;
      email: string;
      role: Role;
      personName: string | null;
      note: string | null;
      invitedBy: string | null;
      expiresAt: Date;
    }
  | { kind: 'reset' | 'secure'; treeName: string | null; displayName: string; expiresAt: Date };

/** What a link is, if it is still open. One indexed lookup; any bad link gives undefined. */
export async function lookupLink(db: Db, tokenHash: string): Promise<LinkRow | undefined> {
  const result = await sql<{
    kind: 'invite' | 'reset' | 'secure';
    tree_name: string | null;
    email: string | null;
    role: Role | null;
    person_given_name: string | null;
    person_surname: string | null;
    note: string | null;
    invited_by_name: string | null;
    display_name: string | null;
    expires_at: Date;
  }>`select * from kinship_auth.lookup_link(${tokenHash})`.execute(db);
  const row = result.rows[0];
  if (!row) return undefined;
  if (row.kind === 'reset' || row.kind === 'secure') {
    return { kind: row.kind, treeName: row.tree_name, displayName: row.display_name ?? '', expiresAt: row.expires_at };
  }
  const personName =
    row.person_given_name === null ? null : `${row.person_given_name} ${row.person_surname ?? ''}`.trim();
  return {
    kind: 'invite',
    treeName: row.tree_name,
    email: row.email ?? '',
    role: row.role ?? 'user',
    personName,
    note: row.note,
    invitedBy: row.invited_by_name,
    expiresAt: row.expires_at,
  };
}

export async function acceptInvitation(
  db: Db,
  input: { tokenHash: string; displayName: string | null; passwordHash: string },
): Promise<string> {
  const result = await sql<{ id: string }>`
    select kinship_auth.accept_invitation(${input.tokenHash}, ${input.displayName}, ${input.passwordHash}) as id`.execute(
    db,
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error('accept_invitation returned nothing');
  return id;
}

export async function acceptReset(db: Db, tokenHash: string, passwordHash: string): Promise<string> {
  const result = await sql<{ id: string }>`
    select kinship_auth.accept_reset(${tokenHash}, ${passwordHash}) as id`.execute(db);
  const id = result.rows[0]?.id;
  if (!id) throw new Error('accept_reset returned nothing');
  return id;
}

export interface LinkPreviewRow {
  account_role: Role;
  current_person_id: string | null;
  descendants_in_line: number;
  created_by_account_in_line: number;
  loses_edit: number;
}

/** What the account could edit after being linked to this person (advice; link_account_person checks again). Migration 0016. */
export async function linkPreview(trx: Db, userId: string, personId: string): Promise<LinkPreviewRow> {
  const result = await sql<LinkPreviewRow>`
    select account_role, current_person_id, descendants_in_line, created_by_account_in_line, loses_edit
      from kinship_auth.link_preview(${userId}::uuid, ${personId}::uuid)`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('link_preview returned nothing');
  return row;
}

/** Links, or changes the link; returns the person it was linked to before. */
export async function linkAccountPerson(
  trx: Db,
  userId: string,
  personId: string,
  expected: string | null,
): Promise<string | null> {
  const result = await sql<{ previous_person_id: string | null }>`
    select previous_person_id
      from kinship_auth.link_account_person(${userId}::uuid, ${personId}::uuid, ${expected}::uuid)`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('link_account_person returned nothing');
  return row.previous_person_id;
}

/** Removes the link; returns the person it was linked to. */
export async function unlinkAccountPerson(trx: Db, userId: string, expected: string): Promise<string | null> {
  const result = await sql<{ previous_person_id: string | null }>`
    select previous_person_id from kinship_auth.unlink_account_person(${userId}::uuid, ${expected}::uuid)`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('unlink_account_person returned nothing');
  return row.previous_person_id;
}

/** Changes the account's role (migration 0019); returns the role it had. `expected` is what the caller believed it was. */
export async function changeAccountRole(trx: Db, userId: string, role: Role, expected: Role): Promise<Role> {
  const result = await sql<{ previous_role: Role }>`
    select previous_role from kinship_auth.change_account_role(${userId}::uuid, ${role}, ${expected})`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('change_account_role returned nothing');
  return row.previous_role;
}

/** Disables the account: sessions deleted, open set-password link revoked (migration 0019). `changed` is false when it already was. */
export async function disableAccount(trx: Db, userId: string): Promise<{ changed: boolean; disabledAt: Date }> {
  const result = await sql<{ changed: boolean; disabled_at: Date }>`
    select changed, disabled_at from kinship_auth.disable_account(${userId}::uuid)`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('disable_account returned nothing');
  return { changed: row.changed, disabledAt: row.disabled_at };
}

/** Enables the account; `changed` is false when it was already active. */
export async function enableAccount(trx: Db, userId: string): Promise<boolean> {
  const result = await sql<{
    changed: boolean;
  }>`select changed from kinship_auth.enable_account(${userId}::uuid)`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('enable_account returned nothing');
  return row.changed;
}

/** Deletes a disabled account after the typed email matches (migration 0019). The linked person is never touched. */
export async function deleteAccount(trx: Db, userId: string, confirmEmail: string): Promise<void> {
  await sql`select kinship_auth.delete_account(${userId}::uuid, ${confirmEmail})`.execute(trx);
}

export interface DeletePreviewRow {
  account_role: Role;
  is_disabled: boolean;
  people_added: string;
}

/** Advice before a delete: the same checks as far as the hierarchy, then how many people the account added. */
export async function deletePreview(trx: Db, userId: string): Promise<DeletePreviewRow> {
  const result = await sql<DeletePreviewRow>`
    select account_role, is_disabled, people_added from kinship_auth.delete_preview(${userId}::uuid)`.execute(trx);
  const row = result.rows[0];
  if (!row) throw new Error('delete_preview returned nothing');
  return row;
}
