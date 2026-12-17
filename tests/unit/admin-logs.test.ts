/**
 * `GET /admin/logs`, the admin page's one request: every user with their whole log, in pages of whole users, for an
 * admin only, in one D1 round trip; and the figures the page builds from it, which must match what it built from one
 * request per user.
 */
import { describe, expect, it } from 'vitest';
import type { D1Database, D1PreparedStatement, D1Result } from '../../api/src/d1.ts';
import { handle } from '../../api/src/index.ts';
import {
  ADMIN_PAGE_EVENTS,
  type AdminLogs,
  type AdminUser,
  type SessionReply,
} from '../../api/src/protocol.ts';
import { StudyEvent } from '../../schemas/events.ts';
import { loadSummaries, summarize, type UserSummary } from '../../src/app/admin.ts';
import type { ApiResult } from '../../src/app/api.ts';
import type { ContentRefs } from '../../src/engine/replay.ts';
import { memoryEnv, TEST_ORIGIN } from '../fixtures/d1.ts';
import { timelineOf } from '../fixtures/events.ts';
import { answerOf, at, contentOf, labDoneOf } from '../fixtures/memory.ts';

type Env = ReturnType<typeof memoryEnv>;
const T0 = new Date('2026-12-15T10:00:00Z');

async function call<T = unknown>(
  env: Env,
  method: string,
  path: string,
  options: { body?: unknown; token?: string; origin?: string } = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers: Record<string, string> = { Origin: options.origin ?? TEST_ORIGIN };
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const res = await handle(new Request(`https://api.test${path}`, init), env, T0);
  const text = await res.text();
  return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as T, headers: res.headers };
}

async function signup(env: Env, username: string): Promise<SessionReply> {
  const res = await call<SessionReply>(env, 'POST', '/signup', { body: { username, pin: '1234' } });
  expect(res.status).toBe(201);
  return res.body;
}

/** Stores `events` in the account, in pushes of 500 as the site sends them. */
async function push(env: Env, session: SessionReply, events: readonly unknown[]): Promise<void> {
  for (let i = 0; i < events.length; i += 500) {
    const body = { epoch: session.epoch, after: 0, events: events.slice(i, i + 500), kv: {} };
    expect((await call(env, 'POST', '/sync', { token: session.token, body })).status).toBe(200);
  }
}

let n = 0;
/** `count` made-up events with fresh ULIDs; only their id and time matter to the server. */
const madeUp = (count: number): { id: string; at: string; t: string }[] =>
  Array.from({ length: count }, () => {
    n += 1;
    return { id: `01KCQ${String(n).padStart(21, '0')}`, at: T0.toISOString(), t: 'lesson.done' };
  });

/** `GET` over the fake API as the site's `api()` answers it, recording each path asked for. */
function getter(env: Env, token: string, paths: string[] = []) {
  return async <T>(path: string): Promise<ApiResult<T>> => {
    paths.push(path);
    const res = await call<T>(env, 'GET', path, { token });
    if (res.status === 200) return { ok: true, data: res.body };
    return { ok: false, status: res.status, error: (res.body as { error: string }).error, data: res.body };
  };
}

/** Every page of `GET /admin/logs`, asked for the way the admin page asks. */
async function allPages(env: Env, token: string): Promise<AdminLogs[]> {
  const get = getter(env, token);
  const pages: AdminLogs[] = [];
  let after: string | null = null;
  do {
    const res: ApiResult<AdminLogs> = await get<AdminLogs>(
      after === null ? '/admin/logs' : `/admin/logs?after=${encodeURIComponent(after)}`,
    );
    if (!res.ok) throw new Error(res.error);
    pages.push(res.data);
    after = res.data.next;
  } while (after !== null);
  return pages;
}

interface Trips {
  /** D1 round trips: a batch is one, and so is a statement run on its own. */
  count: number;
  /** What each batch answered, in order. */
  batches: D1Result<unknown>[][];
}

interface Counted extends D1PreparedStatement {
  readonly raw: D1PreparedStatement;
}

/** `env` with a D1 binding that counts its round trips into `trips`. */
function counting(env: Env): { env: Env; trips: Trips } {
  const trips: Trips = { count: 0, batches: [] };
  const wrap = (raw: D1PreparedStatement): Counted => ({
    raw,
    bind: (...values: unknown[]) => wrap(raw.bind(...values)),
    first<T>(): Promise<T | null> {
      trips.count += 1;
      return raw.first<T>();
    },
    all<T>(): Promise<D1Result<T>> {
      trips.count += 1;
      return raw.all<T>();
    },
    run(): Promise<D1Result<unknown>> {
      trips.count += 1;
      return raw.run();
    },
  });
  const db: D1Database = {
    prepare: (sql) => wrap(env.DB.prepare(sql)),
    async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      trips.count += 1;
      const results = await env.DB.batch<T>(statements.map((s) => (s as Counted).raw));
      trips.batches.push(results as D1Result<unknown>[]);
      return results;
    },
  };
  return { env: { ...env, DB: db }, trips };
}

describe('GET /admin/logs', () => {
  it('serves every user /admin/users lists with the log /admin/events serves, in one round trip', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const sam = await signup(env, 'sam');
    const kim = await signup(env, 'kim');
    await push(env, sam, madeUp(3));
    await push(env, kim, madeUp(2));
    await push(env, admin, madeUp(1));

    const { env: watched, trips } = counting(env);
    const res = await call<AdminLogs>(watched, 'GET', '/admin/logs', { token: admin.token });
    expect(res.status).toBe(200);
    expect(trips.count).toBe(1);

    const users = await call<AdminUser[]>(env, 'GET', '/admin/users', { token: admin.token });
    expect(res.body.users).toEqual(users.body);
    expect(res.body.users.map((u) => u.name)).toEqual(['dani', 'kim', 'sam']);
    expect(res.body.next).toBeNull();
    for (const [i, user] of res.body.users.entries()) {
      const log = await call(env, 'GET', `/admin/events?user=${user.name}`, { token: admin.token });
      expect(res.body.logs[i]).toEqual(log.body);
      expect(res.body.logs[i]).toHaveLength(user.events);
    }
  });

  it('answers only an admin, and reads nothing for anyone else', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const sam = await signup(env, 'sam');
    await push(env, sam, madeUp(4));
    const { env: watched, trips } = counting(env);

    expect(await call(watched, 'GET', '/admin/logs')).toMatchObject({
      status: 401,
      body: { error: 'Log in first' },
    });
    expect(trips.count).toBe(0);
    expect(await call(watched, 'GET', '/admin/logs', { token: sam.token })).toMatchObject({
      status: 403,
      body: { error: 'Only an admin may do that' },
    });
    await call(env, 'POST', '/logout', { token: admin.token });
    expect(await call(watched, 'GET', '/admin/logs', { token: admin.token })).toMatchObject({
      status: 401,
      body: { error: 'Your session has ended; log in again' },
    });
    expect(await call(watched, 'GET', '/admin/logs', { token: 'f'.repeat(64) })).toMatchObject({
      status: 401,
    });

    // Each refused call was one round trip, in which only the session lookup found a row.
    expect(trips.count).toBe(3);
    for (const [caller, ...guarded] of trips.batches) {
      expect(caller?.results.length).toBeLessThanOrEqual(1);
      for (const result of guarded) expect(result.results).toEqual([]);
    }
  });

  it(`pages whole users at ${ADMIN_PAGE_EVENTS} events, and serves a bigger user alone`, async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const sizes: [string, number][] = [
      ['amy', 10],
      // amy and ann add up to exactly one page.
      ['ann', ADMIN_PAGE_EVENTS - 10],
      // bob alone is more than a page, so he is a page of his own.
      ['bob', ADMIN_PAGE_EVENTS + 1],
      ['cat', 1],
      ['eve', 2],
    ];
    const logs = new Map<string, unknown[]>();
    for (const [name, size] of sizes) {
      const log = madeUp(size);
      logs.set(name, log);
      await push(env, await signup(env, name), log);
    }

    const pages = await allPages(env, admin.token);
    expect(pages.map((p) => p.users.map((u) => u.name))).toEqual([
      ['amy', 'ann'],
      ['bob'],
      ['cat', 'dani', 'eve'],
    ]);
    expect(pages.map((p) => p.next)).toEqual(['ann', 'bob', null]);
    for (const page of pages) {
      for (const [i, user] of page.users.entries()) expect(page.logs[i]).toEqual(logs.get(user.name) ?? []);
    }
    const users = await call<AdminUser[]>(env, 'GET', '/admin/users', { token: admin.token });
    expect(pages.flatMap((p) => p.users)).toEqual(users.body);

    // The admin page asks for the pages in turn, and shows every user once, in order.
    const paths: string[] = [];
    const loaded = await loadSummaries(getter(env, admin.token, paths), {
      refs: { questions: new Map(), notes: new Set(), labs: new Set(), incidents: new Set() },
      content: contentOf([]),
      now: T0,
      tz: 0,
    });
    expect(paths).toEqual(['/admin/logs', '/admin/logs?after=ann', '/admin/logs?after=bob']);
    expect(loaded.ok && loaded.rows.map((r) => r.name)).toEqual(['amy', 'ann', 'bob', 'cat', 'dani', 'eve']);
  });

  it('reads `after` as a name to start after, never as SQL', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    await signup(env, 'sam');
    const page = async (after: string) =>
      call<AdminLogs>(env, 'GET', `/admin/logs?after=${encodeURIComponent(after)}`, { token: admin.token });
    const names = async (after: string) => (await page(after)).body.users.map((u) => u.name);
    expect(await names('')).toEqual(['dani', 'sam']);
    expect(await names('dani')).toEqual(['sam']);
    expect((await page('sam')).body).toEqual({ users: [], logs: [], next: null });
    // Quotes sort before letters, so these are names before every user's, not statements.
    for (const after of ["' OR 1=1 --", "'); DROP TABLE users; --"]) {
      expect(await names(after)).toEqual(['dani', 'sam']);
    }
    expect(await names("z' OR '1'='1")).toEqual([]);
    expect(await names('')).toEqual(['dani', 'sam']);
  });

  it('keeps the CORS rules of every other endpoint', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const ok = await call(env, 'GET', '/admin/logs', { token: admin.token });
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(TEST_ORIGIN);
    expect(ok.headers.get('Cache-Control')).toBe('no-store');
    const other = await call(env, 'GET', '/admin/logs', {
      token: admin.token,
      origin: 'https://evil.example',
    });
    expect(other).toMatchObject({ status: 403, body: { error: 'This origin may not call the API' } });
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect((await call(env, 'POST', '/admin/logs', { token: admin.token })).status).toBe(404);
  });
});

describe('GET /admin/users and GET /admin/events, which pages from before /admin/logs still call', () => {
  it('answer in one round trip each, and read nothing for anyone but an admin', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const sam = await signup(env, 'sam');
    const log = madeUp(3);
    await push(env, sam, log);
    const { env: watched, trips } = counting(env);

    const users = await call<AdminUser[]>(watched, 'GET', '/admin/users', { token: admin.token });
    expect(users.body.map((u) => [u.name, u.events])).toEqual([
      ['dani', 0],
      ['sam', 3],
    ]);
    expect((await call(watched, 'GET', '/admin/events?user=sam', { token: admin.token })).body).toEqual(log);
    expect(trips.count).toBe(2);

    for (const path of ['/admin/users', '/admin/events?user=sam']) {
      expect((await call(watched, 'GET', path, { token: sam.token })).status).toBe(403);
      expect((await call(watched, 'GET', path)).status).toBe(401);
    }
    expect(trips.count).toBe(4);
    for (const [, ...guarded] of trips.batches.slice(2)) {
      for (const result of guarded) expect(result.results).toEqual([]);
    }
  });
});

describe('loadSummaries', () => {
  const DAY1 = '2026-12-10';
  const DAY2 = '2026-12-11';
  const NOW = new Date(at(DAY2, 20));
  const CONCEPTS = ['oven', 'flour', 'yeast'];
  const CONTENT = contentOf(
    CONCEPTS.map((id) => ({ id, module: 1, tasks: ['1.1'] })),
    new Map(CONCEPTS.map((id) => [`q-${id}-1`, 1])),
  );
  const REFS: ContentRefs = {
    questions: new Map(CONCEPTS.map((id) => [`q-${id}-1`, 1])),
    notes: new Set(['m01/bakery-ovens', 'm01/bakery-flour']),
    labs: new Set(['lab-m01-dough']),
    incidents: new Set(),
  };
  const CTX = { refs: REFS, content: CONTENT, now: NOW, tz: 0 };

  it('gives the admin page the same figures it got from one request per user', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const sam = await signup(env, 'sam');
    const kim = await signup(env, 'kim');
    const samLog = timelineOf([
      [at(DAY1, 9), { t: 'lesson.done', note: 'm01/bakery-ovens' }],
      [at(DAY1, 10), answerOf({ concept: 'oven', mode: 'check', correct: true, sure: true })],
      [at(DAY1, 11), labDoneOf('lab-m01-dough')],
      [at(DAY2, 9), { t: 'lesson.done', note: 'm01/bakery-flour' }],
      [at(DAY2, 9, 5), answerOf({ concept: 'flour', mode: 'quiz', correct: false, sure: false })],
    ]);
    await push(env, sam, samLog);
    // An event the schema does not know is stored, and left out of the replay on both paths.
    await push(env, kim, [
      ...timelineOf([
        [at(DAY2, 8), answerOf({ concept: 'yeast', mode: 'check', correct: true, sure: true })],
      ]),
      { id: '01KCQ00000000000000000ZZZZ', at: at(DAY2, 8, 30), t: 'no.such.event' },
    ]);

    // The old way: the users, then each user's log in turn (src/app/screens/Admin.tsx before /admin/logs).
    const users = await call<AdminUser[]>(env, 'GET', '/admin/users', { token: admin.token });
    const before: UserSummary[] = [];
    for (const user of users.body) {
      const log = await call<unknown[]>(env, 'GET', `/admin/events?user=${user.name}`, {
        token: admin.token,
      });
      const events: StudyEvent[] = [];
      for (const raw of log.body) {
        const parsed = StudyEvent.safeParse(raw);
        if (parsed.success) events.push(parsed.data);
      }
      before.push(summarize(user, events, CTX));
    }

    const paths: string[] = [];
    const loaded = await loadSummaries(getter(env, admin.token, paths), CTX);
    expect(paths).toEqual(['/admin/logs']);
    if (!loaded.ok) throw new Error(loaded.error);
    const after = loaded.rows;
    expect(after).toEqual(before);
    expect(after.map((r) => r.name)).toEqual(['dani', 'kim', 'sam']);
    expect(after.find((r) => r.name === 'sam')).toMatchObject({ lessonsRead: 2, answers: 2, labsDone: 1 });
    expect(after.find((r) => r.name === 'kim')).toMatchObject({ answers: 1 });
  });

  it('stops at an answer that is not OK and hands it back', async () => {
    const env = memoryEnv();
    const sam = await signup(env, 'sam');
    const loaded = await loadSummaries(getter(env, sam.token), CTX);
    expect(loaded).toMatchObject({ ok: false, status: 403, error: 'Only an admin may do that' });
  });
});
