// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Signing in through the provider (step 56, ADR 0044). Two routes, both public:
//   POST /api/auth/oidc/start     (X-KinShip-Request and Origin, as every POST) → { url } of the provider, and the flow cookie.
//                                 An invitation's token comes in the BODY and is kept here as its hash, beside the state: it is
//                                 never in a URL, a cookie or the redirect address.
//   GET  /api/auth/oidc/callback  the provider sends the browser back here. It always clears the flow cookie and always answers
//                                 with a redirect to a page of the web: the page asked for, or /login?sso_error=<code>.
import type { OidcStartRequest, OidcStartResponse, SsoError } from '@kinship/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { GuardSet } from '../auth/limiter.js';
import { lookupLink } from '../auth/links.js';
import { FLOW_COOKIE, FLOW_COOKIE_PATH, FLOW_TTL_MS, OidcError, safeReturnPath } from '../auth/oidc.js';
import type { OidcService } from '../auth/oidc.js';
import { ssoSignIn } from '../auth/sso-store.js';
import { deleteSession } from '../auth/store.js';
import { generateSessionToken, hashToken } from '../auth/tokens.js';
import type { GroupRole } from '../config.js';
import { ApiError, fromDatabaseError } from '../errors.js';
import { withUserTransaction } from '../request-context.js';
import { setSessionCookie } from './auth.js';
import { retrySeconds, sleep } from './shared.js';
import type { RouteDeps } from './shared.js';
import type { Kysely } from 'kysely';
import type { Database } from '../db.js';

const ROLE_RANK: Record<GroupRole, number> = { superadmin: 4, familyadmin: 3, member: 2, user: 1 };

/** The highest of the roles the groups give; User when there are none. */
export function highestRole(roles: readonly GroupRole[]): GroupRole {
  return roles.reduce<GroupRole>((best, role) => (ROLE_RANK[role] > ROLE_RANK[best] ? role : best), 'user');
}

async function readRole(db: Kysely<Database>, userId: string): Promise<GroupRole | undefined> {
  const row = await withUserTransaction(db, userId, (trx) =>
    trx.selectFrom('users').select('role').where('id', '=', userId).executeTakeFirst(),
  );
  return row?.role;
}

export function registerOidcRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { db, limiters, failureDelayMs, requestLimit, sessions } = deps;

  /**
   * The role read back after a sign-in with group mapping on, against what the groups give. sso_sign_in has already written the
   * event; this is the warning in the log (classes and roles only, never an email or a group name). It can tell "the role was
   * kept higher than the groups say" (the last SuperAdmin kept, or a lowering held at the first link by email; the log cannot
   * tell which, the account events can) from "the groups say SuperAdmin but the account is not one yet" (no local password or
   * authenticator).
   */
  const warnWhenRoleKept = async (request: FastifyRequest, userId: string, groupRoles: GroupRole[]) => {
    const role = await readRole(db, userId);
    if (!role) return;
    const mapped = highestRole(groupRoles);
    if (ROLE_RANK[role] > ROLE_RANK[mapped]) {
      request.log.warn(
        { role, groupRole: mapped },
        'single sign-on: the role was kept higher than the groups give (the last SuperAdmin, or held at the first link)',
      );
    } else if (mapped === 'superadmin' && role !== 'superadmin') {
      request.log.info(
        { role },
        'single sign-on: the groups give SuperAdmin, which waits for a local password and an authenticator',
      );
    }
  };

  app.addHook('onSend', async (_request, reply) => {
    void reply.header('Cache-Control', 'no-store');
  });

  const clearFlowCookie = (request: FastifyRequest, reply: FastifyReply) =>
    void reply.clearCookie(FLOW_COOKIE, {
      path: FLOW_COOKIE_PATH,
      httpOnly: true,
      sameSite: 'lax',
      secure: request.protocol === 'https',
    });

  const tooMany = (reply: FastifyReply, retryAfterMs: number) => {
    const seconds = retrySeconds(retryAfterMs);
    return reply
      .code(429)
      .header('Retry-After', String(seconds))
      .send({ error: 'rate_limited', retryAfterSeconds: seconds });
  };

  app.post(
    '/api/auth/oidc/start',
    {
      config: { rateLimit: requestLimit },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            returnTo: { type: 'string', maxLength: 2048 },
            invite: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
      },
    },
    async (request, reply): Promise<OidcStartResponse | undefined> => {
      const oidc = deps.oidc;
      if (!oidc) return reply.code(404).send({ error: 'sso_off' });
      // Its own limit per address (every start counts), in front of the bounded flow store.
      const guards = new GuardSet([{ limiter: limiters.oidcStartIp, key: request.ip }]);
      const verdict = guards.check();
      if (verdict.action === 'block') return tooMany(reply, verdict.retryAfterMs);
      guards.recordFailure();

      const body = (request.body ?? {}) as OidcStartRequest;
      let inviteTokenHash: string | null = null;
      if (body.invite !== undefined) {
        // A bad invitation is found now, with the link limiters, not after the trip to the provider.
        const linkGuards = new GuardSet([
          { limiter: limiters.linkIp, key: request.ip },
          { limiter: limiters.linkGlobal, key: 'links' },
        ]);
        const linkVerdict = linkGuards.check();
        if (linkVerdict.action === 'block') return tooMany(reply, linkVerdict.retryAfterMs);
        if (linkVerdict.action === 'delay') await deps.pause(linkVerdict.ms);
        inviteTokenHash = hashToken(body.invite.trim());
        const link = await lookupLink(db, inviteTokenHash);
        if (!link || link.kind !== 'invite') {
          linkGuards.recordFailure();
          await sleep(failureDelayMs);
          return reply.code(404).send({ error: 'invalid_link' });
        }
      }

      let started: { url: string; cookie: string };
      try {
        started = await oidc.start({ ip: request.ip, returnTo: safeReturnPath(body.returnTo), inviteTokenHash });
      } catch (error) {
        if (error instanceof OidcError) return reply.code(503).send({ error: 'sso_unavailable' });
        throw error;
      }
      void reply.setCookie(FLOW_COOKIE, started.cookie, {
        httpOnly: true,
        sameSite: 'lax',
        secure: request.protocol === 'https',
        path: FLOW_COOKIE_PATH,
        maxAge: FLOW_TTL_MS / 1000,
      });
      return { url: started.url };
    },
  );

  app.get('/api/auth/oidc/callback', { config: { rateLimit: requestLimit } }, async (request, reply) => {
    const cookie = request.cookies[FLOW_COOKIE];
    clearFlowCookie(request, reply);
    const fail = (code: SsoError) => reply.redirect(`/login?sso_error=${code}`, 303);
    const oidc = deps.oidc;
    if (!oidc) return fail('sso_unavailable');

    let result: Awaited<ReturnType<OidcService['finish']>>;
    try {
      result = await oidc.finish(cookie, request.url);
    } catch (error) {
      if (error instanceof OidcError) {
        request.log.warn({ failure: error.failure, reason: error.reason }, 'single sign-on: a sign-in failed');
        return fail(error.failure);
      }
      request.log.warn(
        { errorClass: error instanceof Error ? error.name : typeof error },
        'single sign-on: a sign-in failed',
      );
      return fail('sso_failed');
    }

    const { identity, flow } = result;
    // Group mapping (step 56b): the roles the groups give, every time; the database picks the highest and applies the
    // SuperAdmin rule and the holds. Off: the role is never touched and nothing is stored.
    const groupRoles = oidc.mapping ? oidc.rolesFor(identity.groups) : null;
    const token = generateSessionToken();
    let signedIn: Awaited<ReturnType<typeof ssoSignIn>>;
    try {
      signedIn = await ssoSignIn(db, {
        issuer: identity.issuer,
        subject: identity.subject,
        email: identity.email,
        emailVerified: identity.emailVerified,
        displayName: identity.name,
        inviteTokenHash: flow.inviteTokenHash,
        mapping: oidc.mapping,
        groupRoles,
        tokenHash: hashToken(token),
        idleSeconds: sessions.idleSeconds,
        maxSeconds: sessions.maxSeconds,
      });
    } catch (error) {
      const known = error instanceof ApiError ? error : fromDatabaseError(error);
      if (known?.code === 'invalid_link') return fail('invalid_invitation');
      throw error;
    }
    if (signedIn.outcome !== 'signed_in' || !signedIn.userId || !signedIn.expiresAt) {
      request.log.info({ outcome: signedIn.outcome }, 'single sign-on: a sign-in was refused');
      return fail(signedIn.outcome === 'signed_in' ? 'sso_failed' : signedIn.outcome);
    }

    if (groupRoles !== null) await warnWhenRoleKept(request, signedIn.userId, groupRoles);

    // A session this browser had before (another account, or a pending one) ends: one browser, one session.
    const previous = request.sessionTokenHash ?? request.pending?.tokenHash;
    if (previous) await deleteSession(db, previous);
    setSessionCookie(request, reply, token, signedIn.expiresAt);
    return reply.redirect(flow.returnTo, 303);
  });
}
