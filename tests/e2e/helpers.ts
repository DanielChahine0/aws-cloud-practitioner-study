import AxeBuilder from '@axe-core/playwright';
import type { StudyEvent } from '../../schemas/events.ts';
import { SCHEMA_VERSION } from '../../schemas/version.ts';
import { DB_NAME, STORES } from '../../src/store/idb.ts';
import { API_URL, expect, type Locator, type Page, test } from './fixtures.ts';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/**
 * True for WebKit's report of a sync request that a page unload cut off. Hiding the page starts a sync, so a reload
 * or a navigation can cut one off, which is harmless: the next page load syncs again. Chromium reports no such line,
 * so a real CORS problem still fails there.
 */
export function isCutOffSync(message: string, browserName: string): boolean {
  const host = new URL(API_URL).host;
  return (
    browserName === 'webkit' &&
    message.includes(`${host}/`) &&
    message.endsWith('due to access control checks.')
  );
}

/**
 * Fails every test of the calling file on a console error or an uncaught page error; a CSP violation shows up
 * as a console error. Call it once at the top level of a spec file.
 */
export function failOnPageProblems(): void {
  let problems: string[] = [];
  test.beforeEach(({ page, browserName }) => {
    problems = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && !isCutOffSync(message.text(), browserName)) {
        problems.push(`console error: ${message.text()}`);
      }
    });
    page.on('pageerror', (error) => {
      if (!isCutOffSync(error.message, browserName)) problems.push(`page error: ${error.message}`);
    });
  });
  test.afterEach(() => {
    expect(problems, 'console errors and page errors during the test').toEqual([]);
  });
}

export const h1 = (page: Page, name: string): Locator =>
  page.getByRole('heading', { level: 1, name, exact: true });

/** True at phone width (480 px and narrower), where the tab bar holds Missions, the due count, Search and Profile. */
export const onPhone = (page: Page): boolean =>
  (page.viewportSize()?.width ?? Number.POSITIVE_INFINITY) <= 480;

/**
 * The due count: the top bar's review button on a wide screen, the Review tab with its badge on a phone. Either shows
 * a count only while something is due, so with nothing due this finds nothing.
 */
export function dueControl(page: Page): Locator {
  return onPhone(page)
    ? page.getByRole('link', { name: /^Review, \d+ due$/ })
    : page.getByRole('button', { name: /^\d+ due: / });
}

/** The name of dueControl with `due` concepts due. */
export function dueName(page: Page, due: number): string {
  return onPhone(page)
    ? `Review, ${due} due`
    : `${due} due: ${due} ${due === 1 ? 'concept' : 'concepts'}, start a review`;
}

/**
 * Opens Profile the way a reader would: the top bar's Profile link on a wide screen, the Profile tab on a phone, where
 * the top bar hides its link. Only one of the two is ever visible, so the name finds the right one. Returns the page's
 * main column, once the Settings section has rendered.
 */
export async function openProfile(page: Page): Promise<Locator> {
  await page.getByRole('link', { name: 'Profile', exact: true }).click();
  const main = page.locator('main');
  await expect(main.getByRole('heading', { level: 2, name: 'Settings' })).toBeVisible();
  return main;
}

/**
 * Scans the settled page with axe. With `redact`, each finding names only the rule, its help text and the node
 * targets, never node HTML, so an exam item's text can never reach test output.
 */
export async function expectNoAxeViolations(page: Page, options: { redact?: boolean } = {}): Promise<void> {
  // Scan the settled page: mid fade-in, a dialog's text is still partly transparent and fails color-contrast.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const violations = results.violations.map((v) =>
    options.redact === true
      ? `${v.id} (${v.nodes.length} nodes): ${v.help}; targets: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`
      : `${v.id} (${v.nodes.length} nodes): ${v.help}; first: ${v.nodes[0]?.html ?? ''}`,
  );
  expect(violations).toEqual([]);
}

export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'pixels of horizontal overflow').toBe(0);
}

/**
 * Writes events into the page's IndexedDB log the way the app stores them, then reloads so the app replays them.
 * Call it after the first `page.goto`, so the database belongs to the site's origin.
 */
export async function seedEvents(page: Page, events: readonly StudyEvent[]): Promise<void> {
  await page.evaluate(
    async ({ name, version, stores, list }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name, version);
        open.onupgradeneeded = () => {
          if (!open.result.objectStoreNames.contains(stores.events)) {
            open.result.createObjectStore(stores.events, { keyPath: 'id' });
          }
          if (!open.result.objectStoreNames.contains(stores.kv)) {
            open.result.createObjectStore(stores.kv, { keyPath: 'key' });
          }
          if (!open.result.objectStoreNames.contains(stores.cache)) {
            open.result.createObjectStore(stores.cache, { keyPath: 'key' });
          }
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(stores.events, 'readwrite');
        for (const e of list) tx.objectStore(stores.events).put(e);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    },
    { name: DB_NAME, version: SCHEMA_VERSION, stores: STORES, list: [...events] },
  );
  await page.reload();
}

/**
 * Writes kv records into the page's IndexedDB the way `writeKv` stores them; they take effect at the next reload.
 * Call it once the app has opened its database, for example after Home's h1 shows.
 */
export async function seedKv(page: Page, records: Readonly<Record<string, unknown>>): Promise<void> {
  await page.evaluate(
    async ({ name, version, store, list }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name, version);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        for (const [key, value] of list)
          tx.objectStore(store).put({ key, value, updatedAt: new Date().toISOString() });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    },
    { name: DB_NAME, version: SCHEMA_VERSION, store: STORES.kv, list: Object.entries(records) },
  );
}
