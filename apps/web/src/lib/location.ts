// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A photo's location as text (ADR 0047): reading what someone typed or pasted, and showing a position. Pure. The API rounds and
// checks again; what is shown before saving uses the same rounding, so it is what will be stored.
import { EXACT_LOCATION_PLACES, ROUNDED_LOCATION_PLACES, roundCoordinate, validLocation } from '@kinship/shared';
import type { LatLng } from '@kinship/shared';

/** A signed decimal number of degrees as typed; null when it is anything else. A typographic minus counts as a minus. */
function degreesOf(text: string): number | null {
  const typed = text.trim().replace(/[−–]/g, '-');
  return /^[+-]?(\d{1,3}(\.\d*)?|\.\d+)$/.test(typed) ? Number(typed) : null;
}

/** The position in two typed fields, or null when it is not a real one. */
export function locationOfText(latitude: string, longitude: string): LatLng | null {
  const lat = degreesOf(latitude);
  const lng = degreesOf(longitude);
  if (lat === null || lng === null) return null;
  const location = { latitude: lat, longitude: lng };
  return validLocation(location) ? location : null;
}

/** "40.446111, -79.982222", the way map apps copy a place, as two texts; null when it is not a pair. */
export function splitPair(text: string): [string, string] | null {
  const parts = text.split(',').map((part) => part.trim());
  return parts.length === 2 && parts.every((part) => degreesOf(part) !== null) ? [parts[0]!, parts[1]!] : null;
}

/** "40.45, -79.98", or with up to 6 decimals when exact: the position as it is (or would be) stored. */
export function locationText(location: LatLng, exact: boolean): string {
  const show = (value: number) =>
    exact
      ? String(Number(roundCoordinate(value, EXACT_LOCATION_PLACES).toFixed(EXACT_LOCATION_PLACES)))
      : roundCoordinate(value, ROUNDED_LOCATION_PLACES).toFixed(ROUNDED_LOCATION_PLACES);
  return `${show(location.latitude)}, ${show(location.longitude)}`;
}
