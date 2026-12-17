/**
 * What a sync sends: pure planning over the event log and kv, plus the sync state this browser keeps in localStorage.
 * Events are ULIDs, so the ones recorded since the last sync sort after `pushedThrough`; a log that the server counts
 * differently is pushed whole once (`full`), which catches events that sort earlier, such as Already done's or a
 * merged backup's.
 */
import type { KvItem } from '../../api/src/protocol.ts';
import type { StudyEvent } from '../../schemas/events.ts';
import { KV_KEYS, type KvRecords } from '../store/kv.ts';
import { encodeTime } from '../store/ulid.ts';

export const SYNC_KEY = 'ccp-sync';

export interface SyncState {
  /** The user whose log this browser holds. */
  user: string;
  /** The account's reset count when this browser last synced. */
  epoch: number;
  /** The server row this browser has pulled through. */
  cursor: number;
  /** An event id such that every event up to it is on the server: pushed, or pulled from it. */
  pushedThrough: string;
  /** An `updatedAt` such that every kv record up to it is on the server, as `pushedThrough` for events. */
  kvPushedAt: string;
  /** Push the whole log and kv and pull from the start, once. */
  full: boolean;
  lastSyncAt: string | null;
}

/** The state of a browser that has never synced this user's account: it pushes all it holds and pulls everything. */
export function freshSyncState(user: string, epoch: number): SyncState {
  return { user, epoch, cursor: 0, pushedThrough: '', kvPushedAt: '', full: true, lastSyncAt: null };
}

export function parseSyncState(text: string | null): SyncState | null {
  if (text === null) return null;
  try {
    const s = JSON.parse(text) as Partial<SyncState> | null;
    if (
      s === null ||
      typeof s.user !== 'string' ||
      typeof s.epoch !== 'number' ||
      typeof s.cursor !== 'number' ||
      typeof s.pushedThrough !== 'string' ||
      typeof s.kvPushedAt !== 'string' ||
      typeof s.full !== 'boolean'
    ) {
      return null;
    }
    return { ...(s as SyncState), lastSyncAt: typeof s.lastSyncAt === 'string' ? s.lastSyncAt : null };
  } catch {
    return null;
  }
}

export function readSyncState(storage: Storage = localStorage): SyncState | null {
  return parseSyncState(storage.getItem(SYNC_KEY));
}

export function writeSyncState(state: SyncState, storage: Storage = localStorage): void {
  storage.setItem(SYNC_KEY, JSON.stringify(state));
}

/** kv records that describe this browser's own storage, never another device's. */
export const LOCAL_ONLY_KV: ReadonlySet<string> = new Set([KV_KEYS.preMigration, KV_KEYS.schemaVersion]);

export const later = (a: string, b: string): string => (a > b ? a : b);

const byId = (a: StudyEvent, b: StudyEvent): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The events the server may lack, oldest first: every event when `full`, else those after `pushedThrough`; either way
 * without the ids `known` to be on the server already this page load.
 */
export function eventsToPush(
  events: readonly StudyEvent[],
  state: SyncState,
  known: ReadonlySet<string>,
): StudyEvent[] {
  return events.filter((e) => !known.has(e.id) && (state.full || e.id > state.pushedThrough)).sort(byId);
}

/**
 * The kv records the server may lack: all of them when `full`, else those changed after `kvPushedAt`; either way
 * without this browser's own storage records and the versions `known` to be on the server already.
 */
export function kvToPush(
  kv: Readonly<KvRecords>,
  state: SyncState,
  known: ReadonlyMap<string, string>,
): Record<string, KvItem> {
  const out: Record<string, KvItem> = {};
  for (const [key, record] of Object.entries(kv)) {
    if (LOCAL_ONLY_KV.has(key) || known.get(key) === record.updatedAt) continue;
    if (state.full || record.updatedAt > state.kvPushedAt) out[key] = record;
  }
  return out;
}

/**
 * Where `pushedThrough` can move once `known` holds what this page load pushed and pulled: to the newest event such
 * that every event up to it is on the server, short of the oldest one still to push. Events pulled from the server
 * count, so a reload never pushes them back. It stays before `now`, so whatever this browser records next sorts after
 * it; an event from a device whose clock runs ahead stays above it, and is at most pushed back once after a reload.
 */
export function pushedWatermark(
  events: readonly StudyEvent[],
  state: SyncState,
  known: ReadonlySet<string>,
  now: Date,
): string {
  const next = eventsToPush(events, state, known)[0]?.id;
  const cap = encodeTime(now.getTime());
  let top = state.pushedThrough;
  for (const e of events) {
    if (e.id > top && e.id < cap && (next === undefined || e.id < next)) top = e.id;
  }
  return top;
}

/**
 * Where `kvPushedAt` can move once `known` holds the kv versions this page load pushed and pulled, by the same rule as
 * `pushedWatermark`: to the newest `updatedAt` with every record up to it on the server, short of the oldest record
 * still to push, and before `now`.
 */
export function kvWatermark(
  kv: Readonly<KvRecords>,
  state: SyncState,
  known: ReadonlyMap<string, string>,
  now: Date,
): string {
  const next = Object.values(kvToPush(kv, state, known))
    .map((record) => record.updatedAt)
    .sort()[0];
  const cap = now.toISOString();
  let top = state.kvPushedAt;
  for (const [key, { updatedAt }] of Object.entries(kv)) {
    if (LOCAL_ONLY_KV.has(key) || updatedAt <= top || updatedAt >= cap) continue;
    if (next === undefined || updatedAt < next) top = updatedAt;
  }
  return top;
}

/**
 * True once this browser has finished a sync of `user`'s account since logging in. Until then its log lacks what the
 * server holds, so the app waits for that first pull instead of acting on part of the log.
 */
export function hasSynced(state: SyncState | null, user: string): boolean {
  return state !== null && state.user === user && state.lastSyncAt !== null;
}

/** `list` in runs of at most `size`; an empty list is one empty run, so a sync with nothing to push still pulls. */
export function batchesOf<T>(list: readonly T[], size: number): T[][] {
  if (list.length === 0) return [[]];
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
