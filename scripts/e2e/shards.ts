/**
 * A Playwright reporter that splits the end-to-end tests across `--shard`s by their recorded durations
 * (scripts/e2e/timings.json) instead of by test count, so the CI shards finish at about the same time: WebKit tests take
 * about one and a half times as long as Chromium ones, and an accessibility test ten times as long as a click-through.
 * Every test lands in exactly one shard, since every shard computes the same split from the same test list and keeps
 * only its own part; a shard that ends up running a different number of tests than it kept fails.
 * Without `--shard` it does nothing.
 */
import { readFileSync } from 'node:fs';
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestRun } from '@playwright/test/reporter';

/** Recorded seconds per test, keyed by `testKey`; `pnpm e2e:timings <report.json>` rewrites it. */
export const TIMINGS_FILE = new URL('./timings.json', import.meta.url);

/** A test's project, file and titles, which stay the same when lines move: `webkit-mobile › e2e/a.spec.ts › title`. */
export const testKey = (titlePath: readonly string[]): string =>
  titlePath.filter((t) => t !== '').join(' › ');

/**
 * Each test's weight: its recorded seconds, or for a test with no record yet (a new one), the mean of the recorded
 * tests of its project, so a new test counts as an average one.
 */
export function weightsFor(
  tests: readonly { key: string; project: string }[],
  timings: Readonly<Record<string, number>>,
): number[] {
  const known = new Map<string, number[]>();
  for (const t of tests) {
    const seconds = timings[t.key];
    if (seconds !== undefined) known.set(t.project, [...(known.get(t.project) ?? []), seconds]);
  }
  const all = [...known.values()].flat();
  const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fallback = all.length > 0 ? mean(all) : 1;
  return tests.map((t) => {
    const seconds = timings[t.key];
    if (seconds !== undefined) return seconds;
    const project = known.get(t.project);
    return project === undefined ? fallback : mean(project);
  });
}

/**
 * The shard (0 to total - 1) of each item: the heaviest item first, each to the shard with the least weight so far, the
 * lower shard on a tie (the longest-processing-time-first rule). Deterministic: the same weights in the same order give
 * the same split on every machine.
 */
export function planShards(weights: readonly number[], total: number): number[] {
  if (!Number.isInteger(total) || total < 1)
    throw new Error(`a shard total must be a whole number from 1, not ${total}`);
  const order = weights.map((_, i) => i).sort((a, b) => (weights[b] ?? 0) - (weights[a] ?? 0) || a - b);
  const load = Array.from({ length: total }, () => 0);
  const shard = Array.from({ length: weights.length }, () => 0);
  for (const i of order) {
    let best = 0;
    for (let s = 1; s < total; s++) if ((load[s] ?? 0) < (load[best] ?? 0)) best = s;
    shard[i] = best;
    load[best] = (load[best] ?? 0) + (weights[i] ?? 0);
  }
  return shard;
}

function readTimings(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(TIMINGS_FILE, 'utf8')) as Record<string, number>;
  } catch {
    return {};
  }
}

export default class BalancedShards implements Reporter {
  /** Tests this shard kept, or null without `--shard`. */
  private kept: number | null = null;
  private running = 0;

  printsToStdio(): boolean {
    return false;
  }

  async preprocess({ config, suite, testRun }: { config: FullConfig; suite: Suite; testRun: TestRun }) {
    if (config.shard === null) return;
    const { current, total } = config.shard;
    const tests: TestCase[] = suite.allTests();
    // A test's title path is ['', project, file, ...describes, title].
    const weights = weightsFor(
      tests.map((t) => ({ key: testKey(t.titlePath()), project: t.titlePath()[1] ?? '' })),
      readTimings(),
    );
    const plan = planShards(weights, total);
    testRun.skipSharding();
    let kept = 0;
    let seconds = 0;
    tests.forEach((test, i) => {
      if (plan[i] === current - 1) {
        kept++;
        seconds += weights[i] ?? 0;
      } else {
        testRun.exclude(test);
      }
    });
    this.kept = kept;
    console.log(
      `Shard ${current} of ${total}: ${kept} of ${tests.length} tests, ${seconds.toFixed(0)} s of recorded test time`,
    );
  }

  onBegin(_config: FullConfig, suite: Suite): void {
    this.running = suite.allTests().length;
  }

  async onEnd(_result: FullResult): Promise<{ status?: FullResult['status'] } | undefined> {
    if (this.kept === null || this.running === this.kept) return undefined;
    console.error(
      `This shard kept ${this.kept} tests but Playwright ran ${this.running}, so the split is broken.`,
    );
    return { status: 'failed' };
  }
}
