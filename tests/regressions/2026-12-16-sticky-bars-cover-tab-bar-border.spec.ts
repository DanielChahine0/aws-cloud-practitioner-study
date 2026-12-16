import { expect, type Locator, type Page, test } from '../e2e/fixtures.ts';
import { failOnPageProblems } from '../e2e/helpers.ts';

failOnPageProblems();

// An iPhone SE screen, short enough that both pages scroll and their bars stick.
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
});

/** How far the bottom of `bar` sits below the top edge of the tab bar: 0 when they meet, positive when it covers. */
async function overlap(page: Page, bar: Locator): Promise<number> {
  const tabs = await page.getByRole('navigation', { name: 'Tabs' }).boundingBox();
  const box = await bar.boundingBox();
  if (tabs === null || box === null) throw new Error('a bar is not on the page');
  return Math.round((box.y + box.height - tabs.y) * 10) / 10;
}

// The sticky bars sat 49 px up, the height of a tab, while the tab bar was 50 px with its top line, so each bar hid
// that line.
test('the Check bar and the lab bar end exactly on the tab bar top line', async ({ page }) => {
  await page.goto('/#/s/check/m03/aws-lambda');
  const submit = page.locator('.submit-bar');
  await expect(submit.getByRole('button', { name: /^Check/ })).toBeVisible();
  expect(await overlap(page, submit)).toBe(0);

  await page.goto('/#/m/03');
  await page.locator('main a[href^="#/m/03/lab/"]').first().click();
  const lab = page.locator('.lab-actions');
  await expect(lab).toBeVisible();
  expect(await overlap(page, lab)).toBe(0);
});
