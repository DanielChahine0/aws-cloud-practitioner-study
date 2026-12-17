/**
 * When the sync sends (spec 8.5): each change as soon as it is saved, what one task writes as one request, never two
 * requests in flight, drafts with the next send, and one retry with a doubling wait after a failure. The API is the
 * real handler over an in-memory database (tests/fixtures/d1.ts), the browser globals the sync reads are stubbed, and
 * the timers are Vitest's, so no test waits in real time and a send that needs a timer to fire cannot sneak in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../api/src/index.ts';
import type { SessionReply } from '../../api/src/protocol.ts';
import type { Mode, NewEvent } from '../../schemas/events.ts';
import { ADR_KEY_PREFIX, KV_KEYS } from '../../src/store/kv.ts';
import { memoryEnv } from '../fixtures/d1.ts';
import { SID } from '../fixtures/events.ts';

type Sync = typeof import('../../src/app/sync.ts');
type Progress = typeof import('../../src/app/progress.ts');

/** The body of a POST /sync, as the server reads it. */
interface SyncBody {
  after: number;
  events: { id: string; t: string }[];
  kv: Record<string, { value: unknown; updatedAt: string }>;
}

/** How the fake network answers a request: through the real API, with an error status, or not at all. */
type Answer = 'api' | 'error' | 'unreachable';

let env: ReturnType<typeof memoryEnv>;
let user: string;
let sync: Sync;
let progress: Progress;
/** The test's stand-ins for the page, the browser and the network. */
let page: EventTarget & { visibilityState: DocumentVisibilityState };
let browser: { onLine: boolean };
let answer: Answer;
/** True: each request waits in `held` until `release()`, so a test can act while a send is in flight. */
let hold: boolean;
let held: (() => void)[];
/** Every /sync request's body, in the order sent; the most /sync requests ever in flight at once. */
let sent: SyncBody[];
let inFlight: number;
let peak: number;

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

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = String(input);
  const isSync = new URL(url).pathname === '/sync';
  if (isSync) sent.push(JSON.parse(String(init.body)) as SyncBody);
  inFlight += 1;
  peak = Math.max(peak, inFlight);
  try {
    if (hold) await new Promise<void>((resolve) => held.push(resolve));
    if (answer === 'unreachable') throw new TypeError('Failed to fetch');
    if (answer === 'error')
      return Response.json({ error: 'The server is having a bad day' }, { status: 503 });
    // A hiding page sends with `keepalive`, which only a browser acts on.
    return await handle(new Request(url, { ...init, keepalive: false }), env, new Date());
  } finally {
    inFlight -= 1;
  }
}

/** Answers every request held so far. */
function release(): void {
  for (const resolve of held.splice(0)) resolve();
}

/**
 * Fires the timers due now, without moving the clock, then lets the requests in flight finish, until the sync is idle
 * or waits only on held requests.
 */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 200; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    const busy = sync.syncStatus.value.phase === 'syncing';
    if (inFlight === held.length && (held.length > 0 || !busy)) return;
  }
  throw new Error('the sync never settled');
}

/** Starts the sync and lets its first sync finish; `sent` then holds only what came after. */
async function start(): Promise<void> {
  void sync.startSync();
  await settle();
  expect(sent).toHaveLength(1);
  sent.splice(0);
}

const answerTo = (qid: string, mode: Mode = 'review'): NewEvent => ({
  t: 'answer',
  sid: SID,
  mode,
  qid,
  qv: 1,
  concept: 'sourdough-starter',
  picked: ['a'],
  correct: true,
  sure: true,
  ms: 4000,
});

const idsOf = (body: SyncBody | undefined): string[] => (body?.events ?? []).map((e) => e.id);

/** The ids of the events the server holds for the user, in id order. */
async function onServer(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT key FROM items WHERE user = ?1 AND kind = 'e' ORDER BY key",
  )
    .bind(user)
    .all<{ key: string }>();
  return results.map((r) => r.key);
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
  user = account.user;
  const local = memoryStorage();
  local.setItem('ccp-session', JSON.stringify({ user, token: account.token, admin: account.admin }));
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  browser = { onLine: true };
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', page);
  vi.stubGlobal('navigator', browser);
  vi.stubGlobal('fetch', fakeFetch);
  answer = 'api';
  hold = false;
  held = [];
  sent = [];
  inFlight = 0;
  peak = 0;
  // A fresh copy of the sync and the log for each test, since starting the sync is once per page load.
  vi.resetModules();
  sync = await import('../../src/app/sync.ts');
  progress = await import('../../src/app/progress.ts');
});

afterEach(() => {
  release();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a change is sent as soon as it is saved (spec 8.5)', () => {
  it('sends one answer at once, after the task that saved it, with no wait on the clock', async () => {
    await start();
    const saved = progress.record(answerTo('x-aaaaa1'));
    // Not inside the task that saved it, so whatever else that task writes can join the same request.
    expect(sent).toHaveLength(0);
    await settle();
    const { id } = await saved;
    expect(sent).toHaveLength(1);
    expect(idsOf(sent[0])).toEqual([id]);
    expect(await onServer()).toEqual([id]);
    expect(sync.pendingChanges()).toBe(0);
    expect(sync.syncStatus.value.phase).toBe('idle');
  });

  it('sends what one task writes as one request', async () => {
    await start();
    const one = progress.record(answerTo('x-aaaaa1'));
    const two = progress.record(answerTo('x-aaaaa2'));
    const end = progress.recordAll([
      { t: 'session', sid: SID, mode: 'review', phase: 'submit', seed: 7 },
      { t: 'lesson.done', note: 'm01/starters' },
    ]);
    void progress.writeKv(KV_KEYS.examAsk, 'dismissed');
    await settle();
    const ids = [(await one).id, (await two).id, ...(await end).map((e) => e.id)];
    expect(sent).toHaveLength(1);
    expect(idsOf(sent[0])).toEqual(ids);
    expect(Object.keys(sent[0]?.kv ?? {})).toEqual([KV_KEYS.examAsk]);
    expect(await onServer()).toEqual(ids);
  });

  it('never has two sends in flight: changes made during one go together in one follow-up', async () => {
    await start();
    hold = true;
    const one = await progress.record(answerTo('x-aaaaa1'));
    await settle();
    expect(sent).toHaveLength(1);
    // Two more answers, in tasks of their own, while the first send waits on the server.
    const two = await progress.record(answerTo('x-aaaaa2'));
    await settle();
    const three = await progress.record(answerTo('x-aaaaa3'));
    await settle();
    expect(sent).toHaveLength(1);
    hold = false;
    release();
    await settle();
    expect(sent).toHaveLength(2);
    expect(idsOf(sent[0])).toEqual([one.id]);
    expect(idsOf(sent[1])).toEqual([two.id, three.id]);
    expect(peak).toBe(1);
    expect(await onServer()).toEqual([one.id, two.id, three.id]);
    // Nothing is left, so no third request follows.
    await settle();
    expect(sent).toHaveLength(2);
  });

  it('starts with the first sync: what the log holds goes in it, and a change made meanwhile goes right after', async () => {
    const early = await progress.record(answerTo('x-aaaaa1'));
    hold = true;
    void sync.startSync();
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ after: 0 });
    expect(idsOf(sent[0])).toEqual([early.id]);
    const late = await progress.record(answerTo('x-aaaaa2'));
    await settle();
    expect(sent).toHaveLength(1);
    hold = false;
    release();
    await settle();
    expect(sent).toHaveLength(2);
    expect(idsOf(sent[1])).toEqual([late.id]);
    expect(peak).toBe(1);
  });

  it('asks for no second request for what the log held when the first sync started', async () => {
    await progress.record(answerTo('x-aaaaa1'));
    await progress.writeKv(KV_KEYS.examAsk, 'dismissed');
    void sync.startSync();
    await settle();
    expect(sent).toHaveLength(1);
    await settle();
    expect(sent).toHaveLength(1);
    expect(sync.pendingChanges()).toBe(0);
  });
});

describe('a draft goes with the next send (spec 8.5)', () => {
  it('starts no send for the exam, lab and ADR drafts, then goes with the next change', async () => {
    await start();
    // The open exam saves its draft on every tick of its clock.
    for (let tick = 1; tick <= 10; tick += 1) {
      void progress.writeKv(KV_KEYS.examSession, { sid: SID, current: 0, ms: { 'x-aaaaa1': tick * 1000 } });
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    }
    void progress.writeKv(KV_KEYS.labDrafts, {
      'lab-m01-sort-the-bakes': { rev: 1, actions: [], hints: [] },
    });
    void progress.writeKv(`${ADR_KEY_PREFIX}03`, { context: 'Ovens' });
    await settle();
    expect(sent).toHaveLength(0);
    expect(sync.pendingChanges()).toBe(3);

    const { id } = await progress.record(answerTo('x-aaaaa1'));
    await settle();
    expect(sent).toHaveLength(1);
    expect(idsOf(sent[0])).toEqual([id]);
    expect(Object.keys(sent[0]?.kv ?? {}).sort()).toEqual(
      [`${ADR_KEY_PREFIX}03`, KV_KEYS.examSession, KV_KEYS.labDrafts].sort(),
    );
    expect(sync.pendingChanges()).toBe(0);
  });

  it('sends a draft still waiting when the page hides', async () => {
    await start();
    void progress.writeKv(KV_KEYS.examSession, { sid: SID, current: 3 });
    await settle();
    expect(sent).toHaveLength(0);
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]?.kv ?? {})).toEqual([KV_KEYS.examSession]);
  });

  it('sends an exam submit as one request: clearing its draft during the send asks for no follow-up', async () => {
    await start();
    // Dates a second apart, so the cleared draft is newer than the one the send carries.
    const at = Date.now();
    void progress.writeKv(KV_KEYS.examSession, { sid: SID, current: 1 }, new Date(at));
    hold = true;
    const settled = await progress.recordAll([
      answerTo('x-aaaaa1', 'mock'),
      answerTo('x-aaaaa2', 'mock'),
      { t: 'session', sid: SID, mode: 'mock', phase: 'submit', seed: 7 },
    ]);
    await settle();
    expect(sent).toHaveLength(1);
    // exam-settle.ts clears the draft once the answers and submit are stored, by then the send is in flight.
    void progress.writeKv(KV_KEYS.examSession, null, new Date(at + 1000));
    await settle();
    hold = false;
    release();
    await settle();
    expect(sent).toHaveLength(1);
    expect(idsOf(sent[0])).toEqual(settled.map((e) => e.id));
    expect(await onServer()).toEqual(settled.map((e) => e.id));
    // The cleared draft waits for the next send.
    expect(sync.pendingChanges()).toBe(1);
  });
});

describe('after a failed send, one retry waits, longer after each failure (spec 8.5)', () => {
  /** Moves the clock by `ms`, lets what that fired finish, and returns how many /sync requests went meanwhile. */
  async function sendsWithin(ms: number): Promise<number> {
    const before = sent.length;
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
    return sent.length - before;
  }

  it.each([
    ['answers with an error', 'error', 'error'],
    ['cannot be reached', 'unreachable', 'offline'],
  ] as const)(
    'retries after 5, 10, 20 s and on, up to the 5-minute pull, while the server %s, and a success resets that',
    async (_, failure, phase) => {
      await start();
      // A page in the background, so the regular pull stays out of the sequence.
      page.visibilityState = 'hidden';
      answer = failure;
      const { id } = await progress.record(answerTo('x-aaaaa1'));
      expect(await sendsWithin(0)).toBe(1);
      expect(sync.syncStatus.value.phase).toBe(phase);
      const cap = sync.PULL_EVERY_MS / 1000;
      for (const seconds of [5, 10, 20, 40, 80, 160, cap, cap]) {
        expect(await sendsWithin(seconds * 1000 - 1)).toBe(0);
        expect(await sendsWithin(1)).toBe(1);
      }
      answer = 'api';
      expect(await sendsWithin(sync.PULL_EVERY_MS)).toBe(1);
      expect(await onServer()).toEqual([id]);
      expect(sync.syncStatus.value.phase).toBe('idle');
      // The next change goes at once, and when it fails, its retry waits 5 s again.
      answer = failure;
      await progress.record(answerTo('x-aaaaa2'));
      expect(await sendsWithin(0)).toBe(1);
      expect(await sendsWithin(sync.RETRY_MS - 1)).toBe(0);
      expect(await sendsWithin(1)).toBe(1);
    },
  );

  it('lets no change move an armed retry: changes and drafts made meanwhile go with it', async () => {
    await start();
    answer = 'error';
    const one = await progress.record(answerTo('x-aaaaa1'));
    expect(await sendsWithin(0)).toBe(1);
    answer = 'api';
    expect(await sendsWithin(1000)).toBe(0);
    const two = await progress.record(answerTo('x-aaaaa2'));
    void progress.writeKv(KV_KEYS.examAsk, 'dismissed');
    expect(await sendsWithin(3000)).toBe(0);
    const three = await progress.record(answerTo('x-aaaaa3'));
    void progress.writeKv(KV_KEYS.examSession, { sid: SID, current: 2 });
    expect(await sendsWithin(999)).toBe(0);
    expect(await sendsWithin(1)).toBe(1);
    expect(idsOf(sent[1])).toEqual([one.id, two.id, three.id]);
    expect(Object.keys(sent[1]?.kv ?? {}).sort()).toEqual([KV_KEYS.examAsk, KV_KEYS.examSession].sort());
    // Back to normal, the next change goes at once.
    const four = await progress.record(answerTo('x-aaaaa4'));
    expect(await sendsWithin(0)).toBe(1);
    expect(idsOf(sent[2])).toEqual([four.id]);
  });

  it('sends a change made during the send that fails with the retry', async () => {
    await start();
    hold = true;
    answer = 'error';
    const one = await progress.record(answerTo('x-aaaaa1'));
    await settle();
    const two = await progress.record(answerTo('x-aaaaa2'));
    await settle();
    hold = false;
    release();
    await settle();
    expect(sent).toHaveLength(1);
    expect(sync.syncStatus.value.phase).toBe('error');
    answer = 'api';
    expect(await sendsWithin(sync.RETRY_MS - 1)).toBe(0);
    expect(await sendsWithin(1)).toBe(1);
    expect(idsOf(sent[1])).toEqual([one.id, two.id]);
    expect(peak).toBe(1);
  });

  it('retries 5 s after a failure during an exam, while the exam saves its draft every second', async () => {
    await start();
    /** One tick of the open exam's clock, which saves the draft with the time on its question. */
    const tick = (n: number): Promise<void> =>
      progress.writeKv(KV_KEYS.examSession, { sid: SID, current: 0, ms: { 'x-aaaaa1': n * 1000 } });
    hold = true;
    answer = 'error';
    const begun = await progress.record({ t: 'session', sid: SID, mode: 'mock', phase: 'start', seed: 7 });
    await settle();
    expect(sent).toHaveLength(1);
    // The clock ticks while the send waits on the server, which then fails.
    await tick(0);
    hold = false;
    release();
    await settle();
    expect(sync.syncStatus.value.phase).toBe('error');
    answer = 'api';
    for (let n = 1; n < 5; n += 1) {
      await tick(n);
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    }
    expect(sent).toHaveLength(1);
    // Five seconds after the failure, however many drafts came since.
    await tick(5);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(sent).toHaveLength(2);
    expect(idsOf(sent[1])).toEqual([begun.id]);
    expect(Object.keys(sent[1]?.kv ?? {})).toEqual([KV_KEYS.examSession]);
    expect(sync.syncStatus.value.phase).toBe('idle');
    // Back to normal, the drafts start no send of their own.
    for (let n = 6; n < 12; n += 1) {
      await tick(n);
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    }
    expect(sent).toHaveLength(2);
  });

  it('sends nothing offline, and what waited goes at once when the connection returns', async () => {
    await start();
    browser.onLine = false;
    const one = await progress.record(answerTo('x-aaaaa1'));
    await settle();
    await vi.advanceTimersByTimeAsync(sync.RETRY_MS);
    const two = await progress.record(answerTo('x-aaaaa2'));
    await vi.advanceTimersByTimeAsync(sync.RETRY_MS);
    await settle();
    expect(sent).toHaveLength(0);
    expect(sync.syncStatus.value.phase).toBe('offline');
    browser.onLine = true;
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(sent).toHaveLength(1);
    expect(idsOf(sent[0])).toEqual([one.id, two.id]);
    const three = await progress.record(answerTo('x-aaaaa3'));
    await settle();
    expect(sent).toHaveLength(2);
    expect(idsOf(sent[1])).toEqual([three.id]);
  });

  it('arms no retry when a failed sync leaves nothing unsent, so the next change goes at once', async () => {
    await start();
    page.visibilityState = 'hidden';
    answer = 'error';
    // Sync now with nothing to push: only the pull fails.
    await sync.syncNow();
    expect(sent).toHaveLength(1);
    expect(sync.syncStatus.value.phase).toBe('error');
    expect(await sendsWithin(2 * sync.PULL_EVERY_MS)).toBe(0);
    answer = 'api';
    const { id } = await progress.record(answerTo('x-aaaaa1'));
    expect(await sendsWithin(0)).toBe(1);
    expect(idsOf(sent[1])).toEqual([id]);
  });

  it('lets an earlier trigger send before the retry, and a success there clears it', async () => {
    await start();
    page.visibilityState = 'hidden';
    answer = 'error';
    const { id } = await progress.record(answerTo('x-aaaaa1'));
    expect(await sendsWithin(0)).toBe(1);
    answer = 'api';
    expect(await sendsWithin(2000)).toBe(0);
    window.dispatchEvent(new Event('online'));
    expect(await sendsWithin(0)).toBe(1);
    expect(idsOf(sent[1])).toEqual([id]);
    // The retry that was due at 5 s is gone.
    expect(await sendsWithin(60_000)).toBe(0);
  });
});
