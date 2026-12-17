import type { Page } from '@playwright/test';
import type { StudyEvent } from '../../schemas/events.ts';
import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { API_URL, expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1, seedEvents } from '../e2e/helpers.ts';
import { timelineOf } from '../fixtures/events.ts';

/**
 * Right after a login, the site waits for the first pull before it shows anything but Loading (App.tsx `catchUp`).
 * A server that took the request and never answered left Loading up for good: no API call had a time limit, and the
 * page offered no way on, not even Log out. A call now ends at `API_TIMEOUT_MS` as unreachable, a line under Loading
 * says so with Try again and Log out, and the site comes in as soon as the server answers a retry.
 */
failOnPageProblems();
test.use({ signedIn: false });

/** `API_TIMEOUT_MS` in src/app/api.ts and `RETRY_MS` in src/app/sync.ts, whose modules need a browser to load. */
const TIME_LIMIT_MS = 20_000;
const RETRY_MS = 5000;
const LINE = "Can't reach the server to load your progress. Trying again.";

test.afterEach(async ({ page }) => {
  // The requests the server never answered still wait in their handlers.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/** The API's /sync as the test runs it: no answer at all until `answering`. */
interface Server {
  answering: boolean;
  /** POST /sync requests that reached it. */
  syncs: number;
}

async function holdSyncs(page: Page): Promise<Server> {
  const server: Server = { answering: false, syncs: 0 };
  await page.route(`${API_URL}/sync`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    server.syncs += 1;
    if (!server.answering) await new Promise<never>(() => undefined);
    return route.fallback();
  });
  return server;
}

/**
 * Logs sam in on a fresh page whose first pull the server takes and never answers, and waits out the time limit.
 * `before` is a log this browser held from before accounts, which the login adds to sam's.
 */
async function logInToSilence(page: Page, server: Server, before: readonly StudyEvent[] = []): Promise<void> {
  await page.clock.install();
  await page.goto('/');
  if (before.length > 0) {
    await seedEvents(page, before);
    await page.reload();
  }
  await page.getByLabel('Username').fill('sam');
  await page.getByLabel('PIN', { exact: true }).fill('4321');
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect.poll(() => server.syncs).toBe(1);
  const main = page.locator('main');
  await expect(main).toHaveText('Loading');
  await page.clock.fastForward(TIME_LIMIT_MS - 1000);
  await expect(main).toHaveText('Loading');
  await page.clock.fastForward(1000);
  await expect(main.getByRole('status')).toHaveText(LINE);
}

test('a first pull the server never answers shows a line under Loading at the time limit, and the site once it answers', async ({
  page,
  api,
}) => {
  await api.signup('sam', '4321');
  const server = await holdSyncs(page);
  await logInToSilence(page, server);
  const main = page.locator('main');
  const loading = main.getByText('Loading', { exact: true });
  const line = main.getByRole('status');
  const tryAgain = main.getByRole('button', { name: 'Try again', exact: true });
  const logOut = main.getByRole('button', { name: 'Log out', exact: true });
  await expect(tryAgain).toBeVisible();
  await expect(logOut).toBeVisible();
  // Loading, the line and the buttons start at one left edge, one under the other, and the buttons share a row.
  const [a, b, c, d] = await Promise.all([loading, line, tryAgain, logOut].map((l) => l.boundingBox()));
  if (!a || !b || !c || !d) throw new Error('A part of the line has no box');
  expect(b.x).toBe(a.x);
  expect(c.x).toBe(a.x);
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
  expect(c.y).toBeGreaterThanOrEqual(b.y + b.height);
  expect(d.y).toBe(c.y);
  expect(d.x).toBeGreaterThan(c.x + c.width);
  await expect(h1(page, HOME_TITLE)).toHaveCount(0);

  // The retry armed by the failure goes once its wait is up, and this time the server answers.
  server.answering = true;
  await page.clock.fastForward(RETRY_MS);
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await expect(line).toHaveCount(0);
});

test('Try again syncs at once rather than at the retry, and brings the site in', async ({ page, api }) => {
  await api.signup('sam', '4321');
  const server = await holdSyncs(page);
  await logInToSilence(page, server);
  server.answering = true;
  // The clock stands still from here, so the retry's wait never ends: only Try again can send.
  await page.locator('main').getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  expect(server.syncs).toBeGreaterThanOrEqual(2);
});

test('Log out from under Loading goes back to the login screen without trying the server again', async ({
  page,
  api,
}) => {
  await api.signup('sam', '4321');
  const server = await holdSyncs(page);
  await logInToSilence(page, server);
  await page.locator('main').getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page.getByLabel('Username')).toBeVisible();
  expect(server.syncs).toBe(1);
});

test('Log out from under Loading asks first about changes not on the server, with focus on Cancel', async ({
  page,
  api,
}) => {
  await api.signup('sam', '4321');
  const server = await holdSyncs(page);
  const before = timelineOf([
    ['2026-10-12T09:00:00.000Z', { t: 'lesson.done', note: 'm01/what-is-the-cloud' }],
  ]);
  await logInToSilence(page, server, before);
  const main = page.locator('main');
  const logOut = main.getByRole('button', { name: 'Log out', exact: true });
  await logOut.click();
  await expect(main.locator('.import-preview')).toContainText(
    '1 change has not reached the server yet. Logging out now deletes it from this browser.',
  );
  // Preact moves focus after a frame, which the installed clock holds until it runs.
  await page.clock.runFor(100);
  await expect(main.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await main.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.clock.runFor(100);
  await expect(logOut).toBeFocused();
  await logOut.click();
  await main.getByRole('button', { name: 'Log out anyway', exact: true }).click();
  await expect(page.getByLabel('Username')).toBeVisible();
  expect(server.syncs).toBe(1);
});
