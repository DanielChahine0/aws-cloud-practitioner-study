import type { Route } from '@playwright/test';
import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, type Page, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1 } from '../e2e/helpers.ts';

failOnPageProblems();

// As a reload begins, WebKit stops the page's loads, so an in-flight content fetch fails, and until the new page
// replaces this one it refuses to start any load but a `keepalive` one, logging each refusal as "Fetch API cannot load
// ... due to access control checks.". The site asks for its content index from an effect, a frame after it renders,
// which can be after the load event: `a backup exports, survives a wiped browser and imports once` reloads right after
// a `goto`, so once in a while that effect ran in the gap and the test failed on that line. Here the reload's new page
// is held back, so the old page stays in the gap for as long as the test needs.
test.skip(
  ({ browserName }) => browserName !== 'webkit',
  'only WebKit stops and refuses loads as a navigation begins',
);

/** Starts a reload and resolves once its new page is asked for; the old page stays, leaving, until the returned call. */
async function startHeldReload(page: Page): Promise<() => Promise<void>> {
  const site = new URL('/', page.url()).href;
  let asked: (route: Route) => void = () => {};
  const held = new Promise<Route>((resolve) => {
    asked = resolve;
  });
  await page.route(
    (url) => url.href === site,
    (route) => asked(route),
    { times: 1 },
  );
  const reload = page.reload();
  const route = await held;
  return async () => {
    await route.continue();
    await reload;
  };
}

test('the content index asked for as a reload begins loads without an error', async ({ page }) => {
  // The first page renders but runs none of its effects, the content index's among them, until the test lets go.
  // Playwright's clock cannot do this: it skips a page whose navigation is under way.
  const hold = await page.addInitScript(() => {
    const waiting: (() => void)[] = [];
    let holding = true;
    const later = window.setTimeout.bind(window);
    const nextFrame = window.requestAnimationFrame.bind(window);
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...rest: unknown[]) => {
      if (!holding) return later(handler, timeout, ...rest);
      waiting.push(() => later(handler, timeout, ...rest));
      return 0;
    }) as typeof window.setTimeout;
    window.requestAnimationFrame = (callback) => {
      if (!holding) return nextFrame(callback);
      waiting.push(() => nextFrame(callback));
      return 0;
    };
    (window as unknown as { letGo(): void }).letGo = () => {
      holding = false;
      for (const run of waiting.splice(0)) run();
    };
  });
  await page.goto('/');
  await hold.dispose();
  await expect(page.locator('main')).toHaveText('Loading');
  const release = await startHeldReload(page);
  // Preact runs effects a frame after a render, or 35 ms after at the latest, so they have run before this wait ends.
  await page.evaluate(() => {
    (window as unknown as { letGo(): void }).letGo();
    return new Promise<void>((done) => setTimeout(done, 200));
  });
  await release();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
});

test('a content index the reload cuts off is no load error on the leaving page', async ({ page }) => {
  let asked: (route: Route) => void = () => {};
  const held = new Promise<Route>((resolve) => {
    asked = resolve;
  });
  await page.route('**/content/index.*.json', (route) => asked(route), { times: 1 });
  await page.goto('/');
  const index = await held;
  const release = await startHeldReload(page);
  // WebKit stopped the index fetch as the reload began, before it asked for the new page. Locators wait for the
  // reload to finish, so the leaving page is read in place.
  const alert = await page.evaluate(async () => {
    await new Promise<void>((done) => setTimeout(done, 50));
    return document.querySelector('main [role="alert"]')?.textContent ?? null;
  });
  expect(alert).toBeNull();
  await index.continue();
  await release();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
});
