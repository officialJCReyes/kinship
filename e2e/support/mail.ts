// SPDX-License-Identifier: AGPL-3.0-or-later
// Reads what the SMTP catcher (smtp-catcher.ts) caught. A test asks for the next message to an address; if none arrives in
// MAIL_WAIT_MS the test FAILS, and the failure carries the outbox's own account of its latest messages (status, attempts and
// the cleaned error), so a sender that never sent is never mistaken for a slow one.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaughtMail } from './smtp-catcher.js';
import { BASE_URL, MAIL_DIR, dbExec } from './stack.js';

/** How long a test waits for a message before it fails. The sender is kicked at once; this is for a slow CI runner. */
export const MAIL_WAIT_MS = 20_000;

export interface ReadMail {
  to: string[];
  subject: string;
  /** The plain-text part, decoded. */
  text: string;
  /** The first KinShip link in it: /invite#, /reset# or /secure#, with its token. */
  link: { kind: 'invite' | 'reset' | 'secure'; token: string; url: string } | null;
  file: string;
}

function decode(body: string, encoding: string): string {
  if (encoding === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') {
    const bytes = body
      .replace(/=\r\n/g, '')
      .replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    return Buffer.from(bytes, 'latin1').toString('utf8');
  }
  return body;
}

function split(raw: string): { headers: string; body: string } {
  const at = raw.indexOf('\r\n\r\n');
  return at < 0 ? { headers: raw, body: '' } : { headers: raw.slice(0, at), body: raw.slice(at + 4) };
}

const header = (headers: string, name: string): string =>
  new RegExp(`^${name}:\\s*((?:.*)(?:\\r\\n[ \\t].*)*)`, 'im').exec(headers)?.[1]?.replace(/\r\n[ \t]+/g, ' ') ?? '';

/** The text/plain part of a message (nodemailer sends multipart/alternative: text and HTML). */
function plainText(raw: string): string {
  const { headers, body } = split(raw);
  const type = header(headers, 'Content-Type');
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (!boundary) return decode(body, header(headers, 'Content-Transfer-Encoding').toLowerCase());
  for (const part of body.split(`--${boundary}`)) {
    const inner = split(part.replace(/^\r\n/, ''));
    if (
      /^text\/plain/i.test(header(inner.headers, 'Content-Type')) ||
      /multipart\//i.test(header(inner.headers, 'Content-Type'))
    ) {
      const text = plainText(part.replace(/^\r\n/, ''));
      if (text.trim() !== '') return text;
    }
  }
  return '';
}

function read(file: string): ReadMail {
  const caught = JSON.parse(readFileSync(join(MAIL_DIR, file), 'utf8')) as CaughtMail;
  const text = plainText(caught.raw);
  const escaped = BASE_URL.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const match = new RegExp(`${escaped}/(invite|reset|secure)#([A-Za-z0-9_-]+)`).exec(text);
  return {
    to: caught.to,
    subject: header(split(caught.raw).headers, 'Subject'),
    text,
    link: match ? { kind: match[1] as 'invite' | 'reset' | 'secure', token: match[2]!, url: match[0] } : null,
    file,
  };
}

/** The names of the messages caught so far, oldest first. Take this before an action, and pass it to nextMail as `seen`. */
export function caughtSoFar(): string[] {
  return existsSync(MAIL_DIR)
    ? readdirSync(MAIL_DIR)
        .filter((name) => name.endsWith('.json'))
        .sort()
    : [];
}

/** What the outbox says about its latest messages: put in a failure, so it says why nothing came. Addresses are left out. */
export function outboxStatus(): string {
  return dbExec(
    `select template || ' ' || status || ' attempts=' || attempts || coalesce(' error=' || last_error, '')
       from mail_outbox order by created_at desc limit 5`,
  );
}

/** Waits for the first message to `to` that was not in `seen`, with a link of `kind` when given. Fails after MAIL_WAIT_MS. */
export async function nextMail(
  to: string,
  seen: readonly string[],
  kind?: 'invite' | 'reset' | 'secure',
): Promise<ReadMail> {
  const deadline = Date.now() + MAIL_WAIT_MS;
  const before = new Set(seen);
  for (;;) {
    for (const file of caughtSoFar()) {
      if (before.has(file)) continue;
      const mail = read(file);
      if (mail.to.includes(to.toLowerCase()) && (kind === undefined || mail.link?.kind === kind)) return mail;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `no email${kind ? ` with a /${kind} link` : ''} to ${to} reached the SMTP catcher within ${MAIL_WAIT_MS / 1000} s.\n` +
          `The outbox's latest messages (newest first):\n${outboxStatus() || '(the outbox is empty)'}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
