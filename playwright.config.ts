import { availableParallelism } from 'node:os';
import { defineConfig, devices, type ReporterDescription } from '@playwright/test';
import { workersNow } from './scripts/lib/workers.ts';

/** GitHub Actions sets CI. A CI runner runs nothing but this job, so it may use all of its cores. */
const CI = Boolean(process.env.CI);

/**
 * The tests' own port, so a `pnpm preview` left running on 4173 never blocks `pnpm verify` or `pnpm site:deploy`.
 * E2E_PORT moves it, so two worktrees on one machine can run end-to-end tests at the same time.
 */
const PORT = Number(process.env.E2E_PORT ?? 4317);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  throw new Error(`E2E_PORT must be a whole number from 1024 to 65535, not '${process.env.E2E_PORT}'`);
}
const BASE_URL = `http://localhost:${PORT}`;

/**
 * scripts/e2e/shards.ts splits a `--shard` run by the tests' recorded durations; on CI each shard also writes a blob
 * report, which the workflow's report job merges into one (.github/workflows/pages.yml).
 */
const reporter: ReporterDescription[] = [
  ['list'],
  ...(CI ? [['blob'] as const] : []),
  ['./scripts/e2e/shards.ts'],
];

/** End-to-end and accessibility tests against the production build, which `vite preview` serves with the site's CSP. */
export default defineConfig({
  testDir: 'tests',
  // Browser-only regression tests sit beside the Vitest ones as `.spec.ts` (tests/regressions/README.md).
  testMatch: ['e2e/**/*.spec.ts', 'regressions/**/*.spec.ts'],
  // One baseline per project, beside the tests: tests/e2e/__screenshots__/<project>/<name>.png (spec 9).
  snapshotPathTemplate: '{testDir}/e2e/__screenshots__/{projectName}/{arg}{ext}',
  expect: {
    toHaveScreenshot: { animations: 'disabled', caret: 'hide', maxDiffPixels: 100 },
  },
  forbidOnly: true,
  // Every test has a browser context and a fake API of its own (tests/e2e/fixtures.ts), so the tests of one file can
  // run on different workers; workers and CI shards then share the work test by test instead of file by file.
  fullyParallel: true,
  // Here half the cores, and fewer while other work keeps cores busy (scripts/lib/workers.ts): on a 10-core M4 Air, 9
  // workers ran the suite no faster than 5 and used a third more CPU (perf/RESULTS.md). On a 3-vCPU CI runner, one:
  // next to other tests, WebKit there slowed a keyboard-driven test from about 8 s to its 30 s timeout
  // (perf/PIPELINE-FAST.md); CI runs shards instead.
  // Each test worker loads this file too, but only the runner reads `workers`, so only the runner watches the cores.
  workers:
    CI || process.env.TEST_WORKER_INDEX !== undefined
      ? 1
      : workersNow(Math.max(1, Math.floor(availableParallelism() / 2))),
  retries: 0,
  reporter,
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    // The production build registers a cache-first service worker; only tests/e2e/offline.spec.ts allows it.
    serviceWorkers: 'block',
  },
  webServer: {
    command: `pnpm exec vite preview --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  projects: [
    {
      name: 'chromium-desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
    {
      name: 'webkit-mobile',
      use: { ...devices['iPhone 13'], viewport: { width: 375, height: 812 } },
    },
  ],
});
