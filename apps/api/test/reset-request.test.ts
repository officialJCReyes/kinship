// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Forgot password?" (POST /api/auth/reset-request, step 54, ADR 0041) must not say whether an address has an account.
//
// The proof is about ORDER, not timing: the route replies before it looks anything up. A gate is put in front of the lookup;
// the whole response arrives while the gate is still shut, so nothing about the account can have reached it. There is no
// timing threshold to flake. Then the answers for every kind of address are compared byte for byte (status, body, headers
// but Date), and only the account that may get an email gets one.
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLimiters, RESET_KEYS } from '../src/app.js';
import type { Limiters } from '../src/app.js';
import { CSRF } from './helpers/app.js';
import { createMockProvider, mockOidcService, PROVIDER_NAME } from './helpers/mock-oidc.js';
import { flowSetup, linkIn, outbox } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';

type Gate = { open: () => void; called: boolean; wait: () => Promise<void> };
function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const g: Gate = {
    open,
    called: false,
    wait: async () => {
      g.called = true;
      await opened;
    },
  };
  return g;
}

let s: FlowSetup;
let limiters: Limiters;
let currentGate: Gate | null = null;
let throwInGate: Error | null = null;
const work: Promise<void>[] = [];
let ipCounter = 0;
const freshIp = () => `10.0.${Math.floor((ipCounter += 1) / 250)}.${ipCounter % 250}`;

beforeAll(async () => {
  limiters = createLimiters();
  s = await flowSetup({
    app: {
      limiters,
      resetRequests: {
        gate: async () => {
          if (throwInGate) throw throwInGate;
          if (currentGate) await currentGate.wait();
        },
        track: (p) => void work.push(p),
      },
    },
  });
  await sql`update users set disabled_at = now() where id = ${s.family.account.user.id}`.execute(s.t.owner);
}, 90_000);
afterAll(() => s.close());
afterEach(async () => {
  currentGate?.open();
  currentGate = null;
  throwInGate = null;
  await Promise.all(work.splice(0));
  await s.flush();
  await sql`delete from mail_outbox`.execute(s.t.owner);
  await sql`delete from account_links where kind = 'reset'`.execute(s.t.owner);
  for (const l of [limiters.resetEmail, limiters.resetIp]) {
    for (const key of ['member@example.com', 'unlinked@example.com']) l.reset(key);
  }
});

const ask = (email: string, ip = freshIp()) =>
  s.t.app.inject({
    method: 'POST',
    url: '/api/auth/reset-request',
    payload: { email },
    headers: { ...CSRF },
    remoteAddress: ip,
  });
const settle = async () => {
  await Promise.all(work.splice(0));
  return s.flush();
};

describe('the reply comes before any lookup', () => {
  it('answers in full while the lookup is still held, then does the work', async () => {
    currentGate = gate();
    const response = await ask(s.family.account.member.email);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: 'sent' });
    expect(currentGate.called).toBe(true); // the work started, and is held before it reads anything
    expect(await outbox(s.t)).toEqual([]); // nothing was looked up or queued before the reply
    expect((await sql`select 1 from account_links where kind = 'reset'`.execute(s.t.owner)).rows).toEqual([]);
    currentGate.open();
    const sent = await settle();
    expect(sent.map((m) => m.to)).toEqual([s.family.account.member.email]);
  });
});

describe('every address gets the same answer', () => {
  const cases = [
    ['an account with a password', 'member@example.com'],
    ['an unknown address', 'nobody@hale.example'],
    ['a disabled account', 'user@example.com'],
    ['not an address at all', 'not-an-email'],
  ] as const;

  const fingerprint = (r: Awaited<ReturnType<typeof ask>>) => {
    const headers = { ...r.headers };
    delete headers['date'];
    return { status: r.statusCode, body: r.body, headers };
  };

  it('status, body and headers are byte-identical, and only the account is emailed', async () => {
    const seen = [];
    for (const [, email] of cases) seen.push(fingerprint(await ask(email)));
    for (const one of seen) expect(one).toEqual(seen[0]);
    expect(seen[0]).toMatchObject({ status: 202, body: '{"status":"sent"}' });
    expect(seen[0]?.headers['cache-control']).toBe('no-store');
    const sent = await settle();
    expect(sent.map((m) => m.to)).toEqual(['member@example.com']);
    const token = linkIn(sent[0], 'reset');
    expect(sent[0]?.text).toContain('expires in 1 hour');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('is the same over the silent limit (nothing is sent)', async () => {
    const before = await ask('member@example.com');
    for (let i = 0; i < 4; i += 1) await ask('member@example.com');
    const over = await ask('member@example.com');
    expect(fingerprint(over)).toEqual(fingerprint(before));
    const sent = await settle();
    // 3 an hour per address: exactly 3 emails were queued. Each new request replaces the link before it, so an earlier email
    // still waiting when the next request came is cancelled (its link died); how many went depends on that timing.
    const rows = await outbox(s.t);
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.status === 'sent')).toHaveLength(sent.length);
    expect(rows.filter((r) => r.status !== 'sent').every((r) => r.status === 'cancelled')).toBe(true);
    expect(rows.at(-1)?.status).toBe('sent'); // the newest link always goes
  });

  it('is the same when email is off; while single sign-on is on it is refused for every address (403)', async () => {
    const reference = fingerprint(await ask('nobody@hale.example'));
    await settle();
    const work: Promise<void>[] = [];
    const track = { resetRequests: { track: (w: Promise<void>) => void work.push(w) } };
    const off = await flowSetup({ config: { provider: 'off' }, app: track });
    const sso = await flowSetup({ app: { oidc: mockOidcService(await createMockProvider()), ...track } });
    try {
      for (const other of [off, sso]) {
        const response = await other.t.app.inject({
          method: 'POST',
          url: '/api/auth/reset-request',
          payload: { email: 'member@example.com' },
          headers: { ...CSRF },
        });
        if (other === sso) {
          // Install-wide: the same 403 for every address, before anything is looked up (ADR 0044).
          expect(response.statusCode).toBe(403);
          expect(response.json()).toEqual({ error: 'local_sign_in_disabled' });
        } else {
          expect(fingerprint(response)).toEqual(reference);
        }
        // Wait for the after-reply work itself (none starts for the 403), never a fixed time.
        await Promise.all(work.splice(0));
        expect(await other.flush()).toEqual([]);
        expect(await outbox(other.t)).toEqual([]);
        expect((await sql`select 1 from account_links`.execute(other.t.owner)).rows).toEqual([]);
      }
    } finally {
      await off.close();
      await sso.close();
    }
  });
});

describe('the work after the reply', () => {
  it('catches an error in the lookup: the reply was already sent, nothing leaks, and the server carries on', async () => {
    const app = s.t.test.config.appUser;
    await sql`revoke execute on function kinship_auth.request_password_reset(text, text) from ${sql.id(app)}`.execute(
      s.t.owner,
    );
    try {
      const response = await ask('member@example.com');
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ status: 'sent' });
      await Promise.all(work.splice(0)); // resolves: the error was caught
    } finally {
      await sql`grant execute on function kinship_auth.request_password_reset(text, text) to ${sql.id(app)}`.execute(
        s.t.owner,
      );
    }
    const log = s.logText();
    expect(log).toContain('a reset request failed');
    expect(log).toMatch(/"errorClass":"\w+"/);
    expect(log).not.toContain('member@example.com');
    expect((await s.t.app.inject({ url: '/api/health' })).statusCode).toBe(200);
    expect((await ask('member@example.com')).statusCode).toBe(202);
  });

  it('catches an error thrown before the lookup too', async () => {
    throwInGate = new TypeError('held');
    expect((await ask('member@example.com')).statusCode).toBe(202);
    await Promise.all(work.splice(0));
    expect(s.logText()).toContain('"errorClass":"TypeError"');
    expect((await s.t.app.inject({ url: '/api/health' })).statusCode).toBe(200);
  });

  it('replaces any open set-password link (an admin’s included) with a 1-hour one', async () => {
    const admin = await s.as(
      'superadmin',
      'POST',
      `/api/admin/accounts/${s.family.account.member.id}/set-password-link`,
    );
    expect(admin.status).toBe(201);
    await ask('member@example.com');
    const token = linkIn((await settle())[0], 'reset');
    const lookup = (value: unknown) =>
      s.t.app.inject({ method: 'POST', url: '/api/links/lookup', payload: { token: value }, headers: { ...CSRF } });
    expect((await lookup(admin.body?.['token'])).statusCode).toBe(404); // the admin's link stopped working
    const found = await lookup(token);
    expect(found.statusCode).toBe(200);
    const left = new Date((found.json() as { expiresAt: string }).expiresAt).getTime() - Date.now();
    expect(left).toBeGreaterThan(55 * 60_000);
    expect(left).toBeLessThanOrEqual(60 * 60_000 + 5_000);
    const open = await sql`
      select origin from account_links where kind = 'reset' and accepted_at is null and revoked_at is null`.execute(
      s.t.owner,
    );
    expect(open.rows).toEqual([{ origin: 'email' }]);
  });

  it('records reset_email when the emailed link is used, and sends the notice', async () => {
    await ask('unlinked@example.com');
    const token = linkIn((await settle())[0], 'reset');
    const done = await s.t.app.inject({
      method: 'POST',
      url: '/api/links/accept',
      payload: { token, password: 'a brand new passphrase' },
      headers: { ...CSRF },
    });
    expect(done.statusCode).toBe(201);
    const via = await sql`select password_changed_via from users where id = ${s.family.account.unlinked.id}`.execute(
      s.t.owner,
    );
    expect(via.rows).toEqual([{ password_changed_via: 'reset_email' }]);
    const notice = (await s.flush()).find((m) => m.subject === 'Your KinShip password was changed');
    expect(notice?.to).toBe('unlinked@example.com');
  });
});

describe('the silent limits', () => {
  it('counts per address whether or not an account has it, with bounded memory', async () => {
    const before = limiters.resetEmail.size;
    await ask('nobody-a@hale.example');
    await ask('member@example.com');
    await Promise.all(work.splice(0));
    // One key each, known or not: the same memory for both.
    expect(limiters.resetEmail.size).toBe(before + 2);
    expect(limiters.resetEmail.check('nobody-a@hale.example')).toEqual({ action: 'allow' });
    for (let i = 0; i < 2; i += 1) await ask('nobody-a@hale.example');
    await Promise.all(work.splice(0));
    expect(limiters.resetEmail.check('nobody-a@hale.example').action).toBe('block');
    expect(RESET_KEYS).toBe(10_000);
    await settle();
  });

  it('stops sending from one IP address after 10 in 15 minutes', async () => {
    const ip = '10.9.9.9';
    for (let i = 0; i < 12; i += 1) await ask(`nobody${i}@hale.example`, ip);
    await ask('member@example.com', ip);
    expect(await settle()).toEqual([]);
    expect((await ask('member@example.com')).statusCode).toBe(202);
    expect((await settle()).length).toBe(1); // from another address it still goes
  });

  it('stops sending install-wide after 100 an hour', async () => {
    for (let i = 0; i < 100; i += 1) limiters.resetGlobal.recordFailure('reset');
    try {
      expect((await ask('member@example.com')).statusCode).toBe(202);
      expect(await settle()).toEqual([]);
    } finally {
      limiters.resetGlobal.reset('reset');
    }
  });
});

describe('GET /api/auth/options', () => {
  it('says only whether "Forgot password?" sends an email and whether single sign-on is on, and is never cached', async () => {
    const response = await s.t.app.inject({ url: '/api/auth/options' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ resetByEmail: true, sso: null });
    expect(response.headers['cache-control']).toBe('no-store');
    const off = await flowSetup({ config: { provider: 'off' } });
    const sso = await flowSetup({ app: { oidc: mockOidcService(await createMockProvider()) } });
    try {
      expect((await off.t.app.inject({ url: '/api/auth/options' })).json()).toEqual({ resetByEmail: false, sso: null });
      expect((await sso.t.app.inject({ url: '/api/auth/options' })).json()).toEqual({
        resetByEmail: false,
        sso: { providerName: PROVIDER_NAME },
      });
    } finally {
      await off.close();
      await sso.close();
    }
  });
});
