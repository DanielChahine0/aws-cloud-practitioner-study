import { LAZY_ERROR } from '../../src/app/screens/Lazy.tsx';
import { expect, test } from '../e2e/fixtures.ts';

// No failOnPageProblems here: the aborted chunk request logs a network error by design.

/*
 * The Progress sheet of this bug is the Profile page now, a lazy route screen, and the guard is the same: a chunk that
 * cannot load must never leave the keys locked. Recovery is the reload its line asks for: Chromium keeps a failed
 * dynamic import failed for the life of the page, so only a reload fetches the chunk again.
 */
const PROFILE_CHUNK = '**/assets/Profile-*.js';

test('a Profile chunk that cannot load says so in the page, the keys still work, and a reload recovers', async ({
  page,
}) => {
  await page.route(PROFILE_CHUNK, (route) => route.abort());
  await page.goto('/');
  await page.locator('button.topbar-rank').click();
  await expect(page).toHaveURL(/#\/profile$/);
  await expect(page.locator('main').getByRole('alert')).toHaveText(LAZY_ERROR);

  // No dialog stays open to hold the keys: the single-key shortcuts answer, and `g h` leaves the page.
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.locator('main').click();
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.keyboard.press('g');
  await page.keyboard.press('h');
  await expect(page).toHaveURL(/#\/$/);

  // Once the connection is back, a reload on Profile loads it. Playwright aborts a WebKit request through a Web
  // Inspector block, which WebKit's memory cache keeps across the reload, unlike a real network failure; so this step,
  // plain browser behaviour, runs on Chromium only.
  if (test.info().project.name !== 'chromium-desktop') return;
  await page.unroute(PROFILE_CHUNK);
  await page.goto('/#/profile');
  await page.reload();
  await expect(page.locator('main').getByRole('heading', { level: 2, name: 'Settings' })).toBeVisible();
});
