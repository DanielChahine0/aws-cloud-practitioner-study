/**
 * `pnpm e2e:timings <report.json>...`: rewrites scripts/e2e/timings.json, the recorded seconds per end-to-end test
 * that scripts/e2e/shards.ts splits the CI shards by, from Playwright JSON reports; with several, a test's mean.
 * The CI's end-to-end report job uploads one (the `e2e-report` artifact, e2e-report.json): its durations come from the
 * machines the shards run on, which is what the split should balance.
 * A stale file never drops a test from a run; it only makes the shards less even.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TIMINGS_FILE, testKey } from './shards.ts';

interface JsonSuite {
  title: string;
  specs?: { title: string; tests: { projectName: string; results: { duration: number }[] }[] }[];
  suites?: JsonSuite[];
}

/** Each test's seconds in one report, keyed as scripts/e2e/shards.ts keys them. */
function secondsByTest(report: { suites: JsonSuite[] }): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (suite: JsonSuite, titles: readonly string[]): void => {
    const path = [...titles, suite.title];
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        const last = test.results.at(-1);
        if (last !== undefined)
          out.set(testKey([test.projectName, ...path, spec.title]), last.duration / 1000);
      }
    }
    for (const child of suite.suites ?? []) walk(child, path);
  };
  for (const file of report.suites) walk(file, []);
  return out;
}

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('usage: pnpm e2e:timings <playwright-report.json>...');
  process.exit(2);
}
const samples = new Map<string, number[]>();
for (const file of files) {
  for (const [key, seconds] of secondsByTest(JSON.parse(readFileSync(file, 'utf8')))) {
    samples.set(key, [...(samples.get(key) ?? []), seconds]);
  }
}
const timings = Object.fromEntries(
  [...samples.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, xs]) => [key, Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10]),
);
writeFileSync(TIMINGS_FILE, `${JSON.stringify(timings, null, 2)}\n`);
console.log(
  `e2e:timings: ${samples.size} tests from ${files.length} report(s) into ${fileURLToPath(TIMINGS_FILE)}`,
);
