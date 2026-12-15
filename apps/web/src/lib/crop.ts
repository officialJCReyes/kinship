// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The maths of the crop dialog (step 58c, ADR 0046), with no React: a square in pixels of the photo's full-size variant, kept
// inside the photo and never smaller than the API allows. The dialog shows the photo behind a fixed round window; moving the photo
// moves the square the other way, and zooming in makes the square smaller around its centre.
import { minCropSize } from '@kinship/shared';

export interface Square {
  x: number;
  y: number;
  size: number;
}

export interface PhotoSize {
  width: number;
  height: number;
}

/** The biggest square the photo holds. */
export const maxCropSize = (photo: PhotoSize): number => Math.max(1, Math.min(photo.width, photo.height));

/** The square as the API takes it: whole pixels, at least the smallest size, at most the short side, inside the photo. */
export function clampSquare(square: Square, photo: PhotoSize): Square {
  const max = maxCropSize(photo);
  const size = Math.min(max, Math.max(minCropSize(photo.width, photo.height), Math.round(square.size)));
  const x = Math.min(photo.width - size, Math.max(0, Math.round(square.x)));
  const y = Math.min(photo.height - size, Math.max(0, Math.round(square.y)));
  return { x, y, size };
}

/** Moves the square by (dx, dy) photo pixels, staying inside. */
export const moveSquare = (square: Square, dx: number, dy: number, photo: PhotoSize): Square =>
  clampSquare({ x: square.x + dx, y: square.y + dy, size: square.size }, photo);

/** Gives the square a new size around the same centre, staying inside. */
export function resizeSquare(square: Square, size: number, photo: PhotoSize): Square {
  const cx = square.x + square.size / 2;
  const cy = square.y + square.size / 2;
  const clamped = clampSquare({ x: 0, y: 0, size }, photo).size;
  return clampSquare({ x: cx - clamped / 2, y: cy - clamped / 2, size: clamped }, photo);
}

/** The zoom slider runs 0 (the whole short side) to 100 (the smallest square). */
export function zoomOf(square: Square, photo: PhotoSize): number {
  const max = maxCropSize(photo);
  const min = minCropSize(photo.width, photo.height);
  if (max <= min) return 0;
  return Math.round(((max - square.size) / (max - min)) * 100);
}

export function sizeAtZoom(zoom: number, photo: PhotoSize): number {
  const max = maxCropSize(photo);
  const min = minCropSize(photo.width, photo.height);
  const z = Math.min(100, Math.max(0, zoom));
  return Math.round(max - ((max - min) * z) / 100);
}

/** One arrow-key step in photo pixels: a fiftieth of the square, at least one pixel; Shift moves five times as far. */
export const keyStep = (square: Square, large: boolean): number =>
  Math.max(1, Math.round(square.size / 50)) * (large ? 5 : 1);

/**
 * Where to draw the photo so the square fills a window `view` pixels wide: its size and its offset, in screen pixels. The window
 * shows exactly the square.
 */
export function placement(square: Square, photo: PhotoSize, view: number) {
  const scale = view / square.size;
  return {
    scale,
    width: photo.width * scale,
    height: photo.height * scale,
    left: -square.x * scale,
    top: -square.y * scale,
  };
}

/** Two squares are the same crop. */
export const sameSquare = (a: Square, b: Square): boolean => a.x === b.x && a.y === b.y && a.size === b.size;
