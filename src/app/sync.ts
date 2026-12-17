/**
 * Keeps the logged-in user's event log and kv in step with the accounts API (api/src/index.ts), so their progress
 * follows them to any device and the admin page can read it. The log stays the source of truth in this browser, and
 * the app works offline as before: a sync runs as soon as a change is saved, when the page hides or comes back, when
 * the connection returns, and every few minutes while the page is open.
 * Loaded once the log has loaded, through `import()`, so none of it sits in the initial bundle.
 */
import { effect, signal } from '@preact/signals';
import { PUSH_LIMIT, type SyncReply } from '../../api/src/protocol.ts';
import { StudyEvent } from '../../schemas/events.ts';
import { mergeKv } from '../store/backup.ts';
import { ADR_KEY_PREFIX, KV_KEYS, type KvRecords } from '../store/kv.ts';
import { type ApiResult, api } from './api.ts';
import { events, kvRecords, mergeIn, resetAll } from './progress.ts';
import { endSession, NOTICE_KEY, SESSION_KEY, session } from './session.ts';
import type { SyncStatus } from './sync-lines.ts';
import {
  batchesOf,
  eventsToPush,
  freshSyncState,
  hasSynced,
  kvToPush,
  kvWatermark,
  pushedWatermark,
  readSyncState,
  SYNC_KEY,
  type SyncState,
  writeSyncState,
} from './sync-plan.ts';

/**
 * How long after a sync that failed or found no connection, and left changes unsent or the first pull still to come,
 * the sync tries again; the wait doubles with each failure in a row, up to `PULL_EVERY_MS`, so a server that is down
 * or out of its free requests is asked less and less often, and never once per change.
 */
export const RETRY_MS = 5000;
/** How often an open, visible page pulls what other devices pushed. */
export const PULL_EVERY_MS = 5 * 60_000;
/** A page that is hiding sends its last push with `keepalive`, which browsers cap at 64 KB. */
const KEEPALIVE_BYTES = 60_000;

export const SESSION_ENDED = 'Your session ended. Log in again to keep your progress in sync.';
export const RESET_OFFLINE =
  'Connect to the internet first: a reset deletes your progress on the server too.';

export const syncStatus = signal<SyncStatus>({
  phase: 'idle',
  lastSyncAt: readSyncState()?.lastSyncAt ?? null,
  error: null,
});

/** Event ids and kv versions this page load has seen on the server, so they are never pushed back. */
const known = new Set<string>();
const knownKv = new Map<string, string>();

type Outcome = 'ok' | 'offline' | 'failed' | 'ended';

let running: Promise<Outcome> | null = null;
let again = false;
/** The retry armed after a sync that failed, while one waits; changes made meanwhile go with it. */
let retry: ReturnType<typeof setTimeout> | undefined;
/** Syncs in a row that failed or found no connection, for the retry's backoff; a sync that succeeds resets it. */
let failures = 0;
/** True while a reset swaps the log, so no sync pushes the log being replaced. */
let holding = false;
/** True once a count mismatch has had its full sync, so a mismatch that a full sync cannot fix never loops. */
let repaired = false;
/** Settles `synced` once a sync has succeeded on this page load. */
let markSynced: () => void = () => undefined;
const synced = new Promise<void>((resolve) => {
  markSynced = resolve;
});

const setStatus = (patch: Partial<SyncStatus>): void => {
  syncStatus.value = { ...syncStatus.value, ...patch };
};

function stateFor(user: string): SyncState {
  const state = readSyncState();
  return state !== null && state.user === user ? state : freshSyncState(user, 0);
}

/** The events and kv records not on the server yet. */
export function pendingChanges(): number {
  const s = session.value;
  if (s === null) return 0;
  const state = stateFor(s.user);
  return (
    eventsToPush(events.value, state, known).length +
    Object.keys(kvToPush(kvRecords.value, state, knownKv)).length
  );
}

/** Merges what the server sent, every page at once; events that do not match the schema are left out. */
async function absorb(raw: readonly unknown[], kv: Readonly<KvRecords>): Promise<void> {
  const pulled: StudyEvent[] = [];
  for (const item of raw) {
    const parsed = StudyEvent.safeParse(item);
    if (parsed.success) pulled.push(parsed.data);
  }
  for (const e of pulled) known.add(e.id);
  for (const [key, item] of Object.entries(kv)) knownKv.set(key, item.updatedAt);
  if (pulled.length > 0 || Object.keys(kv).length > 0) await mergeIn({ events: pulled, kv });
}

/** The state with its watermarks moved past everything `known` to be on the server (sync-plan.ts). */
function settled(state: SyncState): SyncState {
  const now = new Date();
  return {
    ...state,
    pushedThrough: pushedWatermark(events.value, state, known, now),
    kvPushedAt: kvWatermark(kvRecords.value, state, knownKv, now),
  };
}

async function failed(res: Extract<ApiResult<unknown>, { ok: false }>, user: string): Promise<Outcome> {
  if (res.status === 0) {
    setStatus({ phase: 'offline', error: null });
    return 'offline';
  }
  if (res.status === 401) {
    endSession(SESSION_ENDED);
    return 'ended';
  }
  const epoch = (res.data as { epoch?: unknown } | null)?.epoch;
  if (res.status === 409 && typeof epoch === 'number') {
    // The account was reset on another device: this browser's log is from before the reset, so it goes too.
    await resetAll();
    known.clear();
    knownKv.clear();
    writeSyncState({ ...freshSyncState(user, epoch), full: false });
    again = true;
    return 'ok';
  }
  setStatus({ phase: 'error', error: res.error });
  return 'failed';
}

async function syncOnce(): Promise<Outcome> {
  const s = session.value;
  if (s === null) return 'ended';
  if (!navigator.onLine) {
    setStatus({ phase: 'offline', error: null });
    return 'offline';
  }
  setStatus({ phase: 'syncing' });
  let state = stateFor(s.user);
  const wasFull = state.full;
  // The row the next request pulls after. The stored cursor moves only once the pulled rows are in the log, so a sync
  // cut off partway pulls them again rather than skipping them.
  let after = wasFull ? 0 : state.cursor;
  const batches = batchesOf(eventsToPush(events.value, state, known), PUSH_LIMIT);
  const kv = kvToPush(kvRecords.value, state, knownKv);
  // Every page of the pull waits here until the last has arrived, then joins the log in one step: a log holding only
  // some of the pages shows a boss or mock open whose submit is on a later page, and the exam clock would settle it a
  // second time. One merge is also one replay rather than one per page.
  const pages: (readonly unknown[])[] = [];
  let pulledKv: KvRecords = {};
  let reply: SyncReply | null = null;
  for (let i = 0; i < batches.length || reply?.more === true; i++) {
    const batch = batches[i] ?? [];
    const sentKv = i === 0 ? kv : {};
    const body = { epoch: state.epoch, after, events: batch, kv: sentKv };
    const keepalive = document.visibilityState === 'hidden' && JSON.stringify(body).length < KEEPALIVE_BYTES;
    const res = await api<SyncReply>('POST', '/sync', { token: s.token, body, keepalive });
    if (!res.ok) return failed(res, s.user);
    reply = res.data;
    after = reply.cursor;
    pages.push(reply.events);
    // A later page holds the newer row of a key that changed while the pull ran.
    pulledKv = mergeKv(reply.kv, pulledKv);
    for (const e of batch) known.add(e.id);
    for (const [key, item] of Object.entries(sentKv)) knownKv.set(key, item.updatedAt);
    // What this request pushed is on the server whatever becomes of the rest of the sync.
    state = settled(state);
    writeSyncState(state);
  }
  await absorb(pages.flat(), pulledKv);
  // The pulled events count as on the server too, so a reload does not push them back.
  state = { ...settled(state), cursor: after };
  // The server should now hold exactly the events this browser has pushed or pulled; when it counts otherwise,
  // something sorted before `pushedThrough` or was missed, and one full sync sets it right.
  const unpushed = eventsToPush(events.value, state, known).length;
  const mismatch = reply !== null && reply.count !== events.value.length - unpushed;
  let repair = false;
  if (!mismatch) repaired = false;
  else if (repaired || wasFull) repaired = true;
  else {
    repaired = true;
    repair = true;
    again = true;
  }
  const at = new Date().toISOString();
  writeSyncState({ ...state, full: repair, lastSyncAt: at });
  setStatus({ phase: 'idle', lastSyncAt: at, error: null });
  markSynced();
  return 'ok';
}

/** Syncs now, or joins the sync already running, which then runs once more to take in the latest changes. */
export function syncNow(): Promise<Outcome> {
  if (holding) return Promise.resolve('ok');
  if (running !== null) {
    again = true;
    return running;
  }
  // This sync is the retry, or comes before it; when it fails, it arms the next one.
  clearTimeout(retry);
  retry = undefined;
  const run = (async (): Promise<Outcome> => {
    let outcome: Outcome;
    do {
      again = false;
      outcome = await syncOnce();
      // The changes made while it sent go in one more sync right after it; drafts alone wait for the next one.
    } while (outcome === 'ok' && (again || hasChangeToSend()));
    // Done, in the same step as the check above, so a change made from here on starts a sync of its own; no other
    // sync starts while this one runs, so `running` is this one.
    running = null;
    if (outcome === 'failed' || outcome === 'offline') {
      failures += 1;
      // The app waits for the first pull after a login (App.tsx), so that retries even with nothing to send.
      if (pendingChanges() > 0 || !hasSynced(readSyncState(), session.value?.user ?? '')) {
        retry = setTimeout(
          () => {
            retry = undefined;
            void syncNow();
          },
          Math.min(RETRY_MS * 2 ** (failures - 1), PULL_EVERY_MS),
        );
      }
    } else {
      failures = 0;
    }
    return outcome;
  })();
  running = run;
  const done = (): void => {
    if (running === run) running = null;
  };
  run.then(done, done);
  return run;
}

let timer: ReturnType<typeof setTimeout> | undefined;
function syncIn(ms: number): void {
  clearTimeout(timer);
  timer = setTimeout(() => void syncNow(), ms);
}

/**
 * kv records a screen saves while someone works rather than when they finish something: the open exam's draft, which
 * it saves on every tick of its clock, and the lab and ADR drafts. A change to one starts no sync of its own and goes
 * with the next sync (another change, hiding the page, the regular pull, Sync now or Log out), so an exam's clock
 * costs no request a second, and the answers and submit that end the exam go at once.
 */
const isDraft = (key: string): boolean =>
  key === KV_KEYS.examSession || key === KV_KEYS.labDrafts || key.startsWith(ADR_KEY_PREFIX);

/** True when the log holds a change that starts a sync of its own: an event, or a kv record other than a draft. */
function hasChangeToSend(): boolean {
  const s = session.value;
  if (s === null) return false;
  const state = stateFor(s.user);
  return (
    eventsToPush(events.value, state, known).length > 0 ||
    Object.keys(kvToPush(kvRecords.value, state, knownKv)).some((key) => !isDraft(key))
  );
}

/**
 * Sends a change as soon as it is saved: after the current task, so what one step writes together (a session's
 * submit and lesson, an exam's answers and submit) goes as one request. A change made while a sync is sending goes
 * in the one that `syncNow` runs right after it, so there is never more than one sync request in flight, and one
 * made while a retry waits goes with that retry, which it never moves.
 */
function changed(): void {
  if (running === null && retry === undefined) syncIn(0);
}

let started = false;

/**
 * Starts syncing for the logged-in user; the app calls it once the log has loaded. Resolves once a sync has succeeded,
 * which the app waits for right after a login (App.tsx); a sync that fails leaves it waiting for a retry that does.
 */
export function startSync(): Promise<void> {
  if (started) return synced;
  started = true;
  void syncNow();
  effect(() => {
    // Read both signals, so any change wakes this up.
    void events.value;
    void kvRecords.value;
    if (hasChangeToSend()) changed();
  });
  window.addEventListener('online', () => syncIn(0));
  document.addEventListener('visibilitychange', () => {
    // Coming back pulls what other devices pushed; a page that is hiding only has to push what is still here.
    if (document.visibilityState === 'visible' || pendingChanges() > 0) syncIn(0);
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') syncIn(0);
  }, PULL_EVERY_MS);
  return synced;
}

/** Pushes the whole log and kv at the next sync, after events that sort earlier arrived, such as a merged backup's. */
export function pushEverything(): void {
  const s = session.value;
  if (s === null) return;
  writeSyncState({ ...stateFor(s.user), full: true });
  syncIn(0);
}

/**
 * Deletes the user's progress on the server, then runs `local`, which empties or replaces the log in this browser, so
 * a reset or a Replace import holds on every device. Returns a line for the user when the server step failed, in
 * which case nothing changed.
 */
export async function resetEverywhere(local: () => Promise<unknown>): Promise<string | null> {
  const s = session.value;
  if (s === null) return null;
  holding = true;
  try {
    clearTimeout(timer);
    await running;
    const res = await api<{ epoch: number }>('POST', '/reset', { token: s.token });
    if (!res.ok) {
      if (res.status === 401) endSession(SESSION_ENDED);
      return res.status === 0 ? RESET_OFFLINE : res.error;
    }
    known.clear();
    knownKv.clear();
    writeSyncState(freshSyncState(s.user, res.data.epoch));
    await local();
    return null;
  } finally {
    holding = false;
    void syncNow();
  }
}

/**
 * Logs out: syncs first, and unless `force`, stops with `unsynced` when changes still could not reach the server.
 * Then it deletes this browser's copy of the log, so the next person to log in here starts from their own.
 */
export async function logOut(force: boolean): Promise<'unsynced' | 'done'> {
  const s = session.value;
  if (s === null) return 'done';
  if (!force) {
    await syncNow();
    if (pendingChanges() > 0) return 'unsynced';
  }
  holding = true;
  clearTimeout(timer);
  await api('POST', '/logout', { token: s.token });
  await resetAll();
  localStorage.removeItem(SYNC_KEY);
  // Straight to the reload, without ending the session in the signal: that would mount the login screen on this page
  // only for the reload to cancel its load.
  localStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(NOTICE_KEY);
  // The next login starts at Home, not on the Profile page this one logged out from.
  history.replaceState(null, '', '#/');
  location.reload();
  return 'done';
}
