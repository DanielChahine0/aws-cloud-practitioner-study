import { setTimeout as sleep } from 'node:timers/promises';
import { PULL_LIMIT, PUSH_LIMIT, type SessionReply } from '../../api/src/protocol.ts';
import type { NewEvent, StudyEvent } from '../../schemas/events.ts';
import { ENGINE_VERSION } from '../../src/engine/replay.ts';
import { DB_NAME, STORES } from '../../src/store/idb.ts';
import { KV_KEYS } from '../../src/store/kv.ts';
import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { API_URL, expect, type FakeApi, type Page, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1, openProfile } from '../e2e/helpers.ts';
import { chunkFor } from '../e2e/questions.ts';
import { timelineOf } from '../fixtures/events.ts';
import { answerOf, examStartOf, submitOf } from '../fixtures/memory.ts';

/**
 * A new device pulls a long log in pages of `PULL_LIMIT`, and merged each page into the log as it came.
 * Between pages the log held a boss whose start had arrived and whose submit had not, so the exam clock saw it open
 * past its deadline and settled it: a second submit and an answer for every item, which then synced to every device.
 * On the bench, logging in as a 3,580-event user pushed duplicate submits for a boss and a mock.
 * The same partial log stamped the engine version before the first pull, hiding the server's "Rules updated" line,
 * and showed a first-run Home until the pull landed.
 */
failOnPageProblems();
test.use({ signedIn: false });

const SID = '01JA00000000000000000000B1';

/**
 * Waits until this document has fetched the content index, whether the site fetched it after the login or the login
 * screen fetched it ahead.
 */
const indexFetched = (page: Page): Promise<void> =>
  expect
    .poll(() =>
      page.evaluate(() =>
        performance.getEntriesByType('resource').some((e) => /\/content\/index\.[^/]+\.json$/.test(e.name)),
      ),
    )
    .toBe(true);
const flag: NewEvent = { t: 'flag', qid: 'q-zzzzz1', qv: 1, reason: 'typo' };

async function logIn(page: Page): Promise<void> {
  await page.getByLabel('Username').fill('sam');
  await page.getByLabel('PIN', { exact: true }).fill('4321');
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
}

/** Stores a log in the account in pushes of `PUSH_LIMIT`, so the server's rows keep the log's order. */
async function store(api: FakeApi, sam: SessionReply, log: readonly StudyEvent[]): Promise<void> {
  for (let i = 0; i < log.length; i += PUSH_LIMIT) await api.push(sam, log.slice(i, i + PUSH_LIMIT));
}

/** The log in this browser's IndexedDB, without creating the database when the app has not made it yet. */
const localLog = (page: Page): Promise<StudyEvent[]> =>
  page.evaluate(
    ({ name, store }) =>
      new Promise<StudyEvent[]>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => resolve([]);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains(store)) {
            db.close();
            resolve([]);
            return;
          }
          const all = db.transaction(store).objectStore(store).getAll();
          all.onsuccess = () => {
            db.close();
            resolve(all.result as StudyEvent[]);
          };
          all.onerror = () => reject(all.error);
        };
      }),
    { name: DB_NAME, store: STORES.events },
  );

const ofBoss = (log: readonly StudyEvent[], t: StudyEvent['t'], phase?: string): StudyEvent[] =>
  log.filter(
    (e) =>
      e.t === t &&
      'sid' in e &&
      e.sid === SID &&
      (phase === undefined || ('phase' in e && e.phase === phase)),
  );

test('a new device pulling a log in pages never settles a boss the log already submitted', async ({
  page,
  api,
}) => {
  const sam = await api.signup('sam', '4321');
  await page.goto('/');
  const [first, second] = await chunkFor(page, 1);
  if (first === undefined || second === undefined) throw new Error('Module 1 has fewer than two questions');
  // The boss starts 10 rows before the first page ends and is answered and submitted, in time, on the second page.
  const start = Date.parse('2026-10-12T09:00:00.000Z');
  const iso = (ms: number): string => new Date(start + ms).toISOString();
  const before = PULL_LIMIT - 10;
  const items: (readonly [string, NewEvent])[] = [];
  for (let i = 0; i < before; i++) items.push([iso(i * 1000), flag]);
  const opened = before * 1000;
  items.push([
    iso(opened),
    examStartOf(SID, 'boss', [first.id, second.id], { scope: 'm01', deadline: iso(opened + 600_000) }),
  ]);
  for (let i = 1; i <= 20; i++) items.push([iso(opened + i * 1000), flag]);
  items.push([
    iso(opened + 240_000),
    answerOf({
      concept: first.concept,
      qid: first.id,
      qv: first.version,
      correct: true,
      sure: true,
      mode: 'boss',
      sid: SID,
    }),
  ]);
  items.push([iso(opened + 300_000), submitOf(SID, 'boss')]);
  const log = timelineOf(items);
  await store(api, sam, log);

  // Holds every page after the first until the exam clock has had its chance at the log the first page leaves.
  let reached: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${API_URL}/sync`, async (route) => {
    const request = route.request();
    const body = request.method() === 'POST' ? (request.postDataJSON() as { after?: number } | null) : null;
    if ((body?.after ?? 0) > 0) {
      reached();
      await released;
    }
    await route.fallback();
  });

  await logIn(page);
  await held;
  // The exam clock waits for the content index, since a settle needs it.
  await indexFetched(page);
  // The clock ticks at once and then every second, and a settle loads one module chunk: two seconds is ample for it
  // to write a second submit from the first page alone.
  await sleep(2_000);
  release();

  await expect.poll(async () => (await localLog(page)).length).toBeGreaterThanOrEqual(log.length);
  const local = await localLog(page);
  expect(ofBoss(local, 'session', 'submit')).toHaveLength(1);
  expect(ofBoss(local, 'answer')).toHaveLength(1);
  expect(local).toHaveLength(log.length);

  const profile = await openProfile(page);
  await profile.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect(profile.locator('.sync-line')).toHaveText('Synced just now');
  const server = await api.eventsOf('sam');
  expect(ofBoss(server, 'session', 'submit')).toHaveLength(1);
  expect(server).toHaveLength(log.length);
});

test('a first login stamps no engine version before its pull, so the server\'s "Rules updated" still shows', async ({
  page,
  api,
}) => {
  const sam = await api.signup('sam', '4321');
  const res = await api.call('POST', '/sync', {
    token: sam.token,
    body: {
      epoch: sam.epoch,
      after: 0,
      events: timelineOf([['2026-10-12T09:00:00.000Z', flag]]),
      kv: { [KV_KEYS.engineVersion]: { value: ENGINE_VERSION - 1, updatedAt: '2026-10-12T09:00:00.000Z' } },
    },
  });
  expect(res.status).toBe(200);
  await page.goto('/');
  await logIn(page);
  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await expect(page.getByText('Rules updated, progress recalculated.', { exact: true })).toBeVisible();
});

test('a first login shows Loading until its pull has ended, not a Home without the log', async ({
  page,
  api,
}) => {
  const sam = await api.signup('sam', '4321');
  await api.push(sam, timelineOf([['2026-10-12T09:00:00.000Z', flag]]));
  let reached: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${API_URL}/sync`, async (route) => {
    if (route.request().method() === 'POST') {
      reached();
      await released;
    }
    await route.fallback();
  });

  await page.goto('/');
  await logIn(page);
  await held;
  await indexFetched(page);
  // Long enough for a Home to show once the index is in; it must not, while the log still lacks the account's.
  await sleep(1_000);
  await expect(page.locator('main')).toHaveText('Loading');
  expect(await h1(page, HOME_TITLE).count()).toBe(0);
  release();

  await expect(h1(page, HOME_TITLE)).toBeVisible();
  await expect(page.locator('.next-block > *')).toBeVisible();
});
