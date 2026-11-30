// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0030 (step 55c, two-step sign-in in My settings) on a database at 0029 with an enrolled SuperAdmin. It adds
// functions only: no row changes, the live secret and the codes are as they were, the new functions are for the app role only
// (the internal ones for nobody), and each one refuses a session that is not a SuperAdmin's full session.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { createAppDb } from '../src/db.js';
import { ensureAppRole } from '../src/migrations/roles.js';
import { runMigrations } from '../src/migrations/runner.js';
import { buildFamily } from './helpers/family.js';
import { createTestDatabase } from './helpers/db.js';
import { realMigrationsDir, removeMigrationsFrom, tempMigrationsDir } from './helpers/migrations-dir.js';

const FILE = '0030_two_step_settings.sql';
const API_FUNCTIONS = [
  'kinship_auth.totp_status(text)',
  'kinship_auth.totp_signed_in(text)',
  'kinship_auth.recovery_code_signed_in(text, text)',
  'kinship_auth.regenerate_recovery_codes(text, bigint, text, jsonb)',
  'kinship_auth.begin_replacement(text, bigint, text, text)',
];
const INTERNAL_FUNCTIONS = [
  'kinship_auth.totp_full_session(text)',
  'kinship_auth.spend_second_factor(uuid, bigint, text)',
];
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

describe('migration 0030 on a database with an enrolled SuperAdmin (migrations 0001 to 0029)', () => {
  it('changes no row, and its functions answer only a SuperAdmin full session', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 30);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0029_two_step_sign_in');
      const family = await buildFamily(test.owner);
      const superId = family.account.superadmin.id;
      const memberId = family.account.member.id;
      await sql`insert into user_totp (user_id, secret, confirmed_at, last_step)
                values (${superId}, ${SECRET}, now(), 59000000)`.execute(test.owner);
      await sql`insert into user_recovery_codes (user_id, lookup, code_hash)
                values (${superId}, 'ABCD', '$argon2id$v=19$x')`.execute(test.owner);
      // A full session for the SuperAdmin (made by the owner: a code step already passed), and one for the Member.
      await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at, stage) values
                (${superId}, 'super-full', now() + interval '1 hour', now() + interval '1 day', 'full'),
                (${superId}, 'super-totp', now() + interval '10 minutes', now() + interval '10 minutes', 'totp'),
                (${memberId}, 'member-full', now() + interval '1 hour', now() + interval '1 day', 'full')`.execute(
        test.owner,
      );
      const snapshot = async () =>
        (
          await sql`select (select json_agg(t) from user_totp t) as totp,
                           (select json_agg(c) from user_recovery_codes c) as codes,
                           (select count(*) from sessions) as sessions`.execute(test.owner)
        ).rows[0];
      const before0030 = await snapshot();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0030_two_step_settings']);
      expect(await snapshot()).toEqual(before0030);

      for (const fn of API_FUNCTIONS) {
        const may = await sql<{ app: boolean; pub: boolean }>`
          select has_function_privilege(${test.config.appUser}, ${fn}, 'EXECUTE') as app,
                 has_function_privilege('public', ${fn}, 'EXECUTE') as pub`.execute(test.owner);
        expect(may.rows[0], fn).toEqual({ app: true, pub: false });
      }
      for (const fn of INTERNAL_FUNCTIONS) {
        const may = await sql<{ app: boolean; pub: boolean }>`
          select has_function_privilege(${test.config.appUser}, ${fn}, 'EXECUTE') as app,
                 has_function_privilege('public', ${fn}, 'EXECUTE') as pub`.execute(test.owner);
        expect(may.rows[0], fn).toEqual({ app: false, pub: false });
      }

      // The SuperAdmin's full session: the status and the secret.
      const status = await sql<{ codes_left: number; replacement_pending: boolean }>`
        select codes_left, replacement_pending from kinship_auth.totp_status('super-full')`.execute(app);
      expect(status.rows).toEqual([{ codes_left: 1, replacement_pending: false }]);
      // A session waiting for its code, and a Member's session: nothing.
      for (const token of ['super-totp', 'member-full']) {
        expect((await sql`select * from kinship_auth.totp_status(${token})`.execute(app)).rows, token).toEqual([]);
        expect((await sql`select * from kinship_auth.totp_signed_in(${token})`.execute(app)).rows, token).toEqual([]);
        const begun = await sql<{ ok: boolean }>`
          select kinship_auth.begin_replacement(${token}, 59000001, null, ${SECRET}) as ok`.execute(app);
        expect(begun.rows, token).toEqual([{ ok: false }]);
      }
      // A step at or before the last one used is refused; a later one is spent once.
      const replace = (step: number) =>
        sql<{
          ok: boolean;
        }>`select kinship_auth.begin_replacement('super-full', ${step}::bigint, null, ${SECRET}) as ok`.execute(app);
      expect((await replace(59000000)).rows).toEqual([{ ok: false }]);
      expect((await replace(59000001)).rows).toEqual([{ ok: true }]);
      expect((await replace(59000001)).rows).toEqual([{ ok: false }]);
      const row = await sql`select secret, pending_secret, last_step from user_totp`.execute(test.owner);
      expect(row.rows).toEqual([{ secret: SECRET, pending_secret: SECRET, last_step: '59000001' }]);
      // Ten codes or none; a step or a lookup, not both.
      await expect(
        sql`select kinship_auth.regenerate_recovery_codes('super-full', null, 'ABCD', '[]'::jsonb)`.execute(app),
      ).rejects.toThrow(/ten recovery codes/);
      await expect(
        sql`select kinship_auth.begin_replacement('super-full', 59000002, 'ABCD', ${SECRET})`.execute(app),
      ).rejects.toThrow(/not both/);
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});
