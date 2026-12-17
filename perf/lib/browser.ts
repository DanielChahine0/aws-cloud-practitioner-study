/**
 * Browser instrumentation for the user flows: an init script that timestamps when each screen is ready (the DOM
 * condition first holds, and the frame after it), paints and long tasks; and a CDP recorder of every request with
 * its phases, including CORS preflights and service-worker answers, plus the main thread's script and layout time.
 * Every time is epoch milliseconds, so marks from a page before a reload line up with requests after it.
 */
import type { BrowserContext, BrowserContextOptions, CDPSession, Page } from '@playwright/test';
import { d1CostOf } from './bench.ts';

export interface Profile {
  name: 'desktop' | 'phone';
  context: BrowserContextOptions;
  /** CDP network emulation; null for none. */
  network: { latency: number; downloadThroughput: number; uploadThroughput: number } | null;
  cpuRate: number;
}

export const DESKTOP: Profile = {
  name: 'desktop',
  context: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  network: null,
  cpuRate: 1,
};

/** A mid-range phone on a slow mobile network: 150 ms RTT, 1.6 Mbps down, 750 kbps up, the CPU 4x slower. */
export const PHONE: Profile = {
  name: 'phone',
  context: {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  },
  network: { latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 },
  cpuRate: 4,
};

/** The DOM conditions the flows wait for; each mark fires when its condition turns true (again). */
const INSTRUMENT = `(() => {
  const now = () => performance.timeOrigin + performance.now();
  const send = (name, t, data) => { try { window.__perfMark(name, t, data === undefined ? null : data); } catch {} };
  send('document', performance.timeOrigin, location.href);
  const text = (el) => (el && el.textContent ? el.textContent.trim() : '');
  const conds = {
    login: () => document.querySelector('input[name="username"]') !== null,
    'home-shell': () =>
      text(document.querySelector('main h1')) === 'AWS Cloud Practitioner Essentials' &&
      document.querySelector('nav.hexes .hex-row') !== null,
    'home-ready': () =>
      text(document.querySelector('main h1')) === 'AWS Cloud Practitioner Essentials' &&
      document.querySelector('nav.hexes .hex-row') !== null &&
      document.querySelector('.next-block > *') !== null,
    profile: () => [...document.querySelectorAll('main h2')].some((h) => text(h) === 'Settings'),
    runner: () => document.querySelector('section.runner[data-qid]') !== null,
    answered: () =>
      [...document.querySelectorAll('section.runner .submit-bar button')].some(
        (b) => text(b).startsWith('Next') && !b.disabled,
      ),
    // The table (wide screens) and the cards (narrow ones) render together; CSS shows one.
    admin: () => {
      const want = (window.__perfExpect && window.__perfExpect.admin) || 0;
      const rows = document.querySelectorAll('table.admin-table tbody tr').length;
      const cards = document.querySelectorAll('ul.admin-cards li').length;
      return want > 0 && Math.max(rows, cards) >= want;
    },
  };
  const state = {};
  const check = () => {
    const t = now();
    for (const name of Object.keys(conds)) {
      let v = false;
      try { v = conds[name](); } catch {}
      if (v && !state[name]) {
        send(name, t);
        requestAnimationFrame(() => send(name + ':frame', now()));
      }
      state[name] = v;
    }
  };
  new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const setItem = Storage.prototype.setItem;
  let lastSync = null;
  Storage.prototype.setItem = function (key, value) {
    const out = setItem.call(this, key, value);
    try {
      if (key === 'ccp-session') send('session-saved', now());
      if (key === 'ccp-sync') {
        const s = JSON.parse(value);
        if (s && s.lastSyncAt && s.lastSyncAt !== lastSync) {
          lastSync = s.lastSyncAt;
          send('synced', now());
          requestAnimationFrame(() => send('synced:frame', now()));
        }
      }
    } catch {}
    return out;
  };
  document.addEventListener('click', () => send('click', now()), true);
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) send(e.name, performance.timeOrigin + e.startTime);
    }).observe({ type: 'paint', buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) send('lcp', performance.timeOrigin + e.startTime, { size: e.size });
    }).observe({ type: 'largest-contentful-paint', buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) send('longtask', performance.timeOrigin + e.startTime, { duration: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
})();`;

export interface Mark {
  name: string;
  t: number;
  data: unknown;
}

/** One request as CDP saw it; times are epoch ms. */
export interface Req {
  id: string;
  url: string;
  method: string;
  type: string;
  postData: string | null;
  start: number;
  /** When the request was handed to the network (after any queueing). */
  sent: number | null;
  dns: number;
  connect: number;
  ssl: number;
  /** Request sent to the first byte of the answer. */
  wait: number;
  headersAt: number | null;
  end: number | null;
  status: number | null;
  protocol: string | null;
  fromCache: boolean;
  fromServiceWorker: boolean;
  bytes: number;
  failed: string | null;
  serverTiming: string | null;
  d1: string | null;
}

interface CdpTiming {
  requestTime: number;
  dnsStart: number;
  dnsEnd: number;
  connectStart: number;
  connectEnd: number;
  sslStart: number;
  sslEnd: number;
  sendStart: number;
  sendEnd: number;
  receiveHeadersEnd: number;
}

const span = (a: number, b: number): number => (a >= 0 && b >= 0 ? Math.max(0, b - a) : 0);

/** Records one page: marks from the init script, every request from CDP, and main-thread metrics. */
export class Recorder {
  readonly marks: Mark[] = [];
  readonly requests = new Map<string, Req>();
  /** Epoch ms minus CDP's monotonic ms, from the first request. */
  private offset: number | null = null;
  readonly page: Page;
  readonly cdp: CDPSession;

  private constructor(page: Page, cdp: CDPSession) {
    this.page = page;
    this.cdp = cdp;
  }

  static async attach(
    context: BrowserContext,
    page: Page,
    profile: Profile,
    marks: Mark[],
  ): Promise<Recorder> {
    const cdp = await context.newCDPSession(page);
    const rec = new Recorder(page, cdp);
    rec.marks.push(...marks);
    await cdp.send('Network.enable');
    if (profile.network !== null) {
      await cdp.send('Network.emulateNetworkConditions', { offline: false, ...profile.network });
    }
    if (profile.cpuRate !== 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuRate });
    const ms = (monotonicSeconds: number): number => monotonicSeconds * 1000 + (rec.offset ?? 0);
    cdp.on('Network.requestWillBeSent', (e) => {
      if (rec.offset === null) rec.offset = e.wallTime * 1000 - e.timestamp * 1000;
      if (e.redirectResponse !== undefined) return;
      rec.requests.set(e.requestId, {
        id: e.requestId,
        url: e.request.url,
        method: e.request.method,
        type: e.type ?? 'Other',
        postData: e.request.postData ?? null,
        start: ms(e.timestamp),
        sent: null,
        dns: 0,
        connect: 0,
        ssl: 0,
        wait: 0,
        headersAt: null,
        end: null,
        status: null,
        protocol: null,
        fromCache: false,
        fromServiceWorker: false,
        bytes: 0,
        failed: null,
        serverTiming: null,
        d1: null,
      });
    });
    cdp.on('Network.requestServedFromCache', (e) => {
      const r = rec.requests.get(e.requestId);
      if (r !== undefined) r.fromCache = true;
    });
    cdp.on('Network.responseReceived', (e) => {
      const r = rec.requests.get(e.requestId);
      if (r === undefined) return;
      const res = e.response;
      r.status = res.status;
      r.protocol = res.protocol ?? null;
      r.fromCache ||= res.fromDiskCache === true || res.fromPrefetchCache === true;
      r.fromServiceWorker = res.fromServiceWorker === true;
      const headers = Object.fromEntries(
        Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      r.serverTiming = headers['server-timing'] ?? null;
      r.d1 = headers['x-bench-d1'] ?? null;
      const t = res.timing as CdpTiming | undefined;
      if (t !== undefined) {
        const base = ms(t.requestTime);
        r.sent = base + Math.max(0, t.sendStart);
        r.dns = span(t.dnsStart, t.dnsEnd);
        r.ssl = span(t.sslStart, t.sslEnd);
        r.connect = Math.max(0, span(t.connectStart, t.connectEnd) - r.ssl);
        r.wait = span(t.sendEnd, t.receiveHeadersEnd);
        r.headersAt = base + t.receiveHeadersEnd;
      }
    });
    cdp.on('Network.loadingFinished', (e) => {
      const r = rec.requests.get(e.requestId);
      if (r === undefined) return;
      r.end = ms(e.timestamp);
      r.bytes = e.encodedDataLength;
    });
    cdp.on('Network.loadingFailed', (e) => {
      const r = rec.requests.get(e.requestId);
      if (r === undefined) return;
      r.end = ms(e.timestamp);
      r.failed = e.errorText;
    });
    return rec;
  }

  /** Epoch ms minus CDP's monotonic ms (the clock of both network events and traces); 0 before any request. */
  clockOffset(): number {
    return this.offset ?? 0;
  }

  /** The first mark of `name` at or after `from`. */
  markAfter(name: string, from: number): Mark | undefined {
    return this.marks.filter((m) => m.name === name && m.t >= from).sort((a, b) => a.t - b.t)[0];
  }

  inFlight(): number {
    return [...this.requests.values()].filter((r) => r.end === null).length;
  }

  lastActivity(): number {
    let last = 0;
    for (const r of this.requests.values()) last = Math.max(last, r.end ?? Date.now(), r.start);
    return last;
  }

  /** Requests that started in [from, to]. */
  between(from: number, to: number): Req[] {
    return [...this.requests.values()]
      .filter((r) => r.start >= from - 1 && r.start <= to)
      .sort((a, b) => a.start - b.start);
  }
}

/** Waits until a mark of `name` arrives at or after `from`. */
export async function waitMark(rec: Recorder, name: string, from: number, timeout = 90_000): Promise<Mark> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const m = rec.markAfter(name, from);
    if (m !== undefined) return m;
    if (Date.now() > deadline) throw new Error(`no ${name} mark within ${timeout} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Waits until no request has been in flight for `idleMs` (the site's sync waits 5 s after a change). */
export async function quiet(rec: Recorder, idleMs: number, timeout = 120_000): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (rec.inFlight() === 0 && Date.now() - rec.lastActivity() >= idleMs) return;
    if (Date.now() > deadline) throw new Error('the page never went quiet');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Installs the marks binding and the init script on a context; marks of every page land in `sink`. */
export async function instrument(
  context: BrowserContext,
  sink: (page: Page, m: Mark) => void,
): Promise<void> {
  await context.exposeBinding('__perfMark', ({ page }, name: string, t: number, data: unknown) => {
    sink(page, { name, t, data });
  });
  await context.addInitScript({ content: INSTRUMENT });
}

/** Time covered by at least one of the intervals, within [from, to]. */
export function unionMs(intervals: readonly (readonly [number, number])[], from: number, to: number): number {
  const clipped = intervals
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur: [number, number] | null = null;
  for (const [a, b] of clipped) {
    if (cur === null || a > cur[1]) {
      if (cur !== null) total += cur[1] - cur[0];
      cur = [a, b];
    } else cur[1] = Math.max(cur[1], b);
  }
  if (cur !== null) total += cur[1] - cur[0];
  return total;
}

/** The D1 rows a list of bench responses cost. */
export function d1Rows(reqs: readonly Req[]): { requests: number; rowsRead: number; rowsWritten: number } {
  let rowsRead = 0;
  let rowsWritten = 0;
  let requests = 0;
  for (const r of reqs) {
    if (!r.url.includes('workers.dev')) continue;
    requests += 1;
    const c = d1CostOf(r.d1);
    rowsRead += c.rowsRead;
    rowsWritten += c.rowsWritten;
  }
  return { requests, rowsRead, rowsWritten };
}

/** The trace categories of DevTools' Performance panel that the main-thread breakdown reads. */
export const TRACE_CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'toplevel',
  'v8.execute',
];

const SCRIPT_EVENTS = new Set([
  'EvaluateScript',
  'v8.compile',
  'v8.compileModule',
  'v8.evaluateModule',
  'v8.run',
  'FunctionCall',
  'TimerFire',
  'FireAnimationFrame',
  'FireIdleCallback',
  'EventDispatch',
  'RunMicrotasks',
  'V8.Execute',
  'MajorGC',
  'MinorGC',
  'BlinkGC.AtomicPhase',
  'XHRReadyStateChange',
]);
const RENDER_EVENTS = new Set([
  'UpdateLayoutTree',
  'RecalculateStyles',
  'Layout',
  'ParseAuthorStyleSheet',
  'PrePaint',
  'Paint',
  'Layerize',
  'UpdateLayer',
  'CompositeLayers',
  'PaintImage',
  'Decode Image',
  'Commit',
]);
const TASK_EVENTS = new Set(['RunTask', 'ThreadControllerImpl::RunTask']);

interface TraceEvent {
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  args?: { name?: string };
}

/** Main-thread time in [from, to] (epoch ms): script, style/layout/paint, other work, and all busy time. */
export interface MainThread {
  busy: number;
  script: number;
  render: number;
  other: number;
}

export function mainThreadOf(trace: Buffer, offset: number, from: number, to: number): MainThread {
  const parsed = JSON.parse(trace.toString('utf8')) as { traceEvents?: TraceEvent[] } | TraceEvent[];
  const events = Array.isArray(parsed) ? parsed : (parsed.traceEvents ?? []);
  const main = new Set(
    events
      .filter((e) => e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain')
      .map((e) => `${e.pid}:${e.tid}`),
  );
  const script: [number, number][] = [];
  const render: [number, number][] = [];
  const busy: [number, number][] = [];
  for (const e of events) {
    if (e.ph !== 'X' || e.dur === undefined || !main.has(`${e.pid}:${e.tid}`)) continue;
    const span: [number, number] = [e.ts / 1000 + offset, (e.ts + e.dur) / 1000 + offset];
    if (SCRIPT_EVENTS.has(e.name)) script.push(span);
    else if (RENDER_EVENTS.has(e.name)) render.push(span);
    if (TASK_EVENTS.has(e.name) || SCRIPT_EVENTS.has(e.name) || RENDER_EVENTS.has(e.name)) busy.push(span);
  }
  const renderMs = unionMs(render, from, to);
  const both = unionMs([...script, ...render], from, to);
  const busyMs = unionMs(busy, from, to);
  return {
    busy: Math.round(busyMs),
    script: Math.round(both - renderMs),
    render: Math.round(renderMs),
    other: Math.round(Math.max(0, busyMs - both)),
  };
}
