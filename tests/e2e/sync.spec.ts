/**
 * When the sync sends, end to end (spec 8.5): an answer reaches the server as soon as it is stored, rather than after
 * a wait. The API is the real handler over an in-memory database (fixtures.ts); tests/unit/sync-send.test.ts covers
 * one request per burst, follow-ups, drafts and failures.
 */
import { DEFAULT_USER, expect, test } from './fixtures.ts';
import { failOnPageProblems, h1 } from './helpers.ts';
import { chunkFor, pickRight, shown } from './questions.ts';

failOnPageProblems();

test('an answer reaches the server as soon as it is stored', async ({ page, api }) => {
  await page.goto('/#/m/03/l/aws-lambda');
  await expect(h1(page, 'AWS Lambda')).toBeVisible();
  const questions = await chunkFor(page, 3);
  await page.goto('/#/s/check/m03/aws-lambda');
  const q = await shown(page, questions);
  await pickRight(page, q);
  await page.getByRole('button', { name: /^Check/ }).click();
  await expect(page.getByRole('button', { name: /^Next/ })).toBeFocused();
  // Well inside the 5 s a sync used to wait after each change.
  await expect
    .poll(async () => (await api.eventsOf(DEFAULT_USER)).some((e) => e.t === 'answer' && e.qid === q.id), {
      timeout: 3000,
    })
    .toBe(true);
});
