// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reading and writing the notification settings (step 57b, ADR 0045). The install's defaults and an account's own choices go
// through the 0033 functions, which work for the signed-in account only; the time zone and the defaults a SuperAdmin edits are
// app_settings rows.
import { NOTIFICATION_DEFAULT_KEYS, NOTIFICATION_TIME_ZONE_KEY, backupSettingValueOk } from '@kinship/shared';
import type { NotificationChoices, NotificationDefaults, NotificationDefaultsPatch } from '@kinship/shared';
import { sql } from 'kysely';
import type { QueryExecutorProvider } from 'kysely';

interface SettingsRow {
  birthday_lead: NotificationDefaults['birthdayLead'] | null;
  birthday_in_app: boolean | null;
  birthday_email: boolean | null;
  remembrance_in_app: boolean | null;
  remembrance_email: boolean | null;
  digest: boolean | null;
}

const toChoices = (row: SettingsRow): NotificationChoices => ({
  birthdayLead: row.birthday_lead,
  birthdayInApp: row.birthday_in_app,
  birthdayEmail: row.birthday_email,
  remembranceInApp: row.remembrance_in_app,
  remembranceEmail: row.remembrance_email,
  digest: row.digest,
});

/** The install's defaults. Call it in a transaction with a signed-in user. */
export async function readNotificationDefaults(db: QueryExecutorProvider): Promise<NotificationDefaults> {
  const result = await sql<SettingsRow>`select * from kinship_auth.notification_defaults()`.execute(db);
  return toChoices(result.rows[0]!) as NotificationDefaults;
}

/** The signed-in account's own choices. */
export async function readNotificationChoices(db: QueryExecutorProvider): Promise<NotificationChoices> {
  const result = await sql<SettingsRow>`select * from kinship_auth.notification_settings()`.execute(db);
  return toChoices(result.rows[0]!);
}

export async function writeNotificationChoices(db: QueryExecutorProvider, c: NotificationChoices): Promise<void> {
  await sql`select kinship_auth.set_notification_settings(${c.birthdayLead}, ${c.birthdayInApp}, ${c.birthdayEmail},
              ${c.remembranceInApp}, ${c.remembranceEmail}, ${c.digest})`.execute(db);
}

export const isTimeZone = (value: unknown): value is string => backupSettingValueOk('timeZone', value);

/** The install's own zone (decision 14): the api's TZ when it names one, else UTC. */
export function installTimeZone(tz: string | undefined): string {
  return tz && isTimeZone(tz) ? tz : 'UTC';
}

/** The zone chosen on Admin -> Storage & email, or null. app_settings: the owner, or a SuperAdmin's transaction. */
export async function readStoredTimeZone(db: QueryExecutorProvider): Promise<string | null> {
  const result = await sql<{ value: unknown }>`
    select value from app_settings where key = ${NOTIFICATION_TIME_ZONE_KEY}`.execute(db);
  const value = result.rows[0]?.value;
  return isTimeZone(value) ? value : null;
}

/** Saves the defaults given; a null time zone removes the key. In a SuperAdmin's transaction. */
export async function writeNotificationDefaults(
  db: QueryExecutorProvider,
  patch: NotificationDefaultsPatch,
  userId: string,
): Promise<void> {
  const entries: [string, unknown][] = [];
  for (const [name, key] of Object.entries(NOTIFICATION_DEFAULT_KEYS)) {
    const value = patch[name as keyof typeof NOTIFICATION_DEFAULT_KEYS];
    if (value !== undefined) entries.push([key, value]);
  }
  if (patch.timeZone !== undefined && patch.timeZone !== null) {
    entries.push([NOTIFICATION_TIME_ZONE_KEY, patch.timeZone]);
  }
  if (patch.timeZone === null)
    await sql`delete from app_settings where key = ${NOTIFICATION_TIME_ZONE_KEY}`.execute(db);
  for (const [key, value] of entries) {
    await sql`
      insert into app_settings (key, value, updated_by) values (${key}, ${JSON.stringify(value)}::jsonb, ${userId})
      on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`.execute(
      db,
    );
  }
}
