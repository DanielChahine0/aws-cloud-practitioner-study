import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1, openProfile } from '../e2e/helpers.ts';

failOnPageProblems();

// Profile's exam date field copied the saved date into its own state in an effect that also ran on mount, a frame
// after the field appeared. A date typed in that gap was wiped and Save stayed disabled: the CI runner's Playwright
// typed in it and failed `a change on one device reaches another device of the same user`. Here the date goes in as
// soon as the field is in the page, before any effect can run, so the gap is hit every time.
test('a date typed into Profile right as it opens stays in the field', async ({ page }) => {
  await page.addInitScript(() => {
    const typeAtOnce = (): void => {
      const field = document.querySelector<HTMLInputElement>('.profile input[type="date"]');
      if (field === null || field.dataset.typed === 'yes') return;
      field.dataset.typed = 'yes';
      field.value = '2027-01-20';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    new MutationObserver(typeAtOnce).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  const profile = await openProfile(page);
  const field = profile.getByLabel('Exam date');
  await expect(field).toHaveAttribute('data-typed', 'yes');
  // Effects run after the next paint; once a frame has passed, they have had their chance to wipe the field.
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 50))));
  await expect(field).toHaveValue('2027-01-20');
  await expect(profile.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
});
