// SPDX-License-Identifier: AGPL-3.0-or-later
// Signing in as a SuperAdmin with two-step sign-in (TOTP, step 55, ADR 0043) in the e2e run. The code comes from
// scripts/totp-code.mjs, the same rule (and the same library) the shell scripts use. Until the api asks for a code, the answer
// to the password (or to setup) is the signed-in account and this does nothing: no request is added.
//
// The api's contract (step 55b; scripts/totp.sh has the same list): an answer of {"next":"totp"} or {"next":"enrol"} comes with
// a half-signed-in cookie that reaches only POST /api/auth/totp {code}, POST /api/auth/totp/enrol (-> {secret, uri}) and
// POST /api/auth/totp/enrol/confirm {code} (-> {recoveryCodes, me}); each ends in a full session with a new cookie.
//
// The secret of each account is kept for the whole run in e2e/.stack/totp/ (git-ignored, mode 600, removed when the next run
// starts the stack), so every project and worker signs in with the secret the run enrolled once. It never goes to a log or an
// attachment. No account is enrolled twice in a run unless the api asks again.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { APIRequestContext, APIResponse } from '@playwright/test';
import { expect } from '@playwright/test';
import { nextCode } from '../../scripts/totp-code.mjs';
import { BASE_URL, WORK_DIR } from './stack.js';

const HEADERS = { 'X-KinShip-Request': '1', Origin: BASE_URL };
const STATE_DIR = join(WORK_DIR, 'totp');

interface TotpState {
  secret: string;
  lastStep: number | null;
  recoveryCodes: string[];
}

function stateFile(email: string): string {
  return join(STATE_DIR, `${email.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

function readState(email: string): TotpState | undefined {
  const file = stateFile(email);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as TotpState) : undefined;
}

function writeState(email: string, state: TotpState): void {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(stateFile(email), JSON.stringify(state), { mode: 0o600 });
  chmodSync(stateFile(email), 0o600);
}

/** Keeps a secret the run was shown (by the API here, or on the enrolment page in a UI journey). */
export function rememberSecret(email: string, secret: string, recoveryCodes: string[] = []): void {
  writeState(email, { secret, lastStep: null, recoveryCodes });
}

/** Keeps the recovery codes the enrolment page showed, without touching the secret or the last step used. */
export function rememberRecoveryCodes(email: string, recoveryCodes: string[]): void {
  const state = readState(email);
  if (!state) throw new Error(`totp: the run keeps no secret for ${email}`);
  writeState(email, { ...state, recoveryCodes });
}

/** One of the kept recovery codes, removed from the list (each works once). */
export function takeRecoveryCode(email: string): string {
  const state = readState(email);
  const code = state?.recoveryCodes[0];
  if (!state || !code) throw new Error(`totp: the run keeps no unused recovery code for ${email}`);
  writeState(email, { ...state, recoveryCodes: state.recoveryCodes.slice(1) });
  return code;
}

/** The next code for an account whose secret the run keeps (waits when the rule says so). For typing into the code step. */
export async function codeFor(email: string): Promise<string> {
  const state = readState(email);
  if (!state) throw new Error(`totp: the run keeps no secret for ${email}; it was never enrolled in this run`);
  const { code, step } = await nextCode({ secret: state.secret, lastStep: state.lastStep });
  writeState(email, { ...state, lastStep: step });
  return code;
}

/**
 * Finishes a sign-in whose first answer was `answer` (to the password, to setup or to a link): the code step or enrolment
 * when the api asks for one, nothing otherwise. `request` must carry the cookies of that answer (page.request does).
 */
export async function finishSignIn(request: APIRequestContext, email: string, answer: APIResponse): Promise<void> {
  const body: unknown = await answer.json().catch(() => null);
  const next =
    body !== null && typeof body === 'object' && 'next' in body ? (body as { next: unknown }).next : undefined;
  if (next === undefined) return;
  if (next === 'totp') {
    const response = await request.post('/api/auth/totp', { headers: HEADERS, data: { code: await codeFor(email) } });
    expect(response.status(), 'the two-step code').toBe(200);
    return;
  }
  if (next === 'enrol') {
    const started = await request.post('/api/auth/totp/enrol', { headers: HEADERS, data: {} });
    expect(started.status(), 'start two-step enrolment').toBe(200);
    rememberSecret(email, ((await started.json()) as { secret: string }).secret);
    const confirmed = await request.post('/api/auth/totp/enrol/confirm', {
      headers: HEADERS,
      data: { code: await codeFor(email) },
    });
    expect(confirmed.status(), 'confirm two-step enrolment').toBe(200);
    const state = readState(email);
    if (state)
      writeState(email, {
        ...state,
        recoveryCodes: ((await confirmed.json()) as { recoveryCodes: string[] }).recoveryCodes,
      });
    return;
  }
  throw new Error(`totp: the api asked for an unknown next step: ${String(next)}`);
}
