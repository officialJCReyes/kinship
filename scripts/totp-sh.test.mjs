// SPDX-License-Identifier: AGPL-3.0-or-later
// scripts/totp.sh, the shell side of the SuperAdmin sign-in (step 55a), run by bash against a stand-in for the api that
// answers the way step 55b will (the contract at the top of totp.sh). The api's side is played with the same library and the
// same rules: one step either side of now, and never a step at or below the last one accepted. It checks that a sign-in goes
// straight through while the api asks for no code, that enrolment and the code step work, and that with `set -x` on neither
// the secret, a code nor a recovery code reaches the trace or the output.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Secret, TOTP } from 'otpauth';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const PASSWORD = 'hale-family-test-passphrase';

/** A stand-in api. `mode` per email: 'plain' (no code asked, as today), 'enrol' or 'totp'. */
function standIn() {
  const accounts = new Map();
  const sessions = new Map(); // cookie value -> { email, stage }
  const requests = [];
  let n = 0;
  const cookie = (email, stage) => {
    n += 1;
    const value = `s${n}`;
    sessions.set(value, { email, stage });
    return `kinship_session=${value}; Path=/; HttpOnly`;
  };
  const check = (account, code) => {
    const delta = TOTP.validate({
      token: code,
      secret: Secret.fromBase32(account.secret),
      window: 1,
      afterCounter: account.lastStep ?? undefined,
    });
    if (delta === null) return false;
    account.lastStep = Math.floor(Date.now() / 30_000) + delta;
    return true;
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ path: req.url, body });
      const session = sessions.get(/kinship_session=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? '');
      const send = (status, json, setCookie) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          ...(setCookie ? { 'Set-Cookie': setCookie } : {}),
        });
        res.end(JSON.stringify(json));
      };
      if (req.method !== 'GET' && req.headers['x-kinship-request'] !== '1') return send(403, { error: 'csrf' });
      if (req.url === '/api/auth/login') {
        const account = accounts.get(body.email);
        if (!account || body.password !== PASSWORD) return send(401, { error: 'invalid_credentials' });
        if (account.mode === 'plain') return send(200, { user: { email: body.email } }, cookie(body.email, 'full'));
        const stage = account.secret && account.confirmed ? 'totp' : 'enrol';
        return send(200, { next: stage }, cookie(body.email, stage));
      }
      if (req.url === '/api/auth/totp') {
        if (session?.stage !== 'totp') return send(401, { error: 'unauthenticated' });
        if (!check(accounts.get(session.email), body.code)) return send(400, { error: 'invalid_code' });
        return send(200, { user: { email: session.email } }, cookie(session.email, 'full'));
      }
      if (req.url === '/api/auth/totp/enrol') {
        if (session?.stage !== 'enrol') return send(401, { error: 'unauthenticated' });
        const account = accounts.get(session.email);
        account.secret = new Secret().base32;
        account.lastStep = null;
        return send(200, { secret: account.secret, uri: 'otpauth://totp/KinShip' });
      }
      if (req.url === '/api/auth/totp/enrol/confirm') {
        if (session?.stage !== 'enrol') return send(401, { error: 'unauthenticated' });
        const account = accounts.get(session.email);
        if (!check(account, body.code)) return send(400, { error: 'invalid_code' });
        account.confirmed = true;
        account.recovery = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-JKLM-NP${String(i).padStart(2, '0')}`);
        return send(200, { recoveryCodes: account.recovery, me: { user: {} } }, cookie(session.email, 'full'));
      }
      if (req.url === '/api/auth/me') {
        return session?.stage === 'full' ? send(200, { user: { email: session.email } }) : send(401, {});
      }
      return send(404, { error: 'not_found' });
    });
  });
  return { server, accounts, requests };
}

/** Runs bash with totp.sh sourced and tracing on; resolves with its output and trace. */
function bash(base, work, script) {
  const program = `set -euo pipefail
base='${base}'; work='${work}'
compose() { echo "compose must not run in this test" >&2; return 1; }
. '${join(here, 'totp.sh')}'
set -x
${script}`;
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', program], {
      cwd: repo,
      env: { ...process.env, KINSHIP_TOTP_NODE: process.execPath },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('scripts/totp.sh', () => {
  const api = standIn();
  let base = '';
  let work = '';
  before(async () => {
    await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${api.server.address().port}`;
    work = mkdtempSync(join(tmpdir(), 'kinship-totp-'));
  });
  after(() => {
    api.server.close();
    rmSync(work, { recursive: true, force: true });
  });

  it('goes straight through when the api asks for no code (today), sending only the password', async () => {
    api.accounts.set('marcus@hale.example', { mode: 'plain' });
    api.requests.length = 0;
    const run = await bash(
      base,
      work,
      `jar="$work/plain.txt"
       echo "status=$(kinship_sign_in marcus@hale.example '${PASSWORD}' "$jar")"
       curl -s -b "$jar" "$base/api/auth/me"`,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /status=200\n\{"user":\{"email":"marcus@hale.example"\}\}/);
    assert.deepEqual(
      api.requests.map((r) => r.path),
      ['/api/auth/login', '/api/auth/me'],
    );
  });

  it('a wrong password is still the plain 401, with no code step', async () => {
    const run = await bash(
      base,
      work,
      `echo "status=$(kinship_sign_in marcus@hale.example wrong-wrong-wrong "$work/x.txt")"`,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /status=401/);
  });

  it('enrols when the api asks, then signs in twice in one step with the code, and nothing secret is traced', async () => {
    api.accounts.set('ruth@hale.example', { mode: 'totp' });
    api.requests.length = 0;
    const run = await bash(
      base,
      work,
      `jar="$work/ruth.txt"
       echo "first=$(kinship_sign_in ruth@hale.example '${PASSWORD}' "$jar")"
       curl -s -b "$jar" "$base/api/auth/me"; echo
       rm -f "$jar"
       echo "second=$(kinship_sign_in ruth@hale.example '${PASSWORD}' "$jar")"
       curl -s -b "$jar" "$base/api/auth/me"; echo
       echo "tracing still on: $-"`,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /first=200\n\{"user":\{"email":"ruth@hale.example"\}\}/);
    assert.match(run.stdout, /second=200\n\{"user":\{"email":"ruth@hale.example"\}\}/);
    assert.match(run.stdout, /tracing still on: \w*x/);
    assert.deepEqual(
      api.requests.map((r) => r.path),
      [
        '/api/auth/login',
        '/api/auth/totp/enrol',
        '/api/auth/totp/enrol/confirm',
        '/api/auth/me',
        '/api/auth/login',
        '/api/auth/totp',
        '/api/auth/me',
      ],
    );

    const account = api.accounts.get('ruth@hale.example');
    const codes = api.requests.filter((r) => r.body.code).map((r) => r.body.code);
    assert.equal(codes.length, 2);
    assert.notEqual(codes[0], codes[1], 'the second sign-in used the next step, not the same code again');
    // The password is the caller's own argument, so the caller's traced command line shows it (as login_status always has);
    // what this file adds, the secret, the codes and the recovery codes, must appear nowhere.
    for (const secretThing of [account.secret, ...codes, ...account.recovery]) {
      assert.ok(!run.stderr.includes(secretThing), `the trace shows a secret: ${run.stderr}`);
      assert.ok(!run.stdout.includes(secretThing), 'the output shows a secret');
    }
    assert.match(run.stderr, /kinship_sign_in/, 'tracing was on around the call');

    const dir = join(work, 'totp');
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'ruth_hale.example.secret')).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(dir, 'ruth_hale.example.secret'), 'utf8'), account.secret);
    assert.equal(readFileSync(join(dir, 'ruth_hale.example.recovery'), 'utf8').trim().split('\n').length, 10);
  });

  it('enrols again with a new secret when the api asks again (a restored backup from before two-step sign-in)', async () => {
    const account = api.accounts.get('ruth@hale.example');
    const old = account.secret;
    account.confirmed = false;
    const run = await bash(
      base,
      work,
      `totp_state_save before-reset
       echo "again=$(kinship_sign_in ruth@hale.example '${PASSWORD}' "$work/again.txt")"`,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /again=200/);
    assert.notEqual(account.secret, old);
    assert.equal(readFileSync(join(work, 'totp', 'ruth_hale.example.secret'), 'utf8'), account.secret);

    // Put the old secret back, as after restoring a backup made with it: the next sign-in uses it.
    account.secret = old;
    account.confirmed = true;
    const restored = await bash(
      base,
      work,
      `totp_state_load before-reset
       echo "restored=$(kinship_sign_in ruth@hale.example '${PASSWORD}' "$work/restored.txt")"`,
    );
    assert.equal(restored.status, 0, restored.stderr);
    assert.match(restored.stdout, /restored=200/);
    assert.ok(!restored.stderr.includes(old));
  });

  it('the leak check finds a kept secret or recovery code in a log, and never prints either', async () => {
    const account = api.accounts.get('ruth@hale.example');
    const run = await bash(
      base,
      work,
      `printf 'api started\\nnothing to see\\n' | totp_leak_check && echo clean=yes
       { echo 'line one'; cat "$work/totp/ruth_hale.example.secret"; echo; } | totp_leak_check || echo secret=found
       { echo 'line one'; sed -n 3p "$work/totp/ruth_hale.example.recovery"; } | totp_leak_check || echo recovery=found`,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /clean=yes\nsecret=found\nrecovery=found/);
    for (const secretThing of [account.secret, ...account.recovery]) {
      assert.ok(
        !run.stdout.includes(secretThing) &&
          !run.stderr.split('\n').some((l) => l.startsWith('+') && l.includes(secretThing)),
      );
    }
  });

  it('the leak check passes when nothing is kept yet (before the api asks for a code)', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'kinship-totp-empty-'));
    const run = await bash(base, empty, `printf 'any log\\n\\n' | totp_leak_check && echo clean=yes`);
    rmSync(empty, { recursive: true, force: true });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /clean=yes/);
  });

  it('says what went wrong when the api refuses the code, without the code', async () => {
    const account = api.accounts.get('ruth@hale.example');
    const kept = account.secret;
    account.secret = new Secret().base32; // the api now has a secret this script does not know
    const run = await bash(
      base,
      work,
      `echo "status=$(kinship_sign_in ruth@hale.example '${PASSWORD}' "$work/bad.txt")"`,
    );
    account.secret = kept;
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /status=400/);
  });
});
