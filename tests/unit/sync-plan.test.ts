import { describe, expect, it } from 'vitest';
import type { StudyEvent } from '../../schemas/events.ts';
import {
  batchesOf,
  eventsToPush,
  freshSyncState,
  kvToPush,
  LOCAL_ONLY_KV,
  later,
  parseSyncState,
  readSyncState,
  SYNC_KEY,
  type SyncState,
  writeSyncState,
} from '../../src/app/sync-plan.ts';
import { KV_KEYS, type KvRecords } from '../../src/store/kv.ts';

/** A made-up `lesson.done` with the given ULID; only the id matters to the planner. */
const lesson = (id: string): StudyEvent => ({
  t: 'lesson.done',
  note: 'm01/bakery-ovens',
  id,
  at: '2026-12-15T10:00:00.000Z',
  tz: 0,
  day: '2026-12-15',
});

const id = (n: number): string => `01KCP${String(n).padStart(21, '0')}`;
const ids = (events: readonly StudyEvent[]): string[] => events.map((e) => e.id);

/** A state that has pushed through event 3 and the kv records of Dec 15, and is not full. */
const synced = (patch: Partial<SyncState> = {}): SyncState => ({
  ...freshSyncState('sam', 2),
  cursor: 40,
  pushedThrough: id(3),
  kvPushedAt: '2026-12-15T10:00:00.000Z',
  full: false,
  lastSyncAt: '2026-12-15T10:00:05.000Z',
  ...patch,
});

/** A Storage stand-in over a map, enough for the planner's read and write. */
class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>();
  get length(): number {
    return this.items.size;
  }
  clear(): void {
    this.items.clear();
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

describe('freshSyncState', () => {
  it('pushes everything and pulls from the start, for the user and epoch given', () => {
    expect(freshSyncState('sam', 3)).toEqual({
      user: 'sam',
      epoch: 3,
      cursor: 0,
      pushedThrough: '',
      kvPushedAt: '',
      full: true,
      lastSyncAt: null,
    });
  });
});

describe('parseSyncState', () => {
  it('reads a stored state back', () => {
    const state = synced();
    expect(parseSyncState(JSON.stringify(state))).toEqual(state);
  });

  it('defaults lastSyncAt to null when it is missing or not a string', () => {
    const { lastSyncAt: _, ...rest } = synced();
    expect(parseSyncState(JSON.stringify(rest))).toEqual({ ...rest, lastSyncAt: null });
    expect(parseSyncState(JSON.stringify({ ...rest, lastSyncAt: 5 }))?.lastSyncAt).toBeNull();
  });

  it('is null for nothing stored, bad JSON, JSON null and a state missing or mistyping a field', () => {
    expect(parseSyncState(null)).toBeNull();
    expect(parseSyncState('{')).toBeNull();
    expect(parseSyncState('null')).toBeNull();
    expect(parseSyncState('[]')).toBeNull();
    const state = synced() as unknown as Record<string, unknown>;
    for (const field of ['user', 'epoch', 'cursor', 'pushedThrough', 'kvPushedAt', 'full']) {
      const { [field]: _, ...missing } = state;
      expect(parseSyncState(JSON.stringify(missing)), `without ${field}`).toBeNull();
    }
    expect(parseSyncState(JSON.stringify({ ...state, epoch: '2' }))).toBeNull();
    expect(parseSyncState(JSON.stringify({ ...state, full: 'yes' }))).toBeNull();
  });
});

describe('readSyncState and writeSyncState', () => {
  it('keep the state under SYNC_KEY', () => {
    const storage = new MemoryStorage();
    expect(readSyncState(storage)).toBeNull();
    const state = synced();
    writeSyncState(state, storage);
    expect(storage.getItem(SYNC_KEY)).toBe(JSON.stringify(state));
    expect(readSyncState(storage)).toEqual(state);
  });

  it('read a damaged entry as no state', () => {
    const storage = new MemoryStorage();
    storage.setItem(SYNC_KEY, 'not json');
    expect(readSyncState(storage)).toBeNull();
  });
});

describe('eventsToPush', () => {
  const log = [1, 2, 3, 4, 5].map((n) => lesson(id(n)));

  it('sends only the events after pushedThrough, unless the state is full', () => {
    expect(ids(eventsToPush(log, synced(), new Set()))).toEqual([id(4), id(5)]);
    expect(ids(eventsToPush(log, synced({ full: true }), new Set()))).toEqual(ids(log));
    expect(ids(eventsToPush(log, freshSyncState('sam', 0), new Set()))).toEqual(ids(log));
    expect(eventsToPush(log, synced({ pushedThrough: id(5) }), new Set())).toEqual([]);
  });

  it('leaves out the ids known to be on the server, full or not', () => {
    const known = new Set([id(2), id(4)]);
    expect(ids(eventsToPush(log, synced(), known))).toEqual([id(5)]);
    expect(ids(eventsToPush(log, synced({ full: true }), known))).toEqual([id(1), id(3), id(5)]);
  });

  it('returns the events oldest first even when the log is out of order', () => {
    // An Already done event takes an old id but is appended at the end of the log.
    const appended = [lesson(id(4)), lesson(id(6)), lesson(id(5))];
    expect(ids(eventsToPush(appended, synced(), new Set()))).toEqual([id(4), id(5), id(6)]);
    const shuffled = [log[4], log[0], log[3], log[1], log[2]] as StudyEvent[];
    expect(ids(eventsToPush(shuffled, synced({ full: true }), new Set()))).toEqual(ids(log));
  });

  it('never sends an out-of-order event that sorts before the watermark: only a full sync catches it', () => {
    const late = [...log, lesson(id(0))];
    expect(ids(eventsToPush(late, synced(), new Set()))).toEqual([id(4), id(5)]);
    expect(ids(eventsToPush(late, synced({ full: true }), new Set()))[0]).toBe(id(0));
  });

  it('does not change the log it reads', () => {
    const appended = [lesson(id(6)), lesson(id(5))];
    eventsToPush(appended, synced(), new Set());
    expect(ids(appended)).toEqual([id(6), id(5)]);
  });
});

describe('kvToPush', () => {
  const kv: KvRecords = {
    [KV_KEYS.plan]: { value: { plan: 'free' }, updatedAt: '2026-12-14T09:00:00.000Z' },
    [KV_KEYS.currentLesson]: { value: 'm01/bakery-ovens', updatedAt: '2026-12-15T11:00:00.000Z' },
    [KV_KEYS.examAsk]: { value: 'dismissed', updatedAt: '2026-12-15T10:00:00.000Z' },
    [KV_KEYS.preMigration]: { value: { events: [], kv: {} }, updatedAt: '2026-12-16T00:00:00.000Z' },
    [KV_KEYS.schemaVersion]: { value: 1, updatedAt: '2026-12-16T00:00:00.000Z' },
  };

  it("keeps this browser's own storage records local", () => {
    expect([...LOCAL_ONLY_KV].sort()).toEqual([KV_KEYS.preMigration, KV_KEYS.schemaVersion].sort());
    const all = kvToPush(kv, synced({ full: true }), new Map());
    expect(Object.keys(all).sort()).toEqual([KV_KEYS.currentLesson, KV_KEYS.examAsk, KV_KEYS.plan].sort());
  });

  it('sends only the records changed after kvPushedAt, unless the state is full', () => {
    expect(kvToPush(kv, synced(), new Map())).toEqual({ [KV_KEYS.currentLesson]: kv[KV_KEYS.currentLesson] });
    expect(Object.keys(kvToPush(kv, freshSyncState('sam', 0), new Map()))).toHaveLength(3);
  });

  it('leaves out a version known to be on the server, but sends a newer one', () => {
    const known = new Map([[KV_KEYS.currentLesson, '2026-12-15T11:00:00.000Z']]);
    expect(kvToPush(kv, synced(), known)).toEqual({});
    const stale = new Map([[KV_KEYS.currentLesson, '2026-12-15T10:30:00.000Z']]);
    expect(Object.keys(kvToPush(kv, synced(), stale))).toEqual([KV_KEYS.currentLesson]);
    expect(Object.keys(kvToPush(kv, synced({ full: true }), known)).sort()).toEqual(
      [KV_KEYS.examAsk, KV_KEYS.plan].sort(),
    );
  });

  it('sends the records as stored, value and updatedAt', () => {
    expect(kvToPush(kv, synced({ full: true }), new Map())[KV_KEYS.plan]).toEqual({
      value: { plan: 'free' },
      updatedAt: '2026-12-14T09:00:00.000Z',
    });
  });
});

describe('batchesOf', () => {
  it('makes one empty batch of an empty list, so a sync with nothing to push still pulls', () => {
    expect(batchesOf([], 500)).toEqual([[]]);
  });

  it('splits a list into runs of at most the size, in order', () => {
    expect(batchesOf([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(batchesOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(batchesOf([1, 2], 5)).toEqual([[1, 2]]);
    const big = Array.from({ length: 1001 }, (_, i) => i);
    expect(batchesOf(big, 500).map((b) => b.length)).toEqual([500, 500, 1]);
    expect(batchesOf(big, 500).flat()).toEqual(big);
  });
});

describe('later', () => {
  it('takes the greater of two ids or times, and anything over the empty start', () => {
    expect(later(id(2), id(3))).toBe(id(3));
    expect(later(id(3), id(2))).toBe(id(3));
    expect(later('', id(1))).toBe(id(1));
    expect(later('2026-12-15T10:00:00.000Z', '')).toBe('2026-12-15T10:00:00.000Z');
    expect(later('', '')).toBe('');
  });
});
