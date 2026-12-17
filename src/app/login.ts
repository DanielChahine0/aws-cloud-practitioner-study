/** Logging in and signing up: the login screen's one action, loaded with that screen. */
import { PIN, type SessionReply, USERNAME } from '../../api/src/protocol.ts';
import { openDb } from '../store/idb.ts';
import { replaceStores } from '../store/replace.ts';
import { api } from './api.ts';
import { now } from './clock.ts';
import { NOTICE_KEY, startSession } from './session.ts';
import { freshSyncState, readSyncState, writeSyncState } from './sync-plan.ts';

export type Entry = 'login' | 'signup';

/** The problem with what was typed, before anything is sent, or null when it can be sent. */
export function entryProblem(username: string, pin: string): string | null {
  if (!USERNAME.test(username.trim().toLowerCase())) return 'A username is 3 to 20 letters, digits, - or _';
  if (!PIN.test(pin)) return 'A PIN is 4 digits';
  return null;
}

/** Empties this browser's log and kv, which belong to someone else's account or to one since reset. */
async function emptyLocalLog(): Promise<void> {
  const db = await openDb();
  try {
    await replaceStores(db, [], {});
  } finally {
    db.close();
  }
}

/**
 * Logs in or signs up, then starts the study site in place of the login screen (or reloads into it, see
 * `startSession`); returns the line to show when that failed.
 * A browser that has never synced keeps the progress it holds, which the first sync adds to the account, so a log
 * from before accounts carries over. A browser holding another user's log, or this user's from before a reset, drops
 * it first, before the site loads the log.
 */
export async function enter(entry: Entry, username: string, pin: string): Promise<string | null> {
  const problem = entryProblem(username, pin);
  if (problem !== null) return problem;
  const res = await api<SessionReply>('POST', `/${entry}`, {
    body: { username: username.trim().toLowerCase(), pin },
  });
  if (!res.ok) return res.error;
  const { user, token, admin, epoch } = res.data;
  const state = readSyncState();
  if (state === null) {
    writeSyncState(freshSyncState(user, epoch));
  } else if (state.user !== user || state.epoch !== epoch) {
    try {
      await emptyLocalLog();
    } catch {
      return "This browser's saved progress could not be cleared; close other tabs of the site and try again.";
    }
    writeSyncState(freshSyncState(user, epoch));
  }
  sessionStorage.removeItem(NOTICE_KEY);
  // The login screen may have been open for hours, and scrolled: the site starts at this moment and at the top of the
  // page, as a page load does.
  now.value = new Date();
  window.scrollTo(0, 0);
  if (!startSession({ user, token, admin })) location.reload();
  return null;
}
