// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Photos (ADR 0033, ADR 0034): what the API sends and accepts, and the limits both sides know.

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
  /** What the signed-in account may do with it. */
  permissions: { edit: boolean; delete: boolean };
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

/** POST /api/people/:id/photos: the photo, and the date its EXIF says it was taken (a suggestion, not saved). */
export interface PhotoUploadResponse {
  photo: MediaInfo;
  suggestedTakenOn: string | null;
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
] as const;
