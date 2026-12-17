/**
 * A login starts the study site on the page it happened in (src/app/session.ts `startSession`), with no second load
 * of the page, its scripts or the content index, and ends exactly where a page load with that session would: the right
 * log, the first sync, the exam clock, the minute clock and the keys all run, and nothing of the login screen stays.
 * A page whose site already ran for a session that ended there still reloads.
 */
import type { Page } from '@playwright/test';
import { freshSyncState } from '../../src/app/sync-plan.ts';
import { DB_NAME, STORES } from '../../src/store/idb.ts';
import { timelineOf } from '../fixtures/events.ts';
import { E2E_NOW } from '../fixtures/ready-module.ts';
import { HOME_TITLE, useSyntheticExam } from './exam-helpers.ts';
import { expect, test } from './fixtures.ts';
import { h1, isCutOffSync, seedEvents } from './helpers.ts';
import { at, DAY1, DAY2, expectedOn, useSyntheticIncidents } from './incident-helpers.ts';
import { lessonsOf } from './questions.ts';

/**
 * Fails the test on an uncaught page error or a console error, except Chromium's own line for an answer with an error
 * status, which a session the server ended rightly gets.
 */
function failOnPageProblems(): void {
  let problems: string[] = [];
  test.beforeEach(({ page, browserName }) => {
    problems = [];
    page.on('console', (message) => {
      const text = message.text();
      if (
        message.type() === 'error' &&
        !text.startsWith('Failed to load resource') &&
        !isCutOffSync(text, browserName)
      ) {
        problems.push(`console error: ${text}`);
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

failOnPageProblems();
// Two tests below run a mock: synthetic forms only, and nothing of an exam may land in a trace, a screenshot or a video.
test.use({ signedIn: false, trace: 'off', screenshot: 'off', video: 'off' });

const MARK = 'ccpLoginMark';

/** Leaves a mark on the page's window, which only a load of the page wipes. */
const markPage = (page: Page): Promise<void> =>
  page.evaluate((key) => {
    (window as unknown as Record<string, unknown>)[key] = true;
  }, MARK);

/** True while the page marked by `markPage` is still the one loaded. */
const samePage = (page: Page): Promise<boolean> =>
  page.evaluate((key) => (window as unknown as Record<string, unknown>)[key] === true, MARK);

async function logIn(page: Page, username: string, pin: string, button = 'Log in'): Promise<void> {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('PIN', { exact: true }).fill(pin);
  await page.getByRole('button', { name: button, exact: true }).click();
}

/**
 * The ids of the events in this browser's IndexedDB log, none before the site has made the database. It never makes
 * the database itself: an empty one at the site's version would leave the site without its stores.
 */
const localIds = (page: Page): Promise<string[]> =>
  page.evaluate(
    async ({ name, store }) => {
      if (!(await indexedDB.databases()).some((db) => db.name === name)) return [];
      return new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains(store)) {
            db.close();
            resolve([]);
            return;
          }
          const keys = db.transaction(store).objectStore(store).getAllKeys();
          keys.onsuccess = () => {
            db.close();
            resolve(keys.result.map(String));
          };
          keys.onerror = () => reject(keys.error);
        };
      });
    },
    { name: DB_NAME, store: STORES.events },
  );

/** The user and the time of the last finished sync in this browser's sync state. */
const syncState = (page: Page): Promise<{ user: string; lastSyncAt: string | null } | null> =>
  page.evaluate(() => JSON.parse(localStorage.getItem('ccp-sync') ?? 'null'));

/** Waits until a sync for `user` has finished since `after` (any finished sync when null). */
async function syncedAs(page: Page, user: string, after: string | null = null): Promise<string> {
  await expect
    .poll(async () => {
      const state = await syncState(page);
      return state?.user === user && state.lastSyncAt !== null && state.lastSyncAt !== after;
    })
    .toBe(true);
  return (await syncState(page))?.lastSyncAt ?? '';
}

const READ = timelineOf([
  ['2026-10-12T09:00:00.000Z', { t: 'lesson.done', note: 'm01/what-is-cloud-computing' }],
  ['2026-10-13T09:00:00.000Z', { t: 'lesson.done', note: 'm03/aws-lambda' }],
]);
const READ_IDS = READ.map((e) => e.id);

test('a login starts the site on this page, loading neither the page nor the content index again', async ({
  page,
  api,
}) => {
  await api.push(await api.signup('sam', '4321'), READ);
  const documents: string[] = [];
  const indexLoads: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'document') documents.push(request.url());
    if (/\/content\/index\.[0-9a-f]+\.json$/.test(new URL(request.url()).pathname))
      indexLoads.push(request.url());
  });
  await page.goto('/');
  await expect(h1(page, 'CCP Study')).toBeVisible();
  // The login screen fetches the content index while it waits, so Home need not.
  await expect.poll(() => indexLoads.length).toBe(1);
  await markPage(page);
  await logIn(page, 'sam', '4321');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await expect(page).toHaveTitle('Home · CCP');
  expect(await samePage(page)).toBe(true);
  // The first sync ran for sam: the progress on the server is in this browser.
  await syncedAs(page, 'sam');
  await expect.poll(() => localIds(page)).toEqual(expect.arrayContaining(READ_IDS));
  // The site's keys are on: `/` opens Search.
  await page.keyboard.press('/');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(documents).toHaveLength(1);
  expect(indexLoads).toHaveLength(1);
  expect(await samePage(page)).toBe(true);
});

test('Create account starts the site on this page too, at the route asked for', async ({ page }) => {
  await page.goto('/#/m/03');
  await expect(h1(page, 'CCP Study')).toBeVisible();
  await markPage(page);
  await logIn(page, 'kim', '2468', 'Create account');
  // Module 3's page, under its own heading.
  await expect(page.locator('main h1')).toHaveText(/^(?!CCP Study$).+/);
  await expect(page).toHaveURL(/#\/m\/03$/);
  await expect(page).not.toHaveTitle('Log in · CCP');
  expect(await samePage(page)).toBe(true);
  await syncedAs(page, 'kim');
});

/** What a person sees of the site: the address, the tab title, focus, scroll, the bars, the page and any banner. */
const siteView = (page: Page) =>
  page.evaluate(() => {
    const text = (selector: string): string | null =>
      document.querySelector<HTMLElement>(selector)?.innerText ?? null;
    const active = document.activeElement;
    return {
      url: location.href,
      title: document.title,
      focused: active === document.body ? 'body' : (active?.outerHTML.slice(0, 120) ?? 'none'),
      scrollY: window.scrollY,
      topBar: text('header.topbar'),
      levelLine: document.querySelector<HTMLElement>('.level-fill')?.style.width ?? null,
      main: text('main'),
      tabs: text('nav.tabbar'),
      banners: [...document.querySelectorAll<HTMLElement>('.banner')].map((b) => b.innerText),
      dialogs: document.querySelectorAll('dialog[open]').length,
    };
  });

/** The site's view once it has held still for a second, past the 600 ms XP flash that a pull can start. */
async function settledView(page: Page): Promise<Awaited<ReturnType<typeof siteView>>> {
  let before = await siteView(page);
  for (;;) {
    // A fixed wait on purpose: the view must stay the same across it.
    await page.waitForTimeout(1000);
    const after = await siteView(page);
    if (JSON.stringify(after) === JSON.stringify(before)) return after;
    before = after;
  }
}

/** Where the first Tab press puts focus. */
async function firstTab(page: Page): Promise<string> {
  await page.keyboard.press('Tab');
  return page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120) ?? 'none');
}

test('a login on this page ends where a page load with the same session does', async ({ page, api }) => {
  await api.push(await api.signup('sam', '4321'), READ);
  await page.goto('/');
  await expect(h1(page, 'CCP Study')).toBeVisible();
  await markPage(page);
  // From the keyboard, so the first Tab after the login starts from where the keys left off.
  await page.getByLabel('Username').fill('sam');
  await page.getByLabel('PIN', { exact: true }).fill('4321');
  await page.keyboard.press('Enter');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  const synced = await syncedAs(page, 'sam');
  await expect.poll(() => localIds(page)).toEqual(expect.arrayContaining(READ_IDS));
  const inPlace = await settledView(page);
  const inPlaceTab = await firstTab(page);
  expect(await samePage(page)).toBe(true);

  await page.reload();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await syncedAs(page, 'sam', synced);
  const loaded = await settledView(page);
  expect(inPlace).toEqual(loaded);
  expect(inPlace.focused).toBe('body');
  expect(inPlaceTab).toBe(await firstTab(page));
});

test('a login from a scrolled login screen starts the site at the top of the page', async ({ page, api }) => {
  await api.signup('sam', '4321');
  await page.setViewportSize({ width: page.viewportSize()?.width ?? 375, height: 260 });
  // The content index is in before the login, so the site shows Home at once, with no short Loading page between.
  const indexIn = page.waitForResponse((r) =>
    /\/content\/index\.[0-9a-f]+\.json$/.test(new URL(r.url()).pathname),
  );
  await page.goto('/');
  await indexIn;
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await logIn(page, 'sam', '4321');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('while the site a login started here loads, the tab shows the page title and nothing has focus', async ({
  page,
  api,
}) => {
  await api.signup('sam', '4321');
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/content/index.*.json', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/');
  await expect(page).toHaveTitle('Log in · CCP');
  await logIn(page, 'sam', '4321');
  await expect(page.locator('main')).toHaveText('Loading');
  await expect(page).toHaveTitle('CCP Study');
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  release();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await expect(page).toHaveTitle('Home · CCP');
});

test("a login on a browser holding another user's log drops it before the site loads, on this page", async ({
  page,
  api,
}) => {
  const kim = await api.signup('kim', '1357');
  await api.push(await api.signup('sam', '4321'), READ);
  const kimRead = timelineOf([
    ['2026-10-14T09:00:00.000Z', { t: 'lesson.done', note: 'm11/aws-support-plans' }],
  ]);
  await page.goto('/');
  await expect(h1(page, 'CCP Study')).toBeVisible();
  // This browser holds kim's log and sync state; kim's session ended while no page was open.
  await page.evaluate(
    (state) => localStorage.setItem('ccp-sync', JSON.stringify(state)),
    freshSyncState('kim', kim.epoch),
  );
  await seedEvents(page, kimRead);
  await expect(page.getByLabel('Username')).toHaveValue('kim');
  await markPage(page);
  await logIn(page, 'sam', '4321');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  expect(await samePage(page)).toBe(true);
  await syncedAs(page, 'sam');
  const local = await localIds(page);
  expect(local).toEqual(expect.arrayContaining(READ_IDS));
  expect(local).not.toContain(kimRead[0]?.id);
  // The first sync pushed this page's log, so a log left in memory would be on sam's account now.
  expect((await api.eventsOf('sam')).map((e) => e.id)).not.toContain(kimRead[0]?.id);
  expect(await api.eventsOf('kim')).toEqual([]);
});

test.describe('a session that ended on this page', () => {
  test.use({ signedIn: true });

  test('logs the next user in with a reload, so nothing of that session stays', async ({ page, api }) => {
    await api.push(await api.signup('sam', '4321'), READ);
    await page.goto('/');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    const daniRead = timelineOf([
      ['2026-10-14T09:00:00.000Z', { t: 'lesson.done', note: 'm11/aws-support-plans' }],
    ]);
    const daniId = daniRead[0]?.id ?? '';
    await seedEvents(page, daniRead);
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    await expect.poll(async () => (await api.eventsOf('dani')).map((e) => e.id)).toContain(daniId);
    // The server ends dani's session, as a new PIN from an admin does; the next sync, here on the page coming back
    // into view, finds out and shows the login screen on this page.
    expect((await api.call('POST', '/logout', { token: api.session?.token ?? '' })).status).toBe(200);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(h1(page, 'CCP Study')).toBeVisible();
    await expect(page.locator('.login-notice')).toContainText('Your session ended.');
    await markPage(page);
    await logIn(page, 'sam', '4321');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    expect(await samePage(page)).toBe(false);
    await syncedAs(page, 'sam');
    const local = await localIds(page);
    expect(local).toEqual(expect.arrayContaining(READ_IDS));
    expect(local).not.toContain(daniId);
    expect((await api.eventsOf('sam')).map((e) => e.id)).not.toContain(daniId);
  });
});

test.describe('the clocks of the site a login started here', () => {
  test.use({ timezoneId: 'UTC' });

  test.afterEach(async ({ page }) => {
    // A chunk request still in flight as the test ends must not fail it.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('the exam clock counts a mock down and settles it at its deadline', async ({ page, api }) => {
    await useSyntheticExam(page);
    await page.clock.install({ time: new Date(E2E_NOW) });
    await api.signup('sam', '4321');
    await page.goto('/#/s/mock/a');
    await markPage(page);
    await logIn(page, 'sam', '4321');
    await page.getByRole('button', { name: 'Start Mock A', exact: true }).click();
    await expect(page.locator('section.exam')).toBeVisible();
    const clock = page.locator('.exam-clock');
    await expect(clock).toHaveText(/^(90:00|89:5\d)$/);
    await page.clock.runFor(61_000);
    await expect(clock).toHaveText(/^88:5\d$/);
    await page.clock.fastForward('01:30:00');
    await page.clock.runFor(1000);
    await expect(h1(page, 'Mock A results')).toBeVisible();
    expect(await samePage(page)).toBe(true);
  });

  test('the minute clock starts at the moment of the login, not when the login screen loaded', async ({
    page,
    api,
  }) => {
    await useSyntheticIncidents(page);
    await page.clock.install({ time: at(DAY1) });
    const sam = await api.signup('sam', '4321');
    await page.goto('/');
    await expect(h1(page, 'CCP Study')).toBeVisible();
    // Module 2 read, so each study day offers one of the two made-up incidents, a different one on DAY1 and DAY2.
    const lessons = await lessonsOf(page, 2);
    const read = timelineOf(
      lessons.map((slug, i) => [
        at('2026-10-19', 9 + i).toISOString(),
        { t: 'lesson.done', note: `m02/${slug}` },
      ]),
    );
    await api.push(sam, read);
    // The login screen stays open into the next study day.
    await page.clock.fastForward(24 * 60 * 60 * 1000);
    await markPage(page);
    await logIn(page, 'sam', '4321');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    await expect.poll(() => localIds(page)).toEqual(expect.arrayContaining(read.map((e) => e.id)));
    await page.evaluate(() => {
      location.hash = '#/s/incident';
    });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(expectedOn(DAY2).title);
    expect(expectedOn(DAY2).title).not.toBe(expectedOn(DAY1).title);
    expect(await samePage(page)).toBe(true);
  });
});
