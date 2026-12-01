// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The second stack of the e2e run, for single sign-on (step 56c, ADR 0044): its own compose project (kinship-e2e-sso), its own
// database, api and web, on its own port, from the same shipped compose.yml, .env.example and images. It must not share the
// main stack's database: an api with SSO on ends every password session in its database when it starts.
//
// The test CA: made fresh every run with the runner's own openssl (no new dependency): a self-signed CA certificate (2 days,
// CA:TRUE, keyCertSign) and a server certificate for oidc.test signed by it (subjectAltName DNS:oidc.test, serverAuth). The
// CA certificate is mounted into the api container and named by NODE_EXTRA_CA_CERTS, the same way INSTALL.md tells a
// private-CA install to do it. Nothing of it is kept after the run.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { E2E_ROOT, IMAGE_VERSION, LOG_DIR } from './stack.js';
import { CLIENT_ID, CLIENT_SECRET, GROUP_SETTINGS, ISSUER, PROVIDER_HOST, PROVIDER_NAME } from './sso-provider.js';

const REPO_ROOT = join(E2E_ROOT, '..');
export const SSO_WORK_DIR = join(E2E_ROOT, '.stack-sso');
export const SSO_PROJECT = 'kinship-e2e-sso';
export const SSO_PORT = Number(process.env['E2E_SSO_PORT'] ?? 18091);
export const SSO_BASE_URL = `http://127.0.0.1:${SSO_PORT}`;
export const SSO_REDIRECT_URI = `${SSO_BASE_URL}/api/auth/oidc/callback`;

function run(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr}`);
}

/** The test CA and oidc.test's certificate, in the work folder. Returns the server key and certificate (PEM). */
export function makeTestCertificates(): { key: string; cert: string; caFile: string } {
  const dir = join(SSO_WORK_DIR, 'ca');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  run(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-sha256',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
      '-subj',
      '/CN=KinShip e2e test CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ],
    dir,
  );
  writeFileSync(
    join(dir, 'server.ext'),
    [
      `subjectAltName=DNS:${PROVIDER_HOST}`,
      'basicConstraints=CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      '',
    ].join('\n'),
  );
  run(
    'openssl',
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'server.key',
      '-out',
      'server.csr',
      '-subj',
      `/CN=${PROVIDER_HOST}`,
    ],
    dir,
  );
  run(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      'server.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      'server.pem',
      '-days',
      '2',
      '-sha256',
      '-extfile',
      'server.ext',
    ],
    dir,
  );
  // The api container's user reads the CA certificate from the mount; the keys stay readable to this user only.
  chmodSync(join(dir, 'ca.pem'), 0o644);
  return {
    key: readFileSync(join(dir, 'server.key'), 'utf8'),
    cert: readFileSync(join(dir, 'server.pem'), 'utf8'),
    caFile: join(dir, 'ca.pem'),
  };
}

function compose(args: string[], options: { allowFailure?: boolean } = {}): string {
  const result = spawnSync(
    'docker',
    ['compose', '--project-name', SSO_PROJECT, '--project-directory', SSO_WORK_DIR, ...args],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`docker compose (sso) ${args.join(' ')} failed:\n${result.stderr}\n${result.stdout}`);
  }
  return result.stdout + (result.status !== 0 ? result.stderr : '');
}

/**
 * `docker compose up` WITHOUT blocking this process: the mock provider runs on this process's event loop, and the api asks it
 * for the discovery document while it starts. A synchronous spawn froze the provider for the whole start, so the api's first
 * discovery timed out and it kept "unreachable" for a minute (the first CI run of step 56c).
 */
function composeAsync(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      ['compose', '--project-name', SSO_PROJECT, '--project-directory', SSO_WORK_DIR, ...args],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`docker compose (sso) ${args.join(' ')} failed:\n${output}`)),
    );
  });
}

/** Clears the work folder (call before makeTestCertificates). */
export function resetSsoWorkDir(): void {
  compose(['down', '--volumes', '--remove-orphans'], { allowFailure: true });
  rmSync(SSO_WORK_DIR, { recursive: true, force: true });
  mkdirSync(SSO_WORK_DIR, { recursive: true });
}

/**
 * Starts the SSO stack: SSO on, group mapping on, the mock provider as the issuer, the test CA trusted. Email is off here
 * (invitations are shown once): the main stack's journeys cover email.
 */
export async function startSsoStack(caFile: string): Promise<void> {
  copyFileSync(join(REPO_ROOT, 'compose.yml'), join(SSO_WORK_DIR, 'compose.yml'));
  copyFileSync(caFile, join(SSO_WORK_DIR, 'ca.pem'));
  chmodSync(join(SSO_WORK_DIR, 'ca.pem'), 0o644);
  for (const folder of ['backups', 'files']) {
    mkdirSync(join(SSO_WORK_DIR, 'data', folder), { recursive: true });
    chmodSync(join(SSO_WORK_DIR, 'data', folder), 0o777);
  }
  const settings: Record<string, string> = {
    KINSHIP_VERSION: IMAGE_VERSION,
    KINSHIP_PORT: String(SSO_PORT),
    KINSHIP_BIND: '127.0.0.1',
    PUBLIC_URL: SSO_BASE_URL,
    DB_OWNER_PASSWORD: randomBytes(16).toString('hex'),
    DB_APP_PASSWORD: randomBytes(16).toString('hex'),
    BACKUP_PASSPHRASE: randomBytes(18).toString('hex'),
    FILE_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };
  let env = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
  for (const [key, value] of Object.entries(settings))
    env = env.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${value}`);
  // The OIDC lines are commented out in .env.example; the ones this stack needs are added at the end, as a deployer would.
  env += [
    '',
    '# e2e: single sign-on with the mock provider in the test runner (e2e/support/sso-provider.ts).',
    'OIDC_ENABLED=true',
    `OIDC_ISSUER_URL=${ISSUER}`,
    `OIDC_CLIENT_ID=${CLIENT_ID}`,
    `OIDC_CLIENT_SECRET=${CLIENT_SECRET}`,
    `OIDC_PROVIDER_NAME=${PROVIDER_NAME}`,
    ...Object.entries(GROUP_SETTINGS).map(([key, value]) => `${key}=${value}`),
    'NODE_EXTRA_CA_CERTS=/run/secrets/ca.pem',
    '',
  ].join('\n');
  writeFileSync(join(SSO_WORK_DIR, '.env'), env, { mode: 0o600 });
  // As INSTALL.md tells a private-CA install: the CA certificate mounted read-only; plus the name oidc.test for the host.
  writeFileSync(
    join(SSO_WORK_DIR, 'compose.override.yml'),
    [
      'services:',
      '  api:',
      '    extra_hosts:',
      `      - "${PROVIDER_HOST}:host-gateway"`,
      '    volumes:',
      '      - ./ca.pem:/run/secrets/ca.pem:ro',
      '',
    ].join('\n'),
  );
  await composeAsync(['up', '-d', '--wait', '--wait-timeout', '240']);
  ssoDbExec(
    `insert into app_settings (key, value) values ('updates.check', 'false'::jsonb) on conflict (key) do update set value = excluded.value`,
  );
}

export function ssoDbExec(statement: string): string {
  return compose([
    'exec',
    '-T',
    'db',
    'psql',
    '-U',
    'kinship',
    '-d',
    'kinship',
    '-v',
    'ON_ERROR_STOP=1',
    '-q',
    '-t',
    '-A',
    '-c',
    statement,
  ]).trim();
}

export function ssoApiLog(): string {
  return compose(['logs', '--no-color', '--no-log-prefix', 'api'], { allowFailure: true });
}

export function readSsoSetupToken(): string {
  const log = ssoApiLog();
  const match = /one-time setup token:\s+(\S+)/.exec(log);
  if (!match?.[1]) throw new Error(`no setup token in the SSO api log:\n${log.slice(-2000)}`);
  return match[1];
}

export function stopSsoStack(): void {
  mkdirSync(LOG_DIR, { recursive: true });
  for (const service of ['api', 'web', 'db']) {
    writeFileSync(
      join(LOG_DIR, `sso-${service}.log`),
      compose(['logs', '--no-color', service], { allowFailure: true }),
    );
  }
  compose(['down', '--volumes', '--remove-orphans'], { allowFailure: true });
  rmSync(join(SSO_WORK_DIR, 'ca'), { recursive: true, force: true });
}
