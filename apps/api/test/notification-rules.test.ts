// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Whose birthday or remembrance day a reminder may mention (step 57b, ADR 0045). The rules are in packages/shared and are the
// one copy of the ADR 0040 age rule ("the youngest the person could be"), which the web's research links use too. The database
// function notification_can_see_person decides only what an account may see; it holds no age rule (migration-0033.test.ts).
import { describe, expect, it } from 'vitest';
import {
  anniversaryIn,
  birthdayMentionable,
  certainlyAdult,
  effectiveNotifications,
  monthDaysKeptOn,
  remembranceMentionable,
} from '@kinship/shared';
import type { AnniversaryFacts, NotificationChoices, NotificationDefaults, PartialDate } from '@kinship/shared';

const TODAY = '2026-12-02';
const NOW: PartialDate = { value: TODAY, precision: 'exactly' };

const born = (
  value: string | null,
  precision: PartialDate['precision'] = 'exactly',
  extra: Partial<AnniversaryFacts> = {},
): AnniversaryFacts => ({ birth: value ? { value, precision } : null, death: null, deceased: false, ...extra });

const died = (value: string | null, precision: PartialDate['precision'] = 'exactly'): AnniversaryFacts => ({
  birth: null,
  death: value ? { value, precision } : null,
  deceased: true,
});

describe('who a birthday reminder may mention', () => {
  it.each([
    ['no birth year', born(null), false],
    ['exactly 18 today', born('2008-12-02'), true],
    ['turns 18 tomorrow, mentioned today', born('2008-12-03'), false],
    ['an adult', born('1986-12-02'), true],
    ['month and year only, youngest under 18', born('2008-12'), false],
    ['year only, youngest under 18', born('2008'), false],
    ['year only, surely an adult, but no day to remind of', born('1970'), false],
    ['month and year only, surely an adult, but no day', born('1970-12'), false],
    ['an approximate date', born('1970-12-02', 'about'), false],
    ['a "before" date', born('1970-12-02', 'before'), false],
    ['an "after" date', born('1970-12-02', 'after'), false],
    ['marked deceased', born('1970-12-02', 'exactly', { deceased: true }), false],
    [
      'a death date and no flag',
      born('1970-12-02', 'exactly', { death: { value: '2001', precision: 'exactly' } }),
      false,
    ],
  ])('%s', (_name, facts, expected) => {
    const occurrence = facts.birth && facts.birth.value.endsWith('12-03') ? '2026-12-03' : TODAY;
    expect(birthdayMentionable(facts, occurrence, TODAY)).toBe(expected);
  });

  it('counts the age on the day the reminder is made, not on the birthday', () => {
    // Turns 18 tomorrow: not a "one day before" reminder today, but "on the day" tomorrow.
    expect(birthdayMentionable(born('2008-12-03'), '2026-12-03', TODAY)).toBe(false);
    expect(birthdayMentionable(born('2008-12-03'), '2026-12-03', '2026-12-03')).toBe(true);
  });

  it('is the ADR 0040 rule: the youngest the person could be', () => {
    expect(certainlyAdult(undefined, NOW)).toBe(false);
    expect(certainlyAdult({ value: '2008-12-02' }, NOW)).toBe(true);
    expect(certainlyAdult({ value: '2008-12-03' }, NOW)).toBe(false);
    expect(certainlyAdult({ value: '2008-12' }, NOW)).toBe(false);
    expect(certainlyAdult({ value: '2008' }, NOW)).toBe(false);
    expect(certainlyAdult({ value: '2007' }, NOW)).toBe(true);
    expect(certainlyAdult({ value: '2008-01-01', precision: 'about' }, NOW)).toBe(false);
    expect(certainlyAdult({ value: '1900', precision: 'after' }, NOW)).toBe(false);
  });

  it('keeps 29 February on 1 March when the year has no 29th', () => {
    expect(anniversaryIn('1992-02-29', 2027)).toBe('2027-03-01');
    expect(anniversaryIn('1992-02-29', 2028)).toBe('2028-02-29');
    expect(monthDaysKeptOn('2027-03-01')).toEqual(['03-01', '02-29']);
    expect(monthDaysKeptOn('2028-03-01')).toEqual(['03-01']);
    expect(monthDaysKeptOn('2027-02-28')).toEqual(['02-28']);
    expect(monthDaysKeptOn('2100-03-01')).toEqual(['03-01', '02-29']);
    expect(monthDaysKeptOn('2000-03-01')).toEqual(['03-01']);
  });
});

describe('whose remembrance day a reminder may mention', () => {
  it.each([
    ['a full death date, years ago', died('1999-12-02'), true],
    ['year only', died('1999'), false],
    ['month and year only', died('1999-12'), false],
    ['approximate', died('1999-12-02', 'about'), false],
    ['no death date', died(null), false],
    ['the day of the death itself', died('2026-12-02'), false],
    ['a living person', born('1970-12-02'), false],
  ])('%s', (_name, facts, expected) => {
    expect(remembranceMentionable(facts, TODAY)).toBe(expected);
  });

  it('includes a deceased person whatever their age or birth year (ADR 0040)', () => {
    const child: AnniversaryFacts = {
      birth: { value: '2012-01-01', precision: 'exactly' },
      death: { value: '2019-12-02', precision: 'exactly' },
      deceased: true,
    };
    expect(remembranceMentionable(child, TODAY)).toBe(true);
    expect(remembranceMentionable({ ...child, birth: null }, TODAY)).toBe(true);
  });
});

describe('an account’s own choices over the install defaults', () => {
  const defaults: NotificationDefaults = {
    birthdayLead: 'day',
    birthdayInApp: true,
    birthdayEmail: false,
    remembranceInApp: false,
    remembranceEmail: false,
    digest: false,
  };
  const none: NotificationChoices = {
    birthdayLead: null,
    birthdayInApp: null,
    birthdayEmail: null,
    remembranceInApp: null,
    remembranceEmail: null,
    digest: null,
  };

  it('follows the default where nothing is chosen, and keeps every choice, false and "none" included', () => {
    expect(effectiveNotifications(none, defaults)).toEqual(defaults);
    expect(
      effectiveNotifications({ ...none, birthdayLead: 'none', birthdayInApp: false, birthdayEmail: true }, defaults),
    ).toEqual({ ...defaults, birthdayLead: 'none', birthdayInApp: false, birthdayEmail: true });
  });
});
