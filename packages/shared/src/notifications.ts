// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Notifications (step 57, ADR 0045): the bell. A stored item holds ids and dates only; the words are written by the web app
// from these facts, for the people the reader may see. The update notice is not stored: the api computes it on read, for a
// SuperAdmin only.
import type { NameParts } from './names.js';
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
  /** The birthday, the day of passing or the Monday of the digest's week, as YYYY-MM-DD. */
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

export const NOTIFICATION_ROUTES = [
  { method: 'GET', path: '/api/notifications' },
  { method: 'POST', path: '/api/notifications/read' },
] as const;
