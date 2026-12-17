/**
 * `pnpm perf:pipeline`: times the build, test and deploy pipeline, step by step and end to end, on an idle machine, and
 * reads the GitHub Actions history, so a later run can be compared with this one (perf/PIPELINE-BASELINE.md).
 *
 *   pnpm perf:pipeline run [--label before] [--only a,b] [--skip a,b] [--samples N] [--work DIR] [--port 4417]
 *                          [--max-load 3] [--max-foreign 100] [--retries 3] [--merge] [--reuse-tree] [--in-place]
 *                          [--no-ci]
 *   pnpm perf:pipeline ci [--label before] [--work DIR]
 *   pnpm perf:pipeline report perf/results/pipeline-before.json
 *   pnpm perf:pipeline compare perf/results/pipeline-before.json perf/results/pipeline-after.json
 *   pnpm perf:pipeline steps
 *
 * The steps run in a snapshot of the working tree (a clone of HEAD plus every uncommitted change) under the work
 * directory, with its own node_modules from the same pnpm store, so the real dist/ and node_modules are never touched
 * and another agent's edits during the run cannot change what is measured; --in-place measures the checkout itself.
 * Before every sample it waits until no foreign build or test process runs and the one-minute load is at most
 * --max-load; a sample during which other user processes (not macOS's own, which react to the command itself) used
 * more than --max-foreign % of a core on average is discarded and redone.
 * It never commits, pushes, deploys, or triggers or re-runs a workflow.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type CiSummary, collectCi } from './lib/ci.ts';
import { type Environment, environment } from './lib/env.ts';
import { cores, freePort, logPath, run, type Timed, timed, waitIdle } from './lib/proc.ts';
import { type Stats, stats, statsOf } from './lib/stats.ts';
import { type Ctx, STEPS, type StepDef } from './lib/steps.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');
const RESULTS = join(ROOT, 'perf', 'results');

const log = (line: string): void => {
  process.stdout.write(`[pipeline ${new Date().toISOString().slice(11, 19)}] ${line}\n`);
};

export interface Sample extends Omit<Timed, 'lines'> {
  i: number;
  ok: boolean;
  /** Why the sample is left out of the stats (foreign load), or null. */
  discarded: string | null;
  idleWaitS: number;
  cleared: string[];
  metrics: Record<string, unknown>;
  log: string;
  /** The last lines of output of a failed sample. */
  tail?: string[];
}

export interface StepResult {
  name: string;
  title: string;
  command: string;
  network: boolean;
  profile: boolean;
  samples: Sample[];
  /** Over the samples that passed and were not discarded. */
  stats: Record<
    'wallS' | 'cpuS' | 'totalCpuS' | 'userS' | 'sysS' | 'maxRssMb' | 'loadBefore' | 'foreignCpu',
    Stats
  >;
  failures: { i: number; exitCode: number; timedOut: boolean; tail: string[]; tests?: unknown }[];
  /** Per Vitest file, the median seconds Vitest reports for it. */
  vitestFiles?: Record<string, number>;
  /** Per Playwright test, its durations over the samples. */
  e2eTests?: Record<string, Stats>;
}

export interface Results {
  harness: 1;
  label: string;
  createdAt: string;
  updatedAt: string;
  command: string;
  options: Record<string, unknown>;
  tree: { mode: 'snapshot' | 'in-place'; path: string; head: string; copied: number; removed: number };
  environment: Environment | null;
  steps: Record<string, StepResult>;
  ci: CiSummary | null;
}

const resultsPath = (label: string): string => join(RESULTS, `pipeline-${label}.json`);

/** Writes the results, laid out as Biome formats JSON, so `pnpm lint` stays clean with them in the tree. */
function save(results: Results): void {
  mkdirSync(RESULTS, { recursive: true });
  results.updatedAt = new Date().toISOString();
  const path = resultsPath(results.label);
  writeFileSync(path, `${JSON.stringify(results, null, 2)}\n`);
  execFileSync('pnpm', ['exec', 'biome', 'format', '--write', path], { cwd: ROOT, stdio: 'ignore' });
}

function load(label: string): Results | null {
  const path = resultsPath(label);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Results) : null;
}

const lines = (text: string): string[] => text.split('\0').filter((l) => l !== '');

/** Copies the working tree of the repository to `dest`: a clone of HEAD, then every uncommitted change on top. */
async function snapshot(dest: string): Promise<{ head: string; copied: number; removed: number }> {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  const head = (await run('git', ['rev-parse', 'HEAD'], ROOT)).trim();
  await run('git', ['clone', '--quiet', '--no-checkout', ROOT, dest], dirname(dest));
  await run('git', ['checkout', '--quiet', '--detach', head], dest);
  const changed = [
    ...lines(await run('git', ['diff', '--name-only', '-z', 'HEAD'], ROOT)),
    ...lines(await run('git', ['ls-files', '-z', '--others', '--exclude-standard'], ROOT)),
  ];
  let copied = 0;
  let removed = 0;
  for (const file of new Set(changed)) {
    const from = join(ROOT, file);
    const to = join(dest, file);
    if (existsSync(from)) {
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to);
      copied++;
    } else {
      rmSync(to, { force: true });
      removed++;
    }
  }
  return { head: head.slice(0, 7), copied, removed };
}

async function ensure(step: StepDef, ctx: Ctx): Promise<void> {
  if (step.needs.includes('modules') && !existsSync(join(ctx.tree, 'node_modules', '.modules.yaml'))) {
    log('installing node_modules in the tree (untimed)');
    await run('pnpm', ['install', '--frozen-lockfile'], ctx.tree);
  }
  if (step.needs.includes('dist') && !existsSync(join(ctx.tree, 'dist', 'index.html'))) {
    log('building dist/ in the tree (untimed)');
    await run('pnpm', ['build'], ctx.tree);
  }
}

const describe = (c: { cmd: string; args: string[]; env?: Record<string, string> }): string =>
  [
    ...Object.entries(c.env ?? {})
      .filter(([k]) => k !== 'PLAYWRIGHT_JSON_OUTPUT_FILE')
      .map(([k, v]) => `${k}=${v}`),
    c.cmd,
    ...c.args,
  ].join(' ');

function stepStats(samples: readonly Sample[]): StepResult['stats'] {
  const good = samples.filter((s) => s.ok && s.discarded === null);
  return {
    wallS: statsOf(good, (s) => s.wallS),
    cpuS: statsOf(good, (s) => s.cpuS),
    totalCpuS: statsOf(good, (s) => s.totalCpuS ?? s.cpuS),
    userS: statsOf(good, (s) => s.userS),
    sysS: statsOf(good, (s) => s.sysS),
    maxRssMb: statsOf(good, (s) => s.maxRssMb),
    loadBefore: statsOf(good, (s) => s.loadBefore),
    foreignCpu: statsOf(good, (s) => s.foreign.userMeanCpu ?? s.foreign.meanCpu),
  };
}

/** Moves the bulky per-file and per-test lists out of the samples into one median per file or test. */
function aggregate(result: StepResult): void {
  const files = new Map<string, number[]>();
  const tests = new Map<string, number[]>();
  for (const s of result.samples) {
    const v = s.metrics.vitest as { fileS?: Record<string, number> } | undefined;
    if (v?.fileS !== undefined) {
      for (const [f, sec] of Object.entries(v.fileS)) files.set(f, [...(files.get(f) ?? []), sec]);
      delete v.fileS;
    }
    const e = s.metrics.e2e as
      | { tests?: { id: string; project: string; durationS: number }[] }
      | null
      | undefined;
    if (e?.tests !== undefined) {
      for (const t of e.tests) {
        const key = `[${t.project}] ${t.id}`;
        tests.set(key, [...(tests.get(key) ?? []), t.durationS]);
      }
      delete e.tests;
    }
  }
  if (files.size > 0) {
    result.vitestFiles = Object.fromEntries(
      [...files.entries()].map(([f, v]) => [f, stats(v).p50] as const).sort((a, b) => b[1] - a[1]),
    );
  }
  if (tests.size > 0) {
    result.e2eTests = Object.fromEntries(
      [...tests.entries()].map(([t, v]) => [t, stats(v)] as const).sort((a, b) => b[1].p50 - a[1].p50),
    );
  }
}

async function measure(step: StepDef, ctx: Ctx, n: number, opts: RunOptions): Promise<StepResult> {
  await ensure(step, ctx);
  const sample0 = step.command(ctx, 0);
  const result: StepResult = {
    name: step.name,
    title: step.title,
    command: describe(sample0),
    network: step.network ?? false,
    profile: step.profile ?? false,
    samples: [],
    stats: stepStats([]),
    failures: [],
  };
  let valid = 0;
  for (let i = 0; valid < n && i < n + opts.retries; i++) {
    let idle = await waitIdle({ maxLoad: opts.maxLoad, timeoutS: opts.idleTimeoutS, log });
    const cleared = (await step.before?.(ctx, i)) ?? [];
    if (cleared.length > 0)
      idle = await waitIdle({ maxLoad: opts.maxLoad, timeoutS: opts.idleTimeoutS, log });
    const command = step.command(ctx, i);
    const file = logPath(ctx.work, ctx.label, step.name, i);
    log(`${step.name} ${i + 1}/${n}: ${describe(command)} (load ${idle.load.toFixed(2)})`);
    const t = await timed(command.cmd, command.args, {
      cwd: command.cwd ?? ctx.tree,
      env: command.env ?? {},
      logFile: file,
      timeoutS: opts.sampleTimeoutS,
    });
    for (const port of [ctx.port, ctx.port + 1]) {
      const left = await freePort(port);
      if (left.length > 0)
        log(`  stopped pids ${left.join(', ')} still listening on port ${port} after the sample`);
    }
    let metrics: Record<string, unknown> = {};
    try {
      metrics = step.extract?.(ctx, t, i) ?? {};
    } catch (error) {
      metrics = { extractError: String(error) };
    }
    const ok = t.exitCode === 0 && !t.timedOut;
    const discarded =
      t.foreign.userMeanCpu > opts.maxForeign
        ? `other user processes used ${t.foreign.userMeanCpu}% of a core on average (max ${opts.maxForeign}): ${t.foreign.top.join('; ')}`
        : null;
    const { lines: output, ...rest } = t;
    const sample: Sample = {
      ...rest,
      i,
      ok,
      discarded,
      idleWaitS: idle.waitedS,
      cleared,
      metrics,
      log: file,
    };
    if (!ok) {
      // The repo bans the em dash in every file (content rule R8), and tools such as Vitest print it.
      sample.tail = output.slice(-60).map((l) => l.text.replaceAll('\u2014', '-'));
      const e2e = metrics.e2e as { failures?: unknown } | null | undefined;
      result.failures.push({
        i,
        exitCode: t.exitCode,
        timedOut: t.timedOut,
        tail: sample.tail,
        ...(e2e?.failures === undefined ? {} : { tests: e2e.failures }),
      });
    }
    result.samples.push(sample);
    if (ok && discarded === null) valid++;
    log(
      `  ${ok ? 'ok' : `FAILED (exit ${t.exitCode}${t.timedOut ? ', timed out' : ''})`} ${t.wallS.toFixed(2)} s wall, ` +
        `${t.cpuS ?? '?'} s CPU${t.webkitXpcCpuS > 0 ? ` (+${t.webkitXpcCpuS} s WebKit XPC)` : ''}, peak ${t.maxRssMb ?? '?'} MB, foreign ${t.foreign.userMeanCpu}% user + ${t.foreign.systemMeanCpu}% system` +
        `${discarded === null ? '' : ' - DISCARDED, other load'}`,
    );
    opts.onSample(result);
  }
  await step.after?.(ctx);
  result.stats = stepStats(result.samples);
  aggregate(result);
  return result;
}

interface RunOptions {
  maxLoad: number;
  maxForeign: number;
  retries: number;
  idleTimeoutS: number;
  sampleTimeoutS: number;
  onSample: (partial: StepResult) => void;
}

async function runCommand(values: Record<string, string | boolean | undefined>): Promise<void> {
  const label = String(values.label ?? 'before');
  const work = resolve(String(values.work ?? join(tmpdir(), 'ccp-pipeline')));
  const inPlace = values['in-place'] === true;
  const tree = inPlace ? ROOT : join(work, 'tree');
  const only = values.only === undefined ? null : String(values.only).split(',');
  const skip = values.skip === undefined ? [] : String(values.skip).split(',');
  for (const name of [...(only ?? []), ...skip]) {
    if (!STEPS.some((s) => s.name === name)) throw new Error(`no step '${name}' (pnpm perf:pipeline steps)`);
  }
  const selected = STEPS.filter((s) => (only === null || only.includes(s.name)) && !skip.includes(s.name));
  const previous = values.merge === true ? load(label) : null;

  let treeInfo: Results['tree'] = previous?.tree ?? {
    mode: 'in-place',
    path: ROOT,
    head: '',
    copied: 0,
    removed: 0,
  };
  if (!inPlace && !(values['reuse-tree'] === true && existsSync(join(tree, '.git')))) {
    log(`snapshotting the working tree into ${tree}`);
    treeInfo = { mode: 'snapshot', path: tree, ...(await snapshot(tree)) };
  } else if (inPlace) {
    treeInfo = { mode: 'in-place', path: ROOT, head: '', copied: 0, removed: 0 };
  }

  const results: Results = previous ?? {
    harness: 1,
    label,
    createdAt: new Date().toISOString(),
    updatedAt: '',
    command: '',
    options: {},
    tree: treeInfo,
    environment: null,
    steps: {},
    ci: null,
  };
  results.tree = treeInfo;
  results.command = `node perf/pipeline/run.ts ${process.argv.slice(2).join(' ')}`;
  const options = {
    maxLoad: Number(values['max-load'] ?? 3),
    maxForeign: Number(values['max-foreign'] ?? 100),
    retries: Number(values.retries ?? 3),
    idleTimeoutS: Number(values['idle-timeout'] ?? 1800),
    sampleTimeoutS: Number(values['sample-timeout'] ?? 3600),
    port: Number(values.port ?? 4417),
    samples: values.samples === undefined ? null : Number(values.samples),
  };
  results.options = { ...results.options, ...options, work, cores };

  if (values['no-ci'] !== true) {
    log('reading the GitHub Actions history');
    results.ci = await collectCi(ROOT, work, log);
    save(results);
  }

  const ctx: Ctx = {
    root: ROOT,
    work,
    tree,
    label,
    port: options.port,
    reports: join(work, 'reports', label),
    log,
    snapshot: async (dest) => {
      await snapshot(dest);
    },
    slowestE2e: (count) => {
      const locations = Object.keys(results.steps.e2e?.e2eTests ?? {})
        .map((key) => /^\[[^\]]+\] (\S+?:\d+) /.exec(key)?.[1])
        .filter((l): l is string => l !== undefined)
        .map((l) => `tests/${l}`);
      const unique = [...new Set(locations)].slice(0, count);
      if (unique.length === 0) throw new Error('e2e-longest-solo needs the e2e step measured first');
      return unique;
    },
  };
  mkdirSync(ctx.reports, { recursive: true });

  for (const step of selected) {
    const n = options.samples ?? step.samples;
    log(`== ${step.name}: ${step.title} (${n} sample${n === 1 ? '' : 's'})`);
    const result = await measure(step, ctx, n, {
      ...options,
      onSample: (partial) => {
        results.steps[step.name] = { ...partial, stats: stepStats(partial.samples) };
        save(results);
      },
    });
    results.steps[step.name] = result;
    if (results.environment === null && existsSync(join(tree, 'node_modules'))) {
      results.environment = await environment(ROOT, tree);
    }
    save(results);
    const s = result.stats.wallS;
    log(
      `   ${step.name}: n ${s.n}, min ${s.min}, p50 ${s.p50}, p95 ${s.p95}, max ${s.max}, mean ${s.mean} s`,
    );
  }
  results.environment ??= await environment(ROOT, tree);
  save(results);
  log(`wrote ${resultsPath(label)}`);
}

async function ciCommand(values: Record<string, string | boolean | undefined>): Promise<void> {
  const label = String(values.label ?? 'before');
  const work = resolve(String(values.work ?? join(tmpdir(), 'ccp-pipeline')));
  const results: Results = load(label) ?? {
    harness: 1,
    label,
    createdAt: new Date().toISOString(),
    updatedAt: '',
    command: '',
    options: { work, cores },
    tree: { mode: 'in-place', path: ROOT, head: '', copied: 0, removed: 0 },
    environment: null,
    steps: {},
    ci: null,
  };
  results.ci = await collectCi(ROOT, work, log);
  save(results);
  log(`wrote the CI history to ${resultsPath(label)}`);
}

const fmt = (x: number): string => (Number.isFinite(x) ? (x >= 100 ? x.toFixed(0) : x.toFixed(2)) : '-');

/** Markdown tables of one result file. */
function report(path: string): string {
  const r = JSON.parse(readFileSync(path, 'utf8')) as Results;
  const out: string[] = [`## ${r.label} (${r.createdAt})`, ''];
  out.push('| Step | n | min | p50 | p95/max | mean | CPU-s p50 | peak RSS MB | load at start |');
  out.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of Object.values(r.steps)) {
    const w = s.stats.wallS;
    out.push(
      `| ${s.name}${s.network ? ' (network)' : ''}${s.profile ? ' (profile)' : ''} | ${w.n} | ${fmt(w.min)} | ${fmt(w.p50)} | ${fmt(w.n >= 20 ? w.p95 : w.max)} | ${fmt(w.mean)} | ${fmt((s.stats.totalCpuS ?? s.stats.cpuS).p50)} | ${fmt(s.stats.maxRssMb.p50)} | ${fmt(s.stats.loadBefore.p50)} |`,
    );
  }
  const failures = Object.values(r.steps).flatMap((s) => s.failures.map((f) => ({ step: s.name, ...f })));
  const discarded = Object.values(r.steps).flatMap((s) =>
    s.samples.filter((x) => x.discarded !== null).map((x) => `${s.name} #${x.i}: ${x.discarded}`),
  );
  out.push('', `Failed samples: ${failures.length}; discarded samples: ${discarded.length}`);
  for (const f of failures)
    out.push(`- ${f.step} #${f.i}: exit ${f.exitCode}${f.tests ? ` ${JSON.stringify(f.tests)}` : ''}`);
  for (const d of discarded) out.push(`- ${d}`);
  if (r.ci !== null) {
    const c = r.ci.summary;
    out.push('', '### CI', '', `Attempts: ${JSON.stringify(c.attemptsByConclusion)}`);
    out.push('', '| CI measure | n | min | p50 | max | mean |', '| --- | --- | --- | --- | --- | --- |');
    const row = (name: string, x: Stats): string =>
      `| ${name} | ${x.n} | ${fmt(x.min)} | ${fmt(x.p50)} | ${fmt(x.max)} | ${fmt(x.mean)} |`;
    out.push(
      row('push to live', c.pushToLiveS),
      row('build queue', c.buildQueueS),
      row('build job', c.buildRunS),
    );
    out.push(row('deploy job', c.deployJobS));
    for (const [name, x] of Object.entries(c.buildStepsS)) out.push(row(`step: ${name}`, x));
    for (const [name, x] of Object.entries(c.verifyPhasesS)) out.push(row(`verify: ${name}`, x));
  }
  out.push('', ...floors(r));
  return out.join('\n');
}

const p50 = (r: Results, step: string): number => r.steps[step]?.stats.wallS.p50 ?? Number.NaN;
const metricP50 = (r: Results, step: string, key: string): number =>
  stats(
    (r.steps[step]?.samples ?? [])
      .filter((s) => s.ok && s.discarded === null)
      .map((s) => Number(s.metrics[key] ?? Number.NaN)),
  ).p50;

/**
 * The lower bounds of both pipelines and the 100x verdict. Local `pnpm verify` can be no faster than its CPU-seconds
 * spread over every core, nor than its critical path at perfect parallelism: the build, then the preview server, then
 * a browser, then the longest single test. CI push-to-live can be no faster than the overheads no change to the work
 * removes (the fastest runner pickup, job setup, checkout, tool setup, the Pages artifact and the deploy job).
 */
function floors(r: Results): string[] {
  const out = ['### Floors and the 100x target', ''];
  const verify = r.steps.verify?.stats;
  if (verify !== undefined && verify.wallS.n > 0) {
    const n = Number(r.options.cores ?? cores);
    // The CPU work of verify, measured two ways; the smaller is the safer lower bound (a sustained verify runs hotter
    // and slower, so its own CPU-seconds come out higher than its parts measured one at a time).
    const total = (step: string): number => {
      const s = r.steps[step]?.stats;
      return s === undefined ? Number.NaN : (s.totalCpuS ?? s.cpuS).p50;
    };
    const inVerify = total('verify');
    const parts = total('check') + total('build') + total('e2e');
    const cpu = Number.isFinite(parts) ? Math.min(inVerify, parts) : inVerify;
    const cpuBound = cpu / n;
    // The longest test alone on one worker when measured; otherwise its p50 inside the full e2e run.
    const solo = Object.values(r.steps['e2e-longest-solo']?.e2eTests ?? {}).map((s) => s.p50);
    const longest = Math.max(
      ...(solo.length > 0 ? solo : Object.values(r.steps.e2e?.e2eTests ?? {}).map((s) => s.p50)),
      0,
    );
    const browser = Math.max(
      metricP50(r, 'browser-launch', 'chromiumS'),
      metricP50(r, 'browser-launch', 'webkitS'),
    );
    const chain = [
      ['vite build (the content build inside it included)', p50(r, 'vite-build')],
      ['vite preview until it answers', metricP50(r, 'webserver', 'readyS')],
      ['the slower browser launch', browser],
      [`the longest e2e test (p50${solo.length > 0 ? ', alone on one worker' : ''})`, longest],
    ] as const;
    const critical = chain.reduce((s, [, x]) => s + (Number.isFinite(x) ? x : 0), 0);
    const floor = Math.max(cpuBound, critical);
    const target = verify.wallS.p50 / 100;
    out.push(
      `Local pnpm verify: baseline p50 ${fmt(verify.wallS.p50)} s, so 100x is ${fmt(target)} s.`,
      `CPU bound: ${fmt(cpu)} CPU-s (inside verify ${fmt(inVerify)}; check + build + e2e alone ${fmt(parts)}) / ${n} cores = ${fmt(cpuBound)} s.`,
      `The longest test alone is ${fmt(longest)} s, ${fmt(longest / target)}x the 100x target by itself.`,
      `Critical path: ${chain.map(([name, x]) => `${name} ${fmt(x)} s`).join(' + ')} = ${fmt(critical)} s.`,
      `Floor: ${fmt(floor)} s, so at most ${fmt(verify.wallS.p50 / floor)}x; 100x ${target >= floor ? 'is' : 'is not'} reachable.`,
      '',
    );
  }
  const ci = r.ci?.summary;
  if (ci !== undefined && ci.pushToLiveS.n > 0) {
    const fixedSteps = [
      'Set up job',
      'Run actions/checkout@v5',
      'Run pnpm/action-setup@v4',
      'Run actions/setup-node@v5',
      'Run pnpm install --frozen-lockfile',
      'Run actions/configure-pages@v5',
      'Run actions/upload-pages-artifact@v4',
      'Post Run actions/setup-node@v5',
      'Post Run pnpm/action-setup@v4',
      'Post Run actions/checkout@v5',
      'Complete job',
    ];
    const fixed = fixedSteps.reduce((s, name) => s + (ci.buildStepsS[name]?.min ?? 0), 0);
    const floor = fixed + ci.buildQueueS.min + ci.deployJobS.min;
    out.push(
      `CI push to live: baseline p50 ${fmt(ci.pushToLiveS.p50)} s (best ${fmt(ci.pushToLiveS.min)} s), so 100x is ${fmt(ci.pushToLiveS.p50 / 100)} s (${fmt(ci.pushToLiveS.min / 100)} s from the best).`,
      `Fixed overhead at its fastest observed: runner pickup ${fmt(ci.buildQueueS.min)} s + build-job setup, checkout, tools, install, Pages artifact and teardown ${fmt(fixed)} s + deploy job ${fmt(ci.deployJobS.min)} s = ${fmt(floor)} s, with zero test or build work.`,
      `So CI is at most ${fmt(ci.pushToLiveS.p50 / floor)}x faster than its median even if verify took no time; 100x ${ci.pushToLiveS.p50 / 100 >= floor ? 'is' : 'is not'} reachable.`,
    );
  }
  return out;
}

/** Before and after, step by step: p50 wall time and the speed-up. */
function compare(a: string, b: string): string {
  const before = JSON.parse(readFileSync(a, 'utf8')) as Results;
  const after = JSON.parse(readFileSync(b, 'utf8')) as Results;
  const out = [
    `| Step | ${before.label} p50 s | ${after.label} p50 s | speed-up | ${before.label} CPU s | ${after.label} CPU s |`,
    '| --- | --- | --- | --- | --- | --- |',
  ];
  const names = [...new Set([...Object.keys(before.steps), ...Object.keys(after.steps)])];
  for (const name of names) {
    const x = before.steps[name]?.stats;
    const y = after.steps[name]?.stats;
    const speedup = x && y && y.wallS.p50 > 0 ? `${(x.wallS.p50 / y.wallS.p50).toFixed(2)}x` : '-';
    out.push(
      `| ${name} | ${fmt(x?.wallS.p50 ?? Number.NaN)} | ${fmt(y?.wallS.p50 ?? Number.NaN)} | ${speedup} | ${fmt(x?.cpuS.p50 ?? Number.NaN)} | ${fmt(y?.cpuS.p50 ?? Number.NaN)} |`,
    );
  }
  if (before.ci !== null && after.ci !== null) {
    const x = before.ci.summary;
    const y = after.ci.summary;
    const row = (name: string, p: Stats, q: Stats): string =>
      `| CI ${name} | ${fmt(p.p50)} | ${fmt(q.p50)} | ${q.p50 > 0 ? `${(p.p50 / q.p50).toFixed(2)}x` : '-'} | - | - |`;
    out.push(row('push to live', x.pushToLiveS, y.pushToLiveS), row('build job', x.buildRunS, y.buildRunS));
  }
  return out.join('\n');
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      label: { type: 'string' },
      only: { type: 'string' },
      skip: { type: 'string' },
      samples: { type: 'string' },
      work: { type: 'string' },
      port: { type: 'string' },
      'max-load': { type: 'string' },
      'max-foreign': { type: 'string' },
      retries: { type: 'string' },
      'idle-timeout': { type: 'string' },
      'sample-timeout': { type: 'string' },
      merge: { type: 'boolean' },
      'reuse-tree': { type: 'boolean' },
      'in-place': { type: 'boolean' },
      'no-ci': { type: 'boolean' },
    },
  });
  const [command, ...rest] = positionals;
  if (command === 'run') await runCommand(values);
  else if (command === 'ci') await ciCommand(values);
  else if (command === 'report' && rest[0] !== undefined) console.log(report(rest[0]));
  else if (command === 'compare' && rest[0] !== undefined && rest[1] !== undefined)
    console.log(compare(rest[0], rest[1]));
  else if (command === 'steps')
    for (const s of STEPS) console.log(`${s.name.padEnd(24)} n=${s.samples}  ${s.title}`);
  else {
    console.error(
      'usage: pnpm perf:pipeline run|ci|report <file>|compare <before> <after>|steps (see perf/pipeline/run.ts)',
    );
    process.exit(2);
  }
}

await main();
