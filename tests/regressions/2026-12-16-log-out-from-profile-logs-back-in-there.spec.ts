import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, type Page, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1, openProfile } from '../e2e/helpers.ts';

failOnPageProblems();
test.use({ signedIn: false });

async function logIn(page: Page): Promise<void> {
  await page.getByLabel('Username').fill('sam');
  await page.getByLabel('PIN', { exact: true }).fill('4321');
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
}

// Log out moved from a sheet over any page to the Profile page; the reload kept `#/profile`, so the next person to log
// in on this browser landed on Profile instead of Home.
test('logging in again after Log out on Profile starts at Home', async ({ page, api }) => {
  await api.signup('sam', '4321');
  await page.goto('/');
  await logIn(page);
  const profile = await openProfile(page);
  await profile.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(h1(page, 'CCP Study')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/');
  await logIn(page);
  expect(new URL(page.url()).hash).toBe('#/');
});
