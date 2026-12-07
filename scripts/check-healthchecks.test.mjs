// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkComposeText,
  checkRepository,
  checkWorkflowText,
  durationSeconds,
  findComposeFiles,
} from './check-healthchecks.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const compose = (healthcheck) => `services:\n  db:\n    image: postgres:18\n    healthcheck:\n${healthcheck}\n`;
const problems = (healthcheck) => checkComposeText(compose(healthcheck), 'compose.test.yml').map((p) => p.problem);

test('every Postgres healthcheck in the repository runs pg_isready without a shell and with its own -t', () => {
  assert.deepEqual(checkRepository(root), []);
});

test('the compose files that are checked include the shipped and the dev one', () => {
  const files = findComposeFiles(root);
  assert.ok(files.includes('compose.yml'), files.join(', '));
  assert.ok(files.includes('compose.dev.yml'), files.join(', '));
});

test('the shipped compose.yml and the CI service still have a pg_isready check (the guard is not passing on nothing)', () => {
  assert.match(readFileSync(join(root, 'compose.yml'), 'utf8'), /'CMD', 'pg_isready'/);
  assert.match(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'), /--health-cmd "exec pg_isready/);
});

test('the 0.3 form (CMD-SHELL, no exec, no -t) is refused', () => {
  const found = problems(
    `      test: ['CMD-SHELL', 'pg_isready -U "$\${POSTGRES_USER}" -d "$\${POSTGRES_DB}"']\n      timeout: 3s`,
  );
  assert.equal(found.length, 2, found.join('; '));
  assert.match(found[0], /through a shell/);
  assert.match(found[1], /no -t/);
});

test('a plain string test runs through the shell too', () => {
  assert.match(problems(`      test: pg_isready -U kinship -t 3\n      timeout: 5s`)[0], /through a shell/);
});

test('CMD-SHELL with exec and -t is accepted, and so is the exec form', () => {
  assert.deepEqual(
    problems(`      test: ['CMD-SHELL', 'exec pg_isready -U kinship -d kinship -t 3']\n      timeout: 5s`),
    [],
  );
  assert.deepEqual(problems(`      test: ['CMD', 'pg_isready', '-U', 'kinship', '-t', '3']\n      timeout: 5s`), []);
  assert.deepEqual(problems(`      test: ['CMD', '/usr/bin/pg_isready', '--timeout=3']\n      timeout: 5s`), []);
  assert.deepEqual(
    problems(`      test:\n        - CMD\n        - pg_isready\n        - -t\n        - "3"\n      timeout: 1m`),
    [],
  );
});

test('exec in front of something else, or a shell that does more, is refused', () => {
  assert.match(
    problems(`      test: ['CMD-SHELL', 'exec env pg_isready -t 3']\n      timeout: 5s`)[0],
    /through a shell/,
  );
  assert.ok(
    problems(`      test: ['CMD-SHELL', 'exec pg_isready -t 3 || exit 1']\n      timeout: 5s`).some((p) =>
      /does more/.test(p),
    ),
  );
});

test('-t must be shorter than the healthcheck timeout (Docker default 30s)', () => {
  assert.match(problems(`      test: ['CMD', 'pg_isready', '-t', '5']\n      timeout: 5s`)[0], /shorter than/);
  assert.match(problems(`      test: ['CMD', 'pg_isready', '-t', '0']\n      timeout: 5s`)[0], /above 0/);
  assert.deepEqual(problems(`      test: ['CMD', 'pg_isready', '-t', '10']`), []);
  assert.match(problems(`      test: ['CMD', 'pg_isready', '-t', '30']`)[0], /\(30s\)/);
});

test('checks that do not run pg_isready, and disabled checks, are left alone', () => {
  assert.deepEqual(problems(`      test: ['CMD-SHELL', 'wget -q -O /dev/null http://127.0.0.1:8080/healthz']`), []);
  assert.deepEqual(problems(`      test: ['NONE']`), []);
  assert.deepEqual(problems(`      disable: true`), []);
});

const workflow = (options) =>
  `jobs:\n  test:\n    runs-on: ubuntu-24.04\n    services:\n      postgres:\n        image: postgres:18\n        options: >-\n${options}\n    steps:\n      - run: true\n`;

test('a workflow service --health-cmd is a shell command: the 0.3 form is refused', () => {
  const found = checkWorkflowText(
    workflow(`          --health-cmd "pg_isready -U kinship -d kinship"\n          --health-timeout 3s`),
    'ci.yml',
  );
  assert.deepEqual(
    found.map((p) => p.where),
    ['ci.yml: jobs.test.services.postgres', 'ci.yml: jobs.test.services.postgres'],
  );
});

test('a workflow service --health-cmd with exec and -t under its timeout is accepted', () => {
  assert.deepEqual(
    checkWorkflowText(
      workflow(`          --health-cmd "exec pg_isready -U kinship -t 3"\n          --health-timeout 5s`),
      'ci.yml',
    ),
    [],
  );
  // No --health-timeout: Docker's 30s.
  assert.deepEqual(checkWorkflowText(workflow(`          --health-cmd 'exec pg_isready -t 3'`), 'ci.yml'), []);
});

test('a docker run in a step is checked too', () => {
  const text = `jobs:\n  x:\n    steps:\n      - run: docker run -d --health-cmd "pg_isready" --health-timeout 3s postgres:18\n`;
  assert.equal(checkWorkflowText(text, 'w.yml').length, 2);
});

test('durations read the way compose and the docker CLI write them', () => {
  assert.equal(durationSeconds('5s'), 5);
  assert.equal(durationSeconds('1m30s'), 90);
  assert.equal(durationSeconds('500ms'), 0.5);
  assert.equal(durationSeconds(undefined), undefined);
  assert.ok(Number.isNaN(durationSeconds('soon')));
});
