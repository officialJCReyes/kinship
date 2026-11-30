// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The step 54 email flows under test: an app with a mail service on a memory transport (nothing leaves the process), the
// Hale accounts signed in, the log lines kept, and a way to read the link out of a sent email.
import { PassThrough } from 'node:stream';
import { sql } from 'kysely';
import type { MailConfig } from '../../src/config.js';
import type { AppOptions } from '../../src/app.js';
import { createMailService } from '../../src/mail/outbox.js';
import type { MailService } from '../../src/mail/outbox.js';
import type { OutgoingMail } from '../../src/mail/transport.js';
import { createTestApp } from './app.js';
import type { TestApp } from './app.js';
import { oidcSessionCookie } from './mock-oidc.js';
import { buildFamily, signInAll } from './family.js';
import type { Family } from './family.js';
import { memoryTransport } from './fake-mail.js';
import type { MemoryTransport } from './fake-mail.js';

export const PUBLIC_URL = 'https://tree.hale.example';
export const MAIL_ON: MailConfig = {
  provider: 'resend',
  from: 'Hale Family Tree <tree@hale.example>',
  resendApiKey: 're_flow_test_key_1',
};

export interface FlowSetup {
  t: TestApp;
  family: Family;
  as: Awaited<ReturnType<typeof signInAll>>;
  transport: MemoryTransport;
  mail: MailService;
  /** Everything the api logged, as text. */
  logText: () => string;
  /** Sends what is queued (as the job would) and returns what went out since the last call. */
  flush: () => Promise<OutgoingMail[]>;
  close: () => Promise<void>;
}

export async function flowSetup(
  options: { config?: MailConfig; app?: Partial<AppOptions>; now?: () => Date } = {},
): Promise<FlowSetup> {
  const transport = memoryTransport();
  const holder: { t?: TestApp } = {};
  const mail = createMailService({
    config: options.config ?? MAIL_ON,
    ownerDb: () => holder.t!.owner,
    transport,
    log: () => undefined,
    ...(options.now ? { now: options.now } : {}),
  });
  const stream = new PassThrough();
  let logged = '';
  stream.on('data', (chunk: Buffer) => (logged += chunk.toString('utf8')));
  const t = await createTestApp({
    mail,
    publicUrl: PUBLIC_URL,
    logLevel: 'info',
    logStream: stream,
    ...options.app,
  });
  holder.t = t;
  const family = await buildFamily(t.owner);
  await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(t.owner);
  // While single sign-on is on there is no password sign-in: each account gets an SSO session (made as the owner).
  const as = await signInAll(
    t.app,
    family,
    options.app?.oidc ? (account) => oidcSessionCookie(t.owner, account.id) : undefined,
  );
  let seen = 0;
  return {
    t,
    family,
    as,
    transport,
    mail,
    logText: () => logged,
    async flush() {
      await mail.idle();
      await mail.drain();
      const fresh = transport.sent.slice(seen);
      seen = transport.sent.length;
      return fresh;
    },
    async close() {
      await mail.close();
      await t.close();
    },
  };
}

/** The token of the /invite#, /reset# or /secure# link in a sent email's text (and checks the html has the same link). */
export function linkIn(mail: OutgoingMail | undefined, page: 'invite' | 'reset' | 'secure'): string {
  if (!mail) throw new Error('no email');
  const escaped = PUBLIC_URL.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const pattern = new RegExp(`${escaped}/${page}#([A-Za-z0-9_-]{43})`);
  const match = pattern.exec(mail.text);
  if (!match?.[1]) throw new Error(`no /${page}# link in the email: ${mail.subject}`);
  if (mail.html !== null && !mail.html.includes(`${PUBLIC_URL}/${page}#${match[1]}`))
    throw new Error('html link differs');
  return match[1];
}

export interface OutboxRow {
  id: string;
  template: string;
  to_address: string;
  status: string;
  link_token_hash: string | null;
  last_error: string | null;
}

export async function outbox(t: TestApp): Promise<OutboxRow[]> {
  return (
    await sql<OutboxRow>`
      select id, template, to_address, status, link_token_hash, last_error from mail_outbox order by created_at, id`.execute(
      t.owner,
    )
  ).rows;
}
