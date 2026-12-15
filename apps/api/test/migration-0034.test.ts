// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0034 (step 58b): the people's crops of their profile photos. Part one: on a database at 0033 with a family, photos and
// a profile photo it changes no row, adds an empty table the app role may read, add to and delete from (never update), and the two
// start-up functions answer the same as before. Part two: the rules, past the API: row-level security refuses a crop of anything
// but the person's current profile photo, a square outside the photo and an account that may not change the person; the database
// itself drops a crop when the profile photo changes or goes, the person is untagged, or the photo or the person is deleted; and
// the crop files are files in use for the sweeper and the key check.
import { randomBytes } from 'node:crypto';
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

const FILE = '0034_person_avatars.sql';
const hex = (n: number, seed: string) => seed.repeat(n).slice(0, n);
/** A fresh file name: 32 random hex characters. */
const name = () => randomBytes(16).toString('hex');

/** A media row (no file: nothing here reads one), linked to the person. */
async function photo(owner: Kysely<unknown>, personId: string, width = 640, height = 480): Promise<string> {
  const row = await sql<{ id: string }>`
    insert into media_files (storage_id, avatar_storage_id, mime, size, avatar_size, width, height, key_id)
    values (${name()}, ${name()}, 'image/jpeg', 100, 10, ${width}, ${height}, ${hex(16, 'a')})
    returning id`.execute(owner);
  const id = row.rows[0]!.id;
  await sql`insert into media_people (media_id, person_id) values (${id}, ${personId})`.execute(owner);
  return id;
}

describe('migration 0034 on a database at 0033 with photos', () => {
  it('changes no row, adds an empty table the app role may read, insert into and delete from, and nothing else', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    const app = createAppDb(test.config);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 34);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0033_notifications');
      const family = await buildFamily(test.owner);
      const media = await photo(test.owner, family.person.marcus);
      await sql`update people set photo_media_id = ${media} where id = ${family.person.marcus}`.execute(test.owner);
      const snapshot = async () =>
        (
          await sql`select (select json_agg(p order by p.id) from people p) as people,
                           (select json_agg(m order by m.id) from media_files m) as media,
                           (select json_agg(mp order by mp.media_id, mp.person_id) from media_people mp) as links,
                           (select array_agg(id order by id) from kinship_media_storage_ids() id) as names,
                           (select array_agg(id order by id) from kinship_media_key_ids() id) as keys`.execute(
            test.owner,
          )
        ).rows[0];
      const was = await snapshot();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0034_person_avatars']);
      expect(await snapshot()).toEqual(was);
      expect(
        (await sql<{ n: number }>`select count(*)::integer as n from person_avatars`.execute(test.owner)).rows[0]!.n,
      ).toBe(0);

      const may = await sql<{ s: boolean; i: boolean; u: boolean; d: boolean; ii: boolean; ic: boolean }>`
        select has_table_privilege(${test.config.appUser}, 'person_avatars', 'SELECT') as s,
               has_any_column_privilege(${test.config.appUser}, 'person_avatars', 'INSERT') as i,
               has_any_column_privilege(${test.config.appUser}, 'person_avatars', 'UPDATE') as u,
               has_table_privilege(${test.config.appUser}, 'person_avatars', 'DELETE') as d,
               has_column_privilege(${test.config.appUser}, 'person_avatars', 'id', 'INSERT') as ii,
               has_column_privilege(${test.config.appUser}, 'person_avatars', 'created_at', 'INSERT') as ic`.execute(
        test.owner,
      );
      expect(may.rows[0]).toEqual({ s: true, i: true, u: false, d: true, ii: false, ic: false });
      const trigger = await sql<{ app: boolean; pub: boolean }>`
        select has_function_privilege(${test.config.appUser}, 'public.kinship_drop_stale_avatar()', 'EXECUTE') as app,
               has_function_privilege('public', 'public.kinship_drop_stale_avatar()', 'EXECUTE') as pub`.execute(
        test.owner,
      );
      expect(trigger.rows[0]).toEqual({ app: false, pub: false });
      const rls = await sql<{ on: boolean; forced: boolean }>`
        select relrowsecurity as on, relforcerowsecurity as forced from pg_class where oid = 'public.person_avatars'::regclass`.execute(
        test.owner,
      );
      expect(rls.rows[0]).toEqual({ on: true, forced: false });
    } finally {
      await app.destroy();
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});

describe('the rules in 0034', () => {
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
  const profile = async (personId: string, width = 640, height = 480) => {
    const id = await photo(test.owner, personId, width, height);
    await sql`update people set photo_media_id = ${id} where id = ${personId}`.execute(test.owner);
    return id;
  };
  const insertCrop = (trx: Kysely<Database>, personId: string, mediaId: string, square = { x: 0, y: 0, size: 100 }) =>
    sql`insert into person_avatars (person_id, media_id, x, y, size, storage_id, bytes, key_id)
        values (${personId}, ${mediaId}, ${square.x}, ${square.y}, ${square.size}, ${name()}, 50, ${hex(16, 'a')})`.execute(
      trx,
    );
  const cropOf = async (personId: string) =>
    (
      await sql<{
        id: string;
        storage_id: string;
      }>`select id, storage_id from person_avatars where person_id = ${personId}`.execute(test.owner)
    ).rows[0] ?? null;

  it('an account that may change the person saves a crop of their current profile photo; everyone signed in reads it', async () => {
    const media = await profile(family.person.marcus);
    await asUser(family.account.member.id, (trx) => insertCrop(trx, family.person.marcus, media));
    expect(await cropOf(family.person.marcus)).not.toBeNull();
    const seen = await asUser(family.account.user.id, (trx) =>
      sql<{ n: number }>`select count(*)::integer as n from person_avatars`.execute(trx),
    );
    expect(seen.rows[0]!.n).toBe(1);
    // Signed out: nothing.
    const none = await app
      .transaction()
      .execute((trx) => sql<{ n: number }>`select count(*)::integer as n from person_avatars`.execute(trx));
    expect(none.rows[0]!.n).toBe(0);
  });

  it('row-level security refuses, past the API: someone who may not change the person, another photo, a square outside', async () => {
    const media = await profile(family.person.sofia, 300, 200);
    const other = await photo(test.owner, family.person.sofia);
    for (const who of ['member', 'unlinked', 'user'] as const) {
      await expect(
        asUser(family.account[who].id, (trx) => insertCrop(trx, family.person.sofia, media)),
      ).rejects.toThrow(/row-level security/);
    }
    await expect(
      asUser(family.account.superadmin.id, (trx) => insertCrop(trx, family.person.sofia, other)),
    ).rejects.toThrow(/row-level security/);
    for (const square of [
      { x: 201, y: 0, size: 100 },
      { x: 0, y: 101, size: 100 },
      { x: 0, y: 0, size: 201 },
    ]) {
      await expect(
        asUser(family.account.superadmin.id, (trx) => insertCrop(trx, family.person.sofia, media, square)),
      ).rejects.toThrow(/row-level security/);
    }
    await asUser(family.account.superadmin.id, (trx) =>
      insertCrop(trx, family.person.sofia, media, { x: 100, y: 0, size: 200 }),
    );
    // A Member deletes no crop of someone they may not change (nothing happens), and nobody updates one.
    await asUser(family.account.member.id, (trx) =>
      sql`delete from person_avatars where person_id = ${family.person.sofia}`.execute(trx),
    );
    expect(await cropOf(family.person.sofia)).not.toBeNull();
    await expect(
      asUser(family.account.superadmin.id, (trx) => sql`update person_avatars set x = 0`.execute(trx)),
    ).rejects.toThrow(/permission denied/);
  });

  it('the database drops a crop when the profile photo changes or goes, but not when the same photo is set again', async () => {
    const first = await profile(family.person.daniel);
    await asUser(family.account.superadmin.id, (trx) => insertCrop(trx, family.person.daniel, first));
    // Set again as the app role, the way the API does: the crop stays.
    await asUser(family.account.superadmin.id, (trx) =>
      sql`update people set photo_media_id = ${first} where id = ${family.person.daniel}`.execute(trx),
    );
    expect(await cropOf(family.person.daniel)).not.toBeNull();
    const second = await photo(test.owner, family.person.daniel);
    await asUser(family.account.superadmin.id, (trx) =>
      sql`update people set photo_media_id = ${second} where id = ${family.person.daniel}`.execute(trx),
    );
    expect(await cropOf(family.person.daniel)).toBeNull();
    await asUser(family.account.superadmin.id, (trx) => insertCrop(trx, family.person.daniel, second));
    await asUser(family.account.superadmin.id, (trx) =>
      sql`update people set photo_media_id = null where id = ${family.person.daniel}`.execute(trx),
    );
    expect(await cropOf(family.person.daniel)).toBeNull();
  });

  it('untagging the person, deleting the photo or deleting the person drops it (as the app role, through the cascades)', async () => {
    const a = await profile(family.person.elena);
    await asUser(family.account.superadmin.id, (trx) => insertCrop(trx, family.person.elena, a));
    await asUser(family.account.familyadmin.id, (trx) =>
      sql`delete from media_people where media_id = ${a} and person_id = ${family.person.elena}`.execute(trx),
    );
    expect(await cropOf(family.person.elena)).toBeNull();

    const b = await profile(family.person.elena);
    await asUser(family.account.superadmin.id, (trx) => insertCrop(trx, family.person.elena, b));
    await asUser(family.account.superadmin.id, (trx) => sql`delete from media_files where id = ${b}`.execute(trx));
    expect(await cropOf(family.person.elena)).toBeNull();

    const c = await profile(family.person.gabriel);
    await asUser(family.account.superadmin.id, (trx) => insertCrop(trx, family.person.gabriel, c));
    await sql`delete from people where id = ${family.person.gabriel}`.execute(test.owner);
    expect(await cropOf(family.person.gabriel)).toBeNull();
  });

  it('the crop files are files in use (sweeper) with their key (start-up check), for the app role', async () => {
    const media = await profile(family.person.tomas);
    await sql`insert into person_avatars (person_id, media_id, x, y, size, storage_id, bytes, key_id)
              values (${family.person.tomas}, ${media}, 0, 0, 100, ${hex(32, 'e')}, 50, ${hex(16, 'b')})`.execute(
      test.owner,
    );
    const names = await sql<{ id: string }>`select kinship_media_storage_ids() as id`.execute(app);
    expect(names.rows.map((r) => r.id)).toContain(hex(32, 'e'));
    const ids = await sql<{ id: string }>`select kinship_media_key_ids() as id`.execute(app);
    expect(ids.rows.map((r) => r.id).sort()).toEqual([hex(16, 'a'), hex(16, 'b')]);
  });
});
