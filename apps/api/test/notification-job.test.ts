// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The daily reminders (step 57b, ADR 0045). The job reads one clock (the database's; here the test gives it), so moving that
// clock moves everything the job decides: the day, the send hour, what is pruned. The mail service is given the same clock, so
// a queued reminder's expiry means what it would in life. The Hale family has birth years only until a test gives a full date.
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NotificationsResponse } from '@kinship/shared';
import { createMailService } from '../src/mail/outbox.js';
import { createNotificationJob, databaseClock } from '../src/notifications/job.js';
import { memoryTransport } from './helpers/fake-mail.js';
import { ACCOUNTS } from './helpers/family.js';
import type { AccountKey, PersonKey } from './helpers/family.js';
import { PUBLIC_URL, flowSetup, outbox } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';

let s: FlowSetup;
const clock = { now: new Date('2027-06-15T09:00:00Z') };
const at = (iso: string) => (clock.now = new Date(iso));

beforeAll(async () => {
  s = await flowSetup({ now: () => clock.now });
}, 60_000);
afterAll(async () => s.close());

beforeEach(async () => {
  at('2027-06-15T09:00:00Z');
  await s.flush();
  const owner = s.t.owner;
  await sql`delete from mail_outbox`.execute(owner);
  await sql`delete from notifications`.execute(owner);
  await sql`delete from app_settings where key like 'notifications.%'`.execute(owner);
  await sql`update users set disabled_at = null, notify_birthday_lead = null, notify_birthday_in_app = null,
              notify_birthday_email = null, notify_remembrance_in_app = null, notify_remembrance_email = null,
              notify_digest = null`.execute(owner);
  await sql`update people set birth_date = left(birth_date::text, 4), birth_precision = 'exactly', death_date = null,
              death_precision = 'exactly', deceased = (id = ${s.family.person.walter})
             where birth_date is not null`.execute(owner);
});

const job = (options: { zone?: string; mail?: 'off' } = {}) =>
  createNotificationJob({
    owner: () => s.t.owner,
    mail: options.mail === 'off' ? undefined : s.mail,
    publicUrl: PUBLIC_URL,
    installTimeZone: options.zone ?? 'UTC',
    log: () => undefined,
    clock: () => Promise.resolve(clock.now),
  });

const born = (key: PersonKey, value: string, precision = 'exactly') =>
  sql`update people set birth_date = ${value}, birth_precision = ${precision} where id = ${s.family.person[key]}`.execute(
    s.t.owner,
  );
const died = (key: PersonKey, value: string) =>
  sql`update people set death_date = ${value}, death_precision = 'exactly', deceased = true
       where id = ${s.family.person[key]}`.execute(s.t.owner);
const setDefault = (name: string, value: unknown) =>
  sql`insert into app_settings (key, value) values (${`notifications.${name}`}, ${JSON.stringify(value)}::jsonb)`.execute(
    s.t.owner,
  );
const choose = (who: AccountKey, column: string, value: unknown) =>
  sql`update users set ${sql.ref(`notify_${column}`)} = ${value} where id = ${s.family.account[who].id}`.execute(
    s.t.owner,
  );

interface Row {
  who: string;
  kind: string;
  person: string;
  occurrence: string;
  lead: string;
  in_app: boolean;
  emailed: boolean;
}
const rows = async () =>
  (
    await sql<Row>`
      select u.display_name as who, n.kind, p.given_name as person, n.occurrence_date::text as occurrence, n.lead, n.in_app,
             n.emailed_at is not null as emailed
        from notifications n join users u on u.id = n.user_id join people p on p.id = n.subject_person_id
       order by n.occurrence_date, u.display_name, p.given_name`.execute(s.t.owner)
  ).rows;
const who = async () => (await rows()).map((row) => row.who);
const bell = async (account: AccountKey) =>
  (await s.as(account, 'GET', '/api/notifications')).body as unknown as NotificationsResponse;

describe('making the day’s reminders', () => {
  it('makes one per account, once: a second run and a restarted api add nothing and email nothing again', async () => {
    await born('sofia', '1989-06-15');
    await setDefault('birthday_email', true);
    const first = job();
    expect(await first.runOnce()).toMatchObject({ day: '2027-06-15', created: 5, emails: 5 });
    expect(await first.runOnce()).toMatchObject({ day: null, created: 0, emails: 0 });
    expect(await job().runOnce()).toMatchObject({ day: '2027-06-15', created: 0, emails: 0 });
    expect((await who()).sort()).toEqual([...ACCOUNTS].sort());
    expect(await outbox(s.t)).toHaveLength(5);
    expect(await s.flush()).toHaveLength(5);
  });

  it('makes nothing twice when two jobs run at the same moment', async () => {
    await born('sofia', '1989-06-15');
    await setDefault('birthday_email', true);
    const both = await Promise.all([job().runOnce(), job().runOnce()]);
    expect(both[0].created + both[1].created).toBe(5);
    expect(await rows()).toHaveLength(5);
    expect(await outbox(s.t)).toHaveLength(5);
  });

  it('is in the bell by default, and nothing is emailed', async () => {
    await born('sofia', '1989-06-15');
    expect(await job().runOnce()).toMatchObject({ created: 5, emails: 0 });
    expect(await outbox(s.t)).toEqual([]);
    const items = (await bell('user')).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'birthday', lead: 'day', occurrenceDate: '2027-06-15', years: 38 });
  });

  it('after the api was down at the send time, makes the day when it comes back, and not a day it missed altogether', async () => {
    await born('sofia', '1989-06-15');
    at('2027-06-15T07:59:00Z');
    expect(await job().runOnce()).toMatchObject({ day: null, created: 0 });
    at('2027-06-15T23:30:00Z');
    expect(await job().runOnce()).toMatchObject({ day: '2027-06-15', created: 5 });

    await sql`delete from notifications`.execute(s.t.owner);
    at('2027-06-16T09:00:00Z');
    expect(await job().runOnce()).toMatchObject({ day: '2027-06-16', created: 0 });
    // The same for a week's notice: the day it was due (8 June) was missed, so it is not sent late.
    await setDefault('birthday_lead', '1w');
    at('2027-06-09T09:00:00Z');
    expect(await job().runOnce()).toMatchObject({ created: 0 });
    at('2027-06-08T09:00:00Z');
    expect(await job().runOnce()).toMatchObject({ created: 5 });
  });

  it('keeps the day in TZ, and the notification time zone setting wins over it', async () => {
    await born('sofia', '1989-06-15');
    at('2027-06-15T11:59:00Z'); // 07:59 in New York
    expect(await job({ zone: 'America/New_York' }).runOnce()).toMatchObject({ day: null });
    at('2027-06-15T12:00:00Z');
    expect(await job({ zone: 'America/New_York' }).runOnce()).toMatchObject({ day: '2027-06-15', created: 5 });

    await sql`delete from notifications`.execute(s.t.owner);
    await setDefault('time_zone', 'Asia/Tokyo');
    at('2027-06-14T23:00:00Z'); // 08:00 on the 15th in Tokyo
    expect(await job({ zone: 'America/New_York' }).runOnce()).toMatchObject({ day: '2027-06-15', created: 5 });
  });

  it.each([
    // The clocks go forward on 14 March 2027 and back on 1 November 2026.
    ['spring forward', '2027-03-14', '2027-03-14T11:59:00Z', '2027-03-14T12:00:00Z', '2027-03-15T04:00:00.000Z'],
    ['fall back', '2026-11-01', '2026-11-01T12:59:00Z', '2026-11-01T13:00:00Z', '2026-11-02T05:00:00.000Z'],
  ])('sends at 08:00 on the day of the %s change, once', async (_name, day, early, due, midnight) => {
    await born('sofia', `1989${day.slice(4)}`);
    await setDefault('birthday_email', true);
    const running = job({ zone: 'America/New_York' });
    at(early);
    expect(await running.runOnce()).toMatchObject({ day: null, created: 0 });
    at(due);
    expect(await running.runOnce()).toMatchObject({ day, created: 5, emails: 5 });
    at(`${day}T23:00:00Z`);
    expect(await running.runOnce()).toMatchObject({ day: null, created: 0 });
    const expiry = await sql<{ e: Date }>`select distinct expires_at as e from mail_outbox`.execute(s.t.owner);
    expect(expiry.rows.map((row) => row.e.toISOString())).toEqual([midnight]);
  });

  it('keeps a 29 February birthday on 1 March in a year without one', async () => {
    await born('sofia', '1992-02-29');
    const made = async (iso: string) => {
      at(iso);
      return (await job().runOnce()).created;
    };
    expect(await made('2027-02-28T09:00:00Z')).toBe(0);
    expect(await made('2027-03-01T09:00:00Z')).toBe(5);
    expect(await made('2028-02-29T09:00:00Z')).toBe(5);
    expect(await made('2028-03-01T09:00:00Z')).toBe(0);
    await sql`delete from notifications`.execute(s.t.owner);
    await setDefault('birthday_lead', '1d');
    expect(await made('2027-02-28T09:00:00Z')).toBe(5);
    expect((await rows())[0]).toMatchObject({ occurrence: '2027-03-01', lead: '1d' });
  });

  it('works a year before, at, and a year after the same day', async () => {
    await born('sofia', '1980-12-02');
    for (const [iso, years] of [
      ['2025-12-02T09:00:00Z', 45],
      ['2026-12-02T09:00:00Z', 46],
      ['2027-12-02T09:00:00Z', 47],
    ] as const) {
      await sql`delete from notifications`.execute(s.t.owner);
      at(iso);
      expect(await job().runOnce()).toMatchObject({ day: iso.slice(0, 10), created: 5 });
      expect((await bell('user')).items[0]).toMatchObject({ occurrenceDate: iso.slice(0, 10), years });
    }
  });

  it('prunes by the same clock it makes reminders with, and the default clock is the database’s', async () => {
    const put = (date: string) =>
      sql`insert into notifications (user_id, kind, subject_person_id, occurrence_date, lead)
          values (${s.family.account.user.id}, 'birthday', ${s.family.person.sofia}, ${date}, 'day')`.execute(
        s.t.owner,
      );
    await put('2026-09-02');
    await put('2026-09-03');
    at('2026-12-02T09:00:00Z'); // 90 days before is 3 September
    await job().runOnce();
    expect((await rows()).map((row) => row.occurrence)).toEqual(['2026-09-03']);

    const before = (await sql<{ now: Date }>`select now() as now`.execute(s.t.owner)).rows[0]!.now;
    const read = await databaseClock(s.t.owner);
    const after = (await sql<{ now: Date }>`select now() as now`.execute(s.t.owner)).rows[0]!.now;
    expect(read.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(read.getTime()).toBeLessThanOrEqual(after.getTime());
  });
});

describe('who is mentioned', () => {
  it('leaves out children, anyone who could be a child, the dead, and the reader’s own birthday', async () => {
    await born('leo', '2017-06-15'); // 10
    await born('gabriel', '2009-06-15'); // exactly 18 today
    await born('tomas', '1994-06-15', 'about'); // not a day to remind of
    await born('priya', '1987-06-15');
    await died('priya', '2020');
    await born('marcus', '1986-06-15'); // the member's own
    await job().runOnce();
    const made = await rows();
    expect([...new Set(made.map((row) => row.person))].sort()).toEqual(['Gabriel', 'Marcus']);
    expect(made.filter((row) => row.person === 'Marcus').map((row) => row.who)).not.toContain('member');
    expect(made.filter((row) => row.person === 'Gabriel')).toHaveLength(5);
  });

  it('does not give a day’s notice of an eighteenth birthday', async () => {
    await born('gabriel', '2009-06-16');
    await setDefault('birthday_lead', '1d');
    expect(await job().runOnce()).toMatchObject({ created: 0 });
    await sql`delete from app_settings where key = 'notifications.birthday_lead'`.execute(s.t.owner);
    at('2027-06-16T09:00:00Z');
    expect(await job().runOnce()).toMatchObject({ created: 5 });
  });

  it('never names to an account a person it cannot see, in the bell or in an email', async () => {
    await born('sofia', '1989-06-15');
    await born('daniel', '1958-06-15');
    await setDefault('birthday_email', true);
    // Today every account reads the whole tree, so the read rule is narrowed here, in the one function that holds it, to show
    // that the job and the bell both ask it for each account.
    const original = (
      await sql<{ def: string }>`
        select pg_get_functiondef('kinship_auth.notification_can_see_person(uuid, uuid)'::regprocedure) as def`.execute(
        s.t.owner,
      )
    ).rows[0]!.def;
    const hidden = s.family.account.user;
    await sql`alter function kinship_auth.notification_can_see_person(uuid, uuid) rename to can_see_original`.execute(
      s.t.owner,
    );
    try {
      await sql
        .raw(
          `create function kinship_auth.notification_can_see_person(p_user uuid, p_person uuid) returns boolean
             language sql stable security definer set search_path = pg_catalog, public as $$
             select kinship_auth.can_see_original(p_user, p_person)
                and not (p_user = '${hidden.id}'::uuid and p_person = '${s.family.person.sofia}'::uuid) $$`,
        )
        .execute(s.t.owner);
      expect(await job().runOnce()).toMatchObject({ created: 9, emails: 9 });
      const mine = (await rows()).filter((row) => row.who === 'user').map((row) => row.person);
      expect(mine).toEqual(['Daniel']);
      const sent = await s.flush();
      const toHidden = sent.filter((mail) => mail.to === hidden.email);
      expect(toHidden).toHaveLength(1);
      expect(`${toHidden[0]!.subject}${toHidden[0]!.text}${toHidden[0]!.html}`).not.toContain('Sofia');
      expect(sent.filter((mail) => mail.subject.includes('Sofia'))).toHaveLength(4);
    } finally {
      await sql`drop function if exists kinship_auth.notification_can_see_person(uuid, uuid)`.execute(s.t.owner);
      await sql`alter function kinship_auth.can_see_original(uuid, uuid) rename to notification_can_see_person`.execute(
        s.t.owner,
      );
    }
    const restored = await sql<{ def: string }>`
      select pg_get_functiondef('kinship_auth.notification_can_see_person(uuid, uuid)'::regprocedure) as def`.execute(
      s.t.owner,
    );
    expect(restored.rows[0]!.def).toBe(original);
  });

  it('makes nothing for a disabled account', async () => {
    await born('sofia', '1989-06-15');
    await sql`update users set disabled_at = now() where id = ${s.family.account.user.id}`.execute(s.t.owner);
    expect(await job().runOnce()).toMatchObject({ created: 4 });
    expect(await who()).not.toContain('user');
  });

  it('takes a reminder out of the bell when the record no longer supports it, and never emails it again', async () => {
    await born('sofia', '1989-06-15');
    await born('daniel', '1958-06-15');
    await setDefault('birthday_email', true);
    const running = job();
    await running.runOnce();
    expect((await bell('user')).unread).toBe(2);
    await born('sofia', '2015-06-15'); // corrected: a child
    await died('daniel', '2027-06');
    expect(await running.runOnce()).toMatchObject({ hidden: 10 });
    expect(await bell('user')).toMatchObject({ unread: 0, items: [] });
    await born('sofia', '1989-06-15');
    expect(await job().runOnce()).toMatchObject({ created: 0, emails: 0 });
    expect(await outbox(s.t)).toHaveLength(10);
  });
});

describe('remembrance days', () => {
  it('are off until chosen, show in the bell on the day, and are not emailed', async () => {
    await died('walter', '1999-06-15');
    await setDefault('birthday_email', true);
    expect(await job().runOnce()).toMatchObject({ created: 0 });
    await choose('member', 'remembrance_in_app', true);
    await choose('member', 'remembrance_email', true);
    expect(await job().runOnce()).toMatchObject({ created: 1, emails: 0 });
    expect(await rows()).toMatchObject([
      { who: 'member', kind: 'remembrance', person: 'Walter', occurrence: '2027-06-15', lead: 'day', in_app: true },
    ]);
    expect(await outbox(s.t)).toEqual([]);
    expect((await bell('member')).items[0]).toMatchObject({ kind: 'remembrance', years: 28 });
  });

  it('are made even for someone who takes no birthday reminders', async () => {
    await died('walter', '1999-06-15');
    await setDefault('remembrance_in_app', true);
    await setDefault('birthday_lead', 'none');
    expect(await job().runOnce()).toMatchObject({ created: 5 });
  });
});

describe('each account’s choices, and its email', () => {
  it('queues one email per lead time, each saying when, with the relationship and the My settings link', async () => {
    await born('sofia', '1989-06-15');
    await setDefault('birthday_email', true);
    await choose('unlinked', 'birthday_lead', '1d');
    await choose('user', 'birthday_lead', '1w');
    await choose('superadmin', 'birthday_lead', 'none');
    await choose('familyadmin', 'birthday_email', false);
    const sent: Array<{ day: string; to: string; subject: string; text: string; html: string | null }> = [];
    for (let day = 6; day <= 16; day++) {
      const date = `2027-06-${String(day).padStart(2, '0')}`;
      at(`${date}T09:00:00Z`);
      await job().runOnce();
      await job().runOnce();
      for (const mail of await s.flush()) sent.push({ day: date, ...mail });
    }
    const email = (key: AccountKey) => s.family.account[key].email;
    expect(sent.map((m) => [m.day, m.to, m.subject])).toEqual([
      ['2027-06-08', email('user'), '1 birthday in one week'],
      ['2027-06-14', email('unlinked'), 'Sofia Hale turns 38 tomorrow'],
      ['2027-06-15', email('member'), 'Sofia Hale turns 38 today'],
    ]);
    const mine = sent[2]!;
    expect(mine.text).toContain('Your sister, Sofia Hale, turns 38 today.');
    expect(mine.text).toContain('Turns 38 · Sister · Tuesday, ');
    expect(mine.text).toContain(`${PUBLIC_URL}/people/${s.family.person.sofia}`);
    expect(mine.text).toContain(`${PUBLIC_URL}/settings`);
    expect(mine.html).toContain(`href="${PUBLIC_URL}/settings"`);
    expect(mine.text).toContain('Children under 18 are never included.');
    expect(sent[1]!.text).not.toContain('Your sister');
    // One row each (the SuperAdmin takes none).
    expect(await rows()).toMatchObject([
      { who: 'familyadmin', lead: 'day', emailed: false, in_app: true },
      { who: 'member', lead: 'day', emailed: true },
      { who: 'unlinked', lead: '1d', emailed: true },
      { who: 'user', lead: '1w', emailed: true },
    ]);
  });

  it('gathers a week’s notice into one email', async () => {
    await born('sofia', '1989-06-22');
    await born('daniel', '1958-06-22');
    await choose('user', 'birthday_lead', '1w');
    await choose('user', 'birthday_email', true);
    await job().runOnce();
    const sent = await s.flush();
    expect(sent.map((m) => m.subject)).toEqual(['2 birthdays in one week']);
    expect(sent[0]!.text).toContain('Sofia Hale');
    expect(sent[0]!.text).toContain('Daniel Hale');
  });

  it('keeps an emailed reminder out of the bell for someone who wants email only', async () => {
    await born('sofia', '1989-06-15');
    await choose('user', 'birthday_in_app', false);
    await choose('user', 'birthday_email', true);
    await job().runOnce();
    expect((await rows()).find((row) => row.who === 'user')).toMatchObject({ in_app: false, emailed: true });
    expect((await bell('user')).items).toEqual([]);
    expect(await s.flush()).toHaveLength(1);
  });

  it('with email not set up makes the bell reminders and queues nothing', async () => {
    await born('sofia', '1989-06-15');
    await setDefault('birthday_email', true);
    expect(await job({ mail: 'off' }).runOnce()).toMatchObject({ created: 5, emails: 0 });
    await sql`delete from notifications`.execute(s.t.owner);
    const unconfigured = createMailService({
      config: { provider: 'off' },
      ownerDb: () => s.t.owner,
      transport: memoryTransport(),
      log: () => undefined,
    });
    const running = createNotificationJob({
      owner: () => s.t.owner,
      mail: unconfigured,
      publicUrl: PUBLIC_URL,
      installTimeZone: 'UTC',
      log: () => undefined,
      clock: () => Promise.resolve(clock.now),
    });
    expect(await running.runOnce()).toMatchObject({ created: 5, emails: 0 });
    expect(await outbox(s.t)).toEqual([]);
    await unconfigured.close();
  });
});

describe('the settings routes', () => {
  const choices = {
    birthdayLead: '1w',
    birthdayInApp: false,
    birthdayEmail: true,
    remembranceInApp: null,
    remembranceEmail: null,
    digest: null,
  };

  it('shows an account its choices beside the install defaults, and saves only its own', async () => {
    const before = await s.as('user', 'GET', '/api/notifications/settings');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      choices: { birthdayLead: null, birthdayInApp: null },
      defaults: { birthdayLead: 'day', birthdayInApp: true, birthdayEmail: false },
      mail: true,
    });
    const saved = await s.as('user', 'PUT', '/api/notifications/settings', choices);
    expect(saved).toMatchObject({ status: 200, body: { choices } });
    expect((await s.as('member', 'GET', '/api/notifications/settings')).body?.choices.birthdayLead).toBeNull();
    expect((await s.as('anonymous', 'GET', '/api/notifications/settings')).status).toBe(401);
    expect((await s.as('anonymous', 'PUT', '/api/notifications/settings', choices)).status).toBe(401);
    expect((await s.as('user', 'PUT', '/api/notifications/settings', { birthdayLead: 'day' })).status).toBe(400);
    expect(
      (await s.as('user', 'PUT', '/api/notifications/settings', { ...choices, birthdayLead: 'month' })).status,
    ).toBe(400);
  });

  it('lets only a SuperAdmin read and change the install defaults and the time zone', async () => {
    for (const account of ['familyadmin', 'member', 'user'] as const) {
      expect((await s.as(account, 'GET', '/api/admin/notification-defaults')).status, account).toBe(403);
      expect(
        (await s.as(account, 'PUT', '/api/admin/notification-defaults', { birthdayEmail: true })).status,
        account,
      ).toBe(403);
    }
    expect((await s.as('anonymous', 'GET', '/api/admin/notification-defaults')).status).toBe(401);
    expect((await s.as('superadmin', 'GET', '/api/admin/notification-defaults')).body).toMatchObject({
      timeZone: null,
      installTimeZone: 'UTC',
      mail: true,
    });
    const saved = await s.as('superadmin', 'PUT', '/api/admin/notification-defaults', {
      birthdayLead: '1d',
      birthdayEmail: true,
      timeZone: 'America/New_York',
    });
    expect(saved).toMatchObject({
      status: 200,
      body: {
        defaults: { birthdayLead: '1d', birthdayEmail: true, birthdayInApp: true },
        timeZone: 'America/New_York',
      },
    });
    expect((await s.as('user', 'GET', '/api/notifications/settings')).body?.defaults).toMatchObject({
      birthdayLead: '1d',
      birthdayEmail: true,
    });
    const cleared = await s.as('superadmin', 'PUT', '/api/admin/notification-defaults', { timeZone: null });
    expect(cleared.body).toMatchObject({ timeZone: null, defaults: { birthdayLead: '1d' } });
    for (const bad of [
      { timeZone: 'Mars/Olympus' },
      { birthdayLead: 'month' },
      { digest: 'yes' },
      { remembranceEmail: true },
    ]) {
      expect((await s.as('superadmin', 'PUT', '/api/admin/notification-defaults', bad)).status).toBe(400);
    }
  });
});
