// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A photo's location over HTTP (step 59a, ADR 0047): offered at upload from the picture's GPS, kept only when the uploader says so,
// rounded to 2 decimals unless exact (the unrounded value is never written), seen and removed by the uploader and admins only,
// never in a list, and never offered, kept or shown for a photo of a living person who may be under 18.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFilesService } from '../src/files/state.js';
import { CSRF, cookieHeader, createTestApp, login } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { ACCOUNTS, buildFamily, insertPersonRow, signInAll } from './helpers/family.js';
import type { AccountKey, Family, Json } from './helpers/family.js';
import { makeImage } from './helpers/images.js';

let t: TestApp;
let root: string;
let family: Family;
let as: Awaited<ReturnType<typeof signInAll>>;
const cookies = {} as Record<AccountKey, string>;

/** Where makeImage's GPS puts a picture: 40 26' 46" N, 79 58' 56" W. */
const EXIF_PLACE = { latitude: 40.446111, longitude: -79.982222 };

async function upload(who: AccountKey, personId: string, gps = true) {
  const response = await t.app.inject({
    method: 'POST',
    url: `/api/people/${personId}/photos`,
    headers: { ...CSRF, 'content-type': 'image/jpeg', cookie: cookies[who] },
    payload: await makeImage({ gps }),
  });
  expect(response.statusCode).toBe(201);
  return JSON.parse(response.body) as {
    photo: Json;
    suggestedLocation: { latitude: number; longitude: number } | null;
    locationWithheld: boolean;
  };
}

const stored = async (mediaId: string) =>
  (
    await sql<{ latitude: string; longitude: string; exact: boolean }>`
      select latitude::text as latitude, longitude::text as longitude, exact from media_locations where media_id = ${mediaId}`.execute(
      t.owner,
    )
  ).rows[0] ?? null;

const put = (who: AccountKey | 'anonymous', id: string, body: unknown) =>
  as(who, 'PUT', `/api/media/${id}/location`, body);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'kinship-media-location-'));
  const files = createFilesService({ dir: join(root, 'files'), key: randomBytes(32) });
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

describe('at upload', () => {
  it('offers the GPS position to the uploader, saves nothing, and says who may see a location', async () => {
    const { photo, suggestedLocation, locationWithheld } = await upload('member', family.person.marcus);
    expect(suggestedLocation).toEqual(EXIF_PLACE);
    expect(locationWithheld).toBe(false);
    expect(await stored(photo['id'] as string)).toBeNull();
    expect((photo['permissions'] as Json)['location']).toBe(true);
    const seen = (await as('user', 'GET', `/api/people/${family.person.marcus}/photos`)).body!['items'] as Json[];
    const mine = seen.find((p) => p['id'] === photo['id'])!;
    expect((mine['permissions'] as Json)['location']).toBe(false);
    const admin = (await as('familyadmin', 'GET', `/api/people/${family.person.marcus}/photos`)).body![
      'items'
    ] as Json[];
    expect((admin.find((p) => p['id'] === photo['id'])!['permissions'] as Json)['location']).toBe(true);
  });

  it('offers nothing for a picture with no GPS', async () => {
    const { suggestedLocation, locationWithheld } = await upload('member', family.person.marcus, false);
    expect([suggestedLocation, locationWithheld]).toEqual([null, false]);
  });

  it('never sends the position for a living person who may be under 18 or has no birth year; the dead are fine', async () => {
    const nobody = await insertPersonRow(t.owner, 'Nora', 'Hale');
    for (const person of [family.person.leo, nobody]) {
      const { suggestedLocation, locationWithheld } = await upload('superadmin', person);
      expect([suggestedLocation, locationWithheld]).toEqual([null, true]);
    }
    // Without GPS there is nothing to withhold.
    expect((await upload('superadmin', family.person.leo, false)).locationWithheld).toBe(false);
    expect((await upload('superadmin', family.person.walter)).suggestedLocation).toEqual(EXIF_PLACE);
  });
});

describe('keeping it', () => {
  it('rounds to 2 decimals unless exact; the unrounded value is never written', async () => {
    const id = (await upload('member', family.person.marcus)).photo['id'] as string;
    const rounded = await put('member', id, { ...EXIF_PLACE, exact: false });
    expect(rounded.status).toBe(200);
    expect(rounded.body).toEqual({
      location: { latitude: 40.45, longitude: -79.98, exact: false },
      allowed: true,
    });
    expect(await stored(id)).toEqual({ latitude: '40.450000', longitude: '-79.980000', exact: false });

    const exact = await put('member', id, { ...EXIF_PLACE, exact: true });
    expect(exact.body).toEqual({ location: { ...EXIF_PLACE, exact: true }, allowed: true });
    expect(await stored(id)).toEqual({ latitude: '40.446111', longitude: '-79.982222', exact: true });

    // Back to rounded: the exact value is gone from the database.
    await put('member', id, { ...EXIF_PLACE, exact: false });
    expect(await stored(id)).toEqual({ latitude: '40.450000', longitude: '-79.980000', exact: false });
  });

  it('rounds half away from zero, in decimal (51.505 is 51.51, -0.125 is -0.13), and keeps 6 decimals when exact', async () => {
    const id = (await upload('member', family.person.marcus, false)).photo['id'] as string;
    // Typed in later: a scanned photo has no GPS.
    await put('member', id, { latitude: 51.505, longitude: -0.125, exact: false });
    expect(await stored(id)).toEqual({ latitude: '51.510000', longitude: '-0.130000', exact: false });
    await put('member', id, { latitude: 1.0000004, longitude: -2.0000005, exact: true });
    expect(await stored(id)).toEqual({ latitude: '1.000000', longitude: '-2.000001', exact: true });
  });

  it('refuses what is not a place: off the map, 0,0, not a number, missing fields', async () => {
    const id = (await upload('member', family.person.marcus)).photo['id'] as string;
    for (const body of [
      { latitude: 90.01, longitude: 0, exact: false },
      { latitude: 0, longitude: -180.5, exact: true },
      { latitude: 0, longitude: 0, exact: true },
      // Rounds to 0,0.
      { latitude: 0.001, longitude: -0.002, exact: false },
    ]) {
      const response = await put('member', id, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body!['error']).toBe('invalid_location');
    }
    for (const body of [
      { latitude: '40', longitude: 1, exact: false },
      { latitude: 40, longitude: 1 },
      { latitude: 40, longitude: 1, exact: false, note: 'x' },
    ])
      expect((await put('member', id, body)).status, JSON.stringify(body)).toBe(400);
    expect(await stored(id)).toBeNull();
  });

  it('only the uploader may keep it: not an admin, another Member, a User or the signed-out', async () => {
    const id = (await upload('member', family.person.marcus)).photo['id'] as string;
    for (const who of ['superadmin', 'familyadmin', 'unlinked', 'user'] as const)
      expect((await put(who, id, { ...EXIF_PLACE, exact: false })).status, who).toBe(403);
    expect((await put('anonymous', id, { ...EXIF_PLACE, exact: false })).status).toBe(401);
    expect((await put('member', randomUuid(), { ...EXIF_PLACE, exact: false })).status).toBe(404);
    expect(await stored(id)).toBeNull();
  });
});

const randomUuid = () => '0190d7a0-0000-7000-8000-' + randomBytes(6).toString('hex');

describe('seeing and removing it', () => {
  it('the uploader and admins see it; others are refused; it is never in a photo list', async () => {
    const id = (await upload('member', family.person.marcus)).photo['id'] as string;
    expect((await as('member', 'GET', `/api/media/${id}/location`)).body).toEqual({ location: null, allowed: true });
    await put('member', id, { ...EXIF_PLACE, exact: false });
    for (const who of ['member', 'superadmin', 'familyadmin'] as const)
      expect((await as(who, 'GET', `/api/media/${id}/location`)).body, who).toEqual({
        location: { latitude: 40.45, longitude: -79.98, exact: false },
        allowed: true,
      });
    for (const who of ['unlinked', 'user'] as const)
      expect((await as(who, 'GET', `/api/media/${id}/location`)).status, who).toBe(403);
    expect((await as('anonymous', 'GET', `/api/media/${id}/location`)).status).toBe(401);
    // Not in any list, for anyone, the uploader included.
    for (const url of [
      '/api/media',
      `/api/media?person=${family.person.marcus}`,
      `/api/people/${family.person.marcus}/photos`,
    ])
      for (const who of ['member', 'superadmin'] as const) {
        const text = JSON.stringify((await as(who, 'GET', url)).body);
        expect(text, `${who} ${url}`).not.toContain('latitude');
        expect(text, `${who} ${url}`).not.toContain('40.45');
      }
  });

  it('the uploader or an admin removes it; others are refused; removing nothing is fine', async () => {
    const id = (await upload('member', family.person.marcus)).photo['id'] as string;
    await put('member', id, { ...EXIF_PLACE, exact: true });
    for (const who of ['unlinked', 'user'] as const)
      expect((await as(who, 'DELETE', `/api/media/${id}/location`)).status, who).toBe(403);
    expect(await stored(id)).not.toBeNull();
    expect((await as('familyadmin', 'DELETE', `/api/media/${id}/location`)).status).toBe(204);
    expect(await stored(id)).toBeNull();
    expect((await as('member', 'DELETE', `/api/media/${id}/location`)).status).toBe(204);
    expect((await as('member', 'DELETE', `/api/media/${randomUuid()}/location`)).status).toBe(404);
  });

  it('goes with the photo', async () => {
    const id = (await upload('member', family.person.marcus)).photo['id'] as string;
    await put('member', id, { ...EXIF_PLACE, exact: false });
    expect((await as('member', 'DELETE', `/api/media/${id}`)).status).toBe(204);
    expect(await stored(id)).toBeNull();
  });
});

describe('children', () => {
  it('refuses to keep a location on a photo that shows someone who may be under 18', async () => {
    const id = (await upload('superadmin', family.person.marcus)).photo['id'] as string;
    expect((await as('superadmin', 'POST', `/api/media/${id}/people`, { personId: family.person.leo })).status).toBe(
      201,
    );
    const refused = await put('superadmin', id, { ...EXIF_PLACE, exact: false });
    expect(refused.status).toBe(409);
    expect(refused.body!['error']).toBe('location_not_allowed');
    expect(await stored(id)).toBeNull();
  });

  it('tagging a possible child drops the location, also when the one tagging cannot see it', async () => {
    // An admin tags Leo into their own located photo.
    const mine = (await upload('superadmin', family.person.marcus)).photo['id'] as string;
    await put('superadmin', mine, { ...EXIF_PLACE, exact: false });
    await as('superadmin', 'POST', `/api/media/${mine}/people`, { personId: family.person.leo });
    expect(await stored(mine)).toBeNull();

    // The Member may change Leo (they added him, in their line), but may not see the admin's location: it goes all the same.
    await sql`update people set created_by = ${family.account.member.id} where id = ${family.person.leo}`.execute(
      t.owner,
    );
    const theirs = (await upload('superadmin', family.person.marcus)).photo['id'] as string;
    await put('superadmin', theirs, { ...EXIF_PLACE, exact: false });
    expect((await as('member', 'GET', `/api/media/${theirs}/location`)).status).toBe(403);
    expect((await as('member', 'POST', `/api/media/${theirs}/people`, { personId: family.person.leo })).status).toBe(
      201,
    );
    expect(await stored(theirs)).toBeNull();
    await sql`update people set created_by = null where id = ${family.person.leo}`.execute(t.owner);

    // Tagging an adult keeps it.
    const adult = (await upload('superadmin', family.person.marcus)).photo['id'] as string;
    await put('superadmin', adult, { ...EXIF_PLACE, exact: false });
    await as('superadmin', 'POST', `/api/media/${adult}/people`, { personId: family.person.sofia });
    expect(await stored(adult)).not.toBeNull();
  });

  it('a later edit that makes someone in it a possible child hides the location until it is undone', async () => {
    const id = (await upload('member', family.person.marcus)).photo['id'] as string;
    await put('member', id, { ...EXIF_PLACE, exact: false });
    await sql`update people set birth_date = null where id = ${family.person.marcus}`.execute(t.owner);
    try {
      expect((await as('member', 'GET', `/api/media/${id}/location`)).body).toEqual({ location: null, allowed: false });
      expect((await as('superadmin', 'GET', `/api/media/${id}/location`)).body).toEqual({
        location: null,
        allowed: false,
      });
      // Hidden, not lost.
      expect(await stored(id)).not.toBeNull();
      expect((await put('member', id, { ...EXIF_PLACE, exact: false })).status).toBe(409);
    } finally {
      await sql`update people set birth_date = '1986' where id = ${family.person.marcus}`.execute(t.owner);
    }
    expect((await as('member', 'GET', `/api/media/${id}/location`)).body).toEqual({
      location: { latitude: 40.45, longitude: -79.98, exact: false },
      allowed: true,
    });
  });
});
