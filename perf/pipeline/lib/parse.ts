/**
 * Reads timings out of tool output: the phases of `pnpm verify` (locally from timestamped lines, on CI from the log's
 * own timestamps), Vitest's summary and per-file lines, Playwright's list lines and its JSON report.
 */
import { readFileSync } from 'node:fs';
import { round, sum } from './stats.ts';

export interface TLine {
  /** Seconds since some origin. */
  t: number;
  text: string;
}

/** The scripts `pnpm verify` runs, in order, as pnpm echoes them. */
const PHASES: readonly { name: string; marker: RegExp }[] = [
  { name: 'typecheck', marker: /^\$ tsc --noEmit\s*$/ },
  { name: 'lint', marker: /^\$ biome check \.\s*$/ },
  { name: 'content:validate', marker: /^\$ node scripts\/content\/validate\.ts\s*$/ },
  { name: 'test', marker: /^\$ vitest run\s*$/ },
  { name: 'build', marker: /^\$ vite build && node scripts\/check-budgets\.ts\s*$/ },
  { name: 'e2e', marker: /^\$ playwright test\s*$/ },
];

export interface Phases {
  /** Seconds each phase took, from its pnpm echo to the next one (or the last line). */
  phases: Record<string, number>;
  /** Inside `build`: vite build until `built in`, then check-budgets until its `budgets:` line. */
  viteBuildS?: number;
  checkBudgetsS?: number;
  /** Inside `e2e`: start until `Running N tests using M workers` (config, webServer, test listing). */
  e2eStartupS?: number;
  e2eWorkers?: number;
  e2eTests?: number;
  totalS: number;
}

/** The phases of `pnpm verify` (or `pnpm check`) from timestamped output lines. */
export function verifyPhases(lines: readonly TLine[]): Phases {
  const text = lines.map((l) => ({ t: l.t, text: l.text.trim() }));
  const marks: { name: string; t: number }[] = [];
  for (const line of text) {
    const phase = PHASES.find((p) => p.marker.test(line.text));
    if (phase !== undefined && !marks.some((m) => m.name === phase.name))
      marks.push({ name: phase.name, t: line.t });
  }
  const first = text[0]?.t ?? 0;
  const last = text.at(-1)?.t ?? 0;
  const phases: Record<string, number> = {};
  marks.forEach((m, i) => {
    phases[m.name] = round((marks[i + 1]?.t ?? last) - m.t, 2);
  });
  const out: Phases = { phases, totalS: round(last - first, 2) };
  const build = marks.find((m) => m.name === 'build');
  const builtIn = text.find((l) => /^✓ built in /.test(l.text));
  const budgets = text.find((l) => /^budgets: /.test(l.text));
  if (build !== undefined && builtIn !== undefined) out.viteBuildS = round(builtIn.t - build.t, 2);
  if (builtIn !== undefined && budgets !== undefined) out.checkBudgetsS = round(budgets.t - builtIn.t, 2);
  const e2e = marks.find((m) => m.name === 'e2e');
  const running = text.find((l) => /^Running \d+ tests? using \d+ workers?/.test(l.text));
  if (e2e !== undefined && running !== undefined) {
    out.e2eStartupS = round(running.t - e2e.t, 2);
    const m = /^Running (\d+) tests? using (\d+) workers?/.exec(running.text);
    out.e2eTests = Number(m?.[1]);
    out.e2eWorkers = Number(m?.[2]);
  }
  return out;
}

/** Seconds in Vitest's and Playwright's duration notation: 72ms, 1.3s, 13.4m. */
export function seconds(value: string, unit: string): number {
  const n = Number(value);
  if (unit === 'ms') return n / 1000;
  if (unit === 'm') return n * 60;
  if (unit === 'h') return n * 3600;
  return n;
}

export interface VitestSummary {
  files: number;
  tests: number;
  failedFiles: number;
  failedTests: number;
  durationS: number | null;
  /** Vitest's own split of the tracked time as it prints it, e.g. { tests: '64%', import: '28%' }. */
  split: Record<string, string>;
  /** Vitest's hints under the summary: `Import ...` (where it spent import time) and `Isolate ...` (worker spawns). */
  notes: string[];
  /** Per test file: the time Vitest reports for its tests, in seconds. */
  fileS: Record<string, number>;
}

export function vitestSummary(lines: readonly string[]): VitestSummary {
  const out: VitestSummary = {
    files: 0,
    tests: 0,
    failedFiles: 0,
    failedTests: 0,
    durationS: null,
    split: {},
    notes: [],
    fileS: {},
  };
  for (const raw of lines) {
    const line = raw.trim();
    const file = /^[✓✗×❯↓]\s+(\S+\.test\.ts)\s+\(.*?\)\s+(?:\d+ \w+ )?([\d.]+)(ms|s|m)\s*$/.exec(line);
    if (file !== null) out.fileS[file[1] as string] = round(seconds(file[2] as string, file[3] as string), 3);
    const files = /^Test Files\s+(.*)\((\d+)\)/.exec(line);
    if (files !== null) {
      out.files = Number(files[2]);
      out.failedFiles = Number(/(\d+) failed/.exec(files[1] as string)?.[1] ?? 0);
    }
    const tests = /^Tests\s+(.*)\((\d+)\)/.exec(line);
    if (tests !== null) {
      out.tests = Number(tests[2]);
      out.failedTests = Number(/(\d+) failed/.exec(tests[1] as string)?.[1] ?? 0);
    }
    const duration = /^Duration\s+([\d.]+)(ms|s|m)\s*(?:\((.*)\))?/.exec(line);
    if (duration !== null) {
      out.durationS = round(seconds(duration[1] as string, duration[2] as string), 2);
      for (const part of (duration[3] ?? '').split(',')) {
        const m = /([a-z ]+?)\s+([\d.]+)(%|ms|s)/.exec(part.trim());
        if (m !== null) out.split[(m[1] as string).trim()] = `${m[2]}${m[3]}`;
      }
    }
    if (/^(Import|Isolate)\s+\d+ /.test(line)) out.notes.push(line.replace(/\s+/, ' '));
  }
  return out;
}

export interface ListTest {
  t: number;
  status: 'passed' | 'failed' | 'skipped' | 'flaky';
  project: string;
  title: string;
  durationS: number | null;
}

/** The test lines of Playwright's list reporter: `✓  58 [chromium-desktop] › tests/e2e/x.spec.ts:1:1 › title (1.2s)`. */
export function listTests(lines: readonly TLine[]): ListTest[] {
  const out: ListTest[] = [];
  for (const line of lines) {
    const m = /^\s*([✓✘-]|±)\s+\d+\s+\[([^\]]+)\]\s+›\s+(.*?)(?:\s+\(([\d.]+)(ms|s|m)\))?\s*$/.exec(
      line.text,
    );
    if (m === null) continue;
    const mark = m[1];
    out.push({
      t: line.t,
      status: mark === '✓' ? 'passed' : mark === '✘' ? 'failed' : mark === '±' ? 'flaky' : 'skipped',
      project: m[2] as string,
      title: m[3] as string,
      durationS: m[4] === undefined ? null : round(seconds(m[4], m[5] as string), 3),
    });
  }
  return out;
}

interface PwResult {
  workerIndex: number;
  parallelIndex: number;
  status: string;
  duration: number;
  startTime: string;
  retry: number;
  errors?: { message?: string }[];
}
interface PwTest {
  projectName: string;
  status: string;
  results: PwResult[];
}
interface PwSpec {
  title: string;
  file: string;
  line: number;
  tests: PwTest[];
}
interface PwSuite {
  title: string;
  file: string;
  specs?: PwSpec[];
  suites?: PwSuite[];
}
interface PwReport {
  config: { workers?: number; metadata?: Record<string, unknown> };
  suites: PwSuite[];
  stats: {
    startTime: string;
    duration: number;
    expected: number;
    unexpected: number;
    flaky: number;
    skipped: number;
  };
  errors: { message?: string }[];
}

export interface E2eTest {
  id: string;
  project: string;
  status: string;
  durationS: number;
  startS: number;
  parallelIndex: number;
}

export interface E2eSummary {
  configuredWorkers: number | null;
  /** Distinct parallel slots that ran a test. */
  usedWorkers: number;
  counts: Record<string, Record<string, number>>;
  /** Reporter start (the run begins) to its end, as Playwright reports it. */
  reportedDurationS: number;
  /** Reporter start to the first test's start: worker processes start; the webServer is up before this. */
  toFirstTestS: number;
  /** First test start to last test end. */
  testPhaseS: number;
  /** The sum of all test durations: the test time to spread over the workers. */
  testTimeS: number;
  testTimeByProject: Record<string, number>;
  /** testTimeS / usedWorkers: the test phase at perfect balance. */
  idealTestPhaseS: number;
  /** testTimeS / (usedWorkers * testPhaseS). */
  utilization: number;
  longest: { id: string; project: string; durationS: number } | null;
  slowest: { id: string; project: string; durationS: number }[];
  failures: { id: string; project: string; status: string; message: string }[];
  tests: E2eTest[];
}

const flatten = (suite: PwSuite, path: string[]): { spec: PwSpec; path: string[] }[] => [
  ...(suite.specs ?? []).map((spec) => ({ spec, path })),
  ...(suite.suites ?? []).flatMap((s) => flatten(s, [...path, s.title])),
];

/** Per-test durations, the worker use and the critical path of a Playwright JSON report. */
export function e2eSummary(path: string): E2eSummary {
  const report = JSON.parse(readFileSync(path, 'utf8')) as PwReport;
  const runStart = Date.parse(report.stats.startTime);
  const tests: E2eTest[] = [];
  const counts: Record<string, Record<string, number>> = {};
  const failures: E2eSummary['failures'] = [];
  for (const top of report.suites) {
    for (const { spec, path: titles } of flatten(top, [])) {
      for (const test of spec.tests) {
        const id = [`${spec.file}:${spec.line}`, ...titles.filter((t) => t !== ''), spec.title].join(' › ');
        const project = test.projectName;
        counts[project] ??= {};
        const bucket = counts[project] as Record<string, number>;
        bucket[test.status] = (bucket[test.status] ?? 0) + 1;
        for (const result of test.results) {
          if (result.status === 'skipped') continue;
          tests.push({
            id,
            project,
            status: result.status,
            durationS: round(result.duration / 1000, 3),
            startS: round((Date.parse(result.startTime) - runStart) / 1000, 3),
            parallelIndex: result.parallelIndex,
          });
        }
        if (test.status === 'unexpected' || test.status === 'flaky') {
          const raw = test.results.flatMap((r) => r.errors ?? []).map((e) => e.message ?? '')[0] ?? '';
          const message = raw.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
          failures.push({
            id,
            project,
            status: test.status,
            message: message.split('\n').slice(0, 3).join(' '),
          });
        }
      }
    }
  }
  const starts = tests.map((t) => t.startS);
  const ends = tests.map((t) => t.startS + t.durationS);
  const firstStart = starts.length > 0 ? Math.min(...starts) : 0;
  const testPhaseS = ends.length > 0 ? Math.max(...ends) - firstStart : 0;
  const usedWorkers = new Set(tests.map((t) => t.parallelIndex)).size;
  const testTimeS = sum(tests.map((t) => t.durationS));
  const testTimeByProject: Record<string, number> = {};
  for (const t of tests)
    testTimeByProject[t.project] = round((testTimeByProject[t.project] ?? 0) + t.durationS, 2);
  const sorted = [...tests].sort((a, b) => b.durationS - a.durationS);
  const brief = (t: E2eTest) => ({ id: t.id, project: t.project, durationS: t.durationS });
  return {
    configuredWorkers: report.config.workers ?? null,
    usedWorkers,
    counts,
    reportedDurationS: round(report.stats.duration / 1000, 2),
    toFirstTestS: round(firstStart, 2),
    testPhaseS: round(testPhaseS, 2),
    testTimeS: round(testTimeS, 2),
    testTimeByProject,
    idealTestPhaseS: round(usedWorkers > 0 ? testTimeS / usedWorkers : 0, 2),
    utilization: round(usedWorkers > 0 && testPhaseS > 0 ? testTimeS / (usedWorkers * testPhaseS) : 0, 3),
    longest: sorted[0] === undefined ? null : brief(sorted[0]),
    slowest: sorted.slice(0, 15).map(brief),
    failures,
    tests,
  };
}
