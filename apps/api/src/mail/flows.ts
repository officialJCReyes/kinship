// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The emails of step 54 (ADR 0041, "Email flows"): an invitation, a set-password link, and the "password changed" notice with
// its "Secure my account" link. Each is queued in the transaction that makes its link (or changes the password), so it goes
// only if that change commits; the caller kicks the outbox after the commit.
//
// A link in an email is PUBLIC_URL + /invite#, /reset# or /secure# + the token: the token is in the fragment, so it never
// reaches a server log or a Referer. The outbox row records only the token's SHA-256 (link_token_hash), and the sender cancels
// a message whose link is no longer open.
import type { Kysely, Transaction } from 'kysely';
import type { Role } from '@kinship/shared';
import { issueSecureLink } from '../auth/links.js';
import type { LinkRecipient } from '../auth/links.js';
import { generateLinkToken, hashToken } from '../auth/tokens.js';
import type { Database } from '../db.js';
import { enqueueTemplate } from './enqueue.js';
import type { MailService } from './outbox.js';

type Db = Kysely<Database> | Transaction<Database>;

export interface FlowDeps {
  mail: MailService | undefined;
  /** PUBLIC_URL, without a trailing slash. */
  publicUrl: string;
  /** Single sign-on's provider name while it is on (step 56c): an invitation then says to continue with it. */
  ssoProviderName?: string | null;
}

/** The tree's name when the database has none to give (a fresh install has one from setup). */
const NO_TREE_NAME = 'family';

export type LinkPage = 'invite' | 'reset' | 'secure';

/** The address in an email: the page, then the token in the fragment. */
export function linkUrl(publicUrl: string, page: LinkPage, token: string): string {
  return `${publicUrl}/${page}#${token}`;
}

/** Is email set up? Then the flows here can send. */
export function mailReady(mail: MailService | undefined): mail is MailService {
  return mail?.isConfigured() === true;
}

/**
 * May "Forgot password?" send a reset email? Email must be set up, and sign-in must not be by single sign-on only (step 56
 * passes its OIDC setting; until then `sso` is always false).
 */
export function resetByEmailAvailable(options: { mail: MailService | undefined; sso: boolean }): boolean {
  return mailReady(options.mail) && !options.sso;
}

/** "Nov 28, 2026 at 5:42 PM UTC": the notice says when, in UTC, because the api has no reader's time zone to use. */
export function formatWhen(date: Date): string {
  const day = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(date);
  return `${day} at ${time} UTC`;
}

/** The invitation email for a link just made (or made again). Returns the outbox id. */
export async function queueInvitation(
  trx: Db,
  deps: FlowDeps & { mail: MailService },
  input: {
    to: string;
    token: string;
    inviter: string;
    tree: string | null;
    person: string | null;
    role: Exclude<Role, 'superadmin'>;
    note: string | null;
  },
): Promise<string> {
  return enqueueTemplate(trx, deps.mail, deps.publicUrl, {
    template: 'invitation',
    to: input.to,
    toUserId: null,
    params: {
      inviter: input.inviter,
      tree: input.tree ?? NO_TREE_NAME,
      person: input.person,
      role: input.role,
      expires: '7 days',
      link: linkUrl(deps.publicUrl, 'invite', input.token),
      note: input.note,
      // Chosen when the message is queued: an invitation sent while single sign-on is on is accepted through the provider.
      provider: deps.ssoProviderName ?? null,
    },
    linkTokenHash: hashToken(input.token),
  });
}

/** The set-password email (1 hour) for a link just made by "Forgot password?" or a secure link. Returns the outbox id. */
export async function queueReset(
  trx: Db,
  deps: FlowDeps & { mail: MailService },
  recipient: LinkRecipient,
  token: string,
): Promise<string> {
  return enqueueTemplate(trx, deps.mail, deps.publicUrl, {
    template: 'password_reset',
    to: recipient.email,
    toUserId: recipient.userId,
    params: {
      name: recipient.displayName,
      email: recipient.email,
      tree: recipient.treeName ?? NO_TREE_NAME,
      expires: '1 hour',
      link: linkUrl(deps.publicUrl, 'reset', token),
    },
    linkTokenHash: hashToken(token),
  });
}

/**
 * The "password changed" notice, with a fresh "Secure my account" link, for a password changed in this very transaction
 * (by the owner, an admin's set-password link, an emailed reset or the CLI; never setup or an accepted invitation). Nothing
 * when email is not set up. Returns the outbox id, or undefined when nothing was queued.
 *
 * The notice is not tied to its secure link: a security notice is always delivered, even when a newer notice has replaced
 * its button's link (that button then says the link no longer works, and the newest notice's works).
 */
export async function queuePasswordChanged(
  trx: Db,
  deps: FlowDeps,
  userId: string,
  when: Date,
): Promise<string | undefined> {
  const mail = deps.mail;
  if (!mailReady(mail)) return undefined;
  const token = generateLinkToken();
  const account = await issueSecureLink(trx, userId, hashToken(token));
  if (!account) return undefined;
  return enqueueTemplate(trx, mail, deps.publicUrl, {
    template: 'password_changed',
    to: account.email,
    toUserId: userId,
    params: {
      name: account.displayName,
      tree: account.treeName ?? NO_TREE_NAME,
      when: formatWhen(when),
      secureLink: linkUrl(deps.publicUrl, 'secure', token),
    },
  });
}
