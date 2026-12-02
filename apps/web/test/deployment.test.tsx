// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Deployment (account menu, SuperAdmin only; ADR 0041): every card from GET /api/admin/deployment, the "not set up" and
// "passphrase missing" states, the app role sentence, the 403 state for everyone else, and server text shown as text, never as
// HTML. Fictional Hale data only.
import type { DeploymentStatus } from '@kinship/shared';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALICE, ME, calls, mockApi, renderApp, signedIn } from './helpers.js';
import type { MockRoute } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

const MEMBER = { ...ME, user: { ...ALICE, id: 'u3', role: 'member' } };
const FAMILY_ADMIN = { ...ME, user: { ...ALICE, id: 'u2', role: 'familyadmin' } };

const ready = (change: Partial<DeploymentStatus> = {}): DeploymentStatus => ({
  versions: { web: '0.4.0-rc.1', api: '0.4.0-rc.1', schema: 26, commit: 'abc1234', buildDate: '2026-11-15T19:04:05Z' },
  site: { publicUrl: 'https://tree.hale.example', publicUrlWarning: null, trustProxy: 'list', httpsNotSeen: false },
  database: { version: '18.1', appRoleSafe: true, appRole: 'ok' },
  files: { state: 'ready', keyId: '0123456789abcdef', folder: '/var/lib/kinship/files' },
  backups: {
    enabled: true,
    folder: '/var/lib/kinship/backups',
    schedule: 'weekly',
    time: '03:00',
    weekday: 0,
    timeZone: 'Europe/London',
    passphrase: 'set',
  },
  mail: { provider: 'smtp', from: 'Hale Family Tree <tree@hale.example>', queued: 2, failedLastWeek: 1 },
  updateCheck: { enabled: true },
  sso: {
    enabled: false,
    issuerHost: null,
    redirectUri: 'https://tree.hale.example/api/auth/oidc/callback',
    discovery: 'unknown',
    discoveryAt: null,
  },
  jobs: [
    {
      name: 'backups',
      lastStartedAt: '2026-11-28T09:00:00Z',
      lastEndedAt: '2026-11-28T09:00:01Z',
      ok: true,
      error: null,
    },
    {
      name: 'mail',
      lastStartedAt: '2026-11-28T09:00:00Z',
      lastEndedAt: '2026-11-28T09:00:02Z',
      ok: false,
      error: 'connect ECONNREFUSED [database]:5432',
    },
    { name: 'updates', lastStartedAt: null, lastEndedAt: null, ok: null, error: null },
  ],
  ...change,
});

function open(reply: MockRoute, me: unknown = ME) {
  const fetchMock = mockApi({
    ...signedIn,
    '/api/auth/me': { status: 200, body: me },
    'GET /api/admin/deployment': reply,
  });
  renderApp('/deployment');
  return fetchMock;
}

const region = (name: string) => screen.findByRole('region', { name });
const fact = (card: HTMLElement, term: string) =>
  within(card).getByText(term, { selector: 'dt' }).nextElementSibling as HTMLElement;
const status = (name: string) => document.querySelector(`[data-status="${name}"]`)?.textContent;

describe('the Deployment page', () => {
  it('shows every card from the live facts, and the short How it runs', async () => {
    open({ status: 200, body: ready() });
    expect(await screen.findByRole('heading', { level: 1, name: 'Deployment' })).toBeTruthy();
    const versions = await region('Versions');
    expect(fact(versions, 'Web').textContent).toBe('0.4.0-rc.1');
    expect(fact(versions, 'Database schema').textContent).toBe('26');
    expect(fact(versions, 'Build').textContent).toBe('abc1234');
    expect(fact(versions, 'Built').textContent).toBe('2026-11-15');

    const site = await region('Address and proxy');
    expect(fact(site, 'Address (PUBLIC_URL)').textContent).toBe('https://tree.hale.example');
    expect(fact(site, 'Proxy headers (TRUST_PROXY)').textContent).toBe('Trusted from the listed addresses');
    expect(within(site).queryByRole('alert')).toBeNull();

    const database = await region('Database');
    expect(fact(database, 'PostgreSQL').textContent).toBe('18.1');
    expect(status('app-role')).toBe(
      'Safe: KinShip connects as a role that owns no tables and cannot bypass row-level security.',
    );

    const files = await region('Photos and files');
    expect(status('files')).toBe('On');
    expect(fact(files, 'Key id').textContent).toBe('0123456789abcdef');
    expect(fact(files, 'Files folder').textContent).toBe('/var/lib/kinship/files');

    const backups = await region('Backups');
    expect(fact(backups, 'Schedule').textContent).toBe('Every Sunday at 03:00 (Europe/London)');
    expect(fact(backups, 'Backups folder').textContent).toBe('/var/lib/kinship/backups');
    expect(status('backup-passphrase')).toBe('Set');

    const mail = await region('Email');
    expect(status('mail')).toBe('SMTP');
    expect(fact(mail, 'Sender (MAIL_FROM)').textContent).toBe('Hale Family Tree <tree@hale.example>');
    expect(fact(mail, 'Waiting to be sent').textContent).toBe('2');
    expect(fact(mail, 'Failed in the last 7 days').textContent).toBe('1');
    expect(
      within(mail).getByRole('link', { name: 'Status and test: Admin → Storage & email' }).getAttribute('href'),
    ).toBe('/admin/storage');

    await region('Update check');
    expect(status('update-check')).toBe('On: KinShip asks GitHub once a day whether there is a newer release.');

    const jobs = await region('Jobs inside the api');
    expect(within(jobs).getByText('Backups', { selector: 'dt' })).toBeTruthy();
    const mailJob = jobs.querySelector('[data-job="mail"]') as HTMLElement;
    expect(within(mailJob).getByText('Error')).toBeTruthy();
    expect(within(mailJob).getByText('connect ECONNREFUSED [database]:5432')).toBeTruthy();
    expect(within(jobs.querySelector('[data-job="updates"]') as HTMLElement).getByText('Not run yet')).toBeTruthy();

    const how = await region('How it runs');
    expect(within(how).getAllByRole('listitem')).toHaveLength(4);
    // Nothing from the old mockup that is not true.
    const text = document.body.textContent ?? '';
    for (const wrong of ['Postgres 16', 'S3', 'Cloudflare', 'DATABASE_URL', '8:00 AM', 'MapTiler']) {
      expect(text, wrong).not.toContain(wrong);
    }
  });

  it('says what is not set up: mail off, no key, passphrase missing, plain http and the cookie warning', async () => {
    open({
      status: 200,
      body: ready({
        site: {
          publicUrl: 'http://tree.hale.example',
          publicUrlWarning: 'http',
          trustProxy: 'off',
          httpsNotSeen: false,
        },
        files: { state: 'key_missing', keyId: null, folder: '/var/lib/kinship/files' },
        backups: { ...ready().backups!, schedule: 'daily', passphrase: 'missing' },
        mail: { provider: 'off', from: null, queued: 0, failedLastWeek: 0 },
        updateCheck: { enabled: false },
      }),
    });
    const mail = await region('Email');
    expect(status('mail')).toBe('Not set up');
    expect(within(mail).queryByText('Sender (MAIL_FROM)')).toBeNull();
    expect(status('files')).toBe('Off: no file encryption key is set');
    expect(fact(await region('Photos and files'), 'Key id').textContent).toBe('No key');
    expect(status('backup-passphrase')).toBe('Missing: backups cannot run');
    expect(fact(await region('Backups'), 'Schedule').textContent).toBe('Daily at 03:00 (Europe/London)');
    expect(status('public-url')).toBe(
      'PUBLIC_URL starts with http:// on an address that is not this computer: sign-ins cross the network unencrypted. Use https:// behind your proxy.',
    );
    expect(status('update-check')).toBe('Off');
  });

  it('shows an unsafe or unknown app role as not safe, and the https warning', async () => {
    open({
      status: 200,
      body: ready({
        database: { version: null, appRoleSafe: false, appRole: 'error' },
        site: { ...ready().site, httpsNotSeen: true },
        backups: null,
      }),
    });
    await region('Database');
    expect(status('app-role')).toBe(
      'Not known: the check could not run, so KinShip treats it as not safe. See the api log.',
    );
    expect(status('https-not-seen')).toContain('this request reached KinShip as plain http');
    expect(status('backups')).toBe('Backups are not available in this api.');
    cleanup();
    vi.unstubAllGlobals();
    open({ status: 200, body: ready({ database: { version: '18.1', appRoleSafe: false, appRole: 'owner' } }) });
    await region('Database');
    expect(status('app-role')).toContain('Not safe: the role KinShip connects as owns its tables');
  });

  it('shows server text as text, never as HTML', async () => {
    const evil = '<img src=x onerror="window.__pwned=1"><b>bold</b>';
    open({
      status: 200,
      body: ready({
        site: { ...ready().site, publicUrl: evil },
        mail: { ...ready().mail, from: evil },
        jobs: [{ name: evil, lastStartedAt: '2026-11-28T09:00:00Z', lastEndedAt: null, ok: null, error: evil }],
      }),
    });
    const site = await region('Address and proxy');
    expect(fact(site, 'Address (PUBLIC_URL)').textContent).toBe(evil);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('main b')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    // A job name we have no translation for is shown as it came, as text.
    expect(within(await region('Jobs inside the api')).getAllByText(evil).length).toBeGreaterThan(0);
  });

  it('answers a 403 from the API with the "only the SuperAdmin" state', async () => {
    open({ status: 403, body: { error: 'forbidden' } });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(status('forbidden')).toBe('Only the SuperAdmin can see how KinShip is deployed.');
  });

  it('is for the SuperAdmin only: the menu item and the page', async () => {
    for (const me of [FAMILY_ADMIN, MEMBER]) {
      const fetchMock = open({ status: 403, body: { error: 'forbidden' } }, me);
      expect(await screen.findByRole('heading', { level: 1, name: 'Deployment' })).toBeTruthy();
      expect(status('forbidden')).toBe('Only the SuperAdmin can see how KinShip is deployed.');
      // The page does not even ask.
      expect(calls(fetchMock)).not.toContain('GET /api/admin/deployment');
      fireEvent.click(await screen.findByRole('button', { name: 'Account menu' }));
      expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: 'Deployment' })).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
    open({ status: 200, body: ready() });
    fireEvent.click(await screen.findByRole('button', { name: 'Account menu' }));
    const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Deployment' });
    expect(item.getAttribute('href')).toBe('/deployment');
  });
});

describe('the single sign-on card (step 56c)', () => {
  it('says on or off; on, the issuer host, the redirect URI and how discovery went, and never a secret', async () => {
    open({
      status: 200,
      body: ready({
        sso: {
          enabled: true,
          issuerHost: 'auth.hale.example',
          redirectUri: 'https://tree.hale.example/api/auth/oidc/callback',
          discovery: 'failed',
          discoveryAt: '2026-11-30T12:00:00Z',
        },
      }),
    });
    const card = await region('Single sign-on');
    expect(status('sso')).toBe('On: only the provider signs people in');
    expect(fact(card, 'Provider').textContent).toBe('auth.hale.example');
    expect(fact(card, 'Redirect URI').textContent).toBe('https://tree.hale.example/api/auth/oidc/callback');
    expect(status('sso-discovery')).toBe('Could not be reached');
  });

  it('off: one line', async () => {
    open({ status: 200, body: ready() });
    const card = await region('Single sign-on');
    expect(status('sso')).toBe('Off: people sign in with a KinShip password');
    expect(within(card).queryByText('Redirect URI')).toBeNull();
  });
});
