// SPDX-License-Identifier: AGPL-3.0-or-later
// The shell scripts run under `set -o pipefail`. A reader that stops early (`head`, `grep -q`, `grep -m`) closes the pipe while
// the writer may still be writing, the writer dies of SIGPIPE ("echo: write error: Broken pipe"), and pipefail turns that into
// a failed pipeline: a false failure after `||`, or a missed one inside `if`. The upgrade test hit this with
// `echo "$whats_new" | head -c 600`. This test keeps such readers out of the scripts, and checks that the cut used instead
// survives a long answer.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function shellScripts(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'fixtures' ? [] : shellScripts(path);
    return entry.name.endsWith('.sh') ? [path] : [];
  });
}

// A pipe into head, or into grep with -q or -m among its short options.
const earlyReader = /\|\s*(head\b|grep\s+(-[A-Za-z]*[qm][A-Za-z]*\b))/;

describe('shell scripts under pipefail', () => {
  it('pipe into no reader that stops early', () => {
    const offenders = [];
    for (const path of shellScripts(here)) {
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*#/.test(line)) return;
          if (earlyReader.test(line)) offenders.push(`${path.slice(here.length + 1)}:${i + 1}: ${line.trim()}`);
        });
    }
    assert.deepEqual(offenders, [], 'use a here-string, `grep PATTERN >/dev/null` or `sed -n 1p` instead');
  });

  it('cut a long value to 600 bytes without a broken pipe', () => {
    const script = `set -euo pipefail; v="$(printf 'x%.0s' {1..200000})"; printf '%s\\n' "\${v:0:600}"`;
    const run = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `${'x'.repeat(600)}\n`);
    assert.equal(run.stderr, '');
  });
});
