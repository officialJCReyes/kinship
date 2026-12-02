// SPDX-License-Identifier: AGPL-3.0-or-later
import { defineConfig, devices } from '@playwright/test';
import { PROVIDER_HOST } from './support/sso-provider.js';
import { SSO_BASE_URL } from './support/sso-stack.js';
import { BASE_URL } from './support/stack.js';

const ci = Boolean(process.env['CI']);

export default defineConfig({
  testDir: './tests',
  outputDir: './artifacts/test-results',
  // The main tests share one stack and one database, so they run one at a time, in file order (each project below has one
  // worker). The single sign-on journeys have a stack of their own (step 56c), so their one worker runs beside them.
  fullyParallel: false,
  workers: 2,
  forbidOnly: ci,
  retries: ci ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: ci ? [['list'], ['html', { open: 'never', outputFolder: 'artifacts/report' }]] : 'list',
  globalSetup: './support/global-setup.ts',
  globalTeardown: './support/global-teardown.ts',
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // No fixed sleeps anywhere: tests wait for something to become visible.
    actionTimeout: 7_000,
  },
  projects: [
    // First run consumes the one-time setup token, so it never retries and everything else waits for it.
    {
      name: 'first-run',
      testMatch: /01-first-run\.spec\.ts/,
      retries: 0,
      workers: 1,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'journeys',
      // Every journey except 15, which is the Restore and has its own project below.
      testMatch: /(0[2-9]|1[0-4]|1[6-9]|[2-9][0-9])-.*\.spec\.ts/,
      testIgnore: /sso\//,
      dependencies: ['first-run'],
      workers: 1,
      use: { ...devices['Desktop Chrome'] },
    },
    // The Restore replaces the database, signs everyone out and restarts the api, so it runs LAST, and never retries: a second
    // attempt would run against a half-restored stack and report a failure that is not the real one.
    {
      name: 'restore',
      testMatch: /15-restore\.spec\.ts/,
      retries: 0,
      dependencies: ['journeys'],
      workers: 1,
      use: { ...devices['Desktop Chrome'] },
    },
    // Single sign-on (step 56c): its own stack (kinship-e2e-sso) and the mock provider at https://oidc.test in the runner.
    // Chromium maps oidc.test to this machine; HTTPS errors are ignored here only (the provider's certificate is from the run's
    // test CA, which the api trusts through NODE_EXTRA_CA_CERTS). The journeys share the SSO stack's one database, in order.
    {
      name: 'sso',
      testMatch: /sso\/.*\.spec\.ts/,
      workers: 1,
      // Stateful and serial (the wizard runs once): a retry would rerun the wizard and hide the real failure behind a second one.
      retries: 0,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: SSO_BASE_URL,
        ignoreHTTPSErrors: true,
        launchOptions: { args: [`--host-resolver-rules=MAP ${PROVIDER_HOST} 127.0.0.1`] },
      },
    },
  ],
});
