// SPDX-License-Identifier: AGPL-3.0-or-later
//
// users.password_hash is NULL for an account made through single sign-on (migration 0031). Every route that checks a password
// reads it through find_login, which gives no row for such an account: the sign-in takes the same path as an unknown address
// (one dummy argon2 check, the same answer), and every "type your password again" (Change password, a new authenticator, a
// backup download ticket) says invalid_current_password. Nothing throws on the NULL.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as passwordModule from '../src/auth/passwords.js';
import type { Scheduler } from '../src/backup/scheduler.js';
import { createTestApp, insertUser, post } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';

vi.mock('../src/auth/passwords.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/auth/passwords.js')>();
  return { ...original, verifyPassword: vi.fn(original.verifyPassword) };
});
const DUMMY = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/;

let t: TestApp;
let dir: string;
let ines: string;
let cookie: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kinship-nullpw-'));
  t = await createTestApp({ backups: { scheduler: {} as Scheduler, dir } });
  ines = await insertUser(t.owner, { email: 'ines@hale.example', role: 'superadmin' });
  await sql`update users set password_hash = null where id = ${ines}`.execute(t.owner);
  await sql`insert into user_totp (user_id, secret, confirmed_at) values (${ines}, 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', now())`.execute(
    t.owner,
  );
  // A full PASSWORD session for the account (made as the owner): the routes must cope even with this state.
  await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at)
            values (${ines}, encode(sha256(convert_to('ines-session', 'UTF8')), 'hex'), now() + interval '1 hour',
                    now() + interval '1 day')`.execute(t.owner);
  cookie = 'kinship_session=ines-session';
});
afterAll(async () => {
  await t.close();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => vi.mocked(passwordModule.verifyPassword).mockClear());

describe('an account without a local password', () => {
  it('is no row for find_login', async () => {
    expect((await sql`select * from kinship_auth.find_login('ines@hale.example')`.execute(t.db)).rows).toEqual([]);
  });

  it('signs in like an unknown address: one dummy check, the same 401', async () => {
    const response = await post(t.app, '/api/auth/login', { email: 'ines@hale.example', password: 'anything at all' });
    const unknown = await post(t.app, '/api/auth/login', { email: 'nobody@hale.example', password: 'anything at all' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(unknown.json());
    const calls = vi.mocked(passwordModule.verifyPassword).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [hash] of calls) expect(hash).toMatch(DUMMY);
  });

  it('Change password, a new authenticator and a backup download ticket each say invalid_current_password', async () => {
    const change = await post(
      t.app,
      '/api/auth/password',
      { currentPassword: 'anything at all', newPassword: 'a new long password' },
      { cookie },
    );
    expect(change.statusCode).toBe(400);
    expect(change.json()).toEqual({ error: 'invalid_current_password' });
    const replace = await post(
      t.app,
      '/api/auth/totp/replace',
      { password: 'anything at all', code: '123456' },
      { cookie },
    );
    expect(replace.statusCode).toBe(400);
    expect(replace.json()).toEqual({ error: 'invalid_current_password' });
    const ticket = await post(
      t.app,
      '/api/admin/backups/download-ticket',
      { name: 'kinship-backup.tar.age', password: 'anything at all' },
      { cookie },
    );
    expect(ticket.statusCode).toBe(400);
    expect(ticket.json()).toEqual({ error: 'invalid_current_password' });
    // The hash is still NULL: nothing tried to rehash or write it.
    const row = await sql`select password_hash from users where id = ${ines}`.execute(t.owner);
    expect(row.rows).toEqual([{ password_hash: null }]);
  });
});
