import type { Route } from '@playwright/test';
import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, type Page, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1 } from '../e2e/helpers.ts';

failOnPageProblems();

// As a reload begins, WebKit stops the page's loads, `import()` among them, so a lazy screen whose code was still
// loading failed, and the page being left showed "This screen could not load" until the new page replaced it.
// The content files had the same fault (2026-12-16-content-load-on-leaving-page-errors.spec.ts); both now ask
// `pageLeaving` (src/app/leaving.ts) before they call a load failed.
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

test('a lazy screen whose code the reload cuts off shows no load error on the leaving page', async ({
  page,
}) => {
  await page.goto('/');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  let asked: (route: Route) => void = () => {};
  const held = new Promise<Route>((resolve) => {
    asked = resolve;
  });
  await page.route('**/assets/Mocks-*.js', (route) => asked(route), { times: 1 });
  await page.evaluate(() => {
    location.hash = '#/s/mock';
  });
  const chunk = await held;
  const release = await startHeldReload(page);
  // WebKit stopped the screen's import as the reload began, before it asked for the new page. Locators wait for the
  // reload to finish, so the leaving page is read in place.
  const alert = await page.evaluate(async () => {
    await new Promise<void>((done) => setTimeout(done, 50));
    return document.querySelector('main [role="alert"]')?.textContent ?? null;
  });
  expect(alert).toBeNull();
  await chunk.continue().catch(() => {});
  await release();
  await expect(h1(page, 'Mock exams')).toBeVisible();
});
