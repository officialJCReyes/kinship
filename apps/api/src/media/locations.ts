// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A photo's location (migration 0035, ADR 0047). Every function takes the request's transaction, so row-level security decides
// who reads and writes: the uploader and admins read and remove, the uploader keeps or changes it. The rule about children is the
// API's, here: a photo that shows a living person who may be under 18 never has a location kept, offered or shown.
import { EXACT_LOCATION_PLACES, locationAllowedFor, ROUNDED_LOCATION_PLACES, roundCoordinate } from '@kinship/shared';
import type { LatLng, PartialDate, PhotoLocation } from '@kinship/shared';
import { sql } from 'kysely';
import type { Transaction } from 'kysely';
import type { Database } from '../db.js';

type Trx = Transaction<Database>;

/** The position as it is stored: rounded to 2 decimals (about 1 km), or to 6 when the uploader asked for the exact place. */
export function storedPosition(position: LatLng, exact: boolean): LatLng {
  const places = exact ? EXACT_LOCATION_PLACES : ROUNDED_LOCATION_PLACES;
  return {
    latitude: roundCoordinate(position.latitude, places),
    longitude: roundCoordinate(position.longitude, places),
  };
}

/**
 * The day the age rule is judged on: the earliest calendar day anywhere on Earth right now (UTC-12), on the database's clock. So a
 * person is never counted older than they are where the family lives, whatever the install's time zone.
 */
export async function locationRuleDay(trx: Trx): Promise<string> {
  const result = await sql<{ day: string }>`
    select ((now() at time zone 'UTC') - interval '12 hours')::date::text as day`.execute(trx);
  return result.rows[0]!.day;
}

interface FactsRow {
  birth_date: string | null;
  birth_precision: PartialDate['precision'];
  death_date: string | null;
  death_precision: PartialDate['precision'];
  deceased: boolean;
}

const factsOf = (row: FactsRow) => ({
  birth: row.birth_date ? { value: row.birth_date, precision: row.birth_precision } : null,
  death: row.death_date ? { value: row.death_date, precision: row.death_precision } : null,
  deceased: row.deceased,
});

/** Whether this person allows a location on a photo they are in, today. False when the person is not found. */
export async function personAllowsLocation(trx: Trx, personId: string, day: string): Promise<boolean> {
  // placeholders: included (one person by id; a placeholder has no birth date, so it never allows a location)
  const result = await sql<FactsRow>`
    select birth_date::text as birth_date, birth_precision, death_date::text as death_date, death_precision, deceased
      from people where id = ${personId}::uuid`.execute(trx);
  const row = result.rows[0];
  return row ? locationAllowedFor(factsOf(row), day) : false;
}

/**
 * Whether the photo may have a location: every person it shows allows one. A person the account cannot read counts as not
 * allowing it (never guessed in the location's favour).
 */
export async function photoAllowsLocation(trx: Trx, mediaId: string, day: string): Promise<boolean> {
  // placeholders: included (everyone the photo shows; a placeholder is never tagged, and would count as a possible child)
  const result = await sql<FactsRow & { person_id: string; visible: boolean }>`
    select mp.person_id, p.id is not null as visible,
           p.birth_date::text as birth_date, p.birth_precision, p.death_date::text as death_date, p.death_precision, p.deceased
      from media_people mp left join people p on p.id = mp.person_id
     where mp.media_id = ${mediaId}::uuid`.execute(trx);
  return result.rows.every((row) => row.visible && locationAllowedFor(factsOf(row), day));
}

/** The stored location, or null (none, or not this account's to see). */
export async function readLocation(trx: Trx, mediaId: string): Promise<PhotoLocation | null> {
  const row = await trx
    .selectFrom('media_locations')
    .select(['latitude', 'longitude', 'exact'])
    .where('media_id', '=', mediaId)
    .executeTakeFirst();
  return row ? { latitude: Number(row.latitude), longitude: Number(row.longitude), exact: row.exact } : null;
}

/**
 * Keeps or changes the location, rounded as `exact` says (never the unrounded value unless exact). True when written; false when
 * row-level security refused it (not the uploader, or a User).
 */
export async function saveLocation(trx: Trx, mediaId: string, position: LatLng, exact: boolean): Promise<boolean> {
  const stored = storedPosition(position, exact);
  const row = await trx
    .insertInto('media_locations')
    .values({ media_id: mediaId, latitude: stored.latitude, longitude: stored.longitude, exact })
    .onConflict((oc) =>
      oc.column('media_id').doUpdateSet({
        latitude: stored.latitude,
        longitude: stored.longitude,
        exact,
        updated_at: sql<Date>`now()`,
      }),
    )
    .returning('media_id')
    .executeTakeFirst();
  return row !== undefined;
}

/** Removes it. True when there was one this account may remove. */
export async function removeLocation(trx: Trx, mediaId: string): Promise<boolean> {
  const result = await trx.deleteFrom('media_locations').where('media_id', '=', mediaId).executeTakeFirst();
  return (result.numDeletedRows ?? 0n) > 0n;
}

/** Drops it for someone who may change a person in the photo, whether or not they may see it (0035). True when there was one. */
export async function dropLocation(trx: Trx, mediaId: string): Promise<boolean> {
  const result = await sql<{
    dropped: boolean;
  }>`select public.kinship_drop_media_location(${mediaId}::uuid) as dropped`.execute(trx);
  return result.rows[0]?.dropped === true;
}
