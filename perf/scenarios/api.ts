/**
 * Every endpoint of the bench API, timed by curl from this machine, with the server's own times from
 * perf/bench-entry.ts. Each case has three parts:
 *
 * - cold: the first request a fresh deploy serves (a new isolate), on a new connection;
 * - fresh: a few warm requests, each on a new connection (DNS, TCP, TLS, then the request), as a page's first call;
 * - reused: `samples` warm requests over one connection, as a page's later calls; the main warm figures.
 */
import type { SyncReply } from '../../api/src/protocol.ts';
import type { StudyEvent } from '../../schemas/events.ts';
import { monotonicUlid } from '../../src/store/ulid.ts';
import {
  api,
  BENCH_ADMIN,
  BENCH_URL,
  type Budget,
  d1CostOf,
  deploy,
  ORIGIN,
  PIN,
  sleep,
} from '../lib/bench.ts';
import { type CurlRequest, type CurlSample, coloOf, curl, curlSeries, serverTiming } from '../lib/curl.ts';
import { LOG_TZ } from '../lib/logs.ts';
import {
  ADMIN_VIEWS,
  HEAVY_USER,
  LIGHT_USER,
  NEW_USER,
  PIN_USER,
  PUSH_USER,
  RESET_USER,
  SIGNUP_PREFIX,
  TYPICAL_USER,
} from '../lib/population.ts';
import { park, type SeedManifest } from '../lib/seed.ts';
import { type Stats, stats, statsOf } from '../lib/stats.ts';

/** One timed request, without its body. */
export interface ApiSample {
  status: number;
  reused: boolean;
  phases: CurlSample['phases'];
  /** Server-Timing `total` and each D1 round trip, from the bench wrapper. */
  serverMs: number | null;
  d1Ms: number[];
  sqlMs: number[];
  rowsRead: number;
  rowsWritten: number;
  wireBytes: number;
  bodyBytes: number;
  uploadBytes: number;
  encoding: string | null;
  http: string;
  colo: string | null;
  isolate: string | null;
}

export interface ApiCase {
  name: string;
  what: string;
  cold: ApiSample | null;
  /** Warm requests on new connections. */
  fresh: Record<string, Stats>;
  /** Warm requests on one reused connection; a request that reached a new isolate is left out and counted. */
  reused: Record<string, Stats>;
  newIsolates: number;
  statuses: number[];
  d1Calls: number;
  rowsRead: number;
  rowsWritten: number;
  wireBytes: number;
  bodyBytes: number;
  uploadBytes: number;
  encoding: string | null;
  headers: Record<string, string | undefined>;
}

/** The events of the batch push case: an offline study session. */
export const BATCH = 25;
/** A cursor past every row: a push that pulls nothing, as a device that is up to date sends. */
const UP_TO_DATE = Number.MAX_SAFE_INTEGER;

function sampleOf(s: CurlSample): ApiSample {
  const timing = serverTiming(s.headers['server-timing']);
  const keys = Object.keys(timing);
  const cost = d1CostOf(s.headers['x-bench-d1']);
  return {
    status: s.status,
    reused: s.reused,
    phases: s.phases,
    serverMs: timing.total ?? null,
    d1Ms: keys.filter((k) => k.startsWith('d1-')).map((k) => timing[k] as number),
    sqlMs: keys.filter((k) => k.startsWith('sql-')).map((k) => timing[k] as number),
    rowsRead: cost.rowsRead,
    rowsWritten: cost.rowsWritten,
    wireBytes: s.wireBytes,
    bodyBytes: s.bodyBytes,
    uploadBytes: s.uploadBytes,
    encoding: s.encoding,
    http: s.httpVersion,
    colo: coloOf(s.headers),
    isolate: s.headers['x-bench-isolate'] ?? null,
  };
}

const isolateCount = (s: ApiSample): number => Number(/;n=(\d+)/.exec(s.isolate ?? '')?.[1] ?? 0);
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

/** Timing stats: curl's phases, the server's total, its D1 round trips and D1's own SQL time. */
export function timingStats(samples: readonly ApiSample[]): Record<string, Stats> {
  const served = samples.filter((s) => s.serverMs !== null);
  return {
    dns: statsOf(samples, (s) => s.phases.dns),
    tcp: statsOf(samples, (s) => s.phases.tcp),
    tls: statsOf(samples, (s) => s.phases.tls),
    wait: statsOf(samples, (s) => s.phases.wait),
    transfer: statsOf(samples, (s) => s.phases.transfer),
    total: statsOf(samples, (s) => s.phases.total),
    server: statsOf(served, (s) => s.serverMs),
    d1: statsOf(served, (s) => sum(s.d1Ms)),
    sql: statsOf(served, (s) => sum(s.sqlMs)),
    /** The wait minus the server's time: the round trip and Cloudflare's own handling of the request. */
    edge: statsOf(served, (s) => s.phases.wait - (s.serverMs ?? 0)),
  };
}

interface Step {
  req: CurlRequest;
  /** False for an untimed request a series needs, such as the push before each reset. */
  timed: boolean;
}

interface CaseSpec {
  name: string;
  what: string;
  cold: boolean;
  /** Fresh-connection samples; the reused series always has `samples`. */
  fresh?: number;
  /** Untimed work before each single request, done before the cold one's deploy so the new isolate stays fresh. */
  setup?: () => Promise<void>;
  /** One request. */
  one: () => CurlRequest;
  /** The reused-connection series of `n` timed requests, with any untimed ones between them. */
  series?: (n: number) => Promise<Step[]>;
  /** Reads each answer, such as a token to log out with later. */
  read?: (s: CurlSample) => void;
}

const json = (token: string | null): Record<string, string> => ({
  Origin: ORIGIN,
  'Content-Type': 'application/json',
  ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
});

const auth = (token: string): Record<string, string> => ({
  Origin: ORIGIN,
  Authorization: `Bearer ${token}`,
});

/** Logs in, signing the account up first when it does not exist yet. */
async function account(user: string, budget: Budget): Promise<{ token: string; epoch: number }> {
  const res = await api<{ token: string; epoch: number }>('POST', '/login', {
    body: { username: user, pin: PIN },
  });
  budget.add(d1CostOf(res.headers.get('x-bench-d1')));
  if (res.status === 200) return res.body;
  const made = await api<{ token: string; epoch: number }>('POST', '/signup', {
    body: { username: user, pin: PIN },
  });
  budget.add(d1CostOf(made.headers.get('x-bench-d1')));
  if (made.status !== 201) throw new Error(`could not make ${user}: ${made.status}`);
  return made.body;
}

export async function runApi(args: {
  manifest: SeedManifest;
  samples: number;
  budget: Budget;
  log: (line: string) => void;
  cold?: boolean;
  /** Only the cases whose name matches (logout brings login along, for its sessions). */
  filter?: RegExp;
}): Promise<{ cases: ApiCase[]; run: string }> {
  const { budget, log, samples } = args;
  const wants = (name: string): boolean =>
    args.filter === undefined || args.filter.test(name) || (name === 'login' && args.filter.test('logout'));
  const runId = Date.now().toString(36).slice(-6);
  const ulid = monotonicUlid();
  const withCold = args.cold !== false;
  let signups = 0;

  /** A plausible answer event, as one Check in a quiz writes it. */
  const answer = (): StudyEvent => {
    const at = new Date();
    return {
      t: 'answer',
      sid: '01KCQZ0000000000000000SESS',
      mode: 'quiz',
      qid: 'q-1zgb64',
      qv: 1,
      concept: 'client-server-model',
      picked: ['c'],
      correct: true,
      sure: true,
      ms: 21_500,
      id: ulid(at.getTime()),
      at: at.toISOString(),
      tz: LOG_TZ,
      day: '2026-12-16',
    };
  };

  const admin = await account(BENCH_ADMIN, budget);
  const typical = await account(TYPICAL_USER, budget);
  const heavy = await account(HEAVY_USER, budget);
  const push = await account(PUSH_USER, budget);
  const reset = await account(RESET_USER, budget);
  await account(PIN_USER, budget);
  const tokens: string[] = [];

  const sync = (token: string, epoch: number, after: number, events: readonly StudyEvent[]): CurlRequest => ({
    method: 'POST',
    url: `${BENCH_URL}/sync`,
    headers: json(token),
    body: JSON.stringify({ epoch, after, events, kv: {} }),
  });
  const resetReq: CurlRequest = { method: 'POST', url: `${BENCH_URL}/reset`, headers: auth(reset.token) };
  /** The reset account's epoch, as a sync with a wrong one answers it (every reset moves it on). */
  const readEpoch = async (): Promise<number> => {
    const res = await api<{ epoch?: number }>('POST', '/sync', {
      token: reset.token,
      body: { epoch: -1, after: UP_TO_DATE, events: [], kv: {} },
    });
    budget.add(d1CostOf(res.headers.get('x-bench-d1')));
    if (typeof res.body.epoch !== 'number') throw new Error(`no epoch for ${RESET_USER}: ${res.status}`);
    return res.body.epoch;
  };
  /** The untimed push of 1 event before a reset, so each reset deletes something. */
  const pushBeforeReset = async (): Promise<void> => {
    const epoch = await readEpoch();
    const res = await api('POST', '/sync', {
      token: reset.token,
      body: { epoch, after: UP_TO_DATE, events: [answer()], kv: {} },
    });
    budget.add(d1CostOf(res.headers.get('x-bench-d1')));
  };

  // The heavy log's page boundaries, from one untimed pull: page k starts after cursors[k].
  const cursors = [0];
  for (;;) {
    const res = await api<SyncReply>('POST', '/sync', {
      token: heavy.token,
      body: { epoch: heavy.epoch, after: cursors.at(-1), events: [], kv: {} },
    });
    budget.add(d1CostOf(res.headers.get('x-bench-d1')));
    cursors.push(res.body.cursor);
    if (!res.body.more) break;
  }
  const heavyLast = cursors.at(-1) ?? 0;
  const heavyPages = cursors.length - 1;

  const signupReq = (): CurlRequest => {
    signups += 1;
    return {
      method: 'POST',
      url: `${BENCH_URL}/signup`,
      headers: json(null),
      body: JSON.stringify({ username: `${SIGNUP_PREFIX}${runId}-${signups}`, pin: PIN }),
    };
  };
  const adminGet = (path: string): CurlRequest => ({
    method: 'GET',
    url: `${BENCH_URL}${path}`,
    headers: auth(admin.token),
  });
  const logoutReq = (): CurlRequest => ({
    method: 'POST',
    url: `${BENCH_URL}/logout`,
    headers: auth(tokens.pop() ?? ''),
  });

  const specs: CaseSpec[] = [
    {
      name: 'preflight',
      what: 'OPTIONS /sync: the CORS preflight a browser sends before a POST with a JSON body and a bearer token',
      cold: true,
      fresh: 30,
      one: () => ({
        method: 'OPTIONS',
        url: `${BENCH_URL}/sync`,
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      }),
    },
    {
      name: 'signup',
      what: 'POST /signup of a new username',
      cold: true,
      one: signupReq,
    },
    {
      name: 'login',
      what: `POST /login as ${TYPICAL_USER}`,
      cold: true,
      one: () => ({
        method: 'POST',
        url: `${BENCH_URL}/login`,
        headers: json(null),
        body: JSON.stringify({ username: TYPICAL_USER, pin: PIN }),
      }),
      read: (s) => {
        const token = (JSON.parse(s.body) as { token?: string }).token;
        if (token !== undefined) tokens.push(token);
      },
    },
    {
      name: 'logout',
      what: 'POST /logout of one session (each a session the login case opened)',
      cold: true,
      setup: async () => {
        if (tokens.length === 0) tokens.push((await account(TYPICAL_USER, budget)).token);
      },
      one: logoutReq,
    },
    {
      name: 'sync-noop',
      what: `POST /sync with nothing to send and nothing new (${TYPICAL_USER})`,
      cold: true,
      one: () => sync(typical.token, typical.epoch, args.manifest.maxRid, []),
    },
    {
      name: 'push-1',
      what: 'POST /sync pushing 1 answer event, from a device that is up to date',
      cold: true,
      one: () => sync(push.token, push.epoch, UP_TO_DATE, [answer()]),
    },
    {
      name: `push-${BATCH}`,
      what: `POST /sync pushing ${BATCH} answer events at once (an offline session), from a device that is up to date`,
      cold: true,
      fresh: 3,
      one: () => sync(push.token, push.epoch, UP_TO_DATE, Array.from({ length: BATCH }, answer)),
    },
    {
      name: 'reset',
      what: `POST /reset of an account holding 1 event (${RESET_USER}), after an untimed push of that event`,
      cold: true,
      setup: pushBeforeReset,
      one: () => resetReq,
      series: async (n) => {
        // Each reset moves the epoch on by one, so the push before the next one names the next epoch.
        let epoch = await readEpoch();
        const out: Step[] = [];
        for (let i = 0; i < n; i++) {
          out.push(
            { req: sync(reset.token, epoch, UP_TO_DATE, [answer()]), timed: false },
            { req: resetReq, timed: true },
          );
          epoch += 1;
        }
        return out;
      },
    },
    {
      name: 'pull-heavy-page1',
      what: `POST /sync from cursor 0 for ${HEAVY_USER}: the first page (1,000 events) of a new device's pull`,
      cold: true,
      one: () => sync(heavy.token, heavy.epoch, 0, []),
    },
    {
      name: 'pull-heavy-full',
      what: `A new device's whole pull of ${HEAVY_USER} (${args.manifest.events[HEAVY_USER] ?? 0} events in ${heavyPages} requests, one after another)`,
      cold: false,
      fresh: 0,
      one: () => sync(heavy.token, heavy.epoch, 0, []),
      series: async (n) => {
        const out: Step[] = [];
        for (let i = 0; i < n; i++) {
          for (const after of cursors.slice(0, -1)) {
            out.push({ req: sync(heavy.token, heavy.epoch, after, []), timed: true });
          }
        }
        return out;
      },
    },
    {
      name: 'pull-incremental',
      what: `POST /sync for ${HEAVY_USER} with 5 rows new since the cursor`,
      cold: true,
      one: () => sync(heavy.token, heavy.epoch, heavyLast - 5, []),
    },
    {
      name: 'admin-pin',
      what: `POST /admin/pin for ${PIN_USER}`,
      cold: true,
      one: () => ({
        method: 'POST',
        url: `${BENCH_URL}/admin/pin`,
        headers: json(admin.token),
        body: JSON.stringify({ username: PIN_USER, pin: PIN }),
      }),
    },
    ...(
      [
        [NEW_USER, true],
        [LIGHT_USER, false],
        [TYPICAL_USER, false],
        [HEAVY_USER, true],
      ] as const
    ).map(
      ([user, cold]): CaseSpec => ({
        name: `admin-events-${user.replace('perf-', '')}`,
        what: `GET /admin/events?user=${user} (${args.manifest.events[user] ?? 0} events)`,
        cold,
        one: () => adminGet(`/admin/events?user=${user}`),
      }),
    ),
  ];

  const cases: ApiCase[] = [];

  const runCase = async (spec: CaseSpec): Promise<void> => {
    let cold: ApiSample | null = null;
    if (spec.cold && withCold) {
      for (let attempt = 0; attempt < 3 && cold === null; attempt++) {
        const tag = `${runId}-${spec.name}-${attempt}`;
        await spec.setup?.();
        const req = spec.one();
        await deploy(tag);
        // Let the new version reach the edge before the first request.
        await sleep(12_000);
        const raw = await curl(req);
        spec.read?.(raw);
        budget.add(d1CostOf(raw.headers['x-bench-d1']));
        const s = sampleOf(raw);
        if (s.isolate?.includes(`deploy=${tag}`) && isolateCount(s) === 1) cold = s;
        else
          log(`cold ${spec.name}: answered by ${s.isolate}, not a fresh isolate of ${tag}; deploying again`);
      }
    }
    const freshSamples: ApiSample[] = [];
    for (let i = 0; i < (spec.fresh ?? 10); i++) {
      await spec.setup?.();
      const raw = await curl(spec.one());
      spec.read?.(raw);
      budget.add(d1CostOf(raw.headers['x-bench-d1']));
      freshSamples.push(sampleOf(raw));
    }
    // One curl process per series, so its first request opens the connection and the rest reuse it. The first
    // request is left out of the reused figures, since it paid for the connection.
    const steps =
      spec.series === undefined
        ? Array.from({ length: samples + 1 }, () => ({ req: spec.one(), timed: true }))
        : await spec.series(samples + 1);
    const raws = await curlSeries(steps.map((s) => s.req));
    const all: ApiSample[] = [];
    raws.forEach((raw, i) => {
      spec.read?.(raw);
      budget.add(d1CostOf(raw.headers['x-bench-d1']));
      if (steps[i]?.timed === true) all.push(sampleOf(raw));
    });
    const reused = all.filter((s) => s.reused && isolateCount(s) !== 1);
    const first = all[0];
    const p50 = (f: (x: ApiSample) => number): number => stats(all.map(f)).p50;
    const out: ApiCase = {
      name: spec.name,
      what: spec.what,
      cold,
      fresh: timingStats(freshSamples.filter((s) => isolateCount(s) !== 1)),
      reused: timingStats(reused),
      newIsolates: [...all, ...freshSamples].filter((s) => isolateCount(s) === 1).length,
      statuses: [...new Set([...all, ...freshSamples].map((s) => s.status))],
      d1Calls: first?.d1Ms.length ?? 0,
      rowsRead: p50((s) => s.rowsRead),
      rowsWritten: p50((s) => s.rowsWritten),
      wireBytes: p50((s) => s.wireBytes),
      bodyBytes: p50((s) => s.bodyBytes),
      uploadBytes: p50((s) => s.uploadBytes),
      encoding: first?.encoding ?? null,
      headers: {},
    };
    if (spec.name === 'pull-heavy-full') {
      // One figure per whole pull: the sum of its pages, the first pull (which opened the connection) left out.
      const per = (f: (s: ApiSample) => number): number[] => {
        const totals: number[] = [];
        for (let i = heavyPages; i + heavyPages <= all.length; i += heavyPages) {
          totals.push(sum(all.slice(i, i + heavyPages).map(f)));
        }
        return totals;
      };
      const page = all.slice(heavyPages, 2 * heavyPages);
      out.reused = {
        total: stats(per((s) => s.phases.total)),
        wait: stats(per((s) => s.phases.wait)),
        transfer: stats(per((s) => s.phases.transfer)),
        server: stats(per((s) => s.serverMs ?? 0)),
        d1: stats(per((s) => sum(s.d1Ms))),
        sql: stats(per((s) => sum(s.sqlMs))),
      };
      out.d1Calls = sum(page.map((s) => s.d1Ms.length));
      out.rowsRead = sum(page.map((s) => s.rowsRead));
      out.rowsWritten = sum(page.map((s) => s.rowsWritten));
      out.wireBytes = sum(page.map((s) => s.wireBytes));
      out.bodyBytes = sum(page.map((s) => s.bodyBytes));
    }
    cases.push(out);
    log(
      `api ${spec.name}: cold ${cold?.phases.total ?? '-'} ms, fresh p50 ${out.fresh.total?.p50 ?? '-'} ms, ` +
        `reused p50 ${out.reused.total?.p50} ms (server ${out.reused.server?.p50} ms, ${out.d1Calls} D1 round trips, ` +
        `${out.wireBytes} B ${out.encoding ?? 'identity'})`,
    );
  };

  for (const spec of specs) if (wants(spec.name)) await runCase(spec);

  // The user list at each admin page size; the other accounts wait in perf_parked meanwhile.
  for (const n of ADMIN_VIEWS) {
    if (!wants(`admin-users-${n}`)) continue;
    // Exactly the first n learners: the aux accounts and this run's sign-ups wait too.
    await park(n, budget);
    await runCase({
      name: `admin-users-${n}`,
      what: `GET /admin/users with ${n} accounts`,
      cold: n === ADMIN_VIEWS.at(-1),
      one: () => adminGet('/admin/users'),
    });
  }
  await park(null, budget);

  // What a preflight answer lets a browser cache.
  const pre = await curl({
    method: 'OPTIONS',
    url: `${BENCH_URL}/admin/events?user=${TYPICAL_USER}`,
    headers: {
      Origin: ORIGIN,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization',
    },
  });
  const preflight = cases.find((c) => c.name === 'preflight');
  if (preflight !== undefined) {
    preflight.headers = {
      'access-control-max-age': pre.headers['access-control-max-age'],
      'access-control-allow-methods': pre.headers['access-control-allow-methods'],
      'access-control-allow-headers': pre.headers['access-control-allow-headers'],
      vary: pre.headers.vary,
    };
  }
  return { cases, run: runId };
}
