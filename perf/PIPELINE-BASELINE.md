# Pipeline baseline (before)

The build, test and deploy pipeline, timed step by step and end to end before any optimization, on 2026-12-16.
Local numbers are from this Mac at commit 9cfd939 plus the uncommitted `perf/` work; CI numbers are every GitHub Actions run of the repository.
The raw data is `perf/results/pipeline-before.json`: every sample, every CI attempt, every e2e test and Vitest file.
Commit IDs here are from before master was split on 2026-12-17; perf/RESULTS.md maps them to the current ones.

## Reproduce

```sh
pnpm perf:pipeline run --label after        # every step and the CI history; about 70 minutes on an idle machine
pnpm perf:pipeline compare perf/results/pipeline-before.json perf/results/pipeline-after.json
pnpm perf:pipeline report perf/results/pipeline-before.json   # all tables below, and the floor arithmetic
pnpm perf:pipeline ci --label after         # only the GitHub Actions history (no local CPU)
pnpm perf:pipeline steps                    # the steps and their default sample counts
```

Options: `--only a,b` and `--skip a,b` pick steps, `--samples N` overrides every count, `--merge` keeps the other steps of an existing file, `--reuse-tree` keeps the last snapshot, `--in-place` measures the checkout itself, `--work DIR` (default `$TMPDIR/ccp-pipeline`), `--port` (default 4417), `--max-load` (default 3) and `--max-foreign` (default 100).

How it measures (perf/pipeline/):

- Every step runs in a snapshot of the working tree (a clone of HEAD plus every uncommitted change) with its own node_modules from the same pnpm store, so the real dist/ and node_modules are never touched and other agents' edits cannot change what is measured.
- Before every sample it waits until no foreign vite, vitest, playwright, browser, tsc, biome, wrangler or `perf/run.ts` process uses the CPU and the one-minute load is at most 3, and records the load.
- Each sample runs under `/usr/bin/time -l` (wall, user and sys CPU of the whole process tree, peak RSS), with every output line timestamped, and `ps` sampled twice a second.
- WebKit's content, network and GPU processes are XPC services launched by launchd, not children of Playwright, so `time` cannot see their CPU; the harness adds it from `ps` CPU time (column "CPU-s" includes it).
- A sample during which other user processes used more than one core on average is discarded and redone; macOS's own daemons (WindowServer, fseventsd, Spotlight, crash reporting) react to the command itself, so they are recorded but do not discard.
- E2E runs use E2E_PORT=4417 and a JSON reporter on top of `list`; nothing in any config, test or source file was changed.

The file was assembled with `--merge` over several invocations, because four harness bugs surfaced on the way and each affected step was re-measured whole.
pnpm 12 takes `--store-dir` only before the command, so the first cold installs failed in 0.01 s.
The snapshot copied this results file, which `biome check .` rejected until the harness wrote it in Biome's JSON layout, so the first lint samples failed.
WebKit's XPC processes and the system's reaction to our own file writes first counted as foreign load, which discarded every WebKit sample.
A hard kill of the harness left one `vite preview` running; it was stopped, and the harness now interrupts gracefully.

## Environment

| | This Mac | CI build job | CI deploy job |
| --- | --- | --- | --- |
| Machine | MacBook Air Mac16,12, Apple M4 | GitHub-hosted `macos-latest` | GitHub-hosted `ubuntu-latest` |
| CPU | 10 cores (4 performance, 6 efficiency), fanless | 3 vCPU Apple M1 (VM) | 4 vCPU x64 |
| Memory | 16 GB | 7 GB | 16 GB |
| OS | macOS 27.2.1 (26B131) | macOS 26.7.3, image macos-26-arm64 20261207.0551.1 (20261130.0538.1 on Dec 6), region westus | Ubuntu 24.04 |
| Playwright workers | 5 (`floor(10 / 2)`) | 1 (`floor(3 / 2)`), in all 5 runs | - |
| Vitest workers | 7 to 8 (`10 - round(load)`) | at most 2 (`3 - 1`) | - |

Runner sizes are GitHub's standard runners for public repositories (github/docs `supported-github-runners.md`); the repository is public.
Tools: Node 24.21.0, pnpm 12.8.1 (a native binary), TypeScript 7.0.2 (`tsc` native), Biome 2.5.15, Vitest 5.0.3, Vite 8.3.2 (Rolldown), Playwright 1.63.0 with Chrome headless shell 153.0.8010.12 (build 1243) and WebKit 26.6 (build 2359), gh 2.102.0.
`tsc --noEmit` has no `incremental`, so there is no tsbuildinfo cache; Biome keeps no cache; Vite 8's build reads no `node_modules/.vite` cache (cold and warm builds match).

## Local timings

Seconds of wall time; n samples; "max" stands in for p95 at these sample sizes.
CPU-s is user plus sys of the whole process tree, plus WebKit's XPC processes.

| Step | n | min | p50 | max | mean | CPU-s p50 | peak RSS MB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `pnpm install --frozen-lockfile`, cold (fresh clone, empty store, network) | 1 | 1.21 | 1.21 | 1.21 | 1.21 | 3.6 | 123 |
| install, store warm, no node_modules (CI after its cache restore) | 3 | 0.14 | 0.14 | 0.19 | 0.16 | 0.27 | 39 |
| install, warm (node_modules present) | 5 | 0.03 | 0.03 | 0.03 | 0.03 | 0.03 | 28 |
| `playwright install chromium webkit`, empty folder (network) | 1 | 9.39 | 9.39 | 9.39 | 9.39 | 10.7 | 280 |
| `playwright install chromium webkit`, installed | 5 | 0.23 | 0.23 | 0.24 | 0.23 | 0.28 | 165 |
| typecheck | 5 | 0.47 | 0.48 | 0.48 | 0.48 | 2.2 | 690 |
| lint | 5 | 0.36 | 0.37 | 0.44 | 0.38 | 2.6 | 218 |
| content:validate | 5 | 10.56 | 10.58 | 10.64 | 10.59 | 11.5 | 436 |
| test (Vitest, results cache warm) | 5 | 8.61 | 8.75 | 9.30 | 8.86 | 72.9 | 419 |
| test, cold (`node_modules/.vite` and `.vite-temp` cleared) | 3 | 8.91 | 8.96 | 9.10 | 8.99 | 71.8 | 409 |
| vite build | 5 | 11.11 | 11.20 | 11.34 | 11.20 | 12.4 | 700 |
| check-budgets | 5 | 0.11 | 0.11 | 0.11 | 0.11 | 0.10 | 79 |
| build (`vite build && check-budgets`) | 5 | 11.21 | 11.30 | 11.31 | 11.27 | 12.6 | 697 |
| build, cold (`node_modules/.vite` and `.vite-temp` cleared) | 3 | 11.21 | 11.25 | 11.30 | 11.25 | 12.5 | 698 |
| `vite preview` until it answers (process; 0.25 s inside) | 5 | 0.32 | 0.32 | 0.32 | 0.32 | 0.44 | 205 |
| a Chromium and a WebKit launch to a blank page (0.09 s and 0.30 s inside) | 5 | 0.64 | 0.65 | 0.86 | 0.69 | 0.74 | 161 |
| e2e, chromium-desktop only | 3 | 38.94 | 39.35 | 41.14 | 39.81 | 207 | 477 |
| e2e, webkit-mobile only | 3 | 53.09 | 54.28 | 59.08 | 55.48 | 237 | 407 |
| e2e, both projects (`pnpm e2e`) | 3 | 90.12 | 93.76 | 93.96 | 92.61 | 481 | 448 |
| the 3 slowest tests, both projects, one worker | 3 | 26.68 | 27.45 | 36.89 | 30.34 | 25.2 | 363 |
| `pnpm check` | 5 | 20.56 | 20.79 | 20.98 | 20.79 | 91.9 | 694 |
| **`pnpm verify`** | 3 | 131.42 | **143.76** | 164.70 | 146.63 | 704 | 700 |

Inside `pnpm verify` (from the timestamps of its own output):

| Phase | sample 1 | sample 2 | sample 3 | p50 | share of p50 |
| --- | --- | --- | --- | --- | --- |
| typecheck | 0.46 | 0.51 | 0.53 | 0.51 | 0.4% |
| lint | 0.37 | 0.43 | 0.43 | 0.43 | 0.3% |
| content:validate | 10.74 | 10.87 | 10.67 | 10.74 | 7.5% |
| test (Vitest) | 9.36 | 8.99 | 9.02 | 9.02 | 6.3% |
| build (vite build 11.2, check-budgets 0.12) | 11.63 | 11.37 | 11.31 | 11.37 | 7.9% |
| e2e (0.83 to 0.87 s to `Running 430 tests using 5 workers`) | 132.09 | 99.21 | 111.76 | 111.76 | 77.7% |
| total | 164.70 | 131.42 | 143.76 | 143.76 | |

The e2e phase inside verify (99 to 132 s) is slower than the same e2e run alone (90 to 94 s), and it burns more CPU-seconds for identical work (about 525 to 675 CPU-s against 481).
The likely cause is heat: a MacBook Air has no fan and verify keeps every core busy for over two minutes; `pmset` records no thermal warning, and confirming the clock speed needs `sudo powermetrics`.

### Vitest breakdown

- 184 files, 2047 tests, 8.75 s p50; Vitest's split of its tracked time: tests 65%, import 27%, transform 7%, worker 1%.
- Its own note: "184 workers spawned, ~75 to 84 ms startup each", because every file gets a fresh isolated worker.
- 73 CPU-s in 8.75 s: about 8.3 cores busy, so it is already close to its CPU bound on this Mac (73 / 10 = 7.3 s).
- The longest file is `tests/unit/game-content.test.ts` (3.33 s), then `forms.test.ts` (1.96 s) and `exam-date-fidelity.property.test.ts` (1.80 s); the 184 file spans add up to 28.4 s.
- Clearing the results cache changes nothing measurable (8.96 against 8.75 s).

### Playwright breakdown

- 430 tests: 215 per project; 395 run and 35 are skipped by the tests themselves (23 in chromium-desktop, 12 in webkit-mobile), the same 35 as on CI.
- 5 workers configured and used; process start to `Running 430 tests` is 1.3 s (config, the 0.25 s webServer start, test listing).
- Test time (the sum of all test durations) is 395 to 409 s: chromium-desktop 156 to 163 s, webkit-mobile 233 to 254 s.
- At perfect balance over 5 workers that is 79 to 82 s, against a measured test phase of 88 to 92 s: utilization 0.86 to 0.90.
- CPU: 333 CPU-s in the Playwright tree plus 144 to 161 CPU-s in WebKit's XPC processes, about 5.2 cores busy on average.
- The slowest tests, alone on one worker: webkit-mobile `practice.spec.ts:387` 5.70 s, chromium-desktop `practice.spec.ts:125` 4.88 s, webkit-mobile `practice.spec.ts:125` 4.17 s, chromium-desktop `practice.spec.ts:387` 3.83 s, webkit-mobile `exam.spec.ts:202` 3.49 s.
- Inside the full 5-worker run the same tests take 8 to 15.5 s, because they share the CPU.

### Failures during the local runs

One of four full e2e runs failed on a flaky WebKit test; the harness kept the sample and its output, and ran a fourth.

```
[webkit-mobile] tests/e2e/practice.spec.ts:304 › a backup exports, survives a wiped browser and imports once (2.7s)
Error: console errors and page errors during the test
+   "page error: /localhost:4417/content/index.b2f5eb4d.json due to access control checks.",
  at e2e/helpers.ts:41
```

It passed in the other three full runs, the three webkit-only runs and the three `verify` runs.
Nothing else failed.

## CI timings

### Every run

| Run | Commit | Trigger | Result | Concurrency wait | Runner queue | Build job | Deploy job | Push to live |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 6 runs, Nov 16 to 25 | bb40d4c to 208c65b | push, dispatch | not started: "account is locked due to a billing issue" | - | - | - | - | - |
| 47591917210, Dec 6 | 208c65b | dispatch | `visual.spec.ts` Home screenshot differed (before the en_CA fix) | 2 s | 2 s | 782 s | - | - |
| 47593343448, Dec 6 | e6fea99 | push | success | 0 s | 3 s | 871 s | 10 s | **885 s** |
| 49837358100, Dec 16 | 750fe00 | push | `accounts.spec.ts:170` timed out after 30 s (chromium) | 1 s | 603 s | 1068 s | - | - |
| 49841082635, Dec 16 | 47720ca | push | success | 661 s | 4 s | 1097 s | 13 s | **1775 s** |
| 49844864660 attempt 1 | 9cfd939 | push | "The job was not acquired by Runner of type hosted even after multiple attempts" | 769 s | 901 s, then failed | - | - | - |
| 49844864660 attempt 2 | 9cfd939 | re-run 47 s later | success | 3 s | 606 s | 1051 s | 16 s | **3394 s** (1676 s from the re-run) |

Every macOS job carries the annotation "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times."
The concurrency wait is the `pages` group (cancel-in-progress false): a push waits for the whole build of the push before it.
Push to live runs from the run's creation (the push) to the deploy job's completion; it excludes GitHub's webhook delay before the run exists and the CDN after deploy-pages reports success.
Two older `pages build and deployment` runs (GitHub's branch-based Pages builder, Nov 24 and 25, before this workflow) went from push to live in 32 s and 25 s with no tests.

Push to live: n 3, min 885 s, **p50 1775 s**, max 3394 s, mean 2018 s.

### Inside the build job (successful runs)

| Step | 47593343448 | 49841082635 | 49844864660 #2 | min | p50 |
| --- | --- | --- | --- | --- | --- |
| Set up job | 3 | 4 | 4 | 3 | 4 |
| checkout | 3 | 3 | 3 | 3 | 3 |
| pnpm/action-setup | 5 | 4 | 4 | 4 | 4 |
| setup-node with the pnpm store cache (100 MB) | 7 | 14 | 15 | 7 | 14 |
| `pnpm install --frozen-lockfile` | 4 | 1 | 2 | 1 | 2 |
| `playwright install chromium webkit` (no cache: downloads every run) | 26 | 18 | 41 | 18 | 26 |
| AppleLocale en_CA | 1 | 0 | 0 | 0 | 0 |
| **`pnpm verify`** | 803 | 1036 | 969 | 803 | **969** |
| configure-pages | 1 | 2 | 1 | 1 | 1 |
| upload-pages-artifact | 3 | 2 | 2 | 2 | 2 |
| post steps and Complete job | 12 | 9 | 7 | 7 | 9 |
| deploy job (pickup, setup, deploy-pages polling every 5 s) | 10 | 13 | 16 | 10 | 13 |

`playwright install` downloads Chrome for Testing (4.8 to 26.7 s), Chrome headless shell (3.6 to 4.5 s), WebKit (7.9 to 12.0 s) and FFmpeg (0.4 to 0.7 s); headless runs only launch the headless shell.

Inside `pnpm verify` on CI:

| Phase | 47593343448 | 49841082635 | 49844864660 #2 | p50 | on this Mac (p50) | CI / Mac |
| --- | --- | --- | --- | --- | --- | --- |
| typecheck | 2.11 | 2.18 | 1.92 | 2.11 | 0.51 | 4.1x |
| lint | 1.57 | 1.12 | 1.42 | 1.42 | 0.43 | 3.3x |
| content:validate | 33.71 | 19.13 | 28.46 | 28.46 | 10.74 | 2.6x |
| test (Vitest) | 73.69 | 64.25 | 97.85 | 73.69 | 9.02 | 8.2x |
| build (vite build; check-budgets 0.2 to 0.3) | 23.03 | 30.17 | 33.72 | 30.17 | 11.37 | 2.7x |
| e2e | 669.28 | 918.60 | 805.59 | 805.59 | 111.76 | 7.2x |
| e2e start to `Running N tests using 1 worker` | 2.66 | 2.59 | 4.77 | 2.66 | 0.84 | |
| total | 803.63 | 1035.81 | 969.15 | 969.15 | 143.76 | 6.7x |

E2E on CI: 372 to 430 tests on **1 worker** in every run; test time chromium-desktop 269 to 337 s, webkit-mobile 375 to 548 s.
The slowest CI tests are the same as locally: `practice.spec.ts:387` (16.1 to 26.9 s), `practice.spec.ts:125` (11.3 to 17.7 s), `practice.spec.ts:252` (11.5 to 14.5 s), `exam.spec.ts:186` (9.7 to 11.2 s).
Vitest on CI: 64 to 98 s for the same 2047 tests, `tests/unit/game-content.test.ts` the longest file (3.5 to 6.6 s), and Vitest's own hint "~6.47 s faster with isolate: false".

## Part 1: The top 3 bottlenecks

Ranked by their share of the wall clock.

### Local `pnpm verify` (143.8 s p50)

1. **The e2e run: 111.8 s, 78%.**
   It is 395 browser tests at about 1 s each, 481 CPU-s, spread over 5 Playwright workers on a 10-core Mac (`workersNow(floor(cores / 2))`), using about 5.2 cores.
   WebKit is the heavier project (233 to 254 s of test time against 156 to 163 s).
   Inside verify it runs 19% slower than alone, likely from heat.
2. **The content pipeline, twice: 21.6 s, 15%.**
   `content:validate` (10.7 s) and the `ccp-content` plugin's `buildStart` inside `vite build` (10.8 s of its 11.2 s, as Rolldown's own timing says) each load and validate the whole content set; the plugin also builds the chunks.
   Both run on one core (CPU-s equals wall), back to back, on the path to the e2e run.
3. **Vitest: 9.0 s, 6%.**
   73 CPU-s across 7 to 8 workers, 27% of it importing modules again in each of 184 isolated workers.

typecheck (0.5 s), lint (0.4 s), check-budgets (0.1 s), the preview server (0.25 s) and the browser launches (0.1 to 0.3 s) add up to under 1.5 s.

### CI push to live (1775 s p50)

In the median run (49841082635):

1. **The e2e run on one worker: 919 s, 52% of push to live (and 83% to 89% of `pnpm verify` in every run).**
   The 3-vCPU runner gives `floor(3 / 2) = 1` Playwright worker, so all 395 tests run one after another; with that worker nothing else is left to parallelize.
2. **Waiting before any work: 665 s, 37% (0 to 1676 s across runs).**
   The `pages` concurrency group made this push wait 661 s for the build before it (769 s in the next run), and the macOS runner queue took 603 and 606 s in two of five started builds and never came in a third (901 s, then a failure).
3. **The rest of `pnpm verify` on the M1 VM: 117 s, 7%.**
   Vitest takes 64 to 98 s on at most 2 workers, and the content pipeline runs twice for 19 to 34 s plus 23 to 34 s.
   Next come the per-run Playwright download (18 to 41 s) and tool setup (17 to 26 s).

## Part 2: Floors and the 100x verdict

### Local `pnpm verify`

Baseline: p50 **143.76 s**, so 100x means **1.44 s**.

What we cannot change without editing, skipping or deleting tests:

- The tests themselves: 430 tests, 395 of which run (unchanged test code), each in a real browser against the production build.
- The lone longest test: webkit-mobile `practice.spec.ts:387` takes **5.5 s at its fastest** (p50 5.70 s) alone on one worker with no other load.
  A test runs in one browser page on one worker; Playwright cannot split it.
- Browser start-up: 0.09 s (Chromium) and 0.30 s (WebKit) per worker.

What we can change: the order and overlap of steps, the worker counts, the content pipeline, the build, caching of tools, and the machine's heat.

Lower bounds, each measured:

- **The longest test alone: 5.5 s, which is 3.8x the 1.44 s target by itself**, even if building, serving and every other test took no time.
- **The critical path at perfect parallelism: 17.45 s.**
  The e2e tests run against the production build, so the chain is vite build 11.20 s (10.8 s of it the content build), then `vite preview` 0.25 s, then a WebKit launch 0.30 s, then the longest test 5.70 s.
  typecheck, lint, content:validate and Vitest (whose longest file is 3.3 s) can all run beside it.
  The build part can shrink (caching the content build, for example), which leaves the 6 s of the last three.
- **The CPU bound: 58.5 s.**
  `check` + `build` + `e2e` measured alone use 91.9 + 12.6 + 481 = 585 CPU-s (inside one sustained verify the same work used 704 CPU-s, so the smaller figure is the safe bound).
  Ten cores at perfect parallelism need at least 585 / 10 = 58.5 s, and 6 of the 10 are efficiency cores, so the true bound is higher.
  The e2e run alone is 481 CPU-s, so at least 48 s; its CPU is the browsers rendering the app and running axe for each test, which unedited tests keep doing.

The floor is the largest bound: **58.5 s, so the most any change can give is 143.76 / 58.5 = 2.5x.**
**100x (1.44 s) is not reachable**: the CPU bound is 41x the target, and even the single longest test is 3.8x the target.
The only way to 1.44 s would be not running the tests, which is not allowed.

### CI push to live

Baseline: p50 **1775 s**, so 100x means **17.75 s** (8.85 s from the best run, 885 s).

What we cannot change (fastest observed of each, in seconds):

| Fixed cost | Fastest | Typical |
| --- | --- | --- |
| macOS runner pickup | 2 | 4, often 600+, once never |
| Set up job | 3 | 4 |
| checkout | 3 | 3 |
| configure-pages and upload-pages-artifact | 3 | 3 |
| post steps and Complete job | 5 | 9 |
| deploy job: pickup, setup, deploy-pages (which polls every 5 s) | 10 | 13 |
| **Publishing to Pages through Actions with no install, build or test at all** | **26** | **36** |
| pnpm/action-setup, setup-node with the store cache, `pnpm install` | 12 | 20 |
| **With the tools to run anything** | **38** | **56** |

GitHub's own branch-based Pages builds of this repository, which ran no tests, took 25 s and 32 s from push to live, which matches the 26 s.

So:

- **100x (17.75 s) is not reachable, even if the build and every test took zero seconds**: publishing alone costs at least 26 s, 1.5x the target, and 38 s with the tools, 2.1x.
- Even a no-change re-run that skipped all tests, which is not allowed, would stay above the target.
- From the median, the most any change could give is 1775 / 38 = **47x**, with zero build and test work.

With the work that must stay (unedited tests, on the same free runners), the floor is higher:

- The e2e tests need the production build: 23 s at the fastest on the M1 runner (it can shrink with caching).
- Then Playwright start-up: 2.6 s.
- Then the longest test on the M1 runner, run alone because the runner has one worker: 16.1 s.
- **That makes 38 + 23 + 2.6 + 16.1 = about 80 s at perfect parallelism across runners (unlimited e2e shards): at most 22x from the median and 11x from the best run.**
- On one runner the e2e run is bound by its test time: 771 to 885 s for today's 428 to 430 tests, so at least 257 s even with perfect use of all 3 vCPU (if the CPU allowed), plus about 61 s of setup and build.

### What caching alone could reach

- Legitimate caches, which change no test work: the Playwright browsers on CI (saves 13 to 36 s per run), and a content build cached by its inputs (saves about 10 s locally and 25 to 30 s on CI when content did not change).
- A no-change re-run that cached every step's result by its inputs (pnpm 12's `pnpm pipeline`, Turborepo or Nx) would finish local verify in well under a second, over 100x.
- It does that only by not running the tests, which the owner has ruled out, so it does not count.
- On CI the same trick still pays the 26 to 38 s floor above, so it would not reach 100x there either.

## Part 3: Candidate fixes, ranked by expected gain

Estimates are from the measurements above; each needs confirming with the "after" run.

### CI (push to live 1775 s p50, 885 s best)

| # | Change | Expected gain | Estimated new time | Risk |
| --- | --- | --- | --- | --- |
| 1 | Shard the e2e run over 4 macOS jobs (`playwright test --shard=i/4`), each with the build | e2e 806 s to about 210 s | build job about 1051 to 350 s (300 s with 3) | Medium: four macOS runners per push, while capacity is already short (603 to 901 s waits seen); free for public repositories |
| 1b | Or 2 to 3 Playwright workers on the 3-vCPU runner (a CI-specific cap) | e2e 806 s to about 450 s | build job about 700 s | Medium to high: CPU contention, and one 30 s timeout already happened on 1 worker |
| 2 | Let a newer push cancel an older build still running (keep the deploy job itself uncancellable) | the 661 to 769 s concurrency waits on back-to-back pushes | push to live loses up to about 12 min | Low: intermediate commits are not deployed, which is the intent |
| 3 | Move typecheck, lint, content:validate and Vitest to a parallel `ubuntu-latest` job (4 vCPU, 16 GB, better availability) | 87 to 130 s off the critical path | build job about 945 s, or about 300 s with 1 | Low: none of them render fonts; the deploy must wait for both jobs |
| 4 | Cache the Playwright browsers by Playwright version, and install only the headless shell (`--only-shell`) | 18 to 41 s to about 5 to 10 s | minus 13 to 31 s | Low |
| 5 | Run the content pipeline once (validate and build share or cache one pass) | 19 to 34 s on CI | minus about 25 s | Medium: a `scripts/` change; it must keep every rule, including the ones that use today's date |
| 6 | Deploy from the build job and poll deploy-pages faster | 3 to 6 s | minus about 5 s | Low |
| 7 | Vitest `isolate: false` | Vitest's own estimate 6.5 s on CI | only matters if 3 is not done | Medium: shared module state between test files; a test config change |

Together (1, 2, 3, 4), an uncontended push to live comes to about 5 to 6 minutes: about 3x from the best run and 5x to 6x from the median.
The macOS queue stays the largest variable: the screenshot baselines need macOS fonts and the snapshots may not be redrawn, so at least the visual tests keep a macOS runner on the critical path.

### Local `pnpm verify` (143.8 s p50)

| # | Change | Expected gain | Estimated new time | Risk |
| --- | --- | --- | --- | --- |
| 1 | More Playwright workers on an idle machine (the cap is `floor(cores / 2)` = 5, while 5 of 10 cores sit idle) | e2e 112 s to about 60 s (its CPU bound is 48 s) | about 90 s | Medium: contention can flake timing-sensitive tests; `workersNow` must still back off for parallel worktrees |
| 2 | Run `check` beside build and e2e instead of before them | up to 21 s, about 10 to 15 s after CPU contention | about 130 s, about 75 to 80 s with 1 | Low to medium |
| 3 | Run the content pipeline once, or cache the content build by its inputs | about 10.7 s | about 133 s | Medium (as CI 5) |
| 4 | Vitest `isolate: false` | about 1.8 s (Vitest's estimate) | about 142 s | Medium (as CI 7) |

Together, about 60 to 70 s: about 2 to 2.4x, close to the 58.5 s floor.

### Confirmed and refuted

- **CI e2e collapses to 1 worker: confirmed.** All 5 runs print "Running N tests using 1 worker"; the 3-vCPU runner gives `floor(3 / 2) = 1`, and the load check can only lower it.
- **No Playwright browser cache on CI: confirmed.** Every run downloads the browsers again (about 850 MB once unpacked) in 18 to 41 s, including the full Chrome for Testing, which headless runs never launch.
- **The strictly serial chain: confirmed.** `verify` is `check && build && e2e`, and `check` is four scripts in a row; only build must precede e2e.
- **One job doing everything: confirmed.** One macOS job of 871 to 1097 s, then a 10 to 16 s deploy job.
- **macOS queueing and capacity failures: confirmed.** In 2 of 5 started builds the queue took 603 and 606 s, one attempt was never picked up (901 s), and every macOS job warns of capacity constraints.
- **Work that needs no macOS fonts could run on Linux: confirmed for typecheck, lint, content:validate, Vitest, the build and check-budgets.**
  Only `visual.spec.ts` compares screenshots, but the layout assertions (sideways scroll, label and count positions) depend on font metrics, and WebKit on Linux is not Safari's WebKit, so moving e2e off macOS needs its own proof first.
- **Duplicate work between local verify and CI: confirmed.** The same `pnpm verify` runs on this Mac (and inside `pnpm site:deploy`) and again on CI for every push.
- **Vitest pool and isolation: a real but small cost.** 184 isolated workers at about 80 ms each, 27% of the time importing; worth 1.8 s locally and 6.5 s on CI by Vitest's own estimate.
- **Slow individual specs: real, but they set the floor rather than the total.** `practice.spec.ts:387` and `:125` are the longest everywhere (5.7 s alone here, up to 26.9 s on CI); the bulk is 395 tests of about 1 s.
- **The webServer and the build wait: the webServer is refuted (0.25 s); the build wait is real.** E2E waits 11.4 s locally and 23 to 34 s on CI for the build, mostly the content pipeline.

## Needs the owner's permission

- **Timing CI changes without deploying.** The workflow runs only on pushes to master and on dispatch, and both deploy to production.
  Measuring a changed workflow needs either a push to a test branch with a workflow that runs there and skips the deploy job, or a fork; both mean pushing and changing `.github/`.
- Any change to how many e2e jobs or workers CI uses, to the concurrency group, or to which runner runs what, because it changes the production gate.
- Larger macOS runners (`macos-latest-xlarge`): faster, but billed even for public repositories.
- Vitest `isolate: false` and the Playwright worker cap, because they are test configuration.
- The flaky `practice.spec.ts:304` on WebKit, and the CI timeout in `accounts.spec.ts:170`, belong to the tests' owners; they were recorded, not touched.
