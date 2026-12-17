import { describe, expect, it } from 'vitest';
import type { StudyEvent } from '../../schemas/events.ts';
import {
  freshSyncState,
  hasSynced,
  kvWatermark,
  pushedWatermark,
  type SyncState,
} from '../../src/app/sync-plan.ts';
import { KV_KEYS, type KvRecords } from '../../src/store/kv.ts';
import { encodeTime } from '../../src/store/ulid.ts';

/** A made-up `lesson.done` made at minute `n` of Dec 15, 10:00 UTC; only its id matters to the planner. */
const lesson = (n: number): StudyEvent => ({
  t: 'lesson.done',
  note: 'm01/bakery-ovens',
  id: idAt(n),
  at: minute(n),
  tz: 0,
  day: '2026-12-15',
});
const minute = (n: number): string => new Date(Date.UTC(2026, 11, 15, 10, n)).toISOString();
const idAt = (n: number): string => `${encodeTime(Date.parse(minute(n)))}${'0'.repeat(16)}`;
/** The clock when the watermark is taken: minute 30. */
const NOW = new Date(minute(30));

const synced = (patch: Partial<SyncState> = {}): SyncState => ({
  ...freshSyncState('sam', 0),
  full: false,
  lastSyncAt: minute(0),
  ...patch,
});

describe('pushedWatermark', () => {
  const log = [1, 2, 3, 4, 5].map(lesson);

  it('moves to the newest event once every event is known to be on the server, pulled or pushed', () => {
    const known = new Set(log.map((e) => e.id));
    expect(pushedWatermark(log, synced(), known, NOW)).toBe(idAt(5));
    expect(pushedWatermark(log, synced({ full: true }), known, NOW)).toBe(idAt(5));
  });

  it('stops short of the oldest event still to push', () => {
    const known = new Set([idAt(1), idAt(2), idAt(4), idAt(5)]);
    expect(pushedWatermark(log, synced(), known, NOW)).toBe(idAt(2));
    expect(pushedWatermark(log, synced({ pushedThrough: idAt(3) }), known, NOW)).toBe(idAt(5));
  });

  it('counts the events up to pushedThrough as on the server, unless the state is full', () => {
    expect(pushedWatermark(log, synced({ pushedThrough: idAt(3) }), new Set([idAt(4)]), NOW)).toBe(idAt(4));
    expect(pushedWatermark(log, synced({ full: true }), new Set([idAt(2), idAt(3)]), NOW)).toBe('');
  });

  it('never moves back', () => {
    expect(pushedWatermark(log, synced({ pushedThrough: idAt(4) }), new Set(), NOW)).toBe(idAt(4));
  });

  it('stays before now, so an event from a clock that runs ahead is pushed back rather than one recorded next skipped', () => {
    const ahead = [...log, lesson(45)];
    const known = new Set(ahead.map((e) => e.id));
    const mark = pushedWatermark(ahead, synced(), known, NOW);
    expect(mark).toBe(idAt(5));
    // What this browser records next, at minute 30 or later, sorts after the watermark.
    expect(idAt(30) > mark).toBe(true);
    expect(pushedWatermark(ahead, synced(), known, new Date(minute(46)))).toBe(idAt(45));
  });
});

describe('kvWatermark', () => {
  const record = (n: number) => ({ value: n, updatedAt: minute(n) });
  const kv: KvRecords = {
    [KV_KEYS.plan]: record(1),
    [KV_KEYS.examAsk]: record(2),
    [KV_KEYS.currentLesson]: record(3),
    [KV_KEYS.schemaVersion]: record(20),
  };
  const all = new Map(Object.entries(kv).map(([key, r]) => [key, r.updatedAt]));

  it("moves to the newest record known to be on the server, leaving out this browser's own storage records", () => {
    expect(kvWatermark(kv, synced(), all, NOW)).toBe(minute(3));
  });

  it('stops short of the oldest record still to push, and never moves back', () => {
    const known = new Map([...all].filter(([key]) => key !== KV_KEYS.examAsk));
    expect(kvWatermark(kv, synced(), known, NOW)).toBe(minute(1));
    expect(kvWatermark(kv, synced({ kvPushedAt: minute(2) }), known, NOW)).toBe(minute(3));
    expect(kvWatermark(kv, synced({ kvPushedAt: minute(9) }), new Map(), NOW)).toBe(minute(9));
  });

  it('stays before now', () => {
    const ahead: KvRecords = { ...kv, [KV_KEYS.lastExportAt]: record(45) };
    const known = new Map(Object.entries(ahead).map(([key, r]) => [key, r.updatedAt]));
    expect(kvWatermark(ahead, synced(), known, NOW)).toBe(minute(3));
  });
});

describe('hasSynced', () => {
  it('is true only once a sync of this user has ended', () => {
    expect(hasSynced(null, 'sam')).toBe(false);
    expect(hasSynced(freshSyncState('sam', 0), 'sam')).toBe(false);
    expect(hasSynced(synced(), 'kim')).toBe(false);
    expect(hasSynced(synced(), 'sam')).toBe(true);
  });
});
