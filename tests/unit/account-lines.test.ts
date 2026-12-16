import { describe, expect, it } from 'vitest';
import { type SyncStatus, syncLine } from '../../src/app/sync-lines.ts';

const NOW = new Date('2026-12-15T10:00:00.000Z');
const status = (patch: Partial<SyncStatus>): SyncStatus => ({
  phase: 'idle',
  lastSyncAt: null,
  error: null,
  ...patch,
});
const minutesAgo = (n: number): string => new Date(NOW.getTime() - n * 60_000).toISOString();

describe('syncLine', () => {
  it('reads Syncing while a sync runs, whatever is pending', () => {
    expect(syncLine(status({ phase: 'syncing' }), 3, NOW)).toBe('Syncing');
  });

  it('reads Offline, with the changes still waiting', () => {
    expect(syncLine(status({ phase: 'offline' }), 0, NOW)).toBe('Offline');
    expect(syncLine(status({ phase: 'offline' }), 1, NOW)).toBe('Offline; 1 change waits to sync');
    expect(syncLine(status({ phase: 'offline' }), 1200, NOW)).toBe('Offline; 1,200 changes wait to sync');
  });

  it('reads Sync failed with the error, or unknown problem without one', () => {
    expect(syncLine(status({ phase: 'error', error: 'The server failed' }), 2, NOW)).toBe(
      'Sync failed: The server failed; 2 changes wait to sync',
    );
    expect(syncLine(status({ phase: 'error' }), 0, NOW)).toBe('Sync failed: unknown problem');
  });

  it('reads Not synced yet before the first sync', () => {
    expect(syncLine(status({}), 0, NOW)).toBe('Not synced yet');
  });

  it('reads just now under a minute, N min ago up to 59, then over an hour ago', () => {
    expect(syncLine(status({ lastSyncAt: minutesAgo(0.5) }), 0, NOW)).toBe('Synced just now');
    expect(syncLine(status({ lastSyncAt: minutesAgo(1) }), 0, NOW)).toBe('Synced 1 min ago');
    expect(syncLine(status({ lastSyncAt: minutesAgo(59) }), 0, NOW)).toBe('Synced 59 min ago');
    expect(syncLine(status({ lastSyncAt: minutesAgo(60) }), 1, NOW)).toBe(
      'Synced over an hour ago; 1 change waits to sync',
    );
  });
});
