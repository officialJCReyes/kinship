// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a photo was taken, on the screens (step 59b, ADR 0047): the question after an upload (off until ticked), and the viewer's
// Location line, where the uploader adds, changes and removes it and an admin sees and removes it.
import type { AuthUser, MediaInfo, PhotoLocation } from '@kinship/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN, detailFor, haleRoutes, MEMBER, READER } from './family.js';
import type { MockRoute } from './helpers.js';
import { calls, mockApi, renderApp } from './helpers.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PLACE = { latitude: 40.446111, longitude: -79.982222 };
const ABOUT: PhotoLocation = { latitude: 40.45, longitude: -79.98, exact: false };
const PHOTO = (uploadedBy: string, location = true): MediaInfo => ({
  id: 'a',
  mime: 'image/jpeg',
  width: 800,
  height: 600,
  takenOn: null,
  createdAt: '2026-01-01T00:00:00Z',
  uploadedBy,
  people: ['ben'],
  permissions: { edit: true, delete: true, location },
});

async function profile(me: AuthUser, items: MediaInfo[], extra: Record<string, MockRoute>, person = {}) {
  const detail = detailFor(ADMIN, 'ben');
  const fetchMock = mockApi(
    haleRoutes(me, {
      'GET /api/people/ben': { status: 200, body: { ...detail, person: { ...detail.person, ...person } } },
      'GET /api/people/ben/photos': { status: 200, body: { items } },
      ...extra,
    }),
  );
  renderApp('/people/ben');
  await screen.findByRole('heading', { name: 'Ben Hale' });
  return fetchMock;
}
const bodies = (fetchMock: ReturnType<typeof mockApi>, key: string): unknown[] =>
  fetchMock.mock.calls
    .filter(([input, init]) => `${(init?.method ?? 'GET').toUpperCase()} ${String(input)}` === key)
    .map(([, init]) => JSON.parse(String(init?.body)) as unknown);
const changes = (fetchMock: ReturnType<typeof mockApi>) =>
  calls(fetchMock).filter((call) => /^(PUT|PATCH|DELETE) \/api\/media/.test(call));

describe('after an upload', () => {
  async function upload(answer: object, person = {}) {
    const fetchMock = await profile(
      ADMIN,
      [],
      {
        'POST /api/people/ben/photos': {
          status: 201,
          body: { photo: PHOTO('u-admin'), suggestedTakenOn: '2019-07-04', ...answer },
        },
        'PATCH /api/media/a': { status: 200, body: PHOTO('u-admin') },
        'PUT /api/media/a/location': { status: 200, body: { location: ABOUT, allowed: true } },
      },
      person,
    );
    fireEvent.change(screen.getByLabelText(/^Choose a photo/, { selector: 'input[type=file]' }), {
      target: { files: [new File([new Uint8Array(1)], 'a.jpg', { type: 'image/jpeg' })] },
    });
    return { fetchMock, dialog: await screen.findByRole('dialog', { name: 'Photo added' }) };
  }
  const OFFER = { suggestedLocation: PLACE, locationWithheld: false };
  const gone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  it('keeps no location unless asked to', async () => {
    const { fetchMock, dialog } = await upload(OFFER, { deceased: false });
    expect((within(dialog).getByLabelText('Keep this photo’s location') as HTMLInputElement).checked).toBe(false);
    expect(within(dialog).queryByLabelText('Exact place')).toBeNull();
    expect(within(dialog).getByText(/^Ben Hale is living\./)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await gone();
    expect(changes(fetchMock)).toEqual(['PATCH /api/media/a']);
  });

  it('keeps it rounded by default, and exact only when ticked; shows what will be kept', async () => {
    for (const exact of [false, true]) {
      const { fetchMock, dialog } = await upload(OFFER);
      fireEvent.click(within(dialog).getByLabelText('Keep this photo’s location'));
      const box = within(dialog).getByLabelText('Exact place') as HTMLInputElement;
      expect(box.checked).toBe(false);
      expect(within(dialog).getByText(/Kept as 40\.45, -79\.98\./)).toBeTruthy();
      if (exact) {
        fireEvent.click(box);
        expect(within(dialog).getByText(/Kept as 40\.446111, -79\.982222\./)).toBeTruthy();
      }
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await gone();
      expect(bodies(fetchMock, 'PATCH /api/media/a')).toEqual([{ takenOn: '2019-07-04' }]);
      expect(bodies(fetchMock, 'PUT /api/media/a/location')).toEqual([{ ...PLACE, exact }]);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('Skip saves nothing; someone who has died gets no note about the living', async () => {
    const { fetchMock, dialog } = await upload(OFFER, { deceased: true });
    expect(within(dialog).queryByText(/is living/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip' }));
    await gone();
    expect(changes(fetchMock)).toEqual([]);
  });

  it('says why when the person may be under 18, and offers nothing', async () => {
    const { dialog } = await upload({ suggestedLocation: null, locationWithheld: true });
    expect(
      within(dialog).getByText('This photo had a location. It was not kept because Ben Hale may be under 18.'),
    ).toBeTruthy();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Save date' })).toBeTruthy();
  });

  it('says nothing about a location when the picture has none', async () => {
    const { dialog } = await upload({ suggestedLocation: null, locationWithheld: false });
    expect(within(dialog).queryByText(/location/i)).toBeNull();
  });
});

describe('in the photo viewer', () => {
  async function open(
    me: AuthUser,
    photo: MediaInfo,
    answer: { location: PhotoLocation | null; allowed: boolean },
    extra: Record<string, MockRoute> = {},
  ) {
    const fetchMock = await profile(me, [photo], {
      'GET /api/media/a/location': { status: 200, body: answer },
      ...extra,
    });
    fireEvent.click(await screen.findByRole('button', { name: /^Open photo 1 of/ }));
    return { fetchMock, dialog: await screen.findByRole('dialog', { name: 'Photo of Ben Hale' }) };
  }
  const asked = (fetchMock: ReturnType<typeof mockApi>) =>
    waitFor(() => expect(calls(fetchMock)).toContain('GET /api/media/a/location'));

  it('the uploader types one in (a scanned photo): checked first, a pasted pair fills both fields', async () => {
    const { fetchMock, dialog } = await open(
      MEMBER,
      PHOTO('u-member'),
      { location: null, allowed: true },
      {
        'PUT /api/media/a/location': { status: 200, body: { location: ABOUT, allowed: true } },
      },
    );
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add location' }));
    const latitude = within(dialog).getByLabelText('Latitude') as HTMLInputElement;
    const longitude = within(dialog).getByLabelText('Longitude') as HTMLInputElement;
    fireEvent.change(latitude, { target: { value: '95' } });
    fireEvent.change(longitude, { target: { value: '10' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save location' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Latitude goes from -90 to 90/);
    expect(changes(fetchMock)).toEqual([]);

    fireEvent.change(latitude, { target: { value: '40.446111, -79.982222' } });
    expect([latitude.value, longitude.value]).toEqual(['40.446111', '-79.982222']);
    expect((within(dialog).getByLabelText('Exact place') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save location' }));
    expect(await within(dialog).findByText(/about 40\.45, -79\.98/)).toBeTruthy();
    expect(bodies(fetchMock, 'PUT /api/media/a/location')).toEqual([{ ...PLACE, exact: false }]);
  });

  it('changing starts from what is kept, and shows the server’s refusal', async () => {
    const { dialog } = await open(
      MEMBER,
      PHOTO('u-member'),
      { location: { ...PLACE, exact: true }, allowed: true },
      { 'PUT /api/media/a/location': { status: 409, body: { error: 'location_not_allowed' } } },
    );
    expect(await within(dialog).findByText(/40\.446111, -79\.982222 \(exact\)/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change location' }));
    expect((within(dialog).getByLabelText('Latitude') as HTMLInputElement).value).toBe('40.446111');
    expect((within(dialog).getByLabelText('Exact place') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save location' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/may be under 18/);
  });

  it('an admin sees and removes someone else’s, after a question, but cannot set one', async () => {
    const { fetchMock, dialog } = await open(
      ADMIN,
      PHOTO('u-member'),
      { location: ABOUT, allowed: true },
      { 'DELETE /api/media/a/location': { status: 204 } },
    );
    expect(await within(dialog).findByText(/about 40\.45, -79\.98/)).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Change location' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove location…' }));
    const confirm = await screen.findByRole('dialog', { name: 'Remove this photo’s location?' });
    expect(changes(fetchMock)).toEqual([]);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove location' }));
    // Back in the viewer, with no location and (not the uploader) no way to add one.
    const viewer = await screen.findByRole('dialog', { name: 'Photo of Ben Hale' });
    expect(changes(fetchMock)).toEqual(['DELETE /api/media/a/location']);
    expect(within(viewer).queryByText(/Location/)).toBeNull();
  });

  it('shows nothing for a photo of a possible child, even to its uploader', async () => {
    const { fetchMock, dialog } = await open(MEMBER, PHOTO('u-member'), { location: null, allowed: false });
    await asked(fetchMock);
    expect(within(dialog).queryByText(/location/i)).toBeNull();
  });

  it('shows nothing to anyone else, and does not even ask', async () => {
    const { fetchMock, dialog } = await open(READER, PHOTO('u-member', false), { location: ABOUT, allowed: true });
    expect(within(dialog).queryByText(/location/i)).toBeNull();
    expect(calls(fetchMock)).not.toContain('GET /api/media/a/location');
  });
});
