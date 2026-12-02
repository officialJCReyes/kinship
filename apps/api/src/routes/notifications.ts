// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bell (step 57a, ADR 0045): GET /api/notifications gives the unread count, the update notice (a SuperAdmin only, computed
// from the update check and the account's dismissed version, never stored) and a page of the account's stored items. Every
// read and write goes through a kinship_auth function that works for the signed-in account only. A GET never starts a check.
import { bannerLine, bannerVisible, offeredRange } from '@kinship/shared';
import type {
  MarkReadRequest,
  NotificationItem,
  NotificationKind,
  NotificationLead,
  NotificationsResponse,
  UpdateNotice,
} from '@kinship/shared';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { QueryExecutorProvider } from 'kysely';
import { ApiError, badRequest } from '../errors.js';
import { isUuid } from '../people/store.js';
import { readUpdateSettings } from '../updates/settings.js';
import { readCheckState } from '../updates/state.js';
import type { VersionInfo } from '../version.js';
import { readEventCursor, writeEventCursor } from './admin.js';
import type { RouteLimit } from './shared.js';

const PAGE_DEFAULT = 10;
// One less than the database's cap (100), so asking for one more row tells whether there is a next page.
const PAGE_MAX = 99;

interface ItemRow {
  id: string;
  created_at: Date;
  at_text: string;
  kind: NotificationKind;
  lead: NotificationLead;
  occurrence_text: string;
  read_at: Date | null;
  person_id: string | null;
  given_name: string | null;
  surname: string | null;
  second_surname: string | null;
  married_surname: string | null;
  name_prefix: string | null;
  name_suffix: string | null;
  nickname: string | null;
  years: number | null;
}

export function toItem(row: ItemRow): NotificationItem {
  return {
    id: row.id,
    at: row.created_at.toISOString(),
    kind: row.kind,
    lead: row.lead,
    occurrenceDate: row.occurrence_text,
    read: row.read_at !== null,
    person:
      row.person_id === null
        ? null
        : {
            id: row.person_id,
            givenName: row.given_name ?? '',
            surname: row.surname ?? '',
            secondSurname: row.second_surname,
            marriedSurname: row.married_surname,
            namePrefix: row.name_prefix,
            nameSuffix: row.name_suffix,
            nickname: row.nickname,
          },
    years: row.years,
  };
}

export interface NotificationRouteDeps {
  version: VersionInfo;
}

/** The update notice for a SuperAdmin: the offered range, unless the account dismissed that version or the check is off. */
async function updateNotice(trx: QueryExecutorProvider, userId: string, running: string): Promise<UpdateNotice | null> {
  const settings = await readUpdateSettings(trx);
  if (!settings.check) return null;
  const state = await readCheckState(trx);
  const range = offeredRange(state.releases, running, settings.preReleases);
  const mine = await sql<{
    d: string | null;
  }>`select update_dismissed_version as d from users where id = ${userId}`.execute(trx);
  if (!range || !bannerVisible(range, mine.rows[0]?.d ?? null)) return null;
  return { to: range.to, from: range.from, security: range.security, line: bannerLine(range) };
}

export function registerNotificationRoutes(app: FastifyInstance, limit: RouteLimit, deps: NotificationRouteDeps): void {
  app.addHook('onSend', async (_request, reply) => {
    void reply.header('Cache-Control', 'no-store');
  });

  app.get(
    '/api/notifications',
    {
      config: limit,
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            // Query strings are not coerced (app.ts): a number of 1 to 2 digits, checked below.
            limit: { type: 'string', pattern: '^[0-9]{1,2}$' },
            before: { type: 'string', maxLength: 200 },
          },
        },
      },
    },
    async (request): Promise<NotificationsResponse> => {
      const user = request.user;
      if (!user) throw new ApiError(401, 'unauthenticated');
      const query = request.query as { limit?: string; before?: string };
      const size = query.limit === undefined ? PAGE_DEFAULT : Number(query.limit);
      if (size < 1 || size > PAGE_MAX) throw badRequest('invalid_request');
      const cursor = query.before === undefined ? null : readEventCursor(query.before);
      if (query.before !== undefined && !cursor) throw badRequest('invalid_request');
      const read = await request.withTransaction(async (trx) => {
        const rows = (
          await sql<ItemRow>`
            select id, created_at, created_at::text as at_text, kind, lead, occurrence_date::text as occurrence_text, read_at,
                   person_id, given_name, surname, second_surname, married_surname, name_prefix, name_suffix, nickname, years
              from kinship_auth.notifications_page(${size + 1}, ${cursor?.at ?? null}::timestamptz,
                                                   ${cursor?.id ?? null}::uuid)`.execute(trx)
        ).rows;
        const unread = (await sql<{ n: number }>`select kinship_auth.notifications_unread_count() as n`.execute(trx))
          .rows[0]?.n;
        const update = user.role === 'superadmin' ? await updateNotice(trx, user.id, deps.version.version) : null;
        return { rows, unread: unread ?? 0, update };
      });
      const page = read.rows.slice(0, size);
      const last = page.at(-1);
      return {
        unread: read.unread + (read.update ? 1 : 0),
        update: read.update,
        items: page.map(toItem),
        next: read.rows.length > size && last ? writeEventCursor(last.at_text, last.id) : null,
      };
    },
  );

  // Marks the account's own items read: the ids given, or all. The update notice has no read state: dismissing it (the
  // banner's Dismiss) is what clears it.
  app.post(
    '/api/notifications/read',
    {
      config: limit,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ids: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 36 } },
            all: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply): Promise<{ marked: number }> => {
      const user = request.user;
      if (!user) throw new ApiError(401, 'unauthenticated');
      const body = (request.body ?? {}) as MarkReadRequest;
      if (body.all !== true && (!body.ids || body.ids.length === 0)) throw badRequest('invalid_request');
      if (body.all !== true && body.ids?.some((id) => !isUuid(id))) throw badRequest('invalid_request');
      const ids = body.all === true ? null : (body.ids ?? []);
      const marked = await request.withTransaction(async (trx) => {
        const result = await sql<{ n: number }>`
          select kinship_auth.notifications_mark_read(${ids}::uuid[]) as n`.execute(trx);
        return result.rows[0]?.n ?? 0;
      });
      void reply.code(200);
      return { marked };
    },
  );
}
