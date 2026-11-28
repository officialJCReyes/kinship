// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GET /api/admin/deployment (the Deployment page, ADR 0041): SuperAdmin only, never cached, live facts from the services Admin
// already uses, and nothing secret: no key, password or passphrase, no connection string, no database host, in the answer or in
// the log, with Resend and with SMTP set up. The app role check answers "safe" for the real app role, "not safe" for the owner,
// and fails closed when it cannot run.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DEPLOYMENT_ROUTES } from '@kinship/shared';
import type { DeploymentStatus } from '@kinship/shared';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, secretTexts } from '../src/config.js';
import type { Config } from '../src/config.js';
import { createScheduler } from '../src/backup/scheduler.js';
import { createFilesService } from '../src/files/state.js';
import { createJobRunner } from '../src/jobs/runner.js';
import { createMailService } from '../src/mail/outbox.js';
import { writeUpdateSettings } from '../src/updates/settings.js';
import { cleanJobError } from '../src/jobs/runner.js';
import {
  checkAppRole,
  classifyAppRole,
  passphraseOf,
  serverVersion,
  trustProxyMode,
} from '../src/routes/deployment.js';
import { createTestApp } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { ACCOUNTS, buildFamily, signInAll } from './helpers/family.js';
import type { Who } from './helpers/family.js';
import { memoryTransport } from './helpers/fake-mail.js';
import { testTools } from './helpers/pg-tools.js';

// Fake secrets, each unique enough that finding it anywhere is a leak.
const RESEND_KEY = 're_DeployLeakCheck_7f3a9c21';
const SMTP_PASSWORD = 'smtp-DeployLeakCheck-5b8e';
const PASSPHRASE = 'hale-family-backup-DeployLeakCheck-passphrase';
const FILE_KEY_B64 = Buffer.alloc(32, 7).toString('base64');
const FILE_KEY_HEX = Buffer.alloc(32, 7).toString('hex');
const OWNER_PASSWORD = 'owner-DeployLeakCheck-11';
const APP_PASSWORD = 'app-DeployLeakCheck-22';
const CONNECTION = `postgres://kinship_app:${APP_PASSWORD}@db.hale.internal:5432/kinship`;
const FROM = 'Hale Family Tree <tree@hale.example>';

const SECRETS = [
  RESEND_KEY,
  SMTP_PASSWORD,
  PASSPHRASE,
  FILE_KEY_B64,
  FILE_KEY_HEX,
  OWNER_PASSWORD,
  APP_PASSWORD,
  CONNECTION,
  'db.hale.internal',
];

interface Setup {
  t: TestApp;
  as: Awaited<ReturnType<typeof signInAll>>;
  root: string;
  logText: () => string;
  config: Config;
  tick: () => Promise<void>;
}

/** An api built the way main.ts builds it, from an environment that carries every kind of secret. */
async function setup(mailEnv: Record<string, string>, extra: Record<string, string> = {}): Promise<Setup> {
  // Only what is configured can be recognised: with Resend there is no SMTP password, and the other way round.
  const configured = SECRETS.filter(
    (secret) =>
      !(secret === SMTP_PASSWORD && !mailEnv.SMTP_PASSWORD) && !(secret === RESEND_KEY && !mailEnv.RESEND_API_KEY),
  );
  const root = mkdtempSync(join(tmpdir(), 'kinship-deployment-'));
  const env = {
    DB_OWNER_PASSWORD: OWNER_PASSWORD,
    DB_APP_PASSWORD: APP_PASSWORD,
    DATABASE_URL: CONNECTION,
    DB_HOST: 'db.hale.internal',
    BACKUP_PASSPHRASE: PASSPHRASE,
    BACKUP_DIR: join(root, 'backups'),
    FILE_ENCRYPTION_KEY: FILE_KEY_B64,
    FILES_DIR: join(root, 'files'),
    PUBLIC_URL: 'https://tree.hale.example',
    MAIL_FROM: FROM,
    ...mailEnv,
    ...extra,
  };
  let logged = '';
  const stream = new PassThrough();
  stream.on('data', (chunk: Buffer) => (logged += chunk.toString('utf8')));
  const log = (level: string, message: string, fields?: Record<string, unknown>) => {
    logged += `${JSON.stringify({ level, message, ...fields })}\n`;
  };
  const loaded = loadConfig(env, () => {
    throw new Error('no files');
  });
  const holder: { t?: TestApp } = {};
  const mail = createMailService({
    config: loaded.mail,
    ownerDb: () => holder.t!.owner,
    transport: memoryTransport(),
    log,
  });
  const files = createFilesService(loaded.files);
  // The job runner, with one job that fails with every secret in its message, cleaned the way main.ts cleans it.
  const jobs = createJobRunner(log, { secrets: secretTexts(loaded), hosts: [loaded.db.host] });
  jobs.register({ name: 'quiet', run: async () => undefined });
  jobs.register({
    name: 'noisy',
    run: async () => {
      throw new Error(`could not connect: ${configured.join(' ')} to tree@hale.example (db.hale.internal:5432)`);
    },
  });
  // The backup service reads its schedule from the test database, whose settings are known only once it exists: the scheduler
  // reads config.db when asked, so it is filled in below. The secrets above stay in the config.
  const config: Config = { ...loaded };
  const scheduler = createScheduler({ config, tools: testTools(), log, appVersion: '0.3.0-test' });
  const t = await createTestApp({
    mail,
    files,
    jobs,
    backups: { scheduler, dir: loaded.backup.dir },
    publicUrl: loaded.publicUrl,
    trustProxy: loaded.trustProxy,
    logLevel: 'info',
    logStream: stream,
  });
  holder.t = t;
  config.db = t.test.config;
  const as = await signInAll(t.app, await buildFamily(t.owner));
  return { t, as, root, logText: () => logged, config: loaded, tick: () => jobs.tick() };
}

const route = DEPLOYMENT_ROUTES[0];

describe.each([
  ['Resend', { RESEND_API_KEY: RESEND_KEY }],
  ['SMTP', { SMTP_HOST: 'smtp.hale.example', SMTP_USER: 'tree@hale.example', SMTP_PASSWORD }],
])('with %s set up', (provider, mailEnv) => {
  let s: Setup;
  beforeAll(async () => {
    s = await setup(mailEnv);
    await s.tick();
  }, 90_000);
  afterAll(async () => {
    await s.t.close();
    rmSync(s.root, { recursive: true, force: true });
  });

  it('is for the SuperAdmin only: 401 signed out, 403 for Family Admin, Member and User', async () => {
    for (const who of ['anonymous', ...ACCOUNTS] as Who[]) {
      if (who === 'superadmin') continue;
      expect((await s.as(who, route.method, route.path)).status, who).toBe(who === 'anonymous' ? 401 : 403);
    }
  });

  it('answers the live facts, never cached', async () => {
    const response = await s.as('superadmin', 'GET', '/api/admin/deployment');
    expect(response.status).toBe(200);
    const body = response.body as unknown as DeploymentStatus;
    expect(body.versions).toMatchObject({ commit: 'abc1234', buildDate: '2026-11-15T19:04:05Z', web: null });
    expect(body.versions.schema).toBeGreaterThan(0);
    expect(body.site).toEqual({
      publicUrl: 'https://tree.hale.example',
      publicUrlWarning: null,
      trustProxy: 'off',
      // An injected request is plain http: the cookie would not be Secure, and the page says so.
      httpsNotSeen: true,
    });
    expect(body.database.version).toMatch(/^\d+(\.\d+)*$/);
    expect(body.database).toMatchObject({ appRoleSafe: true, appRole: 'ok' });
    expect(body.files).toMatchObject({ state: 'ready', folder: join(s.root, 'files') });
    expect(body.files.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(body.backups).toMatchObject({
      enabled: true,
      folder: join(s.root, 'backups'),
      passphrase: 'set',
    });
    expect(body.mail).toEqual({
      provider: provider === 'Resend' ? 'resend' : 'smtp',
      from: FROM,
      queued: 0,
      failedLastWeek: 0,
    });
    expect(body.updateCheck).toEqual({ enabled: true });
    expect(body.jobs.map((job) => [job.name, job.ok])).toEqual([
      ['quiet', true],
      ['noisy', false],
    ]);
    expect(body.jobs[1]?.error).toContain('[redacted]');
    expect(body.jobs[1]?.error).toContain('…@hale.example');
    const raw = await s.t.app.inject({ method: 'GET', url: '/api/admin/deployment' });
    expect(raw.statusCode).toBe(401);
  });

  it('carries no secret, no connection string and no database host, in the answer or in the log', async () => {
    const response = await s.as('superadmin', 'GET', '/api/admin/deployment');
    const text = JSON.stringify(response.body);
    const logs = s.logText();
    expect(logs.length).toBeGreaterThan(0);
    // SECRETS holds the configured database host (db.hale.internal); the test database's own host is checked in the answer
    // only, since the log's request lines carry the client address, 127.0.0.1 here, which is also where the test Postgres runs.
    for (const secret of [...SECRETS, s.t.test.config.ownerPassword, s.t.test.config.appPassword]) {
      expect(text, secret).not.toContain(secret);
      expect(logs, secret).not.toContain(secret);
    }
    expect(text).not.toContain(s.t.test.config.host);
    // No user name of either database role either.
    // (As a whole name: the test owner role may be called "kinship", which the temporary folders' names start with.)
    for (const user of [s.t.test.config.appUser, s.t.test.config.ownerUser]) {
      expect(text, user).not.toMatch(new RegExp(`(?<![\\w-])${user}(?![\\w-])`));
    }
  });
});

describe('when nothing optional is set up', () => {
  let s: Setup;
  beforeAll(async () => {
    s = await setup(
      {},
      {
        MAIL_FROM: '',
        BACKUP_PASSPHRASE: '',
        FILE_ENCRYPTION_KEY: '',
        PUBLIC_URL: 'http://tree.hale.example',
        TRUST_PROXY: 'true',
      },
    );
  }, 90_000);
  afterAll(async () => {
    await s.t.close();
    rmSync(s.root, { recursive: true, force: true });
  });

  it('says mail is off, the key and the passphrase are missing, and plain http is a warning', async () => {
    const body = (await s.as('superadmin', 'GET', '/api/admin/deployment')).body as unknown as DeploymentStatus;
    expect(body.mail).toEqual({ provider: 'off', from: null, queued: 0, failedLastWeek: 0 });
    expect(body.files).toMatchObject({ state: 'key_missing', keyId: null });
    expect(body.backups?.passphrase).toBe('missing');
    expect(body.site).toEqual({
      publicUrl: 'http://tree.hale.example',
      publicUrlWarning: 'http',
      trustProxy: 'all',
      httpsNotSeen: false,
    });
    // Not run yet: the runner has not ticked.
    expect(body.jobs.every((job) => job.lastStartedAt === null && job.ok === null && job.error === null)).toBe(true);
  });

  it('turns the update check off when the toggle is off', async () => {
    await writeUpdateSettings(s.t.owner, { check: false }, null);
    const body = (await s.as('superadmin', 'GET', '/api/admin/deployment')).body as unknown as DeploymentStatus;
    expect(body.updateCheck).toEqual({ enabled: false });
  });
});

describe('the app role check', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  }, 90_000);
  afterAll(() => t.close());

  it('is safe for the real app role', async () => {
    expect(await checkAppRole(t.db)).toBe('ok');
  });

  it('is not safe for the owner role, which owns the tables', async () => {
    expect(await checkAppRole(t.owner)).not.toBe('ok');
  });

  it('fails closed when the check cannot run', async () => {
    await t.db
      .transaction()
      .execute(async (trx) => {
        // Spoil the transaction: every statement after this one fails, the check included.
        await sql`select 1/0`.execute(trx).catch(() => undefined);
        expect(await checkAppRole(trx)).toBe('error');
      })
      .catch(() => undefined);
  });

  it('reads the role row strictly', () => {
    expect(classifyAppRole(undefined)).toBe('error');
    expect(classifyAppRole({ rolsuper: true, rolbypassrls: false, owns: false })).toBe('bypass');
    expect(classifyAppRole({ rolsuper: false, rolbypassrls: true, owns: false })).toBe('bypass');
    expect(classifyAppRole({ rolsuper: false, rolbypassrls: false, owns: true })).toBe('owner');
    expect(classifyAppRole({ rolsuper: false, rolbypassrls: false, owns: false })).toBe('ok');
  });
});

describe('a job error', () => {
  it('loses URLs with credentials, the database host, secrets and addresses', () => {
    const text = cleanJobError(
      'connect ECONNREFUSED db:5432 via postgres://kinship_owner:pw@db:5432/kinship for anna@hale.example, key s3cret-key',
      ['s3cret-key'],
      ['db'],
    );
    expect(text).toBe('connect ECONNREFUSED [database]:5432 via [redacted] for …@hale.example, key [redacted]');
    // A host name is replaced only where it stands whole.
    expect(cleanJobError('the dbx table and mydb.local', [], ['db'])).toBe('the dbx table and mydb.local');
  });
});

describe('small helpers', () => {
  it('shorten the server version, and name the proxy and passphrase states', () => {
    expect(serverVersion('18.1 (Debian 18.1-1.pgdg13+1)')).toBe('18.1');
    expect(serverVersion('18beta2')).toBe('18');
    expect(serverVersion(undefined)).toBeNull();
    expect(serverVersion('garbage')).toBeNull();
    expect(trustProxyMode(false)).toBe('off');
    expect(trustProxyMode(true)).toBe('all');
    expect(trustProxyMode(['10.0.0.0/8'])).toBe('list');
    expect(passphraseOf('ok')).toBe('set');
    expect(passphraseOf('missing')).toBe('missing');
    expect(passphraseOf('too_short')).toBe('unusable');
    expect(passphraseOf('placeholder')).toBe('unusable');
  });
});
