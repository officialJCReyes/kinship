// SPDX-License-Identifier: AGPL-3.0-or-later
// The code helper every SuperAdmin sign-in in the test scripts uses (scripts/totp-code.mjs, step 55a). The RFC 6238 vectors
// are kept as our own test of the library; the wait rule and its cap are checked with an injected clock, at a fixed moment and
// a year either side of it (the Nov 28 rule: nothing here may depend on today's date).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { TOTP, Secret } from 'otpauth';
import { MAX_WAIT_MS, PERIOD_SECONDS, codeFor, nextCode, planStep, stepAt } from './totp-code.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const STEP_MS = PERIOD_SECONDS * 1000;

// RFC 6238, appendix B: the ASCII seeds, as base32, and the 8-digit codes at each time.
const SEEDS = {
  SHA1: Secret.fromUTF8('12345678901234567890').base32,
  SHA256: Secret.fromUTF8('12345678901234567890123456789012').base32,
  SHA512: Secret.fromUTF8('1234567890123456789012345678901234567890123456789012345678901234').base32,
};
const VECTORS = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

describe('RFC 6238 test vectors', () => {
  for (const [seconds, sha1, sha256, sha512] of VECTORS) {
    it(`at ${seconds} s`, () => {
      const step = stepAt(seconds * 1000);
      assert.equal(codeFor(SEEDS.SHA1, step, { digits: 8 }), sha1);
      assert.equal(codeFor(SEEDS.SHA256, step, { digits: 8, algorithm: 'SHA256' }), sha256);
      assert.equal(codeFor(SEEDS.SHA512, step, { digits: 8, algorithm: 'SHA512' }), sha512);
    });
  }
  it('makes 6-digit SHA-1 codes by default, the last 6 digits of the 8-digit ones', () => {
    assert.equal(codeFor(SEEDS.SHA1, stepAt(59_000)), '287082');
  });
});

// A fixed moment, 10 seconds into its step, and a year either side of it.
const T0 = Date.UTC(2026, 10, 29, 12, 0, 10);
const YEAR = 365 * 24 * 60 * 60 * 1000;
for (const [label, at] of [
  ['T0', T0],
  ['a year before T0', T0 - YEAR],
  ['a year after T0', T0 + YEAR],
]) {
  describe(`the wait rule, ${label}`, () => {
    const now = stepAt(at);
    const intoStep = at - now * STEP_MS;

    it('uses the current step when nothing was used yet, or only older steps', () => {
      assert.deepEqual(planStep({ nowMs: at }), { step: now, waitMs: 0 });
      assert.deepEqual(planStep({ nowMs: at, lastStep: now - 5 }), { step: now, waitMs: 0 });
    });

    it('uses the next step at once when this one was used (the api accepts one step ahead)', () => {
      assert.deepEqual(planStep({ nowMs: at, lastStep: now }), { step: now + 1, waitMs: 0 });
    });

    it('waits for the start of the next step when the step ahead was used too', () => {
      assert.deepEqual(planStep({ nowMs: at, lastStep: now + 1 }), { step: now + 2, waitMs: STEP_MS - intoStep });
    });

    it('stops with a clear error instead of waiting past the cap', () => {
      // now + 2 used: now + 3 is acceptable only from step now + 2, a wait of two steps less the time already passed (fits).
      const fits = planStep({ nowMs: at, lastStep: now + 2 });
      assert.equal(fits.waitMs, 2 * STEP_MS - intoStep);
      assert.ok(fits.waitMs <= MAX_WAIT_MS);
      assert.throws(
        () => planStep({ nowMs: at, lastStep: now + 3 }),
        /steps ahead of this clock.*more than the 60 s allowed/s,
      );
    });

    it('nextCode waits as planned, then gives the code the api would check for that step', async () => {
      const secret = new Secret().base32;
      const waits = [];
      let clock = at;
      const result = await nextCode({
        secret,
        lastStep: now + 1,
        now: () => clock,
        sleep: async (ms) => {
          waits.push(ms);
          clock += ms;
        },
      });
      assert.deepEqual(waits, [STEP_MS - intoStep]);
      assert.equal(result.step, now + 2);
      assert.equal(result.code, codeFor(secret, now + 2));
      // What the api does with it (step 55b): one step either side of its own clock, nothing at or below the last step used.
      const delta = TOTP.validate({
        token: result.code,
        secret: Secret.fromBase32(secret),
        timestamp: clock,
        window: 1,
      });
      assert.equal(delta, 1);
    });

    it('two sign-ins in one step get two different codes, both inside the api window, without waiting', async () => {
      const secret = new Secret().base32;
      const sleep = async () => assert.fail('no wait expected');
      const first = await nextCode({ secret, now: () => at, sleep });
      const second = await nextCode({ secret, lastStep: first.step, now: () => at, sleep });
      assert.equal(second.step, first.step + 1);
      assert.notEqual(first.code, second.code);
      for (const code of [first.code, second.code]) {
        assert.notEqual(
          TOTP.validate({ token: code, secret: Secret.fromBase32(secret), timestamp: at, window: 1 }),
          null,
        );
      }
    });
  });
}

describe('as a command', () => {
  const secret = SEEDS.SHA1;
  const run = (args, input, options = {}) =>
    spawnSync(process.execPath, args, { cwd: repo, input, encoding: 'utf8', ...options });

  it('reads the secret from standard input and prints "<code> <step>"', () => {
    const before = stepAt(Date.now());
    const result = run([join(here, 'totp-code.mjs')], secret);
    assert.equal(result.status, 0, result.stderr);
    const [code, step] = result.stdout.trim().split(' ');
    assert.ok(Number(step) === before || Number(step) === before + 1);
    assert.equal(code, codeFor(secret, Number(step)));
  });

  it('runs from its text with node -e, as the shell scripts run it in the api container', () => {
    const text = readFileSync(join(here, 'totp-code.mjs'), 'utf8');
    const now = stepAt(Date.now());
    const result = run(['--input-type=module', '-e', text, '--', '--last-step', String(now - 10)], `${secret}\n`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^\d{6} \d+\n$/);
  });

  it('refuses a missing or broken secret and a bad --last-step, without echoing what it was given', () => {
    const empty = run([join(here, 'totp-code.mjs')], '');
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /one base32 secret/);
    const broken = run([join(here, 'totp-code.mjs')], 'not base32 at all: 0189!');
    assert.equal(broken.status, 1);
    assert.doesNotMatch(broken.stderr, /0189/);
    const bad = run([join(here, 'totp-code.mjs'), '--last-step', 'soon'], secret);
    assert.equal(bad.status, 1);
    assert.doesNotMatch(bad.stderr, new RegExp(secret));
  });

  it('takes no secret as an argument', () => {
    const result = run([join(here, 'totp-code.mjs'), secret], '');
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  });
});
