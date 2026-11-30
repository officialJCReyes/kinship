// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0029 (step 55, two-step sign-in) on a database with signed-in accounts and a queued email (migrations 0001 to 0028).
// Every row keeps its meaning; the SuperAdmins' sessions move to enrolment (10 minutes) and everyone else's stay signed in; the
// 8-argument enqueue that 0028 kept is gone, leaving one form (#302); the new tables are out of the app role's reach (no grant,
// row-level security with no policy) and the new functions are for the app role only, the internal ones for nobody.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { createAppDb } from '../src/db.js';
import { ensureAppRole } from '../src/migrations/roles.js';
import { runMigrations } from '../src/migrations/runner.js';
import { withUserTransaction } from '../src/request-context.js';
import { buildFamily } from './helpers/family.js';
import { createTestDatabase } from './helpers/db.js';
import { realMigrationsDir, removeMigrationsFrom, tempMigrationsDir } from './helpers/migrations-dir.js';

const FILE = '0029_two_step_sign_in.sql';
const API_FUNCTIONS = [
  'kinship_auth.create_session(uuid, text, integer, integer)',
  'kinship_auth.resolve_session(text, integer)',
  'kinship_auth.totp_for_session(text)',
  'kinship_auth.accept_totp_step(text, bigint, text, integer, integer)',
  'kinship_auth.recovery_code_for_session(text, text)',
  'kinship_auth.use_recovery_code(text, text, text, integer, integer)',
  'kinship_auth.begin_enrolment(text, text)',
  'kinship_auth.pending_enrolment(text)',
  'kinship_auth.confirm_enrolment(text, text, bigint, jsonb, text, integer, integer)',
  'kinship_auth.superadmins_without_totp()',
];
const INTERNAL_FUNCTIONS = [
  'kinship_auth.stage_for(uuid)',
  'kinship_auth.pending_seconds()',
  'kinship_auth.pending_session(text, text)',
  'kinship_auth.finish_session(uuid, uuid, text, integer, integer)',
  'kinship_auth.enrolling_session(text)',
  'kinship_auth.superadmin_sessions_need_totp()',
];

describe('migration 0029 on a database with signed-in accounts and a queued email (migrations 0001 to 0028)', () => {
  it('keeps every row, moves only the SuperAdmins to enrolment, drops the old enqueue and keeps the secrets unreachable', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 29);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0028_email_flows');
      const family = await buildFamily(test.owner);
      await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(test.owner);
      const superId = family.account.superadmin.id;
      const memberId = family.account.member.id;

      // Signed in as 0.4 before this migration made them: a SuperAdmin with two sessions, a Member with one.
      for (const [user, token] of [
        [superId, 'super-1'],
        [superId, 'super-2'],
        [memberId, 'member-1'],
      ] as const) {
        await sql`select * from kinship_auth.create_session(${user}::uuid, ${token}, 3600, 86400)`.execute(app);
      }
      // Both forms of the enqueue exist before (0028 kept the old one).
      const formsBefore = await sql`select 1 from pg_proc where proname = 'kinship_mail_enqueue'`.execute(test.owner);
      expect(formsBefore.rows).toHaveLength(2);
      await withUserTransaction(app, superId, (trx) =>
        sql`select public.kinship_mail_enqueue('test', 'marcus@hale.example', null, 'Old row', 'x', null, null, now(), null)`.execute(
          trx,
        ),
      );
      const counts = async () =>
        (
          await sql<{ users: string; sessions: string; outbox: string }>`
            select (select count(*) from users) as users, (select count(*) from sessions) as sessions,
                   (select count(*) from mail_outbox) as outbox`.execute(test.owner)
        ).rows[0];
      const countsBefore = await counts();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0029_two_step_sign_in']);
      expect(await counts()).toEqual(countsBefore);

      // The SuperAdmin's sessions wait for enrolment and end within 10 minutes; the Member's are untouched.
      const sessions = await sql<{ token_hash: string; stage: string; minutes: number }>`
        select token_hash, stage, extract(epoch from absolute_expires_at - now()) / 60 as minutes
          from sessions order by token_hash`.execute(test.owner);
      expect(sessions.rows.map((row) => [row.token_hash, row.stage])).toEqual([
        ['member-1', 'full'],
        ['super-1', 'enrol'],
        ['super-2', 'enrol'],
      ]);
      for (const row of sessions.rows.filter((r) => r.stage === 'enrol'))
        expect(Number(row.minutes)).toBeLessThanOrEqual(10);
      expect(Number(sessions.rows[0]!.minutes)).toBeGreaterThan(60 * 23);
      const resolved = await sql<{
        stage: string;
      }>`select stage from kinship_auth.resolve_session('super-1', 3600)`.execute(app);
      expect(resolved.rows).toEqual([{ stage: 'enrol' }]);
      // A new session follows the rule: a SuperAdmin waits for enrolment, a Member is signed in.
      const created = await sql<{ stage: string }>`
        select stage from kinship_auth.create_session(${superId}::uuid, 'super-3', 3600, 86400)
        union all select stage from kinship_auth.create_session(${memberId}::uuid, 'member-2', 3600, 86400)`.execute(
        app,
      );
      expect(created.rows).toEqual([{ stage: 'enrol' }, { stage: 'full' }]);

      // #302: one form of the enqueue left, the 9-argument one, and it still queues.
      const forms = await sql<{ args: string }>`
        select pg_get_function_identity_arguments(oid) as args from pg_proc where proname = 'kinship_mail_enqueue'`.execute(
        test.owner,
      );
      expect(forms.rows).toHaveLength(1);
      expect(forms.rows[0]!.args.split(',')).toHaveLength(9);
      // One form each of the replaced session functions too.
      for (const name of ['create_session', 'resolve_session']) {
        const found = await sql`select 1 from pg_proc where proname = ${name}`.execute(test.owner);
        expect(found.rows, name).toHaveLength(1);
      }

      // The new tables: no grant and row-level security for the app role, so nothing reads a secret directly.
      for (const table of ['user_totp', 'user_recovery_codes']) {
        const rights = await sql<{ any: boolean; rls: boolean }>`
          select has_table_privilege(${test.config.appUser}, ${table}, 'SELECT, INSERT, UPDATE, DELETE') as any,
                 relrowsecurity as rls
            from pg_class where relname = ${table}`.execute(test.owner);
        expect(rights.rows[0], table).toEqual({ any: false, rls: true });
        await expect(sql`select * from ${sql.table(table)}`.execute(app)).rejects.toThrow(/permission denied/);
      }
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
      // The list of SuperAdmins without an authenticator is for a signed-in SuperAdmin only.
      const without = await withUserTransaction(app, superId, (trx) =>
        sql<{ display_name: string }>`select display_name from kinship_auth.superadmins_without_totp()`.execute(trx),
      );
      expect(without.rows.length).toBeGreaterThan(0);
      await expect(
        withUserTransaction(app, memberId, (trx) =>
          sql`select * from kinship_auth.superadmins_without_totp()`.execute(trx),
        ),
      ).rejects.toThrow(/forbidden/);
      // The database checks the shape of what is stored.
      await expect(
        sql`insert into user_totp (user_id, secret) values (${memberId}, 'not base32!')`.execute(test.owner),
      ).rejects.toThrow(/check constraint/);
      await expect(
        sql`insert into user_recovery_codes (user_id, lookup, code_hash) values (${memberId}, 'AB0I', '$argon2id$x')`.execute(
          test.owner,
        ),
      ).rejects.toThrow(/check constraint/);
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});
