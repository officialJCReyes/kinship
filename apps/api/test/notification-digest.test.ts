// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The weekly digest (step 57c, ADR 0045). Fixed: Sunday from 18:00 in the notification time zone, birthdays from that Sunday to
// the Saturday, and what is new since the previous Sunday 18:00. The job reads one clock (here the test's), and every row a test
// adds is dated from that clock, never from the real now(). 13 June 2027 is a Sunday.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DIGEST_SECTION_MAX, digestMentionable, digestWeek } from '@kinship/shared';
import { createMailService } from '../src/mail/outbox.js';
import { createNotificationJob } from '../src/notifications/job.js';
import { memoryTransport } from './helpers/fake-mail.js';
import { ACCOUNTS, insertPersonRow } from './helpers/family.js';
import type { AccountKey, PersonKey } from './helpers/family.js';
import { PUBLIC_URL, flowSetup, outbox } from './helpers/flows.js';
import type { FlowSetup } from './helpers/flows.js';

let s: FlowSetup;
const clock = { now: new Date('2027-06-13T18:00:00Z') };
const at = (iso: string) => (clock.now = new Date(iso));
/** Rows added in a test, removed before the next. */
let added: string[] = [];

beforeAll(async () => {
  s = await flowSetup({ now: () => clock.now });
}, 60_000);
afterAll(async () => s.close());

beforeEach(async () => {
  at('2027-06-13T18:00:00Z');
  await s.flush();
  const owner = s.t.owner;
  await sql`delete from mail_outbox`.execute(owner);
  await sql`delete from notifications`.execute(owner);
  await sql`delete from media_files`.execute(owner);
  if (added.length > 0) await sql`delete from people where id = any(${added}::uuid[])`.execute(owner);
  added = [];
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

const born = (key: PersonKey, value: string) =>
  sql`update people set birth_date = ${value}, birth_precision = 'exactly' where id = ${s.family.person[key]}`.execute(
    s.t.owner,
  );
const setDefault = (name: string, value: unknown) =>
  sql`insert into app_settings (key, value) values (${`notifications.${name}`}, ${JSON.stringify(value)}::jsonb)`.execute(
    s.t.owner,
  );
const choose = (who: AccountKey, value: boolean | null) =>
  sql`update users set notify_digest = ${value} where id = ${s.family.account[who].id}`.execute(s.t.owner);
const everyone = () => setDefault('digest', true);

/** A photo uploaded at `iso`, showing these people. */
async function photo(iso: string, ...people: PersonKey[]): Promise<void> {
  const hex = (n: number) => randomBytes(n).toString('hex');
  const made = await sql<{ id: string }>`
    insert into media_files (storage_id, avatar_storage_id, mime, size, avatar_size, width, height, key_id, created_at)
    values (${hex(16)}, ${hex(16)}, 'image/jpeg', 10, 5, 10, 10, ${hex(8)}, ${iso})
    returning id`.execute(s.t.owner);
  for (const key of people) {
    await sql`insert into media_people (media_id, person_id) values (${made.rows[0]!.id}, ${s.family.person[key]})`.execute(
      s.t.owner,
    );
  }
}

/** A person added to the tree at `iso`. */
async function newPerson(
  iso: string,
  given: string,
  extra: { birth?: string | null; deceased?: boolean; placeholder?: boolean } = {},
): Promise<string> {
  // A placeholder ("Unknown father") has no name and no dates.
  const id = extra.placeholder
    ? (
        await sql<{ id: string }>`
          insert into people (given_name, surname, gender, is_placeholder, created_at)
          values ('', '', 'male', true, ${iso}) returning id`.execute(s.t.owner)
      ).rows[0]!.id
    : await insertPersonRow(s.t.owner, given, 'Brooks', {
        birth: extra.birth ?? null,
        deceased: extra.deceased ?? false,
      });
  added.push(id);
  await sql`update people set created_at = ${iso} where id = ${id}`.execute(s.t.owner);
  return id;
}

interface DigestRow {
  who: string;
  occurrence: string;
  in_app: boolean;
  emailed: boolean;
}
const digests = async () =>
  (
    await sql<DigestRow>`
      select u.display_name as who, n.occurrence_date::text as occurrence, n.in_app, n.emailed_at is not null as emailed
        from notifications n join users u on u.id = n.user_id
       where n.kind = 'digest' order by u.display_name`.execute(s.t.owner)
  ).rows;
const sentTo = async (who: AccountKey) => (await s.flush()).filter((m) => m.to === s.family.account[who].email);

describe('the week (shared rules)', () => {
  it('starts on a Sunday and ends on the Saturday; any other day has no digest week', () => {
    expect(digestWeek('2027-06-13')).toEqual({
      first: '2027-06-13',
      last: '2027-06-19',
      days: ['2027-06-13', '2027-06-14', '2027-06-15', '2027-06-16', '2027-06-17', '2027-06-18', '2027-06-19'],
    });
    for (const day of ['2027-06-12', '2027-06-14', '2027-06-19']) expect(digestWeek(day)).toBeNull();
    // Across a month and a year.
    expect(digestWeek('2028-12-31')).toMatchObject({ last: '2029-01-06' });
  });

  it('names the dead always and the living only when certainly an adult on the Sunday', () => {
    const living = (value: string | null) => ({
      birth: value ? { value, precision: 'exactly' as const } : null,
      death: null,
      deceased: false,
    });
    expect(digestMentionable(living('1989-06-15'), '2027-06-13')).toBe(true);
    expect(digestMentionable(living('2009-06-13'), '2027-06-13')).toBe(true);
    expect(digestMentionable(living('2009-06-14'), '2027-06-13')).toBe(false);
    expect(digestMentionable(living('2009'), '2027-06-13')).toBe(false);
    expect(digestMentionable(living(null), '2027-06-13')).toBe(false);
    expect(digestMentionable({ birth: null, death: null, deceased: true }, '2027-06-13')).toBe(true);
  });
});

describe('when it is sent', () => {
  it('waits for Sunday 18:00, sends once, and a second run or a restarted api sends nothing more', async () => {
    await everyone();
    await born('sofia', '1989-06-15');
    at('2027-06-13T17:59:00Z');
    expect((await job().runOnce()).digest).toEqual({ week: null, created: 0, emails: 0 });
    at('2027-06-13T18:00:00Z');
    const running = job();
    expect((await running.runOnce()).digest).toEqual({ week: '2027-06-13', created: 5, emails: 5 });
    at('2027-06-13T23:00:00Z');
    expect((await running.runOnce()).digest).toEqual({ week: null, created: 0, emails: 0 });
    expect((await job().runOnce()).digest).toEqual({ week: '2027-06-13', created: 0, emails: 0 });
    expect(await digests()).toEqual(
      [...ACCOUNTS].sort().map((who) => ({ who, occurrence: '2027-06-13', in_app: false, emailed: true })),
    );
    expect((await s.flush()).map((m) => m.subject)).toEqual(Array(5).fill('A quiet week in the Hale Family tree'));
  });

  it('makes nothing twice when two jobs run at the same moment', async () => {
    await everyone();
    await born('sofia', '1989-06-15');
    const both = await Promise.all([job().runOnce(), job().runOnce()]);
    expect(both[0].digest.created + both[1].digest.created).toBe(5);
    expect(await digests()).toHaveLength(5);
    expect(await outbox(s.t)).toHaveLength(5);
  });

  it('skips a week the api missed: nothing on Monday, nothing on another day', async () => {
    await everyone();
    await born('sofia', '1989-06-15');
    for (const iso of [
      '2027-06-14T09:00:00Z',
      '2027-06-14T19:00:00Z',
      '2027-06-12T19:00:00Z',
      '2027-06-19T23:00:00Z',
    ]) {
      at(iso);
      expect((await job().runOnce()).digest, iso).toEqual({ week: null, created: 0, emails: 0 });
    }
    expect(await digests()).toEqual([]);
  });

  it('keeps Sunday 18:00 in the notification time zone, across the spring change', async () => {
    await everyone();
    // 14 March 2027 is a Sunday and the day the clocks go forward in New York: 18:00 is 22:00 UTC that day, while the
    // previous Sunday's 18:00 was 23:00 UTC.
    await photo('2027-03-07T22:59:00Z', 'sofia'); // 17:59 the Sunday before: last week's
    await photo('2027-03-07T23:00:00Z', 'daniel'); // 18:00 the Sunday before: this week's
    await photo('2027-03-14T21:59:00Z', 'elena'); // 17:59 today: this week's
    await photo('2027-03-14T22:00:00Z', 'rosa'); // 18:00 today: next week's
    at('2027-03-14T21:59:00Z');
    expect((await job({ zone: 'America/New_York' }).runOnce()).digest.week).toBeNull();
    at('2027-03-14T22:00:00Z');
    expect((await job({ zone: 'America/New_York' }).runOnce()).digest).toMatchObject({ week: '2027-03-14', emails: 5 });
    const mine = (await sentTo('user'))[0]!;
    expect(mine.text).toContain('Daniel Hale');
    expect(mine.text).toContain('Elena Ruiz');
    expect(mine.text).not.toContain('Sofia Hale');
    expect(mine.text).not.toContain('Rosa Mendez');
    const expiry = await sql<{ e: Date }>`select distinct expires_at as e from mail_outbox`.execute(s.t.owner);
    // The end of Monday in New York.
    expect(expiry.rows.map((row) => row.e.toISOString())).toEqual(['2027-03-16T04:00:00.000Z']);
  });

  it('a run at 23:00 sees the same week as one at 18:00: what was added after 18:00 waits for next week', async () => {
    await everyone();
    await photo('2027-06-13T17:30:00Z', 'daniel');
    await photo('2027-06-13T18:30:00Z', 'sofia');
    at('2027-06-13T23:00:00Z');
    await job().runOnce();
    const mine = (await sentTo('user'))[0]!;
    expect(mine.text).toContain('Daniel Hale');
    expect(mine.text).not.toContain('Sofia Hale');
    // A week later, Sofia's photo is in.
    at('2027-06-20T18:00:00Z');
    await job().runOnce();
    const next = (await sentTo('user'))[0]!;
    expect(next.text).toContain('Sofia Hale');
    expect(next.text).not.toContain('Daniel Hale');
    expect((await digests()).map((row) => row.occurrence)).toContain('2027-06-20');
  });
});

describe('who gets it', () => {
  it('is off by default; the install default reaches those who never chose, and an own choice wins', async () => {
    await born('sofia', '1989-06-15');
    expect((await job().runOnce()).digest).toEqual({ week: '2027-06-13', created: 0, emails: 0 });
    await choose('member', true);
    await sql`delete from notifications`.execute(s.t.owner);
    expect((await job().runOnce()).digest).toMatchObject({ created: 1, emails: 1 });
    expect((await digests()).map((row) => row.who)).toEqual(['member']);

    await sql`delete from notifications`.execute(s.t.owner);
    await everyone();
    await choose('user', false);
    await choose('member', null);
    expect((await job().runOnce()).digest).toMatchObject({ created: 4, emails: 4 });
    expect((await digests()).map((row) => row.who)).toEqual(['familyadmin', 'member', 'superadmin', 'unlinked']);
  });

  it('with email not set up makes no row at all', async () => {
    await everyone();
    await born('sofia', '1989-06-15');
    expect((await job({ mail: 'off' }).runOnce()).digest).toEqual({ week: '2027-06-13', created: 0, emails: 0 });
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
    expect((await running.runOnce()).digest).toMatchObject({ created: 0, emails: 0 });
    expect(await digests()).toEqual([]);
    expect(await outbox(s.t)).toEqual([]);
    await unconfigured.close();
  });

  it('records a week with nothing in it and sends nothing', async () => {
    await everyone();
    expect((await job().runOnce()).digest).toEqual({ week: '2027-06-13', created: 5, emails: 0 });
    expect((await digests()).every((row) => !row.emailed && !row.in_app)).toBe(true);
    expect(await outbox(s.t)).toEqual([]);
  });

  it('never shows in the bell', async () => {
    await everyone();
    await born('sofia', '1989-06-15');
    await job().runOnce();
    expect((await s.as('user', 'GET', '/api/notifications')).body).toMatchObject({ unread: 0, items: [] });
  });
});

describe('what it holds', () => {
  it('lists the birthdays from Sunday to Saturday, and only of adults other than the reader', async () => {
    await choose('member', true);
    await born('sofia', '1989-06-13'); // Sunday
    await born('daniel', '1958-06-19'); // Saturday
    await born('elena', '1960-06-12'); // the Saturday before
    await born('rosa', '1934-06-20'); // the Sunday after
    await born('gabriel', '2009-06-16'); // turns 18 on the Wednesday: not certainly an adult on the Sunday
    await born('leo', '2017-06-14'); // a child
    await born('marcus', '1986-06-15'); // the reader's own
    await born('priya', '1987-06-17');
    await job().runOnce();
    const [mail] = await sentTo('member');
    expect(mail!.subject).toBe('A quiet week in the Hale Family tree');
    expect(mail!.text).toContain('Here is who has a birthday from Jun 13, 2027 to Jun 19, 2027.');
    const birthdayLines = mail!.text.split('\n').filter((line) => line.includes('Turns '));
    expect(birthdayLines).toEqual([
      'Sofia Hale. Turns 38 · Sister · Sunday, Jun 13, 2027',
      'Priya Nair. Turns 40 · Wife · Thursday, Jun 17, 2027',
      'Daniel Hale. Turns 69 · Father · Saturday, Jun 19, 2027',
    ]);
    for (const name of ['Elena', 'Rosa', 'Gabriel', 'Leo', 'Marcus']) expect(mail!.text).not.toContain(name);
  });

  it('lists the people in new photos and the people new on the tree, and no child, unknown age or placeholder', async () => {
    await choose('member', true);
    await born('sofia', '1989-03-02');
    await born('leo', '2017-03-02');
    await photo('2027-06-10T12:00:00Z', 'sofia', 'leo');
    await photo('2027-06-11T12:00:00Z', 'sofia');
    await photo('2027-06-11T13:00:00Z', 'walter'); // dead: always allowed
    await photo('2027-06-11T14:00:00Z', 'tomas'); // a birth year only (1994): certainly an adult
    await photo('2027-06-11T15:00:00Z', 'marcus'); // the reader
    await photo('2027-06-12T12:00:00Z', 'sofia', 'walter'); // counted once in the total
    await photo('2027-06-06T17:59:00Z', 'daniel'); // last week
    await newPerson('2027-06-09T12:00:00Z', 'Naomi', { birth: '1990-02-01' });
    await newPerson('2027-06-09T13:00:00Z', 'Iris', { deceased: true });
    await newPerson('2027-06-09T14:00:00Z', 'Ollie', { birth: '2020-01-01' });
    await newPerson('2027-06-09T15:00:00Z', 'Nobody', {});
    await newPerson('2027-06-09T16:00:00Z', 'Stand', { placeholder: true });
    await newPerson('2027-06-06T17:00:00Z', 'Early', { birth: '1970-01-01' });
    await job().runOnce();
    const [mail] = await sentTo('member');
    expect(mail!.subject).toBe('This week in the Hale Family tree');
    const text = mail!.text;
    expect(text).toContain('NEW PHOTOS');
    expect(text).toContain('Sofia Hale. 3 new photos');
    expect(text).toContain('Walter Hale. 2 new photos');
    expect(text).toContain('Tomas Navarro. 1 new photo');
    expect(text).toContain('NEW ON THE TREE');
    expect(text).toContain('Naomi Brooks. Added Wednesday, Jun 9, 2027');
    expect(text).toContain('Iris Brooks. Added Wednesday, Jun 9, 2027');
    expect(text).toContain('No birthdays this week.');
    // Two cards under "New on the tree": the placeholder (no name) is not one of them.
    expect(
      text
        .split('NEW ON THE TREE')[1]!
        .split('\n')
        .filter((line) => line.includes('Added ')),
    ).toHaveLength(2);
    for (const name of ['Leo', 'Marcus', 'Daniel', 'Ollie', 'Nobody', 'Stand', 'Early']) {
      expect(text, name).not.toContain(name);
    }
    expect(text).toContain(`Open KinShip: ${PUBLIC_URL}/`);
    expect(text).toContain(`${PUBLIC_URL}/settings`);
    expect(text).toContain('Children under 18 are never included.');
    // The preview line many inboxes show.
    expect(mail!.html).toContain('5 new photos and 2 new people.');
  });

  it(`shows at most ${DIGEST_SECTION_MAX} cards in a section, then how many more`, async () => {
    await choose('user', true);
    for (let i = 0; i < DIGEST_SECTION_MAX + 2; i++) {
      await newPerson(`2027-06-10T12:${String(i).padStart(2, '0')}:00Z`, `Cousin${String(i).padStart(2, '0')}`, {
        birth: '1980-01-01',
      });
    }
    await job().runOnce();
    const [mail] = await sentTo('user');
    expect(mail!.text).toContain(`Cousin${DIGEST_SECTION_MAX - 1} Brooks`);
    expect(mail!.text).not.toContain(`Cousin${DIGEST_SECTION_MAX} Brooks`);
    expect(mail!.text).toContain('And 2 more.');
    expect(mail!.html).toContain(`${DIGEST_SECTION_MAX + 2} new people.`);
  });

  it('uses an admin’s wording for both subjects', async () => {
    await choose('user', true);
    await born('sofia', '1989-06-15');
    await sql`insert into mail_template_overrides (template, subject, blocks)
              values ('weekly_digest', 'Hale news', ${JSON.stringify({ quiet_subject: 'Hale birthdays' })}::jsonb)`.execute(
      s.t.owner,
    );
    try {
      await job().runOnce();
      expect((await sentTo('user')).map((m) => m.subject)).toEqual(['Hale birthdays']);
      await sql`delete from notifications`.execute(s.t.owner);
      await photo('2027-06-10T12:00:00Z', 'daniel');
      await job().runOnce();
      expect((await sentTo('user')).map((m) => m.subject)).toEqual(['Hale news']);
    } finally {
      await sql`delete from mail_template_overrides where template = 'weekly_digest'`.execute(s.t.owner);
    }
  });
});
