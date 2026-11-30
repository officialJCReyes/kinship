// SPDX-License-Identifier: AGPL-3.0-or-later
//
// My settings → Two-step sign-in (step 55c, ADR 0043): a SuperAdmin sees since when the authenticator is set up and the
// recovery codes left (with a warning at 3 or fewer), makes ten new codes with a current code or a recovery code, and sets up a
// new authenticator with the password and a code (giving up keeps the current one). Nobody else sees the card, and there is
// never a way to turn it off. Results are in a role="status" element, errors in role="alert".
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MEMBER, haleRoutes } from './family.js';
import { ME, TOTP_STATUS, calls, mockApi, renderApp, signedIn } from './helpers.js';
import type { MockRoute } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const URI = `otpauth://totp/KinShip:marcus%40example.com?issuer=KinShip&secret=${SECRET}&algorithm=SHA1&digits=6&period=30`;
const NEW_CODES = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-JKLM-NP${'QRSTUVWXYZ'[i]}${'23456789AB'[i]}`);

function bodyOf(fetchMock: ReturnType<typeof mockApi>, key: string): unknown {
  const call = [...fetchMock.mock.calls]
    .reverse()
    .find(([input, init]) => `${(init?.method ?? 'GET').toUpperCase()} ${String(input)}` === key);
  return call?.[1]?.body ? JSON.parse(String(call[1].body)) : undefined;
}

async function card(routes: Record<string, MockRoute> = {}) {
  const fetchMock = mockApi({ ...signedIn, ...routes });
  renderApp('/settings');
  const heading = await screen.findByRole('heading', { level: 2, name: 'Two-step sign-in' });
  const section = heading.closest('section')!;
  // The card's own result line (the Copy buttons have a status line of their own).
  const result = () => section.querySelector('.two-step-status')!;
  expect(result().getAttribute('role')).toBe('status');
  return { fetchMock, section, view: within(section as HTMLElement), result };
}

describe('the Two-step sign-in card', () => {
  it('shows a SuperAdmin since when it is on and the codes left, and never a way to turn it off', async () => {
    const { view, result } = await card();
    expect(await view.findByText(/^On, with this authenticator since /)).toBeTruthy();
    expect(view.getByText('10 of 10 left')).toBeTruthy();
    expect(view.getByRole('button', { name: 'Make new recovery codes' })).toBeTruthy();
    expect(view.getByRole('button', { name: 'Set up a new authenticator' })).toBeTruthy();
    for (const button of view.getAllByRole('button')) {
      expect(button.textContent ?? '').not.toMatch(/turn off|disable|remove/i);
    }
    expect(view.getByText(/kinship reset-totp/)).toBeTruthy();
    expect(view.queryByText(/recovery code\(s\) left/)).toBeNull();
    // The result and error lines are there before anything happens, so a message never moves the page.
    expect(result().textContent).toBe('');
  });

  it('is hidden for anyone who is not a SuperAdmin, and never asks the api', async () => {
    const fetchMock = mockApi(haleRoutes(MEMBER));
    renderApp('/settings');
    await screen.findByRole('heading', { level: 1, name: 'My settings' });
    await screen.findByRole('heading', { level: 2, name: 'Account' });
    expect(screen.queryByRole('heading', { name: 'Two-step sign-in' })).toBeNull();
    expect(calls(fetchMock)).not.toContain('GET /api/auth/totp/status');
  });

  it('warns plainly at 3 or fewer recovery codes, and at none', async () => {
    const { view } = await card({
      '/api/auth/totp/status': { status: 200, body: { ...TOTP_STATUS, recoveryCodesLeft: 3 } },
    });
    expect(await view.findByText('Only 3 recovery code(s) left. Make new ones before you run out.')).toBeTruthy();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    const none = await card({
      '/api/auth/totp/status': { status: 200, body: { ...TOTP_STATUS, recoveryCodesLeft: 0 } },
    });
    expect(await none.view.findByText(/^No recovery codes left\./)).toBeTruthy();
  });

  it('says when a new authenticator was started and not finished', async () => {
    const { view } = await card({
      '/api/auth/totp/status': { status: 200, body: { ...TOTP_STATUS, replacementPending: true } },
    });
    expect(await view.findByText(/^A new authenticator was started but not finished\./)).toBeTruthy();
  });

  it('says so in an alert when the status cannot be loaded, and offers nothing', async () => {
    const { view } = await card({ '/api/auth/totp/status': { status: 500, body: { error: 'internal' } } });
    expect((await view.findByRole('alert')).textContent).toMatch(/^Could not load two-step sign-in\./);
    expect(view.queryByRole('button', { name: 'Make new recovery codes' })).toBeNull();
  });

  it('makes new recovery codes with a code, shows them once with Copy and Download, and refreshes the count', async () => {
    let statusCalls = 0;
    let attempts = 0;
    const { fetchMock, view, result } = await card({
      '/api/auth/totp/status': () => {
        statusCalls += 1;
        return { status: 200, body: { ...TOTP_STATUS, recoveryCodesLeft: statusCalls > 1 ? 10 : 2 } };
      },
      'POST /api/auth/totp/recovery-codes': () => {
        attempts += 1;
        return attempts === 1
          ? { status: 400, body: { error: 'invalid_code' } }
          : { status: 200, body: { recoveryCodes: NEW_CODES } };
      },
    });
    fireEvent.click(await view.findByRole('button', { name: 'Make new recovery codes' }));
    const proof = view.getByLabelText('Code from the app, or a recovery code');
    expect(view.getByRole('heading', { level: 3, name: 'Make new recovery codes' })).toBe(document.activeElement);
    fireEvent.change(proof, { target: { value: '000000' } });
    fireEvent.click(view.getByRole('button', { name: 'Make new codes' }));
    expect((await view.findByRole('alert')).textContent).toBe(
      'That code didn’t work. Use the current code from your app, or a recovery code you have not used.',
    );
    fireEvent.change(proof, { target: { value: ' 123456 ' } });
    fireEvent.click(view.getByRole('button', { name: 'Make new codes' }));
    const list = await view.findByRole('list', { name: 'Recovery codes' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(NEW_CODES);
    expect(bodyOf(fetchMock, 'POST /api/auth/totp/recovery-codes')).toEqual({ code: '123456' });
    expect(result().textContent).toBe('Ten new recovery codes made. The old ones no longer work.');
    expect(view.getByRole('button', { name: 'Copy codes' })).toBeTruthy();
    expect(view.getByRole('button', { name: 'Download (.txt)' })).toBeTruthy();
    expect(view.getByRole('heading', { level: 3, name: 'Your new recovery codes' })).toBe(document.activeElement);
    await waitFor(() => expect(view.getByText('10 of 10 left')).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'Done' }));
    expect(view.queryByRole('list', { name: 'Recovery codes' })).toBeNull();
  });

  it('says to wait when the code limit is reached', async () => {
    const { view } = await card({
      'POST /api/auth/totp/recovery-codes': { status: 429, body: { error: 'rate_limited', retryAfterSeconds: 600 } },
    });
    fireEvent.click(await view.findByRole('button', { name: 'Make new recovery codes' }));
    fireEvent.change(view.getByLabelText('Code from the app, or a recovery code'), { target: { value: '123456' } });
    fireEvent.click(view.getByRole('button', { name: 'Make new codes' }));
    expect((await view.findByRole('alert')).textContent).toMatch(/^Too many wrong codes\. Try again in 10 minute/);
  });

  it('sets up a new authenticator: password and code, the new key, then its first code and new recovery codes', async () => {
    let begin = 0;
    const { fetchMock, view, result } = await card({
      'POST /api/auth/totp/replace': () => {
        begin += 1;
        return begin === 1
          ? { status: 400, body: { error: 'invalid_current_password' } }
          : { status: 200, body: { secret: SECRET, uri: URI } };
      },
      'POST /api/auth/totp/replace/confirm': (init) =>
        (JSON.parse(String(init.body)) as { code: string }).code === '111111'
          ? { status: 400, body: { error: 'invalid_code' } }
          : { status: 200, body: { recoveryCodes: NEW_CODES, me: ME } },
    });
    fireEvent.click(await view.findByRole('button', { name: 'Set up a new authenticator' }));
    fireEvent.change(view.getByLabelText('Password'), { target: { value: 'wrong one' } });
    fireEvent.change(view.getByLabelText('Code from the app, or a recovery code'), { target: { value: '123456' } });
    fireEvent.click(view.getByRole('button', { name: 'Continue' }));
    expect(await view.findByText('The current password is not right.')).toBeTruthy();
    expect(view.getByLabelText('Password').getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(view.getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.click(view.getByRole('button', { name: 'Continue' }));
    expect(await view.findByText('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP')).toBeTruthy();
    expect(bodyOf(fetchMock, 'POST /api/auth/totp/replace')).toEqual({
      password: 'correct horse battery staple',
      code: '123456',
    });
    expect(view.getByRole('img', { name: 'QR code for your authenticator app' })).toBeTruthy();
    expect(view.getByRole('link', { name: 'Open in authenticator app' }).getAttribute('href')).toBe(URI);
    expect(view.getByText(/keeps working until you enter a code from the new one/)).toBeTruthy();

    const newCode = view.getByLabelText('Code from the new app');
    fireEvent.change(newCode, { target: { value: '111111' } });
    fireEvent.click(view.getByRole('button', { name: 'Switch to the new authenticator' }));
    expect((await view.findByRole('alert')).textContent).toMatch(/^That code didn’t work\./);
    fireEvent.change(newCode, { target: { value: '654321' } });
    fireEvent.click(view.getByRole('button', { name: 'Switch to the new authenticator' }));
    const list = await view.findByRole('list', { name: 'Recovery codes' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(10);
    expect(result().textContent).toMatch(/^Two-step sign-in now uses the new authenticator\./);
  });

  it('giving up on a new authenticator changes nothing and says so', async () => {
    const { fetchMock, view, result } = await card({
      'POST /api/auth/totp/replace': { status: 200, body: { secret: SECRET, uri: URI } },
    });
    fireEvent.click(await view.findByRole('button', { name: 'Set up a new authenticator' }));
    fireEvent.change(view.getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.change(view.getByLabelText('Code from the app, or a recovery code'), { target: { value: '123456' } });
    fireEvent.click(view.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await view.findByRole('button', { name: 'Keep the current one' }));
    expect(result().textContent).toBe('Nothing changed. Your current authenticator still works.');
    expect(view.queryByTestId('totp-secret')).toBeNull();
    expect(calls(fetchMock)).not.toContain('POST /api/auth/totp/replace/confirm');
    expect(view.getByRole('button', { name: 'Set up a new authenticator' })).toBeTruthy();
  });

  it('says when the new authenticator took too long to confirm', async () => {
    const { view } = await card({
      'POST /api/auth/totp/replace': { status: 200, body: { secret: SECRET, uri: URI } },
      'POST /api/auth/totp/replace/confirm': { status: 400, body: { error: 'enrolment_not_started' } },
    });
    fireEvent.click(await view.findByRole('button', { name: 'Set up a new authenticator' }));
    fireEvent.change(view.getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
    fireEvent.change(view.getByLabelText('Code from the app, or a recovery code'), { target: { value: '123456' } });
    fireEvent.click(view.getByRole('button', { name: 'Continue' }));
    fireEvent.change(await view.findByLabelText('Code from the new app'), { target: { value: '654321' } });
    fireEvent.click(view.getByRole('button', { name: 'Switch to the new authenticator' }));
    expect((await view.findByRole('alert')).textContent).toBe('This setup has expired. Cancel and start again.');
  });
});
