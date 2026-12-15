// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Migration 0035 (step 59a): a photo's location. Part one: on a database at 0034 with a family and photos it changes no row and
// adds an empty table the app role may read, insert into, update (the position only) and delete from, and one function it may run.
// Part two: the rules, past the API: the database refuses an unrounded position that is not marked exact, 0,0 and positions off
// the map; row-level security lets only admins and the uploader read and remove it and only the uploader (Member or admin) keep
// it; the drop function works for anyone who may change a person in the photo and nobody else; and the location goes with its photo.
import { randomBytes } from 'node:crypto';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import type { Kysely, QueryExecutorProvider } from 'kysely';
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

const FILE = '0035_media_locations.sql';
const name = () => randomBytes(16).toString('hex');

/** A media row (no file: nothing here reads one), uploaded by `uploadedBy` and linked to the person. */
async function photo(owner: Kysely<unknown>, personId: string, uploadedBy: string | null = null): Promise<string> {
  const row = await sql<{ id: string }>`
    insert into media_files (storage_id, avatar_storage_id, mime, size, avatar_size, width, height, key_id, uploaded_by)
    values (${name()}, ${name()}, 'image/jpeg', 100, 10, 640, 480, ${'a'.repeat(16)}, ${uploadedBy})
    returning id`.execute(owner);
  const id = row.rows[0]!.id;
  await sql`insert into media_people (media_id, person_id) values (${id}, ${personId})`.execute(owner);
  return id;
}

describe('migration 0035 on a database at 0034 with photos', () => {
  it('changes no row, adds an empty table and one function for the app role, and nothing else', async () => {
    const test = await createTestDatabase();
    const dir = await tempMigrationsDir(true);
    try {
      await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
      await removeMigrationsFrom(dir.dir, 35);
      const before = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(before.applied.at(-1)).toBe('0034_person_avatars');
      const family = await buildFamily(test.owner);
      await photo(test.owner, family.person.marcus, family.account.member.id);
      const snapshot = async () =>
        (
          await sql`select (select json_agg(p order by p.id) from people p) as people,
                           (select json_agg(m order by m.id) from media_files m) as media,
                           (select json_agg(mp order by mp.media_id, mp.person_id) from media_people mp) as links`.execute(
            test.owner,
          )
        ).rows[0];
      const was = await snapshot();

      await cp(join(realMigrationsDir, FILE), join(dir.dir, FILE));
      const result = await runMigrations(test.owner, { dir: dir.dir, appRole: test.config.appUser });
      expect(result.applied).toEqual(['0035_media_locations']);
      expect(await snapshot()).toEqual(was);
      expect(
        (await sql<{ n: number }>`select count(*)::integer as n from media_locations`.execute(test.owner)).rows[0]!.n,
      ).toBe(0);

      const app = test.config.appUser;
      const may = await sql<Record<string, boolean>>`
        select has_table_privilege(${app}, 'media_locations', 'SELECT') as s,
               has_table_privilege(${app}, 'media_locations', 'DELETE') as d,
               has_column_privilege(${app}, 'media_locations', 'media_id', 'INSERT') as i_media,
               has_column_privilege(${app}, 'media_locations', 'latitude', 'INSERT') as i_lat,
               has_column_privilege(${app}, 'media_locations', 'created_at', 'INSERT') as i_created,
               has_column_privilege(${app}, 'media_locations', 'latitude', 'UPDATE') as u_lat,
               has_column_privilege(${app}, 'media_locations', 'exact', 'UPDATE') as u_exact,
               has_column_privilege(${app}, 'media_locations', 'media_id', 'UPDATE') as u_media,
               has_column_privilege(${app}, 'media_locations', 'created_at', 'UPDATE') as u_created,
               has_function_privilege(${app}, 'public.kinship_drop_media_location(uuid)', 'EXECUTE') as f_app,
               has_function_privilege('public', 'public.kinship_drop_media_location(uuid)', 'EXECUTE') as f_pub`.execute(
        test.owner,
      );
      expect(may.rows[0]).toEqual({
        s: true,
        d: true,
        i_media: true,
        i_lat: true,
        i_created: false,
        u_lat: true,
        u_exact: true,
        u_media: false,
        u_created: false,
        f_app: true,
        f_pub: false,
      });
      const rls = await sql<{ on: boolean; forced: boolean }>`
        select relrowsecurity as on, relforcerowsecurity as forced from pg_class where oid = 'public.media_locations'::regclass`.execute(
        test.owner,
      );
      expect(rls.rows[0]).toEqual({ on: true, forced: false });
    } finally {
      await dir.remove();
      await test.cleanup();
    }
  }, 60_000);
});

describe('the rules in 0035', () => {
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
  const keep = (
    trx: QueryExecutorProvider,
    media: string,
    lat: number | string,
    lng: number | string,
    exact: boolean,
  ) =>
    sql`insert into media_locations (media_id, latitude, longitude, exact) values (${media}, ${lat}, ${lng}, ${exact})`.execute(
      trx,
    );
  const stored = async (media: string) =>
    (
      await sql<{ latitude: string; longitude: string; exact: boolean }>`
        select latitude::text as latitude, longitude::text as longitude, exact from media_locations where media_id = ${media}`.execute(
        test.owner,
      )
    ).rows[0] ?? null;
  const count = async (trx: QueryExecutorProvider, media: string) =>
    (
      await sql<{ n: number }>`select count(*)::integer as n from media_locations where media_id = ${media}`.execute(
        trx,
      )
    ).rows[0]!.n;

  it('refuses an unrounded position not marked exact, 0,0, and positions off the map, even from the owner', async () => {
    const media = await photo(test.owner, family.person.marcus, family.account.member.id);
    await expect(keep(test.owner, media, '40.446111', '-79.98', false)).rejects.toThrow(/media_locations_rounded/);
    await expect(keep(test.owner, media, '40.45', '-79.982222', false)).rejects.toThrow(/media_locations_rounded/);
    await expect(keep(test.owner, media, 0, 0, true)).rejects.toThrow(/media_locations_not_null_island/);
    await expect(keep(test.owner, media, 90.5, 10, true)).rejects.toThrow(/check constraint/);
    await expect(keep(test.owner, media, 10, -180.5, true)).rejects.toThrow(/check constraint/);
    await keep(test.owner, media, '40.45', '-79.98', false);
    expect(await stored(media)).toEqual({ latitude: '40.450000', longitude: '-79.980000', exact: false });
    await sql`update media_locations set latitude = 40.446111, longitude = -79.982222, exact = true where media_id = ${media}`.execute(
      test.owner,
    );
    expect(await stored(media)).toEqual({ latitude: '40.446111', longitude: '-79.982222', exact: true });
    await expect(
      sql`update media_locations set exact = false where media_id = ${media}`.execute(test.owner),
    ).rejects.toThrow(/media_locations_rounded/);
  });

  it('only the uploader keeps or changes it; only admins and the uploader read and remove it', async () => {
    const media = await photo(test.owner, family.person.marcus, family.account.member.id);
    // An admin may not keep a location on someone else's photo; nor may anyone else.
    for (const who of ['superadmin', 'familyadmin', 'unlinked', 'user'] as const)
      await expect(asUser(family.account[who].id, (trx) => keep(trx, media, 1.5, 2.5, false))).rejects.toThrow(
        /row-level security/,
      );
    await asUser(family.account.member.id, (trx) => keep(trx, media, 1.5, 2.5, false));
    for (const who of ['member', 'superadmin', 'familyadmin'] as const)
      expect(await asUser(family.account[who].id, (trx) => count(trx, media))).toBe(1);
    for (const who of ['unlinked', 'user'] as const)
      expect(await asUser(family.account[who].id, (trx) => count(trx, media))).toBe(0);
    // Signed out: nothing.
    expect(await app.transaction().execute((trx) => count(trx, media))).toBe(0);
    // An admin changes nothing (the update policy is the uploader's), others remove nothing; an admin removes it.
    await asUser(family.account.superadmin.id, (trx) =>
      sql`update media_locations set latitude = 3.5 where media_id = ${media}`.execute(trx),
    );
    expect((await stored(media))!.latitude).toBe('1.500000');
    await asUser(family.account.member.id, (trx) =>
      sql`update media_locations set latitude = 3.5 where media_id = ${media}`.execute(trx),
    );
    expect((await stored(media))!.latitude).toBe('3.500000');
    for (const who of ['unlinked', 'user'] as const)
      await asUser(family.account[who].id, (trx) =>
        sql`delete from media_locations where media_id = ${media}`.execute(trx),
      );
    expect(await stored(media)).not.toBeNull();
    await asUser(family.account.familyadmin.id, (trx) =>
      sql`delete from media_locations where media_id = ${media}`.execute(trx),
    );
    expect(await stored(media)).toBeNull();
    // A User who uploaded a photo (as a Member, before a role change) cannot keep a location, but reads and removes it.
    const old = await photo(test.owner, family.person.sofia, family.account.user.id);
    await expect(asUser(family.account.user.id, (trx) => keep(trx, old, 1.5, 2.5, false))).rejects.toThrow(
      /row-level security/,
    );
    await keep(test.owner, old, 1.5, 2.5, false);
    expect(await asUser(family.account.user.id, (trx) => count(trx, old))).toBe(1);
    await asUser(family.account.user.id, (trx) =>
      sql`delete from media_locations where media_id = ${old}`.execute(trx),
    );
    expect(await stored(old)).toBeNull();
  });

  it('the drop function works for anyone who may change a person in the photo, and nobody else', async () => {
    const media = await photo(test.owner, family.person.marcus, family.account.superadmin.id);
    await keep(test.owner, media, 1.5, 2.5, false);
    const drop = (who: 'member' | 'unlinked' | 'user') =>
      asUser(family.account[who].id, (trx) =>
        sql<{ d: boolean }>`select public.kinship_drop_media_location(${media}::uuid) as d`.execute(trx),
      );
    // Unlinked may change nobody in it, nor may a User: refused, nothing dropped.
    expect((await drop('unlinked')).rows[0]!.d).toBe(false);
    expect((await drop('user')).rows[0]!.d).toBe(false);
    expect(await stored(media)).not.toBeNull();
    // The Member may change Marcus: dropped, though they could never read it.
    expect((await drop('member')).rows[0]!.d).toBe(true);
    expect(await stored(media)).toBeNull();
    expect((await drop('member')).rows[0]!.d).toBe(false);
  });

  it('goes with its photo', async () => {
    const media = await photo(test.owner, family.person.marcus, family.account.member.id);
    await keep(test.owner, media, 1.5, 2.5, false);
    await sql`delete from media_files where id = ${media}`.execute(test.owner);
    expect(await stored(media)).toBeNull();
  });
});
