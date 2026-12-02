// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Admin → Sign-in & SSO (step 56c, ADR 0044). SuperAdmin only, never cached. A read-only status, since the settings live in
// .env: on or off, the issuer, the provider name, the redirect URI, the group names, and whether the signed-in SuperAdmin has
// the break glass ready (a local password and an authenticator). The client secret is never answered, only whether one is
// set. "Test discovery" fetches the issuer's discovery document afresh and says whether it names the issuer exactly and
// advertises groups; its error text is cleaned of every secret. The account events come from GET /api/admin/account-events.
import type { SsoAdminStatus, SsoDiscoveryReport } from '@kinship/shared';
import { sql } from 'kysely';
import type { FastifyInstance } from 'fastify';
import { requireSuperAdmin } from '../auth/guards.js';
import { testDiscovery } from '../auth/oidc.js';
import { totpStatus } from '../auth/totp.js';
import type { OidcConfig } from '../config.js';
import type { Database } from '../db.js';
import type { Kysely } from 'kysely';
import { notFound } from '../errors.js';

export interface SsoAdminDeps {
  db: Kysely<Database>;
  config: OidcConfig;
  publicUrl: string;
  /** Every secret of the install, to clean error texts (config.ts secretTexts). */
  secrets: string[];
  /** The fetch for "Test discovery" (tests: the mock provider's). */
  fetch?: typeof fetch;
  requestLimit: { max: number; timeWindow: string };
}

const EMPTY_GROUPS = { superadmin: [], familyadmin: [], member: [], user: [] };

export function registerSsoAdminRoutes(app: FastifyInstance, deps: SsoAdminDeps): void {
  const { config } = deps;
  app.addHook('onRequest', async (request) => {
    requireSuperAdmin(request);
  });
  app.addHook('onSend', async (_request, reply) => {
    void reply.header('Cache-Control', 'no-store');
  });
  const limited = { config: { rateLimit: deps.requestLimit } };
  const issuer = config.enabled ? config.issuer : (config.present?.issuer ?? null);
  const groupsClaim = config.enabled ? config.groupsClaim : (config.present?.groupsClaim ?? 'groups');

  app.get('/api/admin/sso', limited, async (request): Promise<SsoAdminStatus> => {
    const user = request.user!;
    const tokenHash = request.sessionTokenHash;
    const hasLocalPassword = await request.withTransaction(async (trx) => {
      const row = await sql<{ has_local_password: boolean | null }>`
        select has_local_password from kinship_auth.sso_account_flags(${issuer}) where user_id = ${user.id}`.execute(
        trx,
      );
      return row.rows[0]?.has_local_password === true;
    });
    const hasAuthenticator = tokenHash ? (await totpStatus(deps.db, tokenHash)) !== undefined : false;
    const present = config.enabled ? null : config.present;
    return {
      enabled: config.enabled,
      issuer,
      providerName: config.enabled ? config.providerName : (present?.providerName ?? null),
      redirectUri: `${deps.publicUrl}/api/auth/oidc/callback`,
      clientIdSet: config.enabled ? true : (present?.clientIdSet ?? false),
      clientSecretSet: config.enabled ? true : (present?.clientSecretSet ?? false),
      scopes: config.enabled ? config.scopes : null,
      groupsClaim,
      groups: config.enabled ? config.groups : (present?.groups ?? EMPTY_GROUPS),
      mapping: config.enabled
        ? config.mapping
        : Object.values(present?.groups ?? EMPTY_GROUPS).some((names) => names.length > 0),
      you: { hasLocalPassword, hasAuthenticator },
    };
  });

  app.post(
    '/api/admin/sso/test-discovery',
    { ...limited, schema: { body: { type: 'object', additionalProperties: false, properties: {} } } },
    async (request): Promise<SsoDiscoveryReport> => {
      if (!issuer) throw notFound('sso_not_configured');
      const report = await testDiscovery({
        issuer,
        groupsClaim,
        secrets: deps.secrets,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      request.log.info({ ok: report.ok }, 'single sign-on: discovery tested');
      return report;
    },
  );
}
