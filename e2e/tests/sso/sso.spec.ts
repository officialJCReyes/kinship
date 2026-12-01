// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Single sign-on, end to end (step 56c, ADR 0044), on the SSO stack (kinship-e2e-sso, its own database) with the mock provider
// at https://oidc.test in the runner. In order, on one database: the first-run wizard with SSO on (the account is made, no
// session starts, the first sign-in goes through the provider with the same email); password sign-in and Forgot password
// refused; group roles for each role and someone in no group; an unverified email refused; an existing local account linked by
// verified email; an invitation accepted through the provider; a group SuperAdmin before and after a local password and an
// authenticator; Unlink then sign in again; and 360 px on the new screens.
//
// The break glass (OIDC_ENABLED=false and a restart) stays in the API tests (oidc-break-glass.test.ts): restarting this
// stack's api with another .env would cost more time than it proves here.
//
// Sign-ins: every one here goes through the provider (POST /api/auth/oidc/start, its own limit of 30 in 15 minutes per
// address); none uses the password sign-in, and the main stack's count is unchanged. Fictional Hale family only.
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { nextCode } from '../../../scripts/totp-code.mjs';
import { PROVIDER_NAME } from '../../support/sso-provider.js';
import { SSO_BASE_URL, ssoDbExec } from '../../support/sso-stack.js';

test.describe.configure({ mode: 'serial' });

const HEADERS = { 'X-KinShip-Request': '1', Origin: SSO_BASE_URL };
const FOUNDER_PASSWORD = `e2e-sso-${Date.now().toString(36)}-founder`;
const LOCAL_PASSWORD = 'a hale break-glass password';

/** Through the provider: the sign-in page's button, the provider's page, back to KinShip. */
async function ssoSignIn(page: Page, username: string, from = '/login'): Promise<void> {
  await page.goto(from);
  await page.getByRole('button', { name: `Sign in with ${PROVIDER_NAME}` }).click();
  await expect(page.getByRole('heading', { name: `Sign in to ${PROVIDER_NAME}` })).toBeVisible();
  await page.getByLabel('Username').fill(username);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function me(
  page: Page,
): Promise<{ status: number; body: Record<string, unknown> & { user?: { role: string; email: string } } }> {
  const response = await page.request.get('/api/auth/me');
  return { status: response.status(), body: (await response.json()) as never };
}

async function signedIn(browser: Browser, username: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await ssoSignIn(page, username);
  await expect(page).toHaveURL(`${SSO_BASE_URL}/`);
  return page;
}

let founder: Page;

test('the wizard with SSO on makes the account, starts no session, and the first sign-in goes through the provider', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome to KinShip' })).toBeVisible();
  await page.getByLabel('Setup token').fill(process.env['E2E_SSO_SETUP_TOKEN'] ?? '');
  await page.getByLabel('Your name', { exact: true }).fill('Iris Hale');
  await page.getByLabel('Email').fill('iris@hale.example');
  await page.getByLabel('Password', { exact: true }).fill(FOUNDER_PASSWORD);
  await page.getByLabel('Confirm password').fill(FOUNDER_PASSWORD);
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('heading', { name: 'Name your first tree' })).toBeVisible();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('heading', { name: 'Start with you' })).toBeVisible();
  await page.getByLabel('Birth date', { exact: true }).fill('1979-02-11');
  await page.getByLabel('Gender').selectOption('female');
  await page.getByRole('button', { name: 'Next' }).click();
  for (const heading of ['Add your spouse or partner', 'Add your parents', 'Add your children']) {
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    await page.getByRole('button', { name: 'Skip this step' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Check your tree' })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Check for new versions' }).uncheck();
  await page.getByRole('button', { name: 'Create my tree' }).click();

  await expect(page.getByRole('heading', { name: 'Your tree is ready' })).toBeVisible();
  await expect(
    page.getByText(`sign in with ${PROVIDER_NAME} now, using the same email: iris@hale.example`),
  ).toBeVisible();
  // No session: setup is not a sign-in while SSO is on.
  expect((await me(page)).status).toBe(401);

  await page.getByRole('button', { name: `Sign in with ${PROVIDER_NAME}` }).click();
  await page.getByLabel('Username').fill('iris');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${SSO_BASE_URL}/`);
  expect((await me(page)).body.user).toMatchObject({ email: 'iris@hale.example', role: 'superadmin' });
  // A SuperAdmin without an authenticator: the persistent prompt, which blocks nothing.
  await expect(page.getByText(/Your break glass is not ready/)).toBeVisible();
  founder = page;
});

test('password sign-in and Forgot password are refused while SSO is on', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/login');
  await expect(page.getByRole('button', { name: `Sign in with ${PROVIDER_NAME}` })).toBeVisible();
  await expect(page.getByLabel('Password')).toHaveCount(0);
  const refused = await page.request.post('/api/auth/login', {
    data: { email: 'iris@hale.example', password: FOUNDER_PASSWORD },
    headers: HEADERS,
  });
  expect(refused.status()).toBe(403);
  expect(await refused.json()).toEqual({ error: 'local_sign_in_disabled' });
  await page.goto('/forgot');
  await expect(
    page.getByText(`Sign-in is handled by ${PROVIDER_NAME}. To change your password, change it there.`),
  ).toBeVisible();
  await expect(page.getByLabel('Email')).toHaveCount(0);
});

test('group roles: each mapped group gives its role, someone in no group gets User', async ({ browser }) => {
  for (const [username, role] of [
    ['nora', 'familyadmin'],
    ['leo', 'member'],
    ['otto', 'user'],
    ['mira', 'user'],
  ] as const) {
    const page = await signedIn(browser, username);
    expect((await me(page)).body.user?.role, username).toBe(role);
    await page.context().close();
  }
  // Admin → Users shows each with the provider in the Sign-in column and the role "Set by" it.
  await founder.goto('/admin/users');
  const row = founder.getByRole('row').filter({ hasText: 'nora@hale.example' });
  await expect(row.getByText(PROVIDER_NAME, { exact: true })).toBeVisible();
  await expect(row.getByText(`Set by ${PROVIDER_NAME}`)).toBeVisible();
});

test('an unverified email is refused, and no account is made', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  await ssoSignIn(page, 'theo');
  await expect(page).toHaveURL(/\/login\?sso_error=email_not_verified$/);
  await expect(page.getByRole('alert')).toHaveText(
    'Your provider did not confirm your email. Ask an admin for an invitation.',
  );
  expect(ssoDbExec(`select count(*) from users where email = 'theo@hale.example'`)).toBe('0');
});

test('an existing local account is linked by verified email', async ({ browser }) => {
  ssoDbExec(
    `insert into users (email, display_name, password_hash, role) values ('elena@hale.example', 'Elena Hale', '$argon2id$v=19$e2e-local-account', 'member')`,
  );
  await founder.goto('/admin/users');
  await expect(
    founder
      .getByRole('row')
      .filter({ hasText: 'elena@hale.example' })
      .getByText('Local only: cannot sign in while SSO is on'),
  ).toBeVisible();
  const page = await signedIn(browser, 'elena');
  expect((await me(page)).body.user).toMatchObject({ email: 'elena@hale.example', role: 'member' });
  await page.context().close();
});

test('an invitation is accepted through the provider, with the invited email', async ({ browser }) => {
  const made = await founder.request.post('/api/admin/invitations', {
    data: { email: 'ines@hale.example', role: 'member' },
    headers: HEADERS,
  });
  expect(made.status()).toBe(201);
  const { token } = (await made.json()) as { token: string };
  const page = await (await browser.newContext()).newPage();
  await page.goto(`/invite#${token}`);
  await page.getByRole('button', { name: `Continue with ${PROVIDER_NAME}` }).click();
  await page.getByLabel('Username').fill('ines');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${SSO_BASE_URL}/`);
  expect((await me(page)).body.user).toMatchObject({ email: 'ines@hale.example', role: 'member' });
  await page.context().close();
});

test('a group SuperAdmin is a User until a local password and an authenticator, then a SuperAdmin at once', async ({
  browser,
}) => {
  const page = await signedIn(browser, 'gwen');
  expect((await me(page)).body.user?.role).toBe('user');
  await page.goto('/settings');
  await expect(page.getByText(/Your provider makes you a SuperAdmin/)).toBeVisible();
  await expect(page.getByText('Set a local password first (in Account, above).')).toBeVisible();

  await page.getByLabel('New password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByLabel('Type the new password again').fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Save local password' }).click();
  await expect(page.getByText('Your local password is saved.')).toBeVisible();

  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  const secret = ((await page.getByTestId('totp-secret').textContent()) ?? '').replaceAll(' ', '');
  const { code } = await nextCode({ secret });
  await page.getByLabel('Code from the new app').fill(code);
  await page.getByRole('button', { name: 'Turn on two-step sign-in' }).click();
  await expect(page.getByText('Your authenticator app is set up.')).toBeVisible();
  await expect(page.getByRole('button', { name: /Download/ })).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();
  expect((await me(page)).body.user?.role).toBe('superadmin');
  await page.goto('/admin/sso');
  await expect(page.getByRole('heading', { name: 'Sign-in & SSO', level: 1 })).toBeVisible();
  await expect(page.getByText('Ready: if the provider is down', { exact: false })).toBeVisible();
  await page.context().close();
});

test('Unlink, then the next sign-in links again by verified email; the events say so', async ({ browser }) => {
  await founder.goto('/admin/users');
  await founder.getByRole('button', { name: 'Actions for Leo Hale' }).click();
  await founder.getByRole('menuitem', { name: `Unlink from ${PROVIDER_NAME}` }).click();
  const dialog = founder.getByRole('dialog', { name: `Unlink Leo Hale from ${PROVIDER_NAME}?` });
  await expect(dialog.getByText(/is signed out of KinShip now/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Unlink' }).click();
  await expect(founder.getByText(`Leo Hale is unlinked from ${PROVIDER_NAME}.`)).toBeVisible();
  await expect(
    founder.getByRole('row').filter({ hasText: 'leo@hale.example' }).getByText('Local only', { exact: false }),
  ).toBeVisible();

  const page = await signedIn(browser, 'leo');
  expect((await me(page)).body.user).toMatchObject({ email: 'leo@hale.example', role: 'member' });
  await page.context().close();

  await founder.goto('/admin/sso');
  await expect(founder.getByText('Leo Hale was unlinked from the provider by a SuperAdmin.')).toBeVisible();
  await expect(founder.getByText('Leo Hale was linked to the provider by verified email.')).toBeVisible();
});

test('Admin → Sign-in & SSO: Test discovery against the mock provider over the test CA', async () => {
  await founder.goto('/admin/sso');
  await expect(founder.getByText('https://oidc.test:', { exact: false }).first()).toBeVisible();
  await founder.getByRole('button', { name: 'Test discovery' }).click();
  await expect(founder.getByText('The issuer matches OIDC_ISSUER_URL exactly.')).toBeVisible();
  await expect(founder.getByText('Groups are advertised: the groups scope, the groups claim.')).toBeVisible();
});

test('the new screens fit 360 px, with 36 px tap targets', async () => {
  await founder.setViewportSize({ width: 360, height: 740 });
  for (const path of ['/admin/sso', '/settings', '/admin/users', '/deployment']) {
    await founder.goto(path);
    await expect(founder.getByRole('heading', { level: 1 })).toBeVisible();
    const width = await founder.evaluate(() => document.documentElement.scrollWidth);
    expect(width, path).toBeLessThanOrEqual(360);
  }
  await founder.goto('/admin/sso');
  for (const name of ['Copy', 'Test discovery']) {
    const box = await founder.getByRole('button', { name }).boundingBox();
    expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(36);
  }
  // The founder is a SuperAdmin with a local password from setup and no authenticator yet: first-time setup is offered.
  await founder.goto('/settings');
  const setUp = await founder.getByRole('button', { name: 'Set up authenticator app' }).boundingBox();
  expect(setUp?.height ?? 0).toBeGreaterThanOrEqual(36);
});
