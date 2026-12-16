/**
 * The `test` every end-to-end spec imports: Playwright's own, plus a fresh accounts API per test.
 * The API is the real handler of api/src/index.ts over an in-memory SQLite database (tests/fixtures/d1.ts), served
 * through `context.route` at the origin the build calls, so the site's login and sync run their real code and nothing
 * leaves the machine. By default the test starts logged in as `dani`, the admin; `test.use({ signedIn: false })`
 * starts at the login screen instead.
 */
import { type BrowserContext, test as base } from '@playwright/test';
import { API_ORIGIN } from '../../api/origin.ts';
import { type Env, handle } from '../../api/src/index.ts';
import type { SessionReply } from '../../api/src/protocol.ts';
import type { StudyEvent } from '../../schemas/events.ts';
import { freshSyncState, SYNC_KEY } from '../../src/app/sync-plan.ts';
import { memoryEnv } from '../fixtures/d1.ts';

export { expect, type Locator, type Page } from '@playwright/test';

/** The origin the build under test calls, as vite.config.ts picks it. */
export const API_URL = process.env.CCP_API_ORIGIN ?? API_ORIGIN;
/** The localStorage key of the session (src/app/session.ts). */
export const SESSION_KEY = 'ccp-session';
/** The user every signed-in test starts as, and their PIN. */
export const DEFAULT_USER = 'dani';
export const DEFAULT_PIN = '1234';

export interface FakeApi {
  env: Env;
  /** Calls the API from the test, as another device would. */
  call<T = unknown>(
    method: 'GET' | 'POST',
    path: string,
    options?: { body?: unknown; token?: string },
  ): Promise<{ status: number; body: T }>;
  /** Creates an account and returns its session. */
  signup(username: string, pin?: string): Promise<SessionReply>;
  /** Stores events in an account, as a sync from another device would. */
  push(session: SessionReply, events: readonly StudyEvent[]): Promise<void>;
  /** Every event the server holds for a user, read as the admin page reads it. */
  eventsOf(user: string): Promise<StudyEvent[]>;
  /**
   * Serves this API to another browser context, such as a second device, and logs it in as `as` (null: logged out).
   * The test's own context is connected already.
   */
  connect(context: BrowserContext, as: SessionReply | null): Promise<void>;
  /** The session the page starts with, or null when the test starts logged out. */
  session: SessionReply | null;
}

interface Fixtures {
  /** Start the page logged in as `dani` (the default) or at the login screen. */
  signedIn: boolean;
  api: FakeApi;
}

export const test = base.extend<Fixtures>({
  signedIn: [true, { option: true }],
  api: [
    async ({ context, baseURL, signedIn }, use) => {
      const origin = new URL(baseURL ?? 'http://localhost').origin;
      const env = memoryEnv(origin);

      const call: FakeApi['call'] = async (method, path, options = {}) => {
        const headers: Record<string, string> = { Origin: origin };
        if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
        const init: RequestInit = { method, headers };
        if (options.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(options.body);
        }
        const res = await handle(new Request(`${API_URL}${path}`, init), env, new Date());
        const text = await res.text();
        return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as never };
      };

      const signup: FakeApi['signup'] = async (username, pin = DEFAULT_PIN) => {
        const res = await call<SessionReply>('POST', '/signup', { body: { username, pin } });
        if (res.status !== 201) throw new Error(`signup of ${username} answered ${res.status}`);
        return res.body;
      };

      const push: FakeApi['push'] = async (session, events) => {
        const res = await call('POST', '/sync', {
          token: session.token,
          body: { epoch: session.epoch, after: 0, events, kv: {} },
        });
        if (res.status !== 200) throw new Error(`a push for ${session.user} answered ${res.status}`);
      };

      const eventsOf: FakeApi['eventsOf'] = async (user) => {
        const { results } = await env.DB.prepare(
          "SELECT body FROM items WHERE user = ?1 AND kind = 'e' ORDER BY key",
        )
          .bind(user)
          .all<{ body: string }>();
        return results.map((r) => JSON.parse(r.body) as StudyEvent);
      };

      const connect: FakeApi['connect'] = async (target, as) => {
        await target.route(`${API_URL}/**`, async (route) => {
          const request = route.request();
          const headers: Record<string, string> = {};
          for (const name of ['authorization', 'content-type', 'origin']) {
            const value = await request.headerValue(name);
            if (value !== null) headers[name] = value;
          }
          const method = request.method();
          const init: RequestInit = { method, headers };
          const body = request.postDataBuffer();
          if (body !== null && method !== 'GET' && method !== 'HEAD') init.body = new Uint8Array(body);
          const res = await handle(new Request(request.url(), init), env, new Date());
          await route
            .fulfill({
              status: res.status,
              headers: Object.fromEntries(res.headers.entries()),
              body: Buffer.from(await res.arrayBuffer()),
            })
            // A sync can still be in flight as the test closes its page.
            .catch(() => undefined);
        });
        if (as === null) return;
        const { user, token, admin, epoch } = as;
        await target.addInitScript(
          ({ keys, stored }) => {
            // A page without storage, such as about:blank, has nothing to log in.
            if (location.origin === 'null') return;
            // Only when absent, so a reload keeps the session and the sync cursor the page has moved on.
            if (localStorage.getItem(keys.session) === null)
              localStorage.setItem(keys.session, stored.session);
            if (localStorage.getItem(keys.sync) === null) localStorage.setItem(keys.sync, stored.sync);
          },
          {
            keys: { session: SESSION_KEY, sync: SYNC_KEY },
            stored: {
              session: JSON.stringify({ user, token, admin }),
              sync: JSON.stringify(freshSyncState(user, epoch)),
            },
          },
        );
      };

      const session = signedIn ? await signup(DEFAULT_USER) : null;
      await connect(context, session);
      await use({ env, call, signup, push, eventsOf, connect, session });
      await context.unrouteAll({ behavior: 'ignoreErrors' });
    },
    { auto: true },
  ],
});
