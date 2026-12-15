// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Photos (ADR 0033, ADR 0034): what the API sends and accepts, and the limits both sides know.

import { certainlyAdult } from './life-age.js';
import type { PartialDate } from './people.js';
import type { RelPerson } from './relationship.js';

/** What an upload may be. Decided by the file's first bytes, never by its name or the content type the browser sends. */
export const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type PhotoMime = (typeof PHOTO_MIME_TYPES)[number];

/** The limits. The file input says the same in its `accept`; the API enforces all of them. */
export const PHOTO_LIMITS = {
  /** Bytes of the picture itself. */
  maxBytes: 10 * 1024 * 1024,
  /** Width times height. A bigger picture is refused before it is decoded. */
  maxPixels: 50_000_000,
  /** The long side of the stored full-size variant. */
  fullPx: 2400,
  /** The side of the square avatar variant. */
  avatarPx: 192,
  /** The smallest square a crop may be, in pixels of the full-size variant (a face in a group photo; at most 2x enlarged). */
  cropMinPx: 96,
} as const;

/** One photo, as the API shows it. */
export interface MediaInfo {
  id: string;
  mime: PhotoMime;
  /** Pixels of the stored full-size variant. */
  width: number;
  height: number;
  /** The date taken as typed: YYYY, YYYY-MM or YYYY-MM-DD, or null. */
  takenOn: string | null;
  createdAt: string;
  /** The account that uploaded it; null after that account was deleted. */
  uploadedBy: string | null;
  /** The people it shows. */
  people: string[];
  /**
   * What the signed-in account may do with it. `location`: see and remove its location (the uploader and admins, ADR 0047); the
   * location itself is never in a photo's info or a list, only in GET /api/media/:id/location.
   */
  permissions: { edit: boolean; delete: boolean; location: boolean };
}

/**
 * A person's crop of their profile photo (step 58b, ADR 0046): the square, in pixels of the photo's full-size variant
 * (`width` x `height`), that makes their round picture. GET /api/people/:id/avatar-crop answers it; PUT saves it; DELETE goes back
 * to the automatic crop.
 */
export interface AvatarCrop {
  /** The profile photo the square is of. */
  mediaId: string;
  x: number;
  y: number;
  size: number;
  /** Pixels of the photo's full-size variant: the square fits inside. */
  width: number;
  height: number;
  /**
   * True when nothing was saved: the square is the automatic one, worked out from the photo the way its own avatar was made at
   * upload, and the picture shown is the photo's own avatar.
   */
  automatic: boolean;
  /** The saved crop's picture (GET /api/avatars/:avatarId), or null when automatic. */
  avatarId: string | null;
}

/** PUT /api/people/:id/avatar-crop. `mediaId` must still be the person's profile photo (409 `photo_changed` when it is not). */
export interface AvatarCropRequest {
  mediaId: string;
  x: number;
  y: number;
  size: number;
}

/** The smallest crop allowed in a photo of this size: cropMinPx, or the photo's short side when that is smaller. */
export const minCropSize = (width: number, height: number): number =>
  Math.max(1, Math.min(PHOTO_LIMITS.cropMinPx, width, height));

/** POST /api/media/:id/people: tag this person in the photo. Answers the photo (201 when the tag is new, 200 when it was there). */
export interface MediaTagRequest {
  personId: string;
}

/** One photo in the family-wide list: the photo, and the people it shows (names, for display). */
export interface MediaListItem extends MediaInfo {
  shows: RelPerson[];
}

/** GET /api/media: newest first, MEDIA_PAGE_SIZE at a time. `person` limits it to the photos that show one person. */
export interface MediaPage {
  items: MediaListItem[];
  nextCursor: string | null;
}

/** Photos per page of GET /api/media. */
export const MEDIA_PAGE_SIZE = 60;

/**
 * POST /api/people/:id/photos: the photo, and what its EXIF says (suggestions, not saved): the date it was taken, and where (to 6
 * decimals). `suggestedLocation` is null when the picture had none, and also when the person it is uploaded to may be under 18;
 * `locationWithheld` is true only in that second case, so the form can say why.
 */
export interface PhotoUploadResponse {
  photo: MediaInfo;
  suggestedTakenOn: string | null;
  suggestedLocation: LatLng | null;
  locationWithheld: boolean;
}

// ---- Location (step 59, ADR 0047) ------------------------------------------------------------------------------------------
//
// A photo's location is kept only when its uploader says so: from the picture's EXIF at upload, or typed in later (a scanned
// photo has none). It is rounded to ROUNDED_LOCATION_PLACES (about 1 km) unless the uploader asks for the exact place. Only the
// uploader and admins see it. It is never kept, offered or shown for a photo of a living person who may be under 18.

/** A position in signed degrees: north and east are positive. */
export interface LatLng {
  latitude: number;
  longitude: number;
}

/** A photo's stored location. `exact` false: rounded to ROUNDED_LOCATION_PLACES. */
export interface PhotoLocation extends LatLng {
  exact: boolean;
}

/** Decimal places kept when the place is not exact: about 1.1 km of latitude. */
export const ROUNDED_LOCATION_PLACES = 2;
/** Decimal places kept when it is: about 0.1 m, more than any phone means. */
export const EXACT_LOCATION_PLACES = 6;

/** PUT /api/media/:id/location. The API rounds to ROUNDED_LOCATION_PLACES unless `exact`. */
export interface PhotoLocationRequest extends LatLng {
  exact: boolean;
}

/**
 * GET and PUT /api/media/:id/location. `allowed` false: the photo shows a living person who may be under 18, so it can have no
 * location (one that is stored is hidden) and the viewer offers none. `location` null: none kept, or not allowed.
 */
export interface PhotoLocationResponse {
  location: PhotoLocation | null;
  allowed: boolean;
}

/**
 * `value` rounded to `places` decimals, half away from zero (as Postgres rounds a numeric). Goes through the decimal text of the
 * number, so 1.005 to 2 places is 1.01, not the 1.00 that multiplying by 100 in binary floating point gives.
 */
export function roundCoordinate(value: number, places: number): number {
  const sign = value < 0 ? -1 : 1;
  const text = String(Math.abs(value));
  // A very small number prints as "1e-7": shifting it in binary is exact enough, it rounds to 0 anyway.
  const shifted = Math.round(text.includes('e') ? Math.abs(value) * 10 ** places : Number(`${text}e${places}`));
  const rounded = Number(`${shifted}e-${places}`);
  return rounded === 0 ? 0 : sign * rounded;
}

/** A real position: finite, latitude -90 to 90, longitude -180 to 180, and not exactly 0,0 (a camera with no fix). */
export function validLocation(location: LatLng): boolean {
  const { latitude, longitude } = location;
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180 &&
    !(latitude === 0 && longitude === 0)
  );
}

/** What decides whether a person allows a location on a photo they are in. */
export interface LocationFacts {
  birth: PartialDate | null;
  death: PartialDate | null;
  deceased: boolean;
}

/**
 * Whether a photo that shows this person may have a location (ADR 0047): the dead always; the living only when certainly 18 or
 * over on `today` (the youngest they could be counts, and no birth date means possibly a child).
 */
export function locationAllowedFor(person: LocationFacts, today: string): boolean {
  if (person.deceased || person.death) return true;
  return certainlyAdult(person.birth, { value: today, precision: 'exactly' });
}

/** GET /api/people/:id/photos */
export interface PersonPhotos {
  items: MediaInfo[];
}

/** PATCH /api/media/:id */
export interface MediaPatch {
  takenOn: string | null;
}

/** Error codes for photos. Every one has an `error.<code>` message. */
export const MEDIA_ERROR_CODES = [
  /** No key, no folder, or a key that does not match: photos cannot be stored or shown right now (503). */
  'files_unavailable',
  'photo_not_found',
  /** The file is not a JPEG, PNG or WebP (415). */
  'unsupported_image',
  /** The file is damaged or cannot be read as a picture (400). */
  'invalid_image',
  /** More than 10 MB (413). */
  'image_too_large',
  /** More than 50 megapixels (413). */
  'image_too_many_pixels',
  /** The photo is not linked to this person, so it cannot be their profile photo (409). */
  'photo_not_linked',
  /** A crop that is not a whole-pixel square inside the photo, or smaller than the smallest allowed (400). */
  'invalid_crop',
  /** The crop is of a photo that is no longer the person's profile photo (409): someone changed it meanwhile. */
  'photo_changed',
  /** Not a real position: out of range, not a number, or exactly 0,0 (400). */
  'invalid_location',
  /** The photo shows a living person who may be under 18, so it cannot have a location (409). */
  'location_not_allowed',
] as const;
export type MediaErrorCode = (typeof MEDIA_ERROR_CODES)[number];

export const MEDIA_ROUTES = [
  { method: 'GET', path: '/api/media', access: 'signed-in' },
  { method: 'GET', path: '/api/people/:id/photos', access: 'signed-in' },
  { method: 'POST', path: '/api/people/:id/photos', access: 'edit-person' },
  { method: 'DELETE', path: '/api/people/:id/photos/:mediaId', access: 'edit-person' },
  /** Tag a person in any family photo (step 58a): the rule is that person's, whoever uploaded the photo. */
  { method: 'POST', path: '/api/media/:id/people', access: 'edit-person' },
  { method: 'PATCH', path: '/api/media/:id', access: 'uploader-or-edit-person' },
  { method: 'DELETE', path: '/api/media/:id', access: 'admin-or-uploader' },
  /** :variant is `avatar` (192 px square) or `full` (at most 2400 px). One route, so every picture shares one rate-limit bucket. */
  { method: 'GET', path: '/api/media/:id/:variant', access: 'signed-in' },
  /** The person's crop of their profile photo (step 58b): the saved one, or the automatic one. */
  { method: 'GET', path: '/api/people/:id/avatar-crop', access: 'signed-in' },
  { method: 'PUT', path: '/api/people/:id/avatar-crop', access: 'edit-person' },
  { method: 'DELETE', path: '/api/people/:id/avatar-crop', access: 'edit-person' },
  /** A saved crop's 192 px picture. In the same rate-limit bucket as the photos. */
  { method: 'GET', path: '/api/avatars/:id', access: 'signed-in' },
  /** A photo's location (step 59, ADR 0047): seen and removed by its uploader and admins, kept or changed by its uploader. */
  { method: 'GET', path: '/api/media/:id/location', access: 'admin-or-uploader' },
  { method: 'PUT', path: '/api/media/:id/location', access: 'uploader' },
  { method: 'DELETE', path: '/api/media/:id/location', access: 'admin-or-uploader' },
] as const;
