// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Checks every Postgres healthcheck in the repository: the compose files, and the --health-cmd of the workflows' service
// containers. pg_isready must not run under a shell that stays in between (a CMD-SHELL check must start with `exec`), and it
// must have its own -t, shorter than Docker's timeout. Otherwise a check that runs out of time makes Docker kill the shell, the
// pg_isready it leaves behind is adopted by the postmaster (PID 1 in the container), and when it exits with code 2 Postgres takes
// it for a crashed backend and resets every connection. See compose.yml and scripts/pg-healthcheck-repro.sh.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'yaml';

/** Docker's healthcheck timeout when none is given. */
export const DOCKER_DEFAULT_TIMEOUT_SECONDS = 30;

/** "5s", "1m30s", "500ms" (compose and the docker CLI) to seconds; undefined when absent, NaN when unreadable. */
export function durationSeconds(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const units = { h: 3600, m: 60, s: 1, ms: 0.001, us: 0.000001, ns: 0.000000001 };
  let total = 0;
  let rest = text;
  while (rest.length > 0) {
    const match = /^(\d+(?:\.\d+)?)(ms|us|ns|h|m|s)/.exec(rest);
    if (!match) return NaN;
    total += Number(match[1]) * units[match[2]];
    rest = rest.slice(match[0].length);
  }
  return total;
}

/** The value of pg_isready's -t / --timeout in an argument list, or undefined. */
function pgIsReadyTimeout(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-t' || arg === '--timeout') return Number(args[i + 1]);
    const joined = /^(?:-t|--timeout=)(\d+)$/.exec(arg);
    if (joined) return Number(joined[1]);
  }
  return undefined;
}

/** Splits a shell command line into words (quotes removed). Enough for a healthcheck; not a shell. */
function shellWords(command) {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/**
 * The problems with one healthcheck. `kind` is 'CMD' (exec form: arguments, no shell) or 'CMD-SHELL' (one command line run by
 * /bin/sh -c). Returns [] for a check that does not run pg_isready.
 */
export function healthcheckProblems({ kind, args, timeoutSeconds }) {
  const words = kind === 'CMD-SHELL' ? shellWords(args.join(' ')) : args;
  if (!words.some((word) => /(^|\/)pg_isready$/.test(word))) return [];
  const problems = [];
  if (kind === 'CMD-SHELL') {
    if (words[0] !== 'exec' || !/(^|\/)pg_isready$/.test(words[1] ?? '')) {
      problems.push(
        'runs pg_isready through a shell: use the exec form (["CMD", "pg_isready", ...]) or start with "exec pg_isready"',
      );
    }
    if (/[;&|`\n]|\$\(/.test(args.join(' '))) {
      problems.push('the shell command does more than run pg_isready');
    }
  } else if (!/(^|\/)pg_isready$/.test(words[0] ?? '')) {
    problems.push('pg_isready is not the command Docker runs');
  }
  const t = pgIsReadyTimeout(words);
  const timeout = timeoutSeconds ?? DOCKER_DEFAULT_TIMEOUT_SECONDS;
  if (t === undefined || Number.isNaN(t)) {
    problems.push('pg_isready has no -t (its own timeout)');
  } else if (Number.isNaN(timeout)) {
    problems.push('the healthcheck timeout cannot be read');
  } else if (!(t > 0 && t < timeout)) {
    problems.push(`pg_isready -t ${t} must be above 0 and shorter than the healthcheck timeout (${timeout}s)`);
  }
  return problems;
}

/** A compose healthcheck's `test` as { kind, args }, or undefined for none / NONE. */
function composeTest(test) {
  if (test === undefined || test === null) return undefined;
  if (typeof test === 'string') return { kind: 'CMD-SHELL', args: [test] }; // a plain string runs through the shell
  if (!Array.isArray(test) || test.length === 0) return undefined;
  const [kind, ...args] = test.map(String);
  if (kind === 'NONE') return undefined;
  if (kind === 'CMD' || kind === 'CMD-SHELL') return { kind, args };
  return { kind: 'CMD', args: test.map(String) };
}

/** Problems in one compose file's text: [{ where, problem }]. */
export function checkComposeText(text, file) {
  const doc = parse(text) ?? {};
  const found = [];
  for (const [name, service] of Object.entries(doc.services ?? {})) {
    const check = service?.healthcheck;
    if (!check || check.disable) continue;
    const test = composeTest(check.test);
    if (!test) continue;
    for (const problem of healthcheckProblems({ ...test, timeoutSeconds: durationSeconds(check.timeout) })) {
      found.push({ where: `${file}: services.${name}.healthcheck`, problem });
    }
  }
  return found;
}

/** The value after a docker CLI option in an options string ("--opt value", "--opt=value", quoted or not). */
function cliOption(options, name) {
  const match = new RegExp(`--${name}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`).exec(options);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/**
 * Problems in one workflow file's text. Every `--health-cmd` (service container options, or a `docker run` in a step) runs
 * through a shell, like CMD-SHELL.
 */
export function checkWorkflowText(text, file) {
  const found = [];
  const doc = parse(text) ?? {};
  const seen = new Set();
  for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
    for (const [serviceName, service] of Object.entries(job?.services ?? {})) {
      const options = typeof service?.options === 'string' ? service.options : '';
      const cmd = cliOption(options, 'health-cmd');
      if (cmd === undefined) continue;
      seen.add(cmd);
      const timeoutSeconds = durationSeconds(cliOption(options, 'health-timeout'));
      for (const problem of healthcheckProblems({ kind: 'CMD-SHELL', args: [cmd], timeoutSeconds })) {
        found.push({ where: `${file}: jobs.${jobName}.services.${serviceName}`, problem });
      }
    }
  }
  // Anywhere else in the file (a docker run in a step): checked with the timeout written next to it, if any.
  for (const match of text.matchAll(/--health-cmd(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/g)) {
    const cmd = match[1] ?? match[2] ?? match[3];
    if (seen.has(cmd)) continue;
    const line = text.slice(text.lastIndexOf('\n', match.index) + 1, text.indexOf('\n', match.index));
    const near = text.slice(match.index, match.index + 400);
    const timeoutSeconds = durationSeconds(cliOption(near, 'health-timeout'));
    for (const problem of healthcheckProblems({ kind: 'CMD-SHELL', args: [cmd], timeoutSeconds })) {
      found.push({ where: `${file}: ${line.trim()}`, problem });
    }
  }
  return found;
}

/** Compose files in the repository (any folder but dependencies, build output and design/, which is a read-only mirror). */
export function findComposeFiles(root) {
  const skip = new Set(['node_modules', '.git', 'design', 'dist', '.stack', '.stack-sso', '.stack-mail', 'artifacts']);
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(join(dir, entry.name));
      } else if (/^(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(entry.name)) {
        files.push(relative(root, join(dir, entry.name)));
      }
    }
  };
  walk(root);
  return files.sort();
}

export function findWorkflowFiles(root) {
  const dir = join(root, '.github', 'workflows');
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => join('.github', 'workflows', name))
    .sort();
}

/** Every problem in the repository at `root`. */
export function checkRepository(root) {
  return [
    ...findComposeFiles(root).flatMap((file) => checkComposeText(readFileSync(join(root, file), 'utf8'), file)),
    ...findWorkflowFiles(root).flatMap((file) => checkWorkflowText(readFileSync(join(root, file), 'utf8'), file)),
  ];
}
