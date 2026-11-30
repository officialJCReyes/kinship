// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The two-step routes (step 55, ADR 0043). They are the only routes a half-signed-in session reaches (with sign-out and
// GET /api/auth/me): the code step, and setting up an authenticator. Each success ends the half-signed-in session and starts a
// full one with a NEW token, so a cookie planted before the code is worth nothing after it.
import { normalizeRecoveryCode } from '@kinship/shared';
import type { TotpCodeRequest, TotpEnrolConfirmed, TotpEnrolStart, TotpSignedIn } from '@kinship/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { GuardSet } from '../auth/limiter.js';
import { getDummyHash, verifyPassword } from '../auth/passwords.js';
import { generateSessionToken, hashToken } from '../auth/tokens.js';
import {
  acceptTotpStep,
  beginEnrolment,
  checkTotpCode,
  confirmEnrolment,
  newRecoveryCodes,
  newTotpSecret,
  pendingEnrolment,
  recoveryCodeHash,
  totpForSession,
  totpUri,
  useRecoveryCode,
} from '../auth/totp.js';
import { readMe, setSessionCookie } from './auth.js';
import { retrySeconds, sleep } from './shared.js';
import type { RouteDeps } from './shared.js';

const codeBody = {
  type: 'object',
  required: ['code'],
  additionalProperties: false,
  // 6 digits, or a recovery code typed with spaces or dashes.
  properties: { code: { type: 'string', maxLength: 64 } },
};

export function registerTotpRoutes(app: FastifyInstance, deps: RouteDeps & { now: () => number }): void {
  const { db, limiters, failureDelayMs, requestLimit, sessions, now } = deps;

  app.addHook('onSend', async (_request, reply) => {
    void reply.header('Cache-Control', 'no-store');
  });

  const tooMany = (reply: FastifyReply, retryAfterMs: number) => {
    const seconds = retrySeconds(retryAfterMs);
    return reply
      .code(429)
      .header('Retry-After', String(seconds))
      .send({ error: 'rate_limited', retryAfterSeconds: seconds });
  };

  const wrongCode = async (guards: GuardSet, reply: FastifyReply) => {
    guards.recordFailure();
    await sleep(failureDelayMs);
    return reply.code(400).send({ error: 'invalid_code' });
  };

  /** A new full session for this browser: the new cookie. */
  const newToken = () => {
    const token = generateSessionToken();
    return { token, tokenHash: hashToken(token) };
  };

  const pendingIn = (request: FastifyRequest, stage: 'totp' | 'enrol') =>
    request.pending?.stage === stage ? request.pending : null;

  /** Only a session in this stage, refused before the body is checked. */
  const requireStage = (stage: 'totp' | 'enrol') => async (request: FastifyRequest, reply: FastifyReply) => {
    if (!pendingIn(request, stage)) await reply.code(401).send({ error: 'unauthenticated' });
  };

  // The code step: a 6-digit code from the authenticator app, or one of the recovery codes. Wrong ones count against the
  // address-and-account pair (5 in 15 minutes) and the account (10 an hour); both block, with Retry-After.
  app.post(
    '/api/auth/totp',
    { config: { rateLimit: requestLimit }, onRequest: requireStage('totp'), schema: { body: codeBody } },
    async (request, reply): Promise<TotpSignedIn | undefined> => {
      const pending = pendingIn(request, 'totp');
      if (!pending) return reply.code(401).send({ error: 'unauthenticated' });
      const guards = new GuardSet([
        { limiter: limiters.totpPair, key: `${request.ip}\n${pending.userId}` },
        { limiter: limiters.totpAccount, key: pending.userId },
      ]);
      const verdict = guards.check();
      if (verdict.action === 'block') return tooMany(reply, verdict.retryAfterMs);

      const typed = (request.body as TotpCodeRequest).code.trim();
      const fresh = newToken();
      const times = { idleSeconds: sessions.idleSeconds, maxSeconds: sessions.maxSeconds };

      if (/^\d{6}$/.test(typed)) {
        const totp = await totpForSession(db, pending.tokenHash);
        if (!totp) return reply.code(401).send({ error: 'unauthenticated' });
        const step = checkTotpCode(totp.secret, typed, now(), totp.lastStep);
        const expiresAt =
          step === null
            ? undefined
            : await acceptTotpStep(db, { tokenHash: pending.tokenHash, step, newTokenHash: fresh.tokenHash, ...times });
        if (!expiresAt) return wrongCode(guards, reply);
        guards.reset(limiters.totpPair);
        setSessionCookie(request, reply, fresh.token, expiresAt);
        return signedInAs(pending.userId, reply);
      }

      const recovery = normalizeRecoveryCode(typed);
      if (recovery === null) return wrongCode(guards, reply);
      const lookup = recovery.slice(0, 4);
      // One argon2 check per attempt, whether or not the lookup matched: the time says nothing about the lookup.
      const hash = await recoveryCodeHash(db, pending.tokenHash, lookup);
      const ok = await verifyPassword(hash ?? (await getDummyHash()), recovery);
      const used =
        hash && ok
          ? await useRecoveryCode(db, { tokenHash: pending.tokenHash, lookup, newTokenHash: fresh.tokenHash, ...times })
          : undefined;
      if (!used) return wrongCode(guards, reply);
      guards.reset(limiters.totpPair);
      setSessionCookie(request, reply, fresh.token, used.expiresAt);
      const me = await readMe(db, pending.userId);
      if (!me) return reply.code(401).send({ error: 'unauthenticated' });
      return { ...me, recoveryCodesLeft: used.codesLeft };
    },
  );

  async function signedInAs(userId: string, reply: FastifyReply): Promise<TotpSignedIn | undefined> {
    const me = await readMe(db, userId);
    if (!me) return reply.code(401).send({ error: 'unauthenticated' });
    return me;
  }

  // Setting up an authenticator, for a SuperAdmin who has none (enrol). Each call makes a new secret, shown once, and keeps it
  // as the pending one; nothing is live until the first code is confirmed. (Replacing an authenticator from My settings is
  // step 55c.)
  app.post(
    '/api/auth/totp/enrol',
    {
      config: { rateLimit: requestLimit },
      onRequest: requireStage('enrol'),
      schema: { body: { type: 'object', additionalProperties: false, properties: {} } },
    },
    async (request, reply): Promise<TotpEnrolStart | undefined> => {
      const pending = pendingIn(request, 'enrol');
      if (!pending) return reply.code(401).send({ error: 'unauthenticated' });
      const me = await readMe(db, pending.userId);
      if (!me) return reply.code(401).send({ error: 'unauthenticated' });
      const secret = newTotpSecret();
      if (!(await beginEnrolment(db, pending.tokenHash, secret))) {
        return reply.code(401).send({ error: 'unauthenticated' });
      }
      return { secret, uri: totpUri(secret, me.user.email) };
    },
  );

  // The first code from the new authenticator. Correct: two-step sign-in is on, the ten recovery codes are made and shown
  // once, and this session becomes a full one (a new cookie). Wrong codes are limited per session (5 in 15 minutes).
  app.post(
    '/api/auth/totp/enrol/confirm',
    { config: { rateLimit: requestLimit }, onRequest: requireStage('enrol'), schema: { body: codeBody } },
    async (request, reply): Promise<TotpEnrolConfirmed | undefined> => {
      const pending = pendingIn(request, 'enrol');
      if (!pending) return reply.code(401).send({ error: 'unauthenticated' });
      const guards = new GuardSet([{ limiter: limiters.enrolSession, key: pending.tokenHash }]);
      const verdict = guards.check();
      if (verdict.action === 'block') return tooMany(reply, verdict.retryAfterMs);

      const enrolment = await pendingEnrolment(db, pending.tokenHash);
      if (!enrolment) return reply.code(400).send({ error: 'enrolment_not_started' });
      const step = checkTotpCode(enrolment.secret, (request.body as TotpCodeRequest).code.trim(), now(), null);
      if (step === null) return wrongCode(guards, reply);

      const codes = await newRecoveryCodes();
      const fresh = newToken();
      const expiresAt = await confirmEnrolment(db, {
        tokenHash: pending.tokenHash,
        pendingSecret: enrolment.secret,
        step,
        codes: codes.stored,
        newTokenHash: fresh.tokenHash,
        idleSeconds: sessions.idleSeconds,
        maxSeconds: sessions.maxSeconds,
      });
      // Another tab started again meanwhile (a new pending secret): this code was for the old one.
      if (!expiresAt) return reply.code(400).send({ error: 'enrolment_not_started' });
      setSessionCookie(request, reply, fresh.token, expiresAt);
      const me = await readMe(db, pending.userId);
      if (!me) return reply.code(401).send({ error: 'unauthenticated' });
      return { recoveryCodes: codes.shown, me };
    },
  );
}
