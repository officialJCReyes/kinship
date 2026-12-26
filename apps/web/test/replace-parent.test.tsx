// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "This is someone on the tree" (step 60b, ADR 0048): the dialog on an unknown parent. Peter hangs from an unknown father and an
// unknown mother; Rosa and Walter Hale are a couple on the tree already.
import type { AuthUser, Person, ReplacementPreview, Union } from '@kinship/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN, detailFor, haleRoutes, MEMBER, PEOPLE, treeFor, UNIONS } from './family.js';
import { calls, mockApi, renderApp } from './helpers.js';
import type { MockRoute } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());

const real = (id: string) => PEOPLE.find((p) => p.id === id)!;
const unknown = (id: string, gender: 'male' | 'female'): Person => ({
  ...real('rosa'),
  id,
  givenName: '',
  surname: '',
  gender,
  birth: null,
  isPlaceholder: true,
});
const FATHER = unknown('uf', 'male');
const MOTHER = unknown('um', 'female');
const PETER: Person = { ...real('ben'), id: 'peter', givenName: 'Peter' };
const PAIR: Union = { ...UNIONS[0]!, id: 'pair', partnerIds: ['uf', 'um'], status: 'unknown', start: null, end: null };
const COUPLE = UNIONS.find((u) => u.id === 'u0')!;
const BIRTH = { kind: 'birth', unionId: 'pair', parentId: null, link: null } as const;

/** The preview of "Unknown mother is Rosa": a new relationship beside the unknown father, or Walter and Rosa's own. */
function previewOf(over: Partial<ReplacementPreview> = {}): ReplacementPreview {
  return {
    person: real('rosa'),
    children: [{ child: PETER, kind: 'birth' }],
    relationships: [
      { outcome: 'created', from: PAIR, other: FATHER, partner: FATHER, target: null, detailsLost: false },
    ],
    choices: [{ union: COUPLE, partner: real('walter') }],
    removed: [MOTHER],
    labels: 0,
    warnings: [],
    refusal: null,
    ...over,
  };
}
const JOINED = previewOf({
  relationships: [
    { outcome: 'joined', from: PAIR, other: FATHER, partner: real('walter'), target: COUPLE, detailsLost: false },
  ],
  removed: [MOTHER, FATHER],
});
const ok = (body: unknown): MockRoute => ({ status: 200, body });

function routes(me: AuthUser, extra: Record<string, MockRoute> = {}) {
  const base = haleRoutes(me);
  const detail = (person: Person) => {
    const from = detailFor(me, 'ben');
    const child = person.id === 'peter';
    return ok({
      ...from,
      person,
      parents: { birth: child ? BIRTH : null, adoptive: null },
      unions: child ? [] : [{ ...PAIR, children: [{ id: 'peter', kind: 'birth', link: null, adopted: false }] }],
      singleParentChildren: [],
    });
  };
  return {
    ...base,
    'GET /api/tree/*': (_init: RequestInit, path: string) => {
      const id = new URL(path, 'http://x').pathname.split('/').pop()!;
      if (!['peter', 'uf', 'um'].includes(id)) return { status: 200, body: treeFor(id) };
      return {
        status: 200,
        body: {
          ...treeFor('ben'),
          focalId: id,
          people: [PETER, FATHER, MOTHER],
          unions: [PAIR],
          parentage: { peter: BIRTH },
        },
      };
    },
    'GET /api/people/peter': detail(PETER),
    'GET /api/people/peter/photos': ok({ items: [] }),
    'GET /api/people/um': detail(MOTHER),
    'GET /api/people/uf': detail(FATHER),
    '/api/people?q=ros&limit=8': ok({ items: [real('rosa'), PETER], nextCursor: null }),
    'GET /api/people/um/replacement?personId=rosa': ok(previewOf()),
    'GET /api/people/um/replacement?personId=rosa&unionId=u0': ok(JOINED),
    'POST /api/people/um/replacement': ok({ person: real('rosa'), children: [], removed: [MOTHER], warnings: [] }),
    ...extra,
  } as Record<string, MockRoute>;
}

const ACTION = 'This is someone on the tree';
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const submit = () => screen.getByRole('button', { name: 'Replace' }) as HTMLButtonElement;
const posted = (fetchMock: ReturnType<typeof mockApi>) => {
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
  return call ? (JSON.parse(String(call[1]!.body)) as unknown) : undefined;
};

/** Opens the dialog on the unknown mother's own profile and picks Rosa. */
async function pickRosa(extra: Record<string, MockRoute> = {}) {
  const fetchMock = mockApi(routes(ADMIN, extra));
  renderApp('/people/um');
  await screen.findByRole('heading', { name: 'Unknown mother', level: 1 });
  click(ACTION);
  const dialog = await screen.findByRole('dialog', { name: 'Who is this? Unknown mother' });
  fireEvent.change(within(dialog).getByRole('combobox', { name: 'Find them by name' }), { target: { value: 'ros' } });
  fireEvent.click(await within(dialog).findByRole('option', { name: /Rosa Hale/ }));
  return { fetchMock, dialog };
}

describe('the dialog', () => {
  it('leaves the children out of the list, and cannot be saved before someone is chosen', async () => {
    mockApi(routes(ADMIN));
    renderApp('/people/um');
    await screen.findByRole('heading', { name: 'Unknown mother', level: 1 });
    click(ACTION);
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ros' } });
    await screen.findByRole('option', { name: /Rosa Hale/ });
    expect(screen.queryByRole('option', { name: /Peter/ })).toBeNull();
  });

  it('asks who the other parent is with nothing chosen, and replaces both when their couple is picked', async () => {
    const { fetchMock, dialog } = await pickRosa();
    const group = await within(dialog).findByRole('group', { name: 'Who is the other parent?' });
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
    expect(radios.map((r) => r.checked)).toEqual([false, false]);
    expect(submit().disabled).toBe(true);
    expect(screen.queryByTestId('replacement-summary')).toBeNull();

    fireEvent.click(within(group).getByRole('radio', { name: /Walter Hale/ }));
    const summary = await screen.findByTestId('replacement-summary');
    expect([...summary.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Peter Hale becomes a child of Rosa Hale.',
      'The other parent is Walter Hale, in the relationship Rosa Hale and Walter Hale already have.',
      'Unknown mother, Unknown father are removed from the tree.',
    ]);
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    // The unknown mother's page no longer exists, so it goes to Rosa's.
    await screen.findByRole('heading', { name: 'Rosa Hale', level: 1 });
    expect(posted(fetchMock)).toEqual({ personId: 'rosa', unionId: 'u0' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('notice-pill').textContent).toBe(
      'Saved. Rosa Hale took the place of the unknown parent.',
    );
  });

  it('can leave the other parent unknown', async () => {
    const { fetchMock, dialog } = await pickRosa();
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Leave as Unknown father' }));
    const summary = await screen.findByTestId('replacement-summary');
    expect(summary.textContent).toContain(
      'The other parent stays Unknown father. Rosa Hale and Unknown father get a relationship with status Unknown.',
    );
    expect(summary.textContent).toContain('Unknown mother is removed from the tree.');
    fireEvent.click(submit());
    await screen.findByRole('heading', { name: 'Rosa Hale', level: 1 });
    expect(posted(fetchMock)).toEqual({ personId: 'rosa' });
  });

  it('asks nothing when there is no choice, and says what is lost, what moves and what looks wrong', async () => {
    await pickRosa({
      'GET /api/people/um/replacement?personId=rosa': ok({
        ...JOINED,
        choices: [],
        labels: 2,
        relationships: [{ ...JOINED.relationships[0]!, detailsLost: true }],
        warnings: [{ code: 'parent_too_young', childId: 'peter', parentId: 'rosa', yearsDifference: 5 }],
      }),
    });
    const summary = await screen.findByTestId('replacement-summary');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(summary.textContent).toContain('The status and dates recorded with the unknown parent are not kept.');
    expect(summary.textContent).toContain('Custom relationships of the unknown parent move to Rosa Hale.');
    expect(summary.textContent).toMatch(/5/);
    expect(summary.textContent).toContain('This cannot be undone.');
  });

  it('with several relationships to choose from, one has to be chosen: there is no "leave as"', async () => {
    await pickRosa({
      'GET /api/people/um/replacement?personId=rosa': ok(
        previewOf({ removed: [], refusal: { code: 'union_ambiguous' } }),
      ),
    });
    await screen.findByRole('radio', { name: /Walter Hale/ });
    expect(screen.queryByRole('radio', { name: /Leave as/ })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(submit().disabled).toBe(true);
  });

  it('says why someone cannot be the parent, naming the child, and offers no Replace', async () => {
    await pickRosa({
      'GET /api/people/um/replacement?personId=rosa': ok(
        previewOf({ choices: [], removed: [], refusal: { code: 'would_create_cycle', childId: 'peter' } }),
      ),
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Peter Hale: That would make someone their own ancestor.');
    expect(submit().disabled).toBe(true);
  });

  it('keeps the dialog open with the reason when the save is refused', async () => {
    const { dialog } = await pickRosa({
      'POST /api/people/um/replacement': { status: 409, body: { error: 'not_a_placeholder' } },
    });
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Leave as Unknown father' }));
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    expect((await screen.findByRole('alert')).textContent).toBe(
      'This person is not an unknown parent any more, so they cannot be replaced.',
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('where it is offered', () => {
  it('on a child’s profile, beside Add details, and stays there afterwards', async () => {
    const fetchMock = mockApi(
      routes(ADMIN, { 'GET /api/people/um/replacement?personId=rosa': ok({ ...JOINED, choices: [] }) }),
    );
    renderApp('/people/peter');
    await screen.findByRole('heading', { name: 'Peter Hale', level: 1 });
    expect(screen.getAllByRole('button', { name: /this is someone on the tree$/ })).toHaveLength(2);
    click('Unknown mother: this is someone on the tree');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ros' } });
    fireEvent.click(await screen.findByRole('option', { name: /Rosa Hale/ }));
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Peter Hale', level: 1 })).toBeTruthy();
    // The page is asked for again, so the new parents show.
    await waitFor(() =>
      expect(calls(fetchMock).filter((c) => c === 'GET /api/people/peter').length).toBeGreaterThan(1),
    );
  });

  it('in the tree panel, and goes to the real person on the chart', async () => {
    const fetchMock = mockApi(
      routes(ADMIN, { 'GET /api/people/um/replacement?personId=rosa': ok({ ...JOINED, choices: [] }) }),
    );
    renderApp('/tree/peter?sel=um');
    const panel = await screen.findByRole('complementary', { name: 'Selected person' });
    fireEvent.click(await within(panel).findByRole('button', { name: ACTION }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Find them by name' }), { target: { value: 'ros' } });
    fireEvent.click(await screen.findByRole('option', { name: /Rosa Hale/ }));
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    await waitFor(() => {
      const shown = screen.getByRole('complementary', { name: 'Selected person' });
      expect(within(shown).getByRole('heading', { level: 2 }).textContent).toBe('Rosa Hale');
    });
    expect(calls(fetchMock).some((c) => c.startsWith('GET /api/tree/rosa'))).toBe(true);
  });

  it('is not offered to a Member, nor for a real parent', async () => {
    mockApi(routes(MEMBER));
    renderApp('/people/um');
    await screen.findByRole('heading', { name: 'Unknown mother', level: 1 });
    expect(screen.queryByRole('button', { name: ACTION })).toBeNull();
  });
});
