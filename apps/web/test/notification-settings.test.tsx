// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The two notification screens (step 57b, ADR 0045): My settings -> Notifications, where every choice can follow the install
// default (which is written out) and saves at once, and Admin -> Storage & email -> Notification defaults. With email not set
// up neither shows an email choice (birthdays by email, the weekly digest), and what is stored is sent back unchanged.
// Fictional Hale family only.
import type { NotificationDefaultsResponse, NotificationSettingsResponse } from '@kinship/shared';
import { NOTIFICATION_ADMIN_ROUTES, NOTIFICATION_ROUTES } from '@kinship/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '../src/api.js';
import { ALICE, ME, calls, mockApi, renderApp, signedIn } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

const MEMBER_ME = { ...ME, user: { ...ALICE, role: 'member', personId: 'p-marcus' } };
const DEFAULTS = {
  birthdayLead: 'day',
  birthdayInApp: true,
  birthdayEmail: false,
  remembranceInApp: false,
  remembranceEmail: false,
  digest: false,
} as const;
const NONE = {
  birthdayLead: null,
  birthdayInApp: null,
  birthdayEmail: null,
  remembranceInApp: null,
  remembranceEmail: null,
  digest: null,
};

const bodies = (fetchMock: ReturnType<typeof mockApi>, path: string) =>
  fetchMock.mock.calls
    .filter(([input, init]) => String(input) === path && init?.method === 'PUT')
    .map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>);

function mine(settings: Partial<NotificationSettingsResponse> = {}, fail = false) {
  let held: NotificationSettingsResponse = { choices: { ...NONE }, defaults: DEFAULTS, mail: true, ...settings };
  const fetchMock = mockApi({
    ...signedIn,
    '/api/auth/me': { status: 200, body: MEMBER_ME },
    'GET /api/notifications/settings': () => ({ status: 200, body: held }),
    'PUT /api/notifications/settings': (init) => {
      if (fail) return { status: 500, body: { error: 'x' } };
      held = { ...held, choices: JSON.parse(String(init.body)) };
      return { status: 200, body: held };
    },
  });
  renderApp('/settings');
  return fetchMock;
}
const card = () => screen.findByRole('region', { name: 'Notifications' });
const select = async (name: string) => within(await card()).findByRole<HTMLSelectElement>('combobox', { name });
const chosen = (element: HTMLSelectElement) => element.options[element.selectedIndex]!.textContent;

describe('My settings > Notifications', () => {
  it('shows every choice following the install default, and says what that default is', async () => {
    mine();
    expect(chosen(await select('Birthday reminders'))).toBe('Follow the install default (On the day)');
    expect(chosen(await select('Birthdays in the bell'))).toBe('Follow the install default (On)');
    expect(chosen(await select('Birthdays by email'))).toBe('Follow the install default (Off)');
    expect(chosen(await select('Remembrance days in the bell'))).toBe('Follow the install default (Off)');
    const lead = await select('Birthday reminders');
    expect([...lead.options].map((o) => o.textContent)).toEqual([
      'Follow the install default (On the day)',
      'Off',
      'On the day',
      '1 day before',
      '1 week before',
    ]);
    expect(within(await card()).getByText(/Security notices.*are always emailed/)).toBeTruthy();
    expect(chosen(await select('Weekly digest by email'))).toBe('Follow the install default (Off)');
    expect(
      within(await card()).getByText(/A Sunday evening email with the birthdays from that Sunday to Saturday/),
    ).toBeTruthy();
  });

  it('turns the weekly digest on, and back to the install default', async () => {
    const fetchMock = mine({ defaults: { ...DEFAULTS, digest: true } });
    expect(chosen(await select('Weekly digest by email'))).toBe('Follow the install default (On)');
    fireEvent.change(await select('Weekly digest by email'), { target: { value: 'off' } });
    await waitFor(() => expect(bodies(fetchMock, '/api/notifications/settings')).toHaveLength(1));
    expect(bodies(fetchMock, '/api/notifications/settings')[0]).toEqual({ ...NONE, digest: false });
    fireEvent.change(await select('Weekly digest by email'), { target: { value: '' } });
    await waitFor(() => expect(bodies(fetchMock, '/api/notifications/settings')).toHaveLength(2));
    expect(bodies(fetchMock, '/api/notifications/settings')[1]).toEqual({ ...NONE });
  });

  it('saves a choice at once with all the others, keeps both of two quick changes, and can go back to the default', async () => {
    const fetchMock = mine({ choices: { ...NONE, digest: true } });
    fireEvent.change(await select('Birthday reminders'), { target: { value: '1w' } });
    fireEvent.change(await select('Birthdays by email'), { target: { value: 'on' } });
    await waitFor(() => expect(bodies(fetchMock, '/api/notifications/settings')).toHaveLength(2));
    expect(bodies(fetchMock, '/api/notifications/settings')[1]).toEqual({
      ...NONE,
      digest: true,
      birthdayLead: '1w',
      birthdayEmail: true,
    });
    expect(await screen.findByText('Notification settings saved.')).toBeTruthy();
    expect(chosen(await select('Birthday reminders'))).toBe('1 week before');
    fireEvent.change(await select('Birthdays by email'), { target: { value: '' } });
    await waitFor(() => expect(bodies(fetchMock, '/api/notifications/settings')).toHaveLength(3));
    expect(bodies(fetchMock, '/api/notifications/settings')[2]).toMatchObject({ birthdayEmail: null });
  });

  it('with email not set up shows no email choice, and sends what is stored back unchanged', async () => {
    const fetchMock = mine({ mail: false, choices: { ...NONE, birthdayEmail: true, digest: true } });
    fireEvent.change(await select('Birthdays in the bell'), { target: { value: 'off' } });
    expect(within(await card()).queryByRole('combobox', { name: 'Birthdays by email' })).toBeNull();
    expect(within(await card()).queryByRole('combobox', { name: 'Weekly digest by email' })).toBeNull();
    expect(within(await card()).queryByText(/email/i)).toBeNull();
    await waitFor(() => expect(bodies(fetchMock, '/api/notifications/settings')).toHaveLength(1));
    expect(bodies(fetchMock, '/api/notifications/settings')[0]).toMatchObject({
      birthdayEmail: true,
      birthdayInApp: false,
      digest: true,
    });
  });

  it('says when a change could not be saved, and shows what is stored again', async () => {
    mine({}, true);
    fireEvent.change(await select('Birthday reminders'), { target: { value: 'none' } });
    const alert = await within(await card()).findByRole('alert');
    expect(alert.textContent).toContain('The notification settings could not be saved.');
    await waitFor(async () =>
      expect(chosen(await select('Birthday reminders'))).toBe('Follow the install default (On the day)'),
    );
  });
});

const MAIL_OFF = {
  provider: 'off',
  from: null,
  smtp: null,
  resend: null,
  publicUrl: 'https://tree.hale.example',
  publicUrlWarning: null,
  queued: 0,
  failedLastWeek: 0,
  lastFailure: null,
  lastTest: null,
  testRecipient: 'marcus@example.com',
};

function admin(response: Partial<NotificationDefaultsResponse> = {}, me: unknown = ME) {
  let held: NotificationDefaultsResponse = {
    defaults: DEFAULTS,
    timeZone: null,
    installTimeZone: 'America/New_York',
    mail: true,
    ...response,
  };
  const fetchMock = mockApi({
    ...signedIn,
    '/api/auth/me': { status: 200, body: me },
    '/api/admin/updates': { status: 503, body: { error: 'unavailable' } },
    '/api/admin/files': { status: 200, body: { state: 'ready', keyId: '0123456789abcdef', photos: 0, photoBytes: 0 } },
    'GET /api/admin/mail': { status: 200, body: MAIL_OFF },
    'GET /api/admin/notification-defaults': () => ({ status: 200, body: held }),
    'PUT /api/admin/notification-defaults': (init) => {
      const { timeZone, ...rest } = JSON.parse(String(init.body));
      held = {
        ...held,
        defaults: { ...held.defaults, ...rest },
        ...(timeZone !== undefined ? { timeZone } : {}),
      };
      return { status: 200, body: held };
    },
  });
  renderApp('/admin/storage');
  return fetchMock;
}
const defaultsCard = () => screen.findByRole('region', { name: 'Notification defaults' });

describe('Admin > Storage & email > Notification defaults', () => {
  it('shows the defaults and the zone in use, and saves only what changed', async () => {
    const fetchMock = admin();
    const region = await defaultsCard();
    const zone = await within(region).findByRole<HTMLSelectElement>('combobox', { name: 'Time zone' });
    expect(chosen(zone)).toBe('Follow the server (America/New_York)');
    const save = within(region).getByRole<HTMLButtonElement>('button', { name: 'Save defaults' });
    expect(save.disabled).toBe(true);
    const box = (name: string) => within(region).getByRole<HTMLInputElement>('checkbox', { name });
    expect([box('Birthdays in the bell').checked, box('Birthdays by email').checked]).toEqual([true, false]);
    expect(box('Weekly digest by email').checked).toBe(false);
    fireEvent.change(within(region).getByRole('combobox', { name: 'Birthday reminders' }), { target: { value: '1d' } });
    fireEvent.click(box('Birthdays by email'));
    fireEvent.click(box('Weekly digest by email'));
    fireEvent.change(zone, { target: { value: 'UTC' } });
    fireEvent.click(save);
    expect(await within(region).findByText('Notification defaults saved.')).toBeTruthy();
    expect(bodies(fetchMock, '/api/admin/notification-defaults')).toEqual([
      { birthdayLead: '1d', birthdayEmail: true, digest: true, timeZone: 'UTC' },
    ]);
    expect(box('Weekly digest by email').checked).toBe(true);
    expect(chosen(zone)).toBe('UTC');
    fireEvent.change(zone, { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(bodies(fetchMock, '/api/admin/notification-defaults')).toHaveLength(2));
    expect(bodies(fetchMock, '/api/admin/notification-defaults')[1]).toEqual({ timeZone: null });
  });

  it('with email not set up offers no email default', async () => {
    admin({ mail: false });
    const region = await defaultsCard();
    await within(region).findByRole('checkbox', { name: 'Birthdays in the bell' });
    expect(within(region).queryByRole('checkbox', { name: 'Birthdays by email' })).toBeNull();
    expect(within(region).queryByRole('checkbox', { name: 'Weekly digest by email' })).toBeNull();
  });

  it('is not asked for by anyone but a SuperAdmin', async () => {
    const fetchMock = admin({}, { ...ME, user: { ...ALICE, role: 'familyadmin' } });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
    expect(calls(fetchMock)).not.toContain('GET /api/admin/notification-defaults');
  });
});

describe('the client', () => {
  it('uses the routes the shared package lists', async () => {
    const fetchMock = mockApi({});
    await Promise.allSettled([
      api.fetchNotificationSettings(),
      api.saveNotificationSettings({ ...NONE }),
      api.fetchNotificationDefaults(),
      api.saveNotificationDefaults({}),
    ]);
    const mineAndAdmin = [...NOTIFICATION_ROUTES.slice(2), ...NOTIFICATION_ADMIN_ROUTES];
    expect(calls(fetchMock).sort()).toEqual(mineAndAdmin.map((r) => `${r.method} ${r.path}`).sort());
  });
});
