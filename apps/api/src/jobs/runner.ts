// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A tiny runner for the api's own periodic jobs (no extra container): the backup schedule, the daily update check, and later
// the birthday reminders. One timer ticks every minute; each job decides for itself whether it is due, never runs twice at once,
// and an error in one job is logged and never reaches another. Jobs that must not run in two api containers at once take their
// own lock (the backup scheduler does; a duplicate update check is harmless).
//
// The runner remembers, in memory only, when it last started and ended each job and the error the last run ended with (cleaned:
// no configured secret, no email address, at most 300 characters), for the Deployment page. Nothing is stored: a restart starts
// with "not run yet". A job that found nothing due still counts as a run that ended well.
import { cleanError } from '../mail/clean-error.js';

export type JobLog = (level: 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>) => void;

export interface Job {
  name: string;
  /** Called every tick; the job returns quickly when nothing is due. */
  run(now: Date): Promise<void>;
}

/** The last run of one job since the api started. */
export interface JobRecord {
  name: string;
  lastStartedAt: Date | null;
  lastEndedAt: Date | null;
  /** The error the last finished run ended with, cleaned; null when it ended without one (or has not ended yet). */
  lastError: string | null;
}

export interface JobRunner {
  register(job: Job): void;
  /** Every registered job's last run, in the order they were registered. */
  records(): JobRecord[];
  /** One tick, as if the clock said `now`. Resolves when every job that was due has finished. */
  tick(now?: Date): Promise<void>;
  start(): void;
  stop(): void;
  /** No job starts until `resume()`. One that is running is not interrupted: `idle()` waits for it. */
  pause(): void;
  resume(): void;
  /** Resolves true when no job is running, false when `timeoutMs` passed first. */
  idle(timeoutMs: number): Promise<boolean>;
}

export const TICK_MS = 60_000;
/** The first tick comes this long after start, so the api is serving before any job does work. */
export const START_DELAY_MS = 2 * 60_000;

export interface JobRunnerOptions {
  tickMs?: number;
  startDelayMs?: number;
  /** The secrets an error text must never carry (see secretForms); they are replaced before anything is kept. */
  secrets?: string[];
  /** Host names an error text must not show either (the database's): replaced where they stand as a whole name. */
  hosts?: string[];
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A job's error as the Deployment page may show it: any URL that carries a user name or password goes whole, the given hosts are
 * replaced, then the mail cleaner takes out the secrets and every email address, control characters and anything past 300
 * characters.
 */
export function cleanJobError(raw: string, secrets: string[], hosts: string[] = []): string {
  let text = raw.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*@\S*/gi, '[redacted]');
  for (const host of hosts) {
    if (host === '') continue;
    text = text.replace(new RegExp(`(?<![\\w.-])${escapeRegExp(host)}(?![\\w-]|\\.\\w)`, 'gi'), '[database]');
  }
  return cleanError(text, secrets);
}

export function createJobRunner(log: JobLog, options: JobRunnerOptions = {}): JobRunner {
  const jobs: Job[] = [];
  const records = new Map<string, JobRecord>();
  const running = new Set<string>();
  let paused = false;
  let first: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;

  async function tick(now = new Date()): Promise<void> {
    if (paused) return;
    await Promise.all(
      jobs.map(async (job) => {
        if (running.has(job.name)) return;
        running.add(job.name);
        const record = records.get(job.name);
        if (record) record.lastStartedAt = new Date();
        let failure: string | null = null;
        try {
          await job.run(now);
        } catch (error) {
          log('error', `the job "${job.name}" failed`, { reason: error instanceof Error ? error.name : 'unknown' });
          failure = cleanJobError(
            error instanceof Error ? error.message : String(error),
            options.secrets ?? [],
            options.hosts ?? [],
          );
        } finally {
          running.delete(job.name);
          if (record) {
            record.lastEndedAt = new Date();
            record.lastError = failure;
          }
        }
      }),
    );
  }

  return {
    register(job) {
      if (jobs.some((j) => j.name === job.name)) throw new Error(`job "${job.name}" is already registered`);
      jobs.push(job);
      records.set(job.name, { name: job.name, lastStartedAt: null, lastEndedAt: null, lastError: null });
    },
    records() {
      return jobs.map((job) => ({ ...records.get(job.name)! }));
    },
    tick,
    start() {
      first = setTimeout(() => {
        void tick();
        timer = setInterval(() => void tick(), options.tickMs ?? TICK_MS);
        timer.unref();
      }, options.startDelayMs ?? START_DELAY_MS);
      first.unref();
    },
    stop() {
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    async idle(timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (running.size > 0) {
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return true;
    },
  };
}
