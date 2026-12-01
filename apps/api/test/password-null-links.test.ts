// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Links and notices for an account without a local password (made through single sign-on, migration 0031), with single
// sign-on OFF (the break glass): an admin's set-password link gives it one and the "password changed" notice goes with it,
// and "Secure my account" signs it out and locks it as for anyone. Time-dependent (the outbox keeps the api's clock, links the
// database's): the file runs with the api's clock at T0 and a year either side.
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/tokens.js';
import { cookieHeader, post } from './helpers/app.js';
import { flowSetup, outbox } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';

const YEAR_MS = 365 * 86_400_000;

describe.each([
  ['T0', 0],
  ['a year ahead', YEAR_MS],
  ['a year behind', -YEAR_MS],
])('with the api clock at %s', (_label, offset) => {
  let s: FlowSetup;
  const apiNow = () => new Date(Date.now() + offset);
  let nora: string;

  beforeAll(async () => {
    s = await flowSetup({ now: apiNow });
    nora = (
      await sql<{ id: string }>`insert into users (email, display_name, password_hash, role)
        values ('nora@hale.example', 'Nora Hale', null, 'user') returning id`.execute(s.t.owner)
    ).rows[0]!.id;
  }, 90_000);
  afterAll(() => s.close());

  it('an admin set-password link gives it a password and sends the notice', async () => {
    const made = await s.as('superadmin', 'POST', `/api/admin/accounts/${nora}/set-password-link`);
    expect(made.status).toBe(201);
    const accepted = await post(s.t.app, '/api/links/accept', {
      token: made.body!['token'] as string,
      password: 'nora picks a password',
    });
    expect(accepted.statusCode).toBe(201);
    const me = await s.t.app.inject({ url: '/api/auth/me', headers: { cookie: cookieHeader(accepted) } });
    expect(me.json()).toMatchObject({ user: { email: 'nora@hale.example', passwordChangedVia: 'admin_link' } });
    await s.flush();
    const sent = (await outbox(s.t)).filter((row) => row.template === 'password_changed');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to_address: 'nora@hale.example', status: 'sent' });
    // Queued on the api's clock.
    const queued = await sql<{
      created_at: Date;
    }>`select created_at from mail_outbox where id = ${sent[0]!.id}`.execute(s.t.owner);
    expect(Math.abs(queued.rows[0]!.created_at.getTime() - apiNow().getTime())).toBeLessThan(60_000);
  });

  it('"Secure my account" signs it out and locks it, whatever its password', async () => {
    await sql`update users set password_hash = null, password_locked_at = null where id = ${nora}`.execute(s.t.owner);
    const token = `secure-null-${offset}`;
    // The notice above made a secure link already; one open secure link per account, so this one replaces it.
    await sql`update account_links set revoked_at = now()
               where kind = 'secure' and user_id = ${nora} and accepted_at is null and revoked_at is null`.execute(
      s.t.owner,
    );
    await sql`insert into account_links (kind, token_hash, expires_at, user_id, origin)
              values ('secure', ${hashToken(token)}, now() + interval '1 day', ${nora}, 'email')`.execute(s.t.owner);
    const response = await post(s.t.app, '/api/links/secure', { token });
    expect(response.statusCode).toBe(200);
    const row =
      await sql`select password_locked_at is not null as locked, password_hash from users where id = ${nora}`.execute(
        s.t.owner,
      );
    expect(row.rows).toEqual([{ locked: true, password_hash: null }]);
    expect((await sql`select 1 from sessions where user_id = ${nora}`.execute(s.t.owner)).rows).toEqual([]);
  });
});
