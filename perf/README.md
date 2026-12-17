# perf: the speed harness

`pnpm perf` times the site and its accounts API, end to end, the same way every time.
One command runs every scenario and writes `perf/results/<label>.json`.
A second command turns one or two of those files into Markdown tables, with the ratio between them.
`perf/BASELINE.md` holds the first run (`before`), what it shows, and where the time goes.

It never touches the real accounts.
It talks only to a bench copy of the API: the Worker `ccp-study-api-bench` and the D1 database `ccp-study-bench`, set up in `perf/wrangler.bench.toml`.
Every wrangler call goes through `perf/lib/bench.ts`, which refuses to run unless that file names those two.

## What it measures

| Scenario | File | What |
| --- | --- | --- |
| `static` | `scenarios/static.ts` | The live GitHub Pages site: `index.html`, the entry JS, the CSS, the content index, two module chunks and `sw.js`, each with its size, encoding, cache headers and curl phases, split by CDN hit and miss. |
| `cpu` | `scenarios/cpu.ts` | Client CPU in Node: parse, validate, `derive`, memory replay, Home's work, and the admin `summarize` per log size, then the admin page's whole script work for 1, 10 and 25 users. |
| `api` | `scenarios/api.ts` | Every API endpoint with curl: one cold request (a fresh deploy, so a new isolate), fresh-connection samples, and `--samples` warm requests over one reused connection, with DNS, TCP, TLS, wait and transfer, and the server's own time per D1 call. |
| `flows` | `scenarios/flows.ts` | The user flows in Playwright Chromium, `--runs` times each, on a desktop profile and on a phone profile (150 ms RTT, 1.6 Mbps down, 750 kbps up, CPU 4x): first visit, log in (new, typical, heavy), reload, answer one question until the server has it, open Profile, the admin page with 1, 10 and 25 users, and a repeat visit with the service worker. |

The bench Worker runs `perf/bench-entry.ts`, a wrapper around the real handler of `api/src/index.ts`, unchanged.
The wrapper times each D1 call and sends the times back in `Server-Timing` and `X-Bench-D1`, and names the isolate and the deploy in `X-Bench-Isolate`.
A Worker's clock only moves across I/O, so these server times are the D1 round trips, and the CPU work shows in the gap between them and the wait curl sees.

The flows run against a build of the site in `perf/.build/site` that calls the bench API, served by `vite preview` on port 4173.
`dist/` is never written.
Each flow records marks from an init script (the first frame where the screen is ready), every request from CDP, and a Chrome trace for the main-thread split (script, style/layout/paint, other).

## The data

`perf/lib/population.ts` lists the 25 accounts, and `perf/lib/logs.ts` makes their logs: a simulated learner who studies day by day (reviews, lessons, quizzes, labs, bosses, mocks, incidents), with events that pass the app's own schema.
The heavy account has about 3,600 events (about 940 KB of JSON), the typical one about 880, the new one none.
`bench-admin` is the admin, with 300 events of its own.

`pnpm perf seed` signs each account up and pushes its log through the API, as the site would.
The seed manifest is kept in the bench database (table `perf_meta`).
Every run starts and ends with `pnpm perf restore`, which deletes what runs wrote (rows above the seed's highest rid, sign-ups, sessions) and puts back any missing kv record, so each run sees the same data.
The admin page is measured with fewer users by moving the others to the table `perf_parked` for a while.

## Running it

Once, on a new machine:

```sh
pnpm install
pnpm exec playwright install chromium
npx --yes wrangler@4.174.0 login
```

The harness runs that pinned wrangler (`WRANGLER` in `perf/lib/bench.ts`), since the repo does not install one and a bare `npx wrangler` stops working whenever a newer one is published.

A full run, about 90 minutes (the flows take most of it):

```sh
pnpm perf run --label before
pnpm perf report perf/results/before.json > /tmp/before.md
```

After a change, run the same command with another label and compare:

```sh
pnpm perf run --label after
pnpm perf report perf/results/before.json perf/results/after.json
```

Options of `pnpm perf run`:

- `--only static,cpu,api,flows` runs some scenarios only.
- `--samples 30` sets the warm samples per API case and per static file.
- `--runs 10` sets the runs per flow and profile.
- `--flows '<regex>'` runs only the flows whose name matches, such as `--flows '^f-admin'`.
- `--api '<regex>'` runs only the API cases whose name matches, such as `--api '^admin-users'`.
- `--merge` puts what this run measured into the existing `perf/results/<label>.json`, replacing the same cases and flows, and notes the rerun under `patches`; the report lists those reruns.
- `--skip-build` reuses `perf/.build/site` when it is there.

To measure one thing again, for example the 25-user admin views:

```sh
pnpm perf run --label before --skip-build --merge --only api,flows --api '^admin-users-25$' --flows '^f-admin-25'
```

Other commands:

- `pnpm perf seed` seeds an empty bench, or puts a seeded one back; `pnpm perf seed --wipe` deletes everything first and seeds again.
- `pnpm perf restore` puts the bench back as seeded.

Raw output (every flow run with its waterfall, and the vite build) goes to `perf/.build/`, which git ignores.
The result file is written in the repo's Biome format, so `pnpm lint` stays clean with it checked in.
Typecheck the harness with `pnpm exec tsc -p perf/tsconfig.json --noEmit`; `pnpm lint` covers it already.

## Comparing fairly

- Run before and after from the same machine and network, close in time; the Cloudflare colo, the D1 location and the RTT are in each result's `env`.
- The flows use the real clock, so a run days later sees the same logs a few days older (reviews due, streaks); the `cpu` scenario uses a fixed date.
- Each run first deploys its own tree's Worker to the bench and waits until the edge answers with it, so a before run in another worktree measures the before code; the bench otherwise keeps whatever the last run deployed.
- If the change moves the API's settings (Smart Placement, a read replica, new bindings), make the same change in `perf/wrangler.bench.toml`, or the bench measures the old setup.
- If the change moves a route or the shape of `handle` in `api/src/index.ts`, update `perf/bench-entry.ts` and `perf/scenarios/api.ts` to match.
- The flows find screens by their text and classes (`perf/lib/browser.ts`, `INSTRUMENT`); a change to those needs the same change there.

## Budget

The bench shares the Cloudflare account's free plan: per day, 100,000 D1 rows written, 5,000,000 rows read and 100,000 Worker requests.
A full run writes about 9,000 rows and reads about 1.3 million (most of them the admin and login flows replaying whole logs); the seed wrote about 23,000.
The limits reset at 00:00 UTC.
`perf-push` keeps the events the push cases write, about 900 a run, so restoring stays cheap; `pnpm perf seed --wipe` starts over.
Each result's `budget` field has the harness's own count and the database's 24-hour counters before and after.
Check the counters any time with:

```sh
cd perf && npx --yes wrangler@4.174.0 d1 info ccp-study-bench --config wrangler.bench.toml
```

## Setting up or deleting the bench

From `perf/`, to set it up from nothing (then put the new database id in `wrangler.bench.toml`):

```sh
npx --yes wrangler@4.174.0 d1 create ccp-study-bench --location enam
npx --yes wrangler@4.174.0 d1 execute ccp-study-bench --remote --file ../api/schema.sql --config wrangler.bench.toml
npx --yes wrangler@4.174.0 deploy --config wrangler.bench.toml
cd .. && pnpm perf seed
```

`ORIGINS` in `wrangler.bench.toml` must allow `http://localhost:4173`, the origin of the flows.

To delete it:

```sh
npx --yes wrangler@4.174.0 delete --name ccp-study-api-bench
npx --yes wrangler@4.174.0 d1 delete ccp-study-bench
```
