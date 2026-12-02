// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Deployment page (account menu, SuperAdmin only; ADR 0041): live facts about how this install runs, gathered from the
// services Admin already uses. Never a secret, never the database host or a user name, never the environment: a key, a
// password or a passphrase is only ever "set" or "missing", and the only paths are the files and backups folders.
import type { BackupSchedule } from './backup.js';
import type { FilesState } from './files.js';
import type { MailProvider } from './mail.js';

/** PUBLIC_URL is still the default (http://localhost:8080), or plain http on an address that is not this computer. */
export type PublicUrlWarning = 'default' | 'http';

/** TRUST_PROXY: off, on for every hop, or on for a list of addresses (the list itself is not shown). */
export type TrustProxyMode = 'off' | 'all' | 'list';

/**
 * Whether the app role is safe for row-level security. Anything but `ok` means it is not, and so does a check that failed:
 *   owner   the role owns (or can become the owner of) KinShip's tables, so their policies do not hold for it;
 *   bypass  the role is a superuser or has BYPASSRLS;
 *   error   the check could not run.
 */
export type AppRoleCheck = 'ok' | 'owner' | 'bypass' | 'error';

/** BACKUP_PASSPHRASE: set and usable, missing, or set but unusable (too short, or the example text). */
export type DeploymentPassphrase = 'set' | 'missing' | 'unusable';

/** The last time the api's job runner ran a job (since the api started; nothing is stored). */
export interface DeploymentJob {
  /** The job's name in the runner: backups, updates, files-sweep, mail. */
  name: string;
  lastStartedAt: string | null;
  lastEndedAt: string | null;
  /** null: not run yet since the api started, or running for the first time. */
  ok: boolean | null;
  /** The last run's error, cleaned (no secrets, no addresses, at most 300 characters); null when it ended without one. */
  error: string | null;
}

/** GET /api/admin/deployment (SuperAdmin only, never cached). */
export interface DeploymentStatus {
  versions: {
    /** The version the web container last reported; null until it has. */
    web: string | null;
    api: string;
    schema: number | null;
    commit: string;
    buildDate: string;
  };
  site: {
    publicUrl: string;
    publicUrlWarning: PublicUrlWarning | null;
    trustProxy: TrustProxyMode;
    /** PUBLIC_URL is https but this very request reached the api as plain http: the session cookie was not marked Secure. */
    httpsNotSeen: boolean;
  };
  database: {
    /** The Postgres server version ("18.1"); null when it could not be read. */
    version: string | null;
    /** True only when the check ran and found the app role safe. */
    appRoleSafe: boolean;
    appRole: AppRoleCheck;
  };
  files: {
    state: FilesState;
    keyId: string | null;
    folder: string;
  };
  /** null when the api runs without the backup service (never in the shipped image). */
  backups: {
    enabled: boolean;
    folder: string;
    schedule: BackupSchedule;
    /** "HH:MM" in `timeZone`; the weekday (0 is Sunday) matters only for a weekly schedule. */
    time: string;
    weekday: number;
    timeZone: string;
    passphrase: DeploymentPassphrase;
  } | null;
  mail: {
    provider: MailProvider;
    from: string | null;
    queued: number;
    failedLastWeek: number;
  };
  updateCheck: { enabled: boolean };
  /** Single sign-on (step 56c): never the secret or a discovery document. */
  sso: {
    enabled: boolean;
    /** The issuer's host name only. */
    issuerHost: string | null;
    redirectUri: string;
    /** How the api's last discovery went (it runs at start and again after an hour); unknown while off or not yet run. */
    discovery: 'ok' | 'failed' | 'unknown';
    discoveryAt: string | null;
  };
  jobs: DeploymentJob[];
}

export const DEPLOYMENT_ROUTES = [{ method: 'GET', path: '/api/admin/deployment', access: 'superadmin' }] as const;
