// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The crop dialog's maths (step 58c): the square stays inside the photo, in whole pixels, between the smallest crop the API allows
// and the photo's short side; moving and zooming keep that; the slider and the window agree.
import { describe, expect, it } from 'vitest';
import {
  clampSquare,
  keyStep,
  maxCropSize,
  moveSquare,
  placement,
  resizeSquare,
  sameSquare,
  sizeAtZoom,
  zoomOf,
} from '../src/lib/crop.js';

const WIDE = { width: 2400, height: 1600 };
const TINY = { width: 80, height: 60 };

describe('the square', () => {
  it('is kept inside the photo, in whole pixels, between 96 px and the short side', () => {
    expect(clampSquare({ x: -10, y: -3.4, size: 200.6 }, WIDE)).toEqual({ x: 0, y: 0, size: 201 });
    expect(clampSquare({ x: 2300, y: 1550, size: 200 }, WIDE)).toEqual({ x: 2200, y: 1400, size: 200 });
    expect(clampSquare({ x: 0, y: 0, size: 10 }, WIDE).size).toBe(96);
    expect(clampSquare({ x: 0, y: 0, size: 5000 }, WIDE)).toEqual({ x: 0, y: 0, size: 1600 });
    expect(maxCropSize(WIDE)).toBe(1600);
  });

  it('in a photo smaller than 96 px, the only size is its short side', () => {
    expect(clampSquare({ x: 50, y: 0, size: 10 }, TINY)).toEqual({ x: 20, y: 0, size: 60 });
    expect(sizeAtZoom(0, TINY)).toBe(60);
    expect(sizeAtZoom(100, TINY)).toBe(60);
    expect(zoomOf({ x: 0, y: 0, size: 60 }, TINY)).toBe(0);
  });

  it('moves and stops at the edges', () => {
    const square = { x: 100, y: 100, size: 400 };
    expect(moveSquare(square, 50, -20, WIDE)).toEqual({ x: 150, y: 80, size: 400 });
    expect(moveSquare(square, -500, 5000, WIDE)).toEqual({ x: 0, y: 1200, size: 400 });
  });

  it('zooms around its centre, and back out to the whole short side', () => {
    const square = { x: 1000, y: 600, size: 400 };
    expect(resizeSquare(square, 200, WIDE)).toEqual({ x: 1100, y: 700, size: 200 });
    // Zooming out near an edge slides it back inside.
    expect(resizeSquare({ x: 2000, y: 1200, size: 400 }, 1600, WIDE)).toEqual({ x: 800, y: 0, size: 1600 });
  });
});

describe('the slider', () => {
  it('runs from the short side (0) to the smallest crop (100), and back', () => {
    expect(sizeAtZoom(0, WIDE)).toBe(1600);
    expect(sizeAtZoom(100, WIDE)).toBe(96);
    expect(sizeAtZoom(150, WIDE)).toBe(96);
    for (const zoom of [0, 25, 50, 99, 100])
      expect(zoomOf({ x: 0, y: 0, size: sizeAtZoom(zoom, WIDE) }, WIDE)).toBe(zoom);
  });
});

describe('the window', () => {
  it('shows exactly the square: the photo is scaled and moved so the square fills it', () => {
    const place = placement({ x: 400, y: 200, size: 800 }, WIDE, 280);
    expect(place).toEqual({ scale: 0.35, width: 840, height: 560, left: -140, top: -70 });
  });

  it('an arrow key moves a fiftieth of the square (Shift five times as far), at least a pixel', () => {
    expect(keyStep({ x: 0, y: 0, size: 1000 }, false)).toBe(20);
    expect(keyStep({ x: 0, y: 0, size: 1000 }, true)).toBe(100);
    expect(keyStep({ x: 0, y: 0, size: 20 }, false)).toBe(1);
  });

  it('knows when nothing moved', () => {
    expect(sameSquare({ x: 1, y: 2, size: 3 }, { x: 1, y: 2, size: 3 })).toBe(true);
    expect(sameSquare({ x: 1, y: 2, size: 3 }, { x: 1, y: 2, size: 4 })).toBe(false);
  });
});
