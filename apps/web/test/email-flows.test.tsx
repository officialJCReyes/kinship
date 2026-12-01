// SPDX-License-Identifier: AGPL-3.0-or-later
// Step 54b: the web side of the email flows. "Send by email" in the invite dialog, how each open link went out on the Users
// page, "Forgot password?" and its one confirmation, the /reset wording, and /secure, which must post nothing on load.
import type { AccountSummary, LinkMailState } from '@kinship/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetFragmentToken } from '../src/lib/fragment-token.js';
import { ADMIN, haleRoutes } from './family.js';
import { calls, mockApi, renderApp, signedOut } from './helpers.js';
import type { MockReply, MockRoute } from './helpers.js';

const TOKEN = 'SECURE-link-token_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const FAMILY_ADMIN = { ...ADMIN, id: 'u9', role: 'familyadmin' } as const;
const MAIL_ON: MockRoute = { status: 200, body: { resetByEmail: true } };
const MAIL_OFF: MockRoute = { status: 200, body: { resetByEmail: false } };

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  forgetFragmentToken();
  window.history.replaceState(null, '', '/');
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function bodyOf(fetchMock: ReturnType<typeof mockApi>, key: string): Record<string, unknown> | undefined {
  const call = fetchMock.mock.calls.find(
    ([input, init]) => `${(init?.method ?? 'GET').toUpperCase()} ${String(input)}` === key,
  );
  return call?.[1]?.body ? (JSON.parse(String(call[1].body)) as Record<string, unknown>) : undefined;
}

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

const marcus = account({ id: ADMIN.id, email: ADMIN.email, displayName: 'Marcus Hale', role: 'superadmin' });
const invitation = (id: string, email: string, delivery: 'shown' | 'email', mail: LinkMailState | null) =>
  account({
    id,
    kind: 'invitation',
    email,
    displayName: null,
    role: 'user',
    status: 'invited',
    invitedBy: 'Marcus Hale',
    invitation: { id, expiresAt: '2026-12-06T10:00:00Z', expired: false, canManage: true, note: null, delivery, mail },
  });

const openInvite = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Invite user' }));
  return await screen.findByRole('dialog', { name: 'Invite a user' });
};

describe('Invite user: Send by email', () => {
  it('is ticked when email is set up, says what is sent, and confirms the address with nothing to copy', async () => {
    const fetchMock = mockApi(
      haleRoutes(ADMIN, {
        'GET /api/admin/accounts': { status: 200, body: { accounts: [marcus] } },
        'GET /api/auth/options': MAIL_ON,
        'POST /api/admin/invitations': {
          status: 201,
          body: { linkId: 'l1', kind: 'invite', emailed: true, expiresAt: '2026-12-06T10:00:00Z' },
        },
      }),
    );
    renderApp('/admin/users');
    const dialog = await openInvite();
    const box = (await within(dialog).findByRole('checkbox', { name: 'Send by email' })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(dialog.textContent).toMatch(/KinShip emails the invitation to this address/);
    expect(dialog.textContent).not.toMatch(/sends no email/);
    fireEvent.change(within(dialog).getByLabelText('Email address'), { target: { value: 'Jordan@Hale.example' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send invitation' }));

    const status = await within(dialog).findByRole('status');
    expect(status.textContent).toBe('Invitation sent to jordan@hale.example.');
    expect(bodyOf(fetchMock, 'POST /api/admin/invitations')).toMatchObject({ sendEmail: true });
    expect(within(dialog).queryByLabelText('Link')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: /Invitation link for/ })).toBeNull();
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Done'));
    // The admin mail status is the SuperAdmin's; the dialog never needs it.
    expect(calls(fetchMock)).not.toContain('GET /api/admin/mail');
  });

  it('unticked: today’s show-once link', async () => {
    const fetchMock = mockApi(
      haleRoutes(ADMIN, {
        'GET /api/admin/accounts': { status: 200, body: { accounts: [marcus] } },
        'GET /api/auth/options': MAIL_ON,
        'POST /api/admin/invitations': {
          status: 201,
          body: { linkId: 'l1', kind: 'invite', token: TOKEN, expiresAt: '2026-12-06T10:00:00Z' },
        },
      }),
    );
    renderApp('/admin/users');
    const dialog = await openInvite();
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'Send by email' }));
    expect(dialog.textContent).toMatch(/shows you the link once/);
    fireEvent.change(within(dialog).getByLabelText('Email address'), { target: { value: 'jordan@hale.example' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create invitation link' }));
    const linkDialog = await screen.findByRole('dialog', { name: 'Invitation link for jordan@hale.example' });
    expect((within(linkDialog).getByLabelText('Link') as HTMLInputElement).value).toContain(`/invite#${TOKEN}`);
    expect(bodyOf(fetchMock, 'POST /api/admin/invitations')).toMatchObject({ sendEmail: false });
  });

  it('with email off there is no box, and the invitation is a link (a Family Admin reads the same public flag)', async () => {
    const fetchMock = mockApi(
      haleRoutes(FAMILY_ADMIN, {
        'GET /api/admin/accounts': { status: 200, body: { accounts: [marcus] } },
        'GET /api/auth/options': MAIL_OFF,
        'POST /api/admin/invitations': {
          status: 201,
          body: { linkId: 'l1', kind: 'invite', token: TOKEN, expiresAt: '2026-12-06T10:00:00Z' },
        },
      }),
    );
    renderApp('/admin/users');
    const dialog = await openInvite();
    await waitFor(() => expect(calls(fetchMock)).toContain('GET /api/auth/options'));
    expect(within(dialog).queryByRole('checkbox', { name: 'Send by email' })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Email address'), { target: { value: 'jordan@hale.example' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create invitation link' }));
    await screen.findByRole('dialog', { name: 'Invitation link for jordan@hale.example' });
    expect(bodyOf(fetchMock, 'POST /api/admin/invitations')).toMatchObject({ sendEmail: false });
  });
});

describe('Users: how each link went out', () => {
  const rows = [
    marcus,
    invitation('l-email', 'jordan@hale.example', 'email', 'sent'),
    invitation('l-failed', 'priya@hale.example', 'email', 'failed'),
    invitation('l-shown', 'eli@hale.example', 'shown', null),
  ];
  const rowOf = (email: string) => screen.getByText(email).closest('tr') as HTMLElement;

  it('says Sent by email or Link shown once, and the email’s state, with the reason one click away', async () => {
    mockApi(haleRoutes(ADMIN, { 'GET /api/admin/accounts': { status: 200, body: { accounts: rows } } }));
    renderApp('/admin/users');
    await screen.findByText('jordan@hale.example');
    const sent = rowOf('jordan@hale.example');
    expect(sent.querySelector('.link-delivery')?.textContent).toBe('Sent by email');
    expect(sent.querySelector('.link-mail')?.textContent).toBe('Email sent');
    const failed = rowOf('priya@hale.example');
    expect(failed.querySelector('.link-mail')?.textContent).toBe('Email failed');
    expect(within(failed).getByRole('link', { name: 'See why on Storage & email' }).getAttribute('href')).toBe(
      '/admin/storage',
    );
    const shown = rowOf('eli@hale.example');
    expect(shown.querySelector('.link-delivery')?.textContent).toBe('Link shown once');
    expect(shown.querySelector('.link-mail')).toBeNull();
    // Resend for emailed invitations only; Make a new link and Revoke for all.
    expect(
      within(sent).getByRole('button', { name: 'Send the invitation to jordan@hale.example again by email' }),
    ).toBeTruthy();
    expect(within(shown).queryByRole('button', { name: /again by email/ })).toBeNull();
    expect(within(shown).getByRole('button', { name: 'Make a new link for eli@hale.example' })).toBeTruthy();
    expect(within(shown).getByRole('button', { name: 'Revoke the link for eli@hale.example' })).toBeTruthy();
  });

  it('a Family Admin is told the SuperAdmin can see why (Storage & email is not theirs)', async () => {
    mockApi(haleRoutes(FAMILY_ADMIN, { 'GET /api/admin/accounts': { status: 200, body: { accounts: rows } } }));
    renderApp('/admin/users');
    await screen.findByText('priya@hale.example');
    const failed = rowOf('priya@hale.example');
    expect(within(failed).queryByRole('link', { name: /Storage & email/ })).toBeNull();
    expect(failed.textContent).toMatch(/The SuperAdmin can see why on Storage & email/);
  });

  it('Resend posts to /resend, shows no link, and says where it went', async () => {
    const fetchMock = mockApi(
      haleRoutes(ADMIN, {
        'GET /api/admin/accounts': { status: 200, body: { accounts: rows } },
        'POST /api/admin/links/l-email/resend': {
          status: 200,
          body: { linkId: 'l-email', kind: 'invite', emailed: true, expiresAt: '2026-12-06T10:00:00Z' },
        },
      }),
    );
    renderApp('/admin/users');
    await screen.findByText('jordan@hale.example');
    fireEvent.click(
      within(rowOf('jordan@hale.example')).getByRole('button', {
        name: 'Send the invitation to jordan@hale.example again by email',
      }),
    );
    expect(await screen.findByText(/The invitation was sent again to jordan@hale.example/)).toBeTruthy();
    expect(calls(fetchMock)).toContain('POST /api/admin/links/l-email/resend');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the sign-in page', () => {
  it('links “Forgot password?” to /forgot when a reset email can be sent', async () => {
    mockApi({ ...signedOut, 'GET /api/auth/options': MAIL_ON });
    renderApp('/login');
    const link = await screen.findByRole('link', { name: 'Forgot password?' });
    expect(link.getAttribute('href')).toBe('/forgot');
    expect(screen.queryByText(/Ask an admin for a set-password link/)).toBeNull();
  });

  it('keeps the 0.3.0 wording when it cannot, and when the options cannot be read', async () => {
    for (const options of [
      MAIL_OFF,
      { status: 500, body: { error: 'internal' } } as MockReply,
      'network-error' as const,
    ]) {
      mockApi({ ...signedOut, 'GET /api/auth/options': options });
      renderApp('/login');
      expect(await screen.findByText('Forgot your password? Ask an admin for a set-password link.')).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Forgot password?' })).toBeNull();
      cleanup();
    }
  });
});

describe('/forgot', () => {
  /** The whole page after the form is sent, as markup, with where the focus is. */
  async function afterSending(reply: MockRoute): Promise<{ html: string; focused: string; posted: unknown }> {
    const fetchMock = mockApi({ ...signedOut, 'POST /api/auth/reset-request': reply });
    renderApp('/forgot');
    fireEvent.change(await screen.findByLabelText('Email'), { target: { value: 'daniel@hale.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    // The confirmation does not wait for the server: it is there at once, whatever the server will do.
    const status = document.querySelector('.forgot-sent');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.textContent).toBe('If that address has an account, a reset link is on its way.');
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H1'));
    const result = {
      html: (document.querySelector('main') as HTMLElement).innerHTML,
      focused: document.activeElement?.outerHTML ?? '',
      posted: bodyOf(fetchMock, 'POST /api/auth/reset-request'),
    };
    // Let whatever the request does finish, then check the page did not change because of it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((document.querySelector('main') as HTMLElement).innerHTML).toBe(result.html);
    cleanup();
    return result;
  }

  it('shows one identical confirmation, with the same focus, whatever the server answered (202, 429, 500, none, never)', async () => {
    const replies: MockRoute[] = [
      { status: 202, body: { status: 'sent' } },
      { status: 429, body: { error: 'rate_limited' } },
      { status: 500, body: { error: 'internal' } },
      'network-error',
      'never',
    ];
    const results = [];
    for (const reply of replies) results.push(await afterSending(reply));
    for (const result of results) {
      expect(result.posted).toEqual({ email: 'daniel@hale.example' });
      expect(result.html).toBe(results[0]?.html);
      expect(result.focused).toBe(results[0]?.focused);
    }
  });

  it('refuses a malformed address before sending anything', async () => {
    const fetchMock = mockApi({ ...signedOut });
    renderApp('/forgot');
    fireEvent.change(await screen.findByLabelText('Email'), { target: { value: 'not an address' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(screen.getByText('Enter a valid email address.')).toBeTruthy();
    expect(calls(fetchMock)).not.toContain('POST /api/auth/reset-request');
  });
});

describe('/reset from an email', () => {
  it('says the link works once and until when (a 1-hour link)', async () => {
    mockApi({
      ...signedOut,
      'POST /api/links/lookup': {
        status: 200,
        body: { kind: 'reset', treeName: 'Hale Family', displayName: 'Daniel Hale', expiresAt: '2026-11-29T18:30:00Z' },
      },
    });
    window.history.replaceState(null, '', `/reset#${TOKEN}`);
    renderApp('/reset');
    expect(await screen.findByRole('heading', { name: 'Choose a new password' })).toBeTruthy();
    expect(document.querySelector('.link-expiry')?.textContent).toMatch(/^It works once, until .+\d.*\.$/);
    expect(document.body.textContent).not.toMatch(/An admin made this link/);
  });

  it('a “Secure my account” link opened at /reset or /invite is a link that does not work there', async () => {
    for (const path of ['/reset', '/invite']) {
      const fetchMock = mockApi({
        ...signedOut,
        'POST /api/links/lookup': {
          status: 200,
          body: {
            kind: 'secure',
            treeName: 'Hale Family',
            displayName: 'Daniel Hale',
            expiresAt: '2026-12-06T10:00:00Z',
          },
        },
      });
      window.history.replaceState(null, '', `${path}#${TOKEN}`);
      renderApp(path);
      expect(await screen.findByRole('heading', { name: 'This link does not work' })).toBeTruthy();
      expect(calls(fetchMock)).not.toContain('POST /api/links/accept');
      cleanup();
      forgetFragmentToken();
    }
  });
});

describe('/secure', () => {
  function secureRoutes(secure: MockRoute): Record<string, MockRoute> {
    return { ...signedOut, 'POST /api/links/secure': secure, 'POST /api/links/lookup': { status: 500, body: {} } };
  }

  it('posts NOTHING on load: it clears the fragment, explains and waits for the click', async () => {
    const fetchMock = mockApi(secureRoutes({ status: 200, body: { status: 'secured', emailed: true } }));
    window.history.replaceState(null, '', `/secure#${TOKEN}`);
    renderApp('/secure');
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(TOKEN);
    expect(await screen.findByRole('heading', { name: 'Secure your account' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Yes, secure my account' })).toBeTruthy();
    // Give any effect, query or timer a chance to run.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const methods = fetchMock.mock.calls.map(([, init]) => (init?.method ?? 'GET').toUpperCase());
    expect(methods.filter((method) => method !== 'GET')).toEqual([]);
    expect(calls(fetchMock).join('\n')).not.toContain(TOKEN);
  });

  it('after the click: signed out everywhere and locked, a reset link on its way, and an admin can help', async () => {
    const fetchMock = mockApi(secureRoutes({ status: 200, body: { status: 'secured', emailed: true } }));
    window.history.replaceState(null, '', `/secure#${TOKEN}`);
    renderApp('/secure');
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, secure my account' }));
    expect(await screen.findByRole('heading', { name: 'Your account is secured' })).toBeTruthy();
    expect(bodyOf(fetchMock, 'POST /api/links/secure')).toEqual({ token: TOKEN });
    expect(document.querySelector('.secure-done[role="status"]')?.textContent).toBe(
      'Your account was signed out everywhere and locked. Nobody can sign in with the old password.',
    );
    expect(document.querySelector('.secure-next')?.textContent).toMatch(/on its way to your account’s email address/);
    expect(document.body.textContent).toMatch(/an admin of your tree can make a set-password link for you/);
    expect(calls(fetchMock).filter((call) => call === 'POST /api/links/secure')).toHaveLength(1);
  });

  it('says so plainly when the email could not be sent', async () => {
    mockApi(secureRoutes({ status: 200, body: { status: 'secured', emailed: false } }));
    window.history.replaceState(null, '', `/secure#${TOKEN}`);
    renderApp('/secure');
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, secure my account' }));
    await screen.findByRole('heading', { name: 'Your account is secured' });
    expect(document.querySelector('.secure-next')?.textContent).toBe(
      'KinShip could not send the email with a new link right now.',
    );
  });

  it('a bad or used link gets the same page as /invite and /reset; no link at all asks nothing', async () => {
    mockApi(secureRoutes({ status: 404, body: { error: 'invalid_link' } }));
    window.history.replaceState(null, '', `/secure#${TOKEN}`);
    renderApp('/secure');
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, secure my account' }));
    expect(await screen.findByRole('heading', { name: 'This link does not work' })).toBeTruthy();
    cleanup();
    forgetFragmentToken();

    const fetchMock = mockApi(secureRoutes({ status: 200, body: {} }));
    window.history.replaceState(null, '', '/secure');
    renderApp('/secure');
    expect(await screen.findByRole('heading', { name: 'This link does not work' })).toBeTruthy();
    expect(calls(fetchMock).filter((call) => call.startsWith('POST'))).toEqual([]);
  });

  it('keeps the button when the server cannot be reached, and lets you try again', async () => {
    let up = false;
    mockApi(secureRoutes(() => (up ? { status: 200, body: { status: 'secured', emailed: true } } : 'network-error')));
    window.history.replaceState(null, '', `/secure#${TOKEN}`);
    renderApp('/secure');
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, secure my account' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/cannot reach|Cannot reach/i);
    up = true;
    fireEvent.click(screen.getByRole('button', { name: 'Yes, secure my account' }));
    expect(await screen.findByRole('heading', { name: 'Your account is secured' })).toBeTruthy();
  });
});
