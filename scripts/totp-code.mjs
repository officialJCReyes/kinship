// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one rule every test script uses to sign in as a SuperAdmin with two-step sign-in (TOTP, step 55, ADR 0043). It makes
// the 6-digit code from the secret with the same library the api checks it with (otpauth), never with code of our own.
//
// The rule: use the later of "now" and "the last step this script used + 1". The api accepts one step either side of its own
// clock and refuses a step at or below the last one it accepted (the used-step guard), so two sign-ins inside one 30-second
// step still work: the second uses the next step, which the api's window already accepts. If that step is more than one step
// ahead of now (the window would refuse it), wait until it is not. The wait is capped: a last step far in the future means a
// clock went backwards or the state belongs to another clock, and the script stops with a clear error instead of hanging.
//
// As a library: import { nextCode } from 'scripts/totp-code.mjs' (the e2e helper, e2e/support/totp.ts, and the tests).
// As a command, inside the api container, so it runs the api's own copy of the library and needs no Node on the host:
//   docker compose exec -T api node --input-type=module -e "$(cat scripts/totp-code.mjs)" -- [--last-step <n>] < secret-file
// The base32 secret comes on standard input ONLY (never an argument, so it is in no command line, `ps` or `set -x` output).
// It prints "<code> <step>" and nothing else; errors never contain the secret. scripts/totp.sh wraps it for the shell scripts.
import { pathToFileURL } from 'node:url';
import { HOTP, Secret } from 'otpauth';

/** Seconds per step, digits per code, algorithm: the authenticator-app defaults the api uses. */
export const PERIOD_SECONDS = 30;
export const DIGITS = 6;
export const ALGORITHM = 'SHA1';
/** The api accepts codes for its own step and one step either side. */
export const WINDOW = 1;
/** The longest this script will wait for a usable step. A normal wait is under one step. */
export const MAX_WAIT_MS = 2 * PERIOD_SECONDS * 1000;

/** The step that holds this moment (milliseconds since 1970). */
export function stepAt(nowMs) {
  return Math.floor(nowMs / 1000 / PERIOD_SECONDS);
}

/**
 * Which step to use now, and how long to wait first. `lastStep` is the last step this script used for the account, or
 * null. Throws when the wait would pass MAX_WAIT_MS.
 */
export function planStep({ nowMs, lastStep = null }) {
  const now = stepAt(nowMs);
  const step = lastStep === null ? now : Math.max(now, lastStep + 1);
  if (step <= now + WINDOW) return { step, waitMs: 0 };
  // The step becomes acceptable once the api's clock reaches step - WINDOW.
  const waitMs = (step - WINDOW) * PERIOD_SECONDS * 1000 - nowMs;
  if (waitMs > MAX_WAIT_MS) {
    throw new Error(
      `totp: the last step used (${lastStep}) is ${lastStep - now} steps ahead of this clock (step ${now}); ` +
        `waiting would take ${Math.ceil(waitMs / 1000)} s, more than the ${MAX_WAIT_MS / 1000} s allowed. ` +
        'Did a clock go backwards, or does this state belong to another machine?',
    );
  }
  return { step, waitMs };
}

/** The code for one step. `digits` and `algorithm` are there for the RFC 6238 test vectors (8 digits, other hashes). */
export function codeFor(secretBase32, step, { digits = DIGITS, algorithm = ALGORITHM } = {}) {
  return HOTP.generate({ secret: Secret.fromBase32(secretBase32), algorithm, digits, counter: step });
}

/**
 * The next code to send for an account: waits if it must (see planStep), then returns the code and its step. Remember the
 * step and pass it back as `lastStep` next time.
 */
export async function nextCode({
  secret,
  lastStep = null,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const plan = planStep({ nowMs: now(), lastStep });
  if (plan.waitMs > 0) await sleep(plan.waitMs);
  return { code: codeFor(secret, plan.step), step: plan.step };
}

/** The command: secret on standard input, optional --last-step <n>, prints "<code> <step>". */
async function main(args) {
  const at = args.indexOf('--last-step');
  let lastStep = null;
  if (at !== -1) {
    const raw = args[at + 1] ?? '';
    if (!/^\d+$/.test(raw)) throw new Error('totp: --last-step needs a whole number');
    lastStep = Number(raw);
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const secret = Buffer.concat(chunks).toString('utf8').trim();
  if (!/^[A-Z2-7]+=*$/i.test(secret)) throw new Error('totp: standard input must be one base32 secret');
  const { code, step } = await nextCode({ secret, lastStep });
  process.stdout.write(`${code} ${step}\n`);
}

// Run as a command (a file, or `node -e` with this file's text), not when imported.
const asEval = import.meta.url.includes('[eval');
const asFile = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (asEval || asFile) {
  main(process.argv.slice(asEval ? 1 : 2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'totp: failed'}\n`);
    process.exit(1);
  });
}
