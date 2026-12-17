/**
 * The repository's GitHub Actions history through `gh`: every run attempt, every job's queue and run time, every step,
 * the annotations that say why a job failed, and the build log split into the phases of `pnpm verify`, the Playwright
 * workers and per-test durations. Read-only: it never triggers or re-runs anything. Logs are cached under the work
 * directory, since a finished job's log never changes and GitHub deletes it after the retention period.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type ListTest, listTests, type Phases, type TLine, verifyPhases, vitestSummary } from './parse.ts';
import { round, type Stats, stats, sum } from './stats.ts';

const exec = promisify(execFile);

async function gh(args: readonly string[]): Promise<string> {
  const { stdout } = await exec('gh', args, { maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}
const api = async <T>(path: string): Promise<T> => JSON.parse(await gh(['api', path])) as T;

interface GhStep {
  number: number;
  name: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}
interface GhJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  started_at: string;
  completed_at: string | null;
  runner_name: string | null;
  labels: string[];
  steps?: GhStep[];
}
interface GhRun {
  id: number;
  name: string;
  event: string;
  head_sha: string;
  display_title: string;
  conclusion: string | null;
  status: string;
  created_at: string;
  run_started_at: string;
  updated_at: string;
  run_attempt: number;
}

const secondsBetween = (a: string | null | undefined, b: string | null | undefined): number | null =>
  a === null || a === undefined || b === null || b === undefined
    ? null
    : round((Date.parse(b) - Date.parse(a)) / 1000, 1);

export interface CiStep {
  number: number;
  name: string;
  conclusion: string | null;
  startedAt: string | null;
  seconds: number | null;
}

export interface CiLogFacts {
  runnerImage: string | null;
  imageVersion: string | null;
  os: string | null;
  region: string | null;
  runnerVersion: string | null;
  /** setup-node's pnpm store cache. */
  nodeCache: { hit: boolean; sizeMb: number | null; restoreS: number | null } | null;
  playwrightDownloads: { name: string; seconds: number }[];
  verify: Phases | null;
  vitest: Omit<ReturnType<typeof vitestSummary>, 'fileS'> & { slowestFiles: [string, number][] };
  e2e: {
    tests: number | null;
    workers: number | null;
    resultLine: string | null;
    byProject: Record<
      string,
      { tests: number; passed: number; failed: number; skipped: number; testTimeS: number; spanS: number }
    >;
    slowest: Pick<ListTest, 'project' | 'title' | 'durationS'>[];
    failed: string[];
  } | null;
}

export interface CiJob {
  id: number;
  name: string;
  conclusion: string | null;
  runner: string | null;
  labels: string[];
  createdAt: string;
  startedAt: string;
  completedAt: string | null;
  /** Job created (eligible to run) until a runner picked it up. */
  queueS: number | null;
  runS: number | null;
  steps: CiStep[];
  annotations: { level: string; message: string }[];
  log: CiLogFacts | null;
}

export interface CiAttempt {
  runId: number;
  attempt: number;
  workflow: string;
  event: string;
  sha: string;
  title: string;
  conclusion: string | null;
  /** When the run was created: the push (or the dispatch). */
  runCreatedAt: string;
  attemptStartedAt: string;
  updatedAt: string;
  /** The run's creation until the first job was created: the wait for the `pages` concurrency group. */
  concurrencyWaitS: number | null;
  /** The run's creation until the deploy job completed, when it deployed: push to live. */
  pushToLiveS: number | null;
  /** This attempt's start until the deploy job completed. */
  attemptToLiveS: number | null;
  jobs: CiJob[];
}

export interface CiSummary {
  repo: string;
  collectedAt: string;
  runner: { macos: string; ubuntu: string; source: string };
  attempts: CiAttempt[];
  summary: {
    attemptsByConclusion: Record<string, number>;
    failureReasons: { runId: number; attempt: number; reason: string }[];
    pushToLiveS: Stats;
    buildQueueS: Stats;
    buildRunS: Stats;
    deployJobS: Stats;
    /** Per build step name, over the successful deploys. */
    buildStepsS: Record<string, Stats>;
    verifyPhasesS: Record<string, Stats>;
    e2eWorkers: number[];
  };
}

/** Timestamped log lines: `2026-12-16T17:01:15.4918080Z text`, with escape codes removed. */
function logLines(raw: string): TLine[] {
  const out: TLine[] = [];
  let origin: number | null = null;
  for (const line of raw.replace(ESCAPE, '').split('\n')) {
    const m = /^\uFEFF?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) ?(.*)$/.exec(line);
    if (m === null) continue;
    const t = Date.parse(m[1] as string) / 1000;
    origin ??= t;
    out.push({ t: t - origin, text: (m[2] as string).replace(/\r$/, '') });
  }
  return out;
}

/** Terminal colour codes, which the logs API keeps. */
const ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

/** The facts a job log holds: the runner image, cache use, downloads, and the phases of `pnpm verify`. */
export function logFacts(raw: string): CiLogFacts {
  const lines = logLines(raw);
  const value = (pattern: RegExp): string | null => {
    for (const l of lines) {
      const m = pattern.exec(l.text);
      if (m !== null) return (m[1] as string).trim();
    }
    return null;
  };
  const osAt = lines.findIndex((l) => /##\[group\]Operating System/.test(l.text));
  const os = osAt < 0 ? null : `${lines[osAt + 1]?.text.trim()} ${lines[osAt + 2]?.text.trim()}`;

  const cacheHit = lines.find((l) => /^Cache hit for:/.test(l.text));
  const size = value(/^Cache Size: ~(\d+) MB/);
  const sizeAt = lines.find((l) => /^Cache Size:/.test(l.text));
  const restored = lines.find((l) => /^Cache restored successfully/.test(l.text));
  const nodeCache =
    cacheHit === undefined && size === null
      ? null
      : {
          hit: cacheHit !== undefined,
          sizeMb: size === null ? null : Number(size),
          restoreS: sizeAt && restored ? round(restored.t - sizeAt.t, 1) : null,
        };

  const playwrightDownloads: CiLogFacts['playwrightDownloads'] = [];
  lines.forEach((l, i) => {
    const m = /^Downloading (.+?) from https:/.exec(l.text);
    if (m === null) return;
    const done = lines.slice(i + 1).find((d) => / downloaded to /.test(d.text));
    if (done !== undefined)
      playwrightDownloads.push({ name: m[1] as string, seconds: round(done.t - l.t, 1) });
  });

  // `pnpm verify`: from its group line to the next step's group line.
  const start = lines.findIndex((l) => /^##\[group\]Run pnpm verify/.test(l.text));
  let verify: Phases | null = null;
  let vitest: CiLogFacts['vitest'] = {
    files: 0,
    tests: 0,
    failedFiles: 0,
    failedTests: 0,
    durationS: null,
    split: {},
    notes: [],
    slowestFiles: [],
  };
  let e2e: CiLogFacts['e2e'] = null;
  if (start >= 0) {
    const endRel = lines.slice(start + 1).findIndex((l) => /^##\[group\]Run /.test(l.text));
    const body = lines
      .slice(start + 1, endRel < 0 ? undefined : start + 1 + endRel)
      .filter((l) => !/^##\[(end)?group\]|^(shell|env):|^ {2}PNPM_HOME/.test(l.text.trim()));
    verify = verifyPhases(body);
    const v = vitestSummary(body.map((l) => l.text));
    const { fileS, ...rest } = v;
    vitest = {
      ...rest,
      slowestFiles: Object.entries(fileS)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10),
    };
    const tests = listTests(body);
    const byProject: NonNullable<CiLogFacts['e2e']>['byProject'] = {};
    for (const project of new Set(tests.map((t) => t.project))) {
      const mine = tests.filter((t) => t.project === project);
      const ran = mine.filter((t) => t.durationS !== null);
      const first = ran[0];
      const last = ran.at(-1);
      byProject[project] = {
        tests: mine.length,
        passed: mine.filter((t) => t.status === 'passed').length,
        failed: mine.filter((t) => t.status === 'failed').length,
        skipped: mine.filter((t) => t.status === 'skipped').length,
        testTimeS: round(sum(ran.map((t) => t.durationS ?? 0)), 1),
        spanS: first && last ? round(last.t - (first.t - (first.durationS ?? 0)), 1) : 0,
      };
    }
    const resultLine = body.find((l) => /^\s*\d+ passed \(/.test(l.text))?.text.trim() ?? null;
    e2e = {
      tests: verify.e2eTests ?? null,
      workers: verify.e2eWorkers ?? null,
      resultLine,
      byProject,
      slowest: [...tests]
        .filter((t) => t.durationS !== null)
        .sort((a, b) => (b.durationS ?? 0) - (a.durationS ?? 0))
        .slice(0, 15)
        .map(({ project, title, durationS }) => ({ project, title, durationS })),
      failed: tests.filter((t) => t.status === 'failed').map((t) => `[${t.project}] ${t.title}`),
    };
  }
  return {
    runnerImage: value(/^Image: (.+)$/),
    imageVersion: (() => {
      const at = lines.findIndex((l) => /^Image: /.test(l.text));
      return at < 0 ? null : (/^Version: (.+)$/.exec(lines[at + 1]?.text ?? '')?.[1] ?? null);
    })(),
    os,
    region: value(/^Region: (.+)$/),
    runnerVersion: value(/^Current runner version: '(.+)'/),
    nodeCache,
    playwrightDownloads,
    verify,
    vitest,
    e2e,
  };
}

async function jobLog(work: string, repo: string, id: number): Promise<string | null> {
  const dir = join(work, 'ci-logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.log`);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  try {
    const raw = await gh(['api', '--allow-escape-sequences', `repos/${repo}/actions/jobs/${id}/logs`]);
    writeFileSync(file, raw);
    return raw;
  } catch {
    return null;
  }
}

/** Every attempt of every run, with its jobs, steps, failure reasons and parsed logs. */
export async function collectCi(root: string, work: string, log: (line: string) => void): Promise<CiSummary> {
  const repo = (
    await exec('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd: root })
  ).stdout.trim();
  const runs = (
    await gh([
      'api',
      '--paginate',
      `repos/${repo}/actions/runs?per_page=100`,
      '--jq',
      '.workflow_runs[] | tojson',
    ])
  )
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as GhRun);
  log(`CI: ${runs.length} runs in ${repo}`);
  const attempts: CiAttempt[] = [];
  for (const run of runs) {
    for (let n = 1; n <= run.run_attempt; n++) {
      const meta = await api<GhRun>(`repos/${repo}/actions/runs/${run.id}/attempts/${n}`);
      const { jobs } = await api<{ jobs: GhJob[] }>(
        `repos/${repo}/actions/runs/${run.id}/attempts/${n}/jobs?per_page=100`,
      );
      const out: CiJob[] = [];
      for (const job of jobs) {
        const ran = job.runner_name !== null && job.runner_name !== '' && (job.steps?.length ?? 0) > 0;
        const annotations =
          job.conclusion === 'failure' || job.conclusion === 'cancelled'
            ? (
                await api<{ annotation_level: string; message: string }[]>(
                  `repos/${repo}/check-runs/${job.id}/annotations`,
                )
              ).map((a) => ({ level: a.annotation_level, message: a.message }))
            : [];
        const raw = ran ? await jobLog(work, repo, job.id) : null;
        out.push({
          id: job.id,
          name: job.name,
          conclusion: job.conclusion,
          runner: job.runner_name,
          labels: job.labels,
          createdAt: job.created_at,
          startedAt: job.started_at,
          completedAt: job.completed_at,
          queueS: ran ? secondsBetween(job.created_at, job.started_at) : null,
          runS: ran ? secondsBetween(job.started_at, job.completed_at) : null,
          steps: (job.steps ?? []).map((s) => ({
            number: s.number,
            name: s.name,
            conclusion: s.conclusion,
            startedAt: s.started_at,
            seconds: secondsBetween(s.started_at, s.completed_at),
          })),
          annotations,
          log: raw === null ? null : logFacts(raw),
        });
      }
      const deploy = out.find((j) => j.name === 'deploy' && j.conclusion === 'success');
      const firstJob = [...out].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
      attempts.push({
        runId: run.id,
        attempt: n,
        workflow: run.name,
        event: meta.event,
        sha: meta.head_sha.slice(0, 7),
        title: run.display_title,
        conclusion: meta.conclusion,
        runCreatedAt: run.created_at,
        attemptStartedAt: meta.run_started_at,
        updatedAt: meta.updated_at,
        concurrencyWaitS:
          firstJob === undefined ? null : secondsBetween(meta.run_started_at, firstJob.createdAt),
        pushToLiveS: deploy ? secondsBetween(run.created_at, deploy.completedAt) : null,
        attemptToLiveS: deploy ? secondsBetween(meta.run_started_at, deploy.completedAt) : null,
        jobs: out,
      });
    }
  }
  attempts.sort((a, b) => Date.parse(a.attemptStartedAt) - Date.parse(b.attemptStartedAt));
  return {
    repo,
    collectedAt: new Date().toISOString(),
    runner: RUNNERS,
    attempts,
    summary: summarize(attempts),
  };
}

/** GitHub's standard runners for public repositories (docs: supported-github-runners), which this repository is. */
const RUNNERS = {
  macos: 'macos-latest (macos-26-arm64): 3 vCPU Apple M1, 7 GB RAM, 14 GB SSD',
  ubuntu: 'ubuntu-latest (ubuntu-24.04 x64): 4 vCPU, 16 GB RAM, 14 GB SSD',
  source: 'github/docs data/reusables/actions/supported-github-runners.md, public repositories',
};

function summarize(attempts: readonly CiAttempt[]): CiSummary['summary'] {
  const byConclusion: Record<string, number> = {};
  for (const a of attempts)
    byConclusion[a.conclusion ?? 'none'] = (byConclusion[a.conclusion ?? 'none'] ?? 0) + 1;
  const failureReasons = attempts
    .filter((a) => a.conclusion !== 'success')
    .map((a) => {
      const job = a.jobs.find((j) => j.conclusion === 'failure' || j.conclusion === 'cancelled');
      const annotation = job?.annotations.find((x) => x.level === 'failure');
      const failedTests = job?.log?.e2e?.failed ?? [];
      const reason = [annotation?.message, ...failedTests.map((t) => `failed test: ${t}`)]
        .filter(Boolean)
        .join('; ');
      return { runId: a.runId, attempt: a.attempt, reason: reason || (a.conclusion ?? 'unknown') };
    });
  const deploys = attempts.filter((a) => a.workflow === 'Deploy to GitHub Pages' && a.pushToLiveS !== null);
  const builds = attempts
    .filter((a) => a.workflow === 'Deploy to GitHub Pages')
    .flatMap((a) => a.jobs.filter((j) => j.name === 'build' && j.runS !== null));
  const okBuilds = deploys.flatMap((a) => a.jobs.filter((j) => j.name === 'build'));
  const stepNames = [...new Set(okBuilds.flatMap((j) => j.steps.map((s) => s.name)))];
  const buildStepsS: Record<string, Stats> = {};
  for (const name of stepNames) {
    buildStepsS[name] = stats(
      okBuilds.flatMap((j) => j.steps.filter((s) => s.name === name).map((s) => s.seconds ?? Number.NaN)),
    );
  }
  const verifies = okBuilds
    .map((j) => j.log?.verify)
    .filter((v): v is Phases => v !== null && v !== undefined);
  const verifyPhasesS: Record<string, Stats> = {};
  for (const name of ['typecheck', 'lint', 'content:validate', 'test', 'build', 'e2e']) {
    verifyPhasesS[name] = stats(verifies.map((v) => v.phases[name] ?? Number.NaN));
  }
  verifyPhasesS['vite build'] = stats(verifies.map((v) => v.viteBuildS ?? Number.NaN));
  verifyPhasesS['check-budgets'] = stats(verifies.map((v) => v.checkBudgetsS ?? Number.NaN));
  verifyPhasesS['e2e startup'] = stats(verifies.map((v) => v.e2eStartupS ?? Number.NaN));
  verifyPhasesS.total = stats(verifies.map((v) => v.totalS));
  return {
    attemptsByConclusion: byConclusion,
    failureReasons,
    pushToLiveS: stats(deploys.map((a) => a.pushToLiveS ?? Number.NaN)),
    buildQueueS: stats(builds.map((j) => j.queueS ?? Number.NaN)),
    buildRunS: stats(okBuilds.map((j) => j.runS ?? Number.NaN)),
    deployJobS: stats(
      deploys.flatMap((a) =>
        a.jobs
          .filter((j) => j.name === 'deploy')
          .map((j) => secondsBetween(j.createdAt, j.completedAt) ?? Number.NaN),
      ),
    ),
    buildStepsS,
    verifyPhasesS,
    e2eWorkers: builds.map((j) => j.log?.e2e?.workers).filter((w): w is number => typeof w === 'number'),
  };
}
