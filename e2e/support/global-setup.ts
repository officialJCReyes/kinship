// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { startCatcher } from './smtp-catcher.js';
import { MAIL_DIR, SMTP_PORT, catcherListenAddress, readSetupToken, startStack } from './stack.js';

export default async function globalSetup(): Promise<void> {
  // The SMTP catcher first, so the api can send from its first moment. It lives in this (the runner's) process for the run.
  rmSync(MAIL_DIR, { recursive: true, force: true });
  await startCatcher(catcherListenAddress(), SMTP_PORT, MAIL_DIR);
  startStack();
  // Passed to the tests through the environment. Throwaway: made fresh for every run.
  process.env['E2E_SETUP_TOKEN'] = readSetupToken();
  process.env['E2E_PASSWORD'] = `e2e-${randomBytes(12).toString('hex')}`;
}
