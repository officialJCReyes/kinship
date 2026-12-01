// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One clock per side (ADR 0041): account links keep the database's clock, the outbox keeps the api's, and whether a link in a
// waiting email still works is judged by the link's own clock. The whole file runs twice, with the api's clock a year ahead of
// the database's and a year behind it: an outbox that compared a link's expiry with its own clock would send a dead link in one
// run and cancel a live one in the other.
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF } from './helpers/app.js';
import { flowSetup, linkIn, outbox } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';

const YEAR_MS = 365 * 86_400_000;
const CLOCKS = [
  ['the api a year ahead of the database', YEAR_MS],
  ['the api a year behind the database', -YEAR_MS],
] as const;

describe.each(CLOCKS)('with %s', (_name, offsetMs) => {
  let s: FlowSetup;
  // The api's clock: the real time moved by a year. The database's now() is the real time.
  const apiNow = () => new Date(Date.now() + offsetMs);

  // The reset request answers first and does its work after the reply. The tests wait for that work itself (the app's
  // resetRequests.track hook), never a fixed time: a 100 ms sleep lost the race under the load of the whole suite (#310's
  // run: the link was not written yet, so the expiry read 0 at the first assertion below).
  const works: Promise<void>[] = [];
  const drained = () => Promise.all(works.splice(0));

  beforeAll(async () => {
    s = await flowSetup({ now: apiNow, app: { resetRequests: { track: (work) => void works.push(work) } } });
  }, 90_000);
  afterAll(() => s.close());
  beforeEach(async () => {
    s.mail.resume();
    await s.flush();
    await sql`delete from mail_outbox`.execute(s.t.owner);
    await sql`delete from account_links where kind <> 'invite' or accepted_at is null`.execute(s.t.owner);
  });

  const ask = (email: string) =>
    s.t.app.inject({ method: 'POST', url: '/api/auth/reset-request', payload: { email }, headers: { ...CSRF } });
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return s.flush();
  };

  it('queues with the api’s time and never copies the link’s expiry into the outbox', async () => {
    s.mail.pause();
    const before = apiNow().getTime();
    await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: 'nina@hale.example',
      role: 'user',
      sendEmail: true,
    });
    const row = (
      await sql<{ created_at: Date; next_attempt_at: Date; expires_at: Date | null }>`
        select created_at, next_attempt_at, expires_at from mail_outbox`.execute(s.t.owner)
    ).rows[0];
    expect(row?.expires_at).toBeNull();
    expect(row?.created_at.getTime()).toBeGreaterThanOrEqual(before);
    expect(Math.abs((row?.created_at.getTime() ?? 0) - apiNow().getTime())).toBeLessThan(60_000);
    expect(row?.next_attempt_at).toEqual(row?.created_at);
  });

  it('sends a live invitation link (the link’s clock says it works)', async () => {
    await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: 'nina@hale.example',
      role: 'user',
      sendEmail: true,
    });
    const sent = await s.flush();
    expect(sent).toHaveLength(1);
    const token = linkIn(sent[0], 'invite');
    expect(
      (await s.t.app.inject({ method: 'POST', url: '/api/links/lookup', payload: { token }, headers: CSRF }))
        .statusCode,
    ).toBe(200);
  });

  it('cancels at claim time an email whose link expired by the database’s clock', async () => {
    s.mail.pause();
    await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: 'nina@hale.example',
      role: 'user',
      sendEmail: true,
    });
    await sql`update account_links set expires_at = now() - interval '1 second' where email = 'nina@hale.example'`.execute(
      s.t.owner,
    );
    s.mail.resume();
    expect(await s.flush()).toEqual([]);
    expect(await outbox(s.t)).toMatchObject([
      { status: 'cancelled', last_error: 'The link in this email stopped working before it could be sent.' },
    ]);
  });

  it('cancels the waiting copy when an invitation is resent, and sends the new one', async () => {
    s.mail.pause();
    const made = await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: 'nina@hale.example',
      role: 'user',
      sendEmail: true,
    });
    const again = await s.as('superadmin', 'POST', `/api/admin/links/${made.body?.['linkId']}/resend`);
    expect(again.status).toBe(200);
    s.mail.resume();
    const sent = await s.flush();
    expect(sent).toHaveLength(1);
    expect((await outbox(s.t)).map((r) => r.status)).toEqual(['cancelled', 'sent']);
    // The resent link restarts the database's 7 days, whatever the api's clock says.
    const left =
      (
        await sql<{ left: number }>`
          select extract(epoch from expires_at - now())::int as left from account_links where id = ${made.body?.['linkId']}`.execute(
          s.t.owner,
        )
      ).rows[0]?.left ?? 0;
    expect(left).toBeGreaterThan(7 * 86_400 - 120);
    expect(left).toBeLessThanOrEqual(7 * 86_400);
  });

  it('sends an emailed reset that lasts 1 hour by the database’s clock, and cancels it once it has expired', async () => {
    s.mail.pause();
    await ask('member@example.com');
    await drained();
    const left =
      (
        await sql<{ left: number }>`
          select extract(epoch from expires_at - now())::int as left from account_links where kind = 'reset'`.execute(
          s.t.owner,
        )
      ).rows[0]?.left ?? 0;
    expect(left).toBeGreaterThan(3_600 - 120);
    expect(left).toBeLessThanOrEqual(3_600);
    s.mail.resume();
    expect(await settle()).toHaveLength(1);

    s.mail.pause();
    await ask('unlinked@example.com');
    await drained();
    await sql`update account_links set expires_at = now() - interval '1 second'
               where kind = 'reset' and accepted_at is null and revoked_at is null`.execute(s.t.owner);
    s.mail.resume();
    expect(await settle()).toEqual([]);
    expect((await outbox(s.t)).map((r) => r.status)).toEqual(['sent', 'cancelled']);
  });
});
