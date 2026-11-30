// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two-step sign-in in the web app (step 55, ADR 0043): the code step after a SuperAdmin's password (6 digits, or a recovery
// code), the enrolment page (our own SVG QR code that decodes to the otpauth:// address, the key in groups of four, copy, the
// app link, the first code, the recovery codes shown once with copy and a downloaded .txt), a set-password link and the end
// of the first-run wizard landing there, and the Users page line for SuperAdmins without it.
import { fireEvent, screen, waitFor } from '@testing-library/react';
import jsQR from 'jsqr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { qrMatrix } from '../src/components/QrCode.js';
import { recoveryFileText } from '../src/pages/EnrolPage.js';
import { ME, mockApi, renderApp, signedOut } from './helpers.js';
import type { MockRoute } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const URI = `otpauth://totp/KinShip:marcus%40hale.example?issuer=KinShip&secret=${SECRET}&algorithm=SHA1&digits=6&period=30`;
const CODES = [
  'ABCD-EFGH-JKLM-NPQR',
  'BCDE-FGHJ-KLMN-PQRS',
  'CDEF-GHJK-LMNP-QRST',
  'DEFG-HJKL-MNPQ-RSTU',
  'EFGH-JKLM-NPQR-STUV',
  'FGHJ-KLMN-PQRS-TUVW',
  'GHJK-LMNP-QRST-UVWX',
  'HJKL-MNPQ-RSTU-VWXY',
  'JKLM-NPQR-STUV-WXYZ',
  'KLMN-PQRS-TUVW-XYZ2',
];

/** The api's answers for a SuperAdmin who is half-signed-in in `stage` and finishes it. */
function twoStep(stage: 'totp' | 'enrol', extra: Record<string, MockRoute> = {}): Record<string, MockRoute> {
  const state = { stage: null as 'totp' | 'enrol' | null, signedIn: false };
  return {
    ...signedOut,
    '/api/auth/me': () =>
      state.signedIn
        ? { status: 200, body: ME }
        : state.stage
          ? { status: 401, body: { error: state.stage === 'totp' ? 'totp_required' : 'enrolment_required' } }
          : { status: 401, body: { error: 'unauthenticated' } },
    'POST /api/auth/login': () => {
      state.stage = stage;
      return { status: 200, body: { next: stage } };
    },
    'POST /api/auth/totp': (init) => {
      const { code } = JSON.parse(String(init?.body)) as { code: string };
      if (code === '123456') {
        state.signedIn = true;
        return { status: 200, body: ME };
      }
      if (code === CODES[0]) {
        state.signedIn = true;
        return { status: 200, body: { ...ME, recoveryCodesLeft: 9 } };
      }
      if (code === '999999') return { status: 429, body: { error: 'rate_limited', retryAfterSeconds: 600 } };
      if (code === '000001') {
        state.stage = null;
        return { status: 401, body: { error: 'unauthenticated' } };
      }
      return { status: 400, body: { error: 'invalid_code' } };
    },
    'POST /api/auth/totp/enrol': () => ({ status: 200, body: { secret: SECRET, uri: URI } }),
    'POST /api/auth/totp/enrol/confirm': (init) => {
      const { code } = JSON.parse(String(init?.body)) as { code: string };
      if (code !== '654321') return { status: 400, body: { error: 'invalid_code' } };
      state.signedIn = true;
      return { status: 200, body: { recoveryCodes: CODES, me: ME } };
    },
    ...extra,
  };
}

async function password() {
  await screen.findByRole('heading', { name: 'Sign in' });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'marcus@hale.example' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery staple' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('the code step after the password', () => {
  it('asks for the 6-digit code, says when it is wrong, and signs in with the right one', async () => {
    mockApi(twoStep('totp'));
    renderApp('/login');
    await password();
    await screen.findByRole('heading', { name: 'Two-step sign-in' });
    const field = screen.getByLabelText('Code');
    expect(field.getAttribute('autocomplete')).toBe('one-time-code');
    expect(field.getAttribute('inputmode')).toBe('numeric');
    fireEvent.change(field, { target: { value: '111111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'That code didn’t work. Check the time on your phone, or wait for the next code.',
    );
    fireEvent.change(field, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByRole('heading', { name: 'Welcome, Marcus Hale' })).toBeTruthy();
  });

  it('takes a recovery code instead, and says how many are left', async () => {
    mockApi(twoStep('totp'));
    renderApp('/login');
    await password();
    await screen.findByRole('heading', { name: 'Two-step sign-in' });
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }));
    expect(screen.queryByLabelText('Code')).toBeNull();
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'That recovery code didn’t work. It may have been used already.',
    );
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: CODES[0] } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByRole('heading', { name: 'Welcome, Marcus Hale' })).toBeTruthy();
    expect(await screen.findByText('You signed in with a recovery code. 9 left.')).toBeTruthy();
  });

  it('says when there were too many wrong codes, and goes back to the password when the step expired', async () => {
    mockApi(twoStep('totp'));
    renderApp('/login');
    await password();
    await screen.findByRole('heading', { name: 'Two-step sign-in' });
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: '999999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Too many wrong codes\. Try again in 10 minute\(s\)\..*kinship reset-totp/,
    );
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: '000001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(screen.getByRole('alert').textContent).toBe('That took too long. Sign in again.');
  });

  it('a reload during the code step comes back to it', async () => {
    mockApi({ ...twoStep('totp'), '/api/auth/me': { status: 401, body: { error: 'totp_required' } } });
    renderApp('/');
    expect(await screen.findByRole('heading', { name: 'Two-step sign-in' })).toBeTruthy();
  });
});

describe('the enrolment page', () => {
  async function toEnrol() {
    const fetchMock = mockApi(twoStep('enrol'));
    renderApp('/login');
    await password();
    await screen.findByRole('heading', { name: 'Set up two-step sign-in' });
    return fetchMock;
  }

  it('shows a QR code of our own that decodes to the otpauth address, the key in groups, copy and the app link', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const fetchMock = await toEnrol();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/auth/totp/enrol')).toHaveLength(1);
    const qr = screen.getByRole('img', { name: 'QR code for your authenticator app' });
    expect(qr.tagName.toLowerCase()).toBe('svg');
    expect(qr.querySelector('image, foreignObject')).toBeNull();
    expect(screen.getByTestId('totp-secret').textContent).toBe('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP');
    fireEvent.click(screen.getByRole('button', { name: 'Copy key' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SECRET));
    expect(await screen.findByText('Copied.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in authenticator app' }).getAttribute('href')).toBe(URI);
  });

  it('turns it on with the first code, then shows the recovery codes once, with copy and download, until Continue', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const created: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      created.push(blob as Blob);
      return 'blob:codes';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await toEnrol();
    const field = screen.getByLabelText('Code from the app');
    expect(field.getAttribute('autocomplete')).toBe('one-time-code');
    fireEvent.change(field, { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/That code didn’t work/);
    fireEvent.change(field, { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));
    await screen.findByRole('heading', { name: 'Save your recovery codes' });
    const list = screen.getByRole('list', { name: 'Recovery codes' });
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual(CODES);
    fireEvent.click(screen.getByRole('button', { name: 'Copy codes' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CODES.join('\n')));
    fireEvent.click(screen.getByRole('button', { name: 'Download (.txt)' }));
    expect(clicked).toHaveBeenCalled();
    const text = await created[0]!.text();
    expect(text).toBe(recoveryFileText(ME.user.email, window.location.origin, CODES));
    expect(text).toContain('KinShip recovery codes');
    expect(text).toContain(`Site: ${window.location.origin}`);
    expect(text).toContain('Each code works once.');
    // Continue only once they are saved.
    const next = screen.getByRole('button', { name: 'Continue' });
    expect((next as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('I have saved my recovery codes'));
    fireEvent.click(next);
    expect(await screen.findByRole('heading', { name: 'Welcome, Marcus Hale' })).toBeTruthy();
  });

  it('a signed-out visit goes to sign in', async () => {
    mockApi(signedOut);
    renderApp('/enrol');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });
});

describe('every path to a SuperAdmin session ends at its step', () => {
  it('a set-password link for a SuperAdmin goes to enrolment', async () => {
    window.history.replaceState(null, '', '/reset#a-reset-token');
    let accepted = false;
    mockApi(
      twoStep('enrol', {
        'POST /api/links/lookup': {
          status: 200,
          body: {
            kind: 'reset',
            treeName: 'Hale Family',
            displayName: 'Marcus Hale',
            expiresAt: '2026-11-30T12:00:00Z',
          },
        },
        'POST /api/links/accept': () => {
          accepted = true;
          return { status: 201, body: { next: 'enrol' } };
        },
        // As the real cookie would make it: half-signed-in after the link.
        '/api/auth/me': () =>
          accepted
            ? { status: 401, body: { error: 'enrolment_required' } }
            : { status: 401, body: { error: 'unauthenticated' } },
      }),
    );
    renderApp('/reset');
    await screen.findByRole('heading', { name: 'Choose a new password' });
    fireEvent.change(screen.getByLabelText('Choose a password'), { target: { value: 'a brand new password' } });
    fireEvent.change(screen.getByLabelText('Type the password again'), { target: { value: 'a brand new password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save my new password' }));
    expect(await screen.findByRole('heading', { name: 'Set up two-step sign-in' })).toBeTruthy();
    window.history.replaceState(null, '', '/');
  });
});

describe('the QR code', () => {
  it('decodes to exactly the text it was made from', () => {
    for (const text of [URI, 'otpauth://totp/KinShip:a?secret=JBSWY3DPEHPK3PXP&issuer=KinShip']) {
      const matrix = qrMatrix(text);
      const scale = 4;
      const n = matrix.length * scale;
      const pixels = new Uint8ClampedArray(n * n * 4);
      for (let y = 0; y < n; y += 1) {
        for (let x = 0; x < n; x += 1) {
          const dark = matrix[Math.floor(y / scale)]![Math.floor(x / scale)]!;
          const i = (y * n + x) * 4;
          pixels[i] = pixels[i + 1] = pixels[i + 2] = dark ? 0 : 255;
          pixels[i + 3] = 255;
        }
      }
      expect(jsQR(pixels, n, n)?.data).toBe(text);
    }
  });
});

describe('Admin → Users', () => {
  it('names the SuperAdmins without two-step sign-in', async () => {
    mockApi({
      '/api/setup/status': { status: 200, body: { needsSetup: false } },
      '/api/auth/me': { status: 200, body: ME },
      '/api/admin/accounts': {
        status: 200,
        body: { accounts: [], superAdminsWithoutTwoStep: ['Ines Hale', 'Marcus Hale'] },
      },
    });
    renderApp('/admin/users');
    expect(
      (await screen.findByText(/SuperAdmins without two-step sign-in: 2 \(Ines Hale, Marcus Hale\)/)).textContent,
    ).toMatch(/should sign in and set it up now/);
  });
});

describe('the first-run wizard', () => {
  it('ends on the enrolment page (the first account is a SuperAdmin), and then opens the tree', async () => {
    const { toReview, create, installRoutes } = await import('./setup-helpers.js');
    let stage: 'enrol' | 'full' | null = null;
    const routes = installRoutes();
    const fetchMock = await toReview({
      'POST /api/setup': (init: RequestInit) => {
        routes['POST /api/setup'](init);
        stage = 'enrol';
        return { status: 201, body: { next: 'enrol' } };
      },
      '/api/setup/status': () => ({ status: 200, body: { needsSetup: stage === null } }),
      '/api/auth/me': () =>
        stage === 'full'
          ? routes['/api/auth/me']()
          : stage === 'enrol'
            ? { status: 401, body: { error: 'enrolment_required' } }
            : { status: 401, body: {} },
      'POST /api/auth/totp/enrol': () => ({ status: 200, body: { secret: SECRET, uri: URI } }),
      'POST /api/auth/totp/enrol/confirm': () => {
        stage = 'full';
        return { status: 200, body: { recoveryCodes: CODES, me: routes['/api/auth/me']().body } };
      },
    });
    create();
    await screen.findByRole('heading', { name: 'Set up two-step sign-in' });
    fireEvent.change(screen.getByLabelText('Code from the app'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));
    await screen.findByRole('heading', { name: 'Save your recovery codes' });
    fireEvent.click(screen.getByLabelText('I have saved my recovery codes'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/tree/p-marcus'))).toBe(true),
    );
  });
});
