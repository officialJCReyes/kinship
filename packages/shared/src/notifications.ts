// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Notifications (step 57, ADR 0045): the bell. A stored item holds ids and dates only; the words are written by the web app
// from these facts, for the people the reader may see. The update notice is not stored: the api computes it on read, for a
// SuperAdmin only.
import { certainlyAdult } from './life-age.js';
import type { NameParts } from './names.js';
import type { PartialDate } from './people.js';
import type { bannerLine } from './updates.js';

export const NOTIFICATION_KINDS = ['birthday', 'remembrance', 'digest'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** How far ahead a birthday is told: on the day, one day before, a week before. A digest is 'week'. */
export const NOTIFICATION_LEADS = ['day', '1d', '1w', 'week'] as const;
export type NotificationLead = (typeof NOTIFICATION_LEADS)[number];

/** What an account may choose as its birthday lead; 'none' turns birthday reminders off. */
export const BIRTHDAY_LEADS = ['none', 'day', '1d', '1w'] as const;
export type BirthdayLead = (typeof BIRTHDAY_LEADS)[number];

export const NOTIFICATION_ERROR_CODES = ['invalid_notification_lead'] as const;

/** The person a stored item is about, with the parts the web needs to write the name the way this account likes it. */
export interface NotificationPerson extends NameParts {
  id: string;
}

export interface NotificationItem {
  id: string;
  /** When the item was made. */
  at: string;
  kind: NotificationKind;
  lead: NotificationLead;
  /** The birthday, the day of passing or the Sunday the digest's week starts (the day it is sent), as YYYY-MM-DD. */
  occurrenceDate: string;
  read: boolean;
  person: NotificationPerson | null;
  /** The age being turned, or the years since a passing; null for a digest. */
  years: number | null;
}

/** The update notice in the SuperAdmin's bell: the same facts as the banner (ADR 0015). */
export interface UpdateNotice {
  to: string;
  from: string;
  security: boolean;
  line: ReturnType<typeof bannerLine>;
}

/** Answer to GET /api/notifications. `unread` counts the update notice too. `next` is the cursor for the page after. */
export interface NotificationsResponse {
  unread: number;
  update: UpdateNotice | null;
  items: NotificationItem[];
  next: string | null;
}

/** Body of POST /api/notifications/read: the ids to mark, or `all`. */
export interface MarkReadRequest {
  ids?: string[];
  all?: boolean;
}

// ---- Who is mentioned, and on which day (57b) ------------------------------------------------------------------------------
//
// Pure rules on YYYY-MM-DD strings: "today" is the day in the install's notification time zone, worked out by the caller.
// Who an account may SEE is not decided here: that is kinship_auth.notification_can_see_person (0033).

/** How many days before a birthday each lead is sent. */
export const LEAD_DAYS = { day: 0, '1d': 1, '1w': 7 } as const;
export type SendLead = keyof typeof LEAD_DAYS;

const FULL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The day `days` after (or before, when negative) a YYYY-MM-DD day. */
export function addDaysIso(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** The day a full date's anniversary is kept in `year`: 29 February is kept on 1 March when the year has none (ADR 0040). */
export function anniversaryIn(date: string, year: number): string {
  const monthDay = date.slice(5) === '02-29' && !isLeap(year) ? '03-01' : date.slice(5);
  return `${String(year).padStart(4, '0')}-${monthDay}`;
}

/** The month-days (MM-DD) of stored dates whose anniversary falls on `day`. */
export function monthDaysKeptOn(day: string): string[] {
  const monthDay = day.slice(5);
  return monthDay === '03-01' && !isLeap(Number(day.slice(0, 4))) ? ['03-01', '02-29'] : [monthDay];
}

export interface AnniversaryFacts {
  birth: PartialDate | null;
  death: PartialDate | null;
  deceased: boolean;
}

/** Whether `date` is a full day, "exactly", with an anniversary on `occurrence` in a later year. */
function fallsOn(date: PartialDate | null, occurrence: string): boolean {
  if (!date || date.precision !== 'exactly' || !FULL_DATE.test(date.value)) return false;
  const year = Number(occurrence.slice(0, 4));
  return year > Number(date.value.slice(0, 4)) && anniversaryIn(date.value, year) === occurrence;
}

/**
 * Whether a reminder made on `today` may name this person's birthday on `occurrence`: a living person, a full birth date
 * "exactly", and certainly an adult on the day the reminder is made (someone turning 18 tomorrow is not yet).
 */
export function birthdayMentionable(person: AnniversaryFacts, occurrence: string, today: string): boolean {
  if (person.deceased || person.death) return false;
  return fallsOn(person.birth, occurrence) && certainlyAdult(person.birth, { value: today, precision: 'exactly' });
}

/** Whether `occurrence` is a remembrance day of this person: deceased, a full death date "exactly", a year or more ago. */
export function remembranceMentionable(person: AnniversaryFacts, occurrence: string): boolean {
  return person.deceased && fallsOn(person.death, occurrence);
}

// ---- The weekly digest (57c) -----------------------------------------------------------------------------------------------
//
// Fixed (JC, step 57c): sent on Sunday from 18:00 in the notification time zone. Its birthdays are those of that Sunday to the
// Saturday after; what is new is what was added from the previous Sunday 18:00 to this Sunday 18:00. Neither the day, the hour
// nor the week is a setting.

/** The hour (in the notification time zone) from which a Sunday's digest is sent. */
export const DIGEST_SEND_HOUR = 18;
/** Sunday, as Date.getUTCDay() counts. */
export const DIGEST_WEEKDAY = 0;
/** Days in the digest's week of birthdays: Sunday to Saturday. */
export const DIGEST_DAYS = 7;
/** At most this many cards in one section of a digest; the rest are counted ("and 3 more"). */
export const DIGEST_SECTION_MAX = 20;

/** The weekday of a YYYY-MM-DD day, 0 for Sunday. */
export function weekdayOf(day: string): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The digest week that starts on `today`, or null when `today` is not a Sunday: the Sunday, the Saturday and every day. */
export function digestWeek(today: string): { first: string; last: string; days: string[] } | null {
  if (!FULL_DATE.test(today) || weekdayOf(today) !== DIGEST_WEEKDAY) return null;
  const days = Array.from({ length: DIGEST_DAYS }, (_, index) => addDaysIso(today, index));
  return { first: today, last: days[DIGEST_DAYS - 1]!, days };
}

/**
 * Whether a digest made on `today` may name this person under "New photos" or "New on the tree": the dead always, the living
 * only when certainly an adult on that day (no birth year means possibly a child, so left out).
 */
export function digestMentionable(person: AnniversaryFacts, today: string): boolean {
  if (person.deceased || person.death) return true;
  return certainlyAdult(person.birth, { value: today, precision: 'exactly' });
}

// ---- Settings (57b) --------------------------------------------------------------------------------------------------------

/** The six settings with a value: the install's defaults, or what is in force for an account. */
export interface NotificationDefaults {
  birthdayLead: BirthdayLead;
  birthdayInApp: boolean;
  birthdayEmail: boolean;
  remembranceInApp: boolean;
  /** Stored, but nothing sends a remembrance email yet, and no screen offers it. */
  remembranceEmail: boolean;
  /** The weekly digest by email (57c): Sunday from 18:00, never in the bell. Needs email set up. */
  digest: boolean;
}

/** An account's own choices; null follows the install default. */
export type NotificationChoices = { [K in keyof NotificationDefaults]: NotificationDefaults[K] | null };

export const NOTIFICATION_SETTING_NAMES = [
  'birthdayLead',
  'birthdayInApp',
  'birthdayEmail',
  'remembranceInApp',
  'remembranceEmail',
  'digest',
] as const;

/** What is in force for an account: its own choice where it made one, else the default. */
export function effectiveNotifications(own: NotificationChoices, defaults: NotificationDefaults): NotificationDefaults {
  return {
    birthdayLead: own.birthdayLead ?? defaults.birthdayLead,
    birthdayInApp: own.birthdayInApp ?? defaults.birthdayInApp,
    birthdayEmail: own.birthdayEmail ?? defaults.birthdayEmail,
    remembranceInApp: own.remembranceInApp ?? defaults.remembranceInApp,
    remembranceEmail: own.remembranceEmail ?? defaults.remembranceEmail,
    digest: own.digest ?? defaults.digest,
  };
}

/** GET and PUT /api/notifications/settings answer this; the PUT body is `choices`, all six. */
export interface NotificationSettingsResponse {
  choices: NotificationChoices;
  defaults: NotificationDefaults;
  /** Whether email is set up; when it is not, the email options are not shown. */
  mail: boolean;
}

/** The part of the install defaults the Admin card edits. */
export interface NotificationDefaultsPatch {
  birthdayLead?: BirthdayLead;
  birthdayInApp?: boolean;
  birthdayEmail?: boolean;
  remembranceInApp?: boolean;
  digest?: boolean;
  /** An IANA zone, or null to follow the api's TZ (else UTC). */
  timeZone?: string | null;
}

/** GET and PUT /api/admin/notification-defaults (SuperAdmin only). */
export interface NotificationDefaultsResponse {
  defaults: NotificationDefaults;
  /** The zone chosen here, or null. */
  timeZone: string | null;
  /** The api's TZ, else UTC: what applies while `timeZone` is null. */
  installTimeZone: string;
  mail: boolean;
}

/** The app_settings key of the notification time zone (decision 14). The others are in 0033's notification_defaults(). */
export const NOTIFICATION_TIME_ZONE_KEY = 'notifications.time_zone';
export const NOTIFICATION_DEFAULT_KEYS = {
  birthdayLead: 'notifications.birthday_lead',
  birthdayInApp: 'notifications.birthday_in_app',
  birthdayEmail: 'notifications.birthday_email',
  remembranceInApp: 'notifications.remembrance_in_app',
  digest: 'notifications.digest',
} as const;

/** The hour (in the notification time zone) from which a day's reminders are sent. */
export const NOTIFICATION_SEND_HOUR = 8;

export const NOTIFICATION_ROUTES = [
  { method: 'GET', path: '/api/notifications' },
  { method: 'POST', path: '/api/notifications/read' },
  { method: 'GET', path: '/api/notifications/settings' },
  { method: 'PUT', path: '/api/notifications/settings' },
] as const;

export const NOTIFICATION_ADMIN_ROUTES = [
  { method: 'GET', path: '/api/admin/notification-defaults', access: 'superadmin' },
  { method: 'PUT', path: '/api/admin/notification-defaults', access: 'superadmin' },
] as const;
