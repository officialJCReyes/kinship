// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { startCatcher } from './smtp-catcher.js';
import { startProvider } from './sso-provider.js';
import {
  makeTestCertificates,
  readSsoSetupToken,
  resetSsoWorkDir,
  SSO_REDIRECT_URI,
  startSsoStack,
} from './sso-stack.js';
import { MAIL_DIR, SMTP_PORT, catcherListenAddress, readSetupToken, startStack } from './stack.js';

export default async function globalSetup(): Promise<void> {
  // The SMTP catcher first, so the api can send from its first moment. It lives in this (the runner's) process for the run.
  rmSync(MAIL_DIR, { recursive: true, force: true });
  await startCatcher(catcherListenAddress(), SMTP_PORT, MAIL_DIR);
  startStack();
  // Passed to the tests through the environment. Throwaway: made fresh for every run.
  process.env['E2E_SETUP_TOKEN'] = readSetupToken();
  process.env['E2E_PASSWORD'] = `e2e-${randomBytes(12).toString('hex')}`;

  // The single sign-on stack (step 56c): a test CA, the mock provider over HTTPS in this process (on the loopback for the
  // browser and on the Docker gateway for the api), then the second compose project with SSO on.
  resetSsoWorkDir();
  const certificates = makeTestCertificates();
  await startProvider({
    addresses: ['127.0.0.1', catcherListenAddress()],
    key: certificates.key,
    cert: certificates.cert,
    redirectUri: SSO_REDIRECT_URI,
  });
  await startSsoStack(certificates.caFile);
  process.env['E2E_SSO_SETUP_TOKEN'] = readSsoSetupToken();
}
