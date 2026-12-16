/** The Account section's sync line, apart from the sync itself, so it loads without a browser. */

export type SyncPhase = 'idle' | 'syncing' | 'offline' | 'error';

export interface SyncStatus {
  phase: SyncPhase;
  lastSyncAt: string | null;
  error: string | null;
}

const plural = (n: number, one: string, many: string): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** `Synced 5 min ago`, or what keeps the log from syncing, plus the changes still waiting. */
export function syncLine(status: SyncStatus, pending: number, now: Date): string {
  const waiting = pending > 0 ? `; ${plural(pending, 'change waits', 'changes wait')} to sync` : '';
  if (status.phase === 'syncing') return 'Syncing';
  if (status.phase === 'offline') return `Offline${waiting}`;
  if (status.phase === 'error') return `Sync failed: ${status.error ?? 'unknown problem'}${waiting}`;
  if (status.lastSyncAt === null) return `Not synced yet${waiting}`;
  const minutes = Math.floor((now.getTime() - Date.parse(status.lastSyncAt)) / 60_000);
  const ago = minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : 'over an hour ago';
  return `Synced ${ago}${waiting}`;
}
