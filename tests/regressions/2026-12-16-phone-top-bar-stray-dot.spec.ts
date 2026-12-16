import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1 } from '../e2e/helpers.ts';
import { seedOneDue } from '../e2e/questions.ts';

failOnPageProblems();

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
});

// A phone moves the due count to the Review tab; with no streak, the dot that joined the count to the rank stayed,
// and the top bar read `· Basic`.
test('with concepts due and no streak, the phone top bar shows the rank without a leading dot', async ({
  page,
}) => {
  await page.goto('/');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await seedOneDue(page);
  await expect(page.getByRole('link', { name: 'Review, 1 due', exact: true })).toBeVisible();
  const dots = await page
    .locator('header.topbar .topbar-sep')
    .evaluateAll((els) => els.filter((el) => getComputedStyle(el).display !== 'none').length);
  expect(dots).toBe(0);
  await expect(page.locator('button.topbar-rank')).toBeVisible();
});
