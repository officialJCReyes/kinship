// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Replacing an unknown parent (a placeholder, ADR 0019) with a real person who is already on the tree (ADR 0048). The children
// move to the real person and the placeholder goes away. The preview runs this same code and rolls it back, so what the dialog
// says and what the action does cannot disagree, and the database's own rules answer for both.
import type {
  ApiWarning,
  LinkableChild,
  PeopleErrorCode,
  ReplacementChoice,
  ReplacementPreview,
  ReplacementRelationship,
} from '@kinship/shared';
import { sql } from 'kysely';
import type { Transaction } from 'kysely';
import type { Database } from '../db.js';
import { ApiError, badRequest, conflict, fromDatabaseError, notFound } from '../errors.js';
import type { Actor } from './actor.js';
import {
  LABEL_COLUMNS,
  PERSON_COLUMNS,
  UNION_COLUMNS,
  avatarIdOf,
  getPerson,
  getUnion,
  parentAgeWarnings,
  toPerson,
  toUnion,
  unionsBetween,
  unionsOfPerson,
} from './store.js';
import type { PersonRow, UnionRow } from './store.js';

type Trx = Transaction<Database>;

/** The lock kinship_check_parentage takes for every parent link (migrations 0004 and 0006). */
const PARENTAGE_LOCK = 7302041120;

/** What happens to one relationship of the placeholder. */
interface Step {
  from: UnionRow;
  /** The placeholder's partner in it. */
  other: PersonRow;
  /** An existing relationship the children join, or null: a new one of the real person and `other`. */
  target: UnionRow | null;
  /** The children's other parent afterwards: `other`, or the partner in the relationship the caller chose. */
  partner: PersonRow;
}

interface Plan {
  placeholder: PersonRow;
  person: PersonRow;
  children: LinkableChild[];
  steps: Step[];
  choices: ReplacementChoice[];
  /** Why it cannot be done as asked, found before anything is written. */
  refusal: ApiError | null;
}

export interface ReplacementResult {
  person: PersonRow;
  children: LinkableChild[];
  removed: PersonRow[];
  labels: number;
  warnings: ApiWarning[];
}

const partnerOf = (union: UnionRow, id: string): string =>
  union.partner_a_id === id ? union.partner_b_id : union.partner_a_id;

async function mustGet(trx: Trx, id: string): Promise<PersonRow> {
  const row = await getPerson(trx, id);
  if (!row) throw notFound('person_not_found');
  return row;
}

async function hasParents(trx: Trx, id: string): Promise<boolean> {
  const row = await trx.selectFrom('person_parents').select('child_id').where('child_id', '=', id).executeTakeFirst();
  return row !== undefined;
}

/** Everyone who hangs from the placeholder, alone or through a relationship, oldest first. */
async function childrenOf(trx: Trx, placeholderId: string, unionIds: string[]): Promise<LinkableChild[]> {
  const rows = await trx
    .selectFrom('person_parents as pp')
    .innerJoin('people as c', 'c.id', 'pp.child_id')
    .select(PERSON_COLUMNS.map((column) => `c.${column}` as const))
    .select(avatarIdOf('c.id'))
    .select('pp.kind')
    .where((eb) =>
      eb.or([
        eb('pp.parent_id', '=', placeholderId),
        ...(unionIds.length > 0 ? [eb('pp.union_id', 'in', unionIds)] : []),
      ]),
    )
    .orderBy(sql`c.birth_from nulls last`)
    .orderBy('c.id')
    .orderBy('pp.kind')
    .execute();
  return rows.map(({ kind, ...row }) => ({ child: toPerson(row as PersonRow), kind }));
}

/**
 * Works out what replacing would do. Throws only when there is nothing to show (no such person, not a placeholder); a problem
 * the caller can solve by choosing differently comes back as `refusal`, next to the choices.
 */
async function planReplacement(
  trx: Trx,
  placeholderId: string,
  personId: string,
  unionId: string | undefined,
): Promise<Plan> {
  // The lock every parent link takes, before anything is read: a child added to the placeholder in between would otherwise lose
  // its parent silently when the placeholder is deleted. Then the two rows, so that nobody names or deletes either meanwhile.
  // In this order: a new parent link takes the lock first and its foreign keys touch the people rows after.
  await sql`select pg_advisory_xact_lock(${sql.lit(PARENTAGE_LOCK)})`.execute(trx);
  // placeholders: included (the one being replaced, by id)
  await trx
    .selectFrom('people')
    .select('id')
    .where('id', 'in', [placeholderId, personId])
    .orderBy('id')
    .forUpdate()
    .execute();

  const placeholder = await mustGet(trx, placeholderId);
  if (!placeholder.is_placeholder) throw conflict('not_a_placeholder');
  const person = await mustGet(trx, personId);
  if (person.is_placeholder) throw notFound('person_not_found');

  const unions = await unionsOfPerson(trx, placeholderId);
  const children = await childrenOf(
    trx,
    placeholderId,
    unions.map((u) => u.id),
  );
  const plan: Plan = { placeholder, person, children, steps: [], choices: [], refusal: null };
  const refuse = (error: ApiError) => {
    plan.refusal ??= error;
  };

  if (await hasParents(trx, placeholderId)) refuse(conflict('placeholder_has_parents'));

  const chosen = unionId === undefined ? undefined : await getUnion(trx, unionId);
  if (unionId !== undefined && !chosen) throw notFound('union_not_found');
  let used = false;

  for (const from of unions) {
    const other = await mustGet(trx, partnerOf(from, placeholderId));
    if (other.id === personId) {
      refuse(badRequest('partners_identical'));
      continue;
    }
    const between = await unionsBetween(trx, personId, other.id);
    const offered = between.length > 1 ? [...between] : [];
    // Both parents unknown: they may be a couple who are on the tree already.
    if (other.is_placeholder && unions.length === 1) {
      for (const own of await unionsOfPerson(trx, personId)) {
        if (partnerOf(own, personId) === other.id) continue;
        if (!(await mustGet(trx, partnerOf(own, personId))).is_placeholder) offered.push(own);
      }
    }
    for (const union of offered) {
      plan.choices.push({ union: toUnion(union), partner: toPerson(await mustGet(trx, partnerOf(union, personId))) });
    }

    let target = between[0] ?? null;
    if (chosen && [...between, ...offered].some((u) => u.id === chosen.id)) {
      target = chosen;
      used = true;
    } else if (between.length > 1) {
      refuse(conflict('union_ambiguous'));
    }
    const partner = target ? await mustGet(trx, partnerOf(target, personId)) : other;
    if (partner.id !== other.id && (await hasParents(trx, other.id))) refuse(conflict('placeholder_has_parents'));
    plan.steps.push({ from, other, target, partner });
  }
  if (chosen && !used) refuse(badRequest('union_parent_mismatch'));
  return plan;
}

/** Hangs one set of a child from somewhere else, keeping its kind and date. A refusal by the database names the child. */
async function moveChild(
  trx: Trx,
  { child, kind }: { child: string; kind: LinkableChild['kind'] },
  to: { union_id: string; parent_id: null } | { union_id: null; parent_id: string },
): Promise<void> {
  try {
    await trx.updateTable('person_parents').set(to).where('child_id', '=', child).where('kind', '=', kind).execute();
  } catch (error) {
    const known = fromDatabaseError(error);
    if (known) throw new ApiError(known.status, known.code, { ...known.extra, childId: child });
    throw error;
  }
}

/**
 * Gives the labels of `fromId` to `toId` (the app role may not change a label's people, so they are written again). A label that
 * would join someone to themselves, or that `toId` already has, is left out. Returns how many moved.
 */
async function carryLabels(trx: Trx, actor: Actor, fromId: string, toId: string): Promise<number> {
  const rows = await trx
    .selectFrom('relationship_labels')
    .select(LABEL_COLUMNS)
    .where((eb) => eb.or([eb('from_id', '=', fromId), eb('to_id', '=', fromId)]))
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  let moved = 0;
  for (const row of rows) {
    const from = row.from_id === fromId ? toId : row.from_id;
    const to = row.to_id === fromId ? toId : row.to_id;
    if (from === to) continue;
    const added = await trx
      .insertInto('relationship_labels')
      .values({ from_id: from, to_id: to, label: row.label, reverse_label: row.reverse_label, created_by: actor.id })
      .onConflict((oc) => oc.doNothing())
      .returning('id')
      .execute();
    moved += added.length;
  }
  return moved;
}

/** A new relationship of the real person with the placeholder's partner, with the status and dates the old one had. */
async function copyUnion(trx: Trx, actor: Actor, from: UnionRow, personId: string, otherId: string): Promise<UnionRow> {
  const [a, b] = personId < otherId ? [personId, otherId] : [otherId, personId];
  return trx
    .insertInto('unions')
    .values({
      partner_a_id: a,
      partner_b_id: b,
      // An automatic Widowed is written as Married: the database makes it Widowed again, still automatic, while a partner is
      // deceased (migration 0007).
      status: from.status_auto ? 'married' : from.status,
      start_date: from.start_date,
      start_precision: from.start_precision,
      end_date: from.end_date,
      end_precision: from.end_precision,
      created_by: actor.id,
    })
    .returning(UNION_COLUMNS)
    .executeTakeFirstOrThrow();
}

async function applyPlan(trx: Trx, actor: Actor, plan: Plan): Promise<ReplacementResult> {
  if (plan.refusal) throw plan.refusal;
  const { placeholder, person } = plan;
  const newParents = new Set([person.id]);
  let labels = 0;
  const removed = [placeholder];

  for (const step of plan.steps) {
    const target = step.target ?? (await copyUnion(trx, actor, step.from, person.id, step.other.id));
    const links = await trx
      .selectFrom('person_parents')
      .select(['child_id', 'kind'])
      .where('union_id', '=', step.from.id)
      .orderBy('child_id')
      .execute();
    for (const link of links) {
      await moveChild(trx, { child: link.child_id, kind: link.kind }, { union_id: target.id, parent_id: null });
    }
    await trx.deleteFrom('unions').where('id', '=', step.from.id).execute();

    if (step.partner.id === step.other.id) continue;
    // The caller said who the other unknown parent is too. They go when nothing else hangs from them.
    newParents.add(step.partner.id);
    const left = await sql<{ busy: boolean }>`
      select exists (select 1 from unions u where ${step.other.id}::uuid in (u.partner_a_id, u.partner_b_id))
          or exists (select 1 from person_parents pp where pp.parent_id = ${step.other.id}::uuid) as busy`.execute(trx);
    if (left.rows[0]?.busy) continue;
    labels += await carryLabels(trx, actor, step.other.id, step.partner.id);
    await trx.deleteFrom('people').where('id', '=', step.other.id).execute();
    removed.push(step.other);
  }

  const alone = await trx
    .selectFrom('person_parents')
    .select(['child_id', 'kind'])
    .where('parent_id', '=', placeholder.id)
    .orderBy('child_id')
    .execute();
  for (const link of alone) {
    await moveChild(trx, { child: link.child_id, kind: link.kind }, { union_id: null, parent_id: person.id });
  }

  labels += await carryLabels(trx, actor, placeholder.id, person.id);
  await trx.deleteFrom('people').where('id', '=', placeholder.id).execute();

  // Only what is new: a moved child with a parent they did not have before.
  const moved = new Set(plan.children.map((c) => c.child.id));
  const warnings: ApiWarning[] = [];
  for (const parentId of newParents) {
    for (const warning of await parentAgeWarnings(trx, parentId)) {
      if (warning.parentId === parentId && moved.has(warning.childId)) warnings.push(warning);
    }
  }
  return { person, children: plan.children, removed, labels, warnings };
}

/** Replaces the placeholder. Everything in the caller's transaction: a refusal saves nothing. */
export async function replacePlaceholder(
  trx: Trx,
  actor: Actor,
  placeholderId: string,
  personId: string,
  unionId: string | undefined,
): Promise<ReplacementResult> {
  return applyPlan(trx, actor, await planReplacement(trx, placeholderId, personId, unionId));
}

function describeStep(step: Step): ReplacementRelationship {
  const { from, target } = step;
  // What the relationship said and nobody will see again: only when the children join one that has its own status and dates.
  const said = from.status !== 'unknown' || from.start_date !== null || from.end_date !== null;
  return {
    outcome: target ? 'joined' : 'created',
    from: toUnion(from),
    other: toPerson(step.other),
    partner: toPerson(step.partner),
    target: target ? toUnion(target) : null,
    detailsLost: target !== null && said,
  };
}

/** Carries the preview out of the transaction, which it rolls back on the way. */
class PreviewReady extends Error {
  constructor(readonly preview: ReplacementPreview) {
    super('preview');
  }
}

/**
 * What replacing would do, including the refusal if there is one. `inTransaction` runs its callback in one transaction and
 * rolls back when it throws, which this always does: the change is really made and then undone.
 */
export async function previewReplacement(
  inTransaction: (fn: (trx: Trx, actor: Actor) => Promise<never>) => Promise<never>,
  placeholderId: string,
  personId: string,
  unionId: string | undefined,
): Promise<ReplacementPreview> {
  let plan: Plan | undefined;
  const answer = (refusal: ReplacementPreview['refusal'], result?: ReplacementResult): ReplacementPreview => ({
    person: toPerson(plan!.person),
    children: plan!.children,
    relationships: plan!.steps.map(describeStep),
    choices: plan!.choices,
    removed: (result?.removed ?? []).map(toPerson),
    labels: result?.labels ?? 0,
    warnings: result?.warnings ?? [],
    refusal,
  });
  try {
    return await inTransaction(async (trx, actor) => {
      plan = await planReplacement(trx, placeholderId, personId, unionId);
      throw new PreviewReady(answer(null, await applyPlan(trx, actor, plan)));
    });
  } catch (error) {
    if (error instanceof PreviewReady) return error.preview;
    // Before there is a plan there is nothing to show; a failure that is not one of our rules is a failure.
    const known = error instanceof ApiError ? error : fromDatabaseError(error);
    if (!plan || !known) throw error;
    const { childId } = known.extra;
    return answer({ code: known.code as PeopleErrorCode, ...(typeof childId === 'string' ? { childId } : {}) });
  }
}
