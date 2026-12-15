// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A person's crop of their profile photo over HTTP (step 58b, migration 0034, ADR 0046): the automatic crop, saving one, its own
// encrypted file and picture, who may, the bounds, a profile photo that changed meanwhile, going back to automatic, and what drops
// a crop (another profile photo, untagging, deleting the photo or the person). The photo itself never changes.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createObjectStore } from '../src/files/objects.js';
import { deriveFileKeys } from '../src/files/key.js';
import { createFilesService } from '../src/files/state.js';
import { CSRF, cookieHeader, createTestApp, login } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { ACCOUNTS, buildFamily, signInAll } from './helpers/family.js';
import type { AccountKey, Family, Json } from './helpers/family.js';
import { makeImage } from './helpers/images.js';

let t: TestApp;
let root: string;
let family: Family;
let as: Awaited<ReturnType<typeof signInAll>>;
const cookies = {} as Record<AccountKey, string>;
const key = randomBytes(32);
const keys = deriveFileKeys(key);

const filesDir = () => join(root, 'files');
const store = () => createObjectStore(filesDir(), () => keys);
const onDisk = () =>
  new Set(
    store()
      .list()
      .map((o) => o.storageId),
  );

/** A grey picture with one red square at (left, top): sharp's `attention` strategy finds it. */
async function pictureWithSpot(width: number, height: number, left: number, top: number): Promise<Buffer> {
  const spot = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#e01010' } })
    .png()
    .toBuffer();
  return sharp({ create: { width, height, channels: 3, background: '#808080' } })
    .composite([{ input: spot, left, top }])
    .png()
    .toBuffer();
}

async function upload(who: AccountKey, personId: string, body: Buffer): Promise<string> {
  const response = await t.app.inject({
    method: 'POST',
    url: `/api/people/${personId}/photos`,
    headers: { ...CSRF, 'content-type': 'image/png', cookie: cookies[who] },
    payload: body,
  });
  expect(response.statusCode).toBe(201);
  return (JSON.parse(response.body) as { photo: { id: string } }).photo.id;
}

/** Uploads a photo of the person and makes it their profile photo. */
async function profilePhoto(personId: string, body?: Buffer): Promise<string> {
  const id = await upload(
    'superadmin',
    personId,
    body ?? (await makeImage({ format: 'png', width: 600, height: 400 })),
  );
  expect((await as('superadmin', 'PATCH', `/api/people/${personId}`, { photoMediaId: id })).status).toBe(200);
  return id;
}

const crop = (personId: string) => `/api/people/${personId}/avatar-crop`;

async function cropRow(personId: string) {
  const r = await sql<{ id: string; storage_id: string; key_id: string; media_id: string }>`
    select id, storage_id, key_id, media_id from person_avatars where person_id = ${personId}`.execute(t.owner);
  return r.rows[0] ?? null;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'kinship-avatars-'));
  const files = createFilesService({ dir: filesDir(), key });
  await files.refresh();
  t = await createTestApp({ files, photoUploadsPer10Minutes: 100 });
  family = await buildFamily(t.owner);
  as = await signInAll(t.app, family);
  for (const who of ACCOUNTS) cookies[who] = cookieHeader(await login(t.app, family.account[who].email));
}, 120_000);

afterAll(async () => {
  await t.close();
  rmSync(root, { recursive: true, force: true });
});

describe('the automatic crop', () => {
  it('is the biggest square, where the photo’s own avatar put it, and the picture shown is still that avatar', async () => {
    const photo = await profilePhoto(family.person.walter, await pictureWithSpot(800, 400, 650, 150));
    const response = await as('user', 'GET', crop(family.person.walter));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      mediaId: photo,
      x: 400,
      y: 0,
      size: 400,
      width: 800,
      height: 400,
      automatic: true,
      avatarId: null,
    });
    expect((await as('user', 'GET', `/api/people/${family.person.walter}`)).body?.['person']).toMatchObject({
      photoMediaId: photo,
      avatarId: null,
    });
  });

  it('there is none without a profile photo, nor for a person who is not there', async () => {
    expect(await as('user', 'GET', crop(family.person.rosa))).toEqual({
      status: 404,
      body: { error: 'photo_not_found' },
    });
    expect((await as('user', 'GET', crop('3e9f2a3c-0000-4000-8000-000000000000'))).body).toEqual({
      error: 'person_not_found',
    });
    expect((await as('anonymous', 'GET', crop(family.person.walter))).status).toBe(401);
  });
});

describe('saving a crop', () => {
  it('makes a 192 px picture of that square, a file of its own sealed with the key, and leaves the photo as it was', async () => {
    const photo = await profilePhoto(family.person.daniel, await pictureWithSpot(600, 400, 20, 20));
    const before = (
      await sql<{ storage_id: string; avatar_storage_id: string }>`
        select storage_id, avatar_storage_id from media_files where id = ${photo}`.execute(t.owner)
    ).rows[0]!;
    const fullBefore = store().readRaw(before.storage_id);
    const avatarBefore = store().readRaw(before.avatar_storage_id);

    const saved = await as('familyadmin', 'PUT', crop(family.person.daniel), { mediaId: photo, x: 0, y: 0, size: 150 });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      mediaId: photo,
      x: 0,
      y: 0,
      size: 150,
      width: 600,
      height: 400,
      automatic: false,
    });
    const avatarId = saved.body?.['avatarId'] as string;
    const row = (await cropRow(family.person.daniel))!;
    expect(row).toMatchObject({ id: avatarId, media_id: photo, key_id: keys.keyId.toString('hex') });

    // On disk: a sealed file, not a picture. Opened: the red corner, 192 px square.
    expect(store().readRaw(row.storage_id).subarray(0, 4).toString('latin1')).toBe('KSFL');
    const picture = await as('user', 'GET', crop(family.person.daniel));
    expect(picture.body).toMatchObject({ automatic: false, avatarId, x: 0, y: 0, size: 150 });
    const served = await t.app.inject({
      method: 'GET',
      url: `/api/avatars/${avatarId}`,
      headers: { cookie: cookies.user },
    });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(served.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    const meta = await sharp(served.rawPayload).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([192, 192, 'png']);
    const { data } = await sharp(served.rawPayload).raw().toBuffer({ resolveWithObject: true });
    // The middle of the crop is in the red square (20..120 of 150, scaled to 192).
    const middle = (96 * 192 + 96) * 3;
    expect(data[middle]).toBeGreaterThan(200);
    expect(data[middle + 1]).toBeLessThan(60);

    // The photo and its own avatar did not change by a byte.
    expect(store().readRaw(before.storage_id).equals(fullBefore)).toBe(true);
    expect(store().readRaw(before.avatar_storage_id).equals(avatarBefore)).toBe(true);
    // Every person read carries the crop: the person, the people list, the tree and a photo's people.
    expect((await as('user', 'GET', `/api/people/${family.person.daniel}`)).body?.['person']).toMatchObject({
      avatarId,
    });
    const tree = await as('user', 'GET', `/api/tree/${family.person.daniel}`);
    expect((tree.body?.['people'] as Json[]).find((p) => p['id'] === family.person.daniel)).toMatchObject({ avatarId });
    const media = await as('user', 'GET', `/api/media?person=${family.person.daniel}`);
    expect((media.body?.['items'] as Json[])[0]?.['shows'][0]).toMatchObject({ avatarId });
    // A picture nobody has is not found, and the signed-out see nothing.
    expect(
      (
        await t.app.inject({
          method: 'GET',
          url: '/api/avatars/3e9f2a3c-0000-4000-8000-000000000000',
          headers: { cookie: cookies.user },
        })
      ).statusCode,
    ).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/api/avatars/${avatarId}` })).statusCode).toBe(401);
  });

  it('saving again makes a new picture with a new id and removes the last one’s file', async () => {
    const photo = (await cropRow(family.person.daniel))!.media_id;
    const first = (await cropRow(family.person.daniel))!;
    const again = await as('superadmin', 'PUT', crop(family.person.daniel), {
      mediaId: photo,
      x: 100,
      y: 50,
      size: 300,
    });
    expect(again.status).toBe(200);
    const second = (await cropRow(family.person.daniel))!;
    expect(second.id).not.toBe(first.id);
    expect(again.body?.['avatarId']).toBe(second.id);
    expect(onDisk().has(first.storage_id)).toBe(false);
    expect(onDisk().has(second.storage_id)).toBe(true);
    expect(
      (
        await t.app.inject({
          method: 'GET',
          url: `/api/avatars/${first.id}`,
          headers: { cookie: cookies.user },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('follows who may change that person: admins anyone; a Member their own person; a User and the signed-out never', async () => {
    const marcus = await profilePhoto(family.person.marcus);
    const sofia = await profilePhoto(family.person.sofia);
    const square = { x: 0, y: 0, size: 200 };
    expect((await as('member', 'PUT', crop(family.person.marcus), { mediaId: marcus, ...square })).status).toBe(200);
    expect((await as('member', 'PUT', crop(family.person.sofia), { mediaId: sofia, ...square })).status).toBe(403);
    expect((await as('unlinked', 'PUT', crop(family.person.marcus), { mediaId: marcus, ...square })).status).toBe(403);
    expect((await as('user', 'PUT', crop(family.person.marcus), { mediaId: marcus, ...square })).status).toBe(403);
    expect((await as('anonymous', 'PUT', crop(family.person.marcus), { mediaId: marcus, ...square })).status).toBe(401);
    expect((await as('user', 'DELETE', crop(family.person.marcus))).status).toBe(403);
    expect((await as('member', 'DELETE', crop(family.person.sofia))).status).toBe(403);
    expect(await cropRow(family.person.marcus)).not.toBeNull();
  });

  it('refuses a square that is not inside the photo, or smaller than 96 px, and leaves no file behind', async () => {
    const photo = await profilePhoto(family.person.elena);
    const files = onDisk().size;
    for (const square of [
      { x: 500, y: 0, size: 101 },
      { x: 0, y: 300, size: 101 },
      { x: 0, y: 0, size: 95 },
      { x: 0, y: 0, size: 401 },
    ]) {
      expect(await as('familyadmin', 'PUT', crop(family.person.elena), { mediaId: photo, ...square })).toEqual({
        status: 400,
        body: { error: 'invalid_crop' },
      });
    }
    for (const bad of [
      { mediaId: photo, x: -1, y: 0, size: 100 },
      { mediaId: photo, x: 0.5, y: 0, size: 100 },
      { mediaId: photo, x: 0, y: 0, size: 0 },
      { mediaId: photo, x: 0, y: 0 },
      { mediaId: photo, x: 0, y: 0, size: 100, extra: 1 },
    ]) {
      expect((await as('familyadmin', 'PUT', crop(family.person.elena), bad)).status).toBe(400);
    }
    // The smallest square, and a square the size of the short side, are fine.
    expect(
      (await as('familyadmin', 'PUT', crop(family.person.elena), { mediaId: photo, x: 504, y: 304, size: 96 })).status,
    ).toBe(200);
    expect(
      (await as('familyadmin', 'PUT', crop(family.person.elena), { mediaId: photo, x: 200, y: 0, size: 400 })).status,
    ).toBe(200);
    expect(onDisk().size).toBe(files + 1);
  });

  it('a small photo can be cropped down to its short side', async () => {
    const photo = await profilePhoto(family.person.beatriz, await makeImage({ format: 'png', width: 80, height: 60 }));
    const auto = await as('user', 'GET', crop(family.person.beatriz));
    expect(auto.body).toMatchObject({ size: 60, width: 80, height: 60, automatic: true });
    expect(
      (await as('superadmin', 'PUT', crop(family.person.beatriz), { mediaId: photo, x: 10, y: 0, size: 60 })).status,
    ).toBe(200);
    expect(
      (await as('superadmin', 'PUT', crop(family.person.beatriz), { mediaId: photo, x: 0, y: 0, size: 59 })).status,
    ).toBe(400);
  });

  it('a crop of a photo that is no longer the profile photo is refused (409), and so is one of another photo', async () => {
    const old = await profilePhoto(family.person.gabriel);
    const now = await profilePhoto(family.person.gabriel);
    const other = await upload(
      'superadmin',
      family.person.gabriel,
      await makeImage({ format: 'png', width: 300, height: 300 }),
    );
    for (const mediaId of [old, other, '3e9f2a3c-0000-4000-8000-000000000000', 'nope']) {
      expect(await as('superadmin', 'PUT', crop(family.person.gabriel), { mediaId, x: 0, y: 0, size: 100 })).toEqual({
        status: 409,
        body: { error: 'photo_changed' },
      });
    }
    expect(
      (await as('superadmin', 'PUT', crop(family.person.gabriel), { mediaId: now, x: 0, y: 0, size: 100 })).status,
    ).toBe(200);
  });
});

describe('going back to the automatic crop', () => {
  it('deletes the crop and its file; doing it again is not an error', async () => {
    const row = (await cropRow(family.person.marcus))!;
    expect((await as('member', 'DELETE', crop(family.person.marcus))).status).toBe(204);
    expect(await cropRow(family.person.marcus)).toBeNull();
    expect(onDisk().has(row.storage_id)).toBe(false);
    expect((await as('user', 'GET', crop(family.person.marcus))).body).toMatchObject({
      automatic: true,
      avatarId: null,
    });
    expect((await as('member', 'DELETE', crop(family.person.marcus))).status).toBe(204);
  });
});

describe('what drops a crop', () => {
  async function cropped(personKey: keyof Family['person']) {
    const person = family.person[personKey];
    const photo = await profilePhoto(person);
    expect((await as('superadmin', 'PUT', crop(person), { mediaId: photo, x: 0, y: 0, size: 200 })).status).toBe(200);
    return { person, photo, row: (await cropRow(person))! };
  }

  it('another profile photo, or none', async () => {
    const a = await cropped('tomas');
    await profilePhoto(a.person);
    expect(await cropRow(a.person)).toBeNull();
    expect((await as('user', 'GET', `/api/people/${a.person}`)).body?.['person']).toMatchObject({ avatarId: null });
    const b = await cropped('tomas');
    expect((await as('superadmin', 'PATCH', `/api/people/${a.person}`, { photoMediaId: null })).status).toBe(200);
    expect(await cropRow(b.person)).toBeNull();
    // Setting the same photo again keeps it.
    const c = await cropped('tomas');
    expect((await as('superadmin', 'PATCH', `/api/people/${c.person}`, { photoMediaId: c.photo })).status).toBe(200);
    expect((await cropRow(c.person))?.id).toBe(c.row.id);
  });

  it('untagging the person from the photo', async () => {
    const a = await cropped('priya');
    expect((await as('superadmin', 'DELETE', `/api/people/${a.person}/photos/${a.photo}`)).status).toBe(204);
    expect(await cropRow(a.person)).toBeNull();
  });

  it('deleting the photo: the crop’s file goes with the photo’s', async () => {
    const a = await cropped('priya');
    expect((await as('superadmin', 'DELETE', `/api/media/${a.photo}`)).status).toBe(204);
    expect(await cropRow(a.person)).toBeNull();
    expect(onDisk().has(a.row.storage_id)).toBe(false);
  });

  it('deleting the person: their crop’s file goes too', async () => {
    const a = await cropped('leo');
    expect((await as('superadmin', 'DELETE', `/api/people/${a.person}?confirm=true`)).status).toBe(204);
    expect(onDisk().has(a.row.storage_id)).toBe(false);
  });
});
