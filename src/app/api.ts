/** Calls to the accounts API (api/src/index.ts), whose origin the build injects (api/origin.ts). */

export const API_URL: string = __API_ORIGIN__;

/** The line for a call that never reached the server. */
export const OFFLINE_LINE = "Can't reach the server. Check your connection and try again.";

/**
 * How long a call may take, its answer included, before it counts as one that never reached the server. The biggest
 * answer, a pull of 5,000 events, is about 1.3 MB of JSON and 200 KB compressed: about 1 s on a slow phone network's
 * 1.6 Mbps, and 6.5 s even uncompressed, plus a 500-event push going up at 750 kbps and the server's half second.
 * 20 s leaves room for all of that, so a slow link never cuts a sync short only to retry it forever, while a server
 * that takes the request and never answers shows as unreachable instead of leaving the app waiting for good.
 */
export const API_TIMEOUT_MS = 20_000;

export type ApiResult<T> =
  | { ok: true; data: T }
  /** `status` 0 means the request never got an answer. */
  | { ok: false; status: number; error: string; data: unknown };

/** What a call that never reached the server, or timed out, comes back as. */
const unanswered = (): ApiResult<never> => ({ ok: false, status: 0, error: OFFLINE_LINE, data: null });

export async function api<T>(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; token?: string; keepalive?: boolean } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  // A controller and a timer rather than `AbortSignal.timeout`, which Safari has only from 16. A hiding page's
  // `keepalive` push has the same limit while the page lives; a page that unloads takes the timer with it, and the
  // push carries on without one.
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), API_TIMEOUT_MS);
  const init: RequestInit = { method, headers, keepalive: options.keepalive === true, signal: limit.signal };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  try {
    let res: Response;
    try {
      res = await fetch(`${API_URL}${path}`, init);
    } catch {
      return unanswered();
    }
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      // An answer cut off by the time limit is no answer; one without a JSON body has a status that says enough.
      if (limit.signal.aborted) return unanswered();
    }
    if (res.ok) return { ok: true, data: data as T };
    const said = (data as { error?: unknown } | null)?.error;
    return {
      ok: false,
      status: res.status,
      error: typeof said === 'string' ? said : `The server answered ${res.status}`,
      data,
    };
  } finally {
    clearTimeout(timer);
  }
}
