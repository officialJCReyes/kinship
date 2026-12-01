// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0031 (step 56, single sign-on). Part one: on a database at 0030 with accounts, sessions and an authenticator, it
// changes no row (every session becomes a `password` one), the new tables are out of the app role's reach, the functions the
// api calls are for the app role only, and no replaced function is left with a second form (#302). Part two: the rules the
// SQL holds, including the ones step 56b's routes will use: group roles (highest wins, the SuperAdmin rule, the hold at the
// first link, the last SuperAdmin), promotion at authenticator setup only from the groups of the same session, the 24-hour cap
// surviving a new token, a full session no longer starting an enrolment, and a year of account events.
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

const FILE = '0031_single_sign_on.sql';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const ISSUER = 'https://oidc.test';
const API_FUNCTIONS = [
  'kinship_auth.sso_sign_in(text, text, text, boolean, text, text, boolean, text[], text, integer, integer)',
  'kinship_auth.session_auth_method(text)',
  'kinship_auth.end_sessions_except(text)',
  'kinship_auth.sso_account_state(text)',
  'kinship_auth.sso_set_local_password(text, text)',
  'kinship_auth.sso_begin_totp_setup(text, text)',
  'kinship_auth.sso_pending_totp_setup(text)',
  'kinship_auth.sso_confirm_totp_setup(text, text, bigint, jsonb, text, integer, integer)',
  'kinship_auth.account_events_recent(integer)',
  'kinship_auth.unlink_identity(uuid, text)',
];
const INTERNAL_FUNCTIONS = [
  'kinship_auth.sso_max_seconds()',
  'kinship_auth.role_rank(text)',
  'kinship_auth.has_live_totp(uuid)',
  'kinship_auth.sso_role_for(uuid, text, text[])',
  'kinship_auth.add_account_event(uuid, text, text, text, text, text)',
  'kinship_auth.sso_session(text)',
  'kinship_auth.sso_may_set_up_totp(uuid, text, text[])',
  'kinship_auth.require_superadmin()',
];
const REPLACED = [
  'find_login',
  'finish_session',
  'begin_enrolment',
  'superadmin_sessions_need_totp',
  'delete_expired_sessions',
];
const TEN_CODES = JSON.stringify(
  ['AAA2', 'AAA3', 'AAA4', 'AAA5', 'AAA6', 'AAA7', 'AAA8', 'AAA9', 'AAAB', 'AAAC'].map((lookup) => ({
    lookup,
    hash: '$argon2id$v=19$test',
  })),
);

describe('migration 0031 on a database at 0030 with accounts, sessions and an authenticator', () => {
  it('changes no row, keeps the new tables from the app role, and leaves one form of each function', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 31);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0030_two_step_settings');
      const family = await buildFamily(test.owner);
      const superId = family.account.superadmin.id;
      await sql`insert into user_totp (user_id, secret, confirmed_at, last_step)
                values (${superId}, ${SECRET}, now(), 59000000)`.execute(test.owner);
      await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at, stage) values
                (${superId}, 'super-full', now() + interval '1 hour', now() + interval '1 day', 'full'),
                (${family.account.member.id}, 'member-full', now() + interval '1 hour', now() + interval '1 day', 'full')`.execute(
        test.owner,
      );
      const snapshot = async () =>
        (
          await sql`select (select json_agg(u order by u.id) from users u) as users,
                           (select json_agg(t) from user_totp t) as totp,
                           (select json_agg(json_build_object('token', s.token_hash, 'stage', s.stage,
                                    'expires', s.expires_at, 'absolute', s.absolute_expires_at) order by s.token_hash)
                              from sessions s) as sessions`.execute(test.owner)
        ).rows[0];
      const before0031 = await snapshot();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0031_single_sign_on']);
      expect(await snapshot()).toEqual(before0031);
      const methods = await sql`select distinct auth_method, sso_group_roles from sessions`.execute(test.owner);
      expect(methods.rows).toEqual([{ auth_method: 'password', sso_group_roles: null }]);
      const nullable = await sql`select is_nullable from information_schema.columns
                                  where table_name = 'users' and column_name = 'password_hash'`.execute(test.owner);
      expect(nullable.rows).toEqual([{ is_nullable: 'YES' }]);

      for (const table of ['user_identities', 'account_events']) {
        await expect(sql`select * from ${sql.table(table)}`.execute(app), table).rejects.toThrow(/permission denied/);
        const rls = await sql`select relrowsecurity from pg_class where relname = ${table}`.execute(test.owner);
        expect(rls.rows, table).toEqual([{ relrowsecurity: true }]);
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
      for (const name of REPLACED) {
        const forms = await sql<{ n: number }>`
          select count(*)::integer as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
           where s.nspname = 'kinship_auth' and p.proname = ${name}`.execute(test.owner);
        expect(forms.rows, name).toEqual([{ n: 1 }]);
      }
      // A password sign-in still finds the account; an SSO session never comes from the old create_session.
      const login = await sql`select user_id from kinship_auth.find_login(${family.account.member.email})`.execute(app);
      expect(login.rows).toHaveLength(1);
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});

describe('the rules in 0031', () => {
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

  const account = async (email: string, role: string, options: { password?: boolean; totp?: boolean } = {}) => {
    const id = (
      await sql<{ id: string }>`insert into users (email, display_name, password_hash, role)
        values (${email}, ${email}, ${options.password === false ? null : '$argon2id$v=19$x'}, ${role})
        returning id`.execute(test.owner)
    ).rows[0]!.id;
    if (options.totp) {
      await sql`insert into user_totp (user_id, secret, confirmed_at) values (${id}, ${SECRET}, now())`.execute(
        test.owner,
      );
    }
    return id;
  };
  let tokens = 0;
  const signIn = async (
    subject: string,
    email: string,
    roles: string[] | null,
    options: { mapping?: boolean; maxSeconds?: number } = {},
  ) => {
    tokens += 1;
    const token = `sso-token-${tokens}`;
    const result = await sql<{ outcome: string; user_id: string | null }>`
      select outcome, user_id from kinship_auth.sso_sign_in(${ISSUER}, ${subject}, ${email}, true, null, null,
        ${options.mapping ?? true}, ${roles}::text[], ${token}, 3600, ${options.maxSeconds ?? 86_400})`.execute(app);
    return { ...result.rows[0]!, token };
  };
  const role = async (id: string) =>
    (await sql<{ role: string }>`select role from users where id = ${id}`.execute(test.owner)).rows[0]!.role;
  const eventsOf = async (id: string) =>
    (
      await sql<{ kind: string; from_role: string | null; to_role: string | null }>`
        select kind, from_role, to_role from account_events where user_id = ${id} order by created_at, kind`.execute(
        test.owner,
      )
    ).rows;

  it('makes a new account with the highest mapped role; SuperAdmin needs a password and an authenticator', async () => {
    const made = await signIn('new-1', 'leo@hale.example', ['member', 'familyadmin']);
    expect(made.outcome).toBe('signed_in');
    expect(await role(made.user_id!)).toBe('familyadmin');
    const sa = await signIn('new-2', 'nora@hale.example', ['superadmin', 'member']);
    expect(await role(sa.user_id!)).toBe('member');
    const none = await signIn('new-3', 'elena@hale.example', []);
    expect(await role(none.user_id!)).toBe('user');
    const stored = await sql`select group_roles from user_identities where subject = 'new-2'`.execute(test.owner);
    expect(stored.rows).toEqual([{ group_roles: ['superadmin', 'member'] }]);
    const session =
      await sql`select stage, auth_method, sso_group_roles from sessions where token_hash = ${sa.token}`.execute(
        test.owner,
      );
    expect(session.rows).toEqual([{ stage: 'full', auth_method: 'oidc', sso_group_roles: ['superadmin', 'member'] }]);
  });

  it('holds a lowered role at the first link by email, then applies it at the next sign-in', async () => {
    const id = await account('priya@hale.example', 'familyadmin');
    await signIn('priya-1', 'priya@hale.example', ['member']);
    expect(await role(id)).toBe('familyadmin');
    expect(await eventsOf(id)).toEqual([
      { kind: 'identity_linked', from_role: null, to_role: null },
      { kind: 'role_lowering_held', from_role: 'familyadmin', to_role: 'member' },
    ]);
    await signIn('priya-1', 'priya@hale.example', ['member']);
    expect(await role(id)).toBe('member');
    expect((await eventsOf(id)).at(-1)).toEqual({
      kind: 'role_changed_by_provider',
      from_role: 'familyadmin',
      to_role: 'member',
    });
  });

  it('never lowers the last SuperAdmin; lowers one of two at the second sign-in; never touches roles while mapping is off', async () => {
    // A fresh set of SuperAdmins for this test.
    const others = await sql<{ id: string }>`select id from users where role = 'superadmin'`.execute(test.owner);
    expect(others.rows).toEqual([]);
    const marcus = await account('marcus@hale.example', 'superadmin', { totp: true });
    await signIn('marcus-1', 'marcus@hale.example', ['member']);
    await signIn('marcus-1', 'marcus@hale.example', ['member']);
    expect(await role(marcus)).toBe('superadmin');
    expect((await eventsOf(marcus)).map((e) => e.kind)).toEqual([
      'identity_linked',
      'role_kept_last_superadmin',
      'role_kept_last_superadmin',
    ]);
    const ines = await account('ines@hale.example', 'superadmin', { totp: true });
    await signIn('ines-1', 'ines@hale.example', ['familyadmin']); // held: the first link
    expect(await role(ines)).toBe('superadmin');
    await signIn('marcus-1', 'marcus@hale.example', ['member']); // marcus now has another SuperAdmin: lowered
    expect(await role(marcus)).toBe('member');
    await signIn('ines-1', 'ines@hale.example', ['familyadmin']); // ines is the last one now: kept
    expect(await role(ines)).toBe('superadmin');
    // Mapping off: the role stays, and no groups are stored.
    await signIn('marcus-1', 'marcus@hale.example', ['superadmin'], { mapping: false });
    expect(await role(marcus)).toBe('member');
    const stored = await sql`select group_roles from user_identities where subject = 'marcus-1'`.execute(test.owner);
    expect(stored.rows).toEqual([{ group_roles: null }]);
    // Groups that say SuperAdmin promote an account with a password and an authenticator.
    await signIn('marcus-1', 'marcus@hale.example', ['superadmin']);
    expect(await role(marcus)).toBe('superadmin');
    expect(
      (await eventsOf(marcus))
        .slice(-2)
        .map((e) => e.kind)
        .sort(),
    ).toEqual(['role_changed_by_provider', 'superadmin_granted']);
  });

  it('promotes at authenticator setup only from the groups of the same session', async () => {
    const leo = await account('leo.sa@hale.example', 'member');
    // Signed in once with groups that say SuperAdmin (no authenticator: Member), then again with groups that do not.
    await signIn('leo-1', 'leo.sa@hale.example', ['superadmin']);
    const later = await signIn('leo-1', 'leo.sa@hale.example', ['member']);
    // The identity's stored groups once said SuperAdmin; this session's do not: no setup, no promotion.
    await sql`update user_identities set group_roles = '{superadmin}' where subject = 'leo-1'`.execute(test.owner);
    const refused = await sql<{
      ok: boolean;
    }>`select kinship_auth.sso_begin_totp_setup(${later.token}, ${SECRET}) as ok`.execute(app);
    expect(refused.rows).toEqual([{ ok: false }]);

    const entitled = await signIn('leo-1', 'leo.sa@hale.example', ['superadmin']);
    const state = await sql`select password_hash is not null as has_password, has_totp, superadmin_by_group
                              from kinship_auth.sso_account_state(${entitled.token})`.execute(app);
    expect(state.rows).toEqual([{ has_password: true, has_totp: false, superadmin_by_group: true }]);
    const begun = await sql<{
      ok: boolean;
    }>`select kinship_auth.sso_begin_totp_setup(${entitled.token}, ${SECRET}) as ok`.execute(app);
    expect(begun.rows).toEqual([{ ok: true }]);
    const pending =
      await sql`select pending_secret from kinship_auth.sso_pending_totp_setup(${entitled.token})`.execute(app);
    expect(pending.rows).toEqual([{ pending_secret: SECRET }]);
    const before = await sql<{ absolute: Date }>`select absolute_expires_at as absolute from sessions
                                                  where token_hash = ${entitled.token}`.execute(test.owner);
    const confirmed = await sql<{ promoted: boolean }>`
      select promoted from kinship_auth.sso_confirm_totp_setup(${entitled.token}, ${SECRET}, 59000001,
        ${TEN_CODES}::jsonb, 'sso-confirmed', 3600, 7776000)`.execute(app);
    expect(confirmed.rows).toEqual([{ promoted: true }]);
    expect(await role(leo)).toBe('superadmin');
    // The new session is still an SSO one, full, with the same 24-hour cap (not 90 days from now).
    const after = await sql<{ stage: string; auth_method: string; absolute: Date }>`
      select stage, auth_method, absolute_expires_at as absolute from sessions where token_hash = 'sso-confirmed'`.execute(
      test.owner,
    );
    expect(after.rows).toEqual([{ stage: 'full', auth_method: 'oidc', absolute: before.rows[0]!.absolute }]);
    // The trigger left the account's SSO sessions full (it moves password sessions only).
    const stages = await sql`select distinct stage from sessions where user_id = ${leo}`.execute(test.owner);
    expect(stages.rows).toEqual([{ stage: 'full' }]);
  });

  it('the trigger still sends a password session of a new SuperAdmin to the code step', async () => {
    const id = await account('danny@hale.example', 'familyadmin', { totp: true });
    await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at) values
              (${id}, 'danny-password', now() + interval '1 hour', now() + interval '1 day')`.execute(test.owner);
    await sql`update users set role = 'superadmin' where id = ${id}`.execute(test.owner);
    const row = await sql`select stage from sessions where token_hash = 'danny-password'`.execute(test.owner);
    expect(row.rows).toEqual([{ stage: 'totp' }]);
  });

  it('caps an SSO session at 24 hours on the database clock, whatever SESSION_MAX_DAYS says', async () => {
    const id = await account('cap@hale.example', 'user');
    const signed = await signIn('cap-1', 'cap@hale.example', null, { mapping: false, maxSeconds: 90 * 86_400 });
    const row = await sql<{ absolute: string; idle: string }>`
      select justify_interval(absolute_expires_at - created_at)::text as absolute, (expires_at - created_at)::text as idle
        from sessions where token_hash = ${signed.token}`.execute(test.owner);
    expect(row.rows).toEqual([{ absolute: '1 day', idle: '01:00:00' }]);
    expect(signed.user_id).toBe(id);
  });

  it('a full session can no longer start an enrolment (the 55c limit); an enrol session still can', async () => {
    const id = await account('enrol@hale.example', 'superadmin');
    await sql`insert into sessions (user_id, token_hash, expires_at, absolute_expires_at, stage) values
              (${id}, 'enrol-full', now() + interval '1 hour', now() + interval '1 day', 'full'),
              (${id}, 'enrol-enrol', now() + interval '10 minutes', now() + interval '10 minutes', 'enrol')`.execute(
      test.owner,
    );
    const full = await sql`select kinship_auth.begin_enrolment('enrol-full', ${SECRET}) as ok`.execute(app);
    expect(full.rows).toEqual([{ ok: false }]);
    const enrol = await sql`select kinship_auth.begin_enrolment('enrol-enrol', ${SECRET}) as ok`.execute(app);
    expect(enrol.rows).toEqual([{ ok: true }]);
  });

  it('sets a local password from an SSO session only, clearing a lock; find_login skips accounts with none', async () => {
    const made = await signIn('pw-1', 'pw@hale.example', [], { mapping: true });
    expect((await sql`select * from kinship_auth.find_login('pw@hale.example')`.execute(app)).rows).toEqual([]);
    await sql`update users set password_locked_at = now() where id = ${made.user_id}`.execute(test.owner);
    const set =
      await sql`select kinship_auth.sso_set_local_password(${made.token}, '$argon2id$v=19$new') as ok`.execute(app);
    expect(set.rows).toEqual([{ ok: true }]);
    const login = await sql`select password_hash from kinship_auth.find_login('pw@hale.example')`.execute(app);
    expect(login.rows).toEqual([{ password_hash: '$argon2id$v=19$new' }]);
    const notSso =
      await sql`select kinship_auth.sso_set_local_password('enrol-full', '$argon2id$v=19$x') as ok`.execute(app);
    expect(notSso.rows).toEqual([{ ok: false }]);
    await expect(
      sql`select kinship_auth.sso_set_local_password(${made.token}, 'plain')`.execute(app),
    ).rejects.toThrow();
  });

  it('lets only a SuperAdmin read the events or unlink an identity', async () => {
    const asUser = <T>(id: string, fn: (trx: Kysely<Database>) => Promise<T>) =>
      app.transaction().execute(async (trx) => {
        await sql`select set_config('kinship.user_id', ${id}, true)`.execute(trx);
        return fn(trx);
      });
    const sa = (await sql<{ id: string }>`select id from users where role = 'superadmin' limit 1`.execute(test.owner))
      .rows[0]!.id;
    const member = (
      await sql<{ id: string }>`select id from users where email = 'leo@hale.example'`.execute(test.owner)
    ).rows[0]!.id;
    await expect(
      asUser(member, (trx) => sql`select * from kinship_auth.account_events_page(10, null, null)`.execute(trx)),
    ).rejects.toThrow(/forbidden/);
    const recent = await asUser(sa, (trx) =>
      sql`select kind from kinship_auth.account_events_page(3, null, null)`.execute(trx),
    );
    expect(recent.rows).toHaveLength(3);
    await expect(
      asUser(member, (trx) => sql`select kinship_auth.unlink_identity(${member}, ${ISSUER})`.execute(trx)),
    ).rejects.toThrow(/forbidden/);
    const unlinked = await asUser(sa, (trx) =>
      sql`select kinship_auth.unlink_identity(${member}, ${ISSUER}) as ok`.execute(trx),
    );
    expect(unlinked.rows).toEqual([{ ok: true }]);
    expect(
      (await sql`select 1 from sessions where user_id = ${member} and auth_method = 'oidc'`.execute(test.owner)).rows,
    ).toEqual([]);
    expect((await eventsOf(member)).at(-1)).toMatchObject({ kind: 'identity_unlinked' });
  });

  it('keeps account events a year (on the database clock), and deletes them with the account', async () => {
    const id = await account('old@hale.example', 'user');
    await sql`insert into account_events (user_id, kind, created_at) values
              (${id}, 'identity_linked', now() - interval '1 year' - interval '1 day'),
              (${id}, 'identity_linked', now() - interval '1 year' + interval '1 day'),
              (${id}, 'identity_linked', now())`.execute(test.owner);
    await sql`select kinship_auth.delete_expired_sessions()`.execute(app);
    expect(await eventsOf(id)).toHaveLength(2);
    await sql`delete from users where id = ${id}`.execute(test.owner);
    expect((await sql`select 1 from account_events where user_id = ${id}`.execute(test.owner)).rows).toEqual([]);
  });
});
