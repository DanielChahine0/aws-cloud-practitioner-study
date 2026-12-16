import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1 } from '../e2e/helpers.ts';

failOnPageProblems();

// Opening the sheet focused Close, the last thing in a list taller than a phone screen, so the sheet opened scrolled
// to its end and hid the title and the first shortcuts.
test('the help sheet opens at its title on a short screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto('/');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await page.locator('main h1').click();
  await page.keyboard.press('?');
  const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(sheet).toBeVisible();
  const title = sheet.getByRole('heading', { name: 'Keyboard shortcuts' });
  await expect(title).toBeFocused();
  await expect(title).toBeInViewport({ ratio: 1 });
  expect(await sheet.evaluate((el) => el.scrollTop)).toBe(0);
  // The list is taller than the screen, or this test would not tell.
  expect(await sheet.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});
