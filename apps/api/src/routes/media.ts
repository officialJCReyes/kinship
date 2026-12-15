// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Photos (ADR 0034). Upload is the raw picture as the request body (no multipart): the type comes from its first bytes. Serving
// decrypts the whole file before the first byte is sent, so a damaged file is an error and never a half picture.
import { MEDIA_PAGE_SIZE, minCropSize } from '@kinship/shared';
import type {
  AvatarCrop,
  AvatarCropRequest,
  MediaInfo,
  MediaListItem,
  MediaPage,
  MediaPatch,
  MediaTagRequest,
  PersonPhotos,
  PhotoLocationRequest,
  PhotoLocationResponse,
  PhotoUploadResponse,
} from '@kinship/shared';
import { validLocation } from '@kinship/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Transaction } from 'kysely';
import type { Database } from '../db.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { FileCryptoError } from '../files/crypto.js';
import { createObjectStore } from '../files/objects.js';
import type { FilesService } from '../files/state.js';
import { isValidPartialDate } from '../people/dates.js';
import { canEditPerson, isAdmin } from '../people/actor.js';
import type { Actor } from '../people/actor.js';
import { withActor } from '../people/run.js';
import { toRelPerson } from '../people/relationship.js';
import { avatarIdOf, getPerson, isUuid, PERSON_COLUMNS } from '../people/store.js';
import { autoCropOf, avatarOf, processImage } from '../media/image.js';
import { avatarById, avatarOfPerson, deleteAvatar, replaceAvatar } from '../media/avatars.js';
import {
  deleteMedia,
  getMedia,
  insertMedia,
  linkMedia,
  listMedia,
  listPersonMedia,
  mediaPeople,
  setTakenOn,
  unlinkMedia,
} from '../media/store.js';
import type { MediaRow } from '../media/store.js';
import {
  dropLocation,
  locationRuleDay,
  personAllowsLocation,
  photoAllowsLocation,
  readLocation,
  removeLocation,
  saveLocation,
  storedPosition,
} from '../media/locations.js';

type Trx = Transaction<Database>;

/** The request body limit of an upload: the 10 MB picture and a little room (ADR 0034). nginx allows the same. */
export const UPLOAD_BODY_LIMIT = 12 * 1024 * 1024;

export interface MediaRouteOptions {
  files: FilesService | undefined;
  /** Uploads per account in ten minutes. */
  uploadsPer10Minutes: number;
  /** Picture requests per account and minute, one bucket for every photo and avatar (a family tree draws hundreds at once). */
  mediaRequestsPerMinute: number;
}

const uuidParams = (...names: string[]) => ({
  type: 'object',
  required: names,
  properties: Object.fromEntries(names.map((n) => [n, { type: 'string', maxLength: 64 }])),
});

async function mayEdit(trx: Trx, actor: Actor, row: MediaRow, people: string[]): Promise<boolean> {
  if (!isAdmin(actor) && actor.role !== 'member') return false;
  if (isAdmin(actor) || row.uploadedBy === actor.id) return true;
  for (const personId of people) {
    const person = await getPerson(trx, personId);
    if (person && (await canEditPerson(trx, actor, person))) return true;
  }
  return false;
}

/** May see and remove the photo's location (ADR 0047): admins and the uploader, whatever the uploader's role is now. */
const mayReadLocation = (actor: Actor, row: MediaRow): boolean => isAdmin(actor) || row.uploadedBy === actor.id;

async function infoOf(trx: Trx, actor: Actor, row: MediaRow): Promise<MediaInfo> {
  const people = await mediaPeople(trx, row.id);
  return {
    id: row.id,
    mime: row.mime,
    width: row.width,
    height: row.height,
    takenOn: row.takenOn,
    createdAt: row.createdAt,
    uploadedBy: row.uploadedBy,
    people,
    permissions: {
      edit: await mayEdit(trx, actor, row, people),
      delete: isAdmin(actor) || (actor.role === 'member' && row.uploadedBy === actor.id),
      location: mayReadLocation(actor, row),
    },
  };
}

export function registerMediaRoutes(app: FastifyInstance, options: MediaRouteOptions): void {
  const { files } = options;
  const keyOf = (request: FastifyRequest) => (request.user?.id ?? request.ip) as string;
  const uploadLimit = {
    rateLimit: { max: options.uploadsPer10Minutes, timeWindow: '10 minutes', keyGenerator: keyOf },
  };
  const readLimit = {
    rateLimit: {
      max: options.mediaRequestsPerMinute,
      timeWindow: '1 minute',
      keyGenerator: keyOf,
      groupId: 'media-get',
    },
  };
  const editLimit = { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: keyOf } };

  // The raw picture, as a Buffer. Any other content type is refused by Fastify (415).
  app.addContentTypeParser(
    ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'],
    { parseAs: 'buffer', bodyLimit: UPLOAD_BODY_LIMIT },
    (_request, body, done) => done(null, body),
  );

  /** Photos can be used right now? Looks at the folder again before saying no, so fixing a mount needs no restart. */
  const ready = async (forUpload: boolean): Promise<FilesService> => {
    if (!files) throw new ApiError(503, 'files_unavailable', { reason: 'key_missing' });
    const usable = () => (forUpload ? files.acceptsUploads() : files.usable());
    // An upload looks again every time (a key that stopped matching the stored photos must refuse it); showing a picture only
    // looks again after a "no".
    if (forUpload || !usable()) await files.refresh();
    // `reason` says which of the three it is (key_missing, files_unavailable, key_mismatch), so the page can say what to do.
    if (!usable()) throw new ApiError(503, 'files_unavailable', { reason: files.status().state });
    return files;
  };

  // --- every photo of the family, a page at a time ---------------------------
  app.get(
    '/api/media',
    {
      config: editLimit,
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { person: { type: 'string', maxLength: 64 }, cursor: { type: 'string', maxLength: 64 } },
        },
      },
    },
    async (request): Promise<MediaPage> => {
      const query = request.query as { person?: string; cursor?: string };
      if (query.person !== undefined && !isUuid(query.person)) throw notFound('person_not_found');
      if (query.cursor !== undefined && !isUuid(query.cursor)) throw badRequest('invalid_cursor');
      return withActor(request, async (trx, actor) => {
        const rows = await listMedia(trx, {
          ...(query.person ? { personId: query.person } : {}),
          ...(query.cursor ? { after: query.cursor } : {}),
          limit: MEDIA_PAGE_SIZE,
        });
        const page = rows.slice(0, MEDIA_PAGE_SIZE);
        const ids = page.map((row) => row.id);
        // Who each photo shows, with names: one query for the whole page (row-level security still applies).
        const links = ids.length
          ? await trx
              .selectFrom('media_people as mp')
              .innerJoin('people as p', 'p.id', 'mp.person_id')
              .select([
                ...PERSON_COLUMNS.map((c) => `p.${c}` as `p.${(typeof PERSON_COLUMNS)[number]}`),
                avatarIdOf('p.id'),
                'mp.media_id',
              ])
              .where('mp.media_id', 'in', ids)
              .execute()
          : [];
        const shows = new Map<string, MediaListItem['shows']>();
        for (const link of links) {
          const list = shows.get(link.media_id) ?? [];
          list.push(toRelPerson(link as never));
          shows.set(link.media_id, list);
        }
        const items: MediaListItem[] = [];
        for (const row of page) items.push({ ...(await infoOf(trx, actor, row)), shows: shows.get(row.id) ?? [] });
        const last = page.at(-1);
        return { items, nextCursor: rows.length > MEDIA_PAGE_SIZE && last ? last.id : null };
      });
    },
  );

  // --- a person's photos ---------------------------------------------------
  app.get(
    '/api/people/:id/photos',
    { config: editLimit, schema: { params: uuidParams('id') } },
    async (request): Promise<PersonPhotos> => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('person_not_found');
      return withActor(request, async (trx, actor) => {
        if (!(await getPerson(trx, id))) throw notFound('person_not_found');
        const rows = await listPersonMedia(trx, id);
        const items: MediaInfo[] = [];
        for (const row of rows) items.push(await infoOf(trx, actor, row));
        return { items };
      });
    },
  );

  app.post(
    '/api/people/:id/photos',
    { config: uploadLimit, bodyLimit: UPLOAD_BODY_LIMIT, schema: { params: uuidParams('id') } },
    async (request, reply): Promise<PhotoUploadResponse> => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('person_not_found');
      const store = await ready(true);
      // Who may do this is settled before any CPU is spent on the picture. So is whether its location may be offered: never for
      // a photo of a living person who may be under 18 (ADR 0047).
      const locationAllowed = await withActor(request, async (trx, actor) => {
        const person = await getPerson(trx, id);
        if (!person) throw notFound('person_not_found');
        if (!(await canEditPerson(trx, actor, person))) throw forbidden();
        return personAllowsLocation(trx, id, await locationRuleDay(trx));
      });
      const body = request.body;
      const processed = await processImage(Buffer.isBuffer(body) ? body : Buffer.alloc(0));
      const keys = store.keys();
      if (!keys) throw new ApiError(503, 'files_unavailable', { reason: 'key_missing' });
      const objects = createObjectStore(store.dir, () => keys);
      const written: string[] = [];
      try {
        const full = objects.put(processed.full);
        written.push(full.storageId);
        const avatar = objects.put(processed.avatar);
        written.push(avatar.storageId);
        const result = await withActor(request, async (trx, actor) => {
          const row = await insertMedia(trx, {
            storageId: full.storageId,
            avatarStorageId: avatar.storageId,
            mime: processed.mime,
            size: full.bytes,
            avatarSize: avatar.bytes,
            width: processed.width,
            height: processed.height,
            takenOn: null,
            keyId: keys.keyId.toString('hex'),
            uploadedBy: actor.id,
          });
          await linkMedia(trx, row.id, id);
          return infoOf(trx, actor, row);
        });
        void reply.code(201);
        // The position is a suggestion for the uploader only: nothing is saved until they say so. For a possible child it never
        // leaves the server; the form is told only that there was one, so it can say why it is not offered.
        const found = processed.suggestedLocation;
        return {
          photo: result,
          suggestedTakenOn: processed.suggestedTakenOn,
          suggestedLocation: locationAllowed ? found : null,
          locationWithheld: !locationAllowed && found !== null,
        };
      } catch (error) {
        // The row did not commit: the files are nobody's. (If this fails too, the sweeper removes them within the hour.)
        for (const storageId of written) {
          try {
            objects.remove(storageId);
          } catch {
            /* the sweeper will */
          }
        }
        throw error;
      }
    },
  );

  app.delete(
    '/api/people/:id/photos/:mediaId',
    { config: editLimit, schema: { params: uuidParams('id', 'mediaId') } },
    async (request, reply) => {
      const { id, mediaId } = request.params as { id: string; mediaId: string };
      if (!isUuid(id)) throw notFound('person_not_found');
      if (!isUuid(mediaId)) throw notFound('photo_not_found');
      await withActor(request, async (trx, actor) => {
        const person = await getPerson(trx, id);
        if (!person) throw notFound('person_not_found');
        if (!(await canEditPerson(trx, actor, person))) throw forbidden();
        // Unlinking clears the profile photo too, when it was this one (the database does that).
        if (!(await unlinkMedia(trx, mediaId, id))) throw notFound('photo_not_found');
      });
      return reply.code(204).send();
    },
  );

  // --- tag a person in any family photo (step 58a, ADR 0046) ------------------
  // The rule is the person's (canEditPerson), not the photo's: anyone who may change a person may say they are in any photo of the
  // family. Row-level security asks the same question (media_people INSERT, 0021). A placeholder is never tagged. Tagging twice is
  // not an error: 200 with the photo, 201 when the tag is new.
  app.post(
    '/api/media/:id/people',
    {
      config: editLimit,
      schema: {
        params: uuidParams('id'),
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['personId'],
          properties: { personId: { type: 'string', maxLength: 64 } },
        },
      },
    },
    async (request, reply): Promise<MediaInfo> => {
      const { id } = request.params as { id: string };
      const { personId } = request.body as MediaTagRequest;
      if (!isUuid(id)) throw notFound('photo_not_found');
      if (!isUuid(personId)) throw notFound('person_not_found');
      const { info, added } = await withActor(request, async (trx, actor) => {
        const row = await getMedia(trx, id);
        if (!row) throw notFound('photo_not_found');
        const person = await getPerson(trx, personId);
        if (!person || person.is_placeholder) throw notFound('person_not_found');
        if (!(await canEditPerson(trx, actor, person))) throw forbidden();
        const before = await mediaPeople(trx, id);
        if (!before.includes(personId)) {
          await linkMedia(trx, id, personId);
          // A photo that now shows someone who may be under 18 loses its location, in the same transaction (ADR 0047). The one
          // tagging may not see it, so the database function does it for anyone who may tag.
          if (!(await personAllowsLocation(trx, personId, await locationRuleDay(trx)))) await dropLocation(trx, id);
        }
        return { info: await infoOf(trx, actor, row), added: !before.includes(personId) };
      });
      void reply.code(added ? 201 : 200);
      return info;
    },
  );

  // --- one photo -----------------------------------------------------------
  app.patch(
    '/api/media/:id',
    {
      config: editLimit,
      schema: {
        params: uuidParams('id'),
        body: {
          type: 'object',
          required: ['takenOn'],
          additionalProperties: false,
          properties: { takenOn: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 16 }] } },
        },
      },
    },
    async (request): Promise<MediaInfo> => {
      const { id } = request.params as { id: string };
      const { takenOn } = request.body as MediaPatch;
      if (!isUuid(id)) throw notFound('photo_not_found');
      if (takenOn !== null && !isValidPartialDate(takenOn)) throw badRequest('invalid_date');
      return withActor(request, async (trx, actor) => {
        if (!(await getMedia(trx, id))) throw notFound('photo_not_found');
        if (!(await setTakenOn(trx, id, takenOn))) throw forbidden();
        const row = await getMedia(trx, id);
        if (!row) throw notFound('photo_not_found');
        return infoOf(trx, actor, row);
      });
    },
  );

  // --- a photo's location (step 59, ADR 0047) ---------------------------------
  // Kept only when the uploader says so: from the picture's GPS at upload, or typed in later (a scanned photo has none). Seen and
  // removed by the uploader and admins (row-level security reads the same rule), kept or changed by the uploader only. Never in a
  // photo's info or a list. Never kept or shown while the photo shows a living person who may be under 18: such a location is
  // hidden (null) until the person's facts allow it again, and cannot be saved.
  app.get(
    '/api/media/:id/location',
    { config: editLimit, schema: { params: uuidParams('id') } },
    async (request): Promise<PhotoLocationResponse> => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('photo_not_found');
      return withActor(request, async (trx, actor) => {
        const row = await getMedia(trx, id);
        if (!row) throw notFound('photo_not_found');
        if (!mayReadLocation(actor, row)) throw forbidden();
        const allowed = await photoAllowsLocation(trx, id, await locationRuleDay(trx));
        return { location: allowed ? await readLocation(trx, id) : null, allowed };
      });
    },
  );

  app.put(
    '/api/media/:id/location',
    {
      config: editLimit,
      schema: {
        params: uuidParams('id'),
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['latitude', 'longitude', 'exact'],
          properties: { latitude: { type: 'number' }, longitude: { type: 'number' }, exact: { type: 'boolean' } },
        },
      },
    },
    async (request): Promise<PhotoLocationResponse> => {
      const { id } = request.params as { id: string };
      const { latitude, longitude, exact } = request.body as PhotoLocationRequest;
      if (!isUuid(id)) throw notFound('photo_not_found');
      // Judged again as it would be stored: a place within about 500 m of 0,0 rounds to it, which the database refuses.
      const place = { latitude, longitude };
      if (!validLocation(place) || !validLocation(storedPosition(place, exact))) throw badRequest('invalid_location');
      return withActor(request, async (trx, actor) => {
        const row = await getMedia(trx, id);
        if (!row) throw notFound('photo_not_found');
        // The uploader's, as a Member or admin (a User cannot upload). An admin may remove it, never set it.
        if (row.uploadedBy !== actor.id || (!isAdmin(actor) && actor.role !== 'member')) throw forbidden();
        if (!(await photoAllowsLocation(trx, id, await locationRuleDay(trx)))) throw conflict('location_not_allowed');
        // Rounded before it is written unless exact; the database refuses an unrounded value too (0035).
        if (!(await saveLocation(trx, id, { latitude, longitude }, exact))) throw forbidden();
        return { location: await readLocation(trx, id), allowed: true };
      });
    },
  );

  app.delete(
    '/api/media/:id/location',
    { config: editLimit, schema: { params: uuidParams('id') } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('photo_not_found');
      await withActor(request, async (trx, actor) => {
        const row = await getMedia(trx, id);
        if (!row) throw notFound('photo_not_found');
        if (!mayReadLocation(actor, row)) throw forbidden();
        await removeLocation(trx, id);
      });
      return reply.code(204).send();
    },
  );

  app.delete('/api/media/:id', { config: editLimit, schema: { params: uuidParams('id') } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isUuid(id)) throw notFound('photo_not_found');
    const removed = await withActor(request, async (trx) => {
      if (!(await getMedia(trx, id))) throw notFound('photo_not_found');
      const gone = await deleteMedia(trx, id);
      if (!gone) throw forbidden();
      return gone;
    });
    // After the commit: a rolled-back delete never loses a file, and one left behind is only an orphan the sweeper removes.
    removeFiles(request, files, removed.storageIds);
    return reply.code(204).send();
  });

  /**
   * A stored file, decrypted, whole. 503 when the key is not the one it was sealed with, 404 when the file is gone, 500 (logged)
   * when it does not open.
   */
  const openStored = (request: FastifyRequest, service: FilesService, keyId: string, storageId: string): Buffer => {
    const keys = service.keys();
    if (!keys || keyId !== keys.keyId.toString('hex'))
      throw new ApiError(503, 'files_unavailable', { reason: 'key_mismatch' });
    const objects = createObjectStore(service.dir, () => keys);
    try {
      return objects.read(storageId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound('photo_not_found');
      if (error instanceof FileCryptoError) {
        request.log.error({ code: error.code, file: storageId.slice(0, 8) }, 'a stored photo could not be decrypted');
        throw new ApiError(500, 'internal_error');
      }
      throw error;
    }
  };

  // Whatever the browser is shown, it is only ever shown as a picture: stored type, no sniffing, no scripts, no framing.
  const sendPicture = (reply: FastifyReply, mime: string, bytes: Buffer) =>
    reply
      .header('Content-Type', mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(bytes);

  // --- the picture itself --------------------------------------------------
  // One route for both variants, so every picture a person looks at counts in one bucket.
  app.get(
    '/api/media/:id/:variant',
    { config: readLimit, schema: { params: uuidParams('id', 'variant') } },
    async (request, reply) => {
      const { id, variant } = request.params as { id: string; variant: string };
      if (!isUuid(id) || (variant !== 'avatar' && variant !== 'full')) throw notFound('photo_not_found');
      const service = await ready(false);
      const row = await request.withTransaction((trx) => getMedia(trx, id));
      if (!row) throw notFound('photo_not_found');
      const bytes = openStored(request, service, row.keyId, variant === 'avatar' ? row.avatarStorageId : row.storageId);
      return sendPicture(reply, row.mime, bytes);
    },
  );

  // --- a person's crop of their profile photo (step 58b, ADR 0046) ------------
  // The crop is the person's, not the photo's: the photo, its own avatar and the Media grid never change. A saved crop is a small
  // file of its own (192 px, sealed like every other), cut from the full-size variant. No saved crop is "the automatic crop": the
  // photo's own avatar, made at upload. The rule is the person's (canEditPerson), the same as setting the profile photo.

  /** The saved crop as the API shows it. */
  const savedCrop = (
    saved: { id: string; mediaId: string; x: number; y: number; size: number },
    row: MediaRow,
  ): AvatarCrop => ({
    mediaId: saved.mediaId,
    x: saved.x,
    y: saved.y,
    size: saved.size,
    width: row.width,
    height: row.height,
    automatic: false,
    avatarId: saved.id,
  });

  app.get(
    '/api/people/:id/avatar-crop',
    { config: editLimit, schema: { params: uuidParams('id') } },
    async (request): Promise<AvatarCrop> => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('person_not_found');
      const found = await withActor(request, async (trx) => {
        const person = await getPerson(trx, id);
        if (!person) throw notFound('person_not_found');
        if (!person.photo_media_id) throw notFound('photo_not_found');
        const row = await getMedia(trx, person.photo_media_id);
        if (!row) throw notFound('photo_not_found');
        return { row, saved: await avatarOfPerson(trx, id) };
      });
      if (found.saved && found.saved.mediaId === found.row.id) return savedCrop(found.saved, found.row);
      // The automatic crop, worked out from the full-size variant the way the photo's own avatar was made.
      const service = await ready(false);
      const square = await autoCropOf(openStored(request, service, found.row.keyId, found.row.storageId));
      return {
        mediaId: found.row.id,
        ...square,
        width: found.row.width,
        height: found.row.height,
        automatic: true,
        avatarId: null,
      };
    },
  );

  app.put(
    '/api/people/:id/avatar-crop',
    {
      config: editLimit,
      schema: {
        params: uuidParams('id'),
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['mediaId', 'x', 'y', 'size'],
          properties: {
            mediaId: { type: 'string', maxLength: 64 },
            x: { type: 'integer', minimum: 0, maximum: 100000 },
            y: { type: 'integer', minimum: 0, maximum: 100000 },
            size: { type: 'integer', minimum: 1, maximum: 100000 },
          },
        },
      },
    },
    async (request): Promise<AvatarCrop> => {
      const { id } = request.params as { id: string };
      const crop = request.body as AvatarCropRequest;
      if (!isUuid(id)) throw notFound('person_not_found');
      if (!isUuid(crop.mediaId)) throw conflict('photo_changed');
      const service = await ready(true);
      // Who may do this, and whether the square fits, is settled before any CPU is spent on the picture.
      const row = await withActor(request, async (trx, actor) => {
        const person = await getPerson(trx, id);
        if (!person) throw notFound('person_not_found');
        if (!(await canEditPerson(trx, actor, person))) throw forbidden();
        if (person.photo_media_id !== crop.mediaId) throw conflict('photo_changed');
        const media = await getMedia(trx, crop.mediaId);
        if (!media) throw conflict('photo_changed');
        return media;
      });
      if (
        crop.size < minCropSize(row.width, row.height) ||
        crop.x + crop.size > row.width ||
        crop.y + crop.size > row.height
      )
        throw badRequest('invalid_crop');
      const keys = service.keys();
      if (!keys) throw new ApiError(503, 'files_unavailable', { reason: 'key_missing' });
      const picture = await avatarOf(openStored(request, service, row.keyId, row.storageId), row.mime, crop);
      const objects = createObjectStore(service.dir, () => keys);
      const written = objects.put(picture);
      let saved: Awaited<ReturnType<typeof replaceAvatar>>;
      try {
        saved = await withActor(request, async (trx) => {
          // The person's row is locked, so the profile photo cannot change between this look and the save.
          // placeholders: included (one person by id; a placeholder has no profile photo, so it is refused below)
          const now = await trx
            .selectFrom('people')
            .select('photo_media_id')
            .where('id', '=', id)
            .forUpdate()
            .executeTakeFirst();
          if (!now) throw notFound('person_not_found');
          if (now.photo_media_id !== crop.mediaId) throw conflict('photo_changed');
          return replaceAvatar(trx, {
            personId: id,
            mediaId: crop.mediaId,
            x: crop.x,
            y: crop.y,
            size: crop.size,
            storageId: written.storageId,
            bytes: written.bytes,
            keyId: keys.keyId.toString('hex'),
          });
        });
      } catch (error) {
        // The row did not commit: the file is nobody's. (If this fails too, the sweeper removes it within the hour.)
        try {
          objects.remove(written.storageId);
        } catch {
          /* the sweeper will */
        }
        throw error;
      }
      // After the commit: the last crop's file.
      if (saved.replaced) removeFiles(request, files, [saved.replaced]);
      return savedCrop(saved.row, row);
    },
  );

  app.delete(
    '/api/people/:id/avatar-crop',
    { config: editLimit, schema: { params: uuidParams('id') } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('person_not_found');
      const gone = await withActor(request, async (trx, actor) => {
        const person = await getPerson(trx, id);
        if (!person) throw notFound('person_not_found');
        if (!(await canEditPerson(trx, actor, person))) throw forbidden();
        return deleteAvatar(trx, id);
      });
      // Already automatic is not an error. The file goes after the commit.
      if (gone) removeFiles(request, files, [gone]);
      return reply.code(204).send();
    },
  );

  // A saved crop's picture. In the photos' rate-limit bucket: a tree draws hundreds of these at once.
  app.get('/api/avatars/:id', { config: readLimit, schema: { params: uuidParams('id') } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isUuid(id)) throw notFound('photo_not_found');
    const service = await ready(false);
    const found = await request.withTransaction(async (trx) => {
      const avatar = await avatarById(trx, id);
      const row = avatar ? await getMedia(trx, avatar.mediaId) : null;
      return avatar && row ? { avatar, mime: row.mime } : null;
    });
    if (!found) throw notFound('photo_not_found');
    return sendPicture(reply, found.mime, openStored(request, service, found.avatar.keyId, found.avatar.storageId));
  });
}

/** Removes stored files, one by one; a failure is logged and left to the sweeper. */
export function removeFiles(
  request: FastifyRequest,
  files: FilesService | undefined,
  storageIds: readonly string[],
): void {
  if (!files || storageIds.length === 0) return;
  const objects = createObjectStore(files.dir, () => files.keys());
  for (const storageId of storageIds) {
    try {
      objects.remove(storageId);
    } catch (error) {
      request.log.warn({ err: error }, 'a photo file could not be removed; the sweeper will');
    }
  }
}
