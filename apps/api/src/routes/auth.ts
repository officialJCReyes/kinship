// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseUserSettings } from '@kinship/shared';
import type {
  AuthOptions,
  ChangePasswordRequest,
  LocalPasswordRequest,
  LoginRequest,
  MeResponse,
  ResetRequest,
  SessionStage,
  SignInNext,
  SignInResult,
  SuperAdminByGroup,
  ResetRequestAccepted,
  UpdateMeRequest,
  UserSettings,
} from '@kinship/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Database } from '../db.js';
import {
  changePassword,
  createSession,
  deleteSession,
  findLogin,
  resolveSession,
  updatePasswordHash,
} from '../auth/store.js';
import {
  getDummyHash,
  hashPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  needsRehash,
  verifyPassword,
} from '../auth/passwords.js';
import { GuardSet } from '../auth/limiter.js';
import { requestPasswordReset } from '../auth/links.js';
import { generateLinkToken, generateSessionToken, hashToken } from '../auth/tokens.js';
import { mailReady, queuePasswordChanged, queueReset, resetByEmailAvailable } from '../mail/flows.js';
import { withUserTransaction } from '../request-context.js';
import { sessionAuthMethod, ssoAccountState, ssoSetLocalPassword } from '../auth/sso-store.js';
import { isValidEmail, LOCAL_SIGN_IN_DISABLED, normalizeEmail, passwordGuards, retrySeconds, sleep } from './shared.js';
import type { RouteDeps } from './shared.js';

export const SESSION_COOKIE = 'kinship_session';

/** HttpOnly, SameSite=Lax, and Secure whenever the request came in over HTTPS. */
export function setSessionCookie(request: FastifyRequest, reply: FastifyReply, token: string, expiresAt: Date): void {
  void reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: request.protocol === 'https',
    path: '/',
    expires: expiresAt,
  });
}

/**
 * Starts a session for a user and sets the cookie. Every way of signing in calls this (password, setup, an invitation or a
 * set-password link), and the database decides the stage (migration 0029): a SuperAdmin's session waits for a code, or for an
 * authenticator to be set up, before it is a full one (ADR 0043). The caller answers with `signedIn` below.
 */
export async function startSession(
  deps: Pick<RouteDeps, 'db' | 'sessions'>,
  request: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): Promise<SessionStage> {
  const token = generateSessionToken();
  const session = await createSession(deps.db, {
    userId,
    tokenHash: hashToken(token),
    idleSeconds: deps.sessions.idleSeconds,
    maxSeconds: deps.sessions.maxSeconds,
  });
  setSessionCookie(request, reply, token, session.expiresAt);
  return session.stage;
}

/** The answer once a session started: the account when it is a full session, otherwise what comes next. */
export async function signedIn(
  db: Kysely<Database>,
  userId: string,
  stage: SessionStage,
): Promise<SignInResult | undefined> {
  if (stage !== 'full') return { next: stage } satisfies SignInNext;
  // Read the signed-in person back through row-level security, as every other request does.
  return readMe(db, userId);
}

/** Refuses a request without a full session before its body is even checked (onRequest), as the signed-in scope does. */
export async function requireUser(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!request.user) await reply.code(401).send({ error: 'unauthenticated' });
}

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { db, limiters, failureDelayMs, pause, requestLimit } = deps;

  app.post(
    '/api/auth/login',
    {
      config: { rateLimit: requestLimit },
      schema: {
        body: {
          type: 'object',
          required: ['email', 'password'],
          additionalProperties: false,
          properties: {
            email: { type: 'string', maxLength: 320 },
            password: { type: 'string', maxLength: MAX_PASSWORD_LENGTH },
          },
        },
      },
    },
    async (request, reply) => {
      // Single sign-on is on: no local sign-in for anyone, before the limiters and before any database read (ADR 0044).
      if (deps.ssoOnly()) return reply.code(403).send(LOCAL_SIGN_IN_DISABLED);
      const body = request.body as LoginRequest;
      const email = normalizeEmail(body.email);
      const ipKey = request.ip;

      // ADR 0042: a pair (this address and this account) and the address block; the account only slows down, so
      // failures from elsewhere never refuse the owner's correct password from a quiet address. The keys use the
      // normalised email whether or not an account exists, and nothing here reads the database.
      const guards = new GuardSet([
        { limiter: limiters.loginPair, key: `${ipKey}\n${email}` },
        { limiter: limiters.loginIp, key: ipKey },
        { limiter: limiters.loginAccount, key: email },
      ]);
      const verdict = guards.check();
      if (verdict.action === 'block') {
        const seconds = retrySeconds(verdict.retryAfterMs);
        return reply
          .code(429)
          .header('Retry-After', String(seconds))
          .send({ error: 'rate_limited', retryAfterSeconds: seconds });
      }
      // Before the password is checked, so the wait is the same for a right and a wrong one.
      if (verdict.action === 'delay') await pause(verdict.ms);

      // Unknown email and wrong password must look and take the same: verify against a dummy hash when
      // there is no account, and give the same answer for both.
      const login = isValidEmail(email) ? await findLogin(db, email) : undefined;
      const passwordOk = await verifyPassword(login?.passwordHash ?? (await getDummyHash()), body.password);

      if (!login || !passwordOk) {
        guards.recordFailure();
        await sleep(failureDelayMs);
        return reply.code(401).send({ error: 'invalid_credentials' });
      }

      // Only this pair starts again: the account's count keeps slowing down attackers elsewhere until it leaves the window.
      guards.reset(limiters.loginPair);
      if (needsRehash(login.passwordHash)) {
        await updatePasswordHash(db, login.userId, await hashPassword(body.password));
      }
      const stage = await startSession(deps, request, reply, login.userId);
      return reply.send(await signedIn(db, login.userId, stage));
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const tokenHash = request.sessionTokenHash ?? request.pending?.tokenHash;
    if (tokenHash) await deleteSession(db, tokenHash);
    void reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get('/api/auth/me', async (request, reply) => {
    // A half-signed-in SuperAdmin: say which step is missing, so the web goes to the code step or the enrolment page.
    if (request.pending) {
      return reply.code(401).send({ error: request.pending.stage === 'totp' ? 'totp_required' : 'enrolment_required' });
    }
    if (!request.user) return reply.code(401).send({ error: 'unauthenticated' });
    const me = await readMe(db, request.user.id);
    if (!me) return reply.code(401).send({ error: 'unauthenticated' });
    // A session signed in through the provider (step 56b/56c): whether the break glass is ready (My settings), and, when the
    // groups of this sign-in say SuperAdmin but the account is not one yet, what it still needs.
    const tokenHash = request.sessionTokenHash;
    if (deps.oidc && tokenHash) {
      const state = await ssoAccountState(db, tokenHash);
      if (state) {
        const answer: MeResponse = {
          ...me,
          ssoAccount: { hasLocalPassword: state.passwordHash !== null, hasAuthenticator: state.hasTotp },
        };
        if (state.superAdminByGroup && me.user.role !== 'superadmin') {
          const missing: SuperAdminByGroup['missing'] = [];
          if (state.passwordHash === null) missing.push('localPassword');
          if (!state.hasTotp) missing.push('authenticator');
          answer.superAdminByGroup = { missing };
        }
        return answer;
      }
    }
    return me;
  });

  // "Set a local password" (step 56b, ADR 0044), for an account signed in through the provider: the break-glass password. It
  // cannot be used to sign in while single sign-on is on. The current password is asked only when the account has one. Wrong
  // ones count against the same limiters as Change password. It clears a lock from a secure link, retires open set-password
  // links, sends the "password changed" notice, and ends no session.
  app.post(
    '/api/auth/local-password',
    {
      config: { rateLimit: requestLimit },
      onRequest: requireUser,
      schema: {
        body: {
          type: 'object',
          required: ['newPassword'],
          additionalProperties: false,
          properties: {
            currentPassword: { type: 'string', maxLength: MAX_PASSWORD_LENGTH },
            newPassword: { type: 'string', maxLength: MAX_PASSWORD_LENGTH },
          },
        },
      },
    },
    async (request, reply) => {
      const user = request.user;
      const tokenHash = request.sessionTokenHash;
      if (!user || !tokenHash) return reply.code(401).send({ error: 'unauthenticated' });
      void reply.header('Cache-Control', 'no-store');
      if ((await sessionAuthMethod(db, tokenHash)) !== 'oidc') {
        return reply.code(403).send({ error: 'sso_session_required' });
      }
      const body = request.body as LocalPasswordRequest;
      const guards = passwordGuards(limiters, request, user.id);
      const verdict = guards.check();
      if (verdict.action === 'block') {
        const seconds = retrySeconds(verdict.retryAfterMs);
        return reply
          .code(429)
          .header('Retry-After', String(seconds))
          .send({ error: 'rate_limited', retryAfterSeconds: seconds });
      }
      if (body.newPassword.length < MIN_PASSWORD_LENGTH) {
        return reply.code(400).send({ error: 'password_too_short', minLength: MIN_PASSWORD_LENGTH });
      }
      if (verdict.action === 'delay') await pause(verdict.ms);

      const state = await ssoAccountState(db, tokenHash);
      if (!state) return reply.code(401).send({ error: 'unauthenticated' });
      if (state.passwordHash !== null) {
        const ok = await verifyPassword(state.passwordHash, body.currentPassword ?? '');
        if (!ok) {
          guards.recordFailure();
          await sleep(failureDelayMs);
          return reply.code(400).send({ error: 'invalid_current_password' });
        }
        guards.reset(limiters.passwordSession);
      }
      const passwordHash = await hashPassword(body.newPassword);
      const queued = await request.withTransaction(async (trx) => {
        if (!(await ssoSetLocalPassword(trx, tokenHash, passwordHash))) return null;
        return (await queuePasswordChanged(trx, deps.flow, user.id, new Date())) ?? false;
      });
      if (queued === null) return reply.code(401).send({ error: 'unauthenticated' });
      if (queued) deps.flow.mail?.kick();
      return reply.code(204).send();
    },
  );

  // Change your own password. The account's other sessions are signed out and this one gets a new cookie, so a stolen
  // cookie dies with the change. The limits apply before any hashing, and a wrong current password counts as a failure.
  app.post(
    '/api/auth/password',
    {
      config: { rateLimit: requestLimit },
      onRequest: requireUser,
      schema: {
        body: {
          type: 'object',
          required: ['currentPassword', 'newPassword'],
          additionalProperties: false,
          properties: {
            currentPassword: { type: 'string', maxLength: MAX_PASSWORD_LENGTH },
            newPassword: { type: 'string', maxLength: MAX_PASSWORD_LENGTH },
          },
        },
      },
    },
    async (request, reply) => {
      const user = request.user;
      const currentTokenHash = request.sessionTokenHash;
      if (!user || !currentTokenHash) return reply.code(401).send({ error: 'unauthenticated' });
      void reply.header('Cache-Control', 'no-store');
      // A session signed in through the provider sets its break-glass password elsewhere (step 56b); with SSO on every
      // session is one (password sessions end when the api starts).
      if (deps.ssoOnly() || (await sessionAuthMethod(db, currentTokenHash)) === 'oidc') {
        return reply.code(403).send({ error: 'sso_session' });
      }
      const body = request.body as ChangePasswordRequest;

      const guards = passwordGuards(limiters, request, user.id);
      const verdict = guards.check();
      if (verdict.action === 'block') {
        const seconds = retrySeconds(verdict.retryAfterMs);
        return reply
          .code(429)
          .header('Retry-After', String(seconds))
          .send({ error: 'rate_limited', retryAfterSeconds: seconds });
      }
      if (body.newPassword.length < MIN_PASSWORD_LENGTH) {
        return reply.code(400).send({ error: 'password_too_short', minLength: MIN_PASSWORD_LENGTH });
      }

      if (verdict.action === 'delay') await pause(verdict.ms);

      const login = await findLogin(db, user.email);
      if (!login || login.userId !== user.id || !(await verifyPassword(login.passwordHash, body.currentPassword))) {
        guards.recordFailure();
        await sleep(failureDelayMs);
        return reply.code(400).send({ error: 'invalid_current_password' });
      }
      guards.reset(limiters.passwordSession);

      const newToken = generateSessionToken();
      const newTokenHash = hashToken(newToken);
      const passwordHash = await hashPassword(body.newPassword);
      // The "password changed" notice is queued with the change, so it goes only if the change commits.
      const queued = await request.withTransaction(async (trx) => {
        await changePassword(trx, { userId: user.id, passwordHash, currentTokenHash, newTokenHash });
        return queuePasswordChanged(trx, deps.flow, user.id, new Date());
      });
      if (queued) deps.flow.mail?.kick();
      const session = await resolveSession(db, newTokenHash, deps.sessions.idleSeconds);
      if (session) setSessionCookie(request, reply, newToken, session.expiresAt);
      return reply.code(204).send();
    },
  );

  // What the sign-in page may offer. Public and never cached; it says nothing else about the install.
  app.get(
    '/api/auth/options',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (_request, reply): Promise<AuthOptions> => {
      void reply.header('Cache-Control', 'no-store');
      return {
        resetByEmail: resetByEmailAvailable({ mail: deps.flow.mail, sso: deps.ssoOnly() }),
        sso: deps.oidc ? { providerName: deps.oidc.providerName } : null,
      };
    },
  );

  // "Forgot password?" (step 54, ADR 0041). The answer is the same 202 for every address, sent BEFORE anything is looked up:
  // whether an account exists, is disabled or was sent an email can show in neither the answer nor its timing. The work runs
  // after the reply, catches every error, and logs only the outbox id or an error's class, never the address or a token.
  // The plain request cap (429) counts requests per client address only, whatever address they ask about.
  app.post(
    '/api/auth/reset-request',
    {
      config: { rateLimit: requestLimit },
      schema: {
        body: {
          type: 'object',
          required: ['email'],
          additionalProperties: false,
          properties: { email: { type: 'string', maxLength: 320 } },
        },
      },
    },
    async (request, reply) => {
      // Install-wide, so it says nothing about any address.
      if (deps.ssoOnly()) return reply.code(403).send(LOCAL_SIGN_IN_DISABLED);
      const email = normalizeEmail((request.body as ResetRequest).email);
      const ip = request.ip;
      const log = request.log;
      void reply.code(202).header('Cache-Control', 'no-store');
      await reply.send({ status: 'sent' } satisfies ResetRequestAccepted);
      const work = (async () => {
        try {
          await deps.resetRequests?.gate?.();
          await sendResetEmail(deps, email, ip, log);
        } catch (error) {
          log.warn({ errorClass: error instanceof Error ? error.name : typeof error }, 'a reset request failed');
        }
      })();
      deps.resetRequests?.track?.(work);
      return reply;
    },
  );

  // The account's own settings (My settings): which family its charts follow for an adopted person, the color
  // scheme, light or dark, the date format and which surname shows. Any non-empty subset. It changes nothing for
  // anyone else, and nothing about who can see what.
  app.patch(
    '/api/auth/me',
    {
      config: { rateLimit: requestLimit },
      onRequest: requireUser,
      schema: { body: { type: 'object', minProperties: 1, additionalProperties: true } },
    },
    async (request, reply) => {
      if (!request.user) return reply.code(401).send({ error: 'unauthenticated' });
      const parsed = parseUserSettings(request.body as UpdateMeRequest);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.code });
      const userId = request.user.id;
      await withUserTransaction(db, userId, (trx) =>
        trx.updateTable('users').set(settingsColumns(parsed.settings)).where('id', '=', userId).execute(),
      );
      const me = await readMe(db, userId);
      if (!me) return reply.code(401).send({ error: 'unauthenticated' });
      return me;
    },
  );
}

/**
 * The work of one reset request, after its reply. Silent limits first (they count every request that gets this far, keyed by
 * the normalised address whether or not an account has it), then one transaction: replace the account's open set-password
 * link with a 1-hour one and queue the email. An unknown or disabled address changes nothing.
 */
async function sendResetEmail(
  deps: RouteDeps,
  email: string,
  ip: string,
  log: { info: (obj: object, msg: string) => void },
): Promise<void> {
  const { limiters, flow } = deps;
  const mail = flow.mail;
  if (!resetByEmailAvailable({ mail, sso: deps.ssoOnly() }) || !mailReady(mail)) return;
  if (!isValidEmail(email)) return;
  const guards = new GuardSet([
    { limiter: limiters.resetEmail, key: email },
    { limiter: limiters.resetIp, key: ip },
    { limiter: limiters.resetGlobal, key: 'reset' },
  ]);
  if (guards.check().action === 'block') return;
  guards.recordFailure();
  const token = generateLinkToken();
  const queued = await deps.db.transaction().execute(async (trx) => {
    const recipient = await requestPasswordReset(trx, email, hashToken(token));
    return recipient ? queueReset(trx, { ...flow, mail }, recipient, token) : undefined;
  });
  if (queued) {
    log.info({ mail: queued }, 'a reset email was queued');
    mail.kick();
  }
}

/** The users columns for a set of settings. */
export function settingsColumns(settings: Partial<UserSettings>) {
  return {
    ...(settings.lineageView !== undefined ? { lineage_view: settings.lineageView } : {}),
    ...(settings.colorScheme !== undefined ? { color_scheme: settings.colorScheme } : {}),
    ...(settings.theme !== undefined ? { theme: settings.theme } : {}),
    ...(settings.dateFormat !== undefined ? { date_format: settings.dateFormat } : {}),
    ...(settings.nameForm !== undefined ? { name_form: settings.nameForm } : {}),
    ...(settings.showPrefix !== undefined ? { show_prefix: settings.showPrefix } : {}),
    ...(settings.showSuffix !== undefined ? { show_suffix: settings.showSuffix } : {}),
    ...(settings.treeWheel !== undefined ? { tree_wheel: settings.treeWheel } : {}),
    ...(settings.treeDefaultView !== undefined ? { tree_default_view: settings.treeDefaultView } : {}),
    ...(settings.showExtendedRelatives !== undefined
      ? { show_extended_relatives: settings.showExtendedRelatives }
      : {}),
    ...(settings.showDeceasedMark !== undefined ? { show_deceased_mark: settings.showDeceasedMark } : {}),
    ...(settings.weekStart !== undefined ? { week_start: settings.weekStart } : {}),
  };
}

/**
 * The signed-in person and the tree name, read as that person, so row-level
 * security applies: the app role cannot see anyone else's row here.
 */
export async function readMe(db: Kysely<Database>, userId: string): Promise<MeResponse | undefined> {
  const result = await withUserTransaction(db, userId, async (trx) => {
    const user = await trx
      .selectFrom('users')
      .select([
        'id',
        'email',
        'display_name',
        'role',
        'person_id',
        'lineage_view',
        'color_scheme',
        'theme',
        'date_format',
        'name_form',
        'show_prefix',
        'show_suffix',
        'tree_wheel',
        'tree_default_view',
        'show_extended_relatives',
        'show_deceased_mark',
        'week_start',
        'password_changed_at',
        'password_changed_via',
      ])
      .where('id', '=', userId)
      .executeTakeFirst();
    const tree = await trx.selectFrom('family_tree').select('name').executeTakeFirst();
    return { user, treeName: tree?.name ?? null };
  });
  if (!result.user) return undefined;
  return {
    user: {
      id: result.user.id,
      email: result.user.email,
      displayName: result.user.display_name,
      role: result.user.role,
      personId: result.user.person_id,
      lineageView: result.user.lineage_view,
      colorScheme: result.user.color_scheme,
      theme: result.user.theme,
      dateFormat: result.user.date_format,
      nameForm: result.user.name_form,
      showPrefix: result.user.show_prefix,
      showSuffix: result.user.show_suffix,
      treeWheel: result.user.tree_wheel,
      treeDefaultView: result.user.tree_default_view,
      showExtendedRelatives: result.user.show_extended_relatives,
      showDeceasedMark: result.user.show_deceased_mark,
      weekStart: result.user.week_start,
      passwordChangedAt: result.user.password_changed_at?.toISOString() ?? null,
      passwordChangedVia: result.user.password_changed_via,
    },
    treeName: result.treeName,
  };
}
