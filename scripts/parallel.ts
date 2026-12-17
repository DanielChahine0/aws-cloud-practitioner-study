/**
 * `node scripts/parallel.ts <script>...`: runs package.json scripts at the same time and fails when any of them fails.
 * `pnpm check` and `pnpm verify` use it, so checks that do not depend on each other share the cores instead of waiting
 * in line (perf/PIPELINE-FAST.md).
 * Every script runs to its end, so one run reports every failure, not only the first.
 * A script's output is held back and printed whole when it ends, so the logs of two scripts never interleave; a line
 * with each script's result and time comes last.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { BUSY_CORES_ENV, busyCoresNow } from './lib/workers.ts';

interface Outcome {
  name: string;
  ok: boolean;
  /** "exit 1", "killed by SIGTERM" or "could not start: ...", when the script failed. */
  why: string;
  seconds: number;
  output: Buffer;
}

const names = process.argv.slice(2);
const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>;
};
if (names.length === 0) {
  console.error('usage: node scripts/parallel.ts <package.json script>...');
  process.exit(2);
}
for (const name of names) {
  if (scripts[name] === undefined) {
    console.error(`parallel: package.json has no script '${name}'`);
    process.exit(2);
  }
}

// The scripts write to a pipe, not the terminal, so they would drop their colors unless asked to keep them.
const color =
  process.stdout.isTTY && process.env.FORCE_COLOR === undefined && process.env.NO_COLOR === undefined
    ? { FORCE_COLOR: '1' }
    : {};

// Scripts that start side by side would each count the others' start-up as other work and start fewer test workers,
// so they all get one reading of the busy cores, taken before any of them starts (scripts/lib/workers.ts), plus one
// core for each sibling: a test runner that took every core would starve them, and its timing tests with them (Vitest
// beside content:validate failed the replay cost regression test). A run started by one of these scripts adds its own
// siblings to the reading it inherits.
const busy = { [BUSY_CORES_ENV]: (busyCoresNow() + names.length - 1).toFixed(2) };

/** The scripts still running; each leads a process group of its own, so a stop reaches the whole tree. */
const running = new Set<ChildProcess>();

function run(name: string): Promise<Outcome> {
  const started = performance.now();
  const seconds = (): number => (performance.now() - started) / 1000;
  const output: Buffer[] = [];
  // pnpm's silent reporter drops its "$ command" echo and its own failure line; the script's output stays whole.
  const child = spawn('pnpm', ['--reporter=silent', 'run', name], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    env: { ...process.env, ...color, ...busy },
  });
  running.add(child);
  child.stdout?.on('data', (chunk: Buffer) => output.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => output.push(chunk));
  return new Promise((resolve) => {
    const done = (ok: boolean, why: string): void => {
      running.delete(child);
      resolve({ name, ok, why, seconds: seconds(), output: Buffer.concat(output) });
    };
    child.on('error', (error) => done(false, `could not start: ${error.message}`));
    child.on('close', (code, signal) =>
      done(code === 0, signal === null ? `exit ${code}` : `killed by ${signal}`),
    );
  });
}

const s = (seconds: number): string => `${seconds.toFixed(1)} s`;
const mark = (o: Outcome): string => (o.ok ? '✓' : `✗ ${o.why}`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    const stop = (sig: NodeJS.Signals): void => {
      for (const child of running) {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, sig);
        } catch {}
      }
    };
    stop(signal);
    setTimeout(() => stop('SIGKILL'), 5000).unref();
  });
}

const started = performance.now();
console.log(`parallel: running ${names.join(', ')} at the same time`);
const outcomes = await Promise.all(
  names.map(async (name) => {
    const outcome = await run(name);
    process.stdout.write(`\n━━ ${name} ${mark(outcome)} in ${s(outcome.seconds)} ━━\n`);
    process.stdout.write(outcome.output);
    return outcome;
  }),
);

const failed = outcomes.filter((o) => !o.ok);
console.log(
  `\nparallel: ${outcomes.map((o) => `${o.name} ${mark(o)} ${s(o.seconds)}`).join(', ')}; ` +
    `${s((performance.now() - started) / 1000)} in all`,
);
if (failed.length > 0) console.error(`parallel: ${failed.map((o) => o.name).join(', ')} failed`);
// Not process.exit(): on macOS a write to a pipe is asynchronous, and exiting at once could cut the output short.
process.exitCode = failed.length > 0 || stopping ? 1 : 0;
