/**
 * The steps of the pipeline, each timed on its own: the installs, every script `pnpm verify` chains, the end-to-end
 * projects alone and together, the composites, and the fixed costs inside the end-to-end run (the preview server and
 * the browser launches). Caches are cleared only where a step is named `-cold`, and only caches: never sources or tests.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { e2eSummary, listTests, verifyPhases, vitestSummary } from './parse.ts';
import type { Timed } from './proc.ts';

export interface Ctx {
  root: string;
  work: string;
  /** The checkout the steps run in. */
  tree: string;
  label: string;
  /** E2E_PORT for the end-to-end runs, so they never meet another run on the default port. */
  port: number;
  reports: string;
  log: (line: string) => void;
  /** Copies the working tree to `dest` as a git checkout (see run.ts). */
  snapshot: (dest: string) => Promise<void>;
  /** The `file:line` locations of the slowest tests of the last `e2e` step, by their p50 there. */
  slowestE2e: (count: number) => string[];
}

export interface Command {
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface StepDef {
  name: string;
  title: string;
  /** Samples by default. */
  samples: number;
  /** The tree must have node_modules (every step but the installs) or a build in dist/. */
  needs: ('modules' | 'dist')[];
  /** Downloads from the network, so its time depends on the connection. */
  network?: boolean;
  /** A profiling run, kept out of the timing tables. */
  profile?: boolean;
  /** Untimed, before every sample: returns what it cleared. */
  before?: (ctx: Ctx, i: number) => Promise<string[]>;
  command: (ctx: Ctx, i: number) => Command;
  /** Metrics read from the sample's output or reports. */
  extract?: (ctx: Ctx, run: Timed, i: number) => Record<string, unknown>;
  /** Untimed, after the last sample. */
  after?: (ctx: Ctx) => Promise<void>;
}

const pnpm = (...args: string[]): Command => ({ cmd: 'pnpm', args });
const out = (run: Timed): string[] => run.lines.map((l) => l.text);

const clear = (ctx: Ctx, paths: string[]): string[] =>
  paths.filter((p) => {
    const full = join(ctx.tree, p);
    if (!existsSync(full)) return false;
    rmSync(full, { recursive: true, force: true });
    return true;
  });

const vitest = (_ctx: Ctx, run: Timed): Record<string, unknown> => ({ vitest: vitestSummary(out(run)) });

const reportPath = (ctx: Ctx, step: string, i: number): string => join(ctx.reports, `${step}-${i}.json`);

/** `playwright test` with the list reporter, as `pnpm e2e` runs it, plus a JSON report for the per-test timings. */
const e2e = (name: string, title: string, projects: string[]): StepDef => ({
  name,
  title,
  samples: 3,
  needs: ['modules', 'dist'],
  command: (ctx, i) => ({
    cmd: 'pnpm',
    args: ['exec', 'playwright', 'test', '--reporter=list,json', ...projects.map((p) => `--project=${p}`)],
    env: { E2E_PORT: String(ctx.port), PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath(ctx, name, i) },
  }),
  extract: (ctx, run, i) => {
    const running = run.lines.find((l) => /^Running \d+ tests? using \d+ workers?/.test(l.text.trim()));
    const json = reportPath(ctx, name, i);
    return {
      /** Process start until `Running N tests`: config load, the build-free webServer start and test listing. */
      startupS: running?.t ?? null,
      listed: listTests(run.lines).length,
      e2e: existsSync(json) ? e2eSummary(json) : null,
    };
  },
});

export const STEPS: readonly StepDef[] = [
  {
    name: 'install-cold',
    title: 'pnpm install --frozen-lockfile, cold: a fresh clone, an empty store and state folder',
    samples: 1,
    needs: [],
    network: true,
    before: async (ctx) => {
      const dir = join(ctx.work, 'cold');
      rmSync(dir, { recursive: true, force: true });
      await ctx.snapshot(join(dir, 'tree'));
      return ['a fresh clone with no node_modules, an empty --store-dir and --state-dir'];
    },
    // pnpm 12 takes the store and state folders as global flags, before the command.
    command: (ctx) => ({
      cmd: 'pnpm',
      args: [
        '--store-dir',
        join(ctx.work, 'cold', 'store'),
        '--state-dir',
        join(ctx.work, 'cold', 'state'),
        'install',
        '--frozen-lockfile',
      ],
      cwd: join(ctx.work, 'cold', 'tree'),
    }),
    after: async (ctx) => rmSync(join(ctx.work, 'cold'), { recursive: true, force: true }),
  },
  {
    name: 'install-store-warm',
    title:
      'pnpm install --frozen-lockfile with the store warm and no node_modules (CI after its cache restore)',
    samples: 3,
    needs: [],
    before: async (ctx) => clear(ctx, ['node_modules']),
    command: () => pnpm('install', '--frozen-lockfile'),
  },
  {
    name: 'install-warm',
    title: 'pnpm install --frozen-lockfile with node_modules present',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('install', '--frozen-lockfile'),
  },
  {
    name: 'playwright-install-cold',
    title:
      'pnpm exec playwright install chromium webkit into an empty browsers folder (what CI does every run)',
    samples: 1,
    needs: ['modules'],
    network: true,
    before: async (ctx) => {
      rmSync(join(ctx.work, 'browsers-cold'), { recursive: true, force: true });
      return ['PLAYWRIGHT_BROWSERS_PATH points at an empty folder (the real browser cache is untouched)'];
    },
    command: (ctx) => ({
      cmd: 'pnpm',
      args: ['exec', 'playwright', 'install', 'chromium', 'webkit'],
      env: { PLAYWRIGHT_BROWSERS_PATH: join(ctx.work, 'browsers-cold') },
    }),
    after: async (ctx) => rmSync(join(ctx.work, 'browsers-cold'), { recursive: true, force: true }),
  },
  {
    name: 'playwright-install',
    title: 'pnpm exec playwright install chromium webkit with the browsers installed',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('exec', 'playwright', 'install', 'chromium', 'webkit'),
  },
  {
    name: 'typecheck',
    title: 'pnpm typecheck (tsc --noEmit; no incremental, so no tsbuildinfo cache exists)',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('typecheck'),
  },
  {
    name: 'lint',
    title: 'pnpm lint (biome check .; Biome keeps no cache)',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('lint'),
  },
  {
    name: 'content-validate',
    title: 'pnpm content:validate',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('content:validate'),
  },
  {
    name: 'test',
    title: 'pnpm test (vitest run), warm: Vitest results cache present',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('test'),
    extract: vitest,
  },
  {
    name: 'test-cold',
    title: 'pnpm test, cold: node_modules/.vite (Vitest results cache) and node_modules/.vite-temp cleared',
    samples: 3,
    needs: ['modules'],
    before: async (ctx) => clear(ctx, ['node_modules/.vite', 'node_modules/.vite-temp']),
    command: () => pnpm('test'),
    extract: vitest,
  },
  {
    name: 'test-profile',
    title: 'vitest run with the JSON reporter too: per-file start and end (profiling, not a timing)',
    samples: 1,
    needs: ['modules'],
    profile: true,
    command: (ctx, i) =>
      pnpm(
        'exec',
        'vitest',
        'run',
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${reportPath(ctx, 'test-profile', i)}`,
      ),
    extract: (ctx, run, i) => {
      const file = reportPath(ctx, 'test-profile', i);
      if (!existsSync(file)) return vitest(ctx, run);
      const report = JSON.parse(readFileSync(file, 'utf8')) as {
        startTime: number;
        testResults: { name: string; startTime: number; endTime: number; assertionResults: unknown[] }[];
      };
      const files = report.testResults.map((r) => ({
        file: r.name.replace(`${ctx.tree}/`, ''),
        startS: (r.startTime - report.startTime) / 1000,
        endS: (r.endTime - report.startTime) / 1000,
        tests: r.assertionResults.length,
      }));
      return { ...vitest(ctx, run), files };
    },
  },
  {
    name: 'vite-build',
    title: 'vite build',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('exec', 'vite', 'build'),
    extract: (_ctx, run) => ({
      builtInS: Number(/built in ([\d.]+)s/.exec(out(run).join('\n'))?.[1] ?? Number.NaN),
      contentPluginS: Number(
        /ccp-content buildStart \(\d+%, ([\d.]+)s/.exec(out(run).join('\n'))?.[1] ?? Number.NaN,
      ),
    }),
  },
  {
    name: 'check-budgets',
    title: 'node scripts/check-budgets.ts (on the dist/ the build before it left)',
    samples: 5,
    needs: ['modules', 'dist'],
    command: () => ({ cmd: 'node', args: ['scripts/check-budgets.ts'] }),
  },
  {
    name: 'build',
    title: 'pnpm build (vite build && check-budgets)',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('build'),
  },
  {
    name: 'build-cold',
    title: 'pnpm build, cold: node_modules/.vite and node_modules/.vite-temp cleared',
    samples: 3,
    needs: ['modules'],
    before: async (ctx) => clear(ctx, ['node_modules/.vite', 'node_modules/.vite-temp']),
    command: () => pnpm('build'),
  },
  {
    name: 'webserver',
    title: "vite preview until it answers (Playwright's webServer, alone)",
    samples: 5,
    needs: ['modules', 'dist'],
    command: (ctx) => ({ cmd: 'node', args: ['perf/pipeline/probe.ts', 'webserver', String(ctx.port + 1)] }),
    extract: (_ctx, run) =>
      JSON.parse(out(run).find((l) => l.startsWith('{')) ?? '{}') as Record<string, unknown>,
  },
  {
    name: 'browser-launch',
    title: 'a Chromium and a WebKit launch with one blank page each (inside every Playwright worker)',
    samples: 5,
    needs: ['modules'],
    command: () => ({ cmd: 'node', args: ['perf/pipeline/probe.ts', 'browsers'] }),
    extract: (_ctx, run) =>
      JSON.parse(out(run).find((l) => l.startsWith('{')) ?? '{}') as Record<string, unknown>,
  },
  e2e('e2e-chromium', 'playwright test --project=chromium-desktop', ['chromium-desktop']),
  e2e('e2e-webkit', 'playwright test --project=webkit-mobile', ['webkit-mobile']),
  e2e('e2e', 'playwright test, both projects (pnpm e2e)', []),
  {
    ...e2e('e2e-longest-solo', 'the 3 slowest tests of the e2e step, in both projects, on one worker', []),
    command: (ctx, i) => ({
      cmd: 'pnpm',
      args: ['exec', 'playwright', 'test', '--workers=1', '--reporter=list,json', ...ctx.slowestE2e(3)],
      env: {
        E2E_PORT: String(ctx.port),
        PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath(ctx, 'e2e-longest-solo', i),
      },
    }),
  },
  {
    name: 'check',
    title: 'pnpm check (typecheck, lint, content:validate, test, serially)',
    samples: 5,
    needs: ['modules'],
    command: () => pnpm('check'),
    extract: (ctx, run) => ({ phases: verifyPhases(run.lines), ...vitest(ctx, run) }),
  },
  {
    name: 'verify',
    title: 'pnpm verify (check, build, e2e, serially)',
    samples: 3,
    needs: ['modules'],
    command: (ctx) => ({ cmd: 'pnpm', args: ['verify'], env: { E2E_PORT: String(ctx.port) } }),
    extract: (ctx, run) => {
      const tests = listTests(run.lines);
      return {
        phases: verifyPhases(run.lines),
        ...vitest(ctx, run),
        e2eListed: tests.length,
        e2eFailed: tests.filter((t) => t.status === 'failed').map((t) => `[${t.project}] ${t.title}`),
      };
    },
  },
];
