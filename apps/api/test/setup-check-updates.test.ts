// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Review step's "Check for new versions" switch is saved by POST /api/setup itself, with the account and in the same
// transaction, before any session starts. It used to be a second call after setup (PATCH /api/admin/updates/settings), which
// needs a full session; since step 55 the first account (a SuperAdmin) ends setup half-signed-in, so that call was refused
// with 401 and the check stayed on. The last test here shows exactly that, at the API level where it could have been caught.
import { parseChangelog } from '@kinship/shared';
import type { SetupFamily } from '@kinship/shared';
import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareSetupToken } from '../src/auth/startup.js';
import { createUpdateChecker } from '../src/updates/checker.js';
import { parseUpgradeNotes } from '../src/updates/docs.js';
import * as updateSettings from '../src/updates/settings.js';
import { CSRF, PASSWORD, cookieHeader, createTestApp, post } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';

// Wrap the settings writer so one test can make it fail inside the setup transaction.
vi.mock('../src/updates/settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/updates/settings.js')>();
  return { ...original, writeUpdateSettings: vi.fn(original.writeUpdateSettings) };
});

const apps: TestApp[] = [];
afterEach(async () => {
  vi.mocked(updateSettings.writeUpdateSettings).mockClear();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function freshInstall(overrides: Parameters<typeof createTestApp>[0] = {}) {
  const t = await createTestApp(overrides);
  apps.push(t);
  let printed = '';
  await prepareSetupToken(t.db, 'http://kin.example', (text) => (printed = text));
  const token = /^\s{4}(\S+)$/m.exec(printed)?.[1];
  if (!token) throw new Error(`no token in the printed message:\n${printed}`);
  return { ...t, token };
}

const HALE: SetupFamily = {
  you: { givenName: 'Marcus', surname: 'Hale', gender: 'male' },
  partner: { status: 'married', givenName: 'Priya', surname: 'Nair', marriedSurname: 'Hale', gender: 'female' },
  children: [{ givenName: 'Leo', surname: 'Hale', otherParent: 'partner' }],
};

const body = (token: string, extra: Record<string, unknown> = {}) => ({
  token,
  displayName: 'Marcus Hale',
  email: 'marcus@example.com',
  password: PASSWORD,
  treeName: 'Hale Family',
  ...extra,
});

/** The stored update-check row, or null when none was written. */
async function storedCheck(t: TestApp): Promise<{ value: unknown; updated_by: string | null } | null> {
  const rows = await sql<{ value: unknown; updated_by: string | null }>`
    select value, updated_by from app_settings where key = 'updates.check'`.execute(t.owner);
  return rows.rows[0] ?? null;
}

const userIds = async (t: TestApp) =>
  (await sql<{ id: string }>`select id from users`.execute(t.owner)).rows.map((row) => row.id);

describe('POST /api/setup saves the update-check choice', () => {
  for (const check of [false, true]) {
    it(`saves checkUpdates: ${check} with the wizard's family, as the new SuperAdmin`, async () => {
      const t = await freshInstall();
      const answer = await post(t.app, '/api/setup', body(t.token, { family: HALE, checkUpdates: check }));
      expect(answer.statusCode).toBe(201);
      expect(answer.json()).toEqual({ next: 'enrol' });
      const [id] = await userIds(t);
      expect(await storedCheck(t)).toEqual({ value: check, updated_by: id });
      expect((await updateSettings.readUpdateSettings(t.owner)).check).toBe(check);
    });
  }

  it('saves it with a scripted setup too (a person and settings, no family)', async () => {
    const t = await freshInstall();
    const answer = await post(
      t.app,
      '/api/setup',
      body(t.token, {
        person: { givenName: 'Marcus', surname: 'Hale' },
        settings: { colorScheme: 'slate' },
        checkUpdates: false,
      }),
    );
    expect(answer.statusCode).toBe(201);
    expect((await storedCheck(t))?.value).toBe(false);
    const scheme = await sql<{ color_scheme: string }>`select color_scheme from users`.execute(t.owner);
    expect(scheme.rows).toEqual([{ color_scheme: 'slate' }]);
  });

  it('leaves the switch as it is when the request has no checkUpdates (an older web build): on, on a new install', async () => {
    const t = await freshInstall();
    const answer = await post(t.app, '/api/setup', body(t.token, { family: HALE }));
    expect(answer.statusCode).toBe(201);
    expect(await storedCheck(t)).toBeNull();
    expect((await updateSettings.readUpdateSettings(t.owner)).check).toBe(true);
    expect(updateSettings.writeUpdateSettings).not.toHaveBeenCalled();
  });

  for (const wrong of ['false', 0, 1, null, [], {}]) {
    it(`refuses checkUpdates: ${JSON.stringify(wrong)} with 400 and creates nothing`, async () => {
      const t = await freshInstall();
      const answer = await post(t.app, '/api/setup', body(t.token, { family: HALE, checkUpdates: wrong }));
      expect(answer.statusCode).toBe(400);
      expect(answer.cookies).toEqual([]);
      expect(await userIds(t)).toEqual([]);
      expect(await storedCheck(t)).toBeNull();
    });
  }

  it('keeps nothing when saving the choice fails: no account, no tree, no session, and the token still works', async () => {
    const t = await freshInstall();
    vi.mocked(updateSettings.writeUpdateSettings).mockRejectedValueOnce(new Error('disk full'));
    const failed = await post(t.app, '/api/setup', body(t.token, { family: HALE, checkUpdates: false }));
    expect(failed.statusCode).toBe(500);
    expect(failed.cookies).toEqual([]);
    expect(await userIds(t)).toEqual([]);
    const counts = await sql<{ trees: string; people: string; sessions: string }>`
      select (select count(*) from family_tree) as trees, (select count(*) from people) as people,
             (select count(*) from sessions) as sessions`.execute(t.owner);
    expect(counts.rows).toEqual([{ trees: '0', people: '0', sessions: '0' }]);
    expect(await storedCheck(t)).toBeNull();

    const again = await post(t.app, '/api/setup', body(t.token, { family: HALE, checkUpdates: false }));
    expect(again.statusCode).toBe(201);
    expect((await storedCheck(t))?.value).toBe(false);
  });

  it('changes nothing on a second POST /api/setup once an account exists', async () => {
    const t = await freshInstall();
    expect((await post(t.app, '/api/setup', body(t.token, { family: HALE, checkUpdates: true }))).statusCode).toBe(201);
    const before = await storedCheck(t);
    const second = await post(
      t.app,
      '/api/setup',
      body(t.token, { email: 'someone@example.com', family: HALE, checkUpdates: false }),
    );
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: 'already_set_up' });
    expect(await storedCheck(t)).toEqual(before);
    expect((await userIds(t)).length).toBe(1);
  });

  // Why the old second call could never work: setup ends with the first SuperAdmin half-signed-in (waiting to set up an
  // authenticator, ADR 0043), and that cookie reaches nothing but enrolment, the update settings included.
  it('the cookie setup gives cannot reach PATCH /api/admin/updates/settings (the call the wizard used to make)', async () => {
    const t = await freshInstall({
      updates: {
        docs: { changelog: parseChangelog(''), upgrade: parseUpgradeNotes('') },
        checker: createUpdateChecker({
          db: () => {
            throw new Error('not used');
          },
          version: '0.3.0',
          log: () => undefined,
          viaProxy: false,
          transport: {
            listUrl: 'https://example.invalid/releases',
            manifestUrl: () => 'https://example.invalid/manifest.json',
            allowHost: () => false,
            fetch: (() => Promise.reject(new Error('no network in tests'))) as unknown as typeof fetch,
          },
        }),
      },
    });
    const setup = await post(t.app, '/api/setup', body(t.token, { family: HALE }));
    expect(setup.json()).toEqual({ next: 'enrol' });
    const patch = await t.app.inject({
      method: 'PATCH',
      url: '/api/admin/updates/settings',
      payload: { check: false },
      headers: { ...CSRF, cookie: cookieHeader(setup) },
    });
    expect(patch.statusCode).toBe(401);
    expect(await storedCheck(t)).toBeNull();
  });
});
