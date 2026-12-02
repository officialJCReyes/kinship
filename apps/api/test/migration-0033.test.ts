// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0033 (step 57): notifications. Part one: on a database at 0032 with a family and accounts it changes no row (the six
// new users columns are all NULL), the five reader functions are for the app role only, the two internal ones are for nobody
// but the owner, and the new table is out of the app role's reach. Part two: the rules: an account sees and counts only its own
// items; the page is newest first with no row skipped or repeated; a mark touches only the account's own rows; the same thing
// cannot be stored twice (a digest included); a disabled account or a placeholder is never mentioned; the install defaults are
// those of decision 15 and follow app_settings; the account's choices round-trip; old rows are pruned.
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
import type { Family } from './helpers/family.js';
import { createTestDatabase } from './helpers/db.js';
import type { TestDatabase } from './helpers/db.js';
import { realMigrationsDir, removeMigrationsFrom, tempMigrationsDir } from './helpers/migrations-dir.js';

const FILE = '0033_notifications.sql';
const APP_FUNCTIONS = [
  'kinship_auth.notifications_page(integer, timestamp with time zone, uuid)',
  'kinship_auth.notifications_unread_count()',
  'kinship_auth.notifications_mark_read(uuid[])',
  'kinship_auth.notification_defaults()',
  'kinship_auth.notification_settings()',
  'kinship_auth.set_notification_settings(text, boolean, boolean, boolean, boolean, boolean)',
];
const INTERNAL_FUNCTIONS = [
  'kinship_auth.notification_can_see_person(uuid, uuid)',
  'kinship_auth.prune_notifications(timestamp with time zone)',
];

describe('migration 0033 on a database at 0032 with a family and accounts', () => {
  it('changes no row, grants the readers to the app role only, and keeps the table out of its reach', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 33);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0032_sso_admin_reads');
      await buildFamily(test.owner);
      const snapshot = async () =>
        (
          await sql`select (select json_agg(p order by p.id) from people p) as people,
                           (select json_agg(u order by u.id) from users u) as users`.execute(test.owner)
        ).rows[0] as { people: unknown; users: Array<Record<string, unknown>> };
      const before0033 = await snapshot();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0033_notifications']);
      const after = await snapshot();
      expect(after.people).toEqual(before0033.people);
      // The users are as they were, plus six columns that are all NULL.
      const stripped = after.users.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('notify_'))),
      );
      expect(stripped).toEqual(before0033.users);
      for (const row of after.users) {
        for (const key of Object.keys(row).filter((k) => k.startsWith('notify_'))) expect(row[key], key).toBeNull();
      }

      for (const fn of APP_FUNCTIONS) {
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
      // One form of each function: no overloads.
      const forms = await sql<{ n: number }>`
        select count(*)::integer as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
         where s.nspname = 'kinship_auth' and (p.proname like 'notification%' or p.proname = 'set_notification_settings'
                                               or p.proname = 'prune_notifications')`.execute(test.owner);
      expect(forms.rows[0]!.n).toBe(APP_FUNCTIONS.length + INTERNAL_FUNCTIONS.length);
      await expect(sql`select * from notifications`.execute(app)).rejects.toThrow(/permission denied/);
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});

describe('the rules in 0033', () => {
  let test: TestDatabase;
  let app: Kysely<Database>;
  let family: Family;

  beforeAll(async () => {
    test = await createTestDatabase();
    await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
    await runMigrations(test.owner, { dir: realMigrationsDir, appRole: test.config.appUser });
    app = createAppDb(test.config);
    family = await buildFamily(test.owner);
  }, 60_000);
  afterAll(async () => {
    await app.destroy();
    await test.cleanup();
  });

  const asUser = <T>(id: string, fn: (trx: Kysely<Database>) => Promise<T>) =>
    app.transaction().execute(async (trx) => {
      await sql`select set_config('kinship.user_id', ${id}, true)`.execute(trx);
      return fn(trx);
    });
  const put = async (
    userId: string,
    personId: string | null,
    at: string,
    options: { kind?: string; lead?: string; date?: string; inApp?: boolean } = {},
  ) =>
    (
      await sql<{ id: string }>`
        insert into notifications (user_id, kind, subject_person_id, occurrence_date, lead, in_app, created_at)
        values (${userId}, ${options.kind ?? 'birthday'}, ${personId}, ${options.date ?? '2026-12-20'},
                ${options.lead ?? 'day'}, ${options.inApp ?? true}, ${at}::timestamptz)
        returning id`.execute(test.owner)
    ).rows[0]!.id;
  const page = (id: string, limit = 20, at: string | null = null, before: string | null = null) =>
    asUser(
      id,
      async (trx) =>
        (
          await sql<{ id: string; years: number | null; given_name: string | null }>`
            select id, years, given_name from kinship_auth.notifications_page(${limit}, ${at}::timestamptz, ${before}::uuid)`.execute(
            trx,
          )
        ).rows,
    );

  it('shows an account only its own items, newest first, with the age being turned, and counts only what it shows', async () => {
    const { member, familyadmin } = family.account;
    const sofia = family.person.sofia;
    const first = await put(member.id, sofia, '2026-12-01T08:00:00Z');
    const second = await put(member.id, sofia, '2026-12-02T08:00:00Z', { lead: '1d', date: '2026-12-21' });
    await put(familyadmin.id, sofia, '2026-12-03T08:00:00Z');
    await put(member.id, sofia, '2026-12-04T08:00:00Z', { inApp: false, date: '2026-12-28' });
    const mine = await page(member.id);
    expect(mine.map((row) => row.id)).toEqual([second, first]);
    expect(mine[0]!.given_name).toBe('Sofia');
    const sofiaBorn = (
      await sql<{ y: number }>`select left(birth_date::text, 4)::integer as y from people where id = ${sofia}`.execute(
        test.owner,
      )
    ).rows[0]!.y;
    expect(mine[0]!.years).toBe(2026 - sofiaBorn);
    const count = (id: string) =>
      asUser(
        id,
        async (trx) =>
          (await sql<{ n: number }>`select kinship_auth.notifications_unread_count() as n`.execute(trx)).rows[0]!.n,
      );
    expect(await count(member.id)).toBe(2);
    expect(await count(familyadmin.id)).toBe(1);
    expect(await count(family.account.user.id)).toBe(0);
  });

  it('pages with a keyset cursor and skips or repeats nothing, two items at the same moment included', async () => {
    const id = family.account.unlinked.id;
    const created: string[] = [];
    for (let i = 0; i < 5; i++)
      created.push(await put(id, family.person.leo, '2026-12-10T08:00:00Z', { date: `2026-12-${11 + i}` }));
    const seen: string[] = [];
    let cursor: { at: string | null; id: string | null } = { at: null, id: null };
    for (let guard = 0; guard < 5; guard++) {
      const rows = await asUser(
        id,
        async (trx) =>
          (
            await sql<{ id: string; created_at: Date }>`
              select id, created_at from kinship_auth.notifications_page(2, ${cursor.at}::timestamptz, ${cursor.id}::uuid)`.execute(
              trx,
            )
          ).rows,
      );
      if (rows.length === 0) break;
      seen.push(...rows.map((r) => r.id));
      const last = rows.at(-1)!;
      const text = (await sql<{ t: string }>`select ${last.created_at}::timestamptz::text as t`.execute(test.owner))
        .rows[0]!.t;
      cursor = { at: text, id: last.id };
    }
    expect(new Set(seen).size).toBe(5);
    expect([...seen].sort()).toEqual([...created].sort());
    await expect(
      asUser(id, (trx) => sql`select * from kinship_auth.notifications_page(5, now(), null)`.execute(trx)),
    ).rejects.toThrow(/cursor needs both/);
  });

  it('marks only the account’s own items, the ones given or all, and says how many it changed', async () => {
    const { user, member } = family.account;
    const a = await put(user.id, family.person.gabriel, '2026-12-05T08:00:00Z');
    const b = await put(user.id, family.person.gabriel, '2026-12-06T08:00:00Z', { date: '2026-12-22' });
    const others = await put(member.id, family.person.gabriel, '2026-12-07T08:00:00Z', { date: '2026-12-23' });
    const mark = (id: string, ids: string[] | null) =>
      asUser(
        id,
        async (trx) =>
          (await sql<{ n: number }>`select kinship_auth.notifications_mark_read(${ids}::uuid[]) as n`.execute(trx))
            .rows[0]!.n,
      );
    expect(await mark(user.id, [a, others])).toBe(1);
    const state = async (id: string) =>
      (
        await sql<{ read: boolean }>`select read_at is not null as read from notifications where id = ${id}`.execute(
          test.owner,
        )
      ).rows[0]!.read;
    expect([await state(a), await state(b), await state(others)]).toEqual([true, false, false]);
    expect(await mark(user.id, null)).toBe(1);
    expect(await state(b)).toBe(true);
    expect(await state(others)).toBe(false);
    expect(await mark(user.id, null)).toBe(0);
  });

  it('stores the same thing once, a digest included, and a digest has no person', async () => {
    const id = family.account.superadmin.id;
    await put(id, family.person.walter, '2026-12-08T08:00:00Z', { kind: 'remembrance', date: '2026-12-24' });
    await expect(
      put(id, family.person.walter, '2026-12-09T08:00:00Z', { kind: 'remembrance', date: '2026-12-24' }),
    ).rejects.toThrow(/notifications_once_idx/);
    await put(id, null, '2026-12-08T08:00:00Z', { kind: 'digest', lead: 'week', date: '2026-12-07' });
    await expect(
      put(id, null, '2026-12-09T08:00:00Z', { kind: 'digest', lead: 'week', date: '2026-12-07' }),
    ).rejects.toThrow(/notifications_once_idx/);
    await expect(
      put(id, family.person.walter, '2026-12-09T08:00:00Z', { kind: 'digest', lead: 'week' }),
    ).rejects.toThrow(/notifications_digest_shape/);
    await expect(put(id, null, '2026-12-09T08:00:00Z', { kind: 'birthday' })).rejects.toThrow(
      /notifications_digest_shape/,
    );
  });

  it('never mentions a placeholder, and nothing is shown to a disabled account', async () => {
    const id = family.account.familyadmin.id;
    const placeholder = (
      await sql<{
        id: string;
      }>`insert into people (given_name, surname, is_placeholder) values ('', '', true) returning id`.execute(
        test.owner,
      )
    ).rows[0]!.id;
    await put(id, placeholder, '2026-12-11T08:00:00Z', { date: '2026-12-26' });
    expect((await page(id)).some((row) => row.given_name === '')).toBe(false);
    const visible = (
      await sql<{ ok: boolean }>`select kinship_auth.notification_can_see_person(${id}, ${placeholder}) as ok`.execute(
        test.owner,
      )
    ).rows[0]!.ok;
    expect(visible).toBe(false);
    const sofia = await put(id, family.person.sofia, '2026-12-12T08:00:00Z', { date: '2026-12-27' });
    expect((await page(id)).map((row) => row.id)).toContain(sofia);
    await sql`update users set disabled_at = now() where id = ${id}`.execute(test.owner);
    try {
      const can = (
        await sql<{
          ok: boolean;
        }>`select kinship_auth.notification_can_see_person(${id}, ${family.person.sofia}) as ok`.execute(test.owner)
      ).rows[0]!.ok;
      expect(can).toBe(false);
    } finally {
      await sql`update users set disabled_at = null where id = ${id}`.execute(test.owner);
    }
  });

  it('refuses a request with nobody signed in', async () => {
    await expect(
      app
        .transaction()
        .execute((trx) => sql`select * from kinship_auth.notifications_page(5, null, null)`.execute(trx)),
    ).rejects.toThrow(/forbidden/);
    await expect(
      app.transaction().execute((trx) => sql`select kinship_auth.notifications_unread_count()`.execute(trx)),
    ).rejects.toThrow(/forbidden/);
    await expect(
      app.transaction().execute((trx) => sql`select * from kinship_auth.notification_defaults()`.execute(trx)),
    ).rejects.toThrow(/forbidden/);
  });

  it('gives the defaults of decision 15, follows app_settings, and falls back on a value of the wrong kind', async () => {
    const id = family.account.member.id;
    const defaults = () =>
      asUser(id, async (trx) => (await sql`select * from kinship_auth.notification_defaults()`.execute(trx)).rows[0]);
    expect(await defaults()).toEqual({
      birthday_lead: 'day',
      birthday_in_app: true,
      birthday_email: false,
      remembrance_in_app: false,
      remembrance_email: false,
      digest: false,
    });
    await sql`insert into app_settings (key, value) values ('notifications.birthday_lead', '"1w"'::jsonb),
              ('notifications.birthday_email', 'true'::jsonb), ('notifications.digest', '"yes"'::jsonb)`.execute(
      test.owner,
    );
    expect(await defaults()).toMatchObject({ birthday_lead: '1w', birthday_email: true, digest: false });
    await sql`update app_settings set value = '"tomorrow"'::jsonb where key = 'notifications.birthday_lead'`.execute(
      test.owner,
    );
    expect(await defaults()).toMatchObject({ birthday_lead: 'day' });
    await sql`delete from app_settings where key like 'notifications.%'`.execute(test.owner);
  });

  it('keeps an account’s own choices, NULL meaning "follow the default", and refuses an unknown lead', async () => {
    const id = family.account.member.id;
    const read = () =>
      asUser(id, async (trx) => (await sql`select * from kinship_auth.notification_settings()`.execute(trx)).rows[0]);
    expect(await read()).toEqual({
      birthday_lead: null,
      birthday_in_app: null,
      birthday_email: null,
      remembrance_in_app: null,
      remembrance_email: null,
      digest: null,
    });
    await asUser(id, (trx) =>
      sql`select kinship_auth.set_notification_settings('1w', false, true, true, false, true)`.execute(trx),
    );
    expect(await read()).toEqual({
      birthday_lead: '1w',
      birthday_in_app: false,
      birthday_email: true,
      remembrance_in_app: true,
      remembrance_email: false,
      digest: true,
    });
    await expect(
      asUser(id, (trx) =>
        sql`select kinship_auth.set_notification_settings('tomorrow', null, null, null, null, null)`.execute(trx),
      ),
    ).rejects.toThrow(/invalid_notification_lead/);
    await asUser(id, (trx) =>
      sql`select kinship_auth.set_notification_settings(null, null, null, null, null, null)`.execute(trx),
    );
    expect(((await read()) as { birthday_lead: string | null }).birthday_lead).toBeNull();
    // Another account's choices are untouched.
    const other = (await sql`select notify_digest from users where id = ${family.account.user.id}`.execute(test.owner))
      .rows[0];
    expect(other).toEqual({ notify_digest: null });
  });

  // The function takes the time from its caller and never reads now() itself, so moving what is passed moves everything it
  // decides. The notification job passes the database's now() (notification-job.test.ts).
  it.each([
    ['at T0', '2026-12-02T12:00:00Z', '2026-09-02', '2026-09-03'],
    ['a year before', '2025-12-02T12:00:00Z', '2025-09-02', '2025-09-03'],
    ['a year after', '2027-12-02T12:00:00Z', '2027-09-02', '2027-09-03'],
  ])('prunes what is more than 90 days old %s, by the time it is given', async (_name, now, outside, inside) => {
    const id = family.account.user.id;
    await sql`delete from notifications`.execute(test.owner);
    // 90 days before `now` is `inside`: that day stays, the one before goes. created_at plays no part.
    await put(id, family.person.leo, '2026-01-01T00:00:00Z', { date: outside });
    const edge = await put(id, family.person.leo, '2026-01-01T00:00:00Z', { date: inside });
    const recent = await put(id, family.person.leo, '2026-01-01T00:00:00Z', { date: now.slice(0, 10) });
    const pruned = await sql<{
      n: number;
    }>`select kinship_auth.prune_notifications(${now}::timestamptz) as n`.execute(test.owner);
    expect(pruned.rows[0]!.n).toBe(1);
    const left = (await sql<{ id: string }>`select id from notifications`.execute(test.owner)).rows.map((r) => r.id);
    expect(left.sort()).toEqual([edge, recent].sort());
  });

  it('lets only the owner prune', async () => {
    const id = family.account.user.id;
    await expect(asUser(id, (trx) => sql`select kinship_auth.prune_notifications(now())`.execute(trx))).rejects.toThrow(
      /permission denied/,
    );
  });

  // Visibility only: this function holds no age rule (notification-rules.test.ts has that, for the one copy in shared).
  it('answers "may this account be told of this person" as the account’s own read does, in every role', async () => {
    const may = async (user: string, person: string) =>
      (
        await sql<{ ok: boolean }>`select kinship_auth.notification_can_see_person(${user}, ${person}) as ok`.execute(
          test.owner,
        )
      ).rows[0]!.ok;
    const add = async (birth: string | null, deceased = false) =>
      (
        await sql<{ id: string }>`
          insert into people (given_name, surname, birth_date, deceased)
          values ('Test', 'Hale', ${birth}, ${deceased}) returning id`.execute(test.owner)
      ).rows[0]!.id;
    const placeholder = (
      await sql<{ id: string }>`
        insert into people (given_name, surname, is_placeholder) values ('', '', true) returning id`.execute(test.owner)
    ).rows[0]!.id;
    const cases = {
      noBirthYear: await add(null),
      child: await add('2020'),
      adult: await add('1970-12-02'),
      deceased: family.person.walter,
      placeholder,
    };
    for (const [account, { id }] of Object.entries(family.account)) {
      const reads = await asUser(id, async (trx) =>
        (await sql<{ id: string }>`select id from people where not is_placeholder`.execute(trx)).rows.map((r) => r.id),
      );
      for (const [name, person] of Object.entries(cases)) {
        expect(await may(id, person), `${account}: ${name}`).toBe(reads.includes(person));
      }
      expect(await may(id, cases.placeholder), account).toBe(false);
      expect(await may(id, cases.deceased), account).toBe(true);
    }
    const nobody = '00000000-0000-4000-8000-000000000000';
    expect(await may(nobody, cases.adult)).toBe(false);
    expect(await may(family.account.user.id, nobody)).toBe(false);
    await sql`delete from people where id = any(${[cases.noBirthYear, cases.child, cases.adult, placeholder]}::uuid[])`.execute(
      test.owner,
    );
  });
});
