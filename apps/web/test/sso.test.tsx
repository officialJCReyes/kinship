// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Single sign-on in the web (step 56a, ADR 0044): while GET /api/auth/options names a provider, every password form is hidden
// and the only way in is "Sign in with <provider>". The button asks the api for the provider's address with a POST (an
// invitation's token goes in the body, never a URL) and sends the browser there. A sign-in that came back without working
// says why. The first-run wizard ends on "sign in with <provider>" instead of a session.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetFragmentToken } from '../src/lib/fragment-token.js';
import { leaveFor } from '../src/lib/leave-for.js';
import { ME, calls, mockApi, renderApp, signedIn, signedOut } from './helpers.js';
import type { MockRoute } from './helpers.js';
import { create, toReview } from './setup-helpers.js';

const PROVIDER = 'Hale Sign-in';
const SSO_ON: MockRoute = { status: 200, body: { resetByEmail: false, sso: { providerName: PROVIDER } } };
const TOKEN = 'SECRET-invite-token_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const PROVIDER_URL = 'https://auth.hale.example/authorize?client_id=kinship&state=abc';

vi.mock('../src/lib/leave-for.js', () => ({ leaveFor: vi.fn() }));
const assign = vi.mocked(leaveFor);
beforeEach(() => {
  assign.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  forgetFragmentToken();
  window.history.replaceState(null, '', '/');
});

function bodyOf(fetchMock: ReturnType<typeof mockApi>, key: string): Record<string, unknown> | undefined {
  const call = fetchMock.mock.calls.find(
    ([input, init]) => `${(init?.method ?? 'GET').toUpperCase()} ${String(input)}` === key,
  );
  return call?.[1]?.body ? (JSON.parse(String(call[1].body)) as Record<string, unknown>) : undefined;
}

describe('the sign-in page while single sign-on is on', () => {
  it('shows only the provider button and a line that password sign-in is off; no password field', async () => {
    mockApi({ ...signedOut, '/api/auth/options': SSO_ON });
    renderApp('/login');
    const button = await screen.findByRole('button', { name: `Sign in with ${PROVIDER}` });
    expect(button.classList.contains('card-submit')).toBe(true);
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.queryByLabelText('Email')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Forgot password?' })).toBeNull();
    expect(
      screen
        .getByText('Signing in with a KinShip password is switched off while single sign-on is on.')
        .getAttribute('role'),
    ).toBe('status');
  });

  it('asks for the provider address with a POST (CSRF header) and sends the browser there', async () => {
    const fetchMock = mockApi({
      ...signedOut,
      '/api/auth/options': SSO_ON,
      'POST /api/auth/oidc/start': { status: 200, body: { url: PROVIDER_URL } },
    });
    renderApp('/login');
    fireEvent.click(await screen.findByRole('button', { name: `Sign in with ${PROVIDER}` }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/auth/oidc/start');
    expect((call?.[1]?.headers as Record<string, string>)['X-KinShip-Request']).toBe('1');
    expect(bodyOf(fetchMock, 'POST /api/auth/oidc/start')).toEqual({});
  });

  it('says when the provider cannot be reached, in an alert, and stays on the page', async () => {
    mockApi({
      ...signedOut,
      '/api/auth/options': SSO_ON,
      'POST /api/auth/oidc/start': { status: 503, body: { error: 'sso_unavailable' } },
    });
    renderApp('/login');
    fireEvent.click(await screen.findByRole('button', { name: `Sign in with ${PROVIDER}` }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      `${PROVIDER} cannot be reached right now. Try again later, or ask the person who runs KinShip.`,
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it('says why a sign-in that came back did not work, and ignores an unknown reason', async () => {
    mockApi({ ...signedOut, '/api/auth/options': SSO_ON });
    renderApp('/login?sso_error=email_not_verified');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Your provider did not confirm your email. Ask an admin for an invitation.',
    );
    cleanup();
    mockApi({ ...signedOut, '/api/auth/options': SSO_ON });
    renderApp('/login?sso_error=<script>');
    await screen.findByRole('button', { name: `Sign in with ${PROVIDER}` });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the password form when single sign-on is off', async () => {
    mockApi({ ...signedOut, '/api/auth/options': { status: 200, body: { resetByEmail: false, sso: null } } });
    renderApp('/login');
    expect(await screen.findByLabelText('Password')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sign in with/ })).toBeNull();
  });
});

describe('links while single sign-on is on', () => {
  const INVITE = {
    kind: 'invite',
    treeName: 'Hale Family',
    email: 'ines@hale.example',
    role: 'member',
    person: { name: 'Ines Hale' },
    note: null,
    invitedBy: 'Marcus Hale',
    expiresAt: '2026-12-07T10:00:00Z',
  };

  it('an invitation offers "Continue with <provider>", sends its token in the start BODY, and has no password field', async () => {
    window.history.replaceState(null, '', `/invite#${TOKEN}`);
    const fetchMock = mockApi({
      ...signedOut,
      '/api/auth/options': SSO_ON,
      'POST /api/links/lookup': { status: 200, body: INVITE },
      'POST /api/auth/oidc/start': { status: 200, body: { url: PROVIDER_URL } },
    });
    renderApp('/invite');
    fireEvent.click(await screen.findByRole('button', { name: `Continue with ${PROVIDER}` }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(bodyOf(fetchMock, 'POST /api/auth/oidc/start')).toEqual({ invite: TOKEN });
    // Never in a URL, and never sent to accept.
    for (const [url] of fetchMock.mock.calls) expect(String(url)).not.toContain(TOKEN);
    expect(calls(fetchMock)).not.toContain('POST /api/links/accept');
    expect(window.location.href).not.toContain(TOKEN);
  });

  it('a set-password link says sign-in is handled by the provider, with no form', async () => {
    window.history.replaceState(null, '', `/reset#${TOKEN}`);
    mockApi({
      ...signedOut,
      '/api/auth/options': SSO_ON,
      'POST /api/links/lookup': {
        status: 200,
        body: { kind: 'reset', treeName: 'Hale Family', displayName: 'Daniel Hale', expiresAt: '2026-12-01T10:00:00Z' },
      },
    });
    renderApp('/reset');
    expect(
      (
        await screen.findByText(
          `Sign-in is handled by ${PROVIDER}. This link cannot set a KinShip password while single sign-on is on.`,
        )
      ).getAttribute('role'),
    ).toBe('status');
    expect(screen.queryByLabelText('New password')).toBeNull();
    expect(screen.queryByRole('button', { name: /Save my new password/ })).toBeNull();
  });

  it('"Forgot password?" says the provider handles passwords, with no form', async () => {
    mockApi({ ...signedOut, '/api/auth/options': SSO_ON });
    renderApp('/forgot');
    expect(
      (
        await screen.findByText(`Sign-in is handled by ${PROVIDER}. To change your password, change it there.`)
      ).getAttribute('role'),
    ).toBe('status');
    expect(screen.queryByLabelText('Email')).toBeNull();
  });
});

describe('My settings while single sign-on is on', () => {
  it('hides the Change password form and says the provider handles the password', async () => {
    mockApi({ ...signedIn, '/api/auth/me': { status: 200, body: ME }, '/api/auth/options': SSO_ON });
    renderApp('/settings');
    expect(await screen.findByText(`Your sign-in is handled by ${PROVIDER}. Change your password there.`)).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'Change password' })).toBeNull();
  });
});

describe('the first-run wizard while single sign-on is on', () => {
  it('ends on "sign in with <provider>", with the email and the break glass, and no session', async () => {
    let done = false;
    const fetchMock = await toReview({
      'POST /api/setup': () => {
        done = true;
        return { status: 201, body: { signIn: 'sso', providerName: PROVIDER, email: 'alice@example.com' } };
      },
      '/api/setup/status': () => ({ status: 200, body: { needsSetup: !done } }),
      '/api/auth/options': SSO_ON,
      'POST /api/auth/oidc/start': { status: 200, body: { url: PROVIDER_URL } },
    });
    create();
    expect(await screen.findByRole('heading', { name: 'Your tree is ready' })).toBeTruthy();
    expect(
      screen
        .getByText(
          `Your account and your tree are made. Single sign-on is on, so sign in with ${PROVIDER} now, using the same email: alice@example.com.`,
        )
        .getAttribute('role'),
    ).toBe('status');
    expect(screen.getByText(/set OIDC_ENABLED=false in \.env, restart KinShip/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Sign in with ${PROVIDER}` }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(PROVIDER_URL));
    // Nothing after setup tried to act as a signed-in account.
    expect(calls(fetchMock).filter((c) => !c.startsWith('GET ') && c !== 'POST /api/setup/check')).toEqual([
      'POST /api/setup',
      'POST /api/auth/oidc/start',
    ]);
  });
});
