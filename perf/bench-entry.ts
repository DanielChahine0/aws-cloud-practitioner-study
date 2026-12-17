/**
 * The Worker of the benchmark copy of the accounts API (perf/wrangler.bench.toml): the real handler of
 * api/src/index.ts, unchanged, with `env.DB` wrapped so every D1 call is timed, plus headers that report it.
 *
 * - `Server-Timing`: one `d1-<n>` entry per D1 round trip (wall time in the Worker, which includes the trip to the
 *   database), a `sql-<n>` entry with D1's own SQL time for it, and `total` for the whole request.
 * - `X-Bench-D1`: the same calls as JSON, with rows read and written and where D1 served them.
 * - `X-Bench-Isolate`: which isolate answered and how many requests it had served, so a cold start shows as `n=1`.
 *
 * A Worker's clock only moves across I/O, so these times are I/O waits; the handler's own CPU time reads as 0.
 * `first()` runs as `all()` here, the same query on the wire, because only `all()` returns D1's meta.
 */
import type { D1Database, D1PreparedStatement } from '../api/src/d1.ts';
import { type Env, handle } from '../api/src/index.ts';

interface BenchEnv extends Env {
  /** Set by `wrangler deploy --var BENCH_DEPLOY:<id>`, so a request shows which deploy answered it. */
  BENCH_DEPLOY?: string;
}

/** The meta D1 returns with each result, beyond the `changes` the API's own types name. */
interface D1FullMeta {
  duration?: number;
  rows_read?: number;
  rows_written?: number;
  served_by_region?: string;
  served_by_colo?: string;
  served_by_primary?: boolean;
  timings?: { sql_duration_ms?: number };
}

interface Call {
  op: 'first' | 'all' | 'run' | 'batch';
  sql: string;
  ms: number;
  sqlMs: number;
  rowsRead: number;
  rowsWritten: number;
  colo: string | null;
  primary: boolean | null;
}

interface Timed extends D1PreparedStatement {
  readonly raw: D1PreparedStatement;
}

// Random values and the clock are not available at global scope, so the isolate names itself on its first request.
let isolate = '';
let born = 0;
let served = 0;

const short = (sql: string): string => sql.replace(/\s+/g, ' ').trim().slice(0, 60);

function metaOf(result: unknown): D1FullMeta {
  return ((result as { meta?: D1FullMeta } | null)?.meta ?? {}) as D1FullMeta;
}

function wrapDb(db: D1Database, calls: Call[]): D1Database {
  const record = (op: Call['op'], sql: string, ms: number, metas: readonly D1FullMeta[]): void => {
    calls.push({
      op,
      sql,
      ms,
      sqlMs: metas.reduce((sum, m) => sum + (m.timings?.sql_duration_ms ?? m.duration ?? 0), 0),
      rowsRead: metas.reduce((sum, m) => sum + (m.rows_read ?? 0), 0),
      rowsWritten: metas.reduce((sum, m) => sum + (m.rows_written ?? 0), 0),
      colo: metas[0]?.served_by_colo ?? metas[0]?.served_by_region ?? null,
      primary: metas[0]?.served_by_primary ?? null,
    });
  };

  const wrap = (raw: D1PreparedStatement, sql: string): Timed => ({
    raw,
    bind: (...values: unknown[]) => wrap(raw.bind(...values), sql),
    async first<T>(): Promise<T | null> {
      const start = Date.now();
      const result = await raw.all<T>();
      record('first', sql, Date.now() - start, [metaOf(result)]);
      return result.results[0] ?? null;
    },
    async all<T>() {
      const start = Date.now();
      const result = await raw.all<T>();
      record('all', sql, Date.now() - start, [metaOf(result)]);
      return result;
    },
    async run() {
      const start = Date.now();
      const result = await raw.run();
      record('run', sql, Date.now() - start, [metaOf(result)]);
      return result;
    },
  });

  return {
    prepare: (sql: string) => wrap(db.prepare(sql), short(sql)),
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const start = Date.now();
      const results = await db.batch<T>(statements.map((s) => (s as Timed).raw));
      const sql = statements.length === 0 ? '' : `${statements.length} statements`;
      record('batch', sql, Date.now() - start, results.map(metaOf));
      return results;
    },
  };
}

const quoted = (text: string): string => `"${text.replace(/["\\]/g, '')}"`;

export default {
  async fetch(request: Request, env: BenchEnv): Promise<Response> {
    if (served === 0) {
      isolate = crypto.randomUUID().slice(0, 8);
      born = Date.now();
    }
    served += 1;
    const n = served;
    const start = Date.now();
    const calls: Call[] = [];
    const answer = await handle(request, { ...env, DB: wrapDb(env.DB, calls) }, new Date());
    const total = Date.now() - start;
    const res = new Response(answer.body, answer);
    const timing = calls.flatMap((c, i) => [
      `d1-${i + 1};dur=${c.ms};desc=${quoted(`${c.op} ${c.sql}`)}`,
      `sql-${i + 1};dur=${c.sqlMs.toFixed(2)}`,
    ]);
    timing.push(`total;dur=${total}`);
    res.headers.set('Server-Timing', timing.join(', '));
    res.headers.set('X-Bench-D1', JSON.stringify(calls));
    const colo = (request as Request & { cf?: { colo?: string } }).cf?.colo ?? '';
    res.headers.set(
      'X-Bench-Isolate',
      `id=${isolate};n=${n};age=${Date.now() - born};deploy=${env.BENCH_DEPLOY ?? ''};colo=${colo}`,
    );
    res.headers.set('Timing-Allow-Origin', '*');
    res.headers.set('Access-Control-Expose-Headers', 'Server-Timing, X-Bench-D1, X-Bench-Isolate');
    return res;
  },
};
