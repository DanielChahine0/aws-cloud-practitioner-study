# Speed baseline (before)

This is the first full run of `pnpm perf` (`perf/results/before.json`), taken on 2026-12-16 before any optimization.
Other agents' builds shared the Mac during it, which slowed its CPU-bound figures up to five times; perf/RESULTS.md compares a before and an after measured back to back on the idle Mac, which supersede these figures where they differ.
It times the site and its accounts API end to end, ranks where the time goes, and estimates how fast each flow could get.
`perf/README.md` says how to run it again; `pnpm perf report perf/results/before.json perf/results/after.json` compares a later run with this one.
Commit IDs here are from before master was split on 2026-12-17; perf/RESULTS.md maps them to the current ones.

## Summary

- The slowest thing a person waits for is the admin page: 25 users take 2.5 s on desktop and 6.7 s on the phone profile, because it fetches each user's log one after another (26 requests and 26 preflights in series).
- An answer reaches the server 5.4 to 5.7 s after Check, and 95% of that is the sync's 5 s debounce.
- Logging in as the heavy user (3,580 events) takes 1.7 s on desktop and 6.6 s on the phone: four pull pages in series, a client replay after each, and a spurious exam settle that downloads all nine module chunks in the middle.
- Logging in as anyone reloads the whole app after the login answer; on the phone that reload, with the content index on its critical path, is 1.8 s of the 2.2 to 2.6 s.
- Every API call spends 75 to 85% of its time waiting on D1: 1 to 4 round trips in series, about 30 ms each, from the Worker in Toronto (YYZ) to the database in ENAM, while the SQL itself takes under 1 ms.
- Two bugs showed up on the way (details under Bottlenecks): a first pull can settle exams that were already submitted, writing duplicate submits; and the first page load after a login uploads the whole log again.
- 100x is within reach only where the time is a deliberate wait or a loop in series: answer to server on desktop, and the 25-user admin page on desktop with one request; login, reload and first visit can gain 2 to 6x at most, the phone profile 2 to 27x.

## Environment

| What | Value |
| --- | --- |
| Machine | Mac16,12, Apple M4, 10 cores, 16 GB, macOS 27.2.1 |
| Tools | Node 24.21.0, Playwright 1.63.0, Chromium 153.0.8010.12, curl 8.7.1, wrangler 4.174.0 |
| Code | commit 9cfd939, content index `index.b2f5eb4d.json` |
| Cloudflare | colo YYZ (Toronto), HTTP/2, TCP connect p50 5.5 ms, TLS p50 20 ms, preflight wait p50 22 ms on a new connection |
| D1 | `ccp-study-bench`, primary in ENAM, read replication disabled, no Smart Placement (neither config has `[placement]`) |
| GitHub Pages | Fastly POP YYZ, HTTP/2, TCP connect p50 5.2 ms, TLS p50 12 ms, `Cache-Control: max-age=600`, gzip |
| Network | a home connection in Toronto; the phone profile adds Chromium's emulation on top |

## Method

- Everything ran against the bench copy of the API (`ccp-study-api-bench` and `ccp-study-bench`), never production.
- The bench Worker runs `perf/bench-entry.ts`, which calls the real `handle` of `api/src/index.ts` unchanged and reports each D1 call's wall time, SQL time and rows in `Server-Timing` and `X-Bench-D1`.
- The data is 25 seeded accounts with simulated study logs that pass the app's schema (`perf/lib/logs.ts`, `perf/lib/population.ts`): new (0 events), typical (881 events, 224 KB of JSON), heavy (3,580 events, 919 KB), and 22 others from 0 to 620 events; `bench-admin` has 300.
- Every run starts and ends by putting the bench back as seeded, so each measurement sees the same data.
- API: curl from this machine; per case one cold request (a fresh deploy, so a new isolate), up to 10 requests each on a new connection ("fresh"), and 30 warm requests on one reused connection, as a browser sends them; requests that landed on a new isolate are left out of the warm figures and counted apart.
- Flows: Playwright Chromium against a build of the site that calls the bench, served by `vite preview` on port 4173; 10 runs per flow and profile.
- Desktop is 1280x800 with no throttling; the phone profile is 390x844 with Chromium's emulation of 150 ms latency, 1.6 Mbps down, 750 kbps up and a 4x slower CPU.
- Each flow's ready mark is the first animation frame after the screen is complete (an init script watches the DOM); requests come from CDP, and a Chrome trace splits the main thread into script, style/layout/paint and other work.
- Static hosting: curl to the live GitHub Pages site, a new connection per request, split by the CDN's `x-cache` answer.
- Client CPU: the app's own replay code (`derive`, memory, mastery, queue, readiness, the admin `summarize`) run in Node on the seeded logs with a fixed date.
- The rows `f-admin-25` and `admin-users-25` come from a rerun merged into the same file (`pnpm perf run --merge`), because the first run measured the 25-user admin views with every account visible (71, with the API case's sign-ups); the fix keeps exactly the first 25.

## Results

All times are in ms.
"p50 / p95" is the median and 95th percentile over the runs or samples.

### Static hosting (https://danielchahine0.github.io/aws-cloud-practitioner-study/), ms, new connection per request

The first request of a run is the cold one; an edge MISS is fetched from GitHub, a HIT served by the edge.

| file | size | cache-control | first request (edge) | edge MISS p50 | warm TCP | warm TLS | warm wait | warm transfer | warm total p50 | warm total p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| index.html | 440 B (gzip), 782 B raw | max-age=600 | 31 (HIT) | - (n=0) | 5 | 11 | 7 | 1 | 30 | 34 |
| entry JS | 46.0 KB (gzip), 133.9 KB raw | max-age=600 | 37 (HIT) | - (n=0) | 5 | 14 | 7 | 69 | 100 | 119 |
| CSS | 8.0 KB (gzip), 37.7 KB raw | max-age=600 | 33 (HIT) | - (n=0) | 5 | 15 | 7 | 12 | 43 | 51 |
| content index | 90.1 KB (gzip), 445.9 KB raw | max-age=600 | 124 (HIT) | - (n=0) | 5 | 12 | 8 | 8 | 38 | 139 |
| module 1 chunk | 39.5 KB (gzip), 173.7 KB raw | max-age=600 | 33 (HIT) | - (n=0) | 5 | 12 | 8 | 3 | 34 | 40 |
| module 6 chunk (largest) | 75.0 KB (gzip), 336.3 KB raw | max-age=600 | 37 (HIT) | - (n=0) | 5 | 12 | 9 | 7 | 38 | 43 |
| sw.js | 1.2 KB (gzip), 2.5 KB raw | max-age=600 | 33 (HIT) | - (n=0) | 5 | 12 | 6 | 1 | 31 | 33 |

### Client CPU in Node on this machine, ms

| user | events | JSON | parse p50 / p95 | validate p50 / p95 | derive p50 / p95 | memory p50 / p95 | home p50 / p95 | summarize p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| perf-new | 0 | 2 B | 0.0 / 0.0 | 0.0 / 0.0 | 0.0 / 0.0 | 0.1 / 0.1 | 0.7 / 0.9 | 0.7 / 1.0 |
| perf-u07 | 116 | 28.8 KB | 0.2 / 0.4 | 1.1 / 1.5 | 0.1 / 0.2 | 1.0 / 3.7 | 1.8 / 2.8 | 1.6 / 2.2 |
| bench-admin | 300 | 76.2 KB | 0.7 / 0.9 | 2.9 / 3.6 | 0.3 / 0.5 | 4.1 / 6.0 | 5.1 / 8.7 | 4.8 / 7.2 |
| perf-typical | 881 | 223.7 KB | 1.8 / 2.6 | 6.6 / 8.9 | 0.9 / 1.3 | 19.0 / 23.5 | 22.6 / 29.8 | 21.2 / 35.3 |
| perf-heavy | 3580 | 918.6 KB | 7.1 / 9.0 | 28.1 / 32.9 | 3.5 / 4.8 | 164.2 / 185.6 | 173.4 / 188.2 | 169.8 / 188.7 |

The admin page's script work for N users (parse, validate and summarize each log in turn), ms:

| users | events | n | min | p50 | p95 | max |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 300 | 10 | 5.5 | 8.1 | 10.1 | 10.1 |
| 10 | 6375 | 10 | 258.5 | 292.5 | 397.3 | 397.3 |
| 25 | 7628 | 10 | 307.9 | 334.1 | 344.1 | 344.1 |

### API, ms (warm figures are on one reused connection, as a browser sends them)

| case | cold total | cold server | fresh conn p50 | n | min | p50 | p95 | max | server p50 | D1 wait p50 | SQL p50 | D1 trips | response |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| preflight | 59 | 0 | 52 | 30 | 9 | 11 | 24 | 28 | 0 | 0 | 0.0 | 0 | 0 B |
| signup | 167 | 115 | 162 | 30 | 119 | 130 | 143 | 149 | 110 | 110 | 0.3 | 2 | 127 B |
| login | 162 | 93 | 145 | 30 | 77 | 89 | 131 | 150 | 73 | 73 | 0.3 | 2 | 114 B zstd |
| logout | 103 | 47 | 95 | 29 | 66 | 71 | 93 | 118 | 54 | 54 | 0.1 | 1 | 11 B |
| sync-noop | 170 | 115 | 164 | 27 | 91 | 99 | 120 | 121 | 80 | 80 | 0.5 | 3 | 70 B zstd |
| push-1 | 228 | 135 | 219 | 30 | 139 | 149 | 164 | 168 | 126 | 126 | 0.9 | 4 | 81 B zstd |
| push-25 | 207 | 128 | - | 29 | 155 | 181 | 201 | 203 | 146 | 146 | 1.1 | 4 | 82 B zstd |
| reset | 140 | 67 | 128 | 30 | 70 | 75 | 102 | 109 | 60 | 60 | 0.3 | 2 | 12 B |
| pull-heavy-page1 | 214 | 128 | 173 | 28 | 129 | 153 | 188 | 189 | 117 | 117 | 3.0 | 3 | 39.4 KB zstd |
| pull-heavy-full | - | - | - | 30 | 536 | 562 | 890 | 1022 | 468 | 468 | 11.2 | 12 | 140.2 KB zstd |
| pull-incremental | 177 | 98 | 148 | 29 | 93 | 100 | 124 | 134 | 80 | 80 | 0.5 | 3 | 120 B zstd |
| admin-pin | 141 | 80 | 132 | 24 | 77 | 97 | 116 | 117 | 80 | 80 | 0.3 | 2 | 11 B |
| admin-events-new | 117 | 40 | 94 | 28 | 56 | 68 | 134 | 141 | 46 | 46 | 0.2 | 2 | 2 B |
| admin-events-u07 | - | - | 110 | 29 | 53 | 62 | 82 | 129 | 44 | 44 | 0.5 | 2 | 5.0 KB zstd |
| admin-events-typical | - | - | 189 | 30 | 89 | 101 | 148 | 163 | 71 | 71 | 1.8 | 2 | 34.5 KB zstd |
| admin-events-heavy | 251 | 162 | 251 | 30 | 80 | 87 | 127 | 134 | 59 | 59 | 6.5 | 2 | 131.0 KB zstd |
| admin-users-1 | - | - | 102 | 25 | 49 | 56 | 70 | 70 | 37 | 37 | 0.2 | 2 | 105 B zstd |
| admin-users-10 | - | - | 106 | 28 | 74 | 78 | 94 | 100 | 60 | 60 | 0.3 | 2 | 264 B zstd |
| admin-users-25 | 141 | 92 | 140 | 30 | 74 | 82 | 98 | 107 | 62 | 62 | 0.3 | 2 | 456 B zstd |

Phases on a new connection per request (p50 / p95, ms); `edge` is the wait minus the server time:

| case | DNS | TCP | TLS | wait | transfer | total | edge p50 | n |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| preflight | 3.8 / 5.0 | 5.7 / 6.4 | 21.2 / 26.0 | 21.7 / 33.7 | 0.5 / 0.5 | 52.3 / 67.9 | 21.7 | 24 |
| signup | 4.8 / 5.5 | 5.4 / 5.7 | 18.6 / 21.6 | 129.1 / 141.0 | 1.0 / 1.3 | 161.8 / 171.4 | 20.1 | 5 |
| login | 3.7 / 4.6 | 6.0 / 7.0 | 23.3 / 28.0 | 111.0 / 116.1 | 0.9 / 1.0 | 145.0 / 156.9 | 25.1 | 2 |
| logout | 3.6 / 4.0 | 4.8 / 5.4 | 18.5 / 20.0 | 66.4 / 79.1 | 0.9 / 1.0 | 94.8 / 107.0 | 14.1 | 3 |
| sync-noop | 3.9 / 5.3 | 5.7 / 6.4 | 19.8 / 27.0 | 134.4 / 150.4 | 0.9 / 1.7 | 164.3 / 186.6 | 21.1 | 7 |
| push-1 | 3.7 / 4.8 | 6.0 / 6.5 | 20.7 / 23.3 | 190.0 / 218.8 | 0.9 / 1.1 | 219.3 / 249.9 | 29.0 | 5 |
| reset | 3.7 / 4.9 | 6.1 / 6.6 | 20.9 / 32.1 | 89.8 / 120.0 | 1.1 / 1.4 | 128.1 / 150.5 | 15.8 | 6 |
| pull-heavy-page1 | 4.1 / 5.7 | 4.8 / 6.0 | 20.2 / 21.0 | 142.7 / 237.5 | 2.2 / 4.2 | 173.0 / 271.1 | 31.5 | 4 |
| pull-incremental | 3.8 / 4.8 | 5.9 / 7.3 | 24.1 / 27.0 | 114.2 / 132.2 | 1.0 / 1.1 | 148.1 / 167.7 | 29.7 | 7 |
| admin-pin | 4.2 / 4.9 | 5.2 / 5.2 | 16.5 / 20.5 | 99.7 / 117.6 | 0.7 / 1.1 | 131.5 / 144.4 | 17.7 | 2 |
| admin-events-new | 3.7 / 4.0 | 5.2 / 5.9 | 18.5 / 26.2 | 64.5 / 69.6 | 0.8 / 1.1 | 93.6 / 105.6 | 25.5 | 3 |
| admin-events-u07 | 3.5 / 8.3 | 5.6 / 6.2 | 16.9 / 23.4 | 79.3 / 120.2 | 1.1 / 1.4 | 110.2 / 154.0 | 19.3 | 7 |
| admin-events-typical | 3.9 / 5.6 | 5.6 / 6.2 | 22.5 / 31.2 | 91.2 / 144.3 | 61.9 / 69.8 | 189.4 / 248.3 | 22.2 | 7 |
| admin-events-heavy | 4.1 / 5.0 | 5.9 / 6.3 | 18.4 / 23.5 | 124.3 / 215.7 | 6.9 / 142.4 | 251.2 / 301.7 | 33.3 | 2 |
| admin-users-1 | 2.9 / 4.4 | 5.4 / 6.2 | 18.7 / 23.3 | 72.5 / 87.2 | 0.8 / 1.1 | 101.8 / 119.2 | 16.1 | 6 |
| admin-users-10 | 3.1 / 4.3 | 5.3 / 6.8 | 19.5 / 24.3 | 72.6 / 88.6 | 0.8 / 0.9 | 105.9 / 120.1 | 19.0 | 8 |
| admin-users-25 | 2.8 / 3.2 | 5.4 / 6.1 | 14.4 / 16.9 | 121.0 / 139.7 | 0.8 / 1.2 | 140.0 / 164.3 | 29.1 | 5 |

- `preflight`: OPTIONS /sync: the CORS preflight a browser sends before a POST with a JSON body and a bearer token; 0 rows read, 0 written.
- `signup`: POST /signup of a new username; 0 rows read, 4 written.
- `login`: POST /login as perf-typical; 1 rows read, 2 written.
- `logout`: POST /logout of one session (each a session the login case opened); 1 rows read, 1 written.
- `sync-noop`: POST /sync with nothing to send and nothing new (perf-typical); 5 rows read, 1 written.
- `push-1`: POST /sync pushing 1 answer event, from a device that is up to date; 10 rows read, 5 written.
- `push-25`: POST /sync pushing 25 answer events at once (an offline session), from a device that is up to date; 34 rows read, 77 written.
- `reset`: POST /reset of an account holding 1 event (perf-reset), after an untimed push of that event; 5 rows read, 2 written.
- `pull-heavy-page1`: POST /sync from cursor 0 for perf-heavy: the first page (1,000 events) of a new device's pull; 1004 rows read, 1 written.
- `pull-heavy-full`: A new device's whole pull of perf-heavy (3580 events in 4 requests, one after another); 3600 rows read, 4 written.
- `pull-incremental`: POST /sync for perf-heavy with 5 rows new since the cursor; 6 rows read, 1 written.
- `admin-pin`: POST /admin/pin for perf-pin; 2 rows read, 1 written.
- `admin-events-new`: GET /admin/events?user=perf-new (0 events); 1 rows read, 0 written.
- `admin-events-u07`: GET /admin/events?user=perf-u07 (116 events); 118 rows read, 0 written.
- `admin-events-typical`: GET /admin/events?user=perf-typical (881 events); 883 rows read, 0 written.
- `admin-events-heavy`: GET /admin/events?user=perf-heavy (3580 events); 3582 rows read, 0 written.
- `admin-users-1`: GET /admin/users with 1 accounts; 2 rows read, 0 written.
- `admin-users-10`: GET /admin/users with 10 accounts; 11 rows read, 0 written.
- `admin-users-25`: GET /admin/users with 25 accounts; 26 rows read, 0 written.

### User flows in Chromium, ms from the flow's start to ready (p50 of each mark)

| flow | profile | n | min | p50 | p95 | max | other marks (p50) | network busy | script | style, layout, paint | other main thread | requests | bytes | failures |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a-first-visit | desktop | 10 | 249 | 355 | 438 | 438 | fcp 285, lcp 366, login 264 | 37 | 19 | 15 | 21 | 7 (0 API, 0 preflight) | 62.1 KB |  |
| b-login-new | desktop | 10 | 442 | 490 | 649 | 649 | fcp 307, loginAnswered 152, reloadStart 155, homeShell 389, homeReady 389 | 351 | 64 | 25 | 48 | 23 (2 API, 2 preflight) | 127.9 KB |  |
| b-login-typical | desktop | 10 | 527 | 603 | 679 | 679 | fcp 291, loginAnswered 145, reloadStart 147, homeShell 392, homeReady 393 | 387 | 148 | 25 | 60 | 23 (2 API, 2 preflight) | 162.8 KB |  |
| c-reload-typical | desktop | 10 | 85 | 167 | 430 | 430 | fcp 48, homeShell 84, firstApiStart 131, firstApiEnd 343, synced 350 | 76 | 66 | 6 | 42 | 20 (1 API, 0 preflight) | 7.7 KB |  |
| e-profile-typical | desktop | 10 | 118 | 158 | 195 | 195 |  | 0 | 58 | 1 | 2 | 0 (0 API, 0 preflight) | 0 B |  |
| d-answer-typical | desktop | 10 | 5292 | 5412 | 5568 | 5568 | answered 230, syncStart 5243 | 185 | 49 | 15 | 13 | 1 (1 API, 0 preflight) | 1.4 KB |  |
| b-login-heavy | desktop | 10 | 1455 | 1724 | 1998 | 1998 | fcp 299, loginAnswered 157, reloadStart 159, homeShell 378, homeReady 378 | 936 | 802 | 43 | 152 | 38 (5 API, 2 preflight) | 748.5 KB |  |
| c-reload-heavy | desktop | 10 | 255 | 358 | 744 | 744 | fcp 136, homeShell 332, firstApiStart 377, firstApiEnd 574, synced 584 | 23 | 194 | 7 | 37 | 18 (0 API, 0 preflight) | 6.0 KB |  |
| e-profile-heavy | desktop | 10 | 81 | 120 | 202 | 202 |  | 0 | 22 | 1 | 2 | 0 (0 API, 0 preflight) | 0 B |  |
| d-answer-heavy | desktop | 10 | 5432 | 5540 | 5694 | 5694 | answered 298, syncStart 5370 | 170 | 173 | 14 | 14 | 1 (1 API, 0 preflight) | 1.4 KB |  |
| g-repeat-visit-sw | desktop | 10 | 172 | 237 | 281 | 281 | fcp 148, homeShell 163 | 0 | 106 | 30 | 34 | 18 (0 API, 0 preflight) | 0 B |  |
| a-first-visit | phone | 10 | 1081 | 1419 | 1500 | 1500 | fcp 1094, lcp 1433, login 1419 | 1241 | 39 | 30 | 48 | 7 (0 API, 0 preflight) | 62.1 KB |  |
| b-login-new | phone | 10 | 1463 | 2177 | 2430 | 2430 | fcp 1109, loginAnswered 344, reloadStart 353, homeShell 2172, homeReady 2172 | 2099 | 108 | 32 | 103 | 23 (2 API, 2 preflight) | 128.0 KB |  |
| b-login-typical | phone | 10 | 1737 | 2600 | 3004 | 3004 | fcp 1066, loginAnswered 362, reloadStart 366, homeShell 2199, homeReady 2199 | 2442 | 306 | 40 | 118 | 23 (2 API, 2 preflight) | 163.4 KB |  |
| c-reload-typical | phone | 10 | 556 | 1088 | 1212 | 1212 | fcp 752, homeShell 1088, firstApiStart 1323, firstApiEnd 3026, synced 3041 | 1024 | 107 | 25 | 55 | 18 (0 API, 0 preflight) | 6.0 KB |  |
| e-profile-typical | phone | 10 | 75 | 159 | 202 | 202 |  | 0 | 107 | 0 | 1 | 0 (0 API, 0 preflight) | 0 B |  |
| d-answer-typical | phone | 10 | 5207 | 5489 | 5629 | 5629 | answered 230, syncStart 5194 | 251 | 92 | 25 | 17 | 1 (1 API, 0 preflight) | 1.4 KB |  |
| b-login-heavy | phone | 10 | 4754 | 6555 | 7016 | 7016 | fcp 1180, loginAnswered 363, reloadStart 374, homeShell 2278, homeReady 2278 | 5941 | 1605 | 81 | 329 | 39 (6 API, 2 preflight) | 753.9 KB |  |
| c-reload-heavy | phone | 10 | 686 | 1437 | 1799 | 1799 | fcp 880, homeShell 1437, firstApiStart 1469, firstApiEnd 2279, synced 2296 | 1316 | 405 | 30 | 83 | 18 (0 API, 0 preflight) | 6.0 KB |  |
| e-profile-heavy | phone | 10 | 96 | 113 | 169 | 169 |  | 0 | 79 | 2 | 2 | 0 (0 API, 0 preflight) | 0 B |  |
| d-answer-heavy | phone | 10 | 5541 | 5711 | 6030 | 6030 | answered 473, syncStart 5431 | 288 | 342 | 26 | 29 | 1 (1 API, 0 preflight) | 1.4 KB |  |
| g-repeat-visit-sw | phone | 10 | 297 | 344 | 507 | 507 | fcp 200, homeShell 175 | 0 | 215 | 42 | 74 | 18 (0 API, 0 preflight) | 0 B |  |
| f-admin-1 | desktop | 10 | 292 | 351 | 635 | 635 | usersAnswered 183 | 203 | 53 | 2 | 7 | 6 (2 API, 2 preflight) | 18.1 KB |  |
| f-admin-1-refresh | desktop | 10 | 209 | 260 | 332 | 332 |  | 139 | 20 | 1 | 5 | 2 (2 API, 0 preflight) | 14.7 KB |  |
| f-admin-1 | phone | 10 | 1022 | 1121 | 1238 | 1238 | usersAnswered 692 | 990 | 92 | 6 | 9 | 6 (2 API, 2 preflight) | 18.1 KB |  |
| f-admin-1-refresh | phone | 10 | 688 | 775 | 840 | 840 |  | 702 | 35 | 2 | 7 | 2 (2 API, 0 preflight) | 14.7 KB |  |
| f-admin-10 | desktop | 10 | 1536 | 1623 | 1968 | 1968 | usersAnswered 214 | 1217 | 312 | 2 | 32 | 24 (11 API, 11 preflight) | 266.4 KB |  |
| f-admin-10-refresh | desktop | 10 | 1147 | 1264 | 1559 | 1559 |  | 926 | 253 | 1 | 30 | 11 (11 API, 0 preflight) | 263.1 KB |  |
| f-admin-10 | phone | 10 | 5303 | 5648 | 5900 | 5900 | usersAnswered 694 | 4951 | 643 | 3 | 65 | 24 (11 API, 11 preflight) | 266.4 KB |  |
| f-admin-10-refresh | phone | 10 | 4938 | 5128 | 5264 | 5264 |  | 4502 | 533 | 2 | 60 | 11 (11 API, 0 preflight) | 263.0 KB |  |
| f-admin-25 | desktop | 10 | 2230 | 2465 | 3064 | 3064 | usersAnswered 117 | 2234 | 189 | 2 | 44 | 54 (26 API, 26 preflight) | 331.2 KB |  |
| f-admin-25-refresh | desktop | 10 | 1782 | 1910 | 2527 | 2527 |  | 1723 | 154 | 1 | 40 | 26 (26 API, 0 preflight) | 327.7 KB |  |
| f-admin-25 | phone | 10 | 6608 | 6684 | 6988 | 6988 | usersAnswered 391 | 6342 | 306 | 4 | 35 | 54 (26 API, 26 preflight) | 331.2 KB |  |
| f-admin-25-refresh | phone | 10 | 6021 | 6066 | 6303 | 6303 |  | 5796 | 256 | 2 | 30 | 26 (26 API, 0 preflight) | 327.8 KB |  |

- `a-first-visit`: First visit, empty cache, no service worker, to the login screen; ready is `login:frame`.
- `b-login-new`: Log in as perf-new (0 events), to Home ready and the first sync done; ready is `synced:frame`.
- `b-login-typical`: Log in as perf-typical (881 events), to Home ready and the first sync done; ready is `synced:frame`.
- `c-reload-typical`: Reload with a saved session as perf-typical, to Home ready (and the sync after it); ready is `home-ready:frame`.
- `e-profile-typical`: Open Profile as perf-typical, from Home; ready is `profile:frame`.
- `d-answer-typical`: Answer one question as perf-typical, until the server has the answer; ready is `server-has-answer`.
- `b-login-heavy`: Log in as perf-heavy (3580 events), to Home ready and the first sync done; ready is `synced:frame`.
- `c-reload-heavy`: Reload with a saved session as perf-heavy, to Home ready (and the sync after it); ready is `home-ready:frame`.
- `e-profile-heavy`: Open Profile as perf-heavy, from Home; ready is `profile:frame`.
- `d-answer-heavy`: Answer one question as perf-heavy, until the server has the answer; ready is `server-has-answer`.
- `g-repeat-visit-sw`: Repeat visit as perf-typical with the service worker installed, to Home ready; ready is `home-ready:frame`.
- `f-admin-1`: Open the admin page with 1 users, to every user shown; ready is `admin:frame`.
- `f-admin-1-refresh`: Refresh on the admin page with 1 users (preflights cached); ready is `admin:frame`.
- `f-admin-10`: Open the admin page with 10 users, to every user shown; ready is `admin:frame`.
- `f-admin-10-refresh`: Refresh on the admin page with 10 users (preflights cached); ready is `admin:frame`.
- `f-admin-25`: Open the admin page with 25 users, to every user shown; ready is `admin:frame`.
- `f-admin-25-refresh`: Refresh on the admin page with 25 users (preflights cached); ready is `admin:frame`.

## Key waterfalls

Each row is one request, from the flow's start: `.` queued, `d` DNS, `c` TCP, `s` TLS, `-` waiting for the answer, `#` downloading.
The bottom line marks the flow's marks, with `R` at ready.
`pnpm perf report perf/results/before.json` prints the waterfall of every flow.

### Admin page with 10 users, desktop: one fetch after another

```text
assets/Admin-BjHQb9qk.js                     |#                                                               |     6-   12 ms 3.0 KB
assets/login-Dx6gOaWO.js                     |#                                                               |     6-   11 ms 345 B
API /admin/users                             |     ---                                                        |   122-  202 ms 1.3 KB
preflight API /admin/users                   |     #                                                          |   122-  136 ms 0 B
API /admin/events?user=bench-admin           |        .--#                                                    |   204-  291 ms 13.6 KB
preflight API /admin/events?user=bench-admin |        -#                                                      |   204-  218 ms 0 B
API /admin/events?user=perf-heavy            |            .-----#                                             |   306-  474 ms 137.5 KB
preflight API /admin/events?user=perf-heavy  |            -                                                   |   306-  319 ms 0 B
API /admin/events?user=perf-new              |                           --#                                  |   674-  745 ms 1.0 KB
preflight API /admin/events?user=perf-new    |                           #                                    |   675-  688 ms 0 B
API /admin/events?user=perf-typical          |                             .------------#                     |   747- 1073 ms 36.8 KB
preflight API /admin/events?user=perf-typica |                             -#                                 |   747-  770 ms 0 B
API /admin/events?user=perf-u05              |                                           .--#                 |  1102- 1178 ms 18.2 KB
preflight API /admin/events?user=perf-u05    |                                           -                    |  1103- 1116 ms 0 B
API /admin/events?user=perf-u06              |                                               ---              |  1191- 1268 ms 7.8 KB
preflight API /admin/events?user=perf-u06    |                                               #                |  1192- 1204 ms 0 B
API /admin/events?user=perf-u07              |                                                  .--           |  1272- 1350 ms 6.1 KB
preflight API /admin/events?user=perf-u07    |                                                  -#            |  1273- 1286 ms 0 B
API /admin/events?user=perf-u08              |                                                     .--#       |  1355- 1431 ms 25.9 KB
preflight API /admin/events?user=perf-u08    |                                                     -#         |  1355- 1368 ms 0 B
API /admin/events?user=perf-u09              |                                                         ---#   |  1443- 1511 ms 2.6 KB
preflight API /admin/events?user=perf-u09    |                                                         #      |  1444- 1457 ms 0 B
API /admin/events?user=perf-u10              |                                                            ---#|  1513- 1587 ms 12.4 KB
preflight API /admin/events?user=perf-u10    |                                                            #   |  1514- 1527 ms 0 B
                                             |        ^                                                      R|
marks: usersAnswered 202 ms, ready 1623 ms
```

### Heavy login, desktop: four pages in series, a replay after each, and the module chunks of a spurious settle

```text
API /login                                   |..--                                                            |     2-  120 ms 933 B
preflight API /login                         |s-                                                              |     2-   42 ms 0 B
index.html                                   |     -                                                          |   126-  128 ms 293 B
assets/index-CZ9DjAut.js                     |     #                                                          |   137-  142 ms 345 B
assets/index-Dl8bkO82.css                    |     -                                                          |   137-  140 ms 345 B
assets/missions-BJicJ6Tr.js                  |     -#                                                         |   147-  150 ms 345 B
content/index.b2f5eb4d.json                  |         -#                                                     |   252-  292 ms 88.4 KB
assets/Runner-CJ4Yb8oD.js                    |         -#                                                     |   252-  260 ms 6.6 KB
assets/learn-pool-Cj-45iMl.js                |         -                                                      |   253-  259 ms 1.2 KB
assets/results-Bv9rsnqW.js                   |         -#                                                     |   253-  261 ms 1.1 KB
assets/Palette-BsNw-VH8.js                   |          #                                                     |   268-  278 ms 1.5 KB
assets/search-DjNHDwNi.js                    |          -                                                     |   268-  278 ms 1.1 KB
assets/Profile-Bqcr6tX-.js                   |          #                                                     |   268-  281 ms 5.4 KB
assets/sync-D1cteO3O.js                      |          #                                                     |   268-  282 ms 2.2 KB
assets/events-BysPP6jD.js                    |          -#                                                    |   269-  284 ms 9.7 KB
assets/sync-plan-DrKKRhvw.js                 |          .-                                                    |   269-  288 ms 345 B
assets/capstone-ilaS4mld.js                  |          -#                                                    |   269-  290 ms 1.3 KB
assets/project-view-BjH7srJ2.js              |          -#                                                    |   269-  288 ms 660 B
assets/project-DRUwntxm.js                   |          -#                                                    |   269-  292 ms 2.0 KB
assets/Help-DUqJW0HO.js                      |          .#                                                    |   270-  293 ms 1.6 KB
API /sync                                    |           .-----#                                              |   298-  472 ms 40.6 KB
preflight API /sync                          |           -#                                                   |   298-  320 ms 0 B
assets/incident-offer-B8bvoU0m.js            |            -                                                   |   325-  328 ms 1.3 KB
API /sync                                    |                       -------------#                           |   628-  984 ms 40.9 KB
API image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR |                                                                |   632-  632 ms 0 B
assets/exam-settle-EqM5ThDf.js               |                                         .#                     |  1117- 1122 ms 2.2 KB
API /sync                                    |                                          ----#                 |  1118- 1250 ms 40.3 KB
content/m01.f7df0c6f.json                    |                                          #                     |  1126- 1153 ms 38.9 KB
content/m02.d62c70d0.json                    |                                          #                     |  1127- 1169 ms 70.3 KB
content/m03.0e333166.json                    |                                          #                     |  1127- 1154 ms 36.1 KB
content/m04.aa59409f.json                    |                                          #                     |  1128- 1149 ms 24.8 KB
content/m05.1001dfd6.json                    |                                          #                     |  1128- 1163 ms 52.1 KB
content/m06.6b273884.json                    |                                          #                     |  1128- 1171 ms 73.4 KB
content/m07.7da7f07d.json                    |                                          .#                    |  1128- 1171 ms 46.3 KB
content/m08.bf9cda4f.json                    |                                          .#                    |  1128- 1177 ms 54.0 KB
content/m09.6f54a291.json                    |                                          .#                    |  1129- 1177 ms 50.5 KB
API /sync                                    |                                                     -----#     |  1433- 1552 ms 24.5 KB
content/exam-b.efc2104e.json                 |                                                     -#         |  1437- 1445 ms 26.3 KB
                                             |    ^^    ^   ^                                                R|
marks: loginAnswered 120 ms, reloadStart 124 ms, fcp 260 ms, homeShell 365 ms, homeReady 365 ms, ready 1724 ms
```

### Heavy login, phone

```text
API /login                                   |.---#                                                           |     3-  397 ms 940 B
preflight API /login                         |-                                                               |     7-   59 ms 0 B
index.html                                   |    ---#                                                        |   410-  767 ms 293 B
assets/index-CZ9DjAut.js                     |        ---#                                                    |   803- 1151 ms 345 B
assets/index-Dl8bkO82.css                    |        ---                                                     |   803- 1151 ms 345 B
assets/missions-BJicJ6Tr.js                  |           ---#                                                 |  1169- 1518 ms 345 B
content/index.b2f5eb4d.json                  |           ---########                                          |  1195- 2350 ms 88.4 KB
assets/Runner-CJ4Yb8oD.js                    |           ---#                                                 |  1196- 1629 ms 6.6 KB
assets/learn-pool-Cj-45iMl.js                |           ---#                                                 |  1196- 1518 ms 1.2 KB
assets/results-Bv9rsnqW.js                   |           ---#                                                 |  1196- 1519 ms 1.1 KB
assets/Palette-BsNw-VH8.js                   |            --#                                                 |  1230- 1520 ms 1.5 KB
assets/search-DjNHDwNi.js                    |            ..--#                                               |  1230- 1736 ms 1.1 KB
assets/Profile-Bqcr6tX-.js                   |            ..--#                                               |  1231- 1845 ms 5.4 KB
assets/sync-D1cteO3O.js                      |            ..--#                                               |  1234- 1737 ms 2.2 KB
assets/events-BysPP6jD.js                    |            ..--##                                              |  1235- 1917 ms 9.7 KB
assets/sync-plan-DrKKRhvw.js                 |            ...---#                                             |  1235- 1917 ms 345 B
assets/capstone-ilaS4mld.js                  |            ....--#                                             |  1235- 1931 ms 1.3 KB
assets/project-view-BjH7srJ2.js              |            ....--#                                             |  1235- 1920 ms 660 B
assets/project-DRUwntxm.js                   |            .....---#                                           |  1236- 2192 ms 2.0 KB
assets/Help-DUqJW0HO.js                      |            ......---                                           |  1236- 2192 ms 1.6 KB
API /sync                                    |                  .----###                                      |  1930- 2767 ms 40.7 KB
preflight API /sync                          |                  -#                                            |  1930- 1979 ms 0 B
assets/incident-offer-B8bvoU0m.js            |                       --#                                      |  2428- 2662 ms 1.3 KB
API /sync                                    |                             -##                                |  3057- 3434 ms 40.9 KB
API image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR |                                                                |  3064- 3064 ms 0 B
assets/exam-settle-EqM5ThDf.js               |                                   --#                          |  3692- 3887 ms 2.2 KB
API /sync                                    |                                   --##                         |  3693- 4119 ms 40.4 KB
content/m01.f7df0c6f.json                    |                                     ---###########             |  3889- 5384 ms 38.9 KB
content/m02.d62c70d0.json                    |                                     ---###################     |  3889- 6276 ms 70.3 KB
content/m03.0e333166.json                    |                                     ---###########             |  3889- 5384 ms 36.1 KB
content/m04.aa59409f.json                    |                                     ---######                  |  3889- 4909 ms 24.8 KB
content/m05.1001dfd6.json                    |                                     ---###############         |  3889- 5817 ms 52.1 KB
content/m06.6b273884.json                    |                                     ---#####################   |  3889- 6420 ms 73.4 KB
content/m07.7da7f07d.json                    |                                     .........---#############  |  3889- 6525 ms 46.3 KB
content/m08.bf9cda4f.json                    |                                     ..............--###########|  3889- 6788 ms 54.0 KB
content/m09.6f54a291.json                    |                                     ..............--###########|  3889- 6788 ms 50.5 KB
API /sync                                    |                                          --########            |  4433- 5521 ms 26.2 KB
content/exam-b.efc2104e.json                 |                                          .............--###### |  4440- 6684 ms 26.3 KB
API /sync                                    |                                                        --#     |  5904- 6277 ms 4.4 KB
                                             |    ^      ^           ^                                      R |
marks: loginAnswered 397 ms, reloadStart 407 ms, fcp 1191 ms, homeShell 2401 ms, homeReady 2401 ms, ready 6555 ms
```

### Typical login, phone: the reload after the login, with the content index on the critical path

```text
API /login                                   |.---------#                                                     |     3-  396 ms 939 B
preflight API /login                         |s#                                                              |     4-   48 ms 0 B
index.html                                   |          ------                                                |   407-  666 ms 293 B
assets/index-CZ9DjAut.js                     |                 --------                                       |   696- 1011 ms 345 B
assets/index-Dl8bkO82.css                    |                 --------                                       |   696- 1012 ms 345 B
assets/missions-BJicJ6Tr.js                  |                         --------                               |  1028- 1335 ms 345 B
content/index.b2f5eb4d.json                  |                          -------####################           |  1056- 2157 ms 88.4 KB
assets/Runner-CJ4Yb8oD.js                    |                          -------###                            |  1056- 1446 ms 6.6 KB
assets/learn-pool-Cj-45iMl.js                |                          -------#                              |  1056- 1336 ms 1.2 KB
assets/results-Bv9rsnqW.js                   |                          -------#                              |  1057- 1336 ms 1.1 KB
assets/Palette-BsNw-VH8.js                   |                           ------###                            |  1096- 1445 ms 1.5 KB
assets/search-DjNHDwNi.js                    |                           ......-----                          |  1096- 1555 ms 1.1 KB
assets/Profile-Bqcr6tX-.js                   |                           ......--------#                      |  1096- 1663 ms 5.4 KB
assets/sync-D1cteO3O.js                      |                           ......--------                       |  1097- 1662 ms 2.2 KB
assets/events-BysPP6jD.js                    |                           .........-------###                  |  1097- 1855 ms 9.7 KB
assets/sync-plan-DrKKRhvw.js                 |                           ..............----                   |  1097- 1825 ms 345 B
assets/capstone-ilaS4mld.js                  |                           .........-------                     |  1097- 1736 ms 1.3 KB
assets/project-view-BjH7srJ2.js              |                           ...........-------#                  |  1098- 1823 ms 660 B
assets/project-DRUwntxm.js                   |                           ..............-----#                 |  1098- 1880 ms 2.0 KB
assets/Help-DUqJW0HO.js                      |                           ................----###              |  1102- 2014 ms 1.6 KB
API /sync                                    |                                              .-------####      |  1878- 2351 ms 36.9 KB
preflight API /sync                          |                                              -#                |  1879- 1906 ms 0 B
assets/incident-offer-B8bvoU0m.js            |                                                       -------# |  2242- 2503 ms 1.3 KB
                                             |          ^               ^                           ^        R|
marks: loginAnswered 396 ms, reloadStart 404 ms, fcp 1052 ms, homeShell 2201 ms, homeReady 2201 ms, ready 2600 ms
```

### Reload as the typical user, phone: Home does not wait for the API, and the sync after it uploads the whole log

```text
index.html                                   |-------                                                         |     1-  330 ms 293 B
assets/index-CZ9DjAut.js                     |        ------                                                  |   385-  686 ms 345 B
assets/index-Dl8bkO82.css                    |        ------#                                                 |   385-  686 ms 345 B
assets/missions-BJicJ6Tr.js                  |               -----                                            |   695-  948 ms 345 B
content/index.b2f5eb4d.json                  |               .-----#                                          |   733- 1004 ms 293 B
assets/Runner-CJ4Yb8oD.js                    |                -----#                                          |   734- 1000 ms 345 B
assets/learn-pool-Cj-45iMl.js                |                -----                                           |   734-  998 ms 345 B
assets/results-Bv9rsnqW.js                   |                -----                                           |   735-  999 ms 345 B
assets/Palette-BsNw-VH8.js                   |                -----                                           |   760-  999 ms 345 B
assets/search-DjNHDwNi.js                    |                ....------#                                     |   760- 1245 ms 345 B
assets/Profile-Bqcr6tX-.js                   |                .....-----#                                     |   760- 1246 ms 345 B
assets/sync-D1cteO3O.js                      |                .....-----                                      |   760- 1246 ms 345 B
assets/events-BysPP6jD.js                    |                .....-----                                      |   761- 1247 ms 345 B
assets/sync-plan-DrKKRhvw.js                 |                .....-----                                      |   761- 1247 ms 345 B
assets/capstone-ilaS4mld.js                  |                .....-----                                      |   761- 1248 ms 345 B
assets/project-view-BjH7srJ2.js              |                ..........-------#                              |   764- 1549 ms 345 B
assets/project-DRUwntxm.js                   |                ..........-------                               |   765- 1549 ms 345 B
assets/Help-DUqJW0HO.js                      |                ..........-------                               |   765- 1549 ms 345 B
assets/incident-offer-B8bvoU0m.js            |                       ...-------                               |  1095- 1548 ms 345 B
API /sync                                    |                           ------###############################|  1263- 3026 ms 1.4 KB
API /sync                                    |                                                                |  3029-    ? ms 0 B
                                             |                 ^     R   ^                                   ^|
marks: fcp 800 ms, ready 1088 ms, homeShell 1088 ms, firstApiStart 1263 ms, firstApiEnd 3026 ms, synced 3041 ms
```

### Answer one question, desktop: the debounce

```text
API /sync                                    |                                                              --|  5236- 5412 ms 1.4 KB
                                             |   ^                                                          ^R|
marks: answered 217 ms, syncStart 5236 ms, ready 5412 ms
```

### First visit, phone: three trips in series

```text
index.html                                   |     --------------                                             |   118-  417 ms 1.2 KB
assets/index-CZ9DjAut.js                     |                    ---------------#############                |   442- 1071 ms 46.3 KB
assets/index-Dl8bkO82.css                    |                    -----------####                             |   442-  784 ms 8.3 KB
assets/missions-BJicJ6Tr.js                  |                                                 --------------#|  1094- 1406 ms 2.2 KB
assets/Login-BFv2D5GR.js                     |                                                   ------------#|  1130- 1406 ms 1.4 KB
assets/sync-plan-DrKKRhvw.js                 |                                                   ------------#|  1133- 1406 ms 1.5 KB
assets/login-Dx6gOaWO.js                     |                                                   ------------#|  1133- 1405 ms 1.3 KB
                                             |                                                   ^           R|
marks: fcp 1133 ms, ready 1419 ms, login 1419 ms, lcp 1433 ms
```

## Bottlenecks, ranked by time

Ranked by the time each adds to its flow at p50, the phone profile first; the ones nothing on screen waits for say so.

### Bottleneck 1: The admin page fetches every user's log in series

- Confirmed.
  `loadRows` in `src/app/screens/Admin.tsx:43-52` awaits `/admin/events?user=` for each user inside a `for` loop, after `/admin/users` (`src/app/screens/Admin.tsx:36`).
- Each URL is new to the browser, so each fetch also needs its own CORS preflight: 26 GETs and 26 preflights in series for 25 users.
- Desktop: 351 ms for 1 user, 1,623 ms for 10, 2,465 ms for 25; the network is busy for 2,234 of the 2,465 ms, and script takes 189 ms.
- Phone: 1,121, 5,648 and 6,684 ms; the 132 KB of the heavy user's log alone takes 860 ms on the 1.6 Mbps link.
- Refresh, with the preflights cached, is 1,910 ms (desktop) and 6,066 ms (phone) for 25 users, so the preflights are about 20% on desktop and the serial GETs the rest.
- Fix options:
  - Fetch the logs in parallel (`Promise.all`, a few at a time): desktop 2.5 s to about 0.5 s, phone 6.7 s to about 2.5 s (then bound by bandwidth and the 4x CPU).
  - One endpoint that returns every user's events in one response: one preflight and one D1 query; about the same gain on the phone, desktop to about 0.4 s.
  - One endpoint that returns the summaries the page shows (computed in the Worker, or kept up to date on each push): a few KB; desktop to about 50 ms, phone to about 300 ms.

### Bottleneck 2: An answer waits 5 s before it is sent

- Confirmed.
  `startSync` schedules a push `DEBOUNCE_MS` (5,000 ms, `src/app/sync.ts:28`) after any change (`src/app/sync.ts:203`).
- Check to the server holding the answer: 5,412 ms (typical) and 5,540 ms (heavy) on desktop, 5,489 and 5,711 ms on the phone; the request itself takes 170 to 295 ms of that.
- Nothing on screen waits for it, but a second device, the admin page and a closed tab do.
- Separately, Next turns on 230 to 298 ms after Check on desktop (230 to 473 ms on the phone), once the answer is in IndexedDB (`src/app/screens/Runner.tsx:707-727`); the main thread is busy for at most 80 ms of the whole flow (typical, desktop), so most of that wait is the commit (`src/store/idb.ts:45-53`).
- Fix options:
  - Push on the leading edge: send at once when no sync is running, and keep the debounce only for changes that arrive while one is: 5.4 s to about 0.2 s (desktop) and 0.4 s (phone), at the cost of about one Worker request per answer burst.
  - A shorter debounce (500 ms): 5.4 s to about 0.7 s.

### Bottleneck 3: A new device pulls a big log in pages, in series, and replays after each page

- Confirmed.
  The pull is `PULL_LIMIT` = 1,000 events per request (`api/src/protocol.ts:19`), and `syncOnce` waits for each page and merges it (`src/app/sync.ts:126-145`, `absorb` at `src/app/sync.ts:78-87`) before asking for the next.
- Heavy login, desktop: 1,724 ms; the four pulls take 174, 356, 132 and 119 ms, and the gaps between them, where the client validates, stores and replays what it got, take 156, 134, 183 and 172 ms.
- Heavy login, phone: 6,555 ms; script alone is 1,605 ms.
- The bug inside it: while the pages arrive, the log holds a boss and a mock whose start has arrived and whose submit has not; the exam clock (`src/app/App.tsx:97-115`) sees them open past their deadline and settles them (`src/app/exam-settle.ts:81-95`).
  - Settling loads every module chunk and the exam form (`src/app/exam-settle.ts:17`), about 470 KB on the wire, in the middle of the pull; on the phone they compete with the last pages for the link (page 4, 26 KB, takes 1.1 s).
  - When the chunks load before the page with the real submit (they do on desktop), the settle writes a second submit and an answer for each question, "missing".
  - Reproduced on the bench: logging in as `perf-heavy` pushed a second `session.submit` for boss `01M6PKTN002TNH8CD0AVWVKZJB` and mock `01M8F7A5Y0GM19R748HBAAXD6G` (both submitted in the seeded log), with 6 and 51 answers dated at their deadlines; the account went from 3,580 to 3,639 events.
- Fix options:
  - Hold the exam clock and the settle until the first pull is complete (no `more`); this removes the 470 KB and the duplicate events.
  - Ask for the next page before merging the current one, and replay once at the end rather than after each page: desktop 1.7 s to about 0.9 s, phone 6.6 s to about 3.5 s.
  - A bigger first page (the heavy log is 140 KB with zstd): one round trip instead of four.

### Bottleneck 4: Logging in reloads the app

- Confirmed.
  After `POST /login`, `src/app/login.ts:55` calls `location.reload()`, so the document, the scripts, the content index and every lazy chunk load again before Home.
- Phone, typical: the login answers at 362 ms and Home is ready at 2,199 ms (p50); in the median run the content index (88 KB on the wire, `src/app/content.ts:45`, needed before Home renders anything but "Loading", `src/app/App.tsx:220`) is the longest leg, 1,056 to 2,157 ms.
- Desktop: login answered at 145 ms, Home at 393 ms.
- `vite preview` sends `Cache-Control: no-cache` and serves HTTP/1.1, so the reload revalidates each file and queues on six connections; on GitHub Pages (`max-age=600`, HTTP/2) a reload within 10 minutes would hit the cache, so the production gap is smaller than measured here, but the content index is new to a first-time visitor either way.
- Fix options:
  - Start the app in place after the login (store the session, then mount the shell): phone about 2.2 s to 1.1 s, desktop 0.4 s to 0.2 s.
  - Fetch the content index while the login screen is up (a `prefetch` link, or `loadIndex` on idle), so it is off the critical path of the first Home: with the first fix, phone to about 0.6 s.

### Bottleneck 5: The first page load after a login uploads the whole log again

- Confirmed (a bug).
  Events pulled from the server are only remembered as known in memory (`known` in `src/app/sync.ts:84`), and `pushedThrough` moves only when this browser pushes (`src/app/sync.ts:137-142`), so after a reload `eventsToPush` (`src/app/sync-plan.ts:74-80`) returns everything the server sent.
- Reproduced on the bench: the first reload after logging in as `perf-typical` pushed all 881 events in two requests (128 KB and 101 KB of JSON), and the server read 907 rows to find they were all there.
- Home does not wait for it, but every later sync does: on the phone the first sync after a reload runs from 1,323 to 3,026 ms, most of it uploading the first 500 events (128 KB) at 750 kbps.
- Fix option: after a pull that brings the log level with the server (the reply's `count` matches), move `pushedThrough` to the newest event it holds; the first reload's sync then sends nothing, about 1.5 s less on the phone and up to 3,600 fewer rows read per device.

### Bottleneck 6: Every API call waits on 1 to 4 D1 round trips in series

- Confirmed.
  The Worker answers in YYZ and D1's primary is in ENAM; each round trip is 27 to 36 ms for reads and about 55 ms for writes, while the SQL takes 0.1 to 1 ms (3 ms for a 1,000-event page).
- Warm, on a reused connection: sync with nothing to do 99 ms (server 80 ms, 3 trips), push 1 event 149 ms (126 ms, 4 trips), push 25 events 181 ms (146 ms, 4 trips), login 89 ms (73 ms, 2 trips), sign-up 130 ms (110 ms, 2 trips).
- The trips: `authorize` (`api/src/index.ts:245-252`), the epoch check (`api/src/index.ts:331-333`), the write batch (`api/src/index.ts:349`) and the count-and-pull batch (`api/src/index.ts:361`) for a sync; login reads the user and then writes the session.
- Neither the bench nor `api/wrangler.toml` sets `[placement]`, and read replicas would not help: the nearest region to YYZ is the primary's own.
- Fix options:
  - Smart Placement (`[placement] mode = "smart"`) or a Worker placed near the database: each trip to about 2 ms, and the client's request one backbone hop longer (about 15 to 20 ms): sync 99 ms to about 40 ms, push 149 ms to about 45 ms.
  - Fewer trips: look the session up inside the statements that need it (a subquery on the token hash) and put the epoch check, the writes and the pull in one batch: a sync in 1 trip, a push in 1 or 2; about 60 ms less per sync where it is now.
  - Both together: a sync in about 20 ms on desktop.

### Bottleneck 7: CORS preflights

- Partly confirmed: not before every request, but before the first request to each URL.
- Every call is non-simple (`Authorization`, and `Content-Type: application/json` on POSTs, `src/app/api.ts:18-22`), and the Worker allows a cache of 86,400 s (`api/src/index.ts:59`), which Chromium caps at 2 hours, per URL.
- Logging in costs 2 preflights (login, then the first sync after the reload); a reload in the same browser costs none; the admin page costs one per user.
- On desktop a preflight costs 11 to 22 ms on a warm connection and 52 ms on a new one.
- Chromium's network emulation does not delay preflights (11 to 17 ms in the phone profile), so on a real phone each one costs a full round trip more than measured here.
- Fix options: drop the custom headers (send the token in a `text/plain` body, so the browser sends a simple request), or serve the API under the site's origin; one URL for the admin data instead of one per user.

### Bottleneck 8: Replay CPU for heavy logs

- Confirmed for heavy logs only.
  Home's whole replay for the heavy log is 173 ms in Node on the M4 (memory replay 164 ms of it), 23 ms for the typical one and under 6 ms for the rest.
- In the browser: reloading as the heavy user spends 194 ms of script on desktop and 405 ms on the phone before Home is ready; the heavy login spends 802 and 1,605 ms.
- The admin page's script for 25 users is 189 ms (desktop) and 306 ms (phone), small next to the 2,234 and 6,342 ms its network is busy.
- Fix option: fold new events onto the last replayed state instead of replaying the whole log (the log is append-only by id), and keep the memory replay's result per event range.

### Bottleneck 9: First visit: three trips in series

- The login screen needs the document, then the entry script and CSS, then four lazy chunks the entry script asks for once it runs (`Login`, `login`, `missions`, `sync-plan`).
- Desktop 355 ms (first contentful paint 285 ms, LCP 366 ms); phone 1,419 ms (FCP 1,094 ms, LCP 1,433 ms), 62 KB in 7 requests.
- Fix option: `modulepreload` links for the chunks the login screen needs, so they load with the entry script: about one round trip, 300 ms on the phone.

### Candidates refuted

- Pull size and compression: the API compresses with zstd when the browser accepts it, about 6.5x (the heavy log is 919 KB raw, 140 KB on the wire); the cost of a big pull is its round trips and replays, not its bytes.
- Boot waiting on the API: Home is ready long before the first API answer (typical reload: ready at 167 ms on desktop and 1,088 ms on the phone, first `/sync` answered at 343 and 3,026 ms); boot waits on the content index, a static file.
- Content chunks loaded to replay: the replay needs only the content index (`src/app/progress.ts:26-38`, `src/app/memory.ts:29-32`); the module chunks load only through the spurious settle in bottleneck 3.
- Static hosting: every file was a CDN hit at the YYZ POP (no miss was seen, so a fetch from GitHub's origin was not measured); on a new connection, warm, the files take 30 to 43 ms each, except the 46 KB entry script at 100 ms (TCP slow start on a fresh connection).
- Cold isolates: a fresh deploy's first request costs 0 to 40 ms more in total than a warm request on a new connection; 2 to 15 of each case's 42 to 62 requests landed on a new isolate anyway, because new connections spread over many machines in the colo.

## Floors and whether 100x is reachable

The floor of a flow is its time with the work it cannot avoid: the round trips it needs, its bytes at the link's speed, and the client's own CPU.
Desktop here has 5.5 ms of TCP connect time to both CDNs; the phone profile has 150 ms per request, 200 KB/s down, 94 KB/s up and a 4x slower CPU.

| Flow | Now p50, desktop / phone | Floor, desktop / phone | What sets the floor | Best gain |
| --- | --- | --- | --- | --- |
| Admin page, 25 users | 2,465 / 6,684 ms | about 40 / 300 ms | one request for the summaries (one preflight), one D1 query next to the database, render | about 60x / 20x |
| Answer to server | 5,412 / 5,489 ms | about 30 / 200 ms | the IndexedDB commit, then one request and one D1 trip next to the database | about 180x / 27x |
| Heavy login to synced | 1,724 / 6,555 ms | about 300 / 2,000 ms | 140 KB of log, and validating, storing and replaying 3,580 events (about 250 ms on the M4) | about 6x / 3x |
| Typical login to synced | 603 / 2,600 ms | about 100 / 700 ms | the login trip, 35 KB of log, about 60 ms of replay | about 6x / 4x |
| Reload to Home ready | 167 / 1,088 ms | about 60 / 350 ms | boot from the cache (Pages' `max-age`), script and replay | about 3x / 3x |
| First visit to the login screen | 355 / 1,419 ms | about 100 / 800 ms | the document, then 55 KB of script and CSS with the chunks preloaded | about 3.5x / 1.8x |
| Sync with nothing to do (API) | 99 ms | about 15 ms | one round trip and one D1 query next to the database | about 6x |

100x is reachable only for answer to server on desktop, where 95% of the time is the debounce and the rest is four D1 trips across regions.
The 25-user admin page on desktop could come close (about 60x) with one summary request.
Everything else is bound by round trips, bytes and replay CPU: login, reload and first visit can gain 2 to 6x, and the phone profile, with 150 ms per request, 2 to 27x.

## What was not measured

- Production: nothing here touched the real Worker or database, by design; the production numbers should match the bench's, since the code and the regions are the same, but that was not checked.
- The live site with accounts: GitHub Pages still serves the build before accounts (its CSP allows only `connect-src 'self'`), so the flows ran on `vite preview`, which serves HTTP/1.1 with `Cache-Control: no-cache` where Pages serves HTTP/2 with `max-age=600`; the reload and login flows here revalidate files that Pages would serve from the cache.
- A real phone network: Chromium's emulation delays each request's answer and caps the throughput, but does not delay TCP and TLS handshakes or CORS preflights, so the phone figures understate the cost of new connections and preflights.
- A CDN miss: Fastly answered every static request from its cache, so a fetch from GitHub's origin was never timed.
- The phone profile's CPU: with Chromium's 4x throttle, the traces show about 2x the desktop's script time, not 4x, so the phone figures may understate script on a slow phone.
- Account-wide usage: only the bench database's own counters were read; the free plan's limits cover the whole account, production included.
