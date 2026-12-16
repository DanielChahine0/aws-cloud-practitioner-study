/**
 * What a sync sends: pure planning over the event log and kv, plus the sync state this browser keeps in localStorage.
 * Events are ULIDs, so the ones recorded since the last push sort after `pushedThrough`; a log that the server counts
 * differently is pushed whole once (`full`), which catches events that sort earlier, such as Already done's or a
 * merged backup's.
 */
import type { KvItem } from '../../api/src/protocol.ts';
import type { StudyEvent } from '../../schemas/events.ts';
import { KV_KEYS, type KvRecords } from '../store/kv.ts';

export const SYNC_KEY = 'ccp-sync';

export interface SyncState {
  /** The user whose log this browser holds. */
  user: string;
  /** The account's reset count when this browser last synced. */
  epoch: number;
  /** The server row this browser has pulled through. */
  cursor: number;
  /** The highest event id pushed. */
  pushedThrough: string;
  /** The newest `updatedAt` among the kv records pushed. */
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

/** `list` in runs of at most `size`; an empty list is one empty run, so a sync with nothing to push still pulls. */
export function batchesOf<T>(list: readonly T[], size: number): T[][] {
  if (list.length === 0) return [[]];
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
