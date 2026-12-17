import { expect, type Locator, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, openProfile } from '../e2e/helpers.ts';

failOnPageProblems();

/** The first paragraph after the heading `name` in a Profile section. */
const lineUnder = (profile: Locator, name: string): Locator =>
  profile.getByRole('heading', { level: 3, name, exact: true }).locator('xpath=following-sibling::p[1]');

// Profile's Rank and Readiness sections each read their heading twice: "Rank" over "Rank Basic", and "Readiness" over
// "Readiness -", because they reused Home's lines, which have no heading above them.
test("a new account's Profile names its rank and readiness once, in the headings", async ({ page }) => {
  await page.goto('/');
  const profile = await openProfile(page);
  await expect(lineUnder(profile, 'Rank')).toHaveText('Basic');
  await expect(lineUnder(profile, 'Readiness')).toHaveText('-');
});
