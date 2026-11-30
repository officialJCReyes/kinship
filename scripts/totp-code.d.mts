// SPDX-License-Identifier: AGPL-3.0-or-later
// Types for scripts/totp-code.mjs, so the e2e helper (TypeScript) can use the one rule the shell scripts use.

export declare const PERIOD_SECONDS: number;
export declare const DIGITS: number;
export declare const ALGORITHM: string;
export declare const WINDOW: number;
export declare const MAX_WAIT_MS: number;

export declare function stepAt(nowMs: number): number;

export declare function planStep(input: { nowMs: number; lastStep?: number | null }): { step: number; waitMs: number };

export declare function codeFor(
  secretBase32: string,
  step: number,
  options?: { digits?: number; algorithm?: string },
): string;

export declare function nextCode(input: {
  secret: string;
  lastStep?: number | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ code: string; step: number }>;
