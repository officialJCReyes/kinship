// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0032 (step 56b): what Admin → Users and the account events need from single sign-on. Part one: on a database at
// 0031 with accounts, identities, sessions and events it changes no row, the two new functions are for the app role only,
// account_events_recent is gone and change_account_role has one form. Part two: the rules. sso_account_flags gives a SuperAdmin
// both flags, a Family Admin only the identity flag, anyone else nothing; change_account_role refuses an account whose role the
// provider sets only while the api says group mapping is on (and only for the configured issuer), with the last-SuperAdmin
// guard as before; account_events_page pages newest first with no row skipped or repeated, two events at the same moment
// included.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppDb } from '../src/db.js';
import type { Database } from '../src/db.js';
import { ensureAppRole } from '../src/migrations/roles.js';
import { runMigrations } from '../src/migrations/runner.js';
import { buildFamily } from './helpers/family.js';
import { createTestDatabase } from './helpers/db.js';
import type { TestDatabase } from './helpers/db.js';
import { realMigrationsDir, removeMigrationsFrom, tempMigrationsDir } from './helpers/migrations-dir.js';

const FILE = '0032_sso_admin_reads.sql';
const ISSUER = 'https://oidc.test';
const OTHER_ISSUER = 'https://other.oidc.test';
const NEW_FUNCTIONS = [
  'kinship_auth.sso_account_flags(text)',
  'kinship_auth.account_events_page(integer, timestamp with time zone, uuid)',
];

describe('migration 0032 on a database at 0031 with accounts, identities, sessions and events', () => {
  it('changes no row, grants the two new functions to the app role only, and leaves one form of each', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 32);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0031_single_sign_on');
      const family = await buildFamily(test.owner);
      const member = family.account.member.id;
      await sql`insert into user_identities (user_id, issuer, subject, group_roles) values
                (${member}, ${ISSUER}, 'leo-1', '{member}')`.execute(test.owner);
      await sql`insert into account_events (user_id, kind, detail, issuer) values
                (${member}, 'identity_linked', 'email', ${ISSUER})`.execute(test.owner);
      await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at, stage, auth_method,
                                      sso_group_roles)
                values (${member}, 'leo-sso', now() + interval '1 hour', now() + interval '1 day', 'full', 'oidc',
                        '{member}')`.execute(test.owner);
      const snapshot = async () =>
        (
          await sql`select (select json_agg(u order by u.id) from users u) as users,
                           (select json_agg(i order by i.id) from user_identities i) as identities,
                           (select json_agg(e order by e.id) from account_events e) as events,
                           (select json_agg(s order by s.token_hash) from sessions s) as sessions`.execute(test.owner)
        ).rows[0];
      const before0032 = await snapshot();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0032_sso_admin_reads']);
      expect(await snapshot()).toEqual(before0032);

      for (const fn of NEW_FUNCTIONS) {
        const may = await sql<{ app: boolean; pub: boolean }>`
          select has_function_privilege(${test.config.appUser}, ${fn}, 'EXECUTE') as app,
                 has_function_privilege('public', ${fn}, 'EXECUTE') as pub`.execute(test.owner);
        expect(may.rows[0], fn).toEqual({ app: true, pub: false });
      }
      // change_account_role keeps the rights it had in 0019.
      const role = await sql<{ app: boolean; pub: boolean }>`
        select has_function_privilege(${test.config.appUser}, 'kinship_auth.change_account_role(uuid, text, text)',
                                      'EXECUTE') as app,
               has_function_privilege('public', 'kinship_auth.change_account_role(uuid, text, text)', 'EXECUTE') as pub`.execute(
        test.owner,
      );
      expect(role.rows[0]).toEqual({ app: true, pub: false });
      const forms = await sql<{ name: string; n: number }>`
        select p.proname as name, count(*)::integer as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
         where s.nspname = 'kinship_auth'
           and p.proname in ('change_account_role', 'account_events_recent', 'account_events_page', 'sso_account_flags')
         group by p.proname order by p.proname`.execute(test.owner);
      expect(forms.rows).toEqual([
        { name: 'account_events_page', n: 1 },
        { name: 'change_account_role', n: 1 },
        { name: 'sso_account_flags', n: 1 },
      ]);
      // The tables are still out of the app role's reach.
      for (const table of ['user_identities', 'account_events']) {
        await expect(sql`select * from ${sql.table(table)}`.execute(app), table).rejects.toThrow(/permission denied/);
      }
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});

describe('the rules in 0032', () => {
  let test: TestDatabase;
  let app: Kysely<Database>;

  beforeAll(async () => {
    test = await createTestDatabase();
    await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
    await runMigrations(test.owner, { dir: realMigrationsDir, appRole: test.config.appUser });
    app = createAppDb(test.config);
  }, 60_000);
  afterAll(async () => {
    await app.destroy();
    await test.cleanup();
  });

  const account = async (email: string, role: string, password = true) =>
    (
      await sql<{ id: string }>`insert into users (email, display_name, password_hash, role)
        values (${email}, ${email}, ${password ? '$argon2id$v=19$x' : null}, ${role}) returning id`.execute(test.owner)
    ).rows[0]!.id;
  const link = (id: string, subject: string, issuer = ISSUER) =>
    sql`insert into user_identities (user_id, issuer, subject) values (${id}, ${issuer}, ${subject})`.execute(
      test.owner,
    );
  /** A transaction as this account, with the role issuer set when given (what the api does while mapping is on). */
  const asUser = <T>(id: string, fn: (trx: Kysely<Database>) => Promise<T>, roleIssuer?: string) =>
    app.transaction().execute(async (trx) => {
      await sql`select set_config('kinship.user_id', ${id}, true)`.execute(trx);
      if (roleIssuer !== undefined)
        await sql`select set_config('kinship.sso_role_issuer', ${roleIssuer}, true)`.execute(trx);
      return fn(trx);
    });
  const roleOf = async (id: string) =>
    (await sql<{ role: string }>`select role from users where id = ${id}`.execute(test.owner)).rows[0]!.role;
  const changeRole = (actor: string, target: string, to: string, from: string, roleIssuer?: string) =>
    asUser(
      actor,
      (trx) =>
        sql`select previous_role from kinship_auth.change_account_role(${target}::uuid, ${to}, ${from})`.execute(trx),
      roleIssuer,
    );

  let marcus: string;
  let ines: string;
  let priya: string;
  let leo: string;
  let nora: string;
  let elena: string;

  it('sets up a family: two SuperAdmins, a Family Admin, two Members and a User', async () => {
    marcus = await account('marcus@hale.example', 'superadmin');
    ines = await account('ines@hale.example', 'superadmin', false);
    priya = await account('priya@hale.example', 'familyadmin');
    leo = await account('leo@hale.example', 'member', false);
    nora = await account('nora@hale.example', 'member');
    elena = await account('elena@hale.example', 'user');
    await link(ines, 'ines-1');
    await link(leo, 'leo-1');
    await link(nora, 'nora-1', OTHER_ISSUER);
  });

  describe('sso_account_flags', () => {
    const flags = (actor: string, issuer: string | null) =>
      asUser(actor, async (trx) => {
        const rows = (
          await sql<{ user_id: string; has_identity: boolean; has_local_password: boolean | null }>`
            select user_id, has_identity, has_local_password from kinship_auth.sso_account_flags(${issuer})`.execute(
            trx,
          )
        ).rows;
        return new Map(
          rows.map((row) => [row.user_id, { identity: row.has_identity, password: row.has_local_password }]),
        );
      });

    it('gives a SuperAdmin both flags for every account, for the configured issuer only', async () => {
      const seen = await flags(marcus, ISSUER);
      expect(seen.get(marcus)).toEqual({ identity: false, password: true });
      expect(seen.get(ines)).toEqual({ identity: true, password: false });
      expect(seen.get(leo)).toEqual({ identity: true, password: false });
      // An identity of another issuer does not count.
      expect(seen.get(nora)).toEqual({ identity: false, password: true });
      expect(seen.size).toBe(6);
      // SSO off (no issuer): nobody has an identity, the passwords are still known.
      const off = await flags(marcus, null);
      expect([...off.values()].every((f) => f.identity === false)).toBe(true);
      expect(off.get(elena)).toEqual({ identity: false, password: true });
    });

    it('gives a Family Admin the identity flag only, never the password flag', async () => {
      const seen = await flags(priya, ISSUER);
      expect(seen.get(leo)).toEqual({ identity: true, password: null });
      expect([...seen.values()].every((f) => f.password === null)).toBe(true);
    });

    it('refuses a Member and a User (KS010), and a transaction with nobody signed in', async () => {
      for (const id of [nora, elena]) {
        await expect(flags(id, ISSUER)).rejects.toMatchObject({ code: 'KS010' });
      }
      await expect(sql`select * from kinship_auth.sso_account_flags(${ISSUER})`.execute(app)).rejects.toMatchObject({
        code: 'KS010',
      });
    });
  });

  describe('change_account_role', () => {
    it('refuses an account with an identity of the configured issuer while mapping is on (KS050), and changes nothing', async () => {
      await expect(changeRole(marcus, leo, 'user', 'member', ISSUER)).rejects.toMatchObject({ code: 'KS050' });
      await expect(changeRole(priya, leo, 'user', 'member', ISSUER)).rejects.toMatchObject({ code: 'KS050' });
      // Even "the role it already has".
      await expect(changeRole(marcus, leo, 'member', 'member', ISSUER)).rejects.toMatchObject({ code: 'KS050' });
      expect(await roleOf(leo)).toBe('member');
    });

    it('checks who may first: a refusal by role or on yourself is still 403, not 409', async () => {
      await expect(changeRole(priya, priya, 'member', 'familyadmin', ISSUER)).rejects.toMatchObject({ code: 'KS045' });
      // A Family Admin may not touch a Family Admin's role: KS020 before the provider rule.
      const fa2 = await account('fa2@hale.example', 'familyadmin');
      await link(fa2, 'fa2-1');
      await expect(changeRole(priya, fa2, 'member', 'familyadmin', ISSUER)).rejects.toMatchObject({ code: 'KS020' });
    });

    it('changes the role as before with mapping off (no setting), for an identity of another issuer, and a local account', async () => {
      expect((await changeRole(marcus, leo, 'user', 'member')).rows).toEqual([{ previous_role: 'member' }]);
      expect(await roleOf(leo)).toBe('user');
      expect((await changeRole(marcus, nora, 'user', 'member', ISSUER)).rows).toEqual([{ previous_role: 'member' }]);
      expect((await changeRole(priya, elena, 'member', 'user', ISSUER)).rows).toEqual([{ previous_role: 'user' }]);
      // An empty setting is "off" too.
      expect((await changeRole(marcus, leo, 'member', 'user', '')).rows).toEqual([{ previous_role: 'user' }]);
    });

    it('keeps the stale-page check and the last-SuperAdmin guard', async () => {
      await expect(changeRole(marcus, elena, 'user', 'user', ISSUER)).rejects.toMatchObject({ code: 'KS046' });
      // A SuperAdmin is never the target of a role change (KS020), and the trigger still guards the last one.
      await expect(changeRole(marcus, ines, 'familyadmin', 'superadmin', ISSUER)).rejects.toMatchObject({
        code: 'KS020',
      });
      await sql`update users set disabled_at = now() where id = ${ines}`.execute(test.owner);
      try {
        await expect(
          sql`update users set role = 'member' where id = ${marcus}`.execute(test.owner),
        ).rejects.toMatchObject({ code: 'KS044' });
      } finally {
        await sql`update users set disabled_at = null where id = ${ines}`.execute(test.owner);
      }
    });
  });

  describe('account_events_page', () => {
    const page = (actor: string, limit: number | null, before: { at: string; id: string } | null) =>
      asUser(
        actor,
        async (trx) =>
          (
            await sql<{ id: string; at: string; kind: string; display_name: string }>`
            select id, created_at::text as at, kind, display_name from kinship_auth.account_events_page(
              ${limit}, ${before?.at ?? null}::timestamptz, ${before?.id ?? null}::uuid)`.execute(trx)
          ).rows,
      );

    it('pages newest first with the id as tie-breaker, two events at the same moment included, none skipped or repeated', async () => {
      await sql`delete from account_events`.execute(test.owner);
      // Five events: two share one moment (to the microsecond), the others are a second apart.
      await sql`insert into account_events (id, user_id, kind, created_at) values
        ('00000000-0000-4000-8000-000000000001', ${leo}, 'identity_linked', '2026-11-30 12:00:00.123456+00'),
        ('00000000-0000-4000-8000-000000000002', ${leo}, 'role_changed_by_provider', '2026-11-30 12:00:01.000001+00'),
        ('00000000-0000-4000-8000-000000000003', ${ines}, 'identity_linked', '2026-11-30 12:00:01.000001+00'),
        ('00000000-0000-4000-8000-000000000004', ${ines}, 'role_lowering_held', '2026-11-30 12:00:02+00'),
        ('00000000-0000-4000-8000-000000000005', ${marcus}, 'role_kept_last_superadmin', '2026-11-30 12:00:03+00')
      `.execute(test.owner);
      const seen: string[] = [];
      let cursor: { at: string; id: string } | null = null;
      for (let pages = 0; pages < 10; pages += 1) {
        const rows = await page(marcus, 2, cursor);
        if (rows.length === 0) break;
        seen.push(...rows.map((r) => r.id.slice(-1)));
        const last = rows.at(-1)!;
        cursor = { at: last.at, id: last.id };
      }
      expect(seen).toEqual(['5', '4', '3', '2', '1']);
      const first = await page(marcus, 1, null);
      expect(first[0]).toMatchObject({ kind: 'role_kept_last_superadmin', display_name: 'marcus@hale.example' });
    });

    it('caps a page at 200 and treats no limit as 50', async () => {
      await sql`delete from account_events`.execute(test.owner);
      await sql`insert into account_events (user_id, kind, created_at)
                select ${elena}::uuid, 'identity_linked', now() - make_interval(secs => g)
                  from generate_series(1, 250) g`.execute(test.owner);
      expect(await page(marcus, 1000, null)).toHaveLength(200);
      expect(await page(marcus, null, null)).toHaveLength(50);
      expect(await page(marcus, 0, null)).toHaveLength(1);
    });

    it('wants both parts of a cursor or neither', async () => {
      await expect(page(marcus, 10, { at: '2026-11-30 12:00:00+00', id: null as unknown as string })).rejects.toThrow(
        /both/,
      );
    });

    it('is for SuperAdmins only (KS010 for a Family Admin, a Member and a User)', async () => {
      for (const id of [priya, nora, elena]) {
        await expect(page(id, 10, null)).rejects.toMatchObject({ code: 'KS010' });
      }
    });

    it('replaces account_events_recent, which is gone', async () => {
      await expect(
        asUser(marcus, (trx) => sql`select * from kinship_auth.account_events_recent(10)`.execute(trx)),
      ).rejects.toThrow(/does not exist/);
    });
  });
});
