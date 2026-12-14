// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The weekly digest (step 57c; design/kinship-email-templates.md section 4, ADR 0045). Sent on Sunday from 18:00 in the
// notification time zone to the accounts that turned it on: the birthdays from that Sunday to Saturday, the people shown in
// photos uploaded since the previous Sunday 18:00, and the people added to the tree in that time. A "quiet week" has birthdays
// and nothing new; a week with nothing at all is never sent (the job decides that).
//
// An admin edits the subjects, the preview, the headings and the openings. The section titles, the cards, the "and N more"
// lines, the button and the footer with its My settings link are made here. The caller passes only people the receiving
// account may see who are dead or certainly adults; the cards hold a name, a relationship word, an age, a day and a count,
// never who added anything, and nothing about health or DNA.
import { DIGEST_SECTION_MAX } from '@kinship/shared';
import type { MailNode } from '../layout.js';
import { initialsOf } from '../render.js';
import type { TemplateDef } from '../render.js';
import { birthdayCard } from './birthday.js';
import type { BirthdayPerson } from './birthday.js';

export interface DigestPhotoPerson {
  name: string;
  /** How many of the week's new photos show this person. */
  photos: number;
}

export interface DigestNewPerson {
  name: string;
  /** What this person is to the receiving account, as in "cousin"; null with no relationship or no linked person. */
  relationship: string | null;
  /** The day they were added, with its weekday: "Wednesday, Dec 9, 2026". */
  added: string;
}

export interface WeeklyDigestParams {
  tree: string;
  /** The Sunday and the Saturday of the week of birthdays, in the account's date format. */
  from: string;
  to: string;
  birthdays: BirthdayPerson[];
  photos: DigestPhotoPerson[];
  /** How many new photos show at least one of `photos` (a photo of two of them counts once). */
  photoTotal: number;
  people: DigestNewPerson[];
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A week with birthdays and nothing new. */
export const isQuiet = (p: WeeklyDigestParams) => p.photos.length === 0 && p.people.length === 0;

/** "2 birthdays, 3 new photos and 1 new person". */
export function digestSummary(p: WeeklyDigestParams): string {
  const parts: string[] = [];
  if (p.birthdays.length > 0) parts.push(count(p.birthdays.length, 'birthday', 'birthdays'));
  if (p.photoTotal > 0) parts.push(count(p.photoTotal, 'new photo', 'new photos'));
  if (p.people.length > 0) parts.push(count(p.people.length, 'new person', 'new people'));
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** The first DIGEST_SECTION_MAX cards, then "And N more." */
function capped<T>(items: T[], card: (item: T) => MailNode): MailNode[] {
  const nodes = items.slice(0, DIGEST_SECTION_MAX).map(card);
  const rest = items.length - DIGEST_SECTION_MAX;
  if (rest > 0) nodes.push({ kind: 'small', text: `And ${rest} more.` });
  return nodes;
}

const PLACEHOLDERS = ['tree', 'from', 'to', 'summary'] as const;

export const weeklyDigest: TemplateDef<WeeklyDigestParams> = {
  id: 'weekly_digest',
  editable: true,
  fields: [
    { key: 'subject', kind: 'subject', placeholders: PLACEHOLDERS, default: 'This week in the {tree} tree' },
    { key: 'quiet_subject', kind: 'subject', placeholders: PLACEHOLDERS, default: 'A quiet week in the {tree} tree' },
    { key: 'preview', kind: 'preview', placeholders: PLACEHOLDERS, default: '{summary}.' },
    { key: 'heading', kind: 'heading', placeholders: ['tree'], default: 'This week in the {tree} tree' },
    { key: 'quiet_heading', kind: 'heading', placeholders: ['tree'], default: 'A quiet week in the {tree} tree' },
    {
      key: 'intro',
      kind: 'text',
      placeholders: PLACEHOLDERS,
      default: 'Here is what was added to the tree this past week, and who has a birthday from {from} to {to}.',
    },
    {
      key: 'quiet_intro',
      kind: 'text',
      placeholders: PLACEHOLDERS,
      default: 'Nothing new was added to the tree this week. Here is who has a birthday from {from} to {to}.',
    },
  ],
  subjectKey: (params) => (isQuiet(params) ? 'quiet_subject' : 'subject'),
  values: (params) => ({ tree: params.tree, from: params.from, to: params.to, summary: digestSummary(params) }),
  build({ params, publicUrl, text, paragraphs }) {
    const quiet = isQuiet(params);
    const nodes: MailNode[] = [{ kind: 'heading', text: text(quiet ? 'quiet_heading' : 'heading') }];
    for (const paragraph of paragraphs(quiet ? 'quiet_intro' : 'intro'))
      nodes.push({ kind: 'paragraph', text: paragraph });
    nodes.push({ kind: 'section', text: 'Birthdays this week' });
    if (params.birthdays.length === 0) nodes.push({ kind: 'small', text: 'No birthdays this week.' });
    nodes.push(...capped(params.birthdays, birthdayCard));
    if (params.photos.length > 0) {
      nodes.push({ kind: 'section', text: 'New photos' });
      nodes.push(
        ...capped(params.photos, (p) => ({
          kind: 'card',
          initials: initialsOf(p.name),
          title: p.name,
          detail: count(p.photos, 'new photo', 'new photos'),
        })),
      );
    }
    if (params.people.length > 0) {
      nodes.push({ kind: 'section', text: 'New on the tree' });
      nodes.push(
        ...capped(params.people, (p) => ({
          kind: 'card',
          initials: initialsOf(p.name),
          title: p.name,
          detail: [...(p.relationship ? [capital(p.relationship)] : []), `Added ${p.added}`].join(' · '),
        })),
      );
    }
    nodes.push({ kind: 'button', label: 'Open KinShip', url: `${publicUrl}/` });
    return {
      nodes,
      footer: [
        `Sent by the ${params.tree} tree on KinShip (${publicUrl}) because the weekly digest is on for you. It is off unless chosen.`,
        'Children under 18 are never included.',
      ],
      footerLink: { label: 'Change this, or turn it off, in My settings', url: `${publicUrl}/settings` },
    };
  },
  sample: (publicUrl) => ({
    tree: 'Hale Family',
    from: 'Nov 15, 2026',
    to: 'Nov 21, 2026',
    birthdays: [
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
        date: 'Friday, Nov 20, 2026',
        link: `${publicUrl}/people/SAMPLE-not-a-real-person`,
      },
    ],
    photos: [
      { name: 'Walter Hale', photos: 2 },
      { name: 'Elise Hale', photos: 1 },
    ],
    photoTotal: 2,
    people: [{ name: 'Naomi Brooks', relationship: 'cousin', added: 'Wednesday, Nov 11, 2026' }],
  }),
};
