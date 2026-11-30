// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The rules around the TOTP library (src/auth/totp.ts, step 55): the RFC 6238 SHA-1 vectors kept as our own test of `otpauth`,
// the window of one step either side and the step it reports, the used-step rule, and the recovery codes. Time-dependent
// checks run at a fixed moment and a year either side of it.
import {
  formatRecoveryCode,
  groupSecret,
  normalizeRecoveryCode,
  RECOVERY_CODE_ALPHABET,
  RECOVERY_CODE_COUNT,
} from '@kinship/shared';
import { Secret, TOTP } from 'otpauth';
import { describe, expect, it } from 'vitest';
import { verifyPassword } from '../src/auth/passwords.js';
import {
  checkTotpCode,
  newRecoveryCode,
  newRecoveryCodes,
  newTotpSecret,
  totpStep,
  totpUri,
} from '../src/auth/totp.js';

const RFC_SECRET = Secret.fromUTF8('12345678901234567890').base32;

describe("RFC 6238 SHA-1 vectors (6 digits: the last six of the RFC's eight)", () => {
  for (const [seconds, code] of [
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ] as const) {
    it(`at ${seconds} s`, () => {
      expect(checkTotpCode(RFC_SECRET, code, seconds * 1000, null)).toBe(totpStep(seconds * 1000));
    });
  }
});

const T0 = Date.UTC(2026, 10, 29, 12, 0, 10);
const YEAR = 365 * 24 * 60 * 60 * 1000;
for (const [label, at] of [
  ['T0', T0],
  ['a year before T0', T0 - YEAR],
  ['a year after T0', T0 + YEAR],
] as const) {
  describe(`checking a code, ${label}`, () => {
    const secret = newTotpSecret();
    const code = (ms: number) => TOTP.generate({ secret: Secret.fromBase32(secret), timestamp: ms });
    const now = totpStep(at);

    it('accepts one step either side and reports that step; refuses two steps away', () => {
      expect(checkTotpCode(secret, code(at), at, null)).toBe(now);
      expect(checkTotpCode(secret, code(at - 30_000), at, null)).toBe(now - 1);
      expect(checkTotpCode(secret, code(at + 30_000), at, null)).toBe(now + 1);
      expect(checkTotpCode(secret, code(at - 60_000), at, null)).toBeNull();
      expect(checkTotpCode(secret, code(at + 60_000), at, null)).toBeNull();
    });

    it('refuses a step at or before the last one used', () => {
      expect(checkTotpCode(secret, code(at), at, now)).toBeNull();
      expect(checkTotpCode(secret, code(at - 30_000), at, now - 1)).toBeNull();
      expect(checkTotpCode(secret, code(at), at, now - 1)).toBe(now);
      expect(checkTotpCode(secret, code(at + 30_000), at, now)).toBe(now + 1);
    });

    it('refuses anything that is not six digits', () => {
      for (const typed of ['', '12345', '1234567', ' 123456', 'abcdef', '12345a']) {
        expect(checkTotpCode(secret, typed, at, null)).toBeNull();
      }
    });
  });
}

describe('secrets and the QR address', () => {
  it('makes 20-byte secrets (32 base32 characters), different each time', () => {
    const a = newTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(newTotpSecret()).not.toBe(a);
    expect(groupSecret('ABCDEFGHIJKLMNOP')).toBe('ABCD EFGH IJKL MNOP');
  });

  it('names the issuer and the account in the otpauth:// address', () => {
    expect(totpUri('JBSWY3DPEHPK3PXP', 'marcus@hale.example')).toBe(
      'otpauth://totp/KinShip:marcus%40hale.example?issuer=KinShip&secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30',
    );
  });
});

describe('recovery codes', () => {
  it('are 16 characters from an alphabet without 0, 1, I and O', () => {
    expect(RECOVERY_CODE_ALPHABET).not.toMatch(/[01IO]/);
    for (let i = 0; i < 50; i += 1) expect(newRecoveryCode()).toMatch(/^[A-HJ-NP-Z2-9]{16}$/);
  });

  it('come ten at a time, with ten different lookups, shown in groups and stored as argon2id hashes', async () => {
    const { shown, stored } = await newRecoveryCodes();
    expect(shown).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(stored.map((s) => s.lookup)).size).toBe(RECOVERY_CODE_COUNT);
    for (const [i, code] of shown.entries()) {
      expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/);
      const plain = normalizeRecoveryCode(code)!;
      expect(stored[i]!.lookup).toBe(plain.slice(0, 4));
      expect(stored[i]!.hash).toMatch(/^\$argon2id\$/);
      expect(stored[i]!.hash).not.toContain(plain);
    }
    expect(await verifyPassword(stored[0]!.hash, normalizeRecoveryCode(shown[0]!)!)).toBe(true);
    expect(await verifyPassword(stored[0]!.hash, normalizeRecoveryCode(shown[1]!)!)).toBe(false);
  });

  it('are read in any spelling: spaces, dashes, small letters', () => {
    expect(normalizeRecoveryCode(' abcd-efgh jklm-npqr ')).toBe('ABCDEFGHJKLMNPQR');
    expect(formatRecoveryCode('ABCDEFGHJKLMNPQR')).toBe('ABCD-EFGH-JKLM-NPQR');
    for (const bad of ['ABCD-EFGH-JKLM', 'ABCD-EFGH-JKLM-NPQ0', 'ABCD-EFGH-JKLM-NPQRS', '123456']) {
      expect(normalizeRecoveryCode(bad)).toBeNull();
    }
  });
});
