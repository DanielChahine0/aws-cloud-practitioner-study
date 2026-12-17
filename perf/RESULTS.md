# Speed results: before and after

The final before and after numbers for the site, its accounts API, and the build, test and deploy pipeline, measured on 2026-12-16 and 2026-12-17.
Every test still runs before every deploy; no test, helper, fixture or snapshot was edited, skipped or deleted.

## How they were measured

- Site and API: `pnpm perf run` on the idle Mac (a MacBook Air M4, 10 cores, fanless), the before code (commit 9cfd939 in its own worktree) and the after code back to back, against the bench Worker and database (perf/README.md).
- The files are perf/results/before-idle.json and perf/results/after-idle.json; compare them with `pnpm perf report perf/results/before-idle.json perf/results/after-idle.json`.
- The first before run (perf/results/before.json) shared the Mac with other agents' builds, which slowed its CPU-bound figures up to five times, so it is not used here.
- The heavy pull cases were measured again in both trees after a harness fix: each run now deploys its own tree's Worker before its first request, where the first runs had read the heavy log's page boundaries from the other tree's code.
- Everything the changes did not touch (first visit, reload, Profile, the client CPU work, the static files) came out at 1.0x, so the two runs compare fairly.
- Pipeline: `pnpm perf:pipeline run` on the idle Mac, 5 samples a step before and 3 after (perf/results/pipeline-before.json, perf/results/pipeline-after.json); CI from the GitHub Actions runs listed in perf/PIPELINE-FAST.md.

## Site and API

Flows in Chromium, p50 in ms from the flow's start to ready; the phone profile adds 150 ms of latency, 1.6 Mbit/s down and a 4x slower CPU.

| Flow | Before desktop | After desktop | Speed-up | Before phone | After phone | Speed-up |
| --- | --- | --- | --- | --- | --- | --- |
| An answer reaches the server (typical log) | 5,234 | 116 | 45x | 5,236 | 237 | 22x |
| An answer reaches the server (heavy log) | 5,270 | 143 | 37x | 5,320 | 325 | 16x |
| Admin page, 25 users | 2,763 | 296 | 9.3x | 6,668 | 2,091 | 3.2x |
| Admin page, 10 users | 1,286 | 304 | 4.2x | 3,750 | 1,839 | 2.0x |
| Login, heavy log (3,580 events) | 1,028 | 455 | 2.3x | 4,699 | 1,718 | 2.7x |
| Login, typical log (881 events) | 408 | 334 | 1.2x | 1,680 | 979 | 1.7x |
| Login, new account | 323 | 225 | 1.4x | 1,282 | 730 | 1.8x |
| First visit, reload, Profile, repeat visit | - | - | 1.0x | - | - | 1.0x |

API requests on a reused connection, p50 in ms:

| Request | Before | After | Speed-up | D1 round trips |
| --- | --- | --- | --- | --- |
| Sync with nothing new | 128 | 48 | 2.7x | 3 to 1 |
| Push 1 answer | 171 | 54 | 3.2x | 4 to 1 |
| Push 25 answers | 155 | 46 | 3.4x | 4 to 1 |
| A new device's whole pull of 3,580 events | 416 (4 requests) | 95 (1 request) | 4.4x | 12 to 1 |
| Login | 101 | 56 | 1.8x | 2 to 2 |
| Sign up | 120 | 41 | 3.0x | 2 to 1 |
| Admin: one user's events (881) | 79 | 65 | 1.2x | 2 to 1 |

The three bottlenecks, in the order they cost time:

1. Every change waited 5 seconds before it was sent; it is now sent as soon as it is saved.
2. The admin page asked for each user's log in its own request, 26 requests and 26 preflights for 25 users; it now asks once, for pages of whole users.
3. Each API request made 3 or 4 D1 round trips of 30 to 55 ms, and a pull came in pages of 1,000 events; each request now makes one batch (login two), and a page holds 5,000 events.

A placement hint that ran the Worker next to the database (`aws:us-east-1`) made every request 25 to 40 ms slower on the bench, because forwarding the request cost more than the round trips it shortened, so the Worker runs at the edge nearest each visitor.

### Why 100x is out of reach

- Only the answer flow had a wait to remove: 100x of 5,234 ms is 52 ms, and one push of the answer to the server takes 54 ms on its own (p50, warm connection), before the site has even saved it locally; the best reached is 116 ms, 45x.
- perf/BASELINE.md put that flow's floor at about 30 ms with the Worker next to the database, but measured that way every request was 25 to 40 ms slower, so the push from the nearest edge is the floor.
- Logins, reloads and first visits are bound by round trips, bytes and replaying the log: perf/BASELINE.md puts their floors at 2 to 6x on desktop and 2 to 4x on the phone.
- The 25-user admin page could still gain about 7x more on desktop (its floor is about 40 ms) if the server sent each user's summary instead of the whole log; it now sends all 7,628 events in one request and summarizes them in the page.

## Build, test and deploy

| Step | Before p50 | After p50 | Speed-up |
| --- | --- | --- | --- |
| Local `pnpm verify` | 143.8 s | 117.0 s | 1.23x |
| Local `pnpm check` | 20.8 s | 11.0 s | 1.9x |
| `pnpm build` | 11.3 s | 4.6 s | 2.5x |
| `pnpm content:validate` | 10.6 s | 4.1 s | 2.6x |
| Local `pnpm e2e` | 93.8 s (430 tests) | 98.4 s (474 tests) | 1.05x a test |
| CI, push to live with no queue | 1,775 s (best 885 s) | about 535 s | 3.3x (1.7x from the best) |

- Locally, `pnpm check` runs its four scripts at the same time, and `pnpm verify` runs `check` and the build at the same time before the end-to-end tests; the content check hashes each shingle once and reads HEAD in one batch.
- The end-to-end tests run on half the cores, as before: 9 workers ran them no faster than 5 on this fanless Mac and used a third more CPU.
- On CI, the checks run on Linux beside two macOS shards of the end-to-end tests, split by recorded test time, on one worker each, since WebKit on the 3-vCPU runners timed out next to other tests.
- GitHub often gives this account one or two macOS runners and sometimes none; .github/workflows/rerun-unstarted.yml re-runs a job it never started.

### Why 100x is out of reach

- CI: 100x is 17.75 s, and publishing to Pages alone, with no build and no test, takes at least 26 s.
- Locally: 100x is 1.44 s, and the longest test alone takes 5.5 s, while the whole gate needs about 570 CPU-seconds, at least 57 s on 10 cores.
- The only way under either bound is to skip tests, which is ruled out.

## Commit IDs

On 2026-12-17 master's history was rewritten to split 750fe00 into 15 commits, so the IDs these files name from before then changed; the code at each is the same.
The results files and the CI run records keep the old IDs, which are the ones measured.

| Before | Now | Commit |
| --- | --- | --- |
| 750fe00 | f45e1ad | Add accounts, a phone tab bar and a Profile page (now c04d530 to f45e1ad) |
| 47720ca | fbfc588 | Show the admin page's users as cards on a narrow screen |
| 9cfd939 | de32c4b | Keep a date typed into Profile right as it opens |
| ad628e1 | caa6b2e | Send each change at once, and answer each API request in one round trip |
| 4e1d4ff | 2b67c16 | Run the gate's checks at the same time, and split CI's tests across two Macs |
| f30aa08 | 8b6e30d | Add the speed harness, and the before and after it measured |
