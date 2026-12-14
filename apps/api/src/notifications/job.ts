// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The daily reminders (step 57b, ADR 0045): birthday and remembrance rows, and the birthday emails.
//
//   * One clock: the database's now(), read once per run. The day, the send hour, what is pruned and the time an email is marked
//     queued all come from it (tests pass their own). The outbox keeps the api's clock for its own sending (ADR 0041).
//   * The day is the one in the notification time zone (app_settings notifications.time_zone, else TZ, else UTC). From 08:00
//     there, a run makes what is due that day. A restart or a late start the same day makes it; a day the api missed
//     altogether is not made up (a missed "one week before" is not sent late).
//   * At least once, never twice: each account is one transaction that inserts with ON CONFLICT DO NOTHING and queues the email
//     only for the rows that won. A second run, or a second api container, finds them there.
//   * Who is mentioned: kinship_auth.notification_can_see_person decides what an account may see; the shared rules decide whose
//     day it is and that a living person is certainly an adult (the ADR 0040 age rule). Each account's transaction carries that
//     account as the signed-in user, so a non-superuser owner meets row-level security as that account.
//   * Corrections: every tick, a reminder that no longer holds (a birth year corrected to a child's, a person marked deceased, a
//     date changed) leaves the bell. The row stays, so nothing is emailed twice.
//   * The weekly digest (step 57c): on Sunday from 18:00 in the same zone, by email only, to the accounts that turned it on. Its
//     birthdays are those from that Sunday to Saturday; what is new is what was added from the previous Sunday 18:00 to this
//     Sunday 18:00, two fixed instants, so a run at 18:00 and one at 23:00 say the same. One row per account per week (the
//     Sunday, lead 'week', not in the bell) with the email queued in the same transaction; a week with nothing in it is recorded
//     and not sent. A Sunday evening the api missed is not made up on Monday.
import {
  DIGEST_SEND_HOUR,
  LEAD_DAYS,
  NOTIFICATION_SEND_HOUR,
  addDaysIso,
  birthdayMentionable,
  createTranslator,
  digestMentionable,
  digestWeek,
  customStepTitle,
  displayName,
  effectiveNotifications,
  en,
  formatPartialDate,
  monthDaysKeptOn,
  remembranceMentionable,
  renderRelName,
} from '@kinship/shared';
import type {
  AnniversaryFacts,
  DateFormat,
  LineageView,
  MessageKey,
  NameForm,
  NameParts,
  PartialDate,
  SendLead,
} from '@kinship/shared';
import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';
import { localDay, localParts, zonedInstant } from '../backup/schedule-time.js';
import { isMailAddress } from '../config.js';
import type { Database, UntypedDb } from '../db.js';
import type { Job, JobLog } from '../jobs/runner.js';
import { enqueueTemplate } from '../mail/enqueue.js';
import type { MailService } from '../mail/outbox.js';
import type { BirthdayPerson, DigestNewPerson, DigestPhotoPerson } from '../mail/templates/index.js';
import { relationshipBetween } from '../people/relationship.js';
import { USER_SETTING } from '../request-context.js';
import { readNotificationChoices, readNotificationDefaults, readStoredTimeZone } from './settings.js';

const t = createTranslator(en);

export interface NotificationJobDeps {
  /** Connected as the owner role. */
  owner: () => UntypedDb;
  mail: MailService | undefined;
  /** PUBLIC_URL. */
  publicUrl: string;
  /** TZ, else UTC. */
  installTimeZone: string;
  log: JobLog;
  /** Tests: the clock. The default is the database's. */
  clock?: () => Promise<Date>;
}

export interface NotificationRun {
  /** The day the run made reminders for, or null when none were due (too early, or done already). */
  day: string | null;
  created: number;
  emails: number;
  hidden: number;
  /** The weekly digest: the Sunday it was made for (null when none was due), the rows made and the emails queued. */
  digest: { week: string | null; created: number; emails: number };
}

export async function databaseClock(db: UntypedDb): Promise<Date> {
  const result = await sql<{ now: Date }>`select now() as now`.execute(db);
  return result.rows[0]!.now;
}

interface Recipient {
  id: string;
  email: string;
  person_id: string | null;
  date_format: DateFormat;
  name_form: NameForm;
  show_prefix: boolean;
  show_suffix: boolean;
  lineage_view: LineageView;
}

interface PersonRow {
  id: string;
  given_name: string;
  surname: string;
  second_surname: string | null;
  married_surname: string | null;
  name_prefix: string | null;
  name_suffix: string | null;
  nickname: string | null;
  birth_date: string | null;
  birth_precision: PartialDate['precision'];
  death_date: string | null;
  death_precision: PartialDate['precision'];
  deceased: boolean;
}

const PERSON_FIELDS = sql.raw(
  `p.id, p.given_name, p.surname, p.second_surname, p.married_surname, p.name_prefix, p.name_suffix, p.nickname,
   p.birth_date::text as birth_date, p.birth_precision, p.death_date::text as death_date, p.death_precision, p.deceased`,
);

const facts = (row: PersonRow): AnniversaryFacts => ({
  birth: row.birth_date ? { value: row.birth_date, precision: row.birth_precision } : null,
  death: row.death_date ? { value: row.death_date, precision: row.death_precision } : null,
  deceased: row.deceased,
});

const nameParts = (row: PersonRow): NameParts => ({
  givenName: row.given_name,
  surname: row.surname,
  secondSurname: row.second_surname,
  marriedSurname: row.married_surname,
  namePrefix: row.name_prefix,
  nameSuffix: row.name_suffix,
  nickname: row.nickname,
});

async function actingAs<T>(db: UntypedDb, userId: string, fn: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
  return (db as unknown as Kysely<Database>).transaction().execute(async (trx) => {
    await sql`select set_config(${USER_SETTING}, ${userId}, true)`.execute(trx);
    return fn(trx);
  });
}

/** The people this account may be told about whose birth or death date has its anniversary on `occurrence`. */
async function candidates(
  trx: Transaction<Database>,
  recipient: Recipient,
  column: 'birth_date' | 'death_date',
  occurrence: string,
): Promise<PersonRow[]> {
  const result = await sql<PersonRow>`
    select ${PERSON_FIELDS} from people p
     where not p.is_placeholder
       and length(p.${sql.ref(column)}::text) = 10
       and right(p.${sql.ref(column)}::text, 5) = any(${monthDaysKeptOn(occurrence)})
       and kinship_auth.notification_can_see_person(${recipient.id}::uuid, p.id)
     order by p.surname, p.given_name, p.id`.execute(trx);
  return result.rows;
}

/** Inserts one reminder unless it is there already; true when this call made it. */
async function remember(
  trx: Transaction<Database>,
  row: {
    user: string;
    kind: 'birthday' | 'remembrance';
    person: string;
    occurrence: string;
    lead: SendLead;
    inApp: boolean;
  },
): Promise<string | null> {
  const result = await sql<{ id: string }>`
    insert into notifications (user_id, kind, subject_person_id, occurrence_date, lead, in_app)
    values (${row.user}, ${row.kind}, ${row.person}, ${row.occurrence}, ${row.lead}, ${row.inApp})
    on conflict (user_id, kind, subject_person_id, occurrence_date, lead) do nothing
    returning id`.execute(trx);
  return result.rows[0]?.id ?? null;
}

const ymd = (day: string) => day.split('-').map(Number) as [number, number, number];

/** The instant a wall-clock time happens on a YYYY-MM-DD day in a zone. */
const instantOn = (day: string, hour: number, zone: string) => {
  const [y, m, d] = ymd(day);
  return zonedInstant(y, m, d, hour, 0, zone);
};

const nameOf = (recipient: Recipient, person: PersonRow) =>
  displayName(nameParts(person), {
    nameForm: recipient.name_form,
    showPrefix: recipient.show_prefix,
    showSuffix: recipient.show_suffix,
  });

async function treeName(trx: Transaction<Database>): Promise<string> {
  return (await sql<{ name: string }>`select name from family_tree limit 1`.execute(trx)).rows[0]?.name ?? 'family';
}

function weekdayDate(day: string, format: DateFormat): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return `${t(`date.weekdayLong.${weekday}` as MessageKey)}, ${formatPartialDate({ value: day }, format, t)}`;
}

async function relationshipWord(
  trx: Transaction<Database>,
  recipient: Recipient,
  person: string,
): Promise<string | null> {
  if (!recipient.person_id) return null;
  const answer = await relationshipBetween(trx, recipient.person_id, person, recipient.lineage_view);
  if (answer.kind === 'none' || answer.kind === 'self') return null;
  const own = customStepTitle(answer);
  if (own) return own;
  if (!answer.name) return null;
  const word = renderRelName(answer.name, t);
  return word.charAt(0).toLowerCase() + word.slice(1);
}

/** A birthday card's facts for this account. */
async function birthdayPerson(
  trx: Transaction<Database>,
  recipient: Recipient,
  person: PersonRow,
  occurrence: string,
  publicUrl: string,
): Promise<BirthdayPerson> {
  return {
    name: nameOf(recipient, person),
    given: person.given_name,
    relationship: await relationshipWord(trx, recipient, person.id),
    age: Number(occurrence.slice(0, 4)) - Number(person.birth_date!.slice(0, 4)),
    date: weekdayDate(occurrence, recipient.date_format),
    link: `${publicUrl}/people/${person.id}`,
  };
}

export function createNotificationJob(deps: NotificationJobDeps): Job & { runOnce(): Promise<NotificationRun> } {
  const publicUrl = deps.publicUrl.replace(/\/+$/, '');
  /** The day and zone already made since this process started: a run is cheap to repeat, but pointless. */
  let done: string | null = null;
  /** The same for the weekly digest: the Sunday and zone. */
  let digestDone: string | null = null;

  /** Queues the emails for the birthdays this transaction made. Returns how many. */
  async function email(
    trx: Transaction<Database>,
    mail: MailService,
    recipient: Recipient,
    lead: SendLead,
    occurrence: string,
    made: { id: string; person: PersonRow }[],
    now: Date,
    zone: string,
  ): Promise<number> {
    const familyTree = await treeName(trx);
    const people: BirthdayPerson[] = [];
    for (const { person } of made) people.push(await birthdayPerson(trx, recipient, person, occurrence, publicUrl));
    // A reminder still waiting at the end of today would say the wrong day: the outbox cancels it instead.
    const common = {
      to: recipient.email,
      toUserId: recipient.id,
      expiresAt: instantOn(addDaysIso(localDay(now, zone), 1), 0, zone),
    };
    let queued = 0;
    if (lead === '1w') {
      await enqueueTemplate(trx, mail, publicUrl, {
        template: 'birthday_week',
        params: { tree: familyTree, people },
        ...common,
      });
      queued = 1;
    } else {
      for (const person of people) {
        await enqueueTemplate(trx, mail, publicUrl, {
          template: lead === 'day' ? 'birthday_today' : 'birthday_tomorrow',
          params: { tree: familyTree, person },
          ...common,
        });
        queued += 1;
      }
    }
    await sql`update notifications set emailed_at = ${now} where id = any(${made.map((row) => row.id)}::uuid[])`.execute(
      trx,
    );
    return queued;
  }

  async function forAccount(recipient: Recipient, today: string, now: Date, zone: string) {
    return actingAs(deps.owner(), recipient.id, async (trx) => {
      const settings = effectiveNotifications(await readNotificationChoices(trx), await readNotificationDefaults(trx));
      let created = 0;
      let emails = 0;
      if (settings.birthdayLead !== 'none') {
        const lead: SendLead = settings.birthdayLead;
        const mail =
          deps.mail?.isConfigured() && settings.birthdayEmail && isMailAddress(recipient.email) ? deps.mail : null;
        if (settings.birthdayInApp || mail) {
          const occurrence = addDaysIso(today, LEAD_DAYS[lead]);
          const made: { id: string; person: PersonRow }[] = [];
          for (const person of await candidates(trx, recipient, 'birth_date', occurrence)) {
            if (person.id === recipient.person_id || !birthdayMentionable(facts(person), occurrence, today)) continue;
            const id = await remember(trx, {
              user: recipient.id,
              kind: 'birthday',
              person: person.id,
              occurrence,
              lead,
              inApp: settings.birthdayInApp,
            });
            if (id) made.push({ id, person });
          }
          created += made.length;
          if (mail && made.length > 0) {
            emails += await email(trx, mail, recipient, lead, occurrence, made, now, zone);
          }
        }
      }
      // Remembrance days: in the bell only, on the day.
      if (settings.remembranceInApp) {
        for (const person of await candidates(trx, recipient, 'death_date', today)) {
          if (person.id === recipient.person_id || !remembranceMentionable(facts(person), today)) continue;
          const id = await remember(trx, {
            user: recipient.id,
            kind: 'remembrance',
            person: person.id,
            occurrence: today,
            lead: 'day',
            inApp: true,
          });
          if (id) created += 1;
        }
      }
      return { created, emails };
    });
  }

  /**
   * One account's digest for the week starting on `sunday`: what is new is what was added in [since, until). Returns the rows
   * made (0 or 1) and the emails queued (0 or 1).
   */
  async function digestFor(
    recipient: Recipient,
    mail: MailService,
    sunday: string,
    days: string[],
    since: Date,
    until: Date,
    now: Date,
    zone: string,
  ): Promise<{ created: number; emails: number }> {
    return actingAs(deps.owner(), recipient.id, async (trx) => {
      const settings = effectiveNotifications(await readNotificationChoices(trx), await readNotificationDefaults(trx));
      if (!settings.digest || !isMailAddress(recipient.email)) return { created: 0, emails: 0 };
      const won = await sql<{ id: string }>`
        insert into notifications (user_id, kind, subject_person_id, occurrence_date, lead, in_app)
        values (${recipient.id}, 'digest', null, ${sunday}, 'week', false)
        on conflict (user_id, kind, subject_person_id, occurrence_date, lead) do nothing
        returning id`.execute(trx);
      const id = won.rows[0]?.id;
      if (!id) return { created: 0, emails: 0 };

      const birthdays: BirthdayPerson[] = [];
      for (const day of days) {
        for (const person of await candidates(trx, recipient, 'birth_date', day)) {
          // Certainly an adult on the Sunday the digest is made, as a reminder made that day would have to be.
          if (person.id === recipient.person_id || !birthdayMentionable(facts(person), day, sunday)) continue;
          birthdays.push(await birthdayPerson(trx, recipient, person, day, publicUrl));
        }
      }

      const shown = await sql<PersonRow & { media: string[] }>`
        select ${PERSON_FIELDS}, array_agg(distinct m.id) as media
          from media_files m
          join media_people mp on mp.media_id = m.id
          join people p on p.id = mp.person_id
         where m.created_at >= ${since} and m.created_at < ${until}
           and not p.is_placeholder
           and kinship_auth.notification_can_see_person(${recipient.id}::uuid, p.id)
         group by p.id
         order by count(distinct m.id) desc, p.surname, p.given_name, p.id`.execute(trx);
      const kept = shown.rows.filter(
        (person) => person.id !== recipient.person_id && digestMentionable(facts(person), sunday),
      );
      const photos: DigestPhotoPerson[] = kept.map((person) => ({
        name: nameOf(recipient, person),
        photos: person.media.length,
      }));
      // A photo of two of them counts once; a photo of no one the account may be told about is not counted.
      const photoTotal = new Set(kept.flatMap((person) => person.media)).size;

      const added = await sql<PersonRow & { created_at: Date }>`
        select ${PERSON_FIELDS}, p.created_at
          from people p
         where p.created_at >= ${since} and p.created_at < ${until}
           and not p.is_placeholder
           and kinship_auth.notification_can_see_person(${recipient.id}::uuid, p.id)
         order by p.created_at, p.id`.execute(trx);
      const people: DigestNewPerson[] = [];
      for (const person of added.rows) {
        if (person.id === recipient.person_id || !digestMentionable(facts(person), sunday)) continue;
        people.push({
          name: nameOf(recipient, person),
          relationship: await relationshipWord(trx, recipient, person.id),
          added: weekdayDate(localDay(person.created_at, zone), recipient.date_format),
        });
      }

      // Nothing to tell: the week is recorded (so a restart does not look again) and nothing is sent.
      if (birthdays.length === 0 && photos.length === 0 && people.length === 0) return { created: 1, emails: 0 };
      const format = (day: string) => formatPartialDate({ value: day }, recipient.date_format, t);
      await enqueueTemplate(trx, mail, publicUrl, {
        template: 'weekly_digest',
        params: {
          tree: await treeName(trx),
          from: format(days[0]!),
          to: format(days.at(-1)!),
          birthdays,
          photos,
          photoTotal,
          people,
        },
        to: recipient.email,
        toUserId: recipient.id,
        // Still waiting at the end of Monday, it would be late news: the outbox cancels it instead.
        expiresAt: instantOn(addDaysIso(sunday, 2), 0, zone),
      });
      await sql`update notifications set emailed_at = ${now} where id = ${id}`.execute(trx);
      return { created: 1, emails: 1 };
    });
  }

  /** The weekly digest, when one is due: Sunday from 18:00 in the zone, once per process (the rows make it once ever). */
  async function digest(
    recipients: Recipient[],
    now: Date,
    zone: string,
    today: string,
  ): Promise<NotificationRun['digest'] & { failure: unknown }> {
    const none = { week: null, created: 0, emails: 0, failure: null };
    const week = digestWeek(today);
    if (!week || localParts(now, zone).hour < DIGEST_SEND_HOUR || digestDone === `${today} ${zone}`) return none;
    // Email only: with email not set up there is nothing to make.
    const mail = deps.mail?.isConfigured() ? deps.mail : null;
    if (!mail) {
      digestDone = `${today} ${zone}`;
      return { ...none, week: today };
    }
    const until = instantOn(today, DIGEST_SEND_HOUR, zone);
    const since = instantOn(addDaysIso(today, -7), DIGEST_SEND_HOUR, zone);
    let created = 0;
    let emails = 0;
    let failure: unknown = null;
    for (const recipient of recipients) {
      try {
        const made = await digestFor(recipient, mail, today, week.days, since, until, now, zone);
        created += made.created;
        emails += made.emails;
      } catch (error) {
        failure = error;
      }
    }
    if (!failure) digestDone = `${today} ${zone}`;
    if (created > 0) deps.log('info', 'weekly digest made', { week: today, created, emails });
    return { week: today, created, emails, failure };
  }

  /** Takes out of the bell every reminder that no longer holds for the person as they are recorded now. */
  async function correct(): Promise<number> {
    const accounts = await sql<{ user_id: string }>`
      select distinct user_id from notifications where in_app and kind <> 'digest'`.execute(deps.owner());
    let hidden = 0;
    for (const { user_id } of accounts.rows) {
      hidden += await actingAs(deps.owner(), user_id, async (trx) => {
        // placeholders: included. A reminder about a row that has become one has no dates left, so it is taken out here.
        const rows = await sql<PersonRow & { item: string; kind: string; lead: SendLead; occurrence: string }>`
          select n.id as item, n.kind, n.lead, n.occurrence_date::text as occurrence, ${PERSON_FIELDS}
            from notifications n join people p on p.id = n.subject_person_id
           where n.user_id = ${user_id} and n.in_app and n.kind <> 'digest'`.execute(trx);
        const stale = rows.rows
          .filter((row) =>
            row.kind === 'birthday'
              ? !birthdayMentionable(facts(row), row.occurrence, addDaysIso(row.occurrence, -LEAD_DAYS[row.lead]))
              : !remembranceMentionable(facts(row), row.occurrence),
          )
          .map((row) => row.item);
        if (stale.length > 0) {
          await sql`update notifications set in_app = false where id = any(${stale}::uuid[])`.execute(trx);
        }
        return stale.length;
      });
    }
    return hidden;
  }

  async function runOnce(): Promise<NotificationRun> {
    const owner = deps.owner();
    const now = await (deps.clock ? deps.clock() : databaseClock(owner));
    const hidden = await correct();
    const zone = (await readStoredTimeZone(owner)) ?? deps.installTimeZone;
    const today = localDay(now, zone);
    const dailyDue = localParts(now, zone).hour >= NOTIFICATION_SEND_HOUR && done !== `${today} ${zone}`;
    const recipients = (
      await sql<Recipient>`
        select id, email, person_id, date_format, name_form, show_prefix, show_suffix, lineage_view
          from users where disabled_at is null and role is not null order by id`.execute(owner)
    ).rows;
    let created = 0;
    let emails = 0;
    let failure: unknown = null;
    if (dailyDue) {
      for (const recipient of recipients) {
        try {
          const made = await forAccount(recipient, today, now, zone);
          created += made.created;
          emails += made.emails;
        } catch (error) {
          // One account's failure does not cost the others theirs; the next tick tries the day again.
          failure = error;
        }
      }
      await sql`select kinship_auth.prune_notifications(${now})`.execute(owner);
      if (!failure) done = `${today} ${zone}`;
      if (created > 0) deps.log('info', 'reminders made', { day: today, created, emails });
    }
    const { failure: digestFailure, ...weekly } = await digest(recipients, now, zone, today);
    if (emails + weekly.emails > 0) deps.mail?.kick();
    if (failure ?? digestFailure) throw failure ?? digestFailure;
    return { day: dailyDue ? today : null, created, emails, hidden, digest: weekly };
  }

  return {
    name: 'notifications',
    // The runner's `now` is the api's clock; this job reads the database's.
    async run() {
      await runOnce();
    },
    runOnce,
  };
}
