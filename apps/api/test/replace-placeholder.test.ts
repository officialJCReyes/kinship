// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Replacing an unknown parent with a real person who is already on the tree (step 60, #263, ADR 0048). Walter Hale and Rosa
// Mendez are a couple with one child, Daniel. Peter was added alone and then given a sister, Anna, so both hang from an unknown
// father and an unknown mother, who turn out to be Walter and Rosa.
import type { ReplacementPreview, ReplacementResponse } from '@kinship/shared';
import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withUserTransaction } from '../src/request-context.js';
import { createTestApp } from './helpers/app.js';
import type { TestApp } from './helpers/app.js';
import { buildFamily, insertPersonRow, insertUnionRow, linkChild, signInAll } from './helpers/family.js';
import type { Family, Json } from './helpers/family.js';

let t: TestApp | undefined;
let f: Family;
let send: Awaited<ReturnType<typeof signInAll>>;
let peter: string;
let anna: string;
let father: string;
let mother: string;

const owner = () => t!.owner;
const as = async (...args: Parameters<typeof send>) => {
  const response = await send(...args);
  return { status: response.status, body: (response.body ?? {}) as Json };
};
const admin = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  as('superadmin', method, url, payload);

const preview = async (placeholder: string, personId: string, unionId?: string) => {
  const res = await admin(
    'GET',
    `/api/people/${placeholder}/replacement?personId=${personId}${unionId ? `&unionId=${unionId}` : ''}`,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ReplacementPreview;
};
const replace = (placeholder: string, personId: string, unionId?: string) =>
  admin('POST', `/api/people/${placeholder}/replacement`, { personId, ...(unionId ? { unionId } : {}) });
const replaced = async (placeholder: string, personId: string, unionId?: string) => {
  const res = await replace(placeholder, personId, unionId);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ReplacementResponse;
};

/** Someone with no parents who is given a sister: the only way the app makes an unknown pair. */
async function unknownPair(one: string, two: string) {
  const first = await insertPersonRow(owner(), one, 'Hale', { birth: '1960' });
  const made = await admin('POST', `/api/people/${first}/siblings`, {
    sibling: { givenName: two, surname: 'Hale', birth: { value: '1962' } },
  });
  expect(made.status).toBe(201);
  const by = (gender: string) => (made.body.placeholders as Json[]).find((p) => p.gender === gender)!.id as string;
  return { first, second: made.body.person.id as string, father: by('male'), mother: by('female') };
}

const unions = async (one: string, two: string) => {
  const [a, b] = one < two ? [one, two] : [two, one];
  return (
    await sql<{ id: string; status: string; status_auto: boolean; start_date: string | null }>`
      select id, status, status_auto, start_date from unions where partner_a_id = ${a} and partner_b_id = ${b}
       order by created_at, id`.execute(owner())
  ).rows;
};
const links = async (child: string) =>
  (
    await sql<{ kind: string; union_id: string | null; parent_id: string | null; link_date: string | null }>`
      select kind, union_id, parent_id, link_date from person_parents where child_id = ${child} order by kind`.execute(
      owner(),
    )
  ).rows;
const exists = async (id: string) =>
  (await sql`select 1 from people where id = ${id}`.execute(owner())).rows.length === 1;
/** Everything a replacement may touch, to show that a refusal or a preview changed nothing. */
const snapshot = async () =>
  JSON.stringify(
    await Promise.all(
      ['people', 'unions', 'person_parents', 'relationship_labels'].map(
        async (table) => (await sql`select * from ${sql.table(table)} order by 1, 2`.execute(owner())).rows,
      ),
    ),
  );

beforeEach(async () => {
  await t?.close();
  t = await createTestApp();
  f = await buildFamily(t.owner);
  send = await signInAll(t.app, f);
  const pair = await unknownPair('Peter', 'Anna');
  peter = pair.first;
  anna = pair.second;
  father = pair.father;
  mother = pair.mother;
}, 60_000);
afterAll(() => t?.close());

describe('the worked example', () => {
  it('one at a time: first Rosa beside the unknown father, then both children join Walter and Rosa', async () => {
    const first = await replaced(mother, f.person.rosa);
    expect(first.person.id).toBe(f.person.rosa);
    expect(first.children.map((c) => c.child.id)).toEqual([peter, anna]);
    expect(first.removed.map((p) => p.id)).toEqual([mother]);
    expect(await exists(mother)).toBe(false);
    const between = await unions(f.person.rosa, father);
    expect(between).toMatchObject([{ status: 'unknown', start_date: null }]);
    for (const child of [peter, anna]) expect(await links(child)).toMatchObject([{ union_id: between[0]!.id }]);

    await replaced(father, f.person.walter);
    expect(await exists(father)).toBe(false);
    expect(await unions(f.person.rosa, f.person.walter)).toHaveLength(1);
    for (const child of [peter, anna, f.person.daniel])
      expect(await links(child)).toMatchObject([{ kind: 'birth', union_id: f.union.walterRosa, parent_id: null }]);
    const left = await sql<{ n: number }>`select count(*)::int as n from people where is_placeholder`.execute(owner());
    expect(left.rows[0]!.n).toBe(0);
  });

  it('both at once: the preview offers Walter and Rosa, and choosing them removes both unknown parents', async () => {
    const plain = await preview(mother, f.person.rosa);
    expect(plain.refusal).toBeNull();
    expect(plain.relationships).toMatchObject([{ outcome: 'created', target: null, partner: { id: father } }]);
    expect(plain.choices.map((c) => [c.union.id, c.partner.id])).toEqual([[f.union.walterRosa, f.person.walter]]);

    const chosen = await preview(mother, f.person.rosa, f.union.walterRosa);
    expect(chosen.relationships).toMatchObject([
      { outcome: 'joined', target: { id: f.union.walterRosa }, partner: { id: f.person.walter }, detailsLost: false },
    ]);
    expect(chosen.removed.map((p) => p.id).sort()).toEqual([father, mother].sort());

    const done = await replaced(mother, f.person.rosa, f.union.walterRosa);
    expect(done.removed.map((p) => p.id).sort()).toEqual([father, mother].sort());
    expect(await exists(father)).toBe(false);
    expect(await exists(mother)).toBe(false);
    for (const child of [peter, anna]) expect(await links(child)).toMatchObject([{ union_id: f.union.walterRosa }]);
  });
});

describe('the preview', () => {
  it('saves nothing, and says what the action then does', async () => {
    const before = await snapshot();
    const said = await preview(mother, f.person.rosa);
    expect(await snapshot()).toBe(before);
    const done = await replaced(mother, f.person.rosa);
    expect(done.children).toEqual(said.children);
    expect(done.warnings).toEqual(said.warnings);
    expect(done.removed.map((p) => p.id)).toEqual(said.removed.map((p) => p.id));
  });

  it('answers 200 with the refusal the action gives, naming the child', async () => {
    const said = await preview(mother, peter);
    expect(said.refusal).toEqual({ code: 'child_is_partner', childId: peter });
    expect(said.children).toHaveLength(2);
    expect(said.removed).toEqual([]);
    expect((await replace(mother, peter)).body).toMatchObject({ error: 'child_is_partner', childId: peter });
  });
});

describe('the relationship with the other parent', () => {
  it('a new one takes over the status and dates; a deceased person makes Married an automatic Widowed', async () => {
    const pair = (await unions(father, mother))[0]!.id;
    await admin('PATCH', `/api/unions/${pair}`, { status: 'married', start: { value: '1950' } });
    const edith = await insertPersonRow(owner(), 'Edith', 'Hale', { birth: '1930', deceased: true });
    await replaced(mother, edith);
    expect(await unions(edith, father)).toMatchObject([{ status: 'widowed', status_auto: true, start_date: '1950' }]);
  });

  it('an automatic Widowed stays automatic, so it goes back to Married when the partner is living after all', async () => {
    const pair = (await unions(father, mother))[0]!.id;
    await admin('PATCH', `/api/people/${father}`, { givenName: 'Joseph', surname: 'Hale' });
    await admin('PATCH', `/api/unions/${pair}`, { status: 'married' });
    await admin('PATCH', `/api/people/${father}`, { deceased: true });
    expect(await unions(father, mother)).toMatchObject([{ status: 'widowed', status_auto: true }]);
    await replaced(mother, f.person.rosa);
    expect(await unions(father, f.person.rosa)).toMatchObject([{ status: 'widowed', status_auto: true }]);
    await admin('PATCH', `/api/people/${father}`, { deceased: false });
    expect(await unions(father, f.person.rosa)).toMatchObject([{ status: 'married', status_auto: false }]);
  });

  it('joining an existing one keeps its status and dates, and says when the old ones are lost', async () => {
    await admin('PATCH', `/api/people/${father}`, { givenName: 'Joseph', surname: 'Hale' });
    const own = await insertUnionRow(owner(), father, f.person.elena, 'divorced', { start: '1955' });
    expect((await preview(mother, f.person.elena)).relationships).toMatchObject([
      { outcome: 'joined', target: { id: own }, detailsLost: false },
    ]);
    const pair = (await unions(father, mother))[0]!.id;
    await admin('PATCH', `/api/unions/${pair}`, { status: 'married', start: { value: '1950' } });
    expect((await preview(mother, f.person.elena)).relationships).toMatchObject([{ detailsLost: true }]);
    await replaced(mother, f.person.elena);
    expect(await unions(father, f.person.elena)).toMatchObject([{ id: own, status: 'divorced', start_date: '1955' }]);
    expect(await links(peter)).toMatchObject([{ union_id: own }]);
  });

  it('two of them: one has to be named', async () => {
    await admin('PATCH', `/api/people/${father}`, { givenName: 'Joseph', surname: 'Hale' });
    const one = await insertUnionRow(owner(), father, f.person.elena, 'divorced', { start: '1955' });
    const two = await insertUnionRow(owner(), father, f.person.elena, 'married', { start: '1970' });
    const said = await preview(mother, f.person.elena);
    expect(said.refusal).toEqual({ code: 'union_ambiguous' });
    expect(said.choices.map((c) => c.union.id)).toEqual([one, two]);
    const refused = await replace(mother, f.person.elena);
    expect([refused.status, refused.body.error]).toEqual([409, 'union_ambiguous']);
    await replaced(mother, f.person.elena, two);
    expect(await links(peter)).toMatchObject([{ union_id: two }]);
  });

  it('a relationship that has nothing to do with it is refused', async () => {
    const other = await replace(mother, f.person.rosa, f.union.marcusPriya);
    expect([other.status, other.body.error]).toEqual([400, 'union_parent_mismatch']);
    // Once the father is known, Rosa's own relationship with someone else cannot replace him.
    await admin('PATCH', `/api/people/${father}`, { givenName: 'Joseph', surname: 'Hale' });
    expect((await preview(mother, f.person.rosa)).choices).toEqual([]);
    expect((await replace(mother, f.person.rosa, f.union.walterRosa)).body.error).toBe('union_parent_mismatch');
    expect((await replace(mother, f.person.rosa, peter)).body.error).toBe('union_not_found');
    expect((await replace(mother, f.person.rosa, 'nope')).body.error).toBe('union_not_found');
    expect(await links(peter)).toMatchObject([{ union_id: (await unions(father, mother))[0]!.id }]);
  });
});

describe('what the children keep', () => {
  it('a child who hangs from the unknown parent alone hangs from the real person alone', async () => {
    await admin('DELETE', `/api/people/${peter}/parents/${father}`);
    expect(await links(peter)).toMatchObject([{ parent_id: mother }]);
    await replaced(mother, f.person.rosa);
    expect(await links(peter)).toMatchObject([{ kind: 'birth', union_id: null, parent_id: f.person.rosa }]);
  });

  it('the kind and the date of the link', async () => {
    const pair = (await unions(father, mother))[0]!.id;
    const child = await insertPersonRow(owner(), 'Noah', 'Hale', { birth: '1964' });
    await linkChild(owner(), child, { union: pair }, 'adoptive', '1966');
    await replaced(mother, f.person.rosa, f.union.walterRosa);
    expect(await links(child)).toMatchObject([{ kind: 'adoptive', union_id: f.union.walterRosa, link_date: '1966' }]);
  });

  it('a stepparent adoption: the unknown mother is in both sets, and so is the real one afterwards', async () => {
    const step = await insertPersonRow(owner(), 'Hugo', 'Hale', { gender: 'male', birth: '1935' });
    const stepUnion = await insertUnionRow(owner(), step, mother, 'married');
    await linkChild(owner(), peter, { union: stepUnion }, 'adoptive');
    await replaced(mother, f.person.elena);
    const adoptive = (await unions(step, f.person.elena))[0]!;
    const birth = (await unions(father, f.person.elena))[0]!;
    expect(adoptive.status).toBe('married');
    expect(await links(peter)).toMatchObject([
      { kind: 'adoptive', union_id: adoptive.id },
      { kind: 'birth', union_id: birth.id },
    ]);
  });

  it('custom labels move, without a duplicate and without joining anyone to themselves', async () => {
    const label = (fromId: string, toId: string, text: string) =>
      admin('POST', '/api/labels', { fromId, toId, label: text, reverseLabel: 'Back' });
    await label(f.person.leo, mother, 'Godmother');
    await label(f.person.sofia, mother, 'Guardian');
    await label(f.person.sofia, f.person.rosa, 'guardian');
    await label(f.person.rosa, mother, 'Friend');
    await label(f.person.leo, father, 'Godfather');
    expect((await preview(mother, f.person.rosa, f.union.walterRosa)).labels).toBe(2);
    await replaced(mother, f.person.rosa, f.union.walterRosa);
    const rows = await sql<{ from_id: string; to_id: string; label: string; reverse_label: string }>`
      select from_id, to_id, label, reverse_label from relationship_labels order by label collate "C"`.execute(owner());
    expect(rows.rows).toEqual([
      { from_id: f.person.leo, to_id: f.person.walter, label: 'Godfather', reverse_label: 'Back' },
      { from_id: f.person.leo, to_id: f.person.rosa, label: 'Godmother', reverse_label: 'Back' },
      { from_id: f.person.sofia, to_id: f.person.rosa, label: 'guardian', reverse_label: 'Back' },
    ]);
  });
});

describe('refusals and warnings', () => {
  it('refuses the wrong people, and saves nothing', async () => {
    const owen = (
      await admin('POST', `/api/people/${peter}/children`, { child: { givenName: 'Owen', surname: 'Hale' } })
    ).body.person.id as string;
    const before = await snapshot();
    const cases: Array<[string, string, string, number, string]> = [
      ['one of the children', mother, anna, 400, 'child_is_partner'],
      ['a grandchild', mother, owen, 409, 'would_create_cycle'],
      ['the other unknown parent', mother, father, 404, 'person_not_found'],
      ['a real person as the one to replace', f.person.rosa, f.person.elena, 409, 'not_a_placeholder'],
      ['nobody', mother, '01900000-0000-7000-8000-000000000000', 404, 'person_not_found'],
      ['not an id', mother, 'nope', 404, 'person_not_found'],
    ];
    for (const [name, placeholder, person, status, error] of cases) {
      const res = await replace(placeholder, person);
      expect([name, res.status, res.body.error]).toEqual([name, status, error]);
    }
    expect((await admin('POST', `/api/people/${mother}/replacement`, {})).status).toBe(400);
    expect(await snapshot()).toBe(before);
  });

  it('refuses the other parent, once they have a name', async () => {
    await admin('PATCH', `/api/people/${father}`, { givenName: 'Joseph', surname: 'Hale' });
    const res = await replace(mother, father);
    expect([res.status, res.body.error]).toEqual([400, 'partners_identical']);
  });

  it('refuses when a later child fails: the ones before it do not move either', async () => {
    // Anna already has Elena as her adoptive parent alone, so Elena cannot be her birth mother as well.
    await linkChild(owner(), anna, { parent: f.person.elena }, 'adoptive');
    const before = await snapshot();
    const res = await replace(mother, f.person.elena);
    expect(res.body).toMatchObject({ error: 'same_person_both_kinds', childId: anna });
    expect(await snapshot()).toBe(before);
  });

  it('refuses an unknown parent who has parents, as does the pair when the other one has', async () => {
    await linkChild(owner(), father, { parent: f.person.walter });
    expect((await replace(father, f.person.daniel)).body.error).toBe('placeholder_has_parents');
    expect((await replace(mother, f.person.elena, f.union.danielElena)).body.error).toBe('placeholder_has_parents');
    expect((await replace(mother, f.person.elena)).status).toBe(200);
  });

  it('a man may be the "unknown mother"; a parent who is too young is a warning', async () => {
    const res = await replaced(mother, f.person.daniel);
    expect(res.warnings.map((w) => [w.code, w.childId, w.parentId, w.yearsDifference])).toEqual([
      ['parent_too_young', peter, f.person.daniel, 2],
      ['parent_too_young', anna, f.person.daniel, 4],
    ]);
  });
});

describe('two requests at once', () => {
  it('a child added while the replacement waits is moved too, not left without a parent', async () => {
    const pair = (await unions(father, mother))[0]!.id;
    const child = await insertPersonRow(owner(), 'Noah', 'Hale', { birth: '1964' });
    let running!: Promise<Json>;
    await withUserTransaction(t!.db, f.account.familyadmin.id, async (trx) => {
      await sql`insert into person_parents (child_id, union_id, created_by)
                values (${child}, ${pair}, ${f.account.familyadmin.id})`.execute(trx);
      running = replaced(mother, f.person.rosa, f.union.walterRosa);
      // Held until the replacement is really waiting for this transaction's lock.
      await expect
        .poll(
          async () =>
            (
              await sql<{ n: number }>`select count(*)::int as n from pg_locks
                 where locktype = 'advisory' and not granted
                   and database = (select oid from pg_database where datname = current_database())`.execute(owner())
            ).rows[0]!.n,
          { timeout: 10_000 },
        )
        .toBe(1);
    });
    const done = await running;
    expect((done.children as Json[]).map((c) => c.child.id)).toContain(child);
    expect(await links(child)).toMatchObject([{ union_id: f.union.walterRosa }]);
  });
});
