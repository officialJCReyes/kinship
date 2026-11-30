// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A QR code drawn as our own SVG (step 55, ADR 0043). `uqr` turns the text into the matrix of dark and light modules; this
// draws it with one <path>, dark on white in every theme (a scanner needs the contrast), with no innerHTML and no image.
import { encode } from 'uqr';

/** The dark modules of the QR code for `text`, with a 4-module quiet zone, as a matrix of booleans. */
export function qrMatrix(text: string): boolean[][] {
  return encode(text, { ecc: 'M', border: 4 }).data;
}

/** One SVG path for the dark modules: a 1×1 square at each. */
export function qrPath(matrix: boolean[][]): string {
  const parts: string[] = [];
  matrix.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
    });
  });
  return parts.join('');
}

export function QrCode({ text, label, size = 220 }: { text: string; label: string; size?: number }) {
  const matrix = qrMatrix(text);
  const n = matrix.length;
  return (
    <svg
      className="qr-code"
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${n} ${n}`}
      shapeRendering="crispEdges"
    >
      <rect width={n} height={n} fill="#fff" />
      <path d={qrPath(matrix)} fill="#000" />
    </svg>
  );
}
