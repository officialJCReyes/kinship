// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Deployment page (account menu, SuperAdmin only, never cached; ADR 0041): live facts about how this install runs, gathered
// from the services Admin already uses. It reads no new source of secrets. A key, a password or a passphrase is only "set" or
// "missing"; the database is its version and one yes or no about the app role, never a host, a user name or a connection
// string; the only paths are the files folder and the backups folder.
import type {
  AppRoleCheck,
  DeploymentPassphrase,
  DeploymentStatus,
  PassphraseState,
  TrustProxyMode,
} from '@kinship/shared';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';
import { requireSuperAdmin } from '../auth/guards.js';
import type { TrustProxy } from '../config.js';
import type { Database, UntypedDb } from '../db.js';
import type { FilesService } from '../files/state.js';
import type { JobRunner } from '../jobs/runner.js';
import type { MailService } from '../mail/outbox.js';
import { readUpdateSettings } from '../updates/settings.js';
import type { VersionInfo } from '../version.js';
import type { BackupService } from './backups.js';
import { publicUrlWarning, readMailStatus } from './mail-admin.js';
import type { RouteLimit } from './shared.js';

import type { OidcService } from '../auth/oidc.js';

export interface DeploymentDeps {
  version: VersionInfo;
  webVersion: () => string | null;
  publicUrl: string;
  trustProxy: TrustProxy;
  files: FilesService | undefined;
  backups: BackupService | undefined;
  mail: MailService | undefined;
  jobs: Pick<JobRunner, 'records'> | undefined;
  /** Single sign-on, when it is on (step 56c): its issuer host and how the last discovery went, nothing else. */
  oidc?: Pick<OidcService, 'issuer' | 'discoveryState'> | undefined;
}

/** The SSO card: on or off, the issuer's host, the redirect URI, how the last discovery went. */
export function deploymentSso(oidc: DeploymentDeps['oidc'], publicUrl: string): DeploymentStatus['sso'] {
  const state = oidc?.discoveryState() ?? { status: 'unknown' as const, at: null };
  let issuerHost: string | null;
  try {
    issuerHost = oidc ? new URL(oidc.issuer).host : null;
  } catch {
    issuerHost = null;
  }
  return {
    enabled: oidc !== undefined,
    issuerHost,
    redirectUri: `${publicUrl}/api/auth/oidc/callback`,
    discovery: state.status,
    discoveryAt: state.at === null ? null : new Date(state.at).toISOString(),
  };
}

export function trustProxyMode(value: TrustProxy): TrustProxyMode {
  if (value === true) return 'all';
  if (value === false) return 'off';
  return value.length === 0 ? 'off' : 'list';
}

export function passphraseOf(state: PassphraseState): DeploymentPassphrase {
  if (state === 'ok') return 'set';
  if (state === 'missing') return 'missing';
  return 'unusable';
}

/** "18.1 (Debian 18.1-1.pgdg13+1)" becomes "18.1": the build text says nothing useful and can name the host's distribution. */
export function serverVersion(raw: string | undefined): string | null {
  const match = raw?.match(/^\d+(\.\d+)*/);
  return match ? match[0] : null;
}

interface RoleRow {
  rolsuper: boolean;
  rolbypassrls: boolean;
  owns: boolean;
}

/** What the role row says. No row at all (the role is gone?) is not safe. */
export function classifyAppRole(row: RoleRow | undefined): AppRoleCheck {
  if (!row) return 'error';
  if (row.rolsuper || row.rolbypassrls) return 'bypass';
  if (row.owns) return 'owner';
  return 'ok';
}

/**
 * Is the role this connection runs as safe for row-level security? It must not be a superuser, must not have BYPASSRLS, and must
 * not own, or be able to become the owner of, any table, view or sequence in KinShip's schema (an owner is not bound by the
 * policies unless they are forced). Any error answers 'error', which the page shows as "not safe": the check fails closed.
 */
export async function checkAppRole(db: Kysely<Database> | Transaction<Database> | UntypedDb): Promise<AppRoleCheck> {
  try {
    const result = await sql<RoleRow>`
      select r.rolsuper, r.rolbypassrls,
             exists (
               select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public' and pg_has_role(current_user, c.relowner, 'MEMBER')
             ) as owns
      from pg_roles r where r.rolname = current_user`.execute(db);
    return classifyAppRole(result.rows[0]);
  } catch {
    return 'error';
  }
}

const isoOrNull = (value: Date | null): string | null => (value === null ? null : value.toISOString());

export function registerDeploymentRoutes(app: FastifyInstance, limit: RouteLimit, deps: DeploymentDeps): void {
  app.addHook('onRequest', async (request) => {
    requireSuperAdmin(request);
  });
  app.addHook('onSend', async (_request, reply) => {
    void reply.header('Cache-Control', 'no-store');
  });

  app.get('/api/admin/deployment', { config: limit }, async (request): Promise<DeploymentStatus> => {
    // The role check runs in a transaction of its own, so an error there cannot spoil the other reads (and fails closed).
    const appRole = await request.withTransaction((trx) => checkAppRole(trx)).catch(() => 'error' as const);
    const read = await request.withTransaction(async (trx) => {
      const pg = await sql<{ v: string }>`select current_setting('server_version') as v`.execute(trx);
      const schema = await sql<{ n: number }>`select schema_number as n from schema_info`.execute(trx);
      const mail = await readMailStatus(trx);
      const updates = await readUpdateSettings(trx);
      return { pg: pg.rows[0]?.v, schema: schema.rows[0]?.n ?? null, mail, updates };
    });
    const files = deps.files ? await deps.files.refresh() : { state: 'key_missing' as const, keyId: null };
    const backup = deps.backups ? await deps.backups.scheduler.status() : null;
    const mailConfig = deps.mail?.config ?? { provider: 'off' as const };
    const https = deps.publicUrl.startsWith('https://');
    return {
      versions: {
        web: deps.webVersion(),
        api: deps.version.version,
        schema: read.schema,
        commit: deps.version.commit,
        buildDate: deps.version.buildDate,
      },
      site: {
        publicUrl: deps.publicUrl,
        publicUrlWarning: publicUrlWarning(deps.publicUrl, true),
        trustProxy: trustProxyMode(deps.trustProxy),
        // The same test the session cookie uses for its Secure flag (routes/auth.ts).
        httpsNotSeen: https && request.protocol !== 'https',
      },
      database: { version: serverVersion(read.pg), appRoleSafe: appRole === 'ok', appRole },
      files: { state: files.state, keyId: files.keyId, folder: deps.files?.dir ?? '' },
      backups:
        backup && deps.backups
          ? {
              enabled: backup.enabled,
              folder: deps.backups.dir,
              schedule: backup.settings.schedule,
              time: backup.settings.time,
              weekday: backup.settings.weekday,
              timeZone: backup.settings.timeZone,
              passphrase: passphraseOf(backup.passphrase),
            }
          : null,
      mail: {
        provider: mailConfig.provider,
        from: mailConfig.provider === 'off' ? null : mailConfig.from,
        queued: Number(read.mail?.queued ?? 0),
        failedLastWeek: Number(read.mail?.failedLastWeek ?? 0),
      },
      updateCheck: { enabled: read.updates.check },
      sso: deploymentSso(deps.oidc, deps.publicUrl),
      jobs: (deps.jobs?.records() ?? []).map((job) => ({
        name: job.name,
        lastStartedAt: isoOrNull(job.lastStartedAt),
        lastEndedAt: isoOrNull(job.lastEndedAt),
        ok: job.lastEndedAt === null ? null : job.lastError === null,
        error: job.lastError,
      })),
    };
  });
}
