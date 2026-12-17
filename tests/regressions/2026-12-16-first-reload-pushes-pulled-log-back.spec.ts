import type { SyncRequest } from '../../api/src/protocol.ts';
import { ENGINE_VERSION } from '../../src/engine/replay.ts';
import { KV_KEYS } from '../../src/store/kv.ts';
import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { API_URL, expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1, openProfile } from '../e2e/helpers.ts';
import { timelineOf } from '../fixtures/events.ts';

/**
 * A pull only remembered the events it brought in memory, and `pushedThrough` moved only when this browser pushed.
 * So the first reload after a login pushed the whole log back to the server it came from: 881 events and 907 D1 rows
 * read for the typical user, and on the phone profile that sync ran from 1.3 to 3.0 s. The kv records came back too.
 */
failOnPageProblems();
test.use({ signedIn: false });

test('the first reload after a login sends nothing back that the server sent', async ({ page, api }) => {
  const sam = await api.signup('sam', '4321');
  const at = '2026-10-12T09:00:00.000Z';
  const res = await api.call('POST', '/sync', {
    token: sam.token,
    body: {
      epoch: sam.epoch,
      after: 0,
      events: timelineOf([
        [at, { t: 'flag', qid: 'q-zzzzz1', qv: 1, reason: 'typo' }],
        ['2026-10-13T09:00:00.000Z', { t: 'flag', qid: 'q-zzzzz2', qv: 1, reason: 'other' }],
        ['2026-10-14T09:00:00.000Z', { t: 'settings', patch: { examDate: '2027-01-20' } }],
      ]),
      kv: {
        [KV_KEYS.engineVersion]: { value: ENGINE_VERSION, updatedAt: at },
        [KV_KEYS.examAsk]: { value: 'dismissed', updatedAt: at },
      },
    },
  });
  expect(res.status).toBe(200);

  await page.goto('/');
  await page.getByLabel('Username').fill('sam');
  await page.getByLabel('PIN', { exact: true }).fill('4321');
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  const profile = await openProfile(page);
  await profile.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect(profile.locator('.sync-line')).toHaveText('Synced just now');

  const sent: SyncRequest[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === `${API_URL}/sync`) {
      sent.push(request.postDataJSON() as SyncRequest);
    }
  });
  const synced = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url() === `${API_URL}/sync`,
  );
  await page.reload();
  await synced;
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.flatMap((body) => body.events.map((e) => e.id))).toEqual([]);
  expect(sent.flatMap((body) => Object.keys(body.kv))).toEqual([]);
  expect(await api.eventsOf('sam')).toHaveLength(3);
});
