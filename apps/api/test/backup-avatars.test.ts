// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The people's crops (0034, step 58b) in backups: a backup with files carries each crop's file and counts it; the test of a backup
// checks it is covered; a restore brings the crop and its file back, byte for byte. And an archive from before 0034 (0.3.0 is
// schema 24, here schema 33 and 24) restores with its photos: the restore's check of the files must not name a table that the
// archive's schema does not have yet.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { createBackup, readFilesIndex, openArchive } from '../src/backup/archive.js';
import type { BackupContext } from '../src/backup/archive.js';
import { restoreBackup } from '../src/backup/restore.js';
import type { RestoreHooks } from '../src/backup/restore.js';
import { verifyBackup } from '../src/backup/verify.js';
import { deriveFileKeys } from '../src/files/key.js';
import { createObjectStore } from '../src/files/objects.js';
import { ensureAppRole } from '../src/migrations/roles.js';
import { runMigrations } from '../src/migrations/runner.js';
import { createTestDatabase } from './helpers/db.js';
import { buildFamily } from './helpers/family.js';
import type { Family } from './helpers/family.js';
import { realMigrationsDir, removeMigrationsFrom, tempMigrationsDir } from './helpers/migrations-dir.js';
import { addTestPhoto, setUpFilesFolder } from './helpers/photos.js';
import { testConfig, testTools } from './helpers/pg-tools.js';

const PASS = 'a long backup passphrase for tests';
const CHEAP = { N: 2 ** 4, r: 8, p: 1 };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const hooks = (): RestoreHooks => ({ progress: () => undefined, confirm: () => Promise.resolve(true) });

async function rig(migrationsDir = realMigrationsDir) {
  const test = await createTestDatabase();
  cleanups.push(() => test.cleanup());
  await ensureAppRole(test.owner, test.config.appUser, test.config.appPassword);
  await runMigrations(test.owner, { dir: migrationsDir, appRole: test.config.appUser });
  const family: Family = await buildFamily(test.owner);
  await sql`insert into family_tree (id, name) values (true, 'Hale Family')`.execute(test.owner);
  const dir = mkdtempSync(join(tmpdir(), 'kinship-bavatars-'));
  const filesDir = `${dir}-files`;
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => rmSync(filesDir, { recursive: true, force: true }),
  );
  const configured = randomBytes(32);
  const ctx: BackupContext = {
    config: { ...testConfig(test, dir, PASS), migrationsDir, files: { dir: filesDir, key: configured } },
    tools: testTools(),
    log: () => undefined,
    appVersion: '0.4.0-test',
    kdf: CHEAP,
  };
  setUpFilesFolder(filesDir);
  const sealed = deriveFileKeys(configured);
  return { test, family, dir, filesDir, ctx, sealed, store: createObjectStore(filesDir, () => sealed) };
}

/** Marcus's profile photo, and his crop of it (a file of its own), the way the API leaves them. */
async function withCrop(r: Awaited<ReturnType<typeof rig>>) {
  const photo = await addTestPhoto(r.test.owner, r.filesDir, r.sealed);
  const marcus = r.family.person.marcus;
  await sql`insert into media_people (media_id, person_id) values (${photo.id}, ${marcus})`.execute(r.test.owner);
  await sql`update people set photo_media_id = ${photo.id} where id = ${marcus}`.execute(r.test.owner);
  const bytes = randomBytes(700);
  const file = r.store.put(bytes);
  const row = await sql<{ id: string }>`
    insert into person_avatars (person_id, media_id, x, y, size, storage_id, bytes, key_id)
    values (${marcus}, ${photo.id}, 10, 20, 300, ${file.storageId}, ${file.bytes}, ${r.sealed.keyId.toString('hex')})
    returning id`.execute(r.test.owner);
  return { photo, crop: { id: row.rows[0]!.id, storageId: file.storageId, bytes, size: file.bytes } };
}

describe('a backup with files', () => {
  it('carries each crop’s file, counts it, and its test says every file is covered', async () => {
    const r = await rig();
    const { photo, crop } = await withCrop(r);
    const made = await createBackup(r.ctx, { kind: 'manual', includeFiles: true });
    const opened = await openArchive(made.path, PASS, testTools(), r.dir);
    try {
      const index = await readFilesIndex(opened);
      expect(index.files.map((f) => f.name).sort()).toEqual(
        [photo.storageId, photo.avatarStorageId, crop.storageId].sort(),
      );
      expect(made.manifest.files).toMatchObject({ included: true, count: 3 });
      expect(made.manifest.files.bytes).toBe(index.files.reduce((sum, f) => sum + f.bytes, 0));
    } finally {
      opened.cleanup();
    }
    const tested = await verifyBackup(r.ctx, made.path);
    expect(tested.ok).toBe(true);
    expect(tested.checks.find((c) => c.name === 'Every photo in the database is in the backup')).toMatchObject({
      ok: true,
    });
  }, 120_000);

  it('a restore brings the crop and its file back, byte for byte', async () => {
    const r = await rig();
    const { crop } = await withCrop(r);
    const made = await createBackup(r.ctx, { kind: 'manual', includeFiles: true });
    // After the backup the crop goes (back to automatic) and its file with it.
    await sql`delete from person_avatars`.execute(r.test.owner);
    r.store.remove(crop.storageId);
    const report = await restoreBackup(r.ctx, made.path, hooks());
    expect(report.cancelled).toBe(false);
    const rows = await sql<{ id: string; storage_id: string }>`select id, storage_id from person_avatars`.execute(
      r.test.owner,
    );
    expect(rows.rows).toEqual([{ id: crop.id, storage_id: crop.storageId }]);
    expect(r.store.read(crop.storageId).equals(crop.bytes)).toBe(true);
  }, 180_000);

  it('a database-only backup leaves the files alone: the crop and its file stay as they are', async () => {
    const r = await rig();
    await withCrop(r);
    const made = await createBackup(r.ctx, { kind: 'manual', includeFiles: false });
    expect(made.manifest.files.included).toBe(false);
    // A database-only backup leaves the files alone: the crop's file is still there and still in use.
    const report = await restoreBackup(r.ctx, made.path, hooks());
    expect(report.cancelled).toBe(false);
    expect(
      (await sql<{ n: number }>`select count(*)::integer as n from person_avatars`.execute(r.test.owner)).rows[0]!.n,
    ).toBe(1);
  }, 180_000);
});

describe('an archive from before the crops', () => {
  for (const schema of [33, 24]) {
    it(`at schema ${schema}, with photos, restores on this image and gains the empty crop table`, async () => {
      const older = await tempMigrationsDir(true);
      cleanups.push(() => older.remove());
      await removeMigrationsFrom(older.dir, schema + 1);
      const r = await rig(older.dir);
      const photo = await addTestPhoto(r.test.owner, r.filesDir, r.sealed);
      const made = await createBackup(r.ctx, { kind: 'manual', includeFiles: true });
      expect(made.manifest.schema).toBe(schema);
      expect(made.manifest.files).toMatchObject({ included: true, count: 2 });

      const newImage: BackupContext = { ...r.ctx, config: { ...r.ctx.config, migrationsDir: realMigrationsDir } };
      const tested = await verifyBackup(newImage, made.path);
      expect(tested.ok).toBe(true);
      const report = await restoreBackup(newImage, made.path, hooks());
      expect(report.cancelled).toBe(false);
      expect(report.migrationsApplied.at(-1)).toBe('0034_person_avatars');
      expect(
        (await sql<{ n: number }>`select count(*)::integer as n from person_avatars`.execute(r.test.owner)).rows[0]!.n,
      ).toBe(0);
      expect(r.store.read(photo.storageId).equals(photo.full)).toBe(true);
    }, 180_000);
  }
});
