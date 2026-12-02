// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Step 54 (ADR 0041, "Email flows"): invitations sent by email and resent, the Users page's delivery states, the "password
// changed" notice on every change but setup and an accepted invitation, and the privacy rules (no token or address in a log
// line, no line break into a subject). A memory transport stands in for the provider.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, cookieHeader, login, post } from './helpers/app.js';
import type { Json } from './helpers/family.js';
import { flowSetup, linkIn, outbox, PUBLIC_URL } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';

const sha = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const NEW = 'a brand new passphrase';

/** The reset requests' after-reply work (the app's resetRequests.track hook), so a test can wait for it. */
const resetWork: Promise<void>[] = [];
let s: FlowSetup;
let n = 0;
const address = () => `guest${(n += 1)}@hale.example`;

beforeAll(async () => {
  s = await flowSetup({ app: { resetRequests: { track: (work) => void resetWork.push(work) } } });
}, 90_000);
afterAll(() => s.close());
beforeEach(async () => {
  s.mail.resume();
  await s.flush();
  await sql`delete from mail_outbox`.execute(s.t.owner);
  await sql`delete from account_links where kind <> 'invite' or accepted_at is null`.execute(s.t.owner);
});

const lookup = (token: string) => post(s.t.app, '/api/links/lookup', { token });

describe('an invitation sent by email', () => {
  it('queues the email with the link, answers without the token, and the emailed link works', async () => {
    const to = address();
    const made = await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: to,
      role: 'member',
      personId: s.family.person.sofia,
      note: 'Sofia, welcome!',
      sendEmail: true,
    });
    expect(made.status).toBe(201);
    expect(made.body).toEqual({
      linkId: expect.any(String),
      kind: 'invite',
      emailed: true,
      expiresAt: expect.any(String),
    });
    expect(JSON.stringify(made.body)).not.toMatch(/token/i);

    const [sent, ...more] = await s.flush();
    expect(more).toEqual([]);
    expect(sent?.to).toBe(to);
    expect(sent?.subject).toBe('superadmin invited you to the Hale Family tree');
    expect(sent?.text).toContain('Sofia, welcome!');
    expect(sent?.text).toContain('Your account is linked to Sofia Hale');
    const token = linkIn(sent, 'invite');
    const rows = await outbox(s.t);
    expect(rows).toMatchObject([{ template: 'invitation', status: 'sent', link_token_hash: sha(token) }]);
    expect((await lookup(token)).statusCode).toBe(200);
  });

  it('shows the link once when not sent by email, exactly as in 0.3', async () => {
    const made = await s.as('superadmin', 'POST', '/api/admin/invitations', { email: address(), role: 'user' });
    expect(made.status).toBe(201);
    expect(made.body).toEqual({
      linkId: expect.any(String),
      kind: 'invite',
      token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expiresAt: expect.any(String),
    });
    expect(await outbox(s.t)).toEqual([]);
  });

  it('refuses to send by email when email is not set up (409), and makes no link', async () => {
    const off = await flowSetup({ config: { provider: 'off' } });
    try {
      const to = address();
      const made = await off.as('superadmin', 'POST', '/api/admin/invitations', {
        email: to,
        role: 'user',
        sendEmail: true,
      });
      expect(made).toEqual({ status: 409, body: { error: 'mail_not_configured' } });
      const links = await sql`select 1 from account_links where email = ${to}`.execute(off.t.owner);
      expect(links.rows).toEqual([]);
      // Resend needs email too.
      const shown = await off.as('superadmin', 'POST', '/api/admin/invitations', { email: to, role: 'user' });
      const resend = await off.as('superadmin', 'POST', `/api/admin/links/${shown.body?.['linkId']}/resend`);
      expect(resend).toEqual({ status: 409, body: { error: 'mail_not_configured' } });
    } finally {
      await off.close();
    }
  });

  it('resends with a fresh token: the old link dies, a waiting copy is cancelled, the new one works', async () => {
    const to = address();
    s.mail.pause(); // the first email has not gone yet when the admin resends
    const made = await s.as('familyadmin', 'POST', '/api/admin/invitations', {
      email: to,
      role: 'user',
      sendEmail: true,
    });
    const firstRow = (await outbox(s.t))[0];
    expect(firstRow?.status).toBe('queued');
    const first = (
      await sql<{
        token_hash: string;
      }>`select token_hash from account_links where id = ${made.body?.['linkId']}`.execute(s.t.owner)
    ).rows[0]?.token_hash;
    expect(firstRow?.link_token_hash).toBe(first);

    const again = await s.as('familyadmin', 'POST', `/api/admin/links/${made.body?.['linkId']}/resend`);
    s.mail.resume();
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      linkId: made.body?.['linkId'],
      kind: 'invite',
      emailed: true,
      expiresAt: expect.any(String),
    });
    const sent = await s.flush();
    expect(sent).toHaveLength(1); // only the new one
    const token = linkIn(sent[0], 'invite');
    expect(sha(token)).not.toBe(first);
    const rows = await outbox(s.t);
    expect(rows.map((r) => r.status)).toEqual(['cancelled', 'sent']);
    expect(rows[0]?.last_error).toBe('The link in this email stopped working before it could be sent.');
    expect((await lookup(token)).statusCode).toBe(200);
  });

  it('cancels a waiting invitation email when the link is revoked, regenerated (shown) or accepted', async () => {
    s.mail.pause(); // nothing goes until the links have changed
    const make = async () =>
      (await s.as('superadmin', 'POST', '/api/admin/invitations', { email: address(), role: 'user', sendEmail: true }))
        .body?.['linkId'] as string;
    const revoked = await make();
    expect((await s.as('superadmin', 'POST', `/api/admin/links/${revoked}/revoke`)).status).toBe(204);
    const regenerated = await make();
    const shown = await s.as('superadmin', 'POST', `/api/admin/links/${regenerated}/regenerate`);
    expect(shown.body?.['token']).toEqual(expect.any(String)); // "Make a new link" shows it, as before
    // Accepted through a link the admin also had (a shown regenerate of a third one).
    const third = await make();
    const handed = await s.as('superadmin', 'POST', `/api/admin/links/${third}/regenerate`);
    // The regenerate cancels the third's email already; accept the shown link.
    const accepted = await post(s.t.app, '/api/links/accept', {
      token: handed.body?.['token'],
      password: NEW,
      displayName: 'Nina Okafor',
    });
    expect(accepted.statusCode).toBe(201);
    s.mail.resume();
    expect(await s.flush()).toEqual([]);
    expect((await outbox(s.t)).map((r) => r.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('refuses to resend a set-password link (409 not_an_invitation) and changes nothing', async () => {
    const made = await s.as('superadmin', 'POST', `/api/admin/accounts/${s.family.account.user.id}/set-password-link`);
    const before = await sql`select token_hash from account_links where id = ${made.body?.['linkId']}`.execute(
      s.t.owner,
    );
    const resend = await s.as('superadmin', 'POST', `/api/admin/links/${made.body?.['linkId']}/resend`);
    expect(resend).toEqual({ status: 409, body: { error: 'not_an_invitation' } });
    const after = await sql`select token_hash from account_links where id = ${made.body?.['linkId']}`.execute(
      s.t.owner,
    );
    expect(after.rows).toEqual(before.rows);
    expect(await outbox(s.t)).toEqual([]);
  });

  it('lets only admins resend, by the same rules as "Make a new link"', async () => {
    const made = await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: address(),
      role: 'familyadmin',
      sendEmail: true,
    });
    const id = made.body?.['linkId'] as string;
    expect((await s.as('member', 'POST', `/api/admin/links/${id}/resend`)).status).toBe(403);
    expect((await s.as('anonymous', 'POST', `/api/admin/links/${id}/resend`)).status).toBe(401);
    // A Family Admin may not touch a Family Admin invitation.
    expect(await s.as('familyadmin', 'POST', `/api/admin/links/${id}/resend`)).toEqual({
      status: 403,
      body: { error: 'role_not_allowed' },
    });
    expect((await s.as('superadmin', 'POST', `/api/admin/links/not-a-uuid/resend`)).status).toBe(404);
  });
});

describe('the Users page', () => {
  it('says how each open link went out and the state of its email', async () => {
    s.mail.pause();
    const emailed = await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: address(),
      role: 'user',
      sendEmail: true,
    });
    const shown = await s.as('superadmin', 'POST', '/api/admin/invitations', { email: address(), role: 'user' });
    const reset = await s.as('superadmin', 'POST', `/api/admin/accounts/${s.family.account.user.id}/set-password-link`);
    const read = async () => {
      const list = await s.as('superadmin', 'GET', '/api/admin/accounts');
      const rows = list.body?.['accounts'] as Json[];
      const byId = (id: unknown) => rows.find((r) => r['id'] === id);
      return {
        emailed: byId(emailed.body?.['linkId'])?.['invitation'],
        shown: byId(shown.body?.['linkId'])?.['invitation'],
        reset: byId(s.family.account.user.id)?.['setPasswordLink'],
      };
    };
    expect(await read()).toMatchObject({
      emailed: { delivery: 'email', mail: 'waiting' },
      shown: { delivery: 'shown', mail: null },
      reset: { id: reset.body?.['linkId'], delivery: 'shown', mail: null },
    });
    s.mail.resume();
    await s.flush();
    expect((await read()).emailed).toMatchObject({ delivery: 'email', mail: 'sent' });
  });

  it('shows an emailed invitation as failed when its email was given up', async () => {
    s.mail.pause();
    const made = await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: address(),
      role: 'user',
      sendEmail: true,
    });
    await sql`update mail_outbox set status = 'failed', subject = null, body_text = null, body_html = null,
                     finished_at = now(), last_error = 'refused' where status = 'queued'`.execute(s.t.owner);
    const list = await s.as('superadmin', 'GET', '/api/admin/accounts');
    const row = (list.body?.['accounts'] as Json[]).find((r) => r['id'] === made.body?.['linkId']);
    expect(row?.['invitation']).toMatchObject({ delivery: 'email', mail: 'failed' });
    expect(JSON.stringify(list.body)).not.toContain('refused'); // the reason is on Storage & email, not here
  });
});

describe('the "password changed" notice', () => {
  const noticeFor = async (to: string) => {
    const sent = await s.flush();
    const notices = sent.filter((m) => m.subject === 'Your KinShip password was changed');
    expect(notices.map((m) => m.to)).toEqual([to]);
    return notices[0];
  };

  it('goes when the owner changes their password, with a working "Secure my account" link', async () => {
    const who = s.family.account.unlinked;
    const cookie = cookieHeader(await login(s.t.app, who.email));
    const changed = await post(
      s.t.app,
      '/api/auth/password',
      { currentPassword: PASSWORD, newPassword: NEW },
      { cookie },
    );
    expect(changed.statusCode).toBe(204);
    const notice = await noticeFor(who.email);
    expect(notice?.text).toMatch(/was changed on [A-Z][a-z]{2} \d{1,2}, \d{4} at \d{1,2}:\d{2} [AP]M UTC/);
    const token = linkIn(notice, 'secure');
    const found = await lookup(token);
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ kind: 'secure', displayName: 'unlinked', treeName: 'Hale Family' });
    // Put it back for the other tests.
    await sql`update users set password_hash = (select password_hash from users where id = ${s.family.account.member.id})
               where id = ${who.id}`.execute(s.t.owner);
  });

  it('goes when an admin set-password link is used, and records admin_link', async () => {
    const who = s.family.account.user;
    const made = await s.as('superadmin', 'POST', `/api/admin/accounts/${who.id}/set-password-link`);
    const done = await post(s.t.app, '/api/links/accept', { token: made.body?.['token'], password: NEW });
    expect(done.statusCode).toBe(201);
    linkIn(await noticeFor(who.email), 'secure');
    const via = await sql`select password_changed_via from users where id = ${who.id}`.execute(s.t.owner);
    expect(via.rows).toEqual([{ password_changed_via: 'admin_link' }]);
  });

  it('does not go for an accepted invitation (that is the first password)', async () => {
    const made = await s.as('superadmin', 'POST', '/api/admin/invitations', { email: address(), role: 'user' });
    const done = await post(s.t.app, '/api/links/accept', {
      token: made.body?.['token'],
      password: NEW,
      displayName: 'Nina Okafor',
    });
    expect(done.statusCode).toBe(201);
    expect(await s.flush()).toEqual([]);
  });

  it('is not queued when email is off, and the change still works', async () => {
    const off = await flowSetup({ config: { provider: 'off' } });
    try {
      const who = off.family.account.member;
      const cookie = cookieHeader(await login(off.t.app, who.email));
      const changed = await post(
        off.t.app,
        '/api/auth/password',
        { currentPassword: PASSWORD, newPassword: NEW },
        { cookie },
      );
      expect(changed.statusCode).toBe(204);
      expect(await outbox(off.t)).toEqual([]);
      expect((await sql`select 1 from account_links where kind = 'secure'`.execute(off.t.owner)).rows).toEqual([]);
    } finally {
      await off.close();
    }
  });
});

describe('privacy', () => {
  it('logs no token and no address for any of the new routes', async () => {
    const to = address();
    const made = await s.as('superadmin', 'POST', '/api/admin/invitations', {
      email: to,
      role: 'user',
      sendEmail: true,
    });
    const invite = linkIn((await s.flush())[0], 'invite');
    await s.as('superadmin', 'POST', `/api/admin/links/${made.body?.['linkId']}/resend`);
    const resent = linkIn((await s.flush())[0], 'invite');
    await post(s.t.app, '/api/auth/reset-request', { email: s.family.account.member.email });
    // The reset email is queued after the reply: wait for that work, never a fixed time.
    await Promise.all(resetWork.splice(0));
    const reset = linkIn((await s.flush())[0], 'reset');
    await post(s.t.app, '/api/links/lookup', { token: reset });
    const log = s.logText();
    for (const secret of [invite, resent, reset, to, s.family.account.member.email]) expect(log).not.toContain(secret);
  });

  it('keeps a line break in an inviter name or a note out of the subject and headers', async () => {
    await sql`update users set display_name = ${'Marcus\r\nBcc: evil@hale.example'} where id = ${s.family.account.superadmin.id}`.execute(
      s.t.owner,
    );
    try {
      const made = await s.as('superadmin', 'POST', '/api/admin/invitations', {
        email: address(),
        role: 'user',
        note: 'Hello\r\nBcc: evil@hale.example\r\n<script>alert(1)</script>',
        sendEmail: true,
      });
      expect(made.status).toBe(201);
      const [sent] = await s.flush();
      expect(sent?.subject).not.toMatch(/[\r\n]/);
      expect(sent?.html).not.toContain('<script>');
      expect(sent?.to).not.toContain('evil');
    } finally {
      await sql`update users set display_name = 'superadmin' where id = ${s.family.account.superadmin.id}`.execute(
        s.t.owner,
      );
    }
  });

  it('builds every link from PUBLIC_URL with the token in the fragment', async () => {
    await s.as('superadmin', 'POST', '/api/admin/invitations', { email: address(), role: 'user', sendEmail: true });
    const [sent] = await s.flush();
    expect(sent?.text).toContain(`${PUBLIC_URL}/invite#`);
    expect(sent?.text).not.toMatch(/\/invite\/[A-Za-z0-9_-]{20}/);
  });
});

describe('the hourly clean-up', () => {
  it('deletes set-password and secure links finished over 30 days ago, and keeps invitations and recent links', async () => {
    const user = s.family.account.user.id;
    const insert = (kind: string, hash: string, finished: string) =>
      sql`insert into account_links (kind, token_hash, expires_at, user_id, origin, revoked_at)
          values (${kind}, ${hash}, now() - ${finished}::interval, ${user}, 'email', now() - ${finished}::interval)`.execute(
        s.t.owner,
      );
    await insert('reset', '1'.repeat(64), '31 days');
    await insert('secure', '2'.repeat(64), '31 days');
    await insert('reset', '3'.repeat(64), '29 days');
    const invite = await s.as('superadmin', 'POST', '/api/admin/invitations', { email: address(), role: 'user' });
    await sql`update account_links set revoked_at = now() - interval '40 days' where id = ${invite.body?.['linkId']}`.execute(
      s.t.owner,
    );
    await sql`select kinship_auth.delete_expired_sessions()`.execute(s.t.db);
    const left = await sql<{ token_hash: string }>`
      select token_hash from account_links where kind in ('reset', 'secure') order by token_hash`.execute(s.t.owner);
    expect(left.rows.map((r) => r.token_hash[0])).toEqual(['3']);
    expect(
      (await sql`select 1 from account_links where id = ${invite.body?.['linkId']}`.execute(s.t.owner)).rows,
    ).toHaveLength(1);
  });
});
