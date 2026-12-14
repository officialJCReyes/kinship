// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The birthday reminders (step 57b; design/kinship-email-templates.md section 2): on the day, one day before, and one week
// before (a short list of everyone whose birthday is in a week). An admin edits the text blocks only: the person cards, the
// button and its address, and the footer with its My settings link are made here. The caller passes only people the receiving
// account may see, who are certainly adults; the templates hold nothing else about them than a name, an age, a date and the
// relationship word.
import type { MailNode } from '../layout.js';
import { initialsOf } from '../render.js';
import type { FieldSpec, TemplateDef } from '../render.js';

export interface BirthdayPerson {
  /** The name as the receiving account likes it. */
  name: string;
  given: string;
  /** What this person is to the receiving account, as in "father"; null with no relationship or no linked person. */
  relationship: string | null;
  age: number;
  /** The birthday with its weekday, in the account's date format: "Friday, Nov 20, 2026". */
  date: string;
  /** Their profile, on PUBLIC_URL. */
  link: string;
}

export interface BirthdayParams {
  tree: string;
  person: BirthdayPerson;
}

export interface BirthdayWeekParams {
  tree: string;
  people: BirthdayPerson[];
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "Your father, Daniel Hale," or just "Daniel Hale". */
const who = (p: BirthdayPerson) => (p.relationship ? `Your ${p.relationship}, ${p.name},` : p.name);

/** "Turns 68 · Father · Friday, Nov 20, 2026" (the digest uses it too). */
export function birthdayCard(p: BirthdayPerson): MailNode {
  const facts = [`Turns ${p.age}`, ...(p.relationship ? [capital(p.relationship)] : []), p.date];
  return { kind: 'card', initials: initialsOf(p.name), title: p.name, detail: facts.join(' · ') };
}

function footer(tree: string, publicUrl: string, when: string) {
  return {
    footer: [
      `Sent by the ${tree} tree on KinShip (${publicUrl}) because you get birthday reminders ${when}.`,
      'Children under 18 are never included.',
    ],
    footerLink: { label: 'Change this, or turn it off, in My settings', url: `${publicUrl}/settings` },
  };
}

const SINGLE = ['name', 'given', 'who', 'age', 'date', 'tree'] as const;
const HEADING = ['name', 'given', 'tree'] as const;

function single(
  id: 'birthday_today' | 'birthday_tomorrow',
  defaults: { subject: string; preview: string; heading: string; body: string },
  when: string,
): TemplateDef<BirthdayParams> {
  const fields: FieldSpec[] = [
    { key: 'subject', kind: 'subject', placeholders: ['name', 'given', 'age', 'tree'], default: defaults.subject },
    { key: 'preview', kind: 'preview', placeholders: SINGLE, default: defaults.preview },
    { key: 'heading', kind: 'heading', placeholders: HEADING, default: defaults.heading },
    { key: 'body', kind: 'text', placeholders: SINGLE, default: defaults.body },
  ];
  return {
    id,
    editable: true,
    fields,
    values: ({ tree, person: p }) => ({
      name: p.name,
      given: p.given,
      who: who(p),
      age: String(p.age),
      date: p.date,
      tree,
    }),
    build({ params, publicUrl, text, paragraphs }) {
      const nodes: MailNode[] = [{ kind: 'heading', text: text('heading') }];
      for (const paragraph of paragraphs('body')) nodes.push({ kind: 'paragraph', text: paragraph });
      nodes.push(birthdayCard(params.person));
      nodes.push({ kind: 'button', label: `Open ${params.person.given}’s profile`, url: params.person.link });
      return { nodes, ...footer(params.tree, publicUrl, when) };
    },
    sample: (publicUrl) => ({
      tree: 'Hale Family',
      person: {
        name: 'Daniel Hale',
        given: 'Daniel',
        relationship: 'father',
        age: 68,
        date: 'Friday, Nov 20, 2026',
        link: `${publicUrl}/people/SAMPLE-not-a-real-person`,
      },
    }),
  };
}

export const birthdayToday = single(
  'birthday_today',
  {
    subject: '{name} turns {age} today',
    preview: 'Today is a good day to call.',
    heading: 'It’s {given}’s birthday today',
    body: '{who} turns {age} today.',
  },
  'on the day',
);

export const birthdayTomorrow = single(
  'birthday_tomorrow',
  {
    subject: '{name} turns {age} tomorrow',
    preview: 'A day to plan a message.',
    heading: '{given}’s birthday is tomorrow',
    body: '{who} turns {age} tomorrow.',
  },
  'one day before',
);

const WEEK = ['birthdays', 'names', 'tree'] as const;

export const birthdayWeek: TemplateDef<BirthdayWeekParams> = {
  id: 'birthday_week',
  editable: true,
  fields: [
    { key: 'subject', kind: 'subject', placeholders: ['birthdays', 'tree'], default: '{birthdays} in one week' },
    { key: 'preview', kind: 'preview', placeholders: WEEK, default: '{names}' },
    { key: 'heading', kind: 'heading', placeholders: ['tree'], default: 'Birthdays in one week' },
    {
      key: 'body',
      kind: 'text',
      placeholders: WEEK,
      default: 'Coming up in the {tree} tree a week from today: {names}.',
    },
  ],
  values: ({ tree, people }) => ({
    tree,
    birthdays: people.length === 1 ? '1 birthday' : `${people.length} birthdays`,
    names: people.map((p) => p.name).join(', '),
  }),
  build({ params, publicUrl, text, paragraphs }) {
    const nodes: MailNode[] = [{ kind: 'heading', text: text('heading') }];
    for (const paragraph of paragraphs('body')) nodes.push({ kind: 'paragraph', text: paragraph });
    for (const person of params.people) nodes.push(birthdayCard(person));
    const only = params.people.length === 1 ? params.people[0] : undefined;
    nodes.push(
      only
        ? { kind: 'button', label: `Open ${only.given}’s profile`, url: only.link }
        : { kind: 'button', label: 'Open KinShip', url: `${publicUrl}/` },
    );
    return { nodes, ...footer(params.tree, publicUrl, 'one week before') };
  },
  sample: (publicUrl) => ({
    tree: 'Hale Family',
    people: [
      {
        name: 'Sofia Hale',
        given: 'Sofia',
        relationship: 'sister',
        age: 37,
        date: 'Monday, Nov 16, 2026',
        link: `${publicUrl}/people/SAMPLE-not-a-real-person`,
      },
      {
        name: 'Daniel Hale',
        given: 'Daniel',
        relationship: 'father',
        age: 68,
        date: 'Monday, Nov 16, 2026',
        link: `${publicUrl}/people/SAMPLE-not-a-real-person`,
      },
    ],
  }),
};
