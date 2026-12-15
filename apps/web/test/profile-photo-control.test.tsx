// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one way to set a profile photo from an avatar (step 41): the camera button's menu (upload a new photo, or choose one of the
// person's own photos or, since step 58a, any family photo, tagging them first), where it appears, who sees it, and that every
// avatar updates afterwards without a reload.
import type { MediaListItem } from '@kinship/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN, detailFor, haleRoutes, MEMBER, READER } from './family.js';
import type { MockRoute } from './helpers.js';
import { calls, mockApi, renderApp, closeCropAfterNewPhoto } from './helpers.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const ITEM = (id: string, people: string[] = ['ben']): MediaListItem => ({
  id,
  mime: 'image/jpeg',
  width: 800,
  height: 600,
  takenOn: null,
  createdAt: '2026-01-01T00:00:00Z',
  uploadedBy: 'u-admin',
  people,
  permissions: { edit: true, delete: true, location: false },
  shows: [],
});

/** Ben's detail with a profile photo (or none), and the routes a test adds. */
function benRoutes(me = ADMIN, photoMediaId: string | null = null, extra: Record<string, MockRoute> = {}) {
  const detail = detailFor(me, 'ben');
  return haleRoutes(me, {
    'GET /api/people/ben': { status: 200, body: { ...detail, person: { ...detail.person, photoMediaId } } },
    // Every family photo (the "All family photos" view): one photo of Ada, unless a test says otherwise.
    'GET /api/media': { status: 200, body: { items: [ITEM('f1', ['ada'])], nextCursor: null } },
    ...extra,
  });
}

async function openProfile(routes: Record<string, MockRoute>) {
  const fetchMock = mockApi(routes);
  renderApp('/people/ben');
  await screen.findByRole('heading', { name: 'Ben Hale' });
  return fetchMock;
}

const camera = (name: string | RegExp = /profile photo$/) => screen.getByRole('button', { name });
const openMenu = (name?: string | RegExp) => {
  fireEvent.click(camera(name));
  return screen.getByRole('menu');
};

describe('the camera button’s menu', () => {
  it('is a menu button with the two ways, and asks for the photos only when it is opened', async () => {
    const fetchMock = await openProfile(
      benRoutes(ADMIN, null, { 'GET /api/media?person=ben': { status: 200, body: { items: [], nextCursor: null } } }),
    );
    const button = camera('Add profile photo');
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(calls(fetchMock)).not.toContain('GET /api/media?person=ben');
    const menu = openMenu('Add profile photo');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Upload a new photo', expect.stringMatching(/^Choose a photo/)]);
    await waitFor(() => expect(calls(fetchMock)).toContain('GET /api/media?person=ben'));
  });

  it('greys out "Choose a photo" with a hint only when the family has no photos at all', async () => {
    await openProfile(
      benRoutes(ADMIN, null, {
        'GET /api/media?person=ben': { status: 200, body: { items: [], nextCursor: null } },
        'GET /api/media': { status: 200, body: { items: [], nextCursor: null } },
      }),
    );
    const menu = openMenu();
    const choose = within(menu).getByRole('menuitem', { name: /Choose a photo/ });
    await waitFor(() => expect(choose.textContent).toContain('There are no family photos yet.'));
    expect(choose.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(choose);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is keyboard operable: Down opens it on the first item, arrows move, Escape gives focus back', async () => {
    await openProfile(
      benRoutes(ADMIN, null, { 'GET /api/media?person=ben': { status: 200, body: { items: [], nextCursor: null } } }),
    );
    const button = camera();
    button.focus();
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Upload a new photo'));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toMatch(/^Choose a photo/);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe('Upload a new photo', () => {
  it('uses the Photos card’s upload, makes it the profile photo, then asks for the date taken', async () => {
    const detail = detailFor(ADMIN, 'ben');
    const fetchMock = await openProfile(
      benRoutes(ADMIN, null, {
        'GET /api/media?person=ben': { status: 200, body: { items: [], nextCursor: null } },
        'POST /api/people/ben/photos': { status: 201, body: { photo: ITEM('new1'), suggestedTakenOn: '2019-07-04' } },
        'PATCH /api/people/ben': { status: 200, body: { person: detail.person, warnings: [] } },
      }),
    );
    const menu = openMenu();
    const input = screen.getByLabelText('Add profile photo', { selector: 'input[type=file]' }) as HTMLInputElement;
    const opened = vi.spyOn(input, 'click');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Upload a new photo' }));
    expect(opened).toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(1)], 'a.jpg', { type: 'image/jpeg' })] } });
    await screen.findByRole('dialog', { name: 'Photo added' });
    const all = calls(fetchMock);
    expect(all.indexOf('POST /api/people/ben/photos')).toBeLessThan(all.indexOf('PATCH /api/people/ben'));
    expect(screen.getByText('The photo says it was taken on', { exact: false })).toBeTruthy();
  });

  it('refuses a wrong file before sending it, and shows the same 503 message as the Photos card', async () => {
    const fetchMock = await openProfile(
      benRoutes(ADMIN, null, {
        'GET /api/media?person=ben': { status: 200, body: { items: [], nextCursor: null } },
        'POST /api/people/ben/photos': { status: 503, body: { error: 'files_unavailable', reason: 'key_missing' } },
      }),
    );
    const input = () => screen.getByLabelText('Add profile photo', { selector: 'input[type=file]' });
    fireEvent.change(input(), { target: { files: [new File(['x'], 'a.gif', { type: 'image/gif' })] } });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Only JPEG, PNG and WebP/);
    expect(calls(fetchMock)).not.toContain('POST /api/people/ben/photos');
    fireEvent.change(input(), { target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/key/i));
  });
});

describe('Choose a photo', () => {
  const twoPages = (): Record<string, MockRoute> => ({
    'GET /api/media?person=ben': { status: 200, body: { items: [ITEM('p1'), ITEM('p2')], nextCursor: 'p2' } },
    'GET /api/media?person=ben&cursor=p2': { status: 200, body: { items: [ITEM('p3')], nextCursor: null } },
  });

  it('shows their photos (small variants), marks the current one, and loads more', async () => {
    const fetchMock = await openProfile(benRoutes(ADMIN, 'p2', twoPages()));
    const menu = openMenu('Change profile photo');
    const choose = within(menu).getByRole('menuitem', { name: /Choose a photo/ });
    await waitFor(() => expect(choose.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(choose);
    const dialog = await screen.findByRole('dialog', { name: 'Choose a profile photo for Ben Hale' });
    const tiles = within(dialog).getAllByRole('button', { name: /^(Use photo|Photo \d)/ });
    expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual([
      'Use photo 1 as the profile photo',
      'Photo 2, the profile photo now',
    ]);
    expect(tiles[1]!.getAttribute('aria-current')).toBe('true');
    expect(tiles[0]!.querySelector('img')!.getAttribute('src')).toBe('/api/media/p1/avatar');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(calls(fetchMock)).toContain('GET /api/media?person=ben&cursor=p2'));
    expect(await within(dialog).findByRole('button', { name: 'Use photo 3 as the profile photo' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('sets the one picked with PATCH {photoMediaId}, says so, and refreshes the avatars without a reload', async () => {
    let photo = 'p2';
    const detail = detailFor(ADMIN, 'ben');
    const fetchMock = await openProfile({
      ...benRoutes(ADMIN, null, twoPages()),
      'GET /api/people/ben': () => ({
        status: 200,
        body: { ...detail, person: { ...detail.person, photoMediaId: photo } },
      }),
      'PATCH /api/people/ben': () => {
        photo = 'p1';
        return { status: 200, body: { person: { ...detail.person, photoMediaId: 'p1' }, warnings: [] } };
      },
    });
    expect(document.querySelector('.profile-avatar img')!.getAttribute('src')).toBe('/api/media/p2/avatar');
    const loads = () => calls(fetchMock).filter((c) => c === 'GET /api/people/ben').length;
    const before = loads();
    const menu = openMenu('Change profile photo');
    const choose = within(menu).getByRole('menuitem', { name: /Choose a photo/ });
    await waitFor(() => expect(choose.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(choose);
    const dialog = await screen.findByRole('dialog', { name: 'Choose a profile photo for Ben Hale' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use photo 1 as the profile photo' }));
    await closeCropAfterNewPhoto('Ben Hale');
    const patch = [...fetchMock.mock.calls].find(
      ([input, init]) => String(input) === '/api/people/ben' && init?.method === 'PATCH',
    );
    expect(JSON.parse(String(patch![1]!.body))).toEqual({ photoMediaId: 'p1' });
    expect(await screen.findByText('Profile photo changed.')).toBeTruthy();
    expect(loads()).toBeGreaterThan(before);
    await waitFor(() =>
      expect(document.querySelector('.profile-avatar img')!.getAttribute('src')).toBe('/api/media/p1/avatar'),
    );
  });

  it('"All family photos" tags them in a photo they are not in yet, then sets it (step 58a)', async () => {
    const detail = detailFor(ADMIN, 'ben');
    const fetchMock = await openProfile(
      benRoutes(ADMIN, 'p2', {
        ...twoPages(),
        'POST /api/media/f1/people': { status: 201, body: ITEM('f1', ['ada', 'ben']) },
        'PATCH /api/people/ben': {
          status: 200,
          body: { person: { ...detail.person, photoMediaId: 'f1' }, warnings: [] },
        },
      }),
    );
    const choose = within(openMenu('Change profile photo')).getByRole('menuitem', { name: /Choose a photo/ });
    await waitFor(() => expect(choose.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(choose);
    const dialog = await screen.findByRole('dialog', { name: 'Choose a profile photo for Ben Hale' });
    // Their own photos come first; the other view is one choice away.
    expect((within(dialog).getByRole('radio', { name: 'Photos of Ben Hale' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('radio', { name: 'All family photos' }));
    const tile = await within(dialog).findByRole('button', {
      name: 'Tag Ben Hale in photo 1 and use it as the profile photo',
    });
    fireEvent.click(tile);
    await closeCropAfterNewPhoto('Ben Hale');
    const all = calls(fetchMock);
    expect(all.indexOf('POST /api/media/f1/people')).toBeGreaterThan(-1);
    expect(all.indexOf('POST /api/media/f1/people')).toBeLessThan(all.indexOf('PATCH /api/people/ben'));
    const post = [...fetchMock.mock.calls].find(([input]) => String(input) === '/api/media/f1/people');
    expect(JSON.parse(String(post![1]!.body))).toEqual({ personId: 'ben' });
  });

  it('opens on all family photos when the person is in none, and does not tag a photo they are already in', async () => {
    const detail = detailFor(ADMIN, 'ben');
    const fetchMock = await openProfile(
      benRoutes(ADMIN, null, {
        'GET /api/media?person=ben': { status: 200, body: { items: [], nextCursor: null } },
        'GET /api/media': { status: 200, body: { items: [ITEM('f2', ['ada', 'ben'])], nextCursor: null } },
        'PATCH /api/people/ben': {
          status: 200,
          body: { person: { ...detail.person, photoMediaId: 'f2' }, warnings: [] },
        },
      }),
    );
    const choose = within(openMenu()).getByRole('menuitem', { name: /Choose a photo/ });
    await waitFor(() => expect(choose.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(choose);
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByRole('radio', { name: 'All family photos' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use photo 1 as the profile photo' }));
    await closeCropAfterNewPhoto('Ben Hale');
    expect(calls(fetchMock)).toContain('PATCH /api/people/ben');
    expect(calls(fetchMock).some((c) => c.startsWith('POST /api/media/'))).toBe(false);
  });

  it('closes without a request when the current photo is picked', async () => {
    const fetchMock = await openProfile(benRoutes(ADMIN, 'p2', twoPages()));
    const menu = openMenu('Change profile photo');
    const choose = within(menu).getByRole('menuitem', { name: /Choose a photo/ });
    await waitFor(() => expect(choose.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(choose);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Photo 2, the profile photo now' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(fetchMock)).not.toContain('PATCH /api/people/ben');
  });
});

describe('Remove profile photo (backlog 8)', () => {
  const media = { 'GET /api/media?person=ben': { status: 200, body: { items: [ITEM('p2')], nextCursor: null } } };

  it('is offered only while there is a profile photo', async () => {
    await openProfile(benRoutes(ADMIN, null, media));
    const items = () =>
      within(screen.getByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent);
    openMenu('Add profile photo');
    expect(items()).not.toContain('Remove profile photo');
    cleanup();
    vi.unstubAllGlobals();
    await openProfile(benRoutes(ADMIN, 'p2', media));
    openMenu('Change profile photo');
    expect(items()).toContain('Remove profile photo');
  });

  it('asks first; Cancel sends nothing', async () => {
    const fetchMock = await openProfile(benRoutes(ADMIN, 'p2', media));
    fireEvent.click(within(openMenu('Change profile photo')).getByRole('menuitem', { name: 'Remove profile photo' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Ben Hale’s profile photo?' });
    expect(dialog.textContent).toContain('The photo stays in Ben Hale’s photos and on the Media page.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(fetchMock)).not.toContain('PATCH /api/people/ben');
  });

  it('unsets only the profile photo with PATCH {photoMediaId: null}; the avatar goes back to initials, nothing is deleted', async () => {
    let photo: string | null = 'p2';
    const detail = detailFor(ADMIN, 'ben');
    const fetchMock = await openProfile({
      ...benRoutes(ADMIN, 'p2', media),
      'GET /api/people/ben': () => ({
        status: 200,
        body: { ...detail, person: { ...detail.person, photoMediaId: photo } },
      }),
      'PATCH /api/people/ben': () => {
        photo = null;
        return { status: 200, body: { person: { ...detail.person, photoMediaId: null }, warnings: [] } };
      },
    });
    expect(document.querySelector('.profile-avatar img')).not.toBeNull();
    fireEvent.click(within(openMenu('Change profile photo')).getByRole('menuitem', { name: 'Remove profile photo' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove profile photo' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const patch = [...fetchMock.mock.calls].find(
      ([input, init]) => String(input) === '/api/people/ben' && init?.method === 'PATCH',
    );
    expect(JSON.parse(String(patch![1]!.body))).toEqual({ photoMediaId: null });
    expect(await screen.findByText('Profile photo removed. The photo is still in their photos.')).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.profile-avatar img')).toBeNull());
    expect(camera('Add profile photo')).toBeTruthy();
    // Not unlinked from the person and not deleted.
    expect(calls(fetchMock).some((c) => c.startsWith('DELETE '))).toBe(false);
  });

  it('is on the tree’s person panel too, and a User never sees it', async () => {
    mockApi(benRoutes(ADMIN, 'p2', media));
    renderApp('/tree/ben');
    const panel = await screen.findByRole('complementary', { name: 'Selected person' });
    const button = await within(panel).findByRole('button', { name: 'Change profile photo' });
    fireEvent.click(button);
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Remove profile photo' })).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    await openProfile(benRoutes(READER, 'p2', media));
    expect(screen.queryByRole('button', { name: /profile photo$/ })).toBeNull();
  });
});

describe('where the camera is, and who sees it', () => {
  it('is on the tree’s person panel, on the large avatar', async () => {
    mockApi(benRoutes(ADMIN));
    renderApp('/tree/ben');
    const panel = await screen.findByRole('complementary', { name: 'Selected person' });
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Add profile photo' })).toBeTruthy());
    expect(within(panel).getByRole('button', { name: 'Add profile photo' }).closest('.profile-avatar')).not.toBeNull();
  });

  it('a User sees no camera, on the profile or on the panel', async () => {
    await openProfile(benRoutes(READER));
    expect(screen.queryByRole('button', { name: /profile photo$/ })).toBeNull();
    cleanup();
    mockApi(benRoutes(READER));
    renderApp('/tree/ben');
    const panel = await screen.findByRole('complementary', { name: 'Selected person' });
    await screen.findAllByRole('button', { name: /^Ben Hale/ });
    expect(within(panel).queryByRole('button', { name: /profile photo$/ })).toBeNull();
  });

  it('a Member sees it for the person they may edit (their own), and not for someone else', async () => {
    mockApi(haleRoutes(MEMBER));
    renderApp('/people/marcus');
    await screen.findByRole('heading', { name: 'Marcus Hale' });
    expect(camera()).toBeTruthy();
    cleanup();
    await openProfile(benRoutes(MEMBER));
    expect(screen.queryByRole('button', { name: /profile photo$/ })).toBeNull();
  });
});

describe('the crop (step 58c)', () => {
  const CROP = (over: Record<string, unknown> = {}) => ({
    mediaId: 'p2',
    x: 200,
    y: 0,
    size: 600,
    width: 800,
    height: 600,
    automatic: true,
    avatarId: null,
    ...over,
  });
  const media = { 'GET /api/media?person=ben': { status: 200, body: { items: [ITEM('p2')], nextCursor: null } } };

  /** Ben with profile photo p2, and maybe a saved crop. */
  function withCrop(avatarId: string | null, extra: Record<string, MockRoute> = {}) {
    const detail = detailFor(ADMIN, 'ben');
    return haleRoutes(ADMIN, {
      'GET /api/people/ben': {
        status: 200,
        body: { ...detail, person: { ...detail.person, photoMediaId: 'p2', avatarId } },
      },
      'GET /api/media': { status: 200, body: { items: [ITEM('p2')], nextCursor: null } },
      ...media,
      ...extra,
    });
  }

  async function openCrop(routes: Record<string, MockRoute>) {
    const fetchMock = await openProfile(routes);
    fireEvent.click(within(openMenu('Change profile photo')).getByRole('menuitem', { name: 'Adjust crop' }));
    const dialog = await screen.findByRole('dialog', { name: 'Crop the profile photo of Ben Hale' });
    const frame = await within(dialog).findByRole('group', { name: 'The photo of Ben Hale in the circle' });
    return { fetchMock, dialog, frame };
  }

  it('the avatar shows the saved crop when there is one, else the photo’s own avatar', async () => {
    await openProfile(withCrop('c1'));
    expect(document.querySelector('.profile-avatar img')!.getAttribute('src')).toBe('/api/avatars/c1');
    cleanup();
    await openProfile(withCrop(null));
    expect(document.querySelector('.profile-avatar img')!.getAttribute('src')).toBe('/api/media/p2/avatar');
  });

  it('the menu offers "Adjust crop" with a profile photo, and "Use the automatic crop" only with a saved crop', async () => {
    await openProfile(withCrop(null));
    expect(
      within(openMenu('Change profile photo'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Upload a new photo', expect.stringMatching(/^Choose a photo/), 'Adjust crop', 'Remove profile photo']);
    cleanup();
    await openProfile(withCrop('c1'));
    expect(
      within(openMenu('Change profile photo'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toContain('Use the automatic crop');
  });

  it('opens on the automatic crop; arrow keys and the slider move it; Save sends the square for that photo', async () => {
    const { fetchMock, dialog, frame } = await openCrop(
      withCrop(null, {
        'GET /api/people/ben/avatar-crop': { status: 200, body: CROP() },
        'PUT /api/people/ben/avatar-crop': { status: 200, body: CROP({ automatic: false, avatarId: 'c2' }) },
      }),
    );
    expect(frame.getAttribute('data-crop')).toBe('200,0,600');
    // The photo is drawn so the square fills the 280 px window.
    const img = frame.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('/api/media/p2/full');
    expect(parseFloat(img.style.width)).toBeCloseTo((800 * 280) / 600, 2);
    expect(parseFloat(img.style.left)).toBeCloseTo((-200 * 280) / 600, 2);
    fireEvent.keyDown(frame, { key: 'ArrowLeft' });
    expect(frame.getAttribute('data-crop')).toBe('188,0,600');
    fireEvent.keyDown(frame, { key: 'ArrowRight', shiftKey: true });
    expect(frame.getAttribute('data-crop')).toBe('200,0,600');
    // Nothing can go past the edge: up is already at the top.
    fireEvent.keyDown(frame, { key: 'ArrowUp' });
    expect(frame.getAttribute('data-crop')).toBe('200,0,600');
    fireEvent.change(within(dialog).getByRole('slider', { name: 'Zoom' }), { target: { value: '50' } });
    expect(frame.getAttribute('data-crop')).toBe('326,126,348');
    fireEvent.keyDown(frame, { key: '+' });
    expect(frame.getAttribute('data-crop')).toBe('351,151,298');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save crop' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const put = [...fetchMock.mock.calls].find(
      ([input, init]) => String(input) === '/api/people/ben/avatar-crop' && init?.method === 'PUT',
    );
    expect(JSON.parse(String(put![1]!.body))).toEqual({ mediaId: 'p2', x: 351, y: 151, size: 298 });
    expect(await screen.findByText('Crop saved for Ben Hale.')).toBeTruthy();
  });

  it('dragging the photo moves the square the other way', async () => {
    const { frame } = await openCrop(
      withCrop(null, { 'GET /api/people/ben/avatar-crop': { status: 200, body: CROP({ size: 300, y: 100 }) } }),
    );
    fireEvent.pointerDown(frame, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    // 28 screen pixels at 280 px for 300 photo pixels: 30 photo pixels.
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 128, clientY: 72 });
    fireEvent.pointerUp(frame, { pointerId: 1 });
    expect(frame.getAttribute('data-crop')).toBe('170,130,300');
  });

  it('Save with nothing moved keeps the automatic crop without a request; Cancel changes nothing', async () => {
    const { fetchMock, dialog } = await openCrop(
      withCrop(null, { 'GET /api/people/ben/avatar-crop': { status: 200, body: CROP() } }),
    );
    expect(within(dialog).queryByRole('button', { name: 'Use the automatic crop' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save crop' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(fetchMock).some((c) => c.startsWith('PUT '))).toBe(false);
  });

  it('a saved crop can go back to the automatic one, from the dialog or straight from the menu', async () => {
    const { fetchMock, dialog } = await openCrop(
      withCrop('c1', {
        'GET /api/people/ben/avatar-crop': { status: 200, body: CROP({ automatic: false, avatarId: 'c1' }) },
        'DELETE /api/people/ben/avatar-crop': { status: 204 },
      }),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use the automatic crop' }));
    await waitFor(() => expect(calls(fetchMock)).toContain('DELETE /api/people/ben/avatar-crop'));
    expect(await screen.findByText('Ben Hale is back to the automatic crop.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    cleanup();

    const again = await openProfile(withCrop('c1', { 'DELETE /api/people/ben/avatar-crop': { status: 204 } }));
    fireEvent.click(within(openMenu('Change profile photo')).getByRole('menuitem', { name: 'Use the automatic crop' }));
    await waitFor(() => expect(calls(again)).toContain('DELETE /api/people/ben/avatar-crop'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says so when the profile photo was changed meanwhile', async () => {
    const { dialog, frame } = await openCrop(
      withCrop(null, {
        'GET /api/people/ben/avatar-crop': { status: 200, body: CROP() },
        'PUT /api/people/ben/avatar-crop': { status: 409, body: { error: 'photo_changed' } },
      }),
    );
    fireEvent.keyDown(frame, { key: 'ArrowLeft' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save crop' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'The profile photo was changed meanwhile. Open it again to adjust the crop.',
    );
  });

  it('opens by itself after a new profile photo, with the automatic crop filled in', async () => {
    const detail = detailFor(ADMIN, 'ben');
    await openProfile(
      benRoutes(ADMIN, null, {
        'GET /api/media?person=ben': { status: 200, body: { items: [ITEM('p2')], nextCursor: null } },
        'PATCH /api/people/ben': {
          status: 200,
          body: { person: { ...detail.person, photoMediaId: 'p2' }, warnings: [] },
        },
        'GET /api/people/ben/avatar-crop': { status: 200, body: CROP() },
      }),
    );
    const choose = within(openMenu()).getByRole('menuitem', { name: /Choose a photo/ });
    await waitFor(() => expect(choose.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(choose);
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Use photo 1 as the profile photo' }),
    );
    const crop = await screen.findByRole('dialog', { name: 'Crop the profile photo of Ben Hale' });
    expect(await within(crop).findByText(/Cancel keeps the automatic crop\./)).toBeTruthy();
    expect((await within(crop).findByRole('group')).getAttribute('data-crop')).toBe('200,0,600');
  });
});
