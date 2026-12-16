/**
 * Keeps the logged-in user's event log and kv in step with the accounts API (api/src/index.ts), so their progress
 * follows them to any device and the admin page can read it. The log stays the source of truth in this browser, and
 * the app works offline as before: a sync runs a few seconds after each change, when the page hides or comes back,
 * when the connection returns, and every few minutes while the page is open.
 * Loaded once the log has loaded, through `import()`, so none of it sits in the initial bundle.
 */
import { effect, signal } from '@preact/signals';
import { PUSH_LIMIT, type SyncReply } from '../../api/src/protocol.ts';
import { StudyEvent } from '../../schemas/events.ts';
import { type ApiResult, api } from './api.ts';
import { events, kvRecords, mergeIn, resetAll } from './progress.ts';
import { endSession, NOTICE_KEY, SESSION_KEY, session } from './session.ts';
import type { SyncStatus } from './sync-lines.ts';
import {
  batchesOf,
  eventsToPush,
  freshSyncState,
  kvToPush,
  later,
  readSyncState,
  SYNC_KEY,
  type SyncState,
  writeSyncState,
} from './sync-plan.ts';

/** How long after a change the sync waits, so a burst of answers goes up as one request. */
export const DEBOUNCE_MS = 5000;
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
/** True while a reset swaps the log, so no sync pushes the log being replaced. */
let holding = false;
/** True once a count mismatch has had its full sync, so a mismatch that a full sync cannot fix never loops. */
let repaired = false;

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

/** Merges what the server sent; events that do not match the schema are left out. */
async function absorb(reply: SyncReply): Promise<void> {
  const pulled: StudyEvent[] = [];
  for (const raw of reply.events) {
    const parsed = StudyEvent.safeParse(raw);
    if (parsed.success) pulled.push(parsed.data);
  }
  for (const e of pulled) known.add(e.id);
  for (const [key, item] of Object.entries(reply.kv)) knownKv.set(key, item.updatedAt);
  if (pulled.length > 0 || Object.keys(reply.kv).length > 0) await mergeIn({ events: pulled, kv: reply.kv });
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
  if (wasFull) state = { ...state, cursor: 0 };
  const batches = batchesOf(eventsToPush(events.value, state, known), PUSH_LIMIT);
  const kv = kvToPush(kvRecords.value, state, knownKv);
  let reply: SyncReply | null = null;
  for (let i = 0; i < batches.length || reply?.more === true; i++) {
    const batch = batches[i] ?? [];
    const sentKv = i === 0 ? kv : {};
    const body = { epoch: state.epoch, after: state.cursor, events: batch, kv: sentKv };
    const keepalive = document.visibilityState === 'hidden' && JSON.stringify(body).length < KEEPALIVE_BYTES;
    const res = await api<SyncReply>('POST', '/sync', { token: s.token, body, keepalive });
    if (!res.ok) return failed(res, s.user);
    reply = res.data;
    for (const e of batch) known.add(e.id);
    for (const [key, item] of Object.entries(sentKv)) knownKv.set(key, item.updatedAt);
    await absorb(reply);
    state = {
      ...state,
      cursor: reply.cursor,
      pushedThrough: batch.reduce((top, e) => later(top, e.id), state.pushedThrough),
      kvPushedAt: Object.values(sentKv).reduce((top, item) => later(top, item.updatedAt), state.kvPushedAt),
    };
    writeSyncState(state);
  }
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
  return 'ok';
}

/** Syncs now, or joins the sync already running, which then runs once more to take in the latest changes. */
export function syncNow(): Promise<Outcome> {
  if (holding) return Promise.resolve('ok');
  if (running !== null) {
    again = true;
    return running;
  }
  const run = (async (): Promise<Outcome> => {
    let outcome: Outcome;
    do {
      again = false;
      outcome = await syncOnce();
    } while (again && outcome === 'ok');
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

let started = false;

/** Starts syncing for the logged-in user; the app calls it once the log has loaded. */
export function startSync(): void {
  if (started) return;
  started = true;
  void syncNow();
  effect(() => {
    // Read both signals, so any change wakes this up.
    void events.value;
    void kvRecords.value;
    if (pendingChanges() > 0) syncIn(DEBOUNCE_MS);
  });
  window.addEventListener('online', () => syncIn(0));
  document.addEventListener('visibilitychange', () => {
    // Coming back pulls what other devices pushed; a page that is hiding only has to push what is still here.
    if (document.visibilityState === 'visible' || pendingChanges() > 0) syncIn(0);
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') syncIn(0);
  }, PULL_EVERY_MS);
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
