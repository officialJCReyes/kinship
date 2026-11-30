// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The `kinship` command and an account without a local password (made through single sign-on, migration 0031): set-password
// gives it one (the break glass from the server shell), and reset-totp works and says the account has no password to sign
// in with.
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import type { CliDeps } from '../src/cli.js';
import { createOwnerDb } from '../src/db.js';
import { createTestApp, insertUser, login } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';

let t: TestApp;
let leo: string;
beforeAll(async () => {
  t = await createTestApp();
  leo = await insertUser(t.owner, { email: 'leo@hale.example', role: 'superadmin' });
  await sql`update users set password_hash = null where id = ${leo}`.execute(t.owner);
});
afterAll(async () => t.close());

function cli(password = 'a break glass password') {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    openDb: () => t.test.track(createOwnerDb(t.test.config)),
    readPassword: vi.fn(() => Promise.resolve(password)),
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  return { deps, out, err };
}

describe('kinship reset-totp and set-password on an account without a password', () => {
  it('reset-totp works and says to set a password first', async () => {
    await sql`insert into user_totp (user_id, secret, confirmed_at) values (${leo}, 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', now())`.execute(
      t.owner,
    );
    const { deps, out, err } = cli();
    expect(await runCli(['reset-totp', 'leo@hale.example'], deps)).toBe(0);
    expect(err).toEqual([]);
    expect(out.join('\n')).toContain('has no local password');
    expect(out.join('\n')).toContain('kinship set-password leo@hale.example');
    expect((await sql`select 1 from user_totp`.execute(t.owner)).rows).toEqual([]);
  });

  it('set-password gives it one, and it then signs in locally (SSO off)', async () => {
    expect((await login(t.app, 'leo@hale.example', 'a break glass password')).statusCode).toBe(401);
    const { deps, err } = cli();
    expect(await runCli(['set-password', 'leo@hale.example'], deps)).toBe(0);
    expect(err).toEqual([]);
    const row = await sql<{ via: string; hashed: boolean }>`
      select password_changed_via as via, password_hash like '$argon2id$%' as hashed from users where id = ${leo}`.execute(
      t.owner,
    );
    expect(row.rows).toEqual([{ via: 'cli', hashed: true }]);
    // A SuperAdmin: the password reaches the authenticator setup (the code step comes next), as for any SuperAdmin.
    const signed = await login(t.app, 'leo@hale.example', 'a break glass password');
    expect(signed.statusCode).toBe(200);
  });
});
