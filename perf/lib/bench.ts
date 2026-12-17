/**
 * The benchmark copy of the accounts API (perf/wrangler.bench.toml) and the only Cloudflare resources the harness
 * touches: the Worker `ccp-study-api-bench` and the D1 database `ccp-study-bench`. Every wrangler call goes through
 * `wrangler()`, which checks the config names those two first, so a run can never reach the production API.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const PERF_DIR = fileURLToPath(new URL('..', import.meta.url));
export const ROOT_DIR = fileURLToPath(new URL('../..', import.meta.url));
export const CONFIG = 'wrangler.bench.toml';

export const BENCH_WORKER = 'ccp-study-api-bench';
export const BENCH_DB = 'ccp-study-bench';
export const BENCH_URL = 'https://ccp-study-api-bench.chahinedaniel0.workers.dev';
/** The admin of the bench (`ADMINS` in the config). */
export const BENCH_ADMIN = 'bench-admin';
/** The PIN of every benchmark account. */
export const PIN = '1234';

/** The port `vite preview` serves the benchmark build on; the bench's `ORIGINS` allow it. */
export const PORT = Number(process.env.PERF_PORT ?? 4173);
export const ORIGIN = `http://localhost:${PORT}`;

function checkConfig(): void {
  const toml = readFileSync(`${PERF_DIR}/${CONFIG}`, 'utf8');
  const name = /^name\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  const db = /database_name\s*=\s*"([^"]+)"/.exec(toml)?.[1];
  if (name !== BENCH_WORKER || db !== BENCH_DB) {
    throw new Error(`perf/${CONFIG} must name ${BENCH_WORKER} and ${BENCH_DB}, not ${name} and ${db}`);
  }
}

/**
 * The wrangler the harness runs, pinned so a rerun deploys the bench with the same tool; the repo does not install
 * wrangler, and a bare `npx wrangler` breaks whenever a newer one is published.
 */
export const WRANGLER = 'wrangler@4.174.0';

/** Runs wrangler from perf/ on the bench config; returns stdout. */
export async function wrangler(args: readonly string[]): Promise<string> {
  checkConfig();
  const { stdout } = await run('npx', ['--yes', WRANGLER, ...args, '--config', CONFIG], {
    cwd: PERF_DIR,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', FORCE_COLOR: '0' },
  });
  return stdout;
}

export interface D1Statement {
  results: Record<string, unknown>[];
  meta: { rows_read?: number; rows_written?: number; duration?: number };
}

/** Runs SQL on the bench database (remote); every statement's results and meta. */
export async function d1(sql: string): Promise<D1Statement[]> {
  const out = await wrangler(['d1', 'execute', BENCH_DB, '--remote', '--json', '--command', sql]);
  return JSON.parse(out.slice(out.indexOf('['))) as D1Statement[];
}

/** The bench database's own 24-hour counters, from `wrangler d1 info`. */
export async function d1Info(): Promise<Record<string, string>> {
  const out = await wrangler(['d1', 'info', BENCH_DB, '--json']);
  return JSON.parse(out.slice(out.indexOf('{'))) as Record<string, string>;
}

/** Deploys the bench Worker, tagged so its responses name this deploy; returns the tag. */
export async function deploy(tag: string): Promise<string> {
  await wrangler(['deploy', '--var', `BENCH_DEPLOY:${tag}`]);
  return tag;
}

/**
 * Deploys this tree's Worker and waits until the edge answers with it. Until then the bench runs whatever the last run
 * deployed, which in a before and after comparison is the other side's code: a run that read the heavy log's page
 * boundaries from it timed the after code's pull with the before code's pages.
 */
export async function deployThisTree(log: (line: string) => void): Promise<void> {
  const tag = `${Date.now().toString(36).slice(-6)}-tree`;
  await deploy(tag);
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(3000);
    const res = await fetch(`${BENCH_URL}/`);
    await res.arrayBuffer();
    if (res.headers.get('x-bench-isolate')?.includes(`deploy=${tag};`)) {
      log(`the bench runs this tree's Worker (deploy ${tag})`);
      return;
    }
  }
  throw new Error(`the bench still answers with an older deploy than ${tag} after a minute`);
}

export interface ApiAnswer<T> {
  status: number;
  body: T;
  headers: Headers;
}

/** One untimed call to the bench API from Node, for setup and seeding, sent as the site's origin. */
export async function api<T = unknown>(
  method: 'GET' | 'POST',
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<ApiAnswer<T>> {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BENCH_URL}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as T, headers: res.headers };
}

/** Logs in through the API and returns the session. */
export async function login(
  user: string,
  pin = PIN,
): Promise<{ user: string; token: string; admin: boolean; epoch: number }> {
  const res = await api<{ user: string; token: string; admin: boolean; epoch: number }>('POST', '/login', {
    body: { username: user, pin },
  });
  if (res.status !== 200)
    throw new Error(`login of ${user} answered ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** The D1 calls one bench response reports (perf/bench-entry.ts), summed. */
export interface D1Cost {
  calls: number;
  rowsRead: number;
  rowsWritten: number;
}

export function d1CostOf(header: string | null | undefined): D1Cost {
  if (header === null || header === undefined || header === '')
    return { calls: 0, rowsRead: 0, rowsWritten: 0 };
  const calls = JSON.parse(header) as { rowsRead: number; rowsWritten: number }[];
  return {
    calls: calls.length,
    rowsRead: calls.reduce((s, c) => s + c.rowsRead, 0),
    rowsWritten: calls.reduce((s, c) => s + c.rowsWritten, 0),
  };
}

/** A running total of what the harness spent on Cloudflare's free plan, from the bench's own headers. */
export class Budget {
  requests = 0;
  rowsRead = 0;
  rowsWritten = 0;

  add(cost: D1Cost, requests = 1): void {
    this.requests += requests;
    this.rowsRead += cost.rowsRead;
    this.rowsWritten += cost.rowsWritten;
  }

  addSql(statements: readonly D1Statement[]): void {
    for (const s of statements) {
      this.rowsRead += s.meta.rows_read ?? 0;
      this.rowsWritten += s.meta.rows_written ?? 0;
    }
  }

  toJSON(): { requests: number; rowsRead: number; rowsWritten: number } {
    return { requests: this.requests, rowsRead: this.rowsRead, rowsWritten: this.rowsWritten };
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
