import { expect, type Locator, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, openProfile } from '../e2e/helpers.ts';

failOnPageProblems();

/** The corners of the 44 px square centred on `target` that a tap there does not reach. */
async function missedCorners(target: Locator): Promise<string[]> {
  return target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    const missed: string[] = [];
    for (const [dx, dy] of [
      [-21, -21],
      [21, -21],
      [-21, 21],
      [21, 21],
    ] as const) {
      const hit = document.elementFromPoint(x + dx, y + dy);
      if (hit === null || !el.contains(hit)) missed.push(`${dx},${dy} hits ${hit?.tagName ?? 'nothing'}`);
    }
    return missed;
  });
}

// On a touch screen the buttons and fields were 36 px tall and the top bar items and crumbs narrower or shorter than
// a fingertip, under the 44 px of spec 7.5.
test('on a touch screen every control on Profile takes a 44 px tap', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit-mobile', 'the 44 px rule is for touch screens');
  await page.goto('/');
  const profile = await openProfile(page);
  for (const name of ['Sync now', 'Log out', 'Export a backup', 'Save', 'Reset all progress']) {
    const box = await profile.getByRole('button', { name, exact: true }).boundingBox();
    expect(box?.height, name).toBeGreaterThanOrEqual(44);
  }
  const date = await profile.locator('.date-field input').boundingBox();
  expect(date?.height, 'the exam date field').toBeGreaterThanOrEqual(44);

  for (const [name, target] of [
    ['the brand', page.locator('header.topbar .brand')],
    ['the rank', page.locator('button.topbar-rank')],
    ['the Home crumb', profile.locator('.crumbs a', { hasText: 'Home' })],
    ['the Users link', profile.getByRole('link', { name: 'Users', exact: true })],
  ] as const) {
    await target.scrollIntoViewIfNeeded();
    expect(await missedCorners(target), name).toEqual([]);
  }
});
