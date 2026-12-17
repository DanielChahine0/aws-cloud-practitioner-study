/**
 * `pnpm perf`: the speed harness of the site and its accounts API (perf/README.md).
 *
 *   pnpm perf run [--label before] [--only api,flows,static,cpu] [--samples 30] [--runs 10] [--skip-build]
 *                 [--api <regex>] [--flows <regex>] [--merge]
 *   pnpm perf report perf/results/before.json [perf/results/after.json]
 *   pnpm perf seed [--wipe]
 *   pnpm perf restore
 *
 * Only the bench copy of the API is touched (perf/lib/bench.ts checks the config before every wrangler call).
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { BENCH_URL, Budget, d1Info, deployThisTree, PERF_DIR, ROOT_DIR } from './lib/bench.ts';
import { type BuiltContent, loadBuiltContent } from './lib/content.ts';
import { environment } from './lib/environment.ts';
import { SEED_VERSION } from './lib/population.ts';
import { readManifest, restore, type SeedManifest, seed } from './lib/seed.ts';
import { reportMarkdown } from './report.ts';
import { runApi } from './scenarios/api.ts';
import { runCpu } from './scenarios/cpu.ts';
import { runFlows } from './scenarios/flows.ts';
import { runStatic } from './scenarios/static.ts';

const exec = promisify(execFile);

export const BUILD_DIR = join(PERF_DIR, '.build', 'site');
export const RAW_DIR = join(PERF_DIR, '.build', 'raw');
const RESULTS_DIR = join(PERF_DIR, 'results');

const log = (line: string): void => {
  process.stdout.write(`[perf ${new Date().toISOString().slice(11, 19)}] ${line}\n`);
};

/** Builds the site into perf/.build/site, calling the bench API, so dist/ stays as `pnpm build` makes it. */
async function build(): Promise<void> {
  log('building the site against the bench API into perf/.build/site');
  await exec(
    'pnpm',
    ['exec', 'vite', 'build', '--outDir', BUILD_DIR, '--emptyOutDir', '--logLevel', 'warn'],
    {
      cwd: ROOT_DIR,
      env: { ...process.env, CCP_API_ORIGIN: BENCH_URL },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}

/** The seeded bench, seeding it when it is empty; a bench seeded from another population is refused. */
async function ensureSeed(content: BuiltContent, budget: Budget, wipe: boolean): Promise<SeedManifest> {
  const manifest = await readManifest();
  if (manifest !== null && manifest.version === SEED_VERSION && !wipe) {
    log(`the bench is seeded (${manifest.seededAt}); putting it back as seeded`);
    await restore(manifest, content, budget, log);
    return manifest;
  }
  if (manifest !== null && !wipe) {
    throw new Error(
      `the bench holds seed version ${manifest.version}, not ${SEED_VERSION}: run pnpm perf seed --wipe`,
    );
  }
  log('seeding the bench');
  return seed(content, budget, log);
}

interface Named {
  name?: string;
  flow?: string;
  profile?: string;
}

/**
 * A rerun of some cases or flows, merged into an earlier result: what it measured replaces the same case (or flow and
 * profile), whole scenarios replace whole scenarios, and `patches` keeps the command, the time and the budget of each
 * rerun, so the report can say which rows came later.
 */
function merged(
  path: string,
  rerun: Record<string, unknown>,
  argv: readonly string[],
): Record<string, unknown> {
  if (!existsSync(path)) throw new Error(`--merge needs ${path} from an earlier run`);
  const base = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const key = (x: Named): string => `${x.name ?? x.flow}|${x.profile ?? ''}`;
  const replaced: string[] = [];
  const mergeList = <T extends Named>(old: T[] | undefined, fresh: T[]): T[] => {
    const out = [...(old ?? [])];
    for (const item of fresh) {
      const at = out.findIndex((x) => key(x) === key(item));
      if (at === -1) out.push(item);
      else out[at] = item;
      replaced.push(key(item).replace(/\|$/, ''));
    }
    return out;
  };
  for (const part of ['static', 'cpu'] as const) {
    if (rerun[part] !== undefined) {
      base[part] = rerun[part];
      replaced.push(part);
    }
  }
  const api = rerun.api as { cases: Named[] } | undefined;
  if (api !== undefined) {
    const old = base.api as { cases: Named[] } | undefined;
    base.api = { ...old, cases: mergeList(old?.cases, api.cases) };
  }
  const flows = rerun.flows as Named[] | undefined;
  if (flows !== undefined) base.flows = mergeList(base.flows as Named[] | undefined, flows);
  const patches = (base.patches as unknown[] | undefined) ?? [];
  base.patches = [
    ...patches,
    {
      command: `pnpm perf ${argv.join(' ')}`,
      startedAt: rerun.startedAt,
      finishedAt: rerun.finishedAt,
      replaced,
      env: rerun.env,
      budget: rerun.budget,
    },
  ];
  return base;
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      label: { type: 'string', default: 'before' },
      only: { type: 'string' },
      samples: { type: 'string', default: '30' },
      runs: { type: 'string', default: '10' },
      api: { type: 'string' },
      flows: { type: 'string' },
      merge: { type: 'boolean', default: false },
      'skip-build': { type: 'boolean', default: false },
      wipe: { type: 'boolean', default: false },
    },
  });
  const [command = 'run', ...files] = positionals;

  if (command === 'report') {
    if (files.length === 0) throw new Error('pnpm perf report <result.json> [<result.json>]');
    process.stdout.write(reportMarkdown(files));
    return;
  }

  // A run builds afresh; seed and restore only need the content, so they reuse a build that is there.
  const built = existsSync(join(BUILD_DIR, 'index.html'));
  if (!built || (command === 'run' && !values['skip-build'])) await build();
  const content = loadBuiltContent(BUILD_DIR);
  const budget = new Budget();

  if (command === 'seed') {
    const manifest = await ensureSeed(content, budget, values.wipe);
    log(`seed: ${JSON.stringify(manifest.events)}; this command spent ${JSON.stringify(budget)}`);
    return;
  }
  if (command === 'restore') {
    const manifest = await readManifest();
    if (manifest === null) throw new Error('the bench is not seeded: run pnpm perf seed');
    await restore(manifest, content, budget, log);
    log(`restored; spent ${JSON.stringify(budget)}`);
    return;
  }
  if (command !== 'run') throw new Error(`unknown command ${command}`);

  const only = new Set((values.only ?? 'static,cpu,api,flows').split(','));
  const samples = Number(values.samples);
  const runs = Number(values.runs);
  const startedAt = new Date().toISOString();
  mkdirSync(RAW_DIR, { recursive: true });
  mkdirSync(RESULTS_DIR, { recursive: true });

  const result: Record<string, unknown> = { label: values.label, startedAt, samples, runs };
  result.env = await environment(content);
  log(`environment: ${JSON.stringify(result.env)}`);

  if (only.has('static')) result.static = await runStatic({ samples, log });
  if (only.has('cpu')) result.cpu = await runCpu({ content, samples, log });

  if (only.has('api') || only.has('flows')) {
    const d1Before = await d1Info();
    // Before any request, so that the setup's untimed requests, such as reading the heavy log's page boundaries, and
    // flows run without the API scenario all reach the code being measured.
    await deployThisTree(log);
    const manifest = await ensureSeed(content, budget, false);
    result.seed = manifest;
    if (only.has('api')) {
      result.api = await runApi({
        manifest,
        samples,
        budget,
        log,
        ...(values.api === undefined ? {} : { filter: new RegExp(values.api) }),
      });
    }
    if (only.has('flows')) {
      result.flows = await runFlows({
        content,
        manifest,
        runs,
        budget,
        buildDir: BUILD_DIR,
        rawDir: RAW_DIR,
        log,
        ...(values.flows === undefined ? {} : { filter: new RegExp(values.flows) }),
      });
    }
    await restore(manifest, content, budget, log);
    result.budget = { harness: budget.toJSON(), d1Before, d1After: await d1Info() };
  }

  result.finishedAt = new Date().toISOString();
  const out = join(RESULTS_DIR, `${values.label}.json`);
  const written = values.merge ? merged(out, result, process.argv.slice(2)) : result;
  writeFileSync(out, `${JSON.stringify(written, null, 2)}\n`);
  // In the repo's own format, so `pnpm lint` stays clean with the result checked in.
  await exec('pnpm', ['exec', 'biome', 'format', '--write', out], { cwd: ROOT_DIR });
  log(`wrote ${out}`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
