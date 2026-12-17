# Pipeline: faster, and how far it can go

The test, build and deploy pipeline after the changes on the `ci-speed` branch, measured against perf/PIPELINE-BASELINE.md (2026-12-16, commit 9cfd939).
Every test still runs, on both projects, before every deploy; no test, helper, fixture or snapshot was edited, skipped, renamed or moved.
Commit IDs here are from before master was split on 2026-12-17; perf/RESULTS.md maps them to the current ones.

## Results

| | Before | After | Speed-up | Floor | 100x target |
| --- | --- | --- | --- | --- | --- |
| CI push to live | p50 1775 s, best 885 s | about 535 s (8.9 min) when GitHub hands out both macOS runners at once, about 510 s with the shards now balanced on 1-worker timings; 2937 s in the measured run, where one shard waited 303 s and the other went unpicked twice, then waited 604 s | 3.3x from the p50 and 1.7x from the best, both with no queue | about 80 s with a runner per test, about 185 to 235 s with five macOS runners, about 500 s with the two GitHub hands out | 17.75 s: not reachable |
| Local `pnpm verify` | p50 143.76 s | p50 117.03 s, measured on the idle Mac (3 samples) | 1.23x | about 57 s (CPU bound) | 1.44 s: not reachable |
| `content:validate` | 10.58 s here, 19 to 34 s on CI | about 4 to 5 s here (from its CPU time) | 2.5x | - | - |
| Build (`pnpm build`) | 11.30 s here, 23 to 34 s on CI | about 5 s here, 11 to 17 s on CI | 2x to 3x | - | - |

The local "after" numbers come from `pnpm perf:pipeline run --label after` on the idle Mac (perf/results/pipeline-after.json, perf/RESULTS.md).
The estimates under "Local timings" were taken while up to seven agents shared the Mac (one-minute load 3 to 31), and they came out too low: the end-to-end tests did not get faster on more workers.
On CI the largest variable is still GitHub's macOS capacity, which hands this repository one or two runners at a time and sometimes none (see "The macOS queue").

## What changed

### CI (.github/workflows/pages.yml)

One macOS job that ran `pnpm verify` on 1 Playwright worker became four kinds of jobs that run at the same time:

- **checks** (ubuntu-latest, 4 vCPU): `pnpm check` (typecheck, Biome, content:validate, Vitest) in a 48 to 81 s job, beside the end-to-end jobs instead of before them; nothing in it needs macOS fonts.
- **e2e** (2 macOS jobs): each installs the cached tools, builds the site and runs half of the 430 tests, `playwright test --shard=i/2`, on 1 worker, as before (see "Workers on CI").
  The tests are split by their recorded CI durations (scripts/e2e/timings.json, from the 2-worker runs, refreshed with `pnpm e2e:timings <report.json>`) by scripts/e2e/shards.ts, a Playwright reporter that uses the public `preprocess` and `testRun.skipSharding` API instead of Playwright's split by test count; tests with no recorded time get their project's mean.
  The reporter fails the run if the shard does not run exactly the tests it was given, and the two shards run every one of the 430 tests exactly once (checked with `--list` for every shard).
- **report** (ubuntu): merges the shards' blob reports into one HTML report and `e2e-report.json`; nothing waits for it.
- **deploy** (ubuntu): runs only on `refs/heads/master`, after the checks and both shards pass, and publishes the build shard 1 uploaded once its own tests passed.

The deploy job has `needs: [checks, e2e]` and `if: github.ref == 'refs/heads/master'`.
An `if` with no status function gets an implicit `success() &&`, and a matrix job counts as failed in `needs` when any of its legs fails or is cancelled, so a failure in either shard or in the checks skips the deploy (as in every `ci-speed` run where a shard failed to start: the deploy stayed skipped).
The Pages artifact exists only if shard 1's tests passed, and `deploy-pages` fails without it.

Caching and setup:

- Node and the Playwright browsers are cached together by image, architecture, Node version and Playwright version (192 MB, restored in 9 to 10 s); a hit skips the 10 s Node download and the 18 to 41 s browser download.
- `playwright install --only-shell`: headless Chromium runs the headless shell, so the full Chrome for Testing (5 to 27 s of the old download) is never needed.
- `deploy-pages@v5` with `reporting_interval: 1000` asks every second instead of every five whether the site is live.

Concurrency:

- No workflow-wide `pages` group any more: it made every push wait for the whole build of the push before it (661 and 769 s in the baseline).
- The checks and each e2e shard have their own group per branch with `cancel-in-progress: true`: a newer push stops the older push's tests, which it makes moot.
- The deploy job alone is in the `pages` group with `cancel-in-progress: false`: a newer deploy waits for one that is publishing and replaces one that is still waiting, so a publish is never cut off, and an older build cannot go live after a newer one (the newer push already cancelled its tests).

### Workers on CI

CI keeps 1 Playwright worker per runner, as the baseline had.
With company on the 3-vCPU M1 runner, WebKit starves, and keyboard-driven tests slow down several times over; the test timeout is Playwright's default 30 s (90 s with `test.slow()`).
The webkit-mobile test `capstone.spec.ts:135` took 6.8 to 9.4 s on 1 worker (4 baseline runs), 29.6 s on 2 workers (99% of its timeout), and 24.7 s, then 32.4 s and a timeout, on 3 workers (run 49909781736).
On 3 workers `labs.spec.ts:555` and `:693` also reached 75% and 72% of their timeouts.
On 1 worker no test passes 40% of its timeout (run 49912522516: at most `exam.spec.ts:202` on chromium, 11.7 of 30 s, and the slowest test, `practice.spec.ts:387` on webkit, 20.8 of its 90 s); only `accounts.spec.ts:170` once hit 30.1 s in the baseline, a race in the app that 9cfd939 already fixed (see "The one baseline timeout").
So more workers per runner would only trade speed for flaky deploys; no test timeout was raised.

### Shards

Why two shards: the free plan allows five macOS jobs at once, and five shards were measured first, but GitHub picked up only one or two of them at a time (see "The macOS queue"), so shards past two only waited.
Five shards with every runner at once would take about 230 to 250 s per job on 1 worker (about 900 s of tests over 5, plus about 55 s of setup and build), but GitHub never ran more than two at once in these runs.
Why e2e stays on macOS: the visual baselines carry the `darwin` suffix and macOS fonts, the layout assertions depend on font metrics, and WebKit on Linux is not Safari's WebKit.

### Local (package.json, playwright.config.ts, scripts/parallel.ts)

- `pnpm check` runs typecheck, lint, content:validate and the unit tests at the same time (scripts/parallel.ts): each script's output is printed whole when it ends, under a header with its time and result, then one summary line; any failure fails the command, and Ctrl-C stops every script.
- `pnpm verify` runs `check` and `build` at the same time, then the end-to-end tests, which need the build.
- Playwright also runs the tests of one file on different workers (`fullyParallel: true`; every test has its own browser context and fake API), and locally uses half the cores (5 here, as before), fewer while other work keeps cores busy, at least 1: 9 workers ran the suite no faster than 5 and used a third more CPU (perf/RESULTS.md).

### The content check (scripts/content/lib/fingerprint.ts and context.ts)

The content pipeline runs in `content:validate` and again in the build's `ccp-content` plugin; both now use about 40% of the CPU they did, and check exactly the same things.

- 48% of its time was R7 hashing every 6-word shingle with SHA-256 again for every module's set; each shingle's digest is now computed once (a memo of up to a million entries) and only the modulo differs per set.
  `crypto.hash('sha256', s, 'buffer')` gives the same bytes as `createHash('sha256').update(s).digest()`.
- 13% was R2 starting `git show HEAD:<path>` once per file; HEAD's `content/` is now read with one `git ls-tree` and one `git cat-file --batch`, and any other path still uses `git show`.
  tests/unit/context-head.test.ts (new) checks, byte for byte against `git show`, non-ASCII text, a file with no final newline, an empty file, files changed or deleted in the working tree, a file not in HEAD, and a repository with no commit.
- Both report the same 13 rules and 0 findings, and the 369 existing unit tests of the rules, the fingerprints and the build pass unchanged.
- Measured back to back under the same load: 34.6 and 29.7 s before against 9.4 and 11.9 s after (28 and 28 CPU-s against 10 and 12).

Running the content pipeline once instead of twice was not done: the plugin also builds the content chunks, so sharing one pass needs a cache keyed by every input (the files, HEAD, and today's date for the date rules), which is more risk than the 4 to 5 s it would still save.

## Measured CI runs (branch `ci-speed`)

Seconds; "pickup" is the job's creation to its start.

| Run | Commit | Layout | Checks (pickup + job) | e2e shards (pickup + job) | Result |
| --- | --- | --- | --- | --- | --- |
| 49893845167 | 281e8f9 | 5 shards x 2 workers, cold cache | 2 + 81 | 1: 606 + 217; 2 to 5: never picked up | failed: "The job was not acquired by Runner of type hosted even after multiple attempts" |
| 49898345020 attempt 1 | c49cfd2 | 5 shards x 2 workers | 2 + 48 | 3: 3 + 198; 4: 4 + 187; 1, 2, 5: never picked up | failed (same) |
| 49898345020 attempt 2 | c49cfd2 | re-run of shards 1, 2, 5 | - | 2: 304 + 255; 1, 5: never picked up | failed (same) |
| 49905126688 attempt 1 | 52ad219 | 2 shards x 3 workers | 1 + 62 | 2: 303 + 357; 1: never picked up | failed (same) |
| 49905126688 attempt 2 | 52ad219 | re-run of shard 1 | - | 1: 5 + 323 | passed: all 430 tests across both attempts, 395 passed, 35 skipped |
| 49909781736 | fd2dfea | 2 shards x 3 workers | 1 + 62 | 2: 303 + 368, `capstone.spec.ts:135` timed out (webkit, 32.4 s); 1: cancelled after 13 minutes unpicked | failed: the 3-worker timeout |
| 49912522516 attempt 1 | 2118b3a | 2 shards x 1 worker (final) | 1 + 51 | 1: 303 + 521; 2: never picked up | failed: not picked up |
| 49912522516 attempt 2 | 2118b3a | re-run of shard 2 | - | 2: never picked up | failed: not picked up |
| 49912522516 attempt 3 | 2118b3a | re-run of shard 2 | - | 2: 604 + 466 | passed: all 430 tests across the attempts, 395 passed, 35 skipped |

Inside a 5-shard job with a warm cache (run 49898345020, shard 4): set up 3, checkout 3, cache restore 9, pnpm 4, setup-node with the store cache 8, install 2, `playwright install` 1, build 15 (the content plugin 12 of it, was 30 to 34), tests 133, uploads 3, post steps 3.
With a cold cache (run 49893845167, shard 1): setup-node 12, `playwright install --only-shell` 9 (18 to 41 before), build 21.
Inside the final 2-shard jobs on 1 worker (run 49912522516): set up 3, checkout 3, cache restore 8, pnpm 5, setup-node 7, install 1 to 3, `playwright install` 1, build 14 to 18, tests 458 (shard 1, 216 tests) and 414 (shard 2, 214 tests), uploads 4, post steps and Complete job 13.

Every e2e shard on 1 or 2 workers that got a runner passed.
The final layout ran all 430 tests in run 49912522516: 198 + 197 passed and 18 + 17 skipped, the same 395 and 35 as locally.
Its merged report then refreshed scripts/e2e/timings.json with 1-worker durations (838 s in all), which splits the shards at 419 and 419 s of recorded time, against 458 and 414 s of tests with the 2-worker timings used in that run.
The 3-worker layout passed once (run 49905126688, 279 and 312 s of tests) and then timed out (run 49909781736); see "Workers on CI".

### The macOS queue

On 2026-12-16 GitHub's macOS arm64 pool picked up jobs within seconds, after about 5 or 10 minutes, or not at all, for this workflow before and after the change:

- The baseline's single macOS job that day: picked up after 603 s, 4 s, never (901 s) and 606 s.
- The 22 e2e jobs of the `ci-speed` runs: 3 within 5 s, 4 after 303 or 304 s, 2 after 604 or 606 s, 12 never (GitHub cancels them after 15 minutes), and 1 cancelled by hand after 13 minutes.
- At most two of them ever ran at once, and from 20:59 to 21:05 none ran while two still waited, so this was GitHub's pool, not the plan's limit of five; no other run of the owner's repositories was using macOS runners.
- In each of the three 2-shard runs, one shard was picked up after 303 s and the other was not; the re-runs were picked up after 5 s in one run, and after another 15-minute miss and then 604 s in the other.
- The pickups cluster at about 0, 300 and 600 s, so GitHub seems to retry a waiting job every 5 minutes and give up after the third try.

When a shard is never picked up, "Re-run failed jobs" re-runs only that shard; the other keeps its result, and the deploy runs once both pass.
A second workflow, .github/workflows/rerun-unstarted.yml, re-runs the jobs GitHub never started (`gh run rerun --failed` on `workflow_run`, with `actions: write`), at most twice per run and never after a test failure.

### The one baseline timeout

`accounts.spec.ts:170` (chromium) hit the 30 s timeout once in the baseline (run 49837358100, commit 750fe00), where it otherwise takes 1.1 to 3.4 s; it was a race in the app, not slowness.
The test fills the Profile page's exam date and clicks Save as soon as the page shows; the page snapshot at the failure (its error-context.md) has the field empty, "No exam date set", and Save disabled, which the click waited on until the timeout.
`ExamDate` in src/app/screens/Profile.tsx copied the saved date into the field's state in an effect that also ran on mount, a frame after the field appeared, so on the slow runner Playwright's fill landed in that gap and the effect wiped it.
9cfd939, already on master before this work, makes the effect follow the saved date only when it changes, and adds tests/regressions/2026-12-16-exam-date-typed-before-first-effects-is-wiped.spec.ts; the test passed in every run since (1.1 to 9.7 s), and no other effect in src/ copies a saved value into a field's state this way.

## Local timings (estimates)

This Mac was shared with up to seven agents, so these are not comparable samples; the owner measures the real "after" with `pnpm perf:pipeline` on an idle machine.

| Step | Before (p50, idle) | After, measured under load | After, estimated idle |
| --- | --- | --- | --- |
| `content:validate` | 10.58 | 6.0 at load 7 (inside verify); 9.4 to 14.8 at load 8 to 21 | 4 to 5 |
| `pnpm check` | 20.79 (in a row) | 15.0 at load 7 (inside verify); 49.9 at load 8 to 13 | 9 to 10 (Vitest alone is 8.75, near its own CPU bound) |
| `pnpm build` | 11.30 | 6.7 at load 7 (inside verify, beside `check`) | about 5 |
| `pnpm e2e` | 93.76 alone, 111.76 inside verify, on 5 workers | 121.5 and 138.9 on 9 workers at load 3 to 31; 148.8 on 4 | 55 to 70 on 9 workers (481 CPU-s over 9 to 10 busy cores, plus heat) |
| `pnpm verify` | 143.76 | 145.5 at load 7 to 14: `check` and `build` in 15.0 s, then e2e on the 3 workers the load left | 65 to 85 |

Flakiness at the new local settings: the full e2e run passed 6 times in a row with no failure or flaky test, 395 passed and 35 skipped each time (the 35 the tests skip themselves): 4 times as configured (`workersNow` gave 1, 4, 1 and 3 workers under the load) and twice at 9 workers, the idle-machine count.

`perf/pipeline/run.ts` works unchanged: it runs `pnpm verify`, `pnpm check` and the Playwright commands as before, and its `--reporter` flag replaces the config's reporters, which only matter for `--shard`.
With the scripts now running at the same time, the per-phase split inside `verify` and `check` comes from parallel.ts's summary line rather than from pnpm's `$ command` lines.

## Floors, and why 100x is not reachable

### CI push to live: 100x is 17.75 s

- Publishing through GitHub Pages with no install, build or test at all takes at least 26 s (runner pickup, checkout, upload, the deploy job), and 38 s with the tools to run anything (perf/PIPELINE-BASELINE.md).
  That is 1.5x and 2.1x the 17.75 s target before a single test runs.
- The tests need the production build, then Playwright's start, then the longest test: on a cached shard that is 3 + 3 + 9 + 4 + 8 + 2 + 15 + 3 (pickup, checkout, cache, pnpm, Node, install, build, Playwright start) + 16 (the longest test, `practice.spec.ts:387`, alone on a runner) + 6 (upload, post steps) + 10 (deploy) = about 80 s, with one runner per test, which no plan offers.
  That bound alone is 4.5x the target, so nothing can do better than 22x from the p50.
- With real runners, the e2e work is the bound, and on 1 worker per runner (see "Workers on CI") it is the tests' own time on GitHub's 3-vCPU M1: 644 to 885 s for the whole suite in the baseline, 872 s in run 49912522516 (458 + 414).
  With the five macOS runners the free plan allows, that is at least 130 to 175 s of tests, plus about 45 s of setup and build and 10 s of deploy: about 185 to 235 s, at most 8x to 10x from the p50.
  With the two runners GitHub hands this repository, it is at least 436 s of tests at perfect balance, plus about 50 s of setup, build and post steps and 10 s of deploy: about 500 s, at most 3.5x from the p50.
- The 535 s with no queue (the longer shard's 521 s job, then the deploy job's 10 to 16 s measured on master in the baseline) is within about 7% of that two-runner floor, and the rebalanced shards should close most of the rest; the queue, not the work, decides how far below 1775 s a given push lands.

### Local `pnpm verify`: 100x is 1.44 s

- The longest test alone, webkit-mobile `practice.spec.ts:387`, takes 5.5 s at its fastest on an idle machine: 3.8x the target with everything else free.
- The work takes 585 CPU-seconds (check 92, build 13, e2e 481; perf/PIPELINE-BASELINE.md); the content speed-up takes about 13 CPU-s off, so 10 cores need at least about 57 s: 40x the target, and at most 2.5x from 143.76 s.
- The new layout, about 10 s of checks and build at the same time and then 55 to 70 s of e2e on 9 workers, is within about 15 to 50% of that bound; the rest is the e2e run's tail (the longest tests share a slower efficiency core) and the fanless Mac slowing under sustained load.
- The only way to 1.44 s would be not running the tests (a cache that skips unchanged steps), which the owner ruled out.

## Branch and trigger

The `ci-speed` push trigger was used only to time these runs and is removed again in the last commit; `workflow_dispatch` runs the full gate on any branch without publishing, since the deploy job runs only for master.
