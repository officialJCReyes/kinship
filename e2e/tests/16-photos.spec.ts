// SPDX-License-Identifier: AGPL-3.0-or-later
// Journey 16: photos (#98, ADR 0033, ADR 0034). Add a photo to a person through the screen, keep its EXIF date as a suggestion,
// make it the profile photo and see it on the profile, the People list and the tree, check that what is on disk is encrypted, that
// a wrong or oversized file is refused with a clear message, and that deleting the photo or the person removes the files.
// Uses the SuperAdmin session every journey shares: no extra sign-in. Fictional Hale-style data only.
import { request } from '@playwright/test';
import { createPerson } from '../support/api.js';
import { surname } from '../support/data.js';
import { expect, test } from '../support/fixtures.js';
import { makePng } from '../support/images.js';
import { BASE_URL, dbExec, readStoredFiles, storedFiles } from '../support/stack.js';

const CHOOSE = 'Choose a photo (JPEG, PNG or WebP, up to 10 MB)';
const HEADERS = { 'X-KinShip-Request': '1', Origin: BASE_URL };

// What a sealed file must start with (ADR 0033: "KSFL", format version 1), and two 8-byte runs every PNG holds: its signature and
// the start of its IHDR chunk (length 13, then the type). Eight known bytes cannot turn up in ciphertext by chance (one in 2^64 for
// each place they could start); the three letters "PNG" once did.
const SEALED = Buffer.from('KSFL\x01', 'latin1');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR = Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

// The people each test makes, deleted after it whether it passed or not (their photos and files go with them), so a failure never
// leaves rows or files behind for its retry or for the next test.
const made: string[] = [];
test.afterEach(async ({ adminApi }) => {
  for (const id of made.splice(0)) {
    const response = await adminApi.delete(`/api/people/${id}`, { headers: HEADERS });
    expect([204, 404]).toContain(response.status());
  }
});

/** The ids of the photos that show this person. */
const photosOf = (personId: string): string[] =>
  dbExec(`select media_id from media_people where person_id = '${personId}' order by media_id`)
    .split('\n')
    .filter(Boolean);

test('add a photo, its date, the profile photo; encrypted on disk; refuse bad files; delete it', async ({
  adminPage: page,
}) => {
  test.setTimeout(120_000);
  const family = surname('Hale');
  const person = await createPerson(page.request, {
    givenName: 'Lena',
    surname: family,
    gender: 'female',
    birth: '1990',
  });
  made.push(person.id);
  const beforeNames = storedFiles();
  const before = beforeNames.length;
  await page.goto(`/people/${person.id}`);
  await expect(page.getByRole('heading', { name: `Lena ${family}`, level: 1 })).toBeVisible();
  await expect(page.getByText('No photos yet. Add the first one.')).toBeVisible();
  await expect(page.locator('.profile-avatar img')).toHaveCount(0);

  // The file input takes exactly the three types.
  const input = page.getByLabel(CHOOSE);
  await expect(input).toHaveAttribute('accept', 'image/jpeg,image/png,image/webp');

  // A wrong choice never leaves the machine; a file that only CLAIMS to be a PNG is refused by the api, by what is inside it.
  await input.setInputFiles({ name: 'party.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') });
  await expect(page.getByRole('alert').filter({ hasText: 'Only JPEG, PNG and WebP' })).toBeVisible();
  await input.setInputFiles({ name: 'fake.png', mimeType: 'image/png', buffer: Buffer.from('this is not a picture') });
  await expect(page.getByRole('alert').filter({ hasText: 'Only JPEG, PNG and WebP' })).toBeVisible();
  await expect(page.getByText('No photos yet. Add the first one.')).toBeVisible();

  // The api's own limits, through the real web container (nginx lets a 10 MB body through but not 13 MB).
  const tooBig = await page.request.post(`/api/people/${person.id}/photos`, {
    headers: { ...HEADERS, 'Content-Type': 'image/png' },
    data: Buffer.alloc(13 * 1024 * 1024),
  });
  expect(tooBig.status()).toBe(413);
  const notPicture = await page.request.post(`/api/people/${person.id}/photos`, {
    headers: { ...HEADERS, 'Content-Type': 'image/png' },
    data: Buffer.alloc(3 * 1024 * 1024),
  });
  expect(notPicture.status()).toBe(415);
  expect(storedFiles()).toHaveLength(before);

  // A real picture, with the date its EXIF carries.
  await input.setInputFiles({
    name: 'holiday.png',
    mimeType: 'image/png',
    buffer: makePng({ takenOn: '2019:07:04 10:11:12' }),
  });
  const added = page.getByRole('dialog', { name: 'Photo added' });
  await expect(added.getByLabel('Date taken')).toHaveValue('2019-07-04');
  await expect(added.getByText(/The photo says it was taken on/)).toBeVisible();
  await added.getByRole('button', { name: 'Save date' }).click();
  await expect(added).toBeHidden();
  const photos = photosOf(person.id);
  expect(photos).toHaveLength(1);
  const photo = photos[0] ?? '';
  expect(dbExec(`select count(*) from media_files where id = '${photo}' and taken_on = '2019-07-04'`)).toBe('1');

  // On disk: two new sealed files, and nothing in them is a picture.
  const newFiles = storedFiles().filter((name) => !beforeNames.includes(name));
  expect(newFiles).toHaveLength(2);
  expect(storedFiles()).toHaveLength(before + 2);
  const sealed = readStoredFiles(newFiles);
  expect([...sealed.keys()].sort()).toEqual([...newFiles].sort());
  for (const [name, bytes] of sealed) {
    expect(bytes.subarray(0, SEALED.length).equals(SEALED), `${name} starts as a sealed file`).toBe(true);
    expect(bytes.includes(PNG_SIGNATURE), `${name} holds no PNG signature`).toBe(false);
    expect(bytes.includes(PNG_IHDR), `${name} holds no PNG header chunk`).toBe(false);
  }

  // Open it, see it full size and its date, make it the profile photo.
  await page.getByRole('button', { name: 'Open photo 1 of 1' }).click();
  // exact: the crop dialog that follows is "Crop the profile photo of Lena …", which holds the viewer's name.
  const viewer = page.getByRole('dialog', { name: `Photo of Lena ${family}`, exact: true });
  await expect(viewer.locator('img.photo-full')).toHaveJSProperty('naturalWidth', 64);
  await expect(viewer.locator('.photo-dialog-facts')).toContainText('2019');
  await viewer.getByRole('button', { name: 'Set as profile photo' }).click();
  await expect(viewer).toBeHidden();
  // A new profile photo opens its crop (step 58c) with the automatic crop filled in; Cancel keeps that one.
  const crop = page.getByRole('dialog', { name: `Crop the profile photo of Lena ${family}` });
  await expect(crop.getByRole('group', { name: `The photo of Lena ${family} in the circle` })).toBeVisible();
  await crop.getByRole('button', { name: 'Cancel' }).click();
  await expect(crop).toBeHidden();
  await expect(page.locator('.profile-avatar img')).toHaveJSProperty('naturalWidth', 192);
  await expect(page.locator('.profile-avatar img')).toHaveAttribute('alt', '');
  expect(dbExec(`select photo_media_id is not null from people where id = '${person.id}'`)).toBe('t');

  // The same picture in the People list and on the tree.
  await page.goto('/people');
  await page.getByLabel('Search by name').fill(family);
  await expect(page.getByRole('link', { name: `Lena ${family}` })).toBeVisible();
  await expect(
    page
      .getByRole('listitem')
      .filter({ hasText: `Lena ${family}` })
      .locator('img'),
  ).toHaveJSProperty('naturalWidth', 192);
  await page.goto(`/tree/${person.id}`);
  await expect(page.locator(`[data-node="${person.id}"] image`)).toHaveAttribute(
    'href',
    /^\/api\/media\/[0-9a-f-]+\/avatar$/,
  );

  // The Media tab lists every photo of the family; filtered to Lena it is just hers, and the viewer opens from it.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Media' }).click();
  await expect(page.getByRole('heading', { name: 'Media', level: 1 })).toBeVisible();
  await page.getByRole('combobox', { name: 'Show photos of' }).fill(`Lena`);
  await page.getByRole('option', { name: new RegExp(`Lena ${family}`) }).click();
  const tile = page.getByRole('button', { name: `Open photo of Lena ${family}` });
  await expect(page.getByRole('list', { name: 'Media' }).getByRole('listitem')).toHaveCount(1);
  await expect(tile.locator('img')).toHaveJSProperty('naturalWidth', 192);
  await expect(page.getByRole('button', { name: /add photo|upload/i })).toHaveCount(0);
  await tile.click();
  const fromMedia = page.getByRole('dialog', { name: `Photo of Lena ${family}` });
  await expect(fromMedia.getByText(/Shows:/)).toBeVisible();
  await expect(fromMedia.getByRole('button', { name: 'Delete photo' })).toBeVisible();
  await fromMedia.getByRole('button', { name: 'Done' }).click();
  await expect(fromMedia).toBeHidden();

  // Pictures are for signed-in accounts only.
  const stranger = await request.newContext({ baseURL: BASE_URL });
  expect((await stranger.get(`/api/media/${photo}/full`)).status()).toBe(401);
  await stranger.dispose();
  const served = await page.request.get(`/api/media/${photo}/full`);
  expect(served.status()).toBe(200);
  expect(served.headers()['content-type']).toBe('image/png');
  expect(served.headers()['x-content-type-options']).toBe('nosniff');

  // Delete the photo: the row and both files go, and the profile falls back to initials.
  await page.goto(`/people/${person.id}`);
  await page.getByRole('button', { name: 'Open photo 1 of 1, the profile photo' }).click();
  await page
    .getByRole('dialog', { name: `Photo of Lena ${family}` })
    .getByRole('button', { name: 'Delete photo' })
    .click();
  const confirm = page.getByRole('dialog', { name: 'Delete this photo?' });
  await expect(confirm.getByText(/deleted for everyone/)).toBeVisible();
  await confirm.getByRole('button', { name: 'Delete photo' }).click();
  await expect(page.getByText('No photos yet. Add the first one.')).toBeVisible();
  await expect(page.locator('.profile-avatar img')).toHaveCount(0);
  expect(storedFiles()).toHaveLength(before);
  expect(dbExec(`select count(*) from media_files where id = '${photo}'`)).toBe('0');
});

test('deleting a person says how many photos go with them, and removes the files', async ({ adminPage: page }) => {
  const family = surname('Hale');
  const person = await createPerson(page.request, {
    givenName: 'Ines',
    surname: family,
    gender: 'female',
    birth: '1985',
  });
  made.push(person.id);
  const before = storedFiles().length;
  await page.goto(`/people/${person.id}`);
  const input = page.getByLabel(CHOOSE);
  for (const tint of [10, 20]) {
    await input.setInputFiles({ name: `p${tint}.png`, mimeType: 'image/png', buffer: makePng({ tint }) });
    await page.getByRole('dialog', { name: 'Photo added' }).getByRole('button', { name: 'Leave it empty' }).click();
  }
  await expect(page.getByRole('list', { name: 'Photos' }).getByRole('listitem')).toHaveCount(2);
  expect(storedFiles()).toHaveLength(before + 4);
  const photos = photosOf(person.id);
  expect(photos).toHaveLength(2);

  await page.getByRole('button', { name: 'Delete person' }).click();
  const dialog = page.getByRole('dialog', { name: `Delete Ines ${family}?` });
  await expect(dialog.getByText('2 photos that show only this person will be deleted with them.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete person' }).click();
  await expect(page).toHaveURL(/\/people$/);
  expect(dbExec(`select count(*) from media_files where id in ('${photos.join("', '")}')`)).toBe('0');
  expect(storedFiles()).toHaveLength(before);
});

test('the camera on the avatar: upload a new profile photo, then choose another of their photos from the tree', async ({
  adminPage: page,
}) => {
  test.setTimeout(120_000);
  const family = surname('Hale');
  const person = await createPerson(page.request, {
    givenName: 'Mira',
    surname: family,
    gender: 'female',
    birth: '1992',
  });
  made.push(person.id);
  const before = storedFiles().length;
  await page.goto(`/people/${person.id}`);
  await expect(page.getByRole('heading', { name: `Mira ${family}`, level: 1 })).toBeVisible();

  // The menu has both ways. (Choosing is greyed out only while the whole family has no photo, which depends on the other
  // journeys, so it is not checked here; the web tests cover it.)
  // (The hidden file input next to it has the same name, and Chromium calls it a button too: find the camera by its class.)
  const camera = page.locator('.profile-avatar .photo-button');
  await expect(camera).toHaveAccessibleName('Add profile photo');
  await camera.click();
  const menu = page.getByRole('menu', { name: 'Add profile photo' });
  await expect(menu.getByRole('menuitem', { name: /^Choose a photo/ })).toBeVisible();

  // Upload a new photo: the same upload as the Photos card, then the date step; it becomes the profile photo.
  const chooser = page.waitForEvent('filechooser');
  await menu.getByRole('menuitem', { name: 'Upload a new photo' }).click();
  await (await chooser).setFiles({ name: 'first.png', mimeType: 'image/png', buffer: makePng({ tint: 30 }) });
  await page.getByRole('dialog', { name: 'Photo added' }).getByRole('button', { name: 'Leave it empty' }).click();
  // Then its crop (step 58c); Cancel keeps the automatic one.
  const firstCrop = page.getByRole('dialog', { name: `Crop the profile photo of Mira ${family}` });
  await firstCrop.getByRole('button', { name: 'Cancel' }).click();
  await expect(firstCrop).toBeHidden();
  await expect(page.locator('.profile-avatar img')).toHaveJSProperty('naturalWidth', 192);
  const first = await page.locator('.profile-avatar img').getAttribute('src');

  // A second photo through the Photos card (which stays a gallery and does not change the profile photo).
  await page
    .getByLabel(CHOOSE)
    .setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: makePng({ tint: 60 }) });
  await page.getByRole('dialog', { name: 'Photo added' }).getByRole('button', { name: 'Leave it empty' }).click();
  await expect(page.getByRole('list', { name: 'Photos' }).getByRole('listitem')).toHaveCount(2);
  await expect(page.locator('.profile-avatar img')).toHaveAttribute('src', first ?? '');

  // On the tree: the person panel's camera, Choose a photo (her own photos first), the newest one. Panel and card change without a reload.
  await page.goto(`/tree/${person.id}`);
  const panel = page.getByRole('complementary', { name: 'Selected person' });
  await expect(panel.locator('.photo-button')).toHaveAccessibleName('Change profile photo');
  await panel.locator('.photo-button').click();
  await page
    .getByRole('menu', { name: 'Change profile photo' })
    .getByRole('menuitem', { name: 'Choose a photo' })
    .click();
  const picker = page.getByRole('dialog', { name: `Choose a profile photo for Mira ${family}` });
  await expect(picker.getByRole('button', { name: 'Photo 2, the profile photo now' })).toBeVisible();
  await picker.getByRole('button', { name: 'Use photo 1 as the profile photo' }).click();
  await expect(picker).toBeHidden();
  await expect(page.getByText('Profile photo changed.')).toBeVisible();
  const secondCrop = page.getByRole('dialog', { name: `Crop the profile photo of Mira ${family}` });
  await secondCrop.getByRole('button', { name: 'Cancel' }).click();
  await expect(secondCrop).toBeHidden();
  await expect(panel.locator('.profile-avatar img')).not.toHaveAttribute('src', first ?? '');
  const now = await panel.locator('.profile-avatar img').getAttribute('src');
  await expect(page.locator(`[data-node="${person.id}"] image`).first()).toHaveAttribute('href', now ?? '');

  // Remove profile photo (backlog 8): asks first, then the avatar and the card go back to initials; both photos stay hers.
  await panel.locator('.photo-button').click();
  await page
    .getByRole('menu', { name: 'Change profile photo' })
    .getByRole('menuitem', { name: 'Remove profile photo' })
    .click();
  const confirm = page.getByRole('dialog', { name: `Remove Mira ${family}’s profile photo?` });
  await confirm.getByRole('button', { name: 'Remove profile photo' }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByText('Profile photo removed. The photo is still in their photos.')).toBeVisible();
  await expect(panel.locator('.profile-avatar img')).toHaveCount(0);
  await expect(panel.locator('.photo-button')).toHaveAccessibleName('Add profile photo');
  await expect(page.locator(`[data-node="${person.id}"] image`)).toHaveCount(0);
  const kept = await page.request.get(`/api/people/${person.id}/photos`);
  expect(((await kept.json()) as { items: unknown[] }).items).toHaveLength(2);

  // Leave nothing behind for the journeys after this one.
  const removed = await page.request.delete(`/api/people/${person.id}`, { headers: HEADERS });
  expect(removed.status()).toBe(204);
  expect(storedFiles()).toHaveLength(before);
});

test('tag a person in any family photo, make it someone’s profile photo and crop it, at phone width (steps 58a, 58c)', async ({
  adminPage: page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 800 });
  const family = surname('Hale');
  const mk = async (givenName: string, birth: string) => {
    const person = await createPerson(page.request, { givenName, surname: family, gender: 'female', birth });
    made.push(person.id);
    return person;
  };
  const iris = await mk('Iris', '1950');
  const june = await mk('June', '1975');
  const nell = await mk('Nell', '1978');
  // A photo of Iris, uploaded over the API (the screens for that are covered above).
  const uploaded = await page.request.post(`/api/people/${iris.id}/photos`, {
    headers: { ...HEADERS, 'Content-Type': 'image/png' },
    data: makePng({ tint: 90 }),
  });
  expect(uploaded.status()).toBe(201);
  const photoId = ((await uploaded.json()) as { photo: { id: string } }).photo.id;
  const fits = () =>
    expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Media, filtered on Iris: open her photo, Tag a person…, find June by name (only people this account may change are offered).
  await page.goto('/media');
  await page.getByRole('combobox', { name: 'Show photos of' }).fill(`Iris ${family}`);
  await page.getByRole('option', { name: new RegExp(`Iris ${family}`) }).click();
  await page.getByRole('button', { name: `Open photo of Iris ${family}` }).click();
  await page
    .getByRole('dialog', { name: `Photo of Iris ${family}` })
    .getByRole('button', { name: 'Tag a person…' })
    .click();
  const tagDialog = page.getByRole('dialog', { name: 'Tag a person in this photo' });
  await tagDialog.getByRole('combobox', { name: 'Person' }).fill(`June ${family}`);
  await tagDialog.getByRole('option', { name: new RegExp(`June ${family}`) }).click();
  await fits();
  await tagDialog.getByRole('button', { name: 'Tag', exact: true }).click();
  await expect(tagDialog).toBeHidden();
  await expect(page.getByText(`June ${family} is tagged in this photo.`)).toBeVisible();
  await expect
    .poll(() =>
      dbExec(`select person_id from media_people where media_id = '${photoId}' order by person_id`)
        .split('\n')
        .filter(Boolean)
        .sort(),
    )
    .toEqual([iris.id, june.id].sort());

  // Nell is not in it: her camera's "Choose a photo" opens on all family photos (she is in none), and picking Iris's photo tags
  // her in it and makes it her profile photo.
  await page.goto(`/people/${nell.id}`);
  await page.locator('.profile-avatar .photo-button').click();
  await page.getByRole('menu', { name: 'Add profile photo' }).getByRole('menuitem', { name: 'Choose a photo' }).click();
  const picker = page.getByRole('dialog', { name: `Choose a profile photo for Nell ${family}` });
  await expect(picker.getByRole('radio', { name: 'All family photos' })).toBeChecked();
  await fits();
  await picker.locator(`button:has(img[src="/api/media/${photoId}/avatar"])`).click();
  await expect(picker).toBeHidden();
  await expect(page.getByText('Profile photo changed.')).toBeVisible();
  await expect(page.locator('.profile-avatar img')).toHaveAttribute('src', `/api/media/${photoId}/avatar`);
  expect(photosOf(nell.id)).toEqual([photoId]);

  // Step 58c: the crop opens by itself with the automatic crop filled in. The photo is 64 x 48, so the square is 48 px and moves
  // sideways only: one arrow key moves it one pixel. Saved, Nell's picture is her own crop; Iris's photo does not change.
  const crop = page.getByRole('dialog', { name: `Crop the profile photo of Nell ${family}` });
  const frame = crop.getByRole('group', { name: `The photo of Nell ${family} in the circle` });
  await expect(frame).toHaveAttribute('data-crop', /^\d+,0,48$/);
  await fits();
  const autoX = Number(((await frame.getAttribute('data-crop')) ?? '0').split(',')[0]);
  const wantX = autoX < 16 ? autoX + 1 : autoX - 1;
  await frame.focus();
  await page.keyboard.press(autoX < 16 ? 'ArrowRight' : 'ArrowLeft');
  await expect(frame).toHaveAttribute('data-crop', `${wantX},0,48`);
  await crop.getByRole('button', { name: 'Save crop' }).click();
  await expect(crop).toBeHidden();
  await expect(page.getByText(`Crop saved for Nell ${family}.`)).toBeVisible();
  await expect(page.locator('.profile-avatar img')).toHaveAttribute('src', /^\/api\/avatars\/[0-9a-f-]+$/);
  await expect(page.locator('.profile-avatar img')).toHaveJSProperty('naturalWidth', 192);
  expect(dbExec(`select x || ',' || y || ',' || size from person_avatars where person_id = '${nell.id}'`)).toBe(
    `${wantX},0,48`,
  );

  // "Adjust crop" opens it again on the saved one; "Use the automatic crop" in the menu goes back to the photo's own avatar.
  await page.locator('.profile-avatar .photo-button').click();
  await page.getByRole('menu', { name: 'Change profile photo' }).getByRole('menuitem', { name: 'Adjust crop' }).click();
  await expect(frame).toHaveAttribute('data-crop', `${wantX},0,48`);
  await fits();
  await crop.getByRole('button', { name: 'Cancel' }).click();
  await expect(crop).toBeHidden();
  await page.locator('.profile-avatar .photo-button').click();
  await page
    .getByRole('menu', { name: 'Change profile photo' })
    .getByRole('menuitem', { name: 'Use the automatic crop' })
    .click();
  await expect(page.getByText(`Nell ${family} is back to the automatic crop.`)).toBeVisible();
  await expect(page.locator('.profile-avatar img')).toHaveAttribute('src', `/api/media/${photoId}/avatar`);
  expect(dbExec(`select count(*) from person_avatars where person_id = '${nell.id}'`)).toBe('0');

  // Deleting Iris keeps the photo: it shows June and Nell too now.
  const removed = await page.request.delete(`/api/people/${iris.id}`, { headers: HEADERS });
  expect(removed.status()).toBe(204);
  expect(photosOf(june.id)).toEqual([photoId]);
});

test('keep where a photo was taken, type one in for a scan, remove it; never for a child; at phone width (step 59)', async ({
  adminPage: page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 800 });
  const family = surname('Hale');
  const vera = await createPerson(page.request, {
    givenName: 'Vera',
    surname: family,
    gender: 'female',
    birth: '1961',
  });
  made.push(vera.id);
  const child = await createPerson(page.request, {
    givenName: 'Pia',
    surname: family,
    gender: 'female',
    birth: String(new Date().getFullYear() - 8),
  });
  made.push(child.id);
  const fits = () =>
    expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const stored = () =>
    dbExec(
      `select l.latitude || ' ' || l.longitude || ' ' || l.exact from media_locations l
         join media_people mp on mp.media_id = l.media_id where mp.person_id = '${vera.id}'`,
    );
  const gps = makePng({ tint: 120, gps: { north: [40, 26, 46], west: [79, 58, 56] } });
  const added = page.getByRole('dialog', { name: 'Photo added' });

  // Offered, off until ticked, and kept to about 1 km.
  await page.goto(`/people/${vera.id}`);
  await page.getByLabel(CHOOSE).setInputFiles({ name: 'trip.png', mimeType: 'image/png', buffer: gps });
  const keep = added.getByLabel('Keep this photo’s location');
  await expect(keep).not.toBeChecked();
  expect(stored()).toBe('');
  await keep.check();
  await expect(added.getByLabel('Exact place')).not.toBeChecked();
  await expect(added.getByText('Kept as 40.45, -79.98.')).toBeVisible();
  await fits();
  await added.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(added).toBeHidden();
  expect(stored()).toBe('40.450000 -79.980000 false');

  // The viewer shows it; removing asks first.
  await page.getByRole('button', { name: 'Open photo 1 of 1' }).click();
  const viewer = page.getByRole('dialog', { name: `Photo of Vera ${family}`, exact: true });
  await expect(viewer.getByText('about 40.45, -79.98')).toBeVisible();
  await fits();
  await viewer.getByRole('button', { name: 'Remove location…' }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove this photo’s location?' });
  await confirm.getByRole('button', { name: 'Remove location' }).click();
  await expect(viewer.getByRole('button', { name: 'Add location' })).toBeVisible();
  expect(stored()).toBe('');

  // Typed in, as for a scanned photo: both numbers pasted at once, the exact place this time.
  await viewer.getByRole('button', { name: 'Add location' }).click();
  await viewer.getByLabel('Latitude').fill('40.4461, -79.9822');
  await expect(viewer.getByLabel('Longitude')).toHaveValue('-79.9822');
  await viewer.getByLabel('Exact place').check();
  await fits();
  await viewer.getByRole('button', { name: 'Save location' }).click();
  await expect(viewer.getByText('40.4461, -79.9822 (exact)')).toBeVisible();
  expect(stored()).toBe('40.446100 -79.982200 true');

  // Tagging a child drops it, and the viewer then offers none.
  await viewer.getByRole('button', { name: 'Tag a person…' }).click();
  const tagDialog = page.getByRole('dialog', { name: 'Tag a person in this photo' });
  await tagDialog.getByRole('combobox', { name: 'Person' }).fill(`Pia ${family}`);
  await tagDialog.getByRole('option', { name: new RegExp(`Pia ${family}`) }).click();
  await tagDialog.getByRole('button', { name: 'Tag', exact: true }).click();
  await expect(tagDialog).toBeHidden();
  expect(stored()).toBe('');
  const asked = page.waitForResponse((response) => response.url().endsWith('/location'));
  await page.getByRole('button', { name: 'Open photo 1 of 1' }).click();
  expect(await (await asked).json()).toEqual({ location: null, allowed: false });
  await expect(viewer.getByText(/location/i)).toHaveCount(0);
  await viewer.getByRole('button', { name: 'Done' }).click();

  // A child's own photo: the position is never offered, and the dialog says why.
  await page.goto(`/people/${child.id}`);
  await page.getByLabel(CHOOSE).setInputFiles({ name: 'school.png', mimeType: 'image/png', buffer: gps });
  await expect(added.getByText(`It was not kept because Pia ${family} may be under 18.`)).toBeVisible();
  await expect(added.getByRole('checkbox')).toHaveCount(0);
  await added.getByRole('button', { name: 'Leave it empty' }).click();
  await expect(added).toBeHidden();
});
