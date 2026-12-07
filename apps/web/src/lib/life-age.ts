// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The age rule lives in the shared package (step 57b): the api's notification job uses the same one.
export { ADULT_AGE, ageBetween, ageNow, certainlyAdult, localToday, MAX_AGE } from '@kinship/shared';
export type { LifeAge } from '@kinship/shared';
