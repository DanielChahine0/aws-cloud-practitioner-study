/**
 * The first pull after a login (spec 8.5): the app waits for it (App.tsx), so a first pull that fails, or that the
 * server never answers, is tried again on the retry's doubling wait even with nothing to send, and `startSync` settles
 * only once a sync has succeeded. Once one has, a pull with nothing to send waits for the regular pull again. The API
 * is the real handler over an in-memory database, and the timers are Vitest's, so nothing waits in real time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../api/src/index.ts';
import type { SessionReply } from '../../api/src/protocol.ts';
import { API_TIMEOUT_MS } from '../../src/app/api.ts';
import { memoryEnv } from '../fixtures/d1.ts';

type Sync = typeof import('../../src/app/sync.ts');

/** How the fake network answers: through the real API, not at all at once, or never. */
type Answer = 'api' | 'unreachable' | 'hang';

let env: ReturnType<typeof memoryEnv>;
let sync: Sync;
let page: EventTarget & { visibilityState: DocumentVisibilityState };
let answer: Answer;
/** /sync requests sent, and those waiting on a server that never answers. */
let sent: number;
let hanging: number;

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (n) => [...items.keys()][n] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = String(input);
  if (new URL(url).pathname === '/sync') sent += 1;
  if (answer === 'unreachable') return Promise.reject(new TypeError('Failed to fetch'));
  if (answer === 'hang') {
    hanging += 1;
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        hanging -= 1;
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
    });
  }
  return handle(new Request(url, { ...init, keepalive: false }), env, new Date());
}

/** Lets the sync run until it is idle, failed, or waiting on a server that never answers. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 200; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (sync.syncStatus.value.phase !== 'syncing' || hanging > 0) return;
  }
  throw new Error('the sync never settled');
}

/** Moves the clock by `ms`, lets what that started finish, and returns how many /sync requests went meanwhile. */
async function sendsWithin(ms: number): Promise<number> {
  const before = sent;
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
  return sent - before;
}

/** True once `promise` has settled, after the work queued so far. */
async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  void promise.then(mark, mark);
  await flush();
  return settled;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  env = memoryEnv();
  const signup = await handle(
    new Request('https://api.test/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sam', pin: '1234' }),
    }),
    env,
    new Date(),
  );
  const account = (await signup.json()) as SessionReply;
  const local = memoryStorage();
  // Just logged in: a session, and no sync of this account yet in this browser.
  local.setItem('ccp-session', JSON.stringify({ user: account.user, token: account.token, admin: false }));
  // A page in the background, so the regular pull stays out of the sequence.
  page = Object.assign(new EventTarget(), { visibilityState: 'hidden' as DocumentVisibilityState });
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', page);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('fetch', fakeFetch);
  answer = 'api';
  sent = 0;
  hanging = 0;
  vi.resetModules();
  sync = await import('../../src/app/sync.ts');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the first pull after a login is tried until it lands (spec 8.5)', () => {
  it('tries a first pull that cannot reach the server again after 5, 10, 20 s, with nothing to send', async () => {
    answer = 'unreachable';
    const synced = sync.startSync();
    expect(await hasSettled(synced)).toBe(false);
    expect(sent).toBe(1);
    expect(sync.pendingChanges()).toBe(0);
    expect(sync.syncStatus.value.phase).toBe('offline');
    for (const seconds of [5, 10]) {
      expect(await sendsWithin(seconds * 1000 - 1)).toBe(0);
      expect(await sendsWithin(1)).toBe(1);
    }
    expect(await hasSettled(synced)).toBe(false);
    answer = 'api';
    expect(await sendsWithin(20_000)).toBe(1);
    expect(await hasSettled(synced)).toBe(true);
    expect(sync.syncStatus.value.phase).toBe('idle');
  });

  it('counts a first pull the server never answers as unreachable at the time limit, then tries it again', async () => {
    answer = 'hang';
    const synced = sync.startSync();
    await flush();
    expect(sent).toBe(1);
    expect(await sendsWithin(API_TIMEOUT_MS - 1)).toBe(0);
    expect(sync.syncStatus.value.phase).toBe('syncing');
    expect(await sendsWithin(1)).toBe(0);
    expect(sync.syncStatus.value.phase).toBe('offline');
    expect(hanging).toBe(0);
    answer = 'api';
    expect(await sendsWithin(sync.RETRY_MS)).toBe(1);
    expect(await hasSettled(synced)).toBe(true);
  });

  it('settles at once on a sync started by hand, without waiting for the retry', async () => {
    answer = 'unreachable';
    const synced = sync.startSync();
    await flush();
    answer = 'api';
    void sync.syncNow();
    expect(await hasSettled(synced)).toBe(true);
    expect(sent).toBe(2);
    // The retry that the failure armed was the sync by hand, so none follows.
    expect(await sendsWithin(sync.RETRY_MS)).toBe(0);
  });

  it('once a sync has landed, leaves a failed pull with nothing to send to the regular pull', async () => {
    await sync.startSync();
    expect(sent).toBe(1);
    answer = 'unreachable';
    await sync.syncNow();
    expect(sent).toBe(2);
    expect(await sendsWithin(4 * sync.RETRY_MS)).toBe(0);
  });
});
