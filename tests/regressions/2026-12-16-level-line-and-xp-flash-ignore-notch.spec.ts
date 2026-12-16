import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1 } from '../e2e/helpers.ts';

failOnPageProblems();

// An iPhone 13 on its side: 844 by 390, with the notch and the rounded corners 47 px in on each side.
test.use({ viewport: { width: 844, height: 390 } });

// The page gutters grew to clear the notch, but the level line and the XP flash kept 16 px, so the line started 31 px
// left of CCP and the flash stood outside the column, past Search.
test('in landscape on a notched phone, the level line and the XP flash line up with the page column', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'only Chromium can emulate safe-area insets');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {
    insets: { top: 0, left: 47, right: 47, bottom: 21 },
  });
  // Frozen timers keep the 600 ms XP flash on screen while it is measured.
  await page.clock.install();
  await page.goto('/');
  await expect(h1(page, HOME_TITLE)).toBeVisible();

  const edges = (selector: string) =>
    page.locator(selector).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { left: Math.round(box.left), right: Math.round(box.right) };
    });
  const brand = await edges('header.topbar .brand');
  const search = await edges('header.topbar .search');
  expect(brand.left).toBeGreaterThanOrEqual(47);
  const line = await edges('.level-line');
  expect(line.left).toBe(brand.left);
  expect(line.right).toBe(search.right);

  await page.goto('/#/s/check/m03/aws-lambda');
  const check = page.getByRole('button', { name: /^Check/ });
  for (let i = 0; i < 4 && (await check.isDisabled()); i += 1) await page.locator('.option').nth(i).click();
  await check.click();
  await expect(page.locator('.xp-flash')).toBeVisible();
  expect((await edges('.xp-flash')).right).toBe(search.right);
});
