// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bell (step 57a, ADR 0045): the unread count on the button (and in its name), the panel as a disclosure (Escape closes it
// and gives the focus back, a click outside closes it), items written from ids and dates in the account's own name and date
// format, opening an item marks it read, Mark all as read, Show more, an empty bell, a failed load, the SuperAdmin's update
// notice with its two buttons and What's changing, and one polite announcement when something new arrives. Fictional Hale family.
import type { NotificationItem, NotificationsResponse } from '@kinship/shared';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALICE, calls, ME, mockApi, renderApp, signedIn } from './helpers.js';
import type { MockRoute } from './helpers.js';

// "Today" is the day of the items below: the words for a birthday depend on it. Only Date is faked, so waiting still works.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 20, 12));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const person = (id: string, givenName: string, surname = 'Hale') => ({ id, givenName, surname });
const item = (n: number, extra: Partial<NotificationItem> = {}): NotificationItem => ({
  id: `n${n}`,
  at: `2026-12-0${n}T08:00:00Z`,
  kind: 'birthday',
  lead: 'day',
  occurrenceDate: '2026-12-20',
  read: false,
  person: person('p-sofia', 'Sofia'),
  years: 37,
  ...extra,
});
const feed = (items: NotificationItem[], extra: Partial<NotificationsResponse> = {}): MockRoute => ({
  status: 200,
  body: { unread: items.filter((i) => !i.read).length, update: null, items, next: null, ...extra },
});
const MEMBER_ME = { ...ME, user: { ...ALICE, role: 'member', personId: 'p-marcus' } };

function app(routes: Record<string, MockRoute> = {}, me: unknown = MEMBER_ME) {
  return mockApi({ ...signedIn, '/api/auth/me': { status: 200, body: me }, ...routes });
}
const bellButton = () => screen.findByRole('button', { name: /^Notifications/ });

describe('the bell button', () => {
  it('names itself with the unread count and shows the count, and is a plain button when nothing is unread', async () => {
    app({ 'GET /api/notifications?limit=10': feed([item(2), item(1)]) });
    renderApp('/');
    const button = await screen.findByRole('button', { name: 'Notifications, 2 unread' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(within(button).getByText('2')).toBeTruthy();
    cleanup();
    app({ 'GET /api/notifications?limit=10': feed([item(1, { read: true })]) });
    renderApp('/');
    const quiet = await screen.findByRole('button', { name: 'Notifications' });
    expect(within(quiet).queryByText('1')).toBeNull();
  });

  it('caps the badge at 99+', async () => {
    app({ 'GET /api/notifications?limit=10': feed([item(1)], { unread: 140 }) });
    renderApp('/');
    const button = await screen.findByRole('button', { name: 'Notifications, 140 unread' });
    expect(within(button).getByText('99+')).toBeTruthy();
  });

  it('stays quiet when the load fails: no badge, no alert until the panel is opened', async () => {
    app({ 'GET /api/notifications?limit=10': { status: 500, body: { error: 'x' } } });
    renderApp('/');
    const button = await bellButton();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByText('Notifications could not be loaded.')).toBeTruthy();
  });
});

describe('the panel', () => {
  it('opens as a disclosure, writes each item from ids and dates, and closes with Escape and gives the focus back', async () => {
    app({
      'GET /api/notifications?limit=10': feed([
        item(3, { lead: '1d', occurrenceDate: '2026-12-21', years: 68, person: person('p-daniel', 'Daniel') }),
        item(2, { lead: '1w', occurrenceDate: '2026-12-27' }),
        item(1, { kind: 'remembrance', years: 10, person: person('p-walter', 'Walter'), occurrenceDate: '2026-12-05' }),
      ]),
    });
    renderApp('/');
    const button = await bellButton();
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const panel = await screen.findByRole('region', { name: 'Notifications' });
    expect(button.getAttribute('aria-controls')).toBe(panel.id);
    expect(
      within(panel)
        .getByRole('link', { name: /Daniel Hale turns 68 tomorrow/ })
        .getAttribute('href'),
    ).toBe('/people/p-daniel');
    expect(within(panel).getByRole('link', { name: /Sofia Hale turns 37 on Dec 27, 2026/ })).toBeTruthy();
    expect(
      within(panel).getByRole('link', { name: /10 years since Walter Hale passed away \(Dec 5, 2026\)/ }),
    ).toBeTruthy();
    expect(within(panel).getByRole('link', { name: 'Notification settings' }).getAttribute('href')).toBe('/settings');
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Notifications' })).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('says "today" and "tomorrow" only while that is true: later it says when the day was', async () => {
    app({
      'GET /api/notifications?limit=10': feed([
        item(3, { occurrenceDate: '2026-12-19' }),
        item(2, { lead: '1d', occurrenceDate: '2026-12-20', person: person('p-leo', 'Leo') }),
        item(1, { lead: '1w', occurrenceDate: '2026-12-21', person: person('p-daniel', 'Daniel') }),
      ]),
    });
    renderApp('/');
    fireEvent.click(await bellButton());
    const panel = await screen.findByRole('region', { name: 'Notifications' });
    expect(within(panel).getByRole('link', { name: /Sofia Hale turned 37 on Dec 19, 2026/ })).toBeTruthy();
    expect(within(panel).getByRole('link', { name: /Leo Hale turns 37 today/ })).toBeTruthy();
    expect(within(panel).getByRole('link', { name: /Daniel Hale turns 37 tomorrow/ })).toBeTruthy();
  });

  it('closes on a click outside', async () => {
    app({ 'GET /api/notifications?limit=10': feed([item(1)]) });
    renderApp('/');
    fireEvent.click(await bellButton());
    await screen.findByRole('region', { name: 'Notifications' });
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('region', { name: 'Notifications' })).toBeNull();
  });

  it('says so, in words and not only in colour, which items are unread', async () => {
    app({ 'GET /api/notifications?limit=10': feed([item(2), item(1, { read: true })]) });
    renderApp('/');
    fireEvent.click(await bellButton());
    const panel = await screen.findByRole('region', { name: 'Notifications' });
    const links = within(panel).getAllByRole('link', { name: /Sofia Hale turns 37 today/ });
    expect(links[0]!.textContent).toContain('(Unread)');
    expect(links[1]!.textContent).toContain('(Read)');
  });

  it('marks an item read when it is opened, and then reloads the bell', async () => {
    let read = false;
    const fetchMock = app({
      'GET /api/notifications?limit=10': () => feed([item(1, { read })]) as never,
      'POST /api/notifications/read': () => {
        read = true;
        return { status: 200, body: { marked: 1 } };
      },
      'GET /api/people/*': { status: 404, body: { error: 'person_not_found' } },
    });
    renderApp('/');
    fireEvent.click(await bellButton());
    fireEvent.click(await screen.findByRole('link', { name: /Sofia Hale turns 37 today/ }));
    await waitFor(() => expect(calls(fetchMock)).toContain('POST /api/notifications/read'));
    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ ids: ['n1'] });
    await screen.findByRole('button', { name: 'Notifications' });
  });

  it('marks all as read, and only offers it while something is unread', async () => {
    let all = false;
    const fetchMock = app({
      'GET /api/notifications?limit=10': () => feed([item(2, { read: all }), item(1, { read: all })]) as never,
      'POST /api/notifications/read': () => {
        all = true;
        return { status: 200, body: { marked: 2 } };
      },
    });
    renderApp('/');
    fireEvent.click(await bellButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all as read' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark all as read' })).toBeNull());
    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ all: true });
  });

  it('shows an empty bell in words', async () => {
    app({ 'GET /api/notifications?limit=10': feed([]) });
    renderApp('/');
    fireEvent.click(await bellButton());
    expect(await screen.findByText(/Nothing new\./)).toBeTruthy();
  });

  it('shows more: the next page is asked for with the cursor and added below', async () => {
    app({
      'GET /api/notifications?limit=10': feed([item(2)], { next: 'c1' }),
      'GET /api/notifications?limit=10&before=c1': feed([item(1, { person: person('p-leo', 'Leo') })]),
    });
    renderApp('/');
    fireEvent.click(await bellButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByRole('link', { name: /Leo Hale turns 37 today/ })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Sofia Hale turns 37 today/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });
});

describe('the update notice', () => {
  const update = { to: '0.5.0', from: '0.4.0', security: true, line: 'migration' as const };

  it('is the first item for a SuperAdmin, with the banner’s words, and counts as unread', async () => {
    app({ 'GET /api/notifications?limit=10': feed([], { unread: 1, update }) }, ME);
    renderApp('/');
    const button = await screen.findByRole('button', { name: 'Notifications, 1 unread' });
    fireEvent.click(button);
    const group = await screen.findByRole('group', { name: 'Update available' });
    expect(within(group).getByText('KinShip 0.5.0 is available. You are on 0.4.0.')).toBeTruthy();
    expect(within(group).getByText('Security update')).toBeTruthy();
    expect(within(group).getByText(/Includes a database change/)).toBeTruthy();
    expect(screen.queryByText(/Nothing new\./)).toBeNull();
  });

  it('Dismiss sends that version, and the bell reloads', async () => {
    let dismissed = false;
    const fetchMock = app(
      {
        'GET /api/notifications?limit=10': () =>
          feed([], dismissed ? { unread: 0, update: null } : { unread: 1, update }) as never,
        'POST /api/admin/updates/dismiss': () => {
          dismissed = true;
          return { status: 204 };
        },
      },
      ME,
    );
    renderApp('/');
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Update available' })).toBeNull());
    const post = fetchMock.mock.calls.find(([url]) => String(url) === '/api/admin/updates/dismiss');
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ version: '0.5.0' });
  });

  it('is not shown to anyone else', async () => {
    app({ 'GET /api/notifications?limit=10': feed([item(1)]) });
    renderApp('/');
    fireEvent.click(await bellButton());
    await screen.findByRole('region', { name: 'Notifications' });
    expect(screen.queryByRole('group', { name: 'Update available' })).toBeNull();
  });
});

describe('announcements', () => {
  it('says once, politely, that something new arrived, and not at the first load', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let unread = 1;
    app({
      'GET /api/notifications?limit=10': () => feed([item(1)], { unread }) as never,
    });
    renderApp('/');
    await screen.findByRole('button', { name: 'Notifications, 1 unread' });
    const status = screen.getAllByRole('status').find((el) => el.classList.contains('sr-only'))!;
    expect(status.textContent).toBe('');
    unread = 3;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000);
    });
    await waitFor(() => expect(status.textContent).toBe('2 new notifications'));
  });
});
