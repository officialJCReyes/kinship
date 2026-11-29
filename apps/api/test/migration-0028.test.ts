// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0028 (step 54) on a database with open links and a queued email (migrations 0001 to 0027). Expand only: every row
// keeps its meaning, links open at the upgrade keep working as shown-once links (origin admin), the queued email is untouched,
// the new kind and columns are checked by the database, and the new functions are for the app role only.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { generateLinkToken, hashToken } from '../src/auth/tokens.js';
import { createAppDb } from '../src/db.js';
import { ensureAppRole } from '../src/migrations/roles.js';
import { runMigrations } from '../src/migrations/runner.js';
import { withUserTransaction } from '../src/request-context.js';
import { buildFamily } from './helpers/family.js';
import { createTestDatabase } from './helpers/db.js';
import { realMigrationsDir, removeMigrationsFrom, tempMigrationsDir } from './helpers/migrations-dir.js';

const FILE = '0028_email_flows.sql';
const NEW_FUNCTIONS = [
  'public.kinship_mail_enqueue(text, text, uuid, text, text, text, timestamptz, timestamptz, text)',
  'kinship_auth.list_link_mail()',
  'kinship_auth.request_password_reset(text, text)',
  'kinship_auth.issue_secure_link(uuid, text)',
  'kinship_auth.use_secure_link(text, text)',
];

describe('migration 0028 on a database with open links and a queued email (migrations 0001 to 0027)', () => {
  it('keeps every row and its meaning, and adds the secure kind, the origin, the lock and the outbox link', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 28);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0027_mail_enqueue_takes_the_time');
      const family = await buildFamily(test.owner);
      await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(test.owner);
      const superId = family.account.superadmin.id;

      // An open invitation and an open set-password link, as 0.3 made them (shown once), and a queued email.
      const invite = generateLinkToken();
      const reset = generateLinkToken();
      await withUserTransaction(app, superId, async (trx) => {
        await sql`select * from kinship_auth.create_invitation('nina@hale.example', 'user', null, 'Hi', ${hashToken(invite)})`.execute(
          trx,
        );
        await sql`select * from kinship_auth.create_reset_link(${family.account.member.id}::uuid, ${hashToken(reset)})`.execute(
          trx,
        );
        await sql`select public.kinship_mail_enqueue('test', 'marcus@hale.example', null, 'Old row', 'x', null, null, now())`.execute(
          trx,
        );
      });
      await sql`update users set password_changed_via = 'self' where id = ${family.account.user.id}`.execute(
        test.owner,
      );
      const links = async () =>
        (
          await sql`select id, kind, token_hash, expires_at, email, role, user_id, note from account_links order by kind`.execute(
            test.owner,
          )
        ).rows;
      const outbox = async () =>
        (
          await sql`select id, template, status, subject, next_attempt_at, created_at from mail_outbox order by id`.execute(
            test.owner,
          )
        ).rows;
      const linksBefore = await links();
      const outboxBefore = await outbox();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0028_email_flows']);
      expect((await sql`select schema_number from schema_info`.execute(test.owner)).rows).toEqual([
        { schema_number: 28 },
      ]);

      // Nothing changed meaning; the links are now origin admin (shown once), the email is as it was.
      expect(await links()).toEqual(linksBefore);
      expect(await outbox()).toEqual(outboxBefore);
      expect((await sql`select distinct origin from account_links`.execute(test.owner)).rows).toEqual([
        { origin: 'admin' },
      ]);
      expect((await sql`select link_token_hash from mail_outbox`.execute(test.owner)).rows).toEqual([
        { link_token_hash: null },
      ]);
      expect(
        (await sql`select count(*)::int as n from users where password_locked_at is not null`.execute(test.owner)).rows,
      ).toEqual([{ n: 0 }]);

      // Both links still work.
      for (const token of [invite, reset]) {
        const found = await sql`select kind from kinship_auth.lookup_link(${hashToken(token)})`.execute(app);
        expect(found.rows).toHaveLength(1);
      }

      // The database checks the new values.
      await expect(
        sql`update users set password_changed_via = 'reset_email' where id = ${family.account.user.id}`.execute(
          test.owner,
        ),
      ).resolves.toBeDefined();
      await expect(
        sql`update users set password_changed_via = 'magic' where id = ${family.account.user.id}`.execute(test.owner),
      ).rejects.toThrow(/users_password_changed_via/);
      await expect(
        sql`insert into account_links (kind, token_hash, expires_at, email, role, origin)
            values ('secure', ${'b'.repeat(64)}, now(), 'x@hale.example', 'user', 'email')`.execute(test.owner),
      ).rejects.toThrow(/account_links_shape/);
      await expect(
        sql`insert into account_links (kind, token_hash, expires_at, email, role, origin)
            values ('invite', ${'c'.repeat(64)}, now(), 'y@hale.example', 'user', 'email')`.execute(test.owner),
      ).rejects.toThrow(/account_links_shape/);
      await expect(
        sql`insert into account_links (kind, token_hash, expires_at, user_id, origin)
            values ('other', ${'d'.repeat(64)}, now(), ${superId}, 'admin')`.execute(test.owner),
      ).rejects.toThrow(/account_links_kind/);
      await expect(sql`update mail_outbox set link_token_hash = 'not a hash'`.execute(test.owner)).rejects.toThrow(
        /link_token_hash/,
      );
      // One open secure link per account.
      const secure = (hash: string) =>
        sql`insert into account_links (kind, token_hash, expires_at, user_id, origin)
            values ('secure', ${hash}, now() + interval '7 days', ${superId}, 'email')`.execute(test.owner);
      await secure('e'.repeat(64));
      await expect(secure('f'.repeat(64))).rejects.toThrow(/account_links_open_secure/);

      // The new functions: the app role may run them, PUBLIC may not.
      for (const fn of NEW_FUNCTIONS) {
        const may = await sql<{ app: boolean; pub: boolean }>`
          select has_function_privilege(${test.config.appUser}, ${fn}, 'EXECUTE') as app,
                 has_function_privilege('public', ${fn}, 'EXECUTE') as pub`.execute(test.owner);
        expect(may.rows[0], fn).toEqual({ app: true, pub: false });
      }
      // The 8-argument enqueue stays (expand only).
      const forms = await sql`select 1 from pg_proc where proname = 'kinship_mail_enqueue'`.execute(test.owner);
      expect(forms.rows).toHaveLength(2);
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});
