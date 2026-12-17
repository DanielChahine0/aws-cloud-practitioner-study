/**
 * The accounts API's D1 round trips (spec 8.5): each costs about 30 ms (55 ms for a write) from a Worker that is not
 * next to the database, while its SQL takes under 1 ms, so these tests pin how many each endpoint makes. They also pin
 * what makes that safe: the statements batched with the session check, which run before the Worker knows whether the
 * session is live, touch nothing for a caller who may not run them.
 */
import { describe, expect, it } from 'vitest';
import type { D1Database, D1PreparedStatement, D1Result } from '../../api/src/d1.ts';
import { type Env, handle } from '../../api/src/index.ts';
import {
  type EpochReply,
  MAX_FAILURES,
  PULL_LIMIT,
  type SessionReply,
  type SyncReply,
} from '../../api/src/protocol.ts';
import { memoryEnv, TEST_ORIGIN } from '../fixtures/d1.ts';

const T0 = new Date('2026-12-15T10:00:00Z');
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

interface Api {
  env: Env;
  /** The database without the counting, for the tests' own reads. */
  db: D1Database;
  /** The SQL of each D1 round trip so far: each `first`, `all`, `run` or `batch` is one. */
  log: string[][];
  /** Runs before each round trip with its SQL, so a test can change the database between two trips of a request. */
  onTrip: ((sql: readonly string[]) => Promise<void>) | null;
}

interface Counted extends D1PreparedStatement {
  readonly raw: D1PreparedStatement;
  readonly sql: string;
}

/** The API over a fresh in-memory database whose round trips are logged. */
function countedApi(): Api {
  const env = memoryEnv();
  const db = env.DB;
  const api: Api = { env, db, log: [], onTrip: null };
  const trip = async (sql: string[]): Promise<void> => {
    await api.onTrip?.(sql);
    api.log.push(sql);
  };
  const wrap = (raw: D1PreparedStatement, sql: string): Counted => ({
    raw,
    sql,
    bind: (...values: unknown[]) => wrap(raw.bind(...values), sql),
    async first<T>(): Promise<T | null> {
      await trip([sql]);
      return raw.first<T>();
    },
    async all<T>(): Promise<D1Result<T>> {
      await trip([sql]);
      return raw.all<T>();
    },
    async run(): Promise<D1Result<unknown>> {
      await trip([sql]);
      return raw.run();
    },
  });
  api.env = {
    ...env,
    DB: {
      prepare: (sql) => wrap(db.prepare(sql), sql),
      async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        const counted = statements as Counted[];
        await trip(counted.map((s) => s.sql));
        return db.batch<T>(counted.map((s) => s.raw));
      },
    },
  };
  return api;
}

interface Reply {
  status: number;
  body: unknown;
}

async function call(
  api: Api,
  method: string,
  path: string,
  options: { body?: unknown; rawBody?: string; token?: string; now?: Date } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { Origin: TEST_ORIGIN };
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  if (options.rawBody !== undefined) init.body = options.rawBody;
  const res = await handle(new Request(`https://api.test${path}`, init), api.env, options.now ?? T0);
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}

/** The reply to `run`'s request, how many round trips it made and the SQL of each. */
async function timed(
  api: Api,
  run: () => Promise<Reply>,
): Promise<Reply & { trips: number; sql: string[][] }> {
  const before = api.log.length;
  const reply = await run();
  return { ...reply, trips: api.log.length - before, sql: api.log.slice(before) };
}

/** True when a round trip only reads: every statement in it is a plain SELECT. */
const readsOnly = (trip: readonly string[] | undefined): boolean =>
  trip?.every((sql) => /^\s*SELECT\b/.test(sql)) === true;

const signup = async (api: Api, username: string, pin = '1234'): Promise<SessionReply> =>
  (await call(api, 'POST', '/signup', { body: { username, pin } })).body as SessionReply;
const login = (api: Api, username: string, pin: string, now = T0): Promise<Reply> =>
  call(api, 'POST', '/login', { body: { username, pin }, now });
const sync = (
  api: Api,
  token: string,
  body: Partial<{ epoch: number; after: number; events: unknown[]; kv: unknown }>,
  now = T0,
): Promise<Reply> =>
  call(api, 'POST', '/sync', { token, now, body: { epoch: 0, after: 0, events: [], kv: {}, ...body } });

let n = 0;
/** A made-up event with a fresh ULID; only its id and time matter to the server. */
function event(): { id: string; at: string; t: string } {
  n += 1;
  return { id: `01KCQ${String(n).padStart(21, '0')}`, at: T0.toISOString(), t: 'lesson.done' };
}

async function rowsOf(api: Api, sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> {
  return (
    await api.db
      .prepare(sql)
      .bind(...values)
      .all<Record<string, unknown>>()
  ).results;
}

const sessionCount = async (api: Api): Promise<number> =>
  (await rowsOf(api, 'SELECT count(*) AS n FROM sessions'))[0]?.n as number;

describe('D1 round trips per request', () => {
  it('signs up, resets and logs out in one round trip each', async () => {
    const api = countedApi();
    const up = await timed(api, () =>
      call(api, 'POST', '/signup', { body: { username: 'sam', pin: '1234' } }),
    );
    expect(up).toMatchObject({ status: 201, trips: 1 });
    const taken = await timed(api, () =>
      call(api, 'POST', '/signup', { body: { username: 'sam', pin: '1111' } }),
    );
    expect(taken).toMatchObject({ status: 409, trips: 1 });
    const { token } = up.body as SessionReply;
    expect(await timed(api, () => call(api, 'POST', '/reset', { token }))).toMatchObject({
      status: 200,
      trips: 1,
    });
    expect(await timed(api, () => call(api, 'POST', '/logout', { token }))).toMatchObject({
      status: 200,
      trips: 1,
    });
  });

  it('syncs in one round trip, whether it pulls, pushes or is turned away', async () => {
    const api = countedApi();
    const sam = await signup(api, 'sam');
    const other = (await login(api, 'sam', '1234')).body as SessionReply;
    const kv = { plan: { value: 1, updatedAt: T0.toISOString() } };
    expect(await timed(api, () => sync(api, sam.token, {}))).toMatchObject({ status: 200, trips: 1 });
    const pushed = await timed(api, () => sync(api, sam.token, { events: [event(), event()], kv }));
    expect(pushed).toMatchObject({ status: 200, trips: 1, body: { count: 2 } });
    const pulled = await timed(api, () => sync(api, other.token, { events: [event()] }));
    expect(pulled).toMatchObject({ status: 200, trips: 1, body: { count: 3, kv } });
    expect((pulled.body as SyncReply).events).toHaveLength(2);

    expect(await timed(api, () => call(api, 'POST', '/reset', { token: sam.token }))).toMatchObject({
      trips: 1,
    });
    expect(await timed(api, () => sync(api, other.token, { events: [event()] }))).toMatchObject({
      status: 409,
      trips: 1,
      body: { epoch: 1 },
    });
    expect(await timed(api, () => sync(api, 'f'.repeat(64), {}))).toMatchObject({ status: 401, trips: 1 });
    expect(await timed(api, () => call(api, 'POST', '/sync', { body: {} }))).toMatchObject({
      status: 401,
      trips: 0,
    });
  });

  it('logs in with two round trips: a read for the PIN check, then its outcome', async () => {
    const api = countedApi();
    await signup(api, 'sam', '4321');
    const cases: [pin: string, status: number, trips: number][] = [
      ['4321', 200, 2],
      ['0000', 401, 2],
      ['4321', 200, 2],
      ...Array.from({ length: MAX_FAILURES - 1 }, (): [string, number, number] => ['0000', 401, 2]),
      ['0000', 429, 2],
      ['4321', 429, 1],
    ];
    for (const [pin, status, trips] of cases) {
      const reply = await timed(api, () => login(api, 'sam', pin));
      expect(reply).toMatchObject({ status, trips });
      // Nothing is written, no session above all, before the PIN checks out.
      expect(readsOnly(reply.sql[0])).toBe(true);
    }
    const unknown = await timed(api, () => login(api, 'nobody', '4321'));
    expect(unknown).toMatchObject({ status: 401, trips: 1 });
    expect(readsOnly(unknown.sql[0])).toBe(true);
  });

  it('sets a PIN in one round trip, and checks the session apart only for a malformed body', async () => {
    const api = countedApi();
    const admin = await signup(api, 'dani');
    const sam = await signup(api, 'sam');
    const setPin = (token: string, body: unknown) => call(api, 'POST', '/admin/pin', { token, body });
    expect(await timed(api, () => setPin(admin.token, { username: 'sam', pin: '2222' }))).toMatchObject({
      status: 200,
      trips: 1,
    });
    expect(await timed(api, () => setPin(sam.token, { username: 'sam', pin: '2222' }))).toMatchObject({
      status: 403,
      trips: 1,
    });
    expect(await timed(api, () => setPin(sam.token, { username: 'sam' }))).toMatchObject({
      status: 403,
      trips: 1,
    });
    expect(await timed(api, () => setPin(admin.token, { username: 'sam' }))).toMatchObject({
      status: 400,
      trips: 1,
    });
    expect(await timed(api, () => sync(api, sam.token, { after: -1 }))).toMatchObject({
      status: 400,
      trips: 1,
    });
  });
});

describe('the statements batched with the session check', () => {
  it('store nothing for an ended session or an account reset on another device', async () => {
    const api = countedApi();
    const sam = await signup(api, 'sam');
    const other = (await login(api, 'sam', '1234')).body as SessionReply;
    expect((await sync(api, sam.token, { events: [event()] }, at(1))).status).toBe(200);
    await call(api, 'POST', '/logout', { token: other.token });
    const ended = await sync(api, other.token, {
      events: [event()],
      kv: { plan: { value: 1, updatedAt: 'x' } },
    });
    expect(ended).toMatchObject({ status: 401, body: { error: 'Your session has ended; log in again' } });
    expect(await rowsOf(api, 'SELECT count(*) AS n FROM items')).toEqual([{ n: 1 }]);

    const third = (await login(api, 'sam', '1234')).body as SessionReply;
    expect((await call(api, 'POST', '/reset', { token: sam.token })).body).toEqual({ epoch: 1 });
    const stale = await sync(api, third.token, { epoch: 0, events: [event()] }, at(2));
    expect(stale.status).toBe(409);
    expect((stale.body as EpochReply).epoch).toBe(1);
    expect(await rowsOf(api, 'SELECT count(*) AS n FROM items')).toEqual([{ n: 0 }]);
    expect(await rowsOf(api, 'SELECT events, last_seen FROM users')).toEqual([
      { events: 0, last_seen: at(1).toISOString() },
    ]);
  });

  it('answer an ended session before a malformed body, and a non-admin before a malformed PIN', async () => {
    const api = countedApi();
    await signup(api, 'dani');
    const sam = await signup(api, 'sam');
    expect(await call(api, 'POST', '/sync', { token: 'f'.repeat(64), rawBody: '{' })).toMatchObject({
      status: 401,
    });
    expect(
      await call(api, 'POST', '/admin/pin', { token: sam.token, body: { username: 'x' } }),
    ).toMatchObject({
      status: 403,
      body: { error: 'Only an admin may do that' },
    });
  });

  it('open no session for a taken username, an unknown user, a wrong PIN or a locked username', async () => {
    const api = countedApi();
    await signup(api, 'sam', '4321');
    expect(await sessionCount(api)).toBe(1);
    expect((await call(api, 'POST', '/signup', { body: { username: 'sam', pin: '1111' } })).status).toBe(409);
    expect((await login(api, 'nobody', '4321')).status).toBe(401);
    for (let i = 0; i < MAX_FAILURES; i++) await login(api, 'sam', '0000');
    expect((await login(api, 'sam', '4321', at(1))).status).toBe(429);
    expect(await sessionCount(api)).toBe(1);
    expect((await login(api, 'sam', '4321', at(15))).status).toBe(200);
    expect(await sessionCount(api)).toBe(2);
  });

  it('count every wrong PIN of a burst sent at once', async () => {
    const api = countedApi();
    await signup(api, 'sam', '4321');
    const burst = await Promise.all(Array.from({ length: MAX_FAILURES }, () => login(api, 'sam', '0000')));
    expect(burst.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      ...Array(MAX_FAILURES - 1).fill(401),
      429,
    ]);
    expect((await login(api, 'sam', '4321')).status).toBe(429);
  });

  it('refuse a right PIN when wrong ones locked the username after it was read', async () => {
    const api = countedApi();
    await signup(api, 'sam', '4321');
    api.onTrip = async (sql) => {
      if (!sql.some((s) => s.includes('INSERT INTO sessions'))) return;
      api.onTrip = null;
      await api.db
        .prepare("UPDATE users SET locked_until = ?1 WHERE name = 'sam'")
        .bind(at(15).toISOString())
        .run();
    };
    expect(await login(api, 'sam', '4321')).toMatchObject({
      status: 429,
      body: { error: 'Too many wrong PINs. Try again in 15 minutes.' },
    });
    expect(await sessionCount(api)).toBe(1);
  });

  it('change no PIN for a caller who is not an admin', async () => {
    const api = countedApi();
    await signup(api, 'dani', '1234');
    const sam = await signup(api, 'sam');
    const set = await call(api, 'POST', '/admin/pin', {
      token: sam.token,
      body: { username: 'dani', pin: '9999' },
    });
    expect(set.status).toBe(403);
    expect((await login(api, 'dani', '9999')).status).toBe(401);
    expect((await login(api, 'dani', '1234')).status).toBe(200);
  });

  it('leave out of the reply the kv records that its own push replaces', async () => {
    const api = countedApi();
    const sam = await signup(api, 'sam');
    const other = (await login(api, 'sam', '1234')).body as SessionReply;
    const older = { value: 'free', updatedAt: '2026-12-14T10:00:00.000Z' };
    const newer = { value: 'paid', updatedAt: '2026-12-15T10:00:00.000Z' };
    const first = (await sync(api, sam.token, { kv: { plan: older }, events: [event()] })).body as SyncReply;
    const mine = (await sync(api, other.token, { kv: { plan: newer } })).body as SyncReply;
    expect(mine.kv).toEqual({});
    expect(mine.events).toHaveLength(1);
    expect(mine.count).toBe(1);
    const back = (await sync(api, sam.token, { after: first.cursor })).body as SyncReply;
    expect(back).toMatchObject({ events: [], kv: { plan: newer }, cursor: mine.cursor, more: false });
  });
});

describe('the first pull of a new device', () => {
  it('brings back a heavy log, several thousand events, in one response', async () => {
    const api = countedApi();
    const sam = await signup(api, 'sam');
    const events = Array.from({ length: 3600 }, () => event());
    for (let i = 0; i < events.length; i += 500)
      await sync(api, sam.token, { events: events.slice(i, i + 500) });
    expect(PULL_LIMIT).toBeGreaterThan(events.length);
    const other = (await login(api, 'sam', '1234')).body as SessionReply;
    const pull = await timed(api, () => sync(api, other.token, {}));
    expect(pull).toMatchObject({ status: 200, trips: 1, body: { more: false, count: events.length } });
    expect((pull.body as SyncReply).events).toEqual(events);
  });
});
