// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bell (step 57a, ADR 0045): GET /api/notifications and POST /api/notifications/read. Any signed-in account sees its own
// stored items, newest first, a page at a time; only a SuperAdmin also gets the update notice, which is computed (never stored),
// counts as one unread item, and is gone once that version is dismissed or the check is off. Nothing is cached. Marking read
// touches only the account's own rows. An item names a person only through the database function that decides who may be
// mentioned, so a placeholder never appears.
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotificationsResponse } from '@kinship/shared';
import { createTestApp, CSRF, login, cookieHeader } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { buildFamily, signInAll } from './helpers/family.js';
import type { Family } from './helpers/family.js';

let t: TestApp;
let family: Family;
let as: Awaited<ReturnType<typeof signInAll>>;

const release = (version: string, extra: Record<string, unknown> = {}) => ({
  version,
  date: '2099-01-01',
  channel: 'stable',
  security: false,
  breaking: false,
  migration: false,
  notes: 'Notes.',
  upgradeNotes: null,
  details: true,
  githubUpdatedAt: '2099-01-01T00:00:00Z',
  hasManifest: true,
  ...extra,
});
const setReleases = (releases: unknown[]) =>
  sql`update update_check set releases = ${JSON.stringify(releases)}::jsonb`.execute(t.owner);

const put = async (userId: string, personId: string, at: string, date: string, lead = 'day') =>
  (
    await sql<{ id: string }>`
      insert into notifications (user_id, kind, subject_person_id, occurrence_date, lead, created_at)
      values (${userId}, 'birthday', ${personId}, ${date}, ${lead}, ${at}::timestamptz) returning id`.execute(t.owner)
  ).rows[0]!.id;

beforeAll(async () => {
  t = await createTestApp();
  family = await buildFamily(t.owner);
  as = await signInAll(t.app, family);
});
afterAll(async () => t.close());

describe('GET /api/notifications', () => {
  it('needs a signed-in account, and is never cached', async () => {
    const anonymous = await as('anonymous', 'GET', '/api/notifications');
    expect(anonymous.status).toBe(401);
    const response = await t.app.inject({
      url: '/api/notifications',
      headers: { cookie: cookieHeader(await login(t.app, family.account.member.email)) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('gives every role an empty bell to begin with, and only a SuperAdmin an update notice', async () => {
    await setReleases([release('99.0.0')]);
    for (const who of ['member', 'unlinked', 'user', 'familyadmin'] as const) {
      const body = (await as(who, 'GET', '/api/notifications')).body as unknown as NotificationsResponse;
      expect(body, who).toEqual({ unread: 0, update: null, items: [], next: null });
    }
    const body = (await as('superadmin', 'GET', '/api/notifications')).body as unknown as NotificationsResponse;
    expect(body.unread).toBe(1);
    expect(body.update).toMatchObject({ to: '99.0.0', security: false, line: 'none' });
    expect(body.items).toEqual([]);
    await setReleases([]);
  });

  it('describes the update notice as the banner does: the warning line and the security flag, and counts it as one', async () => {
    await setReleases([release('99.1.0', { migration: true }), release('99.0.0', { security: true, breaking: true })]);
    const body = (await as('superadmin', 'GET', '/api/notifications')).body as unknown as NotificationsResponse;
    expect(body.update).toMatchObject({ to: '99.1.0', security: true, line: 'both' });
    expect(body.unread).toBe(1);
  });

  it('hides the update notice once that version is dismissed, shows a newer one again, and hides it with the check off', async () => {
    const id = family.account.superadmin.id;
    await setReleases([release('99.1.0')]);
    expect(
      ((await as('superadmin', 'GET', '/api/notifications')).body as unknown as NotificationsResponse).update,
    ).not.toBeNull();
    await sql`update users set update_dismissed_version = '99.1.0' where id = ${id}`.execute(t.owner);
    expect(
      ((await as('superadmin', 'GET', '/api/notifications')).body as unknown as NotificationsResponse).update,
    ).toBeNull();
    await setReleases([release('99.2.0'), release('99.1.0')]);
    expect(
      ((await as('superadmin', 'GET', '/api/notifications')).body as unknown as NotificationsResponse).update?.to,
    ).toBe('99.2.0');
    await sql`update users set update_dismissed_version = null where id = ${id}`.execute(t.owner);
    await sql`insert into app_settings (key, value) values ('updates.check', 'false'::jsonb)
              on conflict (key) do update set value = excluded.value`.execute(t.owner);
    expect(
      ((await as('superadmin', 'GET', '/api/notifications')).body as unknown as NotificationsResponse).update,
    ).toBeNull();
    await sql`delete from app_settings where key = 'updates.check'`.execute(t.owner);
    await setReleases([]);
  });

  it('shows an account its own items, newest first, with the name parts and the age, and counts the unread ones', async () => {
    const { member, familyadmin } = family.account;
    const older = await put(member.id, family.person.sofia, '2026-12-01T08:00:00Z', '2026-12-20');
    const newer = await put(member.id, family.person.daniel, '2026-12-02T08:00:00Z', '2026-12-21', '1d');
    await put(familyadmin.id, family.person.leo, '2026-12-03T08:00:00Z', '2026-12-22');
    const body = (await as('member', 'GET', '/api/notifications')).body as unknown as NotificationsResponse;
    expect(body.unread).toBe(2);
    expect(body.items.map((i) => i.id)).toEqual([newer, older]);
    expect(body.items[0]).toMatchObject({
      kind: 'birthday',
      lead: '1d',
      occurrenceDate: '2026-12-21',
      read: false,
      person: { id: family.person.daniel, givenName: 'Daniel', surname: 'Hale' },
    });
    expect(typeof body.items[0]!.years).toBe('number');
    expect(Object.keys(body.items[0]!.person!)).not.toContain('birth');
    // Another account's items are not here.
    expect(JSON.stringify(body)).not.toContain(family.person.leo);
  });

  it('pages: one more than asked for tells there is a next page, and the cursor continues with nothing repeated', async () => {
    const id = family.account.user.id;
    const created: string[] = [];
    for (let i = 0; i < 5; i++) {
      created.push(await put(id, family.person.gabriel, `2026-12-1${i}T08:00:00Z`, `2026-12-0${i + 1}`));
    }
    const seen: string[] = [];
    let before: string | null = null;
    for (let guard = 0; guard < 5; guard++) {
      const url: string = `/api/notifications?limit=2${before ? `&before=${before}` : ''}`;
      const body = (await as('user', 'GET', url)).body as unknown as NotificationsResponse;
      seen.push(...body.items.map((i) => i.id));
      if (!body.next) break;
      before = body.next;
    }
    expect(seen).toEqual([...created].reverse());
  });

  it('refuses a bad limit and a bad cursor', async () => {
    for (const url of [
      '/api/notifications?limit=0',
      '/api/notifications?limit=100',
      '/api/notifications?limit=x',
      '/api/notifications?before=not-a-cursor',
      '/api/notifications?extra=1',
    ]) {
      expect((await as('member', 'GET', url)).status, url).toBe(400);
    }
  });

  it('never names a placeholder', async () => {
    const id = family.account.familyadmin.id;
    const placeholder = (
      await sql<{
        id: string;
      }>`insert into people (given_name, surname, is_placeholder) values ('', '', true) returning id`.execute(t.owner)
    ).rows[0]!.id;
    await sql`insert into notifications (user_id, kind, subject_person_id, occurrence_date, lead)
              values (${id}, 'birthday', ${placeholder}, '2026-12-30', 'day')`.execute(t.owner);
    const body = (await as('familyadmin', 'GET', '/api/notifications')).body as unknown as NotificationsResponse;
    expect(body.items.some((i) => i.person?.id === placeholder)).toBe(false);
    expect(JSON.stringify(body)).not.toContain(placeholder);
  });
});

describe('POST /api/notifications/read', () => {
  it('marks the ids given, only the account’s own, and then all, and the count follows', async () => {
    const { member, familyadmin } = family.account;
    const mine = (await as('member', 'GET', '/api/notifications')).body as unknown as NotificationsResponse;
    const theirs = await put(familyadmin.id, family.person.sofia, '2026-12-05T08:00:00Z', '2026-12-29');
    const one = mine.items[0]!.id;
    const first = await as('member', 'POST', '/api/notifications/read', { ids: [one, theirs] });
    expect(first).toEqual({ status: 200, body: { marked: 1 } });
    const after = (await as('member', 'GET', '/api/notifications')).body as unknown as NotificationsResponse;
    expect(after.unread).toBe(mine.unread - 1);
    expect(after.items.find((i) => i.id === one)?.read).toBe(true);
    // The other account's item is still unread.
    const state = await sql<{
      read: boolean;
    }>`select read_at is not null as read from notifications where id = ${theirs}`.execute(t.owner);
    expect(state.rows[0]!.read).toBe(false);
    const all = await as('member', 'POST', '/api/notifications/read', { all: true });
    expect(all.body).toEqual({ marked: mine.unread - 1 });
    expect(((await as('member', 'GET', '/api/notifications')).body as unknown as NotificationsResponse).unread).toBe(0);
    expect(member.id).not.toBe(familyadmin.id);
  });

  it('needs a signed-in account and the CSRF header, and refuses an empty or malformed request', async () => {
    expect((await as('anonymous', 'POST', '/api/notifications/read', { all: true })).status).toBe(401);
    const noCsrf = await t.app.inject({
      method: 'POST',
      url: '/api/notifications/read',
      payload: { all: true },
      headers: { cookie: cookieHeader(await login(t.app, family.account.user.email)) },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(CSRF).toBeDefined();
    for (const payload of [
      {},
      { ids: [] },
      { ids: ['nope'] },
      { all: 'yes' },
      { ids: ['00000000-0000-0000-0000-000000000000'], extra: 1 },
    ]) {
      expect((await as('user', 'POST', '/api/notifications/read', payload)).status, JSON.stringify(payload)).toBe(400);
    }
  });
});
