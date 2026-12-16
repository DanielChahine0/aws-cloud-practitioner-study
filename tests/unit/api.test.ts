import { describe, expect, it, vi } from 'vitest';
import { handle } from '../../api/src/index.ts';
import {
  type EpochReply,
  LOCK_MINUTES,
  MAX_FAILURES,
  PULL_LIMIT,
  type SessionReply,
  type SyncReply,
} from '../../api/src/protocol.ts';
import { memoryEnv, TEST_ORIGIN } from '../fixtures/d1.ts';

type Env = ReturnType<typeof memoryEnv>;
const T0 = new Date('2026-12-15T10:00:00Z');

async function call(
  env: Env,
  method: string,
  path: string,
  options: { body?: unknown; token?: string; now?: Date; origin?: string | null } = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const headers: Record<string, string> = {};
  const origin = options.origin === undefined ? TEST_ORIGIN : options.origin;
  if (origin !== null) headers.Origin = origin;
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const res = await handle(new Request(`https://api.test${path}`, init), env, options.now ?? T0);
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text), headers: res.headers };
}

async function signup(env: Env, username: string, pin = '1234'): Promise<SessionReply> {
  const res = await call(env, 'POST', '/signup', { body: { username, pin } });
  expect(res.status).toBe(201);
  return res.body as SessionReply;
}

let n = 0;
/** A made-up event with a fresh ULID; only its id and time matter to the server. */
function event(at = '2026-12-15T10:00:00.000Z'): { id: string; at: string; t: string } {
  n += 1;
  return { id: `01KCP${String(n).padStart(21, '0')}`, at, t: 'lesson.done' };
}

const sync = (
  env: Env,
  token: string,
  body: Partial<{ epoch: number; after: number; events: unknown[]; kv: unknown }>,
) => call(env, 'POST', '/sync', { token, body: { epoch: 0, after: 0, events: [], kv: {}, ...body } });

describe('signup and login', () => {
  it('creates an account with a lowercased username and answers with a token', async () => {
    const env = memoryEnv();
    const session = await signup(env, '  Sam_1 ');
    expect(session.user).toBe('sam_1');
    expect(session.token).toMatch(/^[0-9a-f]{64}$/);
    expect(session).toMatchObject({ admin: false, epoch: 0 });
    expect((await signup(env, 'dani')).admin).toBe(true);
  });

  it('refuses a taken username, a bad username and a PIN that is not 4 digits', async () => {
    const env = memoryEnv();
    await signup(env, 'sam');
    expect(await call(env, 'POST', '/signup', { body: { username: 'SAM', pin: '9999' } })).toMatchObject({
      status: 409,
      body: { error: 'That username is taken' },
    });
    for (const username of ['ab', 'a'.repeat(21), '-sam', 'sam smith', 'sam!']) {
      expect((await call(env, 'POST', '/signup', { body: { username, pin: '1234' } })).status).toBe(400);
    }
    for (const pin of ['123', '12345', 'abcd', 1234]) {
      expect((await call(env, 'POST', '/signup', { body: { username: 'kim', pin } })).status).toBe(400);
    }
  });

  it('logs in with the right PIN only, with one line for a wrong PIN and an unknown user', async () => {
    const env = memoryEnv();
    await signup(env, 'sam', '4321');
    const ok = await call(env, 'POST', '/login', { body: { username: 'Sam', pin: '4321' } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ user: 'sam', admin: false, epoch: 0 });
    const wrong = await call(env, 'POST', '/login', { body: { username: 'sam', pin: '0000' } });
    const unknown = await call(env, 'POST', '/login', { body: { username: 'nobody', pin: '0000' } });
    expect(wrong).toMatchObject({ status: 401, body: { error: 'Wrong username or PIN' } });
    expect(unknown).toMatchObject({ status: 401, body: { error: 'Wrong username or PIN' } });
  });

  it(`locks a username for ${LOCK_MINUTES} minutes after ${MAX_FAILURES} wrong PINs in a row`, async () => {
    const env = memoryEnv();
    await signup(env, 'sam', '4321');
    const attempt = (pin: string, minutes: number) =>
      call(env, 'POST', '/login', {
        body: { username: 'sam', pin },
        now: new Date(T0.getTime() + minutes * 60_000),
      });
    for (let i = 1; i < MAX_FAILURES; i++) expect((await attempt('0000', 0)).status).toBe(401);
    expect(await attempt('0000', 0)).toMatchObject({
      status: 429,
      body: { error: `Too many wrong PINs. Try again in ${LOCK_MINUTES} minutes.` },
    });
    // Even the right PIN waits out the lock.
    expect(await attempt('4321', 14)).toMatchObject({
      status: 429,
      body: { error: 'Too many wrong PINs. Try again in 1 minute.' },
    });
    expect((await attempt('4321', LOCK_MINUTES)).status).toBe(200);
    // A right PIN clears the count, so the next run of wrong PINs starts again from zero.
    for (let i = 1; i < MAX_FAILURES; i++) expect((await attempt('0000', 20)).status).toBe(401);
    expect((await attempt('4321', 20)).status).toBe(200);
    expect((await attempt('0000', 20)).status).toBe(401);
  });

  it('ends a session at logout', async () => {
    const env = memoryEnv();
    const { token } = await signup(env, 'sam');
    expect((await sync(env, token, {})).status).toBe(200);
    expect((await call(env, 'POST', '/logout', { token })).status).toBe(200);
    expect(await sync(env, token, {})).toMatchObject({
      status: 401,
      body: { error: 'Your session has ended; log in again' },
    });
  });
});

describe('sync', () => {
  it('needs a valid token', async () => {
    const env = memoryEnv();
    expect((await call(env, 'POST', '/sync', { body: {} })).status).toBe(401);
    expect((await sync(env, 'f'.repeat(64), {})).status).toBe(401);
  });

  it('stores pushed events once, leaves them out of the pusher reply and hands them to another device', async () => {
    const env = memoryEnv();
    const { token } = await signup(env, 'sam');
    const { token: other } = await call(env, 'POST', '/login', {
      body: { username: 'sam', pin: '1234' },
    }).then((r) => r.body as SessionReply);
    const events = [event(), event()];
    const pushed = await sync(env, token, { events });
    expect(pushed.status).toBe(200);
    const mine = pushed.body as SyncReply;
    expect(mine).toMatchObject({ events: [], kv: {}, more: false, count: 2 });

    const pulled = (await sync(env, other, {})).body as SyncReply;
    expect(pulled.events).toEqual(events);
    expect(pulled.count).toBe(2);
    expect(pulled.cursor).toBe(mine.cursor);

    // Pushing the same events again stores nothing new.
    const again = (await sync(env, other, { after: pulled.cursor, events })).body as SyncReply;
    expect(again).toMatchObject({ events: [], count: 2 });
    // Nothing is new after the cursor.
    expect(((await sync(env, token, { after: mine.cursor })).body as SyncReply).events).toEqual([]);
  });

  it('keeps the newer kv record by updatedAt', async () => {
    const env = memoryEnv();
    const { token } = await signup(env, 'sam');
    const newer = { value: { plan: 'free' }, updatedAt: '2026-12-15T10:00:00.000Z' };
    const older = { value: { plan: 'paid' }, updatedAt: '2026-12-14T10:00:00.000Z' };
    await sync(env, token, { kv: { plan: newer, examAsk: { value: null, updatedAt: newer.updatedAt } } });
    await sync(env, token, { kv: { plan: older } });
    const all = (await sync(env, token, {})).body as SyncReply;
    expect(all.kv).toEqual({ plan: newer, examAsk: { value: null, updatedAt: newer.updatedAt } });
    const newest = { value: 'm03/aws-lambda', updatedAt: '2026-12-16T10:00:00.000Z' };
    await sync(env, token, { kv: { plan: { ...newest } } });
    expect(((await sync(env, token, { after: all.cursor })).body as SyncReply).kv).toEqual({ plan: newest });
  });

  it(`pages a pull at ${PULL_LIMIT} rows`, async () => {
    const env = memoryEnv();
    const { token } = await signup(env, 'sam');
    const events = Array.from({ length: PULL_LIMIT + 20 }, () => event());
    for (let i = 0; i < events.length; i += 500) await sync(env, token, { events: events.slice(i, i + 500) });
    const first = (await sync(env, token, {})).body as SyncReply;
    expect(first).toMatchObject({ more: true, count: events.length });
    expect(first.events).toHaveLength(PULL_LIMIT);
    const rest = (await sync(env, token, { after: first.cursor })).body as SyncReply;
    expect(rest.more).toBe(false);
    expect([...first.events, ...rest.events]).toEqual(events);
  });

  it('refuses a malformed push', async () => {
    const env = memoryEnv();
    const { token } = await signup(env, 'sam');
    expect((await sync(env, token, { events: [{ id: 'nope', at: 'x' }] })).status).toBe(400);
    expect((await sync(env, token, { after: -1 })).status).toBe(400);
    expect((await sync(env, token, { kv: { 'bad key': { value: 1, updatedAt: 'x' } } })).status).toBe(400);
    expect((await sync(env, token, { events: Array.from({ length: 501 }, () => event()) })).status).toBe(400);
  });

  it('resets an account to a new epoch, and turns away a push from the old one', async () => {
    const env = memoryEnv();
    const { token } = await signup(env, 'sam');
    await sync(env, token, { events: [event()], kv: { plan: { value: 1, updatedAt: T0.toISOString() } } });
    expect(await call(env, 'POST', '/reset', { token })).toMatchObject({ status: 200, body: { epoch: 1 } });
    const stale = await sync(env, token, { events: [event()] });
    expect(stale.status).toBe(409);
    expect((stale.body as EpochReply).epoch).toBe(1);
    expect((await sync(env, token, { epoch: 1 })).body).toMatchObject({ events: [], kv: {}, count: 0 });
    const login = await call(env, 'POST', '/login', { body: { username: 'sam', pin: '1234' } });
    expect((login.body as SessionReply).epoch).toBe(1);
  });
});

describe('admin', () => {
  it('lists every account and serves one user log, to an admin only', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const sam = await signup(env, 'sam');
    const events = [event('2026-12-15T09:00:00.000Z'), event('2026-12-15T09:05:00.000Z')];
    await sync(env, sam.token, { events, kv: { plan: { value: 1, updatedAt: T0.toISOString() } } });

    expect((await call(env, 'GET', '/admin/users', { token: sam.token })).status).toBe(403);
    expect((await call(env, 'GET', '/admin/users')).status).toBe(401);
    const users = await call(env, 'GET', '/admin/users', { token: admin.token });
    expect(users.body).toEqual([
      { name: 'dani', createdAt: T0.toISOString(), lastSeen: null, events: 0 },
      { name: 'sam', createdAt: T0.toISOString(), lastSeen: T0.toISOString(), events: 2 },
    ]);
    expect((await call(env, 'GET', '/admin/events?user=sam', { token: admin.token })).body).toEqual(events);
    expect((await call(env, 'GET', '/admin/events?user=nobody', { token: admin.token })).body).toEqual([]);
  });

  it('lets an admin set a forgotten PIN, which also lifts a lock', async () => {
    const env = memoryEnv();
    const admin = await signup(env, 'dani');
    const sam = await signup(env, 'sam', '1111');
    for (let i = 0; i < MAX_FAILURES; i++) {
      await call(env, 'POST', '/login', { body: { username: 'sam', pin: '0000' } });
    }
    const set = (token: string, username: string) =>
      call(env, 'POST', '/admin/pin', { token, body: { username, pin: '2222' } });
    expect((await set(sam.token, 'sam')).status).toBe(403);
    expect((await set(admin.token, 'nobody')).status).toBe(404);
    expect((await set(admin.token, 'sam')).status).toBe(200);
    expect((await call(env, 'POST', '/login', { body: { username: 'sam', pin: '1111' } })).status).toBe(401);
    expect((await call(env, 'POST', '/login', { body: { username: 'sam', pin: '2222' } })).status).toBe(200);
  });
});

describe('the edge', () => {
  it('answers a preflight from an allowed origin and turns away any other origin', async () => {
    const env = memoryEnv();
    const preflight = await call(env, 'OPTIONS', '/sync');
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(TEST_ORIGIN);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe('Authorization, Content-Type');
    expect((await call(env, 'OPTIONS', '/sync', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(env, 'POST', '/login', { origin: 'https://evil.example', body: {} })).status).toBe(
      403,
    );
  });

  it('answers 404 for an unknown endpoint and 400 for a body that is not JSON', async () => {
    const env = memoryEnv();
    expect((await call(env, 'GET', '/nope')).status).toBe(404);
    const res = await handle(
      new Request('https://api.test/login', { method: 'POST', body: '{', headers: { Origin: TEST_ORIGIN } }),
      env,
      T0,
    );
    expect(res.status).toBe(400);
  });

  it('answers a plain 500 when the database fails, and logs the cause for wrangler tail', async () => {
    const broken = new Error('D1_ERROR: no such table: users');
    const env = {
      ...memoryEnv(),
      DB: {
        prepare: () => {
          throw broken;
        },
        batch: () => Promise.reject(broken),
      },
    } as unknown as Env;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await call(env, 'POST', '/signup', { body: { username: 'sam', pin: '1234' } });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'The server failed; try again later' });
      expect(log).toHaveBeenCalledWith('POST /signup failed:', broken);
    } finally {
      log.mockRestore();
    }
  });
});
