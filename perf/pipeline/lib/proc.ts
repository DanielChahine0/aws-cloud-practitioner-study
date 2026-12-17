/**
 * Runs one timed command at a time on an idle machine: waits until no foreign build or test process runs and the load
 * has settled, times the command under /usr/bin/time -l (wall, user and sys CPU of the whole process tree, peak RSS),
 * timestamps every output line, and samples every process once a second to tell whether something else loaded the
 * machine during the sample.
 */
import { execFile, spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { round, sum } from './stats.ts';

const exec = promisify(execFile);

export interface ProcRow {
  pid: number;
  ppid: number;
  /** Recent CPU use, in % of one core (a decaying average). */
  cpu: number;
  /** CPU time used since the process started, in seconds. */
  cpuTimeS: number;
  command: string;
}

/** `ps` CPU time: [d-][hh:]mm:ss.ss. */
function cpuTime(text: string): number {
  const [days, rest] = text.includes('-') ? text.split('-') : ['0', text];
  const parts = (rest ?? '').split(':').map(Number);
  return Number(days) * 86400 + parts.reduce((s, p) => s * 60 + p, 0);
}

export async function processes(): Promise<ProcRow[]> {
  const { stdout } = await exec('ps', ['-Ao', 'pid=,ppid=,pcpu=,time=,command='], {
    maxBuffer: 32 * 1024 * 1024,
  });
  const rows: ProcRow[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+([\d:.-]+)\s+(.*)$/.exec(line);
    if (m === null) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      cpu: Number(m[3]),
      cpuTimeS: cpuTime(m[4] as string),
      command: m[5] ?? '',
    });
  }
  return rows;
}

/**
 * WebKit's content, networking and GPU processes are XPC services that launchd starts, so they are not children of the
 * Playwright WebKit host that uses them: /usr/bin/time does not count their CPU, and they look like foreign load.
 */
const WEBKIT_HOST = /ms-playwright\/webkit-\d+\/(pw_run\.sh|Playwright\.app)/;
const WEBKIT_XPC = /ms-playwright\/webkit-\d+\/com\.apple\.WebKit\.|^\(com\.apple\.WebKit/;

/**
 * macOS's own processes (WindowServer, fseventsd, Spotlight, crash reporting, logging) and exiting ones, shown as
 * `(name)`. They react to the timed command itself (file writes, browser windows), so their CPU is recorded but does not
 * make a sample foreign-loaded; user processes (another agent's build or tests, apps) do.
 */
const SYSTEM = /^(\/System\/|\/usr\/(libexec|sbin|bin)\/|\/sbin\/|\/Library\/Apple\/|\(|kernel_task)/;

/** The pids of `root` and everything under it. */
export function subtree(rows: readonly ProcRow[], root: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid]);
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.pop() as number;
    for (const child of children.get(pid) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return seen;
}

/** The pids of this harness and its ancestors (the shell and the agent that started it), never counted as foreign. */
function selfAndAncestors(rows: readonly ProcRow[]): Set<number> {
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const out = new Set<number>();
  let pid: number | undefined = process.pid;
  while (pid !== undefined && pid > 1 && !out.has(pid)) {
    out.add(pid);
    pid = parent.get(pid);
  }
  return out;
}

/** Build and test processes that would compete for the CPU; `perf/run.ts` (the API benchmark) always blocks. */
const HEAVY: readonly { name: string; pattern: RegExp }[] = [
  { name: 'perf/run.ts', pattern: /perf\/run\.ts/ },
  { name: 'vitest', pattern: /vitest/ },
  { name: 'playwright', pattern: /playwright/ },
  { name: 'vite', pattern: /vite\/bin\/vite\.js|\.bin\/vite\b|\bvite (build|preview|dev)\b/ },
  { name: 'tsc', pattern: /\/tsc\b|\btsc --|tsgo|typescript\/lib\/tsc/ },
  { name: 'biome', pattern: /@biomejs\/cli|\bbiome (check|lint|format|ci)\b/ },
  { name: 'wrangler', pattern: /wrangler|workerd/ },
  { name: 'pnpm install', pattern: /pnpm(\.cjs)? (install|i|add)\b/ },
];

export interface Blocker {
  pid: number;
  kind: string;
  cpu: number;
  command: string;
}

/** Foreign heavy processes: perf/run.ts whatever it does, the others only while they use the CPU. */
export async function blockers(ours: ReadonlySet<number> = new Set()): Promise<Blocker[]> {
  const rows = await processes();
  const self = selfAndAncestors(rows);
  const mine = new Set([...ours, ...subtree(rows, process.pid)]);
  const out: Blocker[] = [];
  for (const row of rows) {
    if (self.has(row.pid) || mine.has(row.pid) || /^(\/bin\/)?ps /.test(row.command)) continue;
    const kind = HEAVY.find((h) => h.pattern.test(row.command));
    if (kind === undefined) continue;
    if (kind.name === 'perf/run.ts' || row.cpu >= 5) {
      out.push({ pid: row.pid, kind: kind.name, cpu: row.cpu, command: row.command.slice(0, 160) });
    }
  }
  return out;
}

export interface IdleOptions {
  /** The highest one-minute load average at which a sample may start. */
  maxLoad: number;
  /** Give up after this long, so a stuck foreign process cannot hang the harness forever. */
  timeoutS: number;
  log: (line: string) => void;
}

export interface IdleState {
  waitedS: number;
  load: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until no foreign heavy process runs and the one-minute load is at most `maxLoad`. */
export async function waitIdle({ maxLoad, timeoutS, log }: IdleOptions): Promise<IdleState> {
  const start = Date.now();
  let lastReport = 0;
  for (;;) {
    const found = await blockers();
    const load = loadavg()[0] ?? 0;
    if (found.length === 0 && load <= maxLoad)
      return { waitedS: round((Date.now() - start) / 1000, 1), load };
    const waited = (Date.now() - start) / 1000;
    if (waited > timeoutS) {
      throw new Error(
        `the machine did not go idle in ${timeoutS} s (load ${load.toFixed(2)}; ${found
          .map((b) => `${b.kind} ${b.pid} ${b.cpu}%`)
          .join(', ')})`,
      );
    }
    if (Date.now() - lastReport > 60_000) {
      lastReport = Date.now();
      const why =
        found.length > 0 ? found.map((b) => `${b.kind} (pid ${b.pid}, ${b.cpu}% CPU)`).join(', ') : '';
      log(
        `waiting for an idle machine: load ${load.toFixed(2)} (max ${maxLoad})${why ? `; busy: ${why}` : ''}`,
      );
    }
    await sleep(found.length > 0 ? 10_000 : 3_000);
  }
}

export interface Line {
  /** Seconds since the command started. */
  t: number;
  stream: 'out' | 'err';
  text: string;
}

export interface Foreign {
  /** Mean and peak CPU of every process outside the timed command, in % of one core. */
  meanCpu: number;
  maxCpu: number;
  /** The mean split into user processes (what decides a discard) and macOS system processes. */
  userMeanCpu: number;
  systemMeanCpu: number;
  /** The busiest foreign processes, by mean CPU. */
  top: string[];
}

export interface Timed {
  startedAt: string;
  wallS: number;
  userS: number | null;
  sysS: number | null;
  cpuS: number | null;
  maxRssMb: number | null;
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  loadBefore: number;
  loadAfter: number;
  foreign: Foreign;
  /** CPU time of the WebKit XPC processes the command's browsers used, which /usr/bin/time cannot see. */
  webkitXpcCpuS: number;
  /** cpuS plus webkitXpcCpuS: all the CPU the command used. */
  totalCpuS: number | null;
  /** The most processes the command had at once, and the most `node` ones (Vitest forks a worker per process). */
  peakProcs: number;
  peakNodeProcs: number;
  lines: Line[];
}

export interface TimedOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  logFile: string;
  timeoutS: number;
}

/** The fields /usr/bin/time -l writes. */
function parseRusage(text: string): { realS: number; userS: number; sysS: number; maxRssMb: number } | null {
  const times = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(text);
  const rss = /(\d+)\s+maximum resident set size/.exec(text);
  if (times === null) return null;
  return {
    realS: Number(times[1]),
    userS: Number(times[2]),
    sysS: Number(times[3]),
    maxRssMb: rss === null ? Number.NaN : round(Number(rss[1]) / 2 ** 20, 1),
  };
}

/**
 * The process groups of the commands running now, stopped with the harness so no server or browser outlives it: first
 * an interrupt, which lets Playwright stop its webServer (a process group of its own), then a kill.
 */
const groups = new Set<number>();
let stopping = false;
const signalGroups = (signal: NodeJS.Signals): void => {
  for (const pgid of groups) {
    try {
      process.kill(-pgid, signal);
    } catch {}
  }
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    signalGroups('SIGINT');
    setTimeout(() => {
      signalGroups('SIGKILL');
      process.exit(130);
    }, 5000);
  });
}

/** Stops whatever still listens on `port` (a webServer a failed run left behind); returns the pids it stopped. */
export async function freePort(port: number): Promise<number[]> {
  const pids = await exec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']).then(
    ({ stdout }) =>
      stdout
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map(Number),
    () => [] as number[],
  );
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  return pids;
}

/** Runs `cmd args` under /usr/bin/time -l and returns its timings, its timestamped output and the foreign load. */
export async function timed(cmd: string, args: readonly string[], options: TimedOptions): Promise<Timed> {
  mkdirSync(dirname(options.logFile), { recursive: true });
  const rusageFile = `${options.logFile}.rusage`;
  rmSync(rusageFile, { force: true });
  const log = createWriteStream(options.logFile);
  const lines: Line[] = [];
  const loadBefore = loadavg()[0] ?? 0;
  // WebKit XPC processes that exist already belong to someone else, or to an earlier sample.
  const xpcBefore = new Map(
    (await processes().catch(() => []))
      .filter((r) => WEBKIT_XPC.test(r.command))
      .map((r) => [r.pid, r.cpuTimeS]),
  );
  const xpcCpu = new Map<number, number>();
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const child = spawn('/usr/bin/time', ['-l', '-o', rusageFile, cmd, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env, FORCE_COLOR: '0', NO_COLOR: '1', CI: undefined },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  if (child.pid !== undefined) groups.add(child.pid);
  const onLine = (stream: 'out' | 'err') => (text: string) => {
    const t = (performance.now() - t0) / 1000;
    lines.push({ t, stream, text });
    log.write(`${t.toFixed(3).padStart(9)} ${stream} ${text}\n`);
  };
  createInterface({ input: child.stdout }).on('line', onLine('out'));
  createInterface({ input: child.stderr }).on('line', onLine('err'));

  // Twice a second (about 2% of one core): the CPU of every foreign process, how many processes the command runs,
  // and the CPU time of its WebKit XPC processes, which live as long as a page, so a coarser look would miss more.
  const foreignSamples: number[] = [];
  const userSamples: number[] = [];
  const foreignBy = new Map<string, number[]>();
  let peakProcs = 0;
  let peakNodeProcs = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await sleep(500);
      if (!sampling || child.pid === undefined) break;
      const rows = await processes().catch(() => []);
      const self = selfAndAncestors(rows);
      const mine = subtree(rows, child.pid);
      // WebKit XPC processes are ours while only our command runs a Playwright WebKit.
      const ownsWebkit = rows.some((r) => mine.has(r.pid) && WEBKIT_HOST.test(r.command));
      const otherWebkit = rows.some((r) => !mine.has(r.pid) && WEBKIT_HOST.test(r.command));
      if (ownsWebkit && !otherWebkit) {
        for (const r of rows) {
          if (!WEBKIT_XPC.test(r.command) || mine.has(r.pid)) continue;
          mine.add(r.pid);
          const used = r.cpuTimeS - (xpcBefore.get(r.pid) ?? 0);
          xpcCpu.set(r.pid, Math.max(xpcCpu.get(r.pid) ?? 0, used));
        }
      }
      const foreign = rows.filter(
        (r) => !mine.has(r.pid) && !self.has(r.pid) && !/^(\/bin\/)?ps /.test(r.command),
      );
      foreignSamples.push(sum(foreign.map((r) => r.cpu)));
      userSamples.push(sum(foreign.filter((r) => !SYSTEM.test(r.command)).map((r) => r.cpu)));
      for (const r of foreign) {
        if (r.cpu < 1) continue;
        const key = r.command.slice(0, 100);
        foreignBy.set(key, [...(foreignBy.get(key) ?? []), r.cpu]);
      }
      const own = rows.filter((r) => mine.has(r.pid));
      peakProcs = Math.max(peakProcs, own.length);
      peakNodeProcs = Math.max(peakNodeProcs, own.filter((r) => /(^|\/)node\b/.test(r.command)).length);
    }
  })();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
    }
  }, options.timeoutS * 1000);
  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => child.on('close', (c, s) => resolve({ code: c, signal: s })),
  );
  const wallS = (performance.now() - t0) / 1000;
  clearTimeout(timer);
  sampling = false;
  await sampler;
  await new Promise<void>((resolve) => log.end(resolve));
  // Whatever the command left behind in its process group (a preview server, a browser) goes now.
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
    groups.delete(child.pid);
  }
  let rusage: ReturnType<typeof parseRusage> = null;
  try {
    rusage = parseRusage(readFileSync(rusageFile, 'utf8'));
  } catch {}
  const samples = foreignSamples.length > 0 ? foreignSamples : [0];
  const users = userSamples.length > 0 ? userSamples : [0];
  const top = [...foreignBy.entries()]
    .map(([command, cpus]) => ({ command, mean: sum(cpus) / samples.length }))
    .sort((a, b) => b.mean - a.mean)
    .slice(0, 3)
    .map((p) => `${p.mean.toFixed(0)}% ${p.command}`);
  return {
    startedAt,
    wallS: round(wallS, 3),
    userS: rusage?.userS ?? null,
    sysS: rusage?.sysS ?? null,
    cpuS: rusage === null ? null : round(rusage.userS + rusage.sysS, 2),
    webkitXpcCpuS: round(sum([...xpcCpu.values()]), 2),
    totalCpuS: rusage === null ? null : round(rusage.userS + rusage.sysS + sum([...xpcCpu.values()]), 2),
    maxRssMb: rusage?.maxRssMb ?? null,
    exitCode: code ?? -1,
    signal,
    timedOut,
    loadBefore: round(loadBefore),
    loadAfter: round(loadavg()[0] ?? 0),
    foreign: {
      meanCpu: round(sum(samples) / samples.length, 1),
      maxCpu: round(Math.max(...samples), 1),
      userMeanCpu: round(sum(users) / users.length, 1),
      systemMeanCpu: round((sum(samples) - sum(users)) / samples.length, 1),
      top,
    },
    peakProcs,
    peakNodeProcs,
    lines,
  };
}

/** Runs a command to completion for setup (untimed), throwing with its output when it fails. */
export async function run(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string | undefined> = {},
): Promise<string> {
  try {
    const { stdout } = await exec(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      maxBuffer: 256 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string };
    throw new Error(
      `${cmd} ${args.join(' ')} failed in ${cwd}: ${e.message}\n${e.stderr ?? ''}${e.stdout ?? ''}`,
    );
  }
}

/** `run`, returning '' instead of throwing. */
export const quiet = (cmd: string, args: readonly string[], cwd: string): Promise<string> =>
  run(cmd, args, cwd).then(
    (out) => out.trim(),
    () => '',
  );

export const cores = availableParallelism();
export const logPath = (work: string, label: string, step: string, i: number): string =>
  join(work, 'logs', label, `${step}-${i}.log`);
