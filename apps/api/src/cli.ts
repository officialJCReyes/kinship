// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The `kinship` command, for whoever runs the server. It is not reachable over
// HTTP: it only exists inside the api container, and it connects to the
// database with the owner role from the container's own settings.
//
//   docker compose exec -it api kinship set-password you@example.com
//   docker compose exec api kinship reset-totp you@example.com
import { pathToFileURL } from 'node:url';
import { sql } from 'kysely';
import { ConfigError, loadConfig } from './config.js';
import { createOwnerDb } from './db.js';
import type { UntypedDb } from './db.js';
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './auth/passwords.js';
import { BACKUP_USAGE, runBackupCommand } from './cli-backup.js';
import type { BackupCliDeps } from './cli-backup.js';
import type { Kysely } from 'kysely';
import type { Database } from './db.js';
import { queuePasswordChanged } from './mail/flows.js';
import type { FlowDeps } from './mail/flows.js';
import { createMailService } from './mail/outbox.js';

export interface CliDeps {
  /** Opens the owner connection. Called only for commands that need the database. */
  openDb: () => UntypedDb;
  /** Asks for a new password (twice when typed by a person). Never takes it from the command line. */
  readPassword: (options: { fromStdin: boolean }) => Promise<string>;
  out: (text: string) => void;
  err: (text: string) => void;
  /** What the backup commands use (the full configuration, the tools, a way to ask for a passphrase). */
  backup?: Partial<BackupCliDeps>;
  /**
   * Email, for the "password changed" notice (step 54). Undefined or not set up: no notice. The notice is queued in the same
   * transaction as the change; the api's job runner sends it within a minute (this command does not send email itself).
   */
  mail?: () => FlowDeps;
}

const USAGE = `Usage:
  kinship set-password <email>                  ask for a new password (typed twice, not shown)
  kinship set-password <email> --password-stdin  read the new password from standard input
  kinship reset-totp <email>                    turn off two-step sign-in for an account (a lost phone, no recovery code)
${BACKUP_USAGE}

set-password sets a new password for an account, signs it out everywhere, retires its open set-password and secure links,
and unlocks it if "Secure my account" locked it. When email is set up, the account's owner gets the "password changed" notice.
For when someone is locked out and email recovery is not available.

reset-totp deletes an account's authenticator (also one being set up), its recovery codes and every session. Its next
sign-in sets up a new authenticator: until then, its password alone reaches that setup page, so sign in and set it up at once.`;

const BACKUP_COMMANDS = ['backup', 'backup-list', 'backup-verify', 'backup-decrypt', 'restore'];

/**
 * Sets a new password hash, removes all of the account's sessions, retires its open set-password and secure links and clears a
 * "Secure my account" lock. Returns the account's id and whether it was locked, or undefined when there is no such account.
 */
export async function changeUserPassword(
  db: UntypedDb,
  email: string,
  passwordHash: string,
): Promise<{ id: string; wasLocked: boolean } | undefined> {
  const result = await sql<{ id: string; was_locked: boolean }>`
    with before as (
      select id, password_locked_at is not null as was_locked from users where email = lower(${email.trim()}) for update
    ), changed as (
      update users
         set password_hash = ${passwordHash}, password_changed_at = now(), password_changed_via = 'cli',
             password_locked_at = null, updated_at = now()
       where id in (select id from before)
      returning id
    ), signed_out as (
      delete from sessions where user_id in (select id from changed)
    ), links_retired as (
      update account_links set revoked_at = now()
       where kind in ('reset', 'secure') and accepted_at is null and revoked_at is null
         and user_id in (select id from changed)
    )
    select c.id, b.was_locked from changed c join before b on b.id = c.id`.execute(db);
  const row = result.rows[0];
  return row ? { id: row.id, wasLocked: row.was_locked } : undefined;
}

/**
 * Turns off two-step sign-in for an account (step 55, ADR 0043): its live and pending secrets, its recovery codes and every
 * session are deleted, in one statement. Returns the account's role, or undefined when there is no such account.
 */
export async function resetTotp(
  db: UntypedDb,
  email: string,
): Promise<{ role: string; hadTotp: boolean; hasPassword: boolean } | undefined> {
  const result = await sql<{ role: string; had_totp: boolean; has_password: boolean }>`
    with target as (
      select id, role, password_hash is not null as has_password from users where email = lower(${email.trim()}) for update
    ), had as (
      select exists (select 1 from user_totp t join target on t.user_id = target.id where t.secret is not null) as had_totp
    ), secrets as (
      delete from user_totp where user_id in (select id from target)
    ), codes as (
      delete from user_recovery_codes where user_id in (select id from target)
    ), signed_out as (
      delete from sessions where user_id in (select id from target)
    )
    select target.role, had.had_totp, target.has_password from target, had`.execute(db);
  const row = result.rows[0];
  return row ? { role: row.role, hadTotp: row.had_totp, hasPassword: row.has_password } : undefined;
}

async function runResetTotp(rest: string[], deps: CliDeps): Promise<number> {
  const email = rest[0];
  if (email === undefined || rest.length !== 1 || email.startsWith('--')) {
    deps.err(USAGE);
    return 2;
  }
  const db = deps.openDb();
  let done: Awaited<ReturnType<typeof resetTotp>>;
  try {
    done = await db.transaction().execute((trx) => resetTotp(trx, email));
  } finally {
    await db.destroy();
  }
  const shown = email.trim().toLowerCase();
  if (!done) {
    deps.err(`There is no account with the email ${email}.`);
    return 1;
  }
  deps.out(
    done.hadTotp
      ? `Two-step sign-in was reset for ${shown}: its authenticator and recovery codes are gone, and it was signed out everywhere.`
      : `${shown} had no authenticator set up. Anything half set up was removed, and it was signed out everywhere.`,
  );
  if (!done.hasPassword) {
    // An account made by single sign-on (step 56): no local password, so no local sign-in until one is set.
    deps.out(
      `${shown} has no local password (it signs in with single sign-on). To sign it in locally, set one first: kinship set-password ${shown}`,
    );
  } else if (done.role === 'superadmin') {
    deps.out(
      'Sign in as that account now and set up a new authenticator at once: until then, its password alone reaches that setup page.',
    );
  } else {
    deps.out('That account is not a SuperAdmin, so it signs in with its password only.');
  }
  return 0;
}

/** Sets a new password hash and removes all of the account's sessions. Returns false when no such account. */
export async function setUserPassword(db: UntypedDb, email: string, passwordHash: string): Promise<boolean> {
  return (await changeUserPassword(db, email, passwordHash)) !== undefined;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== undefined && BACKUP_COMMANDS.includes(command)) {
    return runBackupCommand(command, rest, { out: deps.out, err: deps.err, ...deps.backup });
  }
  if (command === 'reset-totp') return runResetTotp(rest, deps);
  if (command !== 'set-password') {
    deps.err(
      command === undefined || command === '--help' || command === 'help'
        ? USAGE
        : `Unknown command: ${command}\n\n${USAGE}`,
    );
    return command === '--help' || command === 'help' ? 0 : 2;
  }

  const fromStdin = rest.includes('--password-stdin');
  const positional = rest.filter((arg) => !arg.startsWith('--'));
  const unknownFlags = rest.filter((arg) => arg.startsWith('--') && arg !== '--password-stdin');
  const email = positional[0];
  if (email === undefined || positional.length !== 1 || unknownFlags.length > 0) {
    deps.err(USAGE);
    return 2;
  }

  const password = await deps.readPassword({ fromStdin });
  if (password.length < MIN_PASSWORD_LENGTH) {
    deps.err(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    return 1;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    deps.err(`The password must be at most ${MAX_PASSWORD_LENGTH} characters.`);
    return 1;
  }

  const db = deps.openDb();
  const passwordHash = await hashPassword(password);
  let done: { id: string; wasLocked: boolean; noticed: boolean; disabled: boolean } | undefined;
  try {
    done = await db.transaction().execute(async (trx) => {
      const changed = await changeUserPassword(trx, email, passwordHash);
      if (!changed) return undefined;
      const flow = deps.mail?.();
      // The notice, in the same transaction (issue_secure_link only works right after the change). As the owner role.
      const noticed = flow
        ? (await queuePasswordChanged(trx as unknown as Kysely<Database>, flow, changed.id, new Date())) !== undefined
        : false;
      const state = await sql<{ disabled_at: Date | null }>`
        select disabled_at from users where id = ${changed.id}`.execute(trx);
      return { ...changed, noticed, disabled: state.rows[0]?.disabled_at != null };
    });
  } finally {
    await db.destroy();
  }
  if (!done) {
    deps.err(`There is no account with the email ${email}.`);
    return 1;
  }
  deps.out(`Password changed for ${email.trim().toLowerCase()}. That account was signed out everywhere.`);
  if (done.wasLocked) deps.out('That account was locked by "Secure my account". The new password unlocks it.');
  if (done.noticed) deps.out('Its owner will get a "password changed" email within a minute or two.');
  if (done.disabled)
    deps.out('That account is disabled. It cannot sign in until an admin enables it in Admin → Users.');
  return 0;
}

/** Reads a line from a terminal without showing it. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\u0003') {
          cleanup();
          reject(new Error('cancelled'));
          return;
        }
        if (char === '\r' || char === '\n' || char === '\u0004') {
          cleanup();
          stderr.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
    };
    stdin.on('data', onData);
  });
}

async function readStdin(): Promise<string> {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk as string;
  return data.replace(/\r?\n$/, '');
}

async function main(): Promise<void> {
  const deps: CliDeps = {
    openDb: () => createOwnerDb(loadConfig().db),
    mail: () => {
      const config = loadConfig();
      // Queueing only: the service never sends from here (no drain, no kick), so it needs no connection of its own.
      return { mail: createMailService({ config: config.mail, log: () => {} }), publicUrl: config.publicUrl };
    },
    readPassword: async ({ fromStdin }) => {
      if (fromStdin) return readStdin();
      if (!process.stdin.isTTY) {
        throw new Error('No terminal to ask on. Run with -it, or pass --password-stdin and pipe the password in.');
      }
      const first = await readHidden('New password: ');
      const second = await readHidden('Type it again: ');
      if (first !== second) throw new Error('The two passwords are not the same.');
      return first;
    },
    out: (text) => console.log(text),
    err: (text) => console.error(text),
    backup: {
      askPassphrase: async () => {
        if (!process.stdin.isTTY)
          throw new Error('No terminal to ask on. Set BACKUP_PASSPHRASE or use --passphrase-file.');
        return readHidden('Backup passphrase: ');
      },
      ask: async (question) => {
        if (!process.stdin.isTTY) return null;
        process.stderr.write(question);
        const reader = (await import('node:readline')).createInterface({ input: process.stdin });
        return new Promise<string>((resolve) =>
          reader.once('line', (line) => {
            reader.close();
            resolve(line.trim());
          }),
        );
      },
    },
  };
  try {
    process.exitCode = await runCli(process.argv.slice(2), deps);
  } catch (error) {
    console.error(
      error instanceof ConfigError
        ? `Configuration error: ${error.message}`
        : error instanceof Error
          ? error.message
          : error,
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
