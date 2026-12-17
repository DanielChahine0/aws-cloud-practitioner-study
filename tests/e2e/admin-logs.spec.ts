/**
 * The admin page asks the API once for every user's log (`GET /admin/logs`), where it used to ask once per user, one
 * request and one CORS preflight after another.
 */
import { timelineOf } from '../fixtures/events.ts';
import { API_URL, DEFAULT_USER, expect, test } from './fixtures.ts';
import { failOnPageProblems, h1, onPhone } from './helpers.ts';

failOnPageProblems();

test('loads every user with one request to the API', async ({ page, api }) => {
  const learners = ['amy', 'bob', 'cat'];
  for (const [i, name] of learners.entries()) {
    const session = await api.signup(name);
    await api.push(
      session,
      timelineOf([
        [`2026-10-1${i}T09:00:00.000Z`, { t: 'lesson.done', note: 'm01/what-is-cloud-computing' }],
      ]),
    );
  }
  const adminCalls: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (
      request.url().startsWith(API_URL) &&
      url.pathname.startsWith('/admin/') &&
      request.method() === 'GET'
    ) {
      adminCalls.push(`${url.pathname}${url.search}`);
    }
  });

  await page.goto('/#/admin');
  await expect(h1(page, 'Users')).toBeVisible();
  await expect(page.locator('.lede')).toHaveText('4 users · 0 studied in the last 7 days');
  for (const name of [...learners, DEFAULT_USER]) {
    const shown = onPhone(page)
      ? page.getByRole('heading', { name, exact: true })
      : page.getByRole('row', { name: new RegExp(`^${name}`) });
    await expect(shown).toBeVisible();
  }
  expect(adminCalls).toEqual(['/admin/logs']);
});
