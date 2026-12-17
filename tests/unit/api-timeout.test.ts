/**
 * The site's API calls have a time limit (src/app/api.ts): a server that takes a request and never answers, or stops
 * partway through its answer, comes back as unreachable, the same as no connection, rather than leaving the app
 * waiting for good. A hiding page's `keepalive` push still goes with `keepalive`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_TIMEOUT_MS, api, OFFLINE_LINE } from '../../src/app/api.ts';

const UNREACHABLE = { ok: false, status: 0, error: OFFLINE_LINE, data: null };

/** The init of every request sent. */
let sent: RequestInit[];

/** The rejection a browser's fetch gives when its signal aborts. */
const aborted = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

/** A server that takes the request and never answers: the request ends only when its signal aborts. */
function neverAnswers(_input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  sent.push(init);
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(aborted()));
  });
}

/** A server that sends its headers and the start of a body, then nothing more; an abort ends the body. */
function stallsMidAnswer(_input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  sent.push(init);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"events":['));
      init.signal?.addEventListener('abort', () => controller.error(aborted()));
    },
  });
  return Promise.resolve(
    new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
}

/** A server that answers at once. */
function answers(_input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  sent.push(init);
  return Promise.resolve(Response.json({ cursor: 3 }));
}

/** True once `promise` has settled, after the work queued so far. */
async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  void promise.then(mark, mark);
  await vi.advanceTimersByTimeAsync(0);
  return settled;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  sent = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a call the server never finishes answering counts as unreachable (spec 8.5)', () => {
  it('ends a call with no answer at the time limit, not before', async () => {
    vi.stubGlobal('fetch', neverAnswers);
    const call = api('POST', '/sync', { token: 't', body: { after: 0 } });
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS - 1);
    expect(await hasSettled(call)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await call).toEqual(UNREACHABLE);
  });

  it('ends a call whose answer stops partway at the time limit, rather than taking the cut-off answer', async () => {
    vi.stubGlobal('fetch', stallsMidAnswer);
    const call = api('POST', '/sync', { token: 't', body: { after: 0 } });
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS - 1);
    expect(await hasSettled(call)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await call).toEqual(UNREACHABLE);
  });

  it('leaves no timer behind once the answer is in', async () => {
    vi.stubGlobal('fetch', answers);
    expect(await api('POST', '/sync', { token: 't', body: { after: 0 } })).toEqual({
      ok: true,
      data: { cursor: 3 },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends a hiding page's push with `keepalive`, under the same limit", async () => {
    vi.stubGlobal('fetch', answers);
    await api('POST', '/sync', { token: 't', body: { after: 0 }, keepalive: true });
    expect(sent[0]?.keepalive).toBe(true);
    expect(sent[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('gives a 5,000-event pull on a slow phone network three times the time it needs, even uncompressed', () => {
    // A 3,580-event log is 919 KB of JSON (perf/BASELINE.md), so a 5,000-event page is about 1.3 MB: 6.5 s at 1.6 Mbps.
    const seconds = (1.3 * 8) / 1.6;
    expect(API_TIMEOUT_MS / 1000).toBeGreaterThan(3 * seconds);
  });
});
