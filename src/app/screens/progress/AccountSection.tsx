import { useState } from 'preact/hooks';
import { session } from '../../session.ts';
import { logOut, pendingChanges, syncNow, syncStatus } from '../../sync.ts';
import { syncLine } from '../../sync-lines.ts';

const plural = (n: number, one: string, many: string): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Who is logged in, how the sync stands, Log out, and for an admin the link to every user's progress. */
export function AccountSection() {
  const s = session.value;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  if (s === null) return null;
  const pending = pendingChanges();
  const out = (force: boolean): void => {
    setBusy(true);
    void logOut(force).then((result) => {
      // On success the page reloads into the login screen.
      setBusy(false);
      if (result === 'unsynced') setConfirm(true);
    });
  };
  return (
    <>
      <h3>Account</h3>
      <p class="progress-line">
        Logged in as <strong>{s.user}</strong>
      </p>
      <p class="muted sync-line" role="status">
        {syncLine(syncStatus.value, pending, new Date())}
      </p>
      {confirm ? (
        <div class="import-preview">
          <p>
            {plural(pendingChanges(), 'change has', 'changes have')} not reached the server yet. Logging out
            now deletes {pendingChanges() === 1 ? 'it' : 'them'} from this browser.
          </p>
          <p class="sheet-actions">
            <button class="button" type="button" disabled={busy} onClick={() => out(true)}>
              Log out anyway
            </button>
            <button class="link-button" type="button" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </p>
        </div>
      ) : (
        <p class="sheet-actions">
          <button class="button button-quiet" type="button" disabled={busy} onClick={() => void syncNow()}>
            Sync now
          </button>
          <button class="button button-quiet" type="button" disabled={busy} onClick={() => out(false)}>
            Log out
          </button>
          {s.admin && <a href="#/admin">Users</a>}
        </p>
      )}
    </>
  );
}
