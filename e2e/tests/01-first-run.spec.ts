// SPDX-License-Identifier: AGPL-3.0-or-later
// Journey 1: a fresh install and the seven-step wizard. The first two tests only look at the wizard (so they do not use
// up the one-time token); the third finishes setup with the Hale family (Marcus, Priya, Daniel and Elena, Leo); the rest
// run on the installed stack. The run with everything skipped lives in the API and web tests (one stack allows one setup).
import { createAccount } from '../support/accounts.js';
import { ADMIN, password, uniq } from '../support/data.js';
import { expect, test } from '../support/fixtures.js';
import { dbExec } from '../support/stack.js';
import { codeFor, rememberRecoveryCodes, rememberSecret, takeRecoveryCode } from '../support/totp.js';

test.describe.configure({ mode: 'serial' });

async function fillAccount(page: import('@playwright/test').Page) {
  await page.goto('/');
  // A fresh install sends everyone to the setup page.
  await expect(page.getByRole('heading', { name: 'Welcome to KinShip' })).toBeVisible();
  await expect(page.getByText('Step 1 of 7 · Account')).toBeVisible();
  await page.getByLabel('Setup token').fill(process.env['E2E_SETUP_TOKEN'] ?? '');
  await page.getByLabel('Your name', { exact: true }).fill(ADMIN.displayName);
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password', { exact: true }).fill(password());
  await page.getByLabel('Confirm password').fill(password());
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('heading', { name: 'Name your first tree' })).toBeVisible();
  await expect(page.getByLabel('Tree name')).toHaveValue('Hale Family');
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('heading', { name: 'Start with you' })).toBeVisible();
}

test('setup checks each step before it moves on, and asks for both of your names', async ({ page }) => {
  await fillAccount(page);
  // The names are prefilled from the account name; both are required.
  await expect(page.getByLabel('Given (and middle) name')).toHaveValue('Marcus');
  await expect(page.getByLabel('Surname')).toHaveValue('Hale');
  await page.getByLabel('Surname').fill('');
  await page.getByRole('button', { name: 'Next' }).click();
  const surname = page.getByLabel('Surname');
  await expect(page.getByText('Enter a surname (up to 100 characters).')).toBeVisible();
  await expect(surname).toHaveAttribute('aria-invalid', 'true');
  await expect(surname).toBeFocused();
  // Nothing was created: still in the wizard, on step 3 of 7.
  await expect(page.getByText('Step 3 of 7 · You')).toBeVisible();
});

test('a wrong setup token is refused on step 1, and what was typed stays', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Setup token').fill('not-the-token');
  await page.getByLabel('Your name', { exact: true }).fill(ADMIN.displayName);
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password', { exact: true }).fill(password());
  await page.getByLabel('Confirm password').fill(password());
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByText('That setup token is not right. Check the log of the api container.')).toBeVisible();
  await expect(page.getByLabel('Setup token')).toBeFocused();
  await expect(page.getByText('Step 1 of 7 · Account')).toBeVisible();
  await expect(page.getByLabel('Your name', { exact: true })).toHaveValue(ADMIN.displayName);
});

test('setup creates the Hale family at the end; then sign out, sign in and see the linked profile', async ({
  page,
}) => {
  await fillAccount(page);
  await page.getByLabel('Birth date', { exact: true }).fill('1986-07-31');
  await page.getByLabel('Gender').selectOption('male');
  await page.getByRole('button', { name: 'Next' }).click();

  // Partner: Priya, married, who took the surname Hale.
  await expect(page.getByRole('heading', { name: 'Add your spouse or partner' })).toBeVisible();
  await page.getByLabel('Given (and middle) name').fill('Priya');
  await page.getByLabel('Birth (maiden) surname').fill('Nair');
  await page.getByLabel('Married surname (optional)').fill('Hale');
  await page.getByLabel('Birth date (optional)', { exact: true }).fill('1962-03-14');
  await expect(page.getByText('Reads as: Mar 14, 1962')).toBeVisible();
  await page.getByLabel('Gender').selectOption('female');
  await page.getByRole('button', { name: 'Next' }).click();

  // Parents: Daniel and Elena, both living, married.
  await expect(page.getByRole('heading', { name: 'Add your parents' })).toBeVisible();
  const father = page.getByRole('group', { name: 'Father' });
  await father.getByLabel('Given (and middle) name').fill('Daniel');
  await expect(father.getByLabel('Surname')).toHaveValue('Hale');
  const mother = page.getByRole('group', { name: 'Mother' });
  await mother.getByLabel('Given (and middle) name').fill('Elena');
  await mother.getByLabel('Birth surname').fill('Ruiz');
  await expect(page.getByLabel('Their relationship')).toHaveValue('married');
  await page.getByRole('button', { name: 'Next' }).click();

  // Children: Leo, with Priya.
  await expect(page.getByRole('heading', { name: 'Add your children' })).toBeVisible();
  await page.getByLabel('Given (and middle) name').fill('Leo');
  await page.getByLabel('Birth date', { exact: true }).fill('2017-04-09');
  await page.getByLabel('Gender').selectOption('male');
  await expect(page.getByLabel('Other parent')).toHaveValue('partner');
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.getByRole('heading', { name: 'Check your tree' })).toBeVisible();
  await expect(page.getByText('Priya Nair, your wife')).toBeVisible();
  await expect(page.getByText('born Mar 14, 1962')).toBeVisible();
  await expect(page.getByText('Daniel Hale, your father')).toBeVisible();
  await expect(page.getByText('Elena Ruiz, your mother')).toBeVisible();
  await expect(page.getByText('Leo Hale, your son')).toBeVisible();
  await expect(page.getByText('5 people on the tree')).toBeVisible();
  // The update-check switch replaces the old paragraph; it starts on. Turned off here: it is sent with the setup request
  // itself (a second call after setup needs a full session, which setup does not give), and checked below.
  await expect(page.getByRole('checkbox', { name: 'Check for new versions' })).toBeChecked();
  await expect(page.getByText('Update notices.')).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Check for new versions' }).uncheck();
  await page.getByRole('button', { name: 'Create my tree' }).click();

  // The first account is a SuperAdmin: the wizard ends on setting up two-step sign-in (step 55), through the real API.
  await expect(page).toHaveURL(/\/enrol$/);
  await expect(page.getByRole('heading', { name: 'Set up two-step sign-in' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible();
  // At phone width: no sideways scroll.
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  if (wide) await page.setViewportSize(wide);
  // The run keeps the key the page shows (never logged), and types the app's code.
  const key = ((await page.getByTestId('totp-secret').textContent()) ?? '').replaceAll(' ', '');
  rememberSecret(ADMIN.email, key);
  await page.getByLabel('Code from the app').fill(await codeFor(ADMIN.email));
  await page.getByRole('button', { name: 'Turn on two-step sign-in' }).click();
  await expect(page.getByRole('heading', { name: 'Save your recovery codes' })).toBeVisible();
  const codes = await page.getByRole('list', { name: 'Recovery codes' }).locator('li').allTextContents();
  expect(codes).toHaveLength(10);
  rememberRecoveryCodes(ADMIN.email, codes);
  await page.getByLabel('I have saved my recovery codes').check();
  await page.getByRole('button', { name: 'Continue' }).click();

  // Then their own place on the tree.
  await expect(page).toHaveURL(/\/tree\/[0-9a-f-]+$/);
  await expect(page.getByRole('button', { name: 'Account menu' })).toContainText('Marcus Hale');

  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  // The setup page never comes back.
  await page.goto('/setup');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(password());
  await page.getByRole('button', { name: 'Sign in' }).click();
  // The code step. A recovery code here (once); the API sign-ins of the other journeys use the app's code.
  await expect(page.getByRole('heading', { name: 'Two-step sign-in' })).toBeVisible();
  await page.getByRole('button', { name: 'Use a recovery code' }).click();
  await page.getByLabel('Recovery code').fill(takeRecoveryCode(ADMIN.email));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome, Marcus Hale' })).toBeVisible();
  await expect(page.getByText('You signed in with a recovery code. 9 left.')).toBeVisible();

  await page.getByRole('link', { name: 'Open my profile' }).click();
  await expect(page.getByRole('heading', { name: 'Marcus Hale' })).toBeVisible();
  await expect(page.getByText('You', { exact: true })).toBeVisible();
  await expect(page.getByText('Linked', { exact: true })).toBeVisible();
  // Everything the wizard made is there: both parents, the partner and the child.
  const parents = page.getByRole('heading', { name: 'Parents' }).locator('..');
  await expect(parents.getByRole('link', { name: /Daniel Hale/ })).toBeVisible();
  await expect(parents.getByRole('link', { name: /Elena Ruiz/ })).toBeVisible();
  const marriage = page.getByRole('article', { name: 'Relationship with Priya Nair (Hale)' });
  await expect(marriage.getByText('Married', { exact: true })).toBeVisible();
  await expect(marriage.getByRole('link', { name: /Leo Hale.*Son/ })).toBeVisible();
  // The partner's date of birth from the wizard was saved.
  await marriage.getByRole('link', { name: 'Priya Nair (Hale)' }).first().click();
  await expect(page.getByRole('heading', { name: 'Priya Nair (Hale)' })).toBeVisible();
  await expect(page.getByText('Mar 14, 1962').first()).toBeVisible();
  await page.goBack();
  // My profile is in the account menu, not in the top navigation.
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'My profile' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Account menu' }).click();
  await expect(page.getByRole('menuitem', { name: 'My profile' })).toBeVisible();
});

test('the wizard saved its update-check choice with the account', async ({ adminApi }) => {
  // The stack starts with the check already off (support/stack.ts), written by nobody. The wizard's own write is the one
  // made by the new account: read the setting through the real API, and who wrote it from the database.
  const status = await adminApi.get('/api/admin/updates');
  expect(status.status()).toBe(200);
  expect(((await status.json()) as { settings: { check: boolean } }).settings.check).toBe(false);
  const writer = dbExec(
    "select u.email from app_settings s join users u on u.id = s.updated_by where s.key = 'updates.check'",
  );
  expect(writer).toBe(ADMIN.email.toLowerCase());
});

test('an account that is not linked to a person has no profile to open', async ({ page, adminApi }) => {
  // Invited by the SuperAdmin and accepted over the API; the accepted link signs the account in.
  const account = await createAccount(adminApi, {
    email: `unlinked-${uniq()}@hale.example`,
    role: 'familyadmin',
    displayName: 'Una Linked',
  });
  await page.context().addCookies(account.cookies);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome, Una Linked' })).toBeVisible();
  await expect(page.getByText('Your account is not linked to a person on the tree yet.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open my profile' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Account menu' }).click();
  await expect(page.getByRole('menuitem', { name: 'My settings' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'My profile' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Browse people' }).click();
  await expect(page.getByRole('link', { name: 'Marcus Hale' })).toBeVisible();
});

// Step 55c: My settings → Two-step sign-in, at phone width. Last in this file on purpose: confirming a new authenticator gives
// this browser a new cookie and ends the session it had, which is this worker's shared SuperAdmin session (adminCookies), so
// nothing after it in this worker may use that session. No sign-in is added; the journeys' worker signs in later with the new
// secret, which the run keeps (support/totp.ts). Codes typed here: one from the app (new recovery codes), two recovery codes
// (a replacement given up, then one finished) and the new app's first code.
test('My settings at 360 px: new recovery codes, a new authenticator given up once, then set up', async ({
  adminPage: page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/settings');
  const card = page.locator('section', { has: page.getByRole('heading', { level: 2, name: 'Two-step sign-in' }) });
  await expect(card.getByText(/^On, with this authenticator since /)).toBeVisible();
  // Ten at enrolment, one used at the sign-in above.
  await expect(card.getByText('9 of 10 left')).toBeVisible();
  // Always on for a SuperAdmin: nothing turns it off.
  await expect(card.getByRole('button', { name: /turn off|disable/i })).toHaveCount(0);
  const fits = async () => {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    for (const button of await card.getByRole('button').all()) {
      expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(36);
    }
  };
  await fits();

  // New recovery codes, with the app's code. Shown once; the run keeps them for later sign-ins.
  await card.getByRole('button', { name: 'Make new recovery codes' }).click();
  await card.getByLabel('Code from the app, or a recovery code').fill(await codeFor(ADMIN.email));
  await card.getByRole('button', { name: 'Make new codes' }).click();
  const list = card.getByRole('list', { name: 'Recovery codes' });
  await expect(list.locator('li')).toHaveCount(10);
  rememberRecoveryCodes(ADMIN.email, await list.locator('li').allTextContents());
  await expect(card.getByText('Ten new recovery codes made. The old ones no longer work.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Download (.txt)' })).toBeVisible();
  await fits();
  await card.getByRole('button', { name: 'Done' }).click();
  await expect(card.getByText('10 of 10 left')).toBeVisible();

  const begin = async () => {
    await card.getByRole('button', { name: 'Set up a new authenticator' }).click();
    await card.getByLabel('Password').fill(password());
    await card.getByLabel('Code from the app, or a recovery code').fill(takeRecoveryCode(ADMIN.email));
    await card.getByRole('button', { name: 'Continue' }).click();
    await expect(card.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible();
  };
  // Given up after the new key was shown: the current authenticator stays.
  await begin();
  await fits();
  await card.getByRole('button', { name: 'Keep the current one' }).click();
  await expect(card.getByText('Nothing changed. Your current authenticator still works.')).toBeVisible();
  await expect(card.getByText(/^A new authenticator was started but not finished\./)).toBeVisible();

  // Started again and finished: the new key, its first code, ten new recovery codes.
  await begin();
  const key = ((await card.getByTestId('totp-secret').textContent()) ?? '').replaceAll(' ', '');
  rememberSecret(ADMIN.email, key);
  await card.getByLabel('Code from the new app').fill(await codeFor(ADMIN.email));
  await card.getByRole('button', { name: 'Switch to the new authenticator' }).click();
  await expect(card.getByText(/^Two-step sign-in now uses the new authenticator\./)).toBeVisible();
  const fresh = card.getByRole('list', { name: 'Recovery codes' });
  await expect(fresh.locator('li')).toHaveCount(10);
  rememberRecoveryCodes(ADMIN.email, await fresh.locator('li').allTextContents());
  await fits();
  await card.getByRole('button', { name: 'Done' }).click();
  await expect(card.getByText('10 of 10 left')).toBeVisible();
  // Still signed in (the new cookie), and a reload keeps it.
  await page.reload();
  await expect(card.getByText(/^On, with this authenticator since /)).toBeVisible();
  await expect(card.getByText(/^A new authenticator was started/)).toHaveCount(0);
});
