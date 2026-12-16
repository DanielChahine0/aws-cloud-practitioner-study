/**
 * The phone tab bar (spec 7.2) and the Profile page (spec 7.3): five icon tabs at 480 px and narrower, named for screen
 * readers, that mark the tab you are under; the wide top bar keeps the same links instead.
 */
import { HOME_TITLE, useSyntheticExam } from './exam-helpers.ts';
import { expect, type Page, test } from './fixtures.ts';
import { expectNoSidewaysScroll, failOnPageProblems, h1, openProfile } from './helpers.ts';
import { seedOneDue } from './questions.ts';

failOnPageProblems();

const tabs = (page: Page) => page.getByRole('navigation', { name: 'Tabs' });

test.describe('on a phone', () => {
  test.skip(({ isMobile }) => !isMobile, 'the tab bar shows at phone width only');

  test('shows five named tabs, and the top bar keeps only the brand, the streak and the rank', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    const bar = tabs(page);
    await expect(bar).toBeVisible();
    const names = await bar
      .locator('.tab')
      .evaluateAll((els) => els.map((el) => el.querySelector('.visually-hidden')?.textContent ?? ''));
    expect(names).toEqual(['Home', 'Review', 'Search', 'Missions', 'Profile']);
    for (const name of ['Home', 'Review', 'Missions', 'Profile'])
      await expect(bar.getByRole('link', { name, exact: true })).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Search', exact: true })).toBeVisible();
    // The avatar is the first letter of the username, hidden from screen readers, which read the name Profile.
    await expect(bar.locator('.avatar')).toHaveText('D');
    await expect(bar.locator('.tab-badge')).toHaveCount(0);

    const top = page.locator('header.topbar');
    await expect(top.getByRole('link', { name: 'Missions', exact: true })).toBeHidden();
    await expect(top.getByRole('link', { name: 'Profile', exact: true })).toBeHidden();
    await expect(top.getByRole('button', { name: /Search/ })).toBeHidden();
    await expectNoSidewaysScroll(page);

    // The bar sits on the bottom edge of the screen, over the page.
    const box = await bar.boundingBox();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeCloseTo(page.viewportSize()?.height ?? 0, 0);
  });

  test('Review carries the due count in a badge and in its name', async ({ page }) => {
    await page.goto('/');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    await seedOneDue(page);
    const review = tabs(page).getByRole('link', { name: 'Review, 1 due', exact: true });
    await expect(review).toBeVisible();
    await expect(review.locator('.tab-badge')).toHaveText('1');
    await review.click();
    await expect(page).toHaveURL(/#\/s\/review$/);
    await expect(review).toHaveAttribute('aria-current', 'page');
  });

  test('marks the tab you are under: page at its root, true deeper in its stack', async ({ page }) => {
    const bar = tabs(page);
    const current = (name: string) => bar.getByRole('link', { name, exact: true });
    await page.goto('/');
    await expect(current('Home')).toHaveAttribute('aria-current', 'page');
    await expect(current('Profile')).not.toHaveAttribute('aria-current');

    await page.goto('/#/m/03');
    await expect(page.locator('main h1')).toBeVisible();
    await expect(current('Home')).toHaveAttribute('aria-current', 'true');

    await current('Missions').click();
    await expect(h1(page, 'Missions')).toBeVisible();
    await expect(current('Missions')).toHaveAttribute('aria-current', 'page');
    await expect(current('Home')).not.toHaveAttribute('aria-current');

    await current('Profile').click();
    await expect(page).toHaveURL(/#\/profile$/);
    await expect(current('Profile')).toHaveAttribute('aria-current', 'page');

    // The admin page sits under Profile, which links to it.
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    await expect(h1(page, 'Users')).toBeVisible();
    await expect(current('Profile')).toHaveAttribute('aria-current', 'true');
  });

  test('Search opens the palette over the page', async ({ page }) => {
    await page.goto('/#/m/03');
    await expect(page.locator('main h1')).toBeVisible();
    await tabs(page).getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByPlaceholder('Search lessons, concepts and terms')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/m\/03$/);
  });

  test('the sticky Check bar of a lesson check rides above the tab bar', async ({ page }) => {
    await page.goto('/#/s/check/m03/aws-lambda');
    const submit = page.locator('.submit-bar');
    await expect(submit.getByRole('button', { name: /^Check/ })).toBeVisible();
    const bar = await tabs(page).boundingBox();
    const above = await submit.boundingBox();
    expect(bar).not.toBeNull();
    expect(above).not.toBeNull();
    expect((above?.y ?? 0) + (above?.height ?? 0)).toBeLessThanOrEqual((bar?.y ?? 0) + 0.5);
    await expect(submit.getByRole('button', { name: /^Check/ })).toBeInViewport({ ratio: 1 });
    await expectNoSidewaysScroll(page);
  });

  test('a running mock hides the tab bar, since its focus bar keeps the due count out of sight', async ({
    page,
  }) => {
    await useSyntheticExam(page);
    await page.goto('/#/s/mock/a');
    await expect(tabs(page)).toBeVisible();
    await page.getByRole('button', { name: 'Start Mock A', exact: true }).click();
    await expect(page.locator('section.exam #stem')).toBeFocused();
    await expect(page.locator('header.topbar.focus')).toBeVisible();
    await expect(tabs(page)).toHaveCount(0);
  });
});

test.describe('on a wide screen', () => {
  test.skip(({ isMobile }) => isMobile, 'the top bar holds the links at desktop width');

  test('has no tab bar, and the top bar links Missions, Profile and Search', async ({ page }) => {
    await page.goto('/');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    await expect(tabs(page)).toBeHidden();
    const top = page.locator('header.topbar');
    await expect(top.getByRole('link', { name: 'Missions', exact: true })).toBeVisible();
    await expect(top.getByRole('link', { name: 'Profile', exact: true })).toBeVisible();
    await expect(top.getByRole('button', { name: /^Search/ })).toBeVisible();
  });

  test('g then p goes to Profile', async ({ page }) => {
    await page.goto('/#/m/03');
    await page.locator('main h1').click();
    await page.keyboard.press('g');
    await page.keyboard.press('p');
    await expect(page).toHaveURL(/#\/profile$/);
    await expect(page).toHaveTitle('Profile · CCP');
  });
});

test('Profile opens on a head like a social profile, then Progress, then Settings', async ({ page }) => {
  await page.goto('/');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  const profile = await openProfile(page);
  const head = profile.locator('.profile-head');
  await expect(head.locator('.avatar-large')).toHaveText('D');
  await expect(head.getByRole('heading', { level: 1 })).toHaveText('dani');
  await expect(head.locator('.profile-standing')).toHaveText(/^Level \d+ · \S/);
  await expect(head.locator('.profile-stats dt')).toHaveText(['answers', 'lessons read', 'day streak']);
  await expect(head.locator('.profile-stats dd')).toHaveText(['0', '0', '0']);
  await expect(profile.getByRole('heading', { level: 2 })).toHaveText(['Progress', 'Settings']);
  await expectNoSidewaysScroll(page);
});
