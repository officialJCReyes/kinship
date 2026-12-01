// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The two-step routes (step 55, ADR 0043). They are the only routes a half-signed-in session reaches (with sign-out and
// GET /api/auth/me): the code step, and setting up an authenticator. Each success ends the half-signed-in session and starts a
// full one with a NEW token, so a cookie planted before the code is worth nothing after it.
import { normalizeRecoveryCode } from '@kinship/shared';
import type {
  TotpCodeRequest,
  TotpEnrolConfirmed,
  TotpEnrolStart,
  TotpRecoveryCodes,
  TotpReplaceRequest,
  TotpSignedIn,
  TotpStatus,
} from '@kinship/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { GuardSet } from '../auth/limiter.js';
import { findLogin } from '../auth/store.js';
import { getDummyHash, MAX_PASSWORD_LENGTH, verifyPassword } from '../auth/passwords.js';
import { generateSessionToken, hashToken } from '../auth/tokens.js';
import {
  acceptTotpStep,
  beginEnrolment,
  beginReplacement,
  checkSignedInFactor,
  checkTotpCode,
  confirmEnrolment,
  newRecoveryCodes,
  newTotpSecret,
  pendingEnrolment,
  recoveryCodeHash,
  regenerateRecoveryCodes,
  totpForSession,
  totpStatus,
  totpUri,
  useRecoveryCode,
} from '../auth/totp.js';
import {
  sessionAuthMethod,
  ssoAccountState,
  ssoBeginTotpSetup,
  ssoConfirmTotpSetup,
  ssoPendingTotpSetup,
} from '../auth/sso-store.js';
import { readMe, requireUser, setSessionCookie } from './auth.js';
import { passwordGuards, retrySeconds, sleep } from './shared.js';
import type { RouteDeps } from './shared.js';

const codeBody = {
  type: 'object',
  required: ['code'],
  additionalProperties: false,
  // 6 digits, or a recovery code typed with spaces or dashes.
  properties: { code: { type: 'string', maxLength: 64 } },
};

export function registerTotpRoutes(app: FastifyInstance, deps: RouteDeps & { now: () => number }): void {
  const { db, limiters, failureDelayMs, pause, requestLimit, sessions, now } = deps;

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

  // --- Single sign-on (step 56b, ADR 0044): an authenticator set up from an SSO session -----------------------------------
  // For the break glass: an SSO account that is a SuperAdmin, or whose groups at THIS sign-in say SuperAdmin, sets up its first
  // authenticator after its local password. Neither is ever asked at an SSO sign-in; both are for the local sign-in after
  // OIDC_ENABLED=false. Confirming makes the account a SuperAdmin at once when this session's groups say so (the database
  // reads only this session's groups, never ones stored on the identity). Wrong codes are limited per session (5 in 15
  // minutes), as at enrolment, and there is no switch to turn the limit off.

  /** The signed-in SSO session, or the answer already sent. */
  const ssoSession = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user;
    const tokenHash = request.sessionTokenHash;
    if (!user || !tokenHash) {
      await reply.code(401).send({ error: 'unauthenticated' });
      return null;
    }
    if ((await sessionAuthMethod(db, tokenHash)) !== 'oidc') {
      await reply.code(403).send({ error: 'sso_session_required' });
      return null;
    }
    return { user, tokenHash };
  };

  app.post(
    '/api/auth/totp/setup',
    {
      config: { rateLimit: requestLimit },
      onRequest: requireUser,
      schema: { body: { type: 'object', additionalProperties: false, properties: {} } },
    },
    async (request, reply): Promise<TotpEnrolStart | undefined> => {
      const who = await ssoSession(request, reply);
      if (!who) return;
      const state = await ssoAccountState(db, who.tokenHash);
      if (!state) return reply.code(401).send({ error: 'unauthenticated' });
      if (state.passwordHash === null) return reply.code(403).send({ error: 'local_password_required' });
      const secret = newTotpSecret();
      // Refused for an account that has an authenticator already (My settings → Set up a new authenticator replaces one), or
      // that is not a SuperAdmin and whose groups do not say SuperAdmin.
      if (!(await ssoBeginTotpSetup(db, who.tokenHash, secret))) return reply.code(403).send({ error: 'forbidden' });
      return { secret, uri: totpUri(secret, who.user.email) };
    },
  );

  app.post(
    '/api/auth/totp/setup/confirm',
    { config: { rateLimit: requestLimit }, onRequest: requireUser, schema: { body: codeBody } },
    async (request, reply): Promise<TotpEnrolConfirmed | undefined> => {
      const who = await ssoSession(request, reply);
      if (!who) return;
      const guards = new GuardSet([{ limiter: limiters.enrolSession, key: who.tokenHash }]);
      const verdict = guards.check();
      if (verdict.action === 'block') return tooMany(reply, verdict.retryAfterMs);

      const setup = await ssoPendingTotpSetup(db, who.tokenHash);
      if (!setup) return reply.code(400).send({ error: 'enrolment_not_started' });
      const step = checkTotpCode(setup.secret, (request.body as TotpCodeRequest).code.trim(), now(), null);
      if (step === null) return wrongCode(guards, reply);

      const codes = await newRecoveryCodes();
      const fresh = newToken();
      const confirmed = await ssoConfirmTotpSetup(db, {
        tokenHash: who.tokenHash,
        pendingSecret: setup.secret,
        step,
        codes: codes.stored,
        newTokenHash: fresh.tokenHash,
        idleSeconds: sessions.idleSeconds,
        maxSeconds: sessions.maxSeconds,
      });
      if (!confirmed) return reply.code(400).send({ error: 'enrolment_not_started' });
      setSessionCookie(request, reply, fresh.token, confirmed.expiresAt);
      if (confirmed.promoted) {
        request.log.warn(
          { event: 'superadmin_granted', account: who.user.id },
          'single sign-on: a group made a SuperAdmin',
        );
      }
      const me = await readMe(db, who.user.id);
      if (!me) return reply.code(401).send({ error: 'unauthenticated' });
      return { recoveryCodes: codes.shown, me };
    },
  );

  // --- My settings (step 55c): a signed-in SuperAdmin -------------------------------------------------------------------
  // Each route needs a full session (a pending one gets 401 like everywhere else) of a SuperAdmin with a live authenticator
  // (anyone else: 403). Every code typed here counts against the same two limiters as the code step (5 wrong per address and
  // account in 15 minutes, 10 per account an hour), so My settings is no way around them, and a blocked account cannot make new
  // recovery codes or a new authenticator until the block ends (or `kinship reset-totp`).

  /** The two code-step limiters, for the signed-in account at this address. */
  const codeGuards = (request: FastifyRequest, userId: string) =>
    new GuardSet([
      { limiter: limiters.totpPair, key: `${request.ip}\n${userId}` },
      { limiter: limiters.totpAccount, key: userId },
    ]);

  /** The signed-in SuperAdmin's session, or the answer already sent. */
  const signedInSuperAdmin = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user;
    const tokenHash = request.sessionTokenHash;
    if (!user || !tokenHash) {
      await reply.code(401).send({ error: 'unauthenticated' });
      return null;
    }
    if (user.role !== 'superadmin' || !(await totpStatus(db, tokenHash))) {
      await reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return { user, tokenHash };
  };

  const verifyRecovery = async (hash: string | undefined, plain: string) =>
    verifyPassword(hash ?? (await getDummyHash()), plain).then((ok) => ok && hash !== undefined);

  app.get(
    '/api/auth/totp/status',
    { config: { rateLimit: requestLimit }, onRequest: requireUser },
    async (request, reply): Promise<TotpStatus | undefined> => {
      const tokenHash = request.sessionTokenHash;
      if (!request.user || !tokenHash) return reply.code(401).send({ error: 'unauthenticated' });
      const status = request.user.role === 'superadmin' ? await totpStatus(db, tokenHash) : undefined;
      if (!status) return reply.code(403).send({ error: 'forbidden' });
      return {
        enabled: true,
        since: status.since.toISOString(),
        recoveryCodesLeft: status.codesLeft,
        replacementPending: status.replacementPending,
      };
    },
  );

  // Ten new recovery codes in place of all the old ones, shown once. Proof: a current code or an unused recovery code (which
  // is spent with the change, like the old ones).
  app.post(
    '/api/auth/totp/recovery-codes',
    { config: { rateLimit: requestLimit }, onRequest: requireUser, schema: { body: codeBody } },
    async (request, reply): Promise<TotpRecoveryCodes | undefined> => {
      const who = await signedInSuperAdmin(request, reply);
      if (!who) return;
      const guards = codeGuards(request, who.user.id);
      const verdict = guards.check();
      if (verdict.action === 'block') return tooMany(reply, verdict.retryAfterMs);

      const typed = (request.body as TotpCodeRequest).code;
      const factor = await checkSignedInFactor(db, who.tokenHash, typed, now(), verifyRecovery);
      if (!factor) return wrongCode(guards, reply);
      const codes = await newRecoveryCodes();
      if (!(await regenerateRecoveryCodes(db, { tokenHash: who.tokenHash, factor, codes: codes.stored }))) {
        return wrongCode(guards, reply);
      }
      guards.reset(limiters.totpPair);
      return { recoveryCodes: codes.shown };
    },
  );

  // "Set up a new authenticator": the password and a current code (or a recovery code). The answer is a new secret, kept as the
  // PENDING one: the old authenticator keeps working until the new app's first code is confirmed below, so giving up half-way
  // changes nothing. A wrong password counts against the password limiters (as Change password), a wrong code against the
  // code-step limiters.
  app.post(
    '/api/auth/totp/replace',
    {
      config: { rateLimit: requestLimit },
      onRequest: requireUser,
      schema: {
        body: {
          type: 'object',
          required: ['password', 'code'],
          additionalProperties: false,
          properties: {
            password: { type: 'string', maxLength: MAX_PASSWORD_LENGTH },
            code: { type: 'string', maxLength: 64 },
          },
        },
      },
    },
    async (request, reply): Promise<TotpEnrolStart | undefined> => {
      const who = await signedInSuperAdmin(request, reply);
      if (!who) return;
      const body = request.body as TotpReplaceRequest;
      const passwords = passwordGuards(limiters, request, who.user.id);
      const codes = codeGuards(request, who.user.id);
      const passwordVerdict = passwords.check();
      if (passwordVerdict.action === 'block') return tooMany(reply, passwordVerdict.retryAfterMs);
      const codeVerdict = codes.check();
      if (codeVerdict.action === 'block') return tooMany(reply, codeVerdict.retryAfterMs);
      if (passwordVerdict.action === 'delay') await pause(passwordVerdict.ms);

      const login = await findLogin(db, who.user.email);
      if (!login || login.userId !== who.user.id || !(await verifyPassword(login.passwordHash, body.password))) {
        passwords.recordFailure();
        await sleep(failureDelayMs);
        return reply.code(400).send({ error: 'invalid_current_password' });
      }
      passwords.reset(limiters.passwordSession);

      const factor = await checkSignedInFactor(db, who.tokenHash, body.code, now(), verifyRecovery);
      if (!factor) return wrongCode(codes, reply);
      const secret = newTotpSecret();
      if (!(await beginReplacement(db, { tokenHash: who.tokenHash, factor, secret }))) return wrongCode(codes, reply);
      codes.reset(limiters.totpPair);
      return { secret, uri: totpUri(secret, who.user.email) };
    },
  );

  // The new app's first code. Correct: in one statement the new secret replaces the old one, the recovery codes are replaced
  // by ten new ones (as at enrolment; the old ones stop working), and this browser gets a new cookie. Wrong: counts against the
  // code-step limiters; the old authenticator still works.
  app.post(
    '/api/auth/totp/replace/confirm',
    { config: { rateLimit: requestLimit }, onRequest: requireUser, schema: { body: codeBody } },
    async (request, reply): Promise<TotpEnrolConfirmed | undefined> => {
      const who = await signedInSuperAdmin(request, reply);
      if (!who) return;
      const guards = codeGuards(request, who.user.id);
      const verdict = guards.check();
      if (verdict.action === 'block') return tooMany(reply, verdict.retryAfterMs);

      const replacement = await pendingEnrolment(db, who.tokenHash);
      if (!replacement) return reply.code(400).send({ error: 'enrolment_not_started' });
      const step = checkTotpCode(replacement.secret, (request.body as TotpCodeRequest).code.trim(), now(), null);
      if (step === null) return wrongCode(guards, reply);

      const codes = await newRecoveryCodes();
      const fresh = newToken();
      const expiresAt = await confirmEnrolment(db, {
        tokenHash: who.tokenHash,
        pendingSecret: replacement.secret,
        step,
        codes: codes.stored,
        newTokenHash: fresh.tokenHash,
        idleSeconds: sessions.idleSeconds,
        maxSeconds: sessions.maxSeconds,
      });
      if (!expiresAt) return reply.code(400).send({ error: 'enrolment_not_started' });
      guards.reset(limiters.totpPair);
      setSessionCookie(request, reply, fresh.token, expiresAt);
      const me = await readMe(db, who.user.id);
      if (!me) return reply.code(401).send({ error: 'unauthenticated' });
      return { recoveryCodes: codes.shown, me };
    },
  );
}
