import { availableParallelism, cpus } from 'node:os';

/**
 * How many test workers to start: the cores that other work leaves idle, at most all but one and at least one.
 * Parallel worktree builds share one machine, and each test run that starts a worker per core oversubscribes it,
 * so every run slows down and the machine swaps; on an idle machine this is the usual all-but-one.
 */
export function workersFor({
  cores,
  load,
  cap = cores - 1,
}: {
  cores: number;
  load: number;
  cap?: number;
}): number {
  return Math.max(1, Math.min(cap, cores - 1, cores - Math.round(load)));
}

type CpuTimes = readonly { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[];

/** How many cores were busy between two `os.cpus()` readings, from the share of time the cores spent idle in between. */
export function busyCores(before: CpuTimes, after: CpuTimes): number {
  let all = 0;
  let idle = 0;
  after.forEach(({ times: t }, i) => {
    const was = before[i]?.times;
    if (was === undefined) return;
    all += t.user + t.nice + t.sys + t.idle + t.irq - (was.user + was.nice + was.sys + was.idle + was.irq);
    idle += t.idle - was.idle;
  });
  return all > 0 ? ((all - idle) / all) * after.length : 0;
}

/**
 * How long `workersNow` watches the cores: long enough to see work that keeps running, such as another worktree's
 * tests, and short enough not to hold up the run it starts.
 */
const SAMPLE_MS = 250;

/**
 * The busy cores that `busyCoresNow` reports without watching, when set: scripts/parallel.ts measures them once before
 * it starts scripts side by side, so that those scripts do not count each other as other work.
 */
export const BUSY_CORES_ENV = 'WORKERS_BUSY_CORES';

/**
 * How many cores are busy: the cores busy over the next 250 ms, or the reading scripts/parallel.ts passed down.
 * Not the one-minute load average, which still counts work that just ended: `pnpm verify` runs the end-to-end tests
 * right after its own checks and build, which load every core, and by that average would leave them one worker.
 */
export function busyCoresNow(): number {
  const raw = process.env[BUSY_CORES_ENV]?.trim();
  const given = raw ? Number(raw) : Number.NaN;
  if (Number.isFinite(given) && given >= 0) return given;
  const before = cpus();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SAMPLE_MS);
  return busyCores(before, cpus());
}

/** `workersFor` on this machine now, from its core count and `busyCoresNow`. */
export const workersNow = (cap?: number): number =>
  workersFor({
    cores: availableParallelism(),
    load: busyCoresNow(),
    ...(cap === undefined ? {} : { cap }),
  });
