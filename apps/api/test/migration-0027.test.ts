// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0027: kinship_mail_enqueue() takes the time from its caller (ADR 0041, one clock for the outbox). A row queued
// before keeps its times; the 7-argument form is gone; the new one is for the app role only, stores the caller's time as due and
// created, and refuses no time at all rather than falling back to the database's clock.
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

const FILE = '0027_mail_enqueue_takes_the_time.sql';
const SIGNATURE = 'public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz, timestamptz)';

describe('migration 0027 on a database with a queued message (migrations 0001 to 0026)', () => {
  it('keeps the queued row, replaces the function, and stores the caller’s time', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 27);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0026_mail_outbox_and_templates');
      const family = await buildFamily(test.owner);
      const superId = family.account.superadmin.id;
      await withUserTransaction(app, superId, (trx) =>
        sql`select public.kinship_mail_enqueue('test', 'marcus@hale.example', null, 'Old row', 'x', null, null)`.execute(
          trx,
        ),
      );
      const outbox = async () =>
        (await sql`select * from mail_outbox order by created_at, id`.execute(test.owner)).rows;
      const queued = await outbox();
      expect(queued).toHaveLength(1);

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0027_mail_enqueue_takes_the_time']);
      expect((await sql`select schema_number from schema_info`.execute(test.owner)).rows).toEqual([
        { schema_number: 27 },
      ]);
      expect(await outbox()).toEqual(queued);

      // Only the new form exists, the app role may run it, and PUBLIC may not.
      const forms = await sql<{ args: string }>`
        select pg_get_function_identity_arguments(p.oid) as args from pg_proc p
         where p.proname = 'kinship_mail_enqueue'`.execute(test.owner);
      expect(forms.rows).toHaveLength(1);
      expect(forms.rows[0]?.args).toContain('p_now timestamp with time zone');
      const may = await sql<{ app: boolean; pub: boolean }>`
        select has_function_privilege(${test.config.appUser}, ${SIGNATURE}, 'EXECUTE') as app,
               has_function_privilege('public', ${SIGNATURE}, 'EXECUTE') as pub`.execute(test.owner);
      expect(may.rows[0]).toEqual({ app: true, pub: false });

      // The caller's time, a year from the database's: it is what the row is due and created at.
      const when = new Date(Date.now() + 365 * 86_400_000);
      const id = await withUserTransaction(app, superId, async (trx) => {
        const r = await sql<{ id: string }>`
          select public.kinship_mail_enqueue('test', 'marcus@hale.example', null, 'New row', 'x', null, null, ${when}) as id`.execute(
          trx,
        );
        return r.rows[0]!.id;
      });
      const row = await sql<{ next_attempt_at: Date; created_at: Date }>`
        select next_attempt_at, created_at from mail_outbox where id = ${id}`.execute(test.owner);
      expect(row.rows[0]).toEqual({ next_attempt_at: when, created_at: when });

      // No time is refused, never replaced by now().
      await expect(
        withUserTransaction(app, superId, (trx) =>
          sql`select public.kinship_mail_enqueue('test', 'marcus@hale.example', null, 'No time', 'x', null, null, null)`.execute(
            trx,
          ),
        ),
      ).rejects.toThrow(/next_attempt_at/);
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});
