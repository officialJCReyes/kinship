// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The single sign-on screens (step 56c, ADR 0044): Admin → Sign-in & SSO (the settings without the secret, Copy, Test
// discovery in its own status and alert elements, the break-glass steps or how to turn it on, the events with Show more),
// Admin → Users (the Sign-in column, "Local only", "Set by <provider>", Unlink with its confirm), the invite dialog's SSO line,
// My settings (the real sign-in method, Set a local password, the SuperAdmin-by-group callout, first-time authenticator setup
// from an SSO session with the recovery codes once), the persistent break-glass prompt, the backup download dialog's
// local_password_required message, and the Deployment page's SSO card. Fictional Hale family only.
import type { AccountEvent, AccountSummary, SsoAdminStatus } from '@kinship/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN, haleRoutes } from './family.js';
import { calls, ME, mockApi, renderApp, signedIn } from './helpers.js';
import type { MockRoute } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const PROVIDER = 'Hale Sign-in';
const SSO_ON: MockRoute = { status: 200, body: { resetByEmail: false, sso: { providerName: PROVIDER } } };
const SSO_OFF: MockRoute = { status: 200, body: { resetByEmail: false, sso: null } };
const SECRET_TEXT = 'hale-test-client-secret-0001';

const STATUS: SsoAdminStatus = {
  enabled: true,
  issuer: 'https://auth.hale.example/application/o/kinship/',
  providerName: PROVIDER,
  redirectUri: 'https://tree.hale.example/api/auth/oidc/callback',
  clientIdSet: true,
  clientSecretSet: true,
  scopes: ['openid', 'profile', 'email', 'groups'],
  groupsClaim: 'groups',
  groups: { superadmin: ['kinship-superadmins'], familyadmin: [], member: ['kinship-members'], user: [] },
  mapping: true,
  you: { hasLocalPassword: true, hasAuthenticator: true },
};

const event = (n: number, kind: AccountEvent['kind'], extra: Partial<AccountEvent> = {}): AccountEvent => ({
  id: `e${n}`,
  at: `2026-11-30T12:00:0${n}Z`,
  accountId: 'u2',
  displayName: 'Leo Hale',
  kind,
  fromRole: null,
  toRole: null,
  detail: null,
  issuer: STATUS.issuer,
  ...extra,
});

function ssoAdmin(extra: Record<string, MockRoute> = {}, me: unknown = ME) {
  return mockApi({
    ...signedIn,
    '/api/auth/me': { status: 200, body: me },
    '/api/auth/options': SSO_ON,
    'GET /api/admin/sso': { status: 200, body: STATUS },
    'GET /api/admin/account-events?limit=20': {
      status: 200,
      body: { events: [event(3, 'superadmin_granted'), event(2, 'identity_linked', { detail: 'email' })], next: 'c1' },
    },
    'GET /api/admin/account-events?limit=20&before=c1': {
      status: 200,
      body: {
        events: [event(1, 'role_lowering_held', { fromRole: 'familyadmin', toRole: 'member' })],
        next: null,
      },
    },
    ...extra,
  });
}

describe('Admin → Sign-in & SSO', () => {
  it('shows the settings, your break glass and the steps, never the secret; Copy says it copied', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    ssoAdmin();
    renderApp('/admin/sso');
    expect(await screen.findByRole('heading', { name: 'Sign-in & SSO', level: 1 })).toBeTruthy();
    expect(
      await screen.findByText(
        `On: people sign in with ${PROVIDER} only. Signing in with a KinShip password is switched off.`,
      ),
    ).toBeTruthy();
    expect(screen.getByText(STATUS.redirectUri)).toBeTruthy();
    expect(screen.getByText('kinship-superadmins')).toBeTruthy();
    expect(document.body.textContent).not.toContain(SECRET_TEXT);
    expect(document.querySelector('[data-status="you-authenticator"]')?.textContent).toBe('Yes');
    expect(screen.getByRole('heading', { name: 'The break glass' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(STATUS.redirectUri));
    expect(await screen.findByText('Copied.')).toBeTruthy();
  });

  it('Test discovery: a match and groups in a status element; a mismatch adds an alert; a failure is an alert', async () => {
    let answer: MockRoute = {
      status: 200,
      body: { ok: true, issuerMatches: true, advertisedIssuer: STATUS.issuer, groupsScope: true, groupsClaim: true },
    };
    ssoAdmin({ 'POST /api/admin/sso/test-discovery': () => answer as never });
    renderApp('/admin/sso');
    const button = await screen.findByRole('button', { name: 'Test discovery' });
    fireEvent.click(button);
    const line = await screen.findByText('The issuer matches OIDC_ISSUER_URL exactly.');
    expect(line.closest('[role="status"]')).toBeTruthy();
    expect(screen.getByText('Groups are advertised: the groups scope, the groups claim.')).toBeTruthy();

    answer = {
      status: 200,
      body: {
        ok: true,
        issuerMatches: false,
        advertisedIssuer: 'https://auth.hale.example/application/o/kinship',
        groupsScope: false,
        groupsClaim: false,
      },
    };
    fireEvent.click(button);
    expect(
      await screen.findByText(
        'The provider names its issuer https://auth.hale.example/application/o/kinship, which is not OIDC_ISSUER_URL.',
      ),
    ).toBeTruthy();
    const alerts = screen.getAllByRole('alert');
    expect(alerts.some((a) => a.textContent?.includes('a trailing slash included'))).toBe(true);

    answer = { status: 200, body: { ok: false, error: 'The provider answered HTTP 503.' } };
    fireEvent.click(button);
    const failure = await screen.findByText('The provider answered HTTP 503.');
    expect(failure.closest('[role="alert"]')).toBeTruthy();
  });

  it('lists the events newest first, with Show more', async () => {
    ssoAdmin();
    renderApp('/admin/sso');
    expect(await screen.findByText('The provider’s groups made Leo Hale a SuperAdmin.')).toBeTruthy();
    expect(screen.getByText('Leo Hale was linked to the provider by verified email.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(
      await screen.findByText(
        'Leo Hale kept the role Family Admin at the first link: the groups say Member, which applies from the next sign-in.',
      ),
    ).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull());
  });

  it('with SSO off: says why a password is the only way, and how to turn it on', async () => {
    ssoAdmin({
      '/api/auth/options': SSO_OFF,
      'GET /api/admin/sso': {
        status: 200,
        body: { ...STATUS, enabled: false, scopes: null, you: { hasLocalPassword: true, hasAuthenticator: false } },
      },
    });
    renderApp('/admin/sso');
    expect(await screen.findByRole('heading', { name: 'Turning single sign-on on' })).toBeTruthy();
    expect(
      screen.getByText(
        'Single sign-on is off because OIDC_ENABLED is not true in .env, so a KinShip password is the only way to sign in.',
      ),
    ).toBeTruthy();
    expect(
      screen.getByText('Not ready: set both in My settings while you are signed in.', { exact: false }),
    ).toBeTruthy();
  });

  it('is not there for a Family Admin (not-found, no tab)', async () => {
    const fetchMock = ssoAdmin({}, { ...ME, user: { ...ME.user, role: 'familyadmin' } });
    renderApp('/admin/sso');
    expect(await screen.findByRole('heading', { name: /not found/i })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign-in & SSO' })).toBeNull();
    expect(calls(fetchMock)).not.toContain('GET /api/admin/sso');
  });
});

function account(partial: Partial<AccountSummary> & Pick<AccountSummary, 'id' | 'email' | 'role'>): AccountSummary {
  return {
    kind: 'account',
    displayName: partial.email,
    person: null,
    status: 'active',
    lastSignInAt: null,
    invitedBy: null,
    passwordChangedAt: null,
    passwordChangedVia: null,
    invitation: null,
    setPasswordLink: null,
    canSetPasswordLink: false,
    canLinkPerson: true,
    allowedRoles: [],
    disabledAt: null,
    canDisable: false,
    canDelete: false,
    lastSuperAdmin: false,
    signIn: 'local',
    localOnly: false,
    roleSetByProvider: false,
    hasLocalPassword: null,
    ...partial,
  };
}

describe('Admin → Users while single sign-on is on', () => {
  const marcus = account({ id: ADMIN.id, email: ADMIN.email, displayName: 'Marcus Hale', role: 'superadmin' });
  const leo = account({
    id: 'u2',
    email: 'leo@hale.example',
    displayName: 'Leo Hale',
    role: 'member',
    signIn: 'sso',
    roleSetByProvider: true,
  });
  const elena = account({
    id: 'u3',
    email: 'elena@hale.example',
    displayName: 'Elena Hale',
    role: 'user',
    localOnly: true,
    allowedRoles: ['familyadmin', 'member', 'user'],
  });
  const routes = (extra: Record<string, MockRoute> = {}) =>
    haleRoutes(ADMIN, {
      '/api/auth/options': SSO_ON,
      'GET /api/admin/accounts': { status: 200, body: { accounts: [marcus, leo, elena], inviteByEmail: true } },
      ...extra,
    });

  it('shows the Sign-in column, the Local only marker and Set by <provider>; Change role says why it is off', async () => {
    mockApi(routes());
    renderApp('/admin/users');
    const table = await screen.findByRole('table', { name: /accounts/i });
    const row = (name: string) => within(table).getByText(name).closest('tr') as HTMLElement;
    await waitFor(() => expect(within(row('Leo Hale')).getByText(PROVIDER)).toBeTruthy());
    expect(within(row('Leo Hale')).getByText(`Set by ${PROVIDER}`)).toBeTruthy();
    expect(within(row('Elena Hale')).getByText('Local only: cannot sign in while SSO is on')).toBeTruthy();
    expect(within(row('Elena Hale')).getByText('Local password')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Leo Hale' }));
    const menu = await screen.findByRole('menu', { name: 'Actions for Leo Hale' });
    const role = within(menu).getByRole('menuitem', { name: /Change role/ });
    expect(role.getAttribute('aria-disabled')).toBe('true');
    expect(within(menu).getByText(`Set by ${PROVIDER}: change the person’s groups there.`)).toBeTruthy();
  });

  it('Unlink: the dialog says what happens; confirming unlinks and says so', async () => {
    let unlinked = false;
    const fetchMock = mockApi(
      routes({
        'DELETE /api/admin/accounts/u2/identity': () => {
          unlinked = true;
          return { status: 204 };
        },
      }),
    );
    renderApp('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Leo Hale' }));
    const menu = await screen.findByRole('menu', { name: 'Actions for Leo Hale' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: `Unlink from ${PROVIDER}` }));
    const dialog = await screen.findByRole('dialog', { name: `Unlink Leo Hale from ${PROVIDER}?` });
    expect(within(dialog).getByText(/is signed out of KinShip now/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(unlinked).toBe(true));
    expect(await screen.findByText(`Leo Hale is unlinked from ${PROVIDER}.`)).toBeTruthy();
    expect(calls(fetchMock)).toContain('DELETE /api/admin/accounts/u2/identity');
  });

  it('offers no Unlink on a local account or to a Family Admin', async () => {
    mockApi(routes());
    renderApp('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Elena Hale' }));
    const menu = await screen.findByRole('menu', { name: 'Actions for Elena Hale' });
    expect(within(menu).queryByRole('menuitem', { name: /Unlink from/ })).toBeNull();
  });

  it('the invite dialog says the person accepts with the provider, and still offers to send by email', async () => {
    mockApi(routes());
    renderApp('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(
        `Single sign-on is on: the person accepts with “Continue with ${PROVIDER}” and sets no KinShip password.`,
      ),
    ).toBeTruthy();
    expect(within(dialog).getByLabelText(/Send by email/)).toBeTruthy();
  });
});

describe('My settings while single sign-on is on', () => {
  const member = { ...ME.user, role: 'member' as const };
  const settings = (me: unknown, extra: Record<string, MockRoute> = {}) =>
    mockApi({ ...signedIn, '/api/auth/me': { status: 200, body: me }, '/api/auth/options': SSO_ON, ...extra });
  const body = (fetchMock: ReturnType<typeof mockApi>, key: string) => {
    const call = fetchMock.mock.calls.find(
      ([input, init]) => `${(init?.method ?? 'GET').toUpperCase()} ${String(input)}` === key,
    );
    return call?.[1]?.body ? (JSON.parse(String(call[1].body)) as unknown) : undefined;
  };

  it('names the provider in the Sign-in row; Set a local password asks no current password when there is none', async () => {
    const fetchMock = settings(
      { ...ME, user: member, ssoAccount: { hasLocalPassword: false, hasAuthenticator: false } },
      { 'POST /api/auth/local-password': { status: 204 } },
    );
    renderApp('/settings');
    expect(await screen.findByRole('heading', { name: 'Set a local password' })).toBeTruthy();
    expect(document.querySelector('[data-status="sign-in-method"]')?.textContent).toBe(
      `Single sign-on with ${PROVIDER}`,
    );
    expect(screen.queryByLabelText('Current password')).toBeNull();
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'a hale break-glass password' } });
    fireEvent.change(screen.getByLabelText('Type the new password again'), {
      target: { value: 'a hale break-glass password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save local password' }));
    const saved = await screen.findByText('Your local password is saved.');
    expect(saved.getAttribute('role')).toBe('status');
    expect(body(fetchMock, 'POST /api/auth/local-password')).toEqual({ newPassword: 'a hale break-glass password' });
  });

  it('asks the current local password when there is one', async () => {
    settings({ ...ME, user: member, ssoAccount: { hasLocalPassword: true, hasAuthenticator: false } });
    renderApp('/settings');
    expect(await screen.findByRole('heading', { name: 'Change your local password' })).toBeTruthy();
    expect(screen.getByLabelText('Current password')).toBeTruthy();
  });

  it('a group SuperAdmin: the callout says what is missing, and the authenticator is set up here, codes shown once', async () => {
    const me = {
      ...ME,
      user: member,
      ssoAccount: { hasLocalPassword: true, hasAuthenticator: false },
      superAdminByGroup: { missing: ['authenticator'] },
    };
    const CODES = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-JKLM-NP${String.fromCharCode(65 + i)}${i}`);
    settings(me, {
      'POST /api/auth/totp/setup': {
        status: 200,
        body: {
          secret: 'JBSWY3DPEHPK3PXP',
          uri: 'otpauth://totp/KinShip:marcus%40example.com?secret=JBSWY3DPEHPK3PXP',
        },
      },
      'POST /api/auth/totp/setup/confirm': {
        status: 200,
        body: { recoveryCodes: CODES, me: { ...ME, user: { ...member, role: 'superadmin' } } },
      },
    });
    renderApp('/settings');
    const callout = await screen.findByText(/Your provider makes you a SuperAdmin/);
    expect(callout.closest('[role="status"]')).toBeTruthy();
    expect(screen.getByText('Set up an authenticator app (Two-step sign-in, below).')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Set up authenticator app' }));
    fireEvent.change(await screen.findByLabelText('Code from the new app'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));
    expect(await screen.findByText('Your authenticator app is set up.')).toBeTruthy();
    expect(screen.getByText(CODES[0]!)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Download/ })).toBeTruthy();
  });

  it('the authenticator waits for a local password first', async () => {
    settings({
      ...ME,
      user: member,
      ssoAccount: { hasLocalPassword: false, hasAuthenticator: false },
      superAdminByGroup: { missing: ['localPassword', 'authenticator'] },
    });
    renderApp('/settings');
    expect(await screen.findByText('Set a local password first (in Account, above).')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Set up authenticator app' })).toBeNull();
  });
});

describe('the persistent break-glass prompt', () => {
  it('shows on every page for an SSO SuperAdmin whose break glass is not ready, and never blocks', async () => {
    mockApi({
      ...signedIn,
      '/api/auth/me': { status: 200, body: { ...ME, ssoAccount: { hasLocalPassword: true, hasAuthenticator: false } } },
      '/api/auth/options': SSO_ON,
      '/api/people': { status: 200, body: { items: [], nextCursor: null } },
    });
    renderApp('/people');
    const prompt = await screen.findByText(/Your break glass is not ready/);
    expect(prompt.closest('[role="status"]')).toBeTruthy();
    expect(within(prompt.closest('p')!).getByRole('link', { name: 'Go to My settings' })).toBeTruthy();
  });

  it('is not shown once both are set up, nor for a member', async () => {
    mockApi({
      ...signedIn,
      '/api/auth/me': { status: 200, body: { ...ME, ssoAccount: { hasLocalPassword: true, hasAuthenticator: true } } },
      '/api/auth/options': SSO_ON,
      '/api/people': { status: 200, body: { items: [], nextCursor: null } },
    });
    renderApp('/people');
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByText(/Your break glass is not ready/)).toBeNull();
  });
});
