/**
 * The user flows in Chromium, against the build in perf/.build/site (which calls the bench API) served by
 * `vite preview`, each `runs` times on a desktop profile and on a phone profile (perf/lib/browser.ts):
 *
 * a. first visit, empty cache, no service worker, to the login screen;
 * b. log in as a new, a typical and a heavy user, to Home ready and to the first sync done;
 * c. reload with the saved session, to Home ready;
 * d. answer one question, to the sync that gives the server the answer;
 * e. open Profile;
 * f. the admin page with 1, 10 and 25 users, to the table ready, then its Refresh;
 * g. a repeat visit with the service worker installed, to Home ready.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page } from '@playwright/test';
import { BENCH_ADMIN, type Budget, ORIGIN, PIN, PORT, ROOT_DIR, sleep } from '../lib/bench.ts';
import {
  DESKTOP,
  d1Rows,
  instrument,
  type Mark,
  mainThreadOf,
  PHONE,
  type Profile,
  quiet,
  Recorder,
  type Req,
  TRACE_CATEGORIES,
  unionMs,
  waitMark,
} from '../lib/browser.ts';
import type { BuiltContent } from '../lib/content.ts';
import { ADMIN_VIEWS, HEAVY_USER, NEW_USER, TYPICAL_USER } from '../lib/population.ts';
import { park, type SeedManifest } from '../lib/seed.ts';
import { type Stats, stats } from '../lib/stats.ts';

/** The site's sync waits 5 s after a change, so a page is quiet once nothing has moved for longer than that. */
const QUIET_MS = 6000;

/** One request of a waterfall, in ms from the flow's start. */
export interface WaterfallRow {
  label: string;
  method: string;
  type: string;
  status: number | null;
  start: number;
  queued: number;
  dns: number;
  connect: number;
  ssl: number;
  wait: number;
  download: number;
  end: number | null;
  bytes: number;
  source: 'network' | 'cache' | 'sw';
  server: string | null;
}

export interface FlowRun {
  /** Milliseconds from the flow's start (a click, a navigation) to each mark. */
  marks: Record<string, number>;
  requests: number;
  apiRequests: number;
  preflights: number;
  bytes: number;
  /** Time with at least one request in flight, from the start to the ready mark. */
  networkBusy: number;
  /** Main-thread time from the start to ready, from a Chrome trace: script, style/layout/paint, other, all. */
  script: number;
  render: number;
  otherMain: number;
  mainBusy: number;
  longTasks: number;
  d1: { requests: number; rowsRead: number; rowsWritten: number };
  waterfall: WaterfallRow[];
}

export interface FlowResult {
  flow: string;
  what: string;
  profile: Profile['name'];
  ready: string;
  runs: number;
  failures: string[];
  metrics: Record<string, Stats>;
  /** The run whose ready time is the median. */
  waterfall: { marks: Record<string, number>; rows: WaterfallRow[] } | null;
}

const BASE = `${ORIGIN}/`;

const shortUrl = (url: string): string => {
  const u = new URL(url);
  if (u.origin === ORIGIN) return u.pathname.replace(/^\//, '') || 'index.html';
  // An inline image or a blob is not a request on the network.
  if (!u.protocol.startsWith('http')) return `${u.protocol.slice(0, -1)}: URL`;
  return `API ${u.pathname}${u.search}`;
};

function waterfall(reqs: readonly Req[], t0: number): WaterfallRow[] {
  return reqs.map((r) => {
    const sent = r.sent ?? r.start;
    const headers = r.headersAt ?? r.end ?? sent;
    const end = r.end;
    const handshake = r.dns + r.connect + r.ssl;
    return {
      label: `${r.method === 'OPTIONS' ? 'preflight ' : ''}${shortUrl(r.url)}`,
      method: r.method,
      type: r.type,
      status: r.status,
      start: Math.round(r.start - t0),
      queued: Math.round(Math.max(0, sent - r.start - handshake)),
      dns: Math.round(r.dns),
      connect: Math.round(r.connect),
      ssl: Math.round(r.ssl),
      wait: Math.round(r.wait),
      download: end === null ? 0 : Math.round(Math.max(0, end - headers)),
      end: end === null ? null : Math.round(end - t0),
      bytes: r.bytes,
      source: r.fromServiceWorker ? 'sw' : r.fromCache ? 'cache' : 'network',
      server: r.serverTiming,
    };
  });
}

interface Measure {
  rec: Recorder;
  t0: number;
  /** The mark whose time ends the flow. */
  ready: string;
  /** Other marks to report, by the name to report them under. */
  marks: Record<string, string>;
  /** The Chrome trace of the flow. */
  trace: Buffer;
  /** Extra times, in epoch ms. */
  extra?: Record<string, number | null>;
}

async function collect(m: Measure): Promise<FlowRun> {
  const { rec, t0 } = m;
  const readyAt = rec.markAfter(m.ready, t0)?.t ?? Number.NaN;
  const main = mainThreadOf(m.trace, rec.clockOffset(), t0, readyAt);
  const reqs = rec.between(t0, readyAt);
  const marks: Record<string, number> = { ready: readyAt - t0 };
  for (const [label, name] of Object.entries(m.marks)) {
    const mark = rec.markAfter(name, t0);
    if (mark !== undefined) marks[label] = mark.t - t0;
  }
  for (const [label, at] of Object.entries(m.extra ?? {})) if (at !== null) marks[label] = at - t0;
  const longTasks = rec.marks
    .filter((x) => x.name === 'longtask' && x.t >= t0 && x.t <= readyAt)
    .reduce((s, x) => s + Number((x.data as { duration?: number } | null)?.duration ?? 0), 0);
  for (const k of Object.keys(marks)) marks[k] = Math.round(marks[k] as number);
  // The waterfall runs to the last mark, so it also shows what comes after ready (such as the sync after a reload).
  const lastMark = t0 + Math.max(...Object.values(marks).filter((x) => Number.isFinite(x)));
  return {
    marks,
    requests: reqs.length,
    apiRequests: reqs.filter((r) => r.url.includes('workers.dev') && r.method !== 'OPTIONS').length,
    preflights: reqs.filter((r) => r.method === 'OPTIONS').length,
    bytes: reqs.reduce((s, r) => s + r.bytes, 0),
    networkBusy: Math.round(
      unionMs(
        reqs
          .filter((r) => !r.fromServiceWorker && !r.fromCache)
          .map((r) => [r.start, r.end ?? readyAt] as const),
        t0,
        readyAt,
      ),
    ),
    script: main.script,
    render: main.render,
    otherMain: main.other,
    mainBusy: main.busy,
    longTasks: Math.round(longTasks),
    d1: d1Rows(rec.between(t0, Number.POSITIVE_INFINITY)),
    waterfall: waterfall(rec.between(t0, Math.max(readyAt, lastMark)), t0),
  };
}

/** Starts `vite preview` on the benchmark build; the caller stops it. */
async function startPreview(buildDir: string): Promise<ChildProcess> {
  try {
    await fetch(BASE);
    throw new Error(
      `port ${PORT} is already in use; stop that server or set PERF_PORT (and allow it in ORIGINS)`,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('port')) throw error;
  }
  const child = spawn(
    'pnpm',
    ['exec', 'vite', 'preview', '--outDir', buildDir, '--port', String(PORT), '--strictPort'],
    {
      cwd: ROOT_DIR,
      detached: true,
      stdio: 'ignore',
    },
  );
  // Stop it even if the harness dies without reaching its own cleanup.
  process.once('exit', () => stopPreview(child));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(BASE)).ok) return child;
    } catch {
      // Not up yet.
    }
    await sleep(200);
  }
  throw new Error('vite preview did not start');
}

function stopPreview(child: ChildProcess): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
}

/** A page with its recorder; marks of the page go to its recorder, also those sent before it was attached. */
interface Tab {
  context: BrowserContext;
  page: Page;
  rec: Recorder;
}

async function newContext(browser: Browser, profile: Profile, serviceWorkers: 'allow' | 'block') {
  const context = await browser.newContext({ ...profile.context, serviceWorkers });
  const pending = new Map<Page, Mark[]>();
  const recorders = new Map<Page, Recorder>();
  await instrument(context, (page, mark) => {
    const rec = recorders.get(page);
    if (rec !== undefined) rec.marks.push(mark);
    else pending.set(page, [...(pending.get(page) ?? []), mark]);
  });
  const open = async (): Promise<Tab> => {
    const page = await context.newPage();
    const rec = await Recorder.attach(context, page, profile, pending.get(page) ?? []);
    recorders.set(page, rec);
    return { context, page, rec };
  };
  return { context, open };
}

/** Logs in through the login screen; resolves at the click, with its time. */
async function clickLogIn(tab: Tab, user: string): Promise<number> {
  await tab.page.getByLabel('Username').fill(user);
  await tab.page.getByLabel('PIN', { exact: true }).fill(PIN);
  const before = Date.now();
  await tab.page.getByRole('button', { name: 'Log in', exact: true }).click({ noWaitAfter: true });
  const click = await waitMark(tab.rec, 'click', before - 50);
  return click.t;
}

/** Picks an answer in the runner: the first radio, else checkboxes or match selects until Check turns on. */
async function pickAnswer(page: Page): Promise<void> {
  const runner = page.locator('section.runner');
  const check = runner.getByRole('button', { name: /^Check/ });
  const radios = runner.getByRole('radio');
  if ((await radios.count()) > 0) {
    await radios.first().check();
    return;
  }
  const boxes = runner.getByRole('checkbox');
  for (let i = 0; i < (await boxes.count()) && !(await check.isEnabled()); i++) await boxes.nth(i).check();
  const selects = runner.getByRole('combobox');
  for (let i = 0; i < (await selects.count()) && !(await check.isEnabled()); i++) {
    await selects.nth(i).selectOption({ index: i + 1 });
  }
}

export async function runFlows(args: {
  content: BuiltContent;
  manifest: SeedManifest;
  runs: number;
  budget: Budget;
  buildDir: string;
  rawDir: string;
  log: (line: string) => void;
  /** Only the flows whose name matches; the setup they need (such as a login) still runs. */
  filter?: RegExp;
}): Promise<FlowResult[]> {
  const { runs, log, budget } = args;
  const wants = (flow: string): boolean => args.filter === undefined || args.filter.test(flow);
  const preview = await startPreview(args.buildDir);
  const browser = await chromium.launch();
  const results = new Map<
    string,
    { what: string; ready: string; profile: Profile['name']; runs: FlowRun[]; failures: string[] }
  >();
  const add = (flow: string, what: string, ready: string, profile: Profile, run: FlowRun | Error): void => {
    const key = `${flow}|${profile.name}`;
    const entry = results.get(key) ?? { what, ready, profile: profile.name, runs: [], failures: [] };
    if (run instanceof Error) entry.failures.push(run.message);
    else {
      entry.runs.push(run);
      budget.add({ calls: 0, rowsRead: run.d1.rowsRead, rowsWritten: run.d1.rowsWritten }, run.d1.requests);
    }
    results.set(key, entry);
  };
  // One Chrome trace per timed flow, for the main-thread breakdown; it spans every renderer, so reloads too.
  let tracing = false;
  const startTrace = async (): Promise<void> => {
    await browser.startTracing(undefined, { categories: TRACE_CATEGORIES });
    tracing = true;
  };
  const stopTrace = async (): Promise<Buffer> => {
    tracing = false;
    return browser.stopTracing();
  };
  const attempt = async (
    flow: string,
    what: string,
    ready: string,
    profile: Profile,
    fn: () => Promise<FlowRun>,
  ) => {
    if (!wants(flow)) return;
    try {
      add(flow, what, ready, profile, await fn());
    } catch (error) {
      log(`flow ${flow} (${profile.name}) failed: ${error instanceof Error ? error.message : String(error)}`);
      add(flow, what, ready, profile, error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (tracing) await stopTrace();
    }
  };

  /** A fresh browser at the login screen, logged in as `user`, its first sync done and the page quiet. */
  const loggedIn = async (profile: Profile, user: string, sw: 'allow' | 'block' = 'block') => {
    const ctx = await newContext(browser, profile, sw);
    const tab = await ctx.open();
    await tab.page.goto(BASE);
    await waitMark(tab.rec, 'login', 0);
    const t0 = await clickLogIn(tab, user);
    await waitMark(tab.rec, 'home-ready', t0);
    await waitMark(tab.rec, 'synced', t0);
    await quiet(tab.rec, QUIET_MS);
    return { ...ctx, tab };
  };

  try {
    for (const profile of [DESKTOP, PHONE]) {
      for (let run = 0; run < runs; run++) {
        log(`flows ${profile.name} run ${run + 1}/${runs}`);

        await attempt(
          'a-first-visit',
          'First visit, empty cache, no service worker, to the login screen',
          'login:frame',
          profile,
          async () => {
            const { context, open } = await newContext(browser, profile, 'block');
            try {
              const tab = await open();
              await startTrace();
              await tab.page.goto(BASE);
              const doc = await waitMark(tab.rec, 'document', 0);
              await waitMark(tab.rec, 'login:frame', doc.t);
              await sleep(500);
              const lcp = tab.rec.marks.filter((m) => m.name === 'lcp').at(-1);
              return await collect({
                rec: tab.rec,
                t0: doc.t,
                ready: 'login:frame',
                marks: { fcp: 'first-contentful-paint', login: 'login' },
                trace: await stopTrace(),
                extra: { lcp: lcp?.t ?? null },
              });
            } finally {
              await context.close();
            }
          },
        );

        for (const user of [NEW_USER, TYPICAL_USER, HEAVY_USER]) {
          const who = user.replace('perf-', '');
          if (!['b-login', 'c-reload', 'e-profile', 'd-answer'].some((f) => wants(`${f}-${who}`))) continue;
          const ctx = await newContext(browser, profile, 'block');
          try {
            const tab = await ctx.open();
            await tab.page.goto(BASE);
            await waitMark(tab.rec, 'login', 0);
            await quiet(tab.rec, 500);

            await attempt(
              `b-login-${who}`,
              `Log in as ${user} (${args.manifest.events[user] ?? 0} events), to Home ready and the first sync done`,
              'synced:frame',
              profile,
              async () => {
                await startTrace();
                const t0 = await clickLogIn(tab, user);
                await waitMark(tab.rec, 'home-ready:frame', t0);
                await waitMark(tab.rec, 'synced:frame', t0);
                const loginReq = [...tab.rec.requests.values()].find(
                  (r) => r.url.endsWith('/login') && r.method === 'POST' && r.start >= t0,
                );
                const reload = tab.rec.markAfter('document', t0);
                const run = await collect({
                  rec: tab.rec,
                  t0,
                  ready: 'synced:frame',
                  marks: {
                    homeShell: 'home-shell:frame',
                    homeReady: 'home-ready:frame',
                    fcp: 'first-contentful-paint',
                  },
                  trace: await stopTrace(),
                  extra: { loginAnswered: loginReq?.end ?? null, reloadStart: reload?.t ?? null },
                });
                await quiet(tab.rec, QUIET_MS);
                return run;
              },
            );
            if (!wants(`b-login-${who}`)) {
              // The later flows still need the login, untimed.
              const t0 = await clickLogIn(tab, user);
              await waitMark(tab.rec, 'synced:frame', t0);
              await quiet(tab.rec, QUIET_MS);
            }
            if (user === NEW_USER) continue;

            await attempt(
              `c-reload-${who}`,
              `Reload with a saved session as ${user}, to Home ready (and the sync after it)`,
              'home-ready:frame',
              profile,
              async () => {
                await startTrace();
                const t0 = Date.now();
                await tab.page.reload({ waitUntil: 'commit' });
                const doc = await waitMark(tab.rec, 'document', t0 - 5);
                await waitMark(tab.rec, 'home-ready:frame', doc.t);
                await waitMark(tab.rec, 'synced', doc.t);
                const firstApi = tab.rec
                  .between(doc.t, Number.POSITIVE_INFINITY)
                  .find((r) => r.url.includes('workers.dev'));
                const run = await collect({
                  rec: tab.rec,
                  t0: doc.t,
                  ready: 'home-ready:frame',
                  marks: {
                    homeShell: 'home-shell:frame',
                    fcp: 'first-contentful-paint',
                    synced: 'synced:frame',
                  },
                  trace: await stopTrace(),
                  extra: { firstApiStart: firstApi?.start ?? null, firstApiEnd: firstApi?.end ?? null },
                });
                await quiet(tab.rec, QUIET_MS);
                return run;
              },
            );

            await attempt(
              `e-profile-${who}`,
              `Open Profile as ${user}, from Home`,
              'profile:frame',
              profile,
              async () => {
                await startTrace();
                const from = Date.now();
                await tab.page
                  .getByRole('link', { name: 'Profile', exact: true })
                  .filter({ visible: true })
                  .first()
                  .click();
                const click = await waitMark(tab.rec, 'click', from - 50);
                await waitMark(tab.rec, 'profile:frame', click.t);
                const run = await collect({
                  rec: tab.rec,
                  t0: click.t,
                  ready: 'profile:frame',
                  marks: {},
                  trace: await stopTrace(),
                });
                await tab.page.evaluate(() => {
                  location.hash = '#/';
                });
                await waitMark(tab.rec, 'home-ready', click.t);
                await quiet(tab.rec, 1000);
                return run;
              },
            );

            await attempt(
              `d-answer-${who}`,
              `Answer one question as ${user}, until the server has the answer`,
              'server-has-answer',
              profile,
              async () => {
                await tab.page.evaluate(() => {
                  location.hash = '#/s/quiz/m01';
                });
                await waitMark(tab.rec, 'runner', 0);
                // The quiz's start event syncs 5 s later; let it go first, so only the answer is left to send.
                await quiet(tab.rec, QUIET_MS);
                await pickAnswer(tab.page);
                await startTrace();
                const from = Date.now();
                await tab.page
                  .locator('section.runner')
                  .getByRole('button', { name: /^Check/ })
                  .click();
                const click = await waitMark(tab.rec, 'click', from - 50);
                await waitMark(tab.rec, 'answered:frame', click.t);
                const deadline = Date.now() + 60_000;
                let sync: Req | undefined;
                while (Date.now() < deadline) {
                  sync = [...tab.rec.requests.values()].find(
                    (r) =>
                      r.method === 'POST' &&
                      r.url.endsWith('/sync') &&
                      r.start >= click.t &&
                      r.end !== null &&
                      (r.postData ?? '').includes('"t":"answer"'),
                  );
                  if (sync !== undefined) break;
                  await sleep(50);
                }
                if (sync?.end === null || sync === undefined)
                  throw new Error('the answer never reached the server');
                tab.rec.marks.push({ name: 'server-has-answer', t: sync.end, data: null });
                const run = await collect({
                  rec: tab.rec,
                  t0: click.t,
                  ready: 'server-has-answer',
                  marks: { answered: 'answered:frame' },
                  trace: await stopTrace(),
                  extra: { syncStart: sync.start },
                });
                await quiet(tab.rec, QUIET_MS);
                return run;
              },
            );
          } finally {
            await ctx.context.close();
          }
        }

        await attempt(
          'g-repeat-visit-sw',
          `Repeat visit as ${TYPICAL_USER} with the service worker installed, to Home ready`,
          'home-ready:frame',
          profile,
          async () => {
            const ctx = await loggedIn(profile, TYPICAL_USER, 'allow');
            try {
              // Wait for the worker to control the page and finish its precache.
              await ctx.tab.page.evaluate(async () => {
                await navigator.serviceWorker.ready;
              });
              await ctx.tab.page.reload();
              await ctx.tab.page.waitForFunction(() => navigator.serviceWorker.controller !== null);
              await waitMark(ctx.tab.rec, 'home-ready', 0);
              await quiet(ctx.tab.rec, QUIET_MS);
              await ctx.tab.page.close();
              const tab = await ctx.open();
              await startTrace();
              const from = Date.now();
              await tab.page.goto(BASE, { waitUntil: 'commit' });
              const doc = await waitMark(tab.rec, 'document', from - 5);
              await waitMark(tab.rec, 'home-ready:frame', doc.t);
              const controlled = await tab.page.evaluate(() => navigator.serviceWorker.controller !== null);
              if (!controlled) throw new Error('the service worker did not control the repeat visit');
              const run = await collect({
                rec: tab.rec,
                t0: doc.t,
                ready: 'home-ready:frame',
                marks: { homeShell: 'home-shell:frame', fcp: 'first-contentful-paint' },
                trace: await stopTrace(),
              });
              await quiet(tab.rec, QUIET_MS);
              return run;
            } finally {
              await ctx.context.close();
            }
          },
        );
      }
    }

    // The admin page at each size; every other account waits in perf_parked meanwhile.
    for (const n of ADMIN_VIEWS) {
      if (!wants(`f-admin-${n}`)) continue;
      // Exactly the first n learners: the aux accounts and the API run's sign-ups wait too.
      await park(n, budget);
      for (const profile of [DESKTOP, PHONE]) {
        for (let run = 0; run < runs; run++) {
          log(`flows admin ${n} users ${profile.name} run ${run + 1}/${runs}`);
          let ctx: Awaited<ReturnType<typeof loggedIn>> | null = null;
          try {
            ctx = await loggedIn(profile, BENCH_ADMIN);
            const { tab } = ctx;
            await attempt(
              `f-admin-${n}`,
              `Open the admin page with ${n} users, to every user shown`,
              'admin:frame',
              profile,
              async () => {
                await tab.page.evaluate((want) => {
                  (window as unknown as { __perfExpect: { admin: number } }).__perfExpect = { admin: want };
                }, n);
                await startTrace();
                const t0 = await tab.page.evaluate(() => {
                  const at = performance.timeOrigin + performance.now();
                  location.hash = '#/admin';
                  return at;
                });
                await waitMark(tab.rec, 'admin:frame', t0);
                const users = [...tab.rec.requests.values()].find(
                  (r) => r.url.endsWith('/admin/users') && r.method === 'GET' && r.start >= t0,
                );
                return await collect({
                  rec: tab.rec,
                  t0,
                  ready: 'admin:frame',
                  marks: {},
                  trace: await stopTrace(),
                  extra: { usersAnswered: users?.end ?? null },
                });
              },
            );
            await attempt(
              `f-admin-${n}-refresh`,
              `Refresh on the admin page with ${n} users (preflights cached)`,
              'admin:frame',
              profile,
              async () => {
                await quiet(tab.rec, 1000);
                await startTrace();
                const from = Date.now();
                await tab.page.getByRole('button', { name: 'Refresh', exact: true }).click();
                const click = await waitMark(tab.rec, 'click', from - 50);
                await waitMark(tab.rec, 'admin:frame', click.t);
                return await collect({
                  rec: tab.rec,
                  t0: click.t,
                  ready: 'admin:frame',
                  marks: {},
                  trace: await stopTrace(),
                });
              },
            );
          } catch (error) {
            log(`admin setup failed: ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            await ctx?.context.close();
          }
        }
      }
    }
    await park(null, budget);
  } finally {
    await browser.close();
    stopPreview(preview);
  }

  const out: FlowResult[] = [];
  for (const [key, entry] of results) {
    const flow = key.split('|')[0] ?? key;
    const keys = new Set(entry.runs.flatMap((r) => Object.keys(r.marks)));
    const metrics: Record<string, Stats> = {};
    for (const k of keys) metrics[k] = stats(entry.runs.map((r) => r.marks[k] ?? Number.NaN));
    for (const k of [
      'requests',
      'apiRequests',
      'preflights',
      'bytes',
      'networkBusy',
      'script',
      'render',
      'otherMain',
      'mainBusy',
      'longTasks',
    ] as const) {
      metrics[k] = stats(entry.runs.map((r) => r[k]));
    }
    metrics.d1RowsRead = stats(entry.runs.map((r) => r.d1.rowsRead));
    metrics.d1RowsWritten = stats(entry.runs.map((r) => r.d1.rowsWritten));
    const byReady = [...entry.runs].sort((a, b) => (a.marks.ready ?? 0) - (b.marks.ready ?? 0));
    const median = byReady[Math.floor((byReady.length - 1) / 2)];
    out.push({
      flow,
      what: entry.what,
      profile: entry.profile,
      ready: entry.ready,
      runs: entry.runs.length,
      failures: entry.failures,
      metrics,
      waterfall: median === undefined ? null : { marks: median.marks, rows: median.waterfall },
    });
  }
  writeFileSync(join(args.rawDir, 'flows.json'), JSON.stringify([...results.entries()], null, 1));
  return out;
}
