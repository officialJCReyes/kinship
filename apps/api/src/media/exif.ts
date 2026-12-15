// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What KinShip reads from a picture's EXIF before it is dropped (ADR 0034, ADR 0047): the calendar date it was taken, and the GPS
// position. Neither is saved by the upload: both are offered to the uploader, who decides. Everything else (camera, software,
// thumbnail, altitude, direction, GPS time) is never read, and the stored and served files carry no metadata at all.
//
// Reads the TIFF structure inside the EXIF block with every offset checked against the buffer, and gives up quietly (null) on
// anything unexpected. DateTimeOriginal (0x9003) wins; CreateDate (0x9004, "DateTimeDigitized") is the fallback. The time of day and the
// time zone are not kept, only YYYY-MM-DD, and only when it is a real date.
import { isValidPartialDate } from '../people/dates.js';
import { roundCoordinate, validLocation } from '@kinship/shared';
import type { LatLng } from '@kinship/shared';

const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_DATE_ORIGINAL = 0x9003;
const TAG_CREATE_DATE = 0x9004;
const TAG_GPS_LATITUDE_REF = 0x0001;
const TAG_GPS_LATITUDE = 0x0002;
const TAG_GPS_LONGITUDE_REF = 0x0003;
const TAG_GPS_LONGITUDE = 0x0004;
const ASCII = 2;
const RATIONAL = 5;
/** More entries than any real directory has: a damaged or hostile file stops here. */
const MAX_ENTRIES = 512;
/** Decimal places of a position read from a picture: about 0.1 m, more than any phone means. */
export const EXIF_LOCATION_PLACES = 6;

/** "2019:07:04 10:11:12" to "2019-07-04", or null when it is empty, zeroed or not a real date. */
export function dateOfExifText(text: string): string | null {
  const m = /^\s*(\d{4}):(\d{2}):(\d{2})(?:[ T]|$)/.exec(text);
  if (!m) return null;
  const value = `${m[1]}-${m[2]}-${m[3]}`;
  return isValidPartialDate(value) ? value : null;
}

interface Entry {
  type: number;
  count: number;
  /** Where the 4-byte value field is (the value itself when it fits, else its offset). */
  at: number;
}

interface Tiff {
  /** The entries of one directory: tag -> where its value is and how many bytes. */
  entries(ifd: number | null): Map<number, Entry>;
  /** The directory that the entry points at, or null. */
  pointer(entry: Entry | undefined): number | null;
  /** An ASCII value of `min` to `max` characters (the count includes the final null), or null. */
  text(entry: Entry | undefined, min: number, max: number): string | null;
  /** `count` unsigned rationals as numbers; null when any is missing or has a zero denominator. */
  rationals(entry: Entry | undefined, count: number): number[] | null;
  /** The first directory (IFD0). */
  ifd0: number | null;
}

/** The EXIF block as sharp gives it (the TIFF data, usually after "Exif\0\0"), or null when it is not TIFF data. */
function readTiff(exif: Buffer | undefined): Tiff | null {
  if (!exif || exif.length < 14) return null;
  const start = exif.subarray(0, 6).toString('latin1') === 'Exif\0\0' ? 6 : 0;
  const tiff = exif.subarray(start);
  const order = tiff.subarray(0, 2).toString('latin1');
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  const u16 = (at: number): number | null =>
    at >= 0 && at + 2 <= tiff.length ? (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)) : null;
  const u32 = (at: number): number | null =>
    at >= 0 && at + 4 <= tiff.length ? (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at)) : null;
  if (u16(2) !== 42) return null;

  return {
    ifd0: u32(4),
    entries(ifd) {
      const found = new Map<number, Entry>();
      if (ifd === null) return found;
      const n = u16(ifd);
      if (n === null || n > MAX_ENTRIES) return found;
      for (let i = 0; i < n; i++) {
        const at = ifd + 2 + i * 12;
        const tag = u16(at);
        const type = u16(at + 2);
        const count = u32(at + 4);
        if (tag === null || type === null || count === null) break;
        found.set(tag, { type, count, at: at + 8 });
      }
      return found;
    },
    pointer(entry) {
      return entry ? u32(entry.at) : null;
    },
    text(entry, min, max) {
      if (!entry || entry.type !== ASCII || entry.count < min || entry.count > max) return null;
      const from = entry.count <= 4 ? entry.at : u32(entry.at);
      if (from === null || from + entry.count > tiff.length) return null;
      return tiff
        .subarray(from, from + entry.count)
        .toString('latin1')
        .replace(/\0.*$/s, '');
    },
    rationals(entry, count) {
      if (!entry || entry.type !== RATIONAL || entry.count !== count) return null;
      // Eight bytes each: never inside the entry itself.
      const from = u32(entry.at);
      if (from === null || from + count * 8 > tiff.length) return null;
      const values: number[] = [];
      for (let i = 0; i < count; i++) {
        const numerator = u32(from + i * 8);
        const denominator = u32(from + i * 8 + 4);
        if (numerator === null || denominator === null || denominator === 0) return null;
        values.push(numerator / denominator);
      }
      return values;
    },
  };
}

export function exifTakenOn(exif: Buffer | undefined): string | null {
  const tiff = readTiff(exif);
  if (!tiff) return null;
  const ifd0 = tiff.entries(tiff.ifd0);
  const exifIfd = tiff.entries(tiff.pointer(ifd0.get(TAG_EXIF_IFD)));
  for (const tag of [TAG_DATE_ORIGINAL, TAG_CREATE_DATE]) {
    const date = dateOfExifText(tiff.text(exifIfd.get(tag), 10, 64) ?? '');
    if (date) return date;
  }
  return null;
}

/** Degrees, minutes and seconds to signed degrees, or null when a part is out of its range. */
function degreesOf(
  dms: number[] | null,
  ref: string | null,
  positive: string,
  negative: string,
  max: number,
): number | null {
  if (!dms || (ref !== positive && ref !== negative)) return null;
  const [degrees, minutes, seconds] = dms as [number, number, number];
  if (!Number.isFinite(degrees) || degrees > max || minutes >= 60 || seconds >= 60) return null;
  const value = degrees + minutes / 60 + seconds / 3600;
  if (!Number.isFinite(value) || value > max) return null;
  return ref === negative ? -value : value;
}

/**
 * The GPS position in the EXIF (GPSLatitude and GPSLongitude with their N/S and E/W references), in signed degrees to 6 decimals,
 * or null: no GPS directory, a missing or damaged part, a value out of range, or exactly 0,0 (what a camera with no fix often
 * writes). Never throws.
 */
export function exifLocation(exif: Buffer | undefined): LatLng | null {
  const tiff = readTiff(exif);
  if (!tiff) return null;
  const ifd0 = tiff.entries(tiff.ifd0);
  const gps = tiff.entries(tiff.pointer(ifd0.get(TAG_GPS_IFD)));
  if (gps.size === 0) return null;
  const latitude = degreesOf(
    tiff.rationals(gps.get(TAG_GPS_LATITUDE), 3),
    tiff.text(gps.get(TAG_GPS_LATITUDE_REF), 2, 2),
    'N',
    'S',
    90,
  );
  const longitude = degreesOf(
    tiff.rationals(gps.get(TAG_GPS_LONGITUDE), 3),
    tiff.text(gps.get(TAG_GPS_LONGITUDE_REF), 2, 2),
    'E',
    'W',
    180,
  );
  if (latitude === null || longitude === null) return null;
  const location = {
    latitude: roundCoordinate(latitude, EXIF_LOCATION_PLACES),
    longitude: roundCoordinate(longitude, EXIF_LOCATION_PLACES),
  };
  return validLocation(location) ? location : null;
}
