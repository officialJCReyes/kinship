// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pure rules of a photo's location (step 59a, ADR 0047, in the shared package): rounding, what counts as a place, and who in a
// photo allows one.
import { locationAllowedFor, roundCoordinate, validLocation } from '@kinship/shared';
import { describe, expect, it } from 'vitest';
import { storedPosition } from '../src/media/locations.js';

describe('roundCoordinate', () => {
  it('rounds half away from zero in decimal, as Postgres rounds a numeric', () => {
    expect(roundCoordinate(1.005, 2)).toBe(1.01);
    expect(roundCoordinate(-1.005, 2)).toBe(-1.01);
    expect(roundCoordinate(51.505, 2)).toBe(51.51);
    expect(roundCoordinate(-0.125, 2)).toBe(-0.13);
    expect(roundCoordinate(40.446111, 2)).toBe(40.45);
    expect(roundCoordinate(-79.982222, 2)).toBe(-79.98);
    expect(roundCoordinate(2.0000005, 6)).toBe(2.000001);
  });
  it('handles tiny numbers and never gives -0', () => {
    expect(Object.is(roundCoordinate(-0.001, 2), 0)).toBe(true);
    expect(roundCoordinate(1e-7, 6)).toBe(0);
    expect(roundCoordinate(-4e-7, 6)).toBe(0);
    expect(roundCoordinate(9e-7, 6)).toBe(0.000001);
  });
});

describe('storedPosition', () => {
  it('keeps 2 decimals, or 6 when exact', () => {
    const place = { latitude: 40.4461114, longitude: -79.9822226 };
    expect(storedPosition(place, false)).toEqual({ latitude: 40.45, longitude: -79.98 });
    expect(storedPosition(place, true)).toEqual({ latitude: 40.446111, longitude: -79.982223 });
  });
});

describe('validLocation', () => {
  it('takes real places only', () => {
    expect(validLocation({ latitude: 90, longitude: -180 })).toBe(true);
    expect(validLocation({ latitude: 0, longitude: 0.01 })).toBe(true);
    for (const bad of [
      { latitude: 0, longitude: 0 },
      { latitude: 90.0001, longitude: 0 },
      { latitude: 0, longitude: 180.0001 },
      { latitude: Number.NaN, longitude: 1 },
      { latitude: 1, longitude: Number.POSITIVE_INFINITY },
    ])
      expect(validLocation(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe('locationAllowedFor', () => {
  const TODAY = '2026-12-14';
  const born = (value: string, precision: 'exactly' | 'about' | 'before' | 'after' = 'exactly') => ({
    birth: { value, precision },
    death: null,
    deceased: false,
  });
  it('allows the dead, and the living who are certainly 18', () => {
    expect(locationAllowedFor({ birth: null, death: null, deceased: true }, TODAY)).toBe(true);
    expect(
      locationAllowedFor(
        { birth: born('2020').birth, death: { value: '2021', precision: 'exactly' }, deceased: false },
        TODAY,
      ),
    ).toBe(true);
    expect(locationAllowedFor(born('2008-12-14'), TODAY)).toBe(true);
    expect(locationAllowedFor(born('1986'), TODAY)).toBe(true);
  });
  it('refuses the living who may be under 18: no birth date, a year that may be too recent, "after", a child', () => {
    expect(locationAllowedFor({ birth: null, death: null, deceased: false }, TODAY)).toBe(false);
    expect(locationAllowedFor(born('2008-12-15'), TODAY)).toBe(false);
    // A bare year counts the youngest they could be: 2008 is not certainly 18 until 2027.
    expect(locationAllowedFor(born('2008'), TODAY)).toBe(false);
    expect(locationAllowedFor(born('1990', 'after'), TODAY)).toBe(false);
    expect(locationAllowedFor(born('2017'), TODAY)).toBe(false);
  });
});
