/** Calls to the accounts API (api/src/index.ts), whose origin the build injects (api/origin.ts). */

export const API_URL: string = __API_ORIGIN__;

/** The line for a call that never reached the server. */
export const OFFLINE_LINE = "Can't reach the server. Check your connection and try again.";

export type ApiResult<T> =
  | { ok: true; data: T }
  /** `status` 0 means the request never got an answer. */
  | { ok: false; status: number; error: string; data: unknown };

export async function api<T>(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; token?: string; keepalive?: boolean } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  const init: RequestInit = { method, headers, keepalive: options.keepalive === true };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, init);
  } catch {
    return { ok: false, status: 0, error: OFFLINE_LINE, data: null };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // An answer without a JSON body; the status says enough.
  }
  if (res.ok) return { ok: true, data: data as T };
  const said = (data as { error?: unknown } | null)?.error;
  return {
    ok: false,
    status: res.status,
    error: typeof said === 'string' ? said : `The server answered ${res.status}`,
    data,
  };
}
