// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A photo's location as text (step 59b, ADR 0047): what may be typed or pasted, and how a position is shown.
import { describe, expect, it } from 'vitest';
import { locationOfText, locationText, splitPair } from '../src/lib/location.js';

describe('locationOfText', () => {
  it('reads signed decimal degrees, with a typographic minus too', () => {
    expect(locationOfText('40.45', '-79.98')).toEqual({ latitude: 40.45, longitude: -79.98 });
    expect(locationOfText(' +40 ', '−79.98')).toEqual({ latitude: 40, longitude: -79.98 });
    expect(locationOfText('-.5', '0')).toEqual({ latitude: -0.5, longitude: 0 });
  });

  it('refuses anything else: empty, words, degrees and minutes, exponents, off the map, 0,0', () => {
    for (const [lat, lng] of [
      ['', ''],
      ['40', ''],
      ['north', '10'],
      ['40°26′', '10'],
      ['4e1', '10'],
      ['40,5', '10'],
      ['91', '10'],
      ['10', '-181'],
      ['0', '0.0'],
    ] as const)
      expect(locationOfText(lat, lng), `${lat} | ${lng}`).toBeNull();
  });
});

describe('splitPair', () => {
  it('splits a pair copied from a map, and nothing else', () => {
    expect(splitPair('40.446111, -79.982222')).toEqual(['40.446111', '-79.982222']);
    for (const text of ['40.446111', '40.4,', '40.4, here', '1, 2, 3']) expect(splitPair(text), text).toBeNull();
  });
});

describe('locationText', () => {
  it('shows what is stored: 2 decimals, or up to 6 when exact', () => {
    const place = { latitude: 40.446111, longitude: -79.982222 };
    expect(locationText(place, false)).toBe('40.45, -79.98');
    expect(locationText(place, true)).toBe('40.446111, -79.982222');
    expect(locationText({ latitude: 51.5, longitude: -0.1 }, false)).toBe('51.50, -0.10');
    expect(locationText({ latitude: 51.5, longitude: 0.000001 }, true)).toBe('51.5, 0.000001');
  });
});
