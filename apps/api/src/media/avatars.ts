// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The per-person crops (migration 0034, ADR 0046). Every function takes the request's transaction, so row-level security decides who
// may do what; none of them touches a file. Whoever replaces or deletes a row gets the old file's storage id back and removes the file
// AFTER the transaction commits (a rolled-back change must not lose a file; a file left behind is an orphan the sweeper removes).
import type { Transaction } from 'kysely';
import type { Database } from '../db.js';

type Trx = Transaction<Database>;

export interface AvatarRow {
  id: string;
  personId: string;
  mediaId: string;
  x: number;
  y: number;
  size: number;
  storageId: string;
  bytes: number;
  keyId: string;
}

export type NewAvatar = Omit<AvatarRow, 'id'>;

const COLUMNS = ['id', 'person_id', 'media_id', 'x', 'y', 'size', 'storage_id', 'bytes', 'key_id'] as const;

const toRow = (r: {
  id: string;
  person_id: string;
  media_id: string;
  x: number;
  y: number;
  size: number;
  storage_id: string;
  bytes: number | string;
  key_id: string;
}): AvatarRow => ({
  id: r.id,
  personId: r.person_id,
  mediaId: r.media_id,
  x: r.x,
  y: r.y,
  size: r.size,
  storageId: r.storage_id,
  bytes: Number(r.bytes),
  keyId: r.key_id,
});

/** The person's saved crop, or null. */
export async function avatarOfPerson(trx: Trx, personId: string): Promise<AvatarRow | null> {
  const row = await trx
    .selectFrom('person_avatars')
    .select([...COLUMNS])
    .where('person_id', '=', personId)
    .executeTakeFirst();
  return row ? toRow(row) : null;
}

/** A saved crop by its id (the address of its picture), or null. */
export async function avatarById(trx: Trx, id: string): Promise<AvatarRow | null> {
  const row = await trx
    .selectFrom('person_avatars')
    .select([...COLUMNS])
    .where('id', '=', id)
    .executeTakeFirst();
  return row ? toRow(row) : null;
}

/** Deletes the person's saved crop. Returns its file's storage id, or null when there was none (or it was not allowed). */
export async function deleteAvatar(trx: Trx, personId: string): Promise<string | null> {
  const row = await trx
    .deleteFrom('person_avatars')
    .where('person_id', '=', personId)
    .returning('storage_id')
    .executeTakeFirst();
  return row?.storage_id ?? null;
}

/**
 * Saves a crop in place of the person's last one. Returns the new row and the old file's storage id (or null). Row-level security
 * refuses a crop of anything but the person's current profile photo, or a square that does not fit inside it.
 */
export async function replaceAvatar(trx: Trx, avatar: NewAvatar): Promise<{ row: AvatarRow; replaced: string | null }> {
  const replaced = await deleteAvatar(trx, avatar.personId);
  const row = await trx
    .insertInto('person_avatars')
    .values({
      person_id: avatar.personId,
      media_id: avatar.mediaId,
      x: avatar.x,
      y: avatar.y,
      size: avatar.size,
      storage_id: avatar.storageId,
      bytes: avatar.bytes,
      key_id: avatar.keyId,
    })
    .returning([...COLUMNS])
    .executeTakeFirstOrThrow();
  return { row: toRow(row), replaced };
}

/** The crop files of every crop of these photos (for a photo delete: their rows cascade, their files are removed after the commit). */
export async function avatarFilesOfMedia(trx: Trx, mediaIds: readonly string[]): Promise<string[]> {
  if (mediaIds.length === 0) return [];
  const rows = await trx.selectFrom('person_avatars').select('storage_id').where('media_id', 'in', mediaIds).execute();
  return rows.map((r) => r.storage_id);
}
