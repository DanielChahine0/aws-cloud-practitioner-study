/**
 * Accounts end to end: the login screen, sign-up, a wrong PIN, sync between two devices, a browser from before
 * accounts, Log out, and the admin page. The API is the real handler over an in-memory database (fixtures.ts).
 */
import type { Locator, Page } from '@playwright/test';
import type { SessionReply } from '../../api/src/protocol.ts';
import { timelineOf } from '../fixtures/events.ts';
import { HOME_TITLE } from './exam-helpers.ts';
import { DEFAULT_USER, expect, test } from './fixtures.ts';
import { expectNoSidewaysScroll, h1, isCutOffSync, onPhone, openProfile, seedEvents } from './helpers.ts';

/**
 * Fails the test on an uncaught page error or a console error, except Chromium's own line for an answer with an error
 * status, which a wrong PIN or a refused request rightly gets.
 */
function failOnPageProblems(): void {
  let problems: string[] = [];
  test.beforeEach(({ page, browserName }) => {
    problems = [];
    page.on('console', (message) => {
      const text = message.text();
      if (
        message.type() === 'error' &&
        !text.startsWith('Failed to load resource') &&
        !isCutOffSync(text, browserName)
      ) {
        problems.push(`console error: ${text}`);
      }
    });
    page.on('pageerror', (error) => {
      if (!isCutOffSync(error.message, browserName)) problems.push(`page error: ${error.message}`);
    });
  });
  test.afterEach(() => {
    expect(problems, 'console errors and page errors during the test').toEqual([]);
  });
}

failOnPageProblems();

async function logIn(page: Page, username: string, pin: string, button = 'Log in'): Promise<void> {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('PIN', { exact: true }).fill(pin);
  await page.getByRole('button', { name: button, exact: true }).click();
}

/** Syncs from Profile and waits until nothing is left to send. */
async function syncFromProfile(profile: Locator): Promise<void> {
  await profile.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect(profile.locator('.sync-line')).toHaveText('Synced just now');
}

/** The events in this browser's IndexedDB log. */
const localEventCount = (page: Page): Promise<number> =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('ccp-study');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('events')) {
            db.close();
            resolve(0);
            return;
          }
          const count = db.transaction('events').objectStore('events').count();
          count.onsuccess = () => {
            db.close();
            resolve(count.result);
          };
          count.onerror = () => reject(count.error);
        };
      }),
  );

test.describe('logged out', () => {
  test.use({ signedIn: false });

  test('the site opens at the login screen, with only the brand in the top bar', async ({ page }) => {
    await page.goto('/#/m/03');
    await expect(h1(page, 'CCP Study')).toBeVisible();
    await expect(page).toHaveTitle('Log in · CCP');
    await expect(page.getByLabel('Username')).toBeFocused();
    await expect(page.locator('header.topbar')).toHaveText('CCP');
    await expect(page.getByRole('button', { name: /Search/ })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Missions' })).toHaveCount(0);
    // The study shortcuts stay off: `/` opens no palette.
    await page.locator('h1').click();
    await page.keyboard.press('/');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('Create account makes the account and opens the route asked for', async ({ page, api }) => {
    await page.goto('/#/m/03');
    await logIn(page, 'Sam_1', '4321', 'Create account');
    await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('CCP Study');
    await expect(page).toHaveURL(/#\/m\/03$/);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('ccp-session') ?? 'null'));
    expect(stored).toMatchObject({ user: 'sam_1', admin: false });
    expect((await api.call('POST', '/login', { body: { username: 'sam_1', pin: '4321' } })).status).toBe(200);
  });

  test('a taken username, a wrong PIN and a short PIN each say what is wrong', async ({ page, api }) => {
    await api.signup('sam', '4321');
    await page.goto('/');
    await logIn(page, 'sam', '9999', 'Create account');
    await expect(page.getByRole('alert')).toHaveText('That username is taken');
    await logIn(page, 'sam', '0000');
    await expect(page.getByRole('alert')).toHaveText('Wrong username or PIN');
    await logIn(page, 'sam', '12');
    await expect(page.getByRole('alert')).toHaveText('A PIN is 4 digits');
    await logIn(page, 'sam', '4321');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
  });

  test('a browser with progress from before accounts adds it to the account at the first login', async ({
    page,
    api,
  }) => {
    await page.goto('/');
    await expect(h1(page, 'CCP Study')).toBeVisible();
    const events = timelineOf([
      ['2026-10-12T09:00:00.000Z', { t: 'lesson.done', note: 'm01/what-is-cloud-computing' }],
      ['2026-10-13T09:00:00.000Z', { t: 'lesson.done', note: 'm03/aws-lambda' }],
    ]);
    await seedEvents(page, events);
    await logIn(page, 'kim', '2468', 'Create account');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    await expect
      .poll(async () => (await api.eventsOf('kim')).map((e) => e.id))
      .toEqual(events.map((e) => e.id));
  });

  test('Log out syncs, empties this browser and returns to the login screen', async ({ page, api }) => {
    await api.signup('sam', '4321');
    await page.goto('/');
    await logIn(page, 'sam', '4321');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    await seedEvents(
      page,
      timelineOf([['2026-10-12T09:00:00.000Z', { t: 'lesson.done', note: 'm03/aws-lambda' }]]),
    );
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    const { token } = (await page.evaluate(() =>
      JSON.parse(localStorage.getItem('ccp-session') ?? '{}'),
    )) as {
      token: string;
    };
    const profile = await openProfile(page);
    await expect(profile).toContainText('Logged in as sam');
    await profile.getByRole('button', { name: 'Log out', exact: true }).click();
    await expect(h1(page, 'CCP Study')).toBeVisible();
    expect(await localEventCount(page)).toBe(0);
    expect(await page.evaluate(() => localStorage.getItem('ccp-sync'))).toBeNull();
    expect(await api.eventsOf('sam')).toHaveLength(1);
    // The session is gone on the server too.
    const pull = await api.call('POST', '/sync', {
      token,
      body: { epoch: 0, after: 0, events: [], kv: {} },
    });
    expect(pull.status).toBe(401);
    // Logging back in brings the progress back from the server.
    await logIn(page, 'sam', '4321');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    await expect.poll(() => localEventCount(page)).toBe(1);
  });
});

test('a change on one device reaches another device of the same user', async ({ page, browser, api }) => {
  await page.goto('/');
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  const profile = await openProfile(page);
  await profile.getByLabel('Exam date').fill('2027-01-20');
  await profile.getByRole('button', { name: 'Save', exact: true }).click();
  await syncFromProfile(profile);

  const other = await browser.newContext();
  try {
    await api.connect(other, api.session as SessionReply);
    const phone = await other.newPage();
    await phone.goto('/');
    await expect(h1(phone, HOME_TITLE)).toBeVisible();
    const otherProfile = await openProfile(phone);
    await expect(otherProfile.getByLabel('Exam date')).toHaveValue('2027-01-20');
  } finally {
    await other.close();
  }
});

/** A user's card on the admin page, which a screen narrower than the table shows instead of their row. */
const userCard = (page: Page, user: string): Locator =>
  page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: user, exact: true }) });

/** The first two figures of a user, in the table's column order. */
const ADMIN_COLUMNS = ['Last studied', 'Lessons read'] as const;

/** A user's figure on the admin page: a cell of their row on a wide screen, the same figure in their card on a phone. */
function adminFigure(page: Page, user: string, label: (typeof ADMIN_COLUMNS)[number]): Locator {
  if (onPhone(page))
    return userCard(page, user).getByText(label, { exact: true }).locator('xpath=following-sibling::dd[1]');
  return page
    .getByRole('row', { name: new RegExp(`^${user}`) })
    .getByRole('cell')
    .nth(ADMIN_COLUMNS.indexOf(label));
}

test.describe('the admin page', () => {
  test('lists every user with their progress, and sets a forgotten PIN', async ({ page, api }) => {
    const sam = await api.signup('sam', '1111');
    await api.push(
      sam,
      timelineOf([
        ['2026-10-12T09:00:00.000Z', { t: 'lesson.done', note: 'm01/what-is-cloud-computing' }],
        ['2026-10-13T09:00:00.000Z', { t: 'lesson.done', note: 'm03/aws-lambda' }],
      ]),
    );
    await page.goto('/');
    await expect(h1(page, HOME_TITLE)).toBeVisible();
    const profile = await openProfile(page);
    await profile.getByRole('link', { name: 'Users', exact: true }).click();
    await expect(h1(page, 'Users')).toBeVisible();
    await expect(page.locator('.lede')).toHaveText('2 users · 0 studied in the last 7 days');
    await expect(adminFigure(page, 'sam', 'Last studied')).toHaveText('Oct 13');
    await expect(adminFigure(page, 'sam', 'Lessons read')).toHaveText(/^2\/\d+$/);
    await expect(adminFigure(page, DEFAULT_USER, 'Last studied')).toHaveText('Never');

    // The select's name is its label plus the user it shows.
    await page.getByRole('combobox', { name: /^User/ }).selectOption('sam');
    await page.getByLabel('New PIN').fill('2222');
    await page.getByRole('button', { name: 'Set PIN', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'PIN' })).toHaveText(
      'sam can now log in with the new PIN.',
    );
    expect((await api.call('POST', '/login', { body: { username: 'sam', pin: '1111' } })).status).toBe(401);
    expect((await api.call('POST', '/login', { body: { username: 'sam', pin: '2222' } })).status).toBe(200);
  });

  test('shows each user as a card where the table would not fit, and as a row where it does', async ({
    page,
    api,
  }) => {
    await api.signup('sam');
    await page.goto('/#/admin');
    await expect(h1(page, 'Users')).toBeVisible();
    const samCard = userCard(page, 'sam');
    if (onPhone(page)) {
      await expect(samCard).toBeVisible();
      await expect(page.locator('.admin-table')).toBeHidden();
      await expect(samCard.getByText('Level 1 · 0 XP', { exact: true })).toBeVisible();
      await expect(samCard.locator('dt')).toHaveText([
        'Last studied',
        'Lessons read',
        'Answers',
        'Streak',
        'Bosses',
        'Labs',
        'Readiness',
        'Best mock',
        'Joined',
      ]);
      await expect(adminFigure(page, 'sam', 'Last studied')).toHaveText('Never');
      await expectNoSidewaysScroll(page);
    } else {
      await expect(page.getByRole('row', { name: /^sam/ })).toBeVisible();
      await expect(samCard).toBeHidden();
      // A narrow window, or a zoomed one, gets the cards too, not a table to scroll sideways.
      await page.setViewportSize({ width: 600, height: 800 });
      await expect(samCard).toBeVisible();
      await expect(page.locator('.admin-table')).toBeHidden();
      await expectNoSidewaysScroll(page);
    }
  });

  test('stays closed to a user who is not an admin', async ({ browser, api }) => {
    const sam = await api.signup('sam');
    const other = await browser.newContext();
    try {
      await api.connect(other, sam);
      const page = await other.newPage();
      await page.goto('/#/admin');
      await expect(h1(page, 'Users')).toBeVisible();
      await expect(page.getByText('Only an admin can see this page.', { exact: true })).toBeVisible();
      await expect(page.getByRole('table')).toHaveCount(0);
    } finally {
      await other.close();
    }
  });
});
