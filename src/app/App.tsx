import { effect, signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ENGINE_VERSION } from '../engine/replay.ts';
import { KV_KEYS } from '../store/kv.ts';
import { closeOnBackdrop } from '../ui/backdrop.ts';
import { startClock } from './clock.ts';
import { index, loadError, loadIndex } from './content.ts';
import { examTick, openExam } from './exam-clock.ts';
import { useKeyboard } from './keyboard.ts';
import { pageLeaving } from './leaving.ts';
import { rankUp, watchRanks } from './memory.ts';
import { events, initStore, kvRecords, progress, saveError, storeReady, writeKv } from './progress.ts';
import { toHash } from './router.ts';
import { LAZY_ERROR, lazyScreen } from './screens/Lazy.tsx';
import { ProfileScreen, preloadRunner, Screen } from './screens/Screen.tsx';
import { TabBar } from './screens/TabBar.tsx';
import { TopBar } from './screens/TopBar.tsx';
import { session } from './session.ts';
import { exam, navigate, type Overlay, overlay, route } from './state.ts';
import { hasSynced, readSyncState } from './sync-plan.ts';
import { rankUpLine, rulesLine } from './topbar.ts';

// The search palette's, the Help sheet's and the Profile page's code stays out of the initial bundle (spec 2.10); the
// app fetches all three once the log has loaded, so search, the save-error banner's Export (on Profile) and the `?`
// sheet work offline on a first visit too.
const Palette = lazyScreen(
  () => import('./screens/Palette.tsx').then((m) => m.Palette),
  sheetLoadError('palette', 'Search'),
);
const Help = lazyScreen(
  () => import('./screens/Help.tsx').then((m) => m.Help),
  sheetLoadError('help', 'Keyboard shortcuts'),
);

// The login screen loads only for someone logged out, and sync once the log has loaded (src/app/session.ts).
const Login = lazyScreen(() => import('./screens/Login.tsx').then((m) => m.Login));

/** Logged out, the login screen; logged in, the study site. */
export function App() {
  return session.value === null ? <LoggedOut /> : <Site />;
}

/** The login screen under a top bar that holds only the brand, so nothing acts on a log before someone logs in. */
function LoggedOut() {
  return (
    <>
      <header class="topbar">
        <div class="topbar-inner">
          <span class="brand">CCP</span>
        </div>
      </header>
      <main id="main" class="page" tabIndex={-1}>
        <Login />
      </main>
    </>
  );
}

/** The shell: the top bar, the screen for the route once the content index has loaded, the tab bar on a phone, and the open dialog. */
function Site() {
  useEffect(() => {
    loadIndex();
    preloadRunner();
    // Decided before the log loads, so a Home without it never shows for a moment first.
    awaitsPull.value = !hasSynced(readSyncState(), session.peek()?.user ?? '');
    void initStore(catchUp).then(() => {
      Palette.preload();
      ProfileScreen.preload();
      Help.preload();
    });
    return startClock();
  }, []);
  useEffect(() => watchRanks(), []);
  useExamTicker();
  useKeyboard();
  return (
    <>
      <TopBar />
      <SaveError />
      <RulesUpdated />
      <RankUp />
      <main id="main" class="page" tabIndex={-1}>
        <Body />
      </main>
      <TabBar />
      {overlay.value === 'palette' && <Palette />}
      {overlay.value === 'help' && <Help />}
    </>
  );
}

/**
 * True when this page load has not synced the account yet, so the store waits for that first pull (`catchUp`) and the
 * screens show `FirstPull` until then, rather than a Home without the account's log whose Next and hexes then jump.
 */
const awaitsPull = signal(false);

type Sync = typeof import('./sync.ts');

/** The sync's code once `catchUp` has loaded it, for `FirstPull`, or `failed` when it could not load. */
const syncCode = signal<Sync | 'failed' | null>(null);

/**
 * Starts the sync once the log has loaded. Until this browser's first sync of the account has succeeded, its log lacks
 * what the server holds, so the store waits for it: nothing settles an exam, stamps the rules or offers an incident
 * from part of a log, and then has it sync to every device. Once this browser has synced, Home never waits on the API.
 */
function catchUp(): Promise<unknown> {
  const first = import('./sync.ts').then(
    (m) => {
      syncCode.value = m;
      return m.startSync();
    },
    () => {
      // A load the leaving page cut off is no failure to show: the next page loads the sync again.
      if (!pageLeaving()) syncCode.value = 'failed';
      // Without its code the first pull cannot come on this page load, so the store waits until a reload.
      return new Promise<never>(() => undefined);
    },
  );
  return awaitsPull.peek() ? first : Promise.resolve();
}

/** The line under Loading once the first pull after a login has failed; the sync keeps trying (sync.ts). */
const PULL_TROUBLE = "Can't reach the server to load your progress. Trying again.";

/**
 * Loading, while the first pull after a login has not landed. Once a try has failed, a line under it says so, with Try
 * again, which syncs at once instead of at the next retry, and Log out, so nobody is stuck on a device they did not
 * mean to use. The line stays through the retries that follow rather than coming and going with each.
 */
function FirstPull() {
  const code = syncCode.value;
  const sync = typeof code === 'object' ? code : null;
  const phase = sync?.syncStatus.value.phase;
  const failed = useRef(false);
  if (phase === 'offline' || phase === 'error') failed.current = true;
  const shown = sync !== null && failed.current;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  // Focus goes to Cancel as the question opens, since logging out from it deletes changes, and back to Log out after.
  const cancel = useRef<HTMLButtonElement>(null);
  const logOutButton = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (confirm) cancel.current?.focus();
    else if (asked.current) logOutButton.current?.focus();
    asked.current = confirm;
  }, [confirm]);
  // The pull just failed, so Log out goes without another try first, which could only keep this waiting; changes not on
  // the server yet ask first, as on Profile.
  const out = (): void => {
    setBusy(true);
    void sync?.logOut(true).then(() => setBusy(false));
  };
  const pending = confirm ? (sync?.pendingChanges() ?? 0) : 0;
  return (
    <>
      <p class="muted">Loading</p>
      {code === 'failed' && <p role="alert">{LAZY_ERROR}</p>}
      <p class="muted sync-line" role="status">
        {shown ? PULL_TROUBLE : ''}
      </p>
      {shown &&
        (confirm ? (
          <div class="import-preview">
            <p>
              {pending.toLocaleString('en-US')} {pending === 1 ? 'change has' : 'changes have'} not reached
              the server yet. Logging out now deletes {pending === 1 ? 'it' : 'them'} from this browser.
            </p>
            <p class="sheet-actions">
              <button class="button" type="button" disabled={busy} onClick={out}>
                Log out anyway
              </button>
              <button ref={cancel} class="link-button" type="button" onClick={() => setConfirm(false)}>
                Cancel
              </button>
            </p>
          </div>
        ) : (
          <p class="sheet-actions">
            <button
              class="button button-quiet"
              type="button"
              disabled={busy}
              onClick={() => void sync?.syncNow()}
            >
              Try again
            </button>
            <button
              ref={logOutButton}
              class="button button-quiet"
              type="button"
              disabled={busy}
              onClick={() => ((sync?.pendingChanges() ?? 0) > 0 ? setConfirm(true) : out())}
            >
              Log out
            </button>
          </p>
        ))}
    </>
  );
}

/**
 * The exam clock: while any boss or mock is open, wherever the route is, ticks `examTick` every second and settles the
 * exam once its deadline has passed, also for an exam already past it when the log loads (spec 4.3).
 * It waits for the content index too, which loads on its own fetch, since a settle needs it to find the questions.
 */
function useExamTicker(): void {
  useEffect(
    () =>
      effect(() => {
        if (!storeReady.value || index.value === null) return;
        const open = openExam(progress.value);
        if (open === null || open.deadline === null) return;
        const { sid } = open;
        const deadline = Date.parse(open.deadline);
        const tick = (): void => {
          const at = Date.now();
          examTick.value = at;
          if (at >= deadline) void settle(sid, new Date(at));
        };
        tick();
        const timer = setInterval(tick, 1000);
        return () => clearInterval(timer);
      }),
    [],
  );
}

/** Settles an exam past its deadline; the settle's code loads on first use, and a failed load retries next tick. */
const settle = (sid: string, at: Date): Promise<unknown> =>
  import('./exam-settle.ts').then(
    (m) => m.settleExam(sid, at),
    () => false,
  );

const openProfile = (): void => navigate(toHash({ kind: 'profile' }));

/** The banner of spec 8.1 while writes fail; the log still lives in memory, so an export saves it. */
function SaveError() {
  const message = saveError.value;
  if (message === null) return null;
  return (
    <div class="banner" role="alert">
      <span>{message}</span>
      <button class="button" type="button" onClick={openProfile}>
        Export
      </button>
    </div>
  );
}

/**
 * A sheet or the palette whose code cannot load: a closable dialog, so closing it gives the keys back and the next
 * open tries the load again.
 */
function sheetLoadError(sheet: Overlay, title: string) {
  return function SheetLoadError() {
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => {
      const el = dialog.current;
      if (el !== null && !el.open) el.showModal();
    }, []);
    return (
      <dialog
        ref={dialog}
        class="sheet"
        aria-labelledby={`${sheet}-title`}
        onClose={() => {
          if (overlay.value === sheet) overlay.value = null;
        }}
        onMouseDown={(event) => closeOnBackdrop(event.currentTarget, event)}
      >
        <div class="sheet-body">
          <h2 id={`${sheet}-title`}>{title}</h2>
          <p role="alert">{LAZY_ERROR}</p>
          <form method="dialog">
            <button class="button" type="submit">
              Close
            </button>
          </form>
        </div>
      </dialog>
    );
  };
}

const stampEngine = (): void => {
  void writeKv(KV_KEYS.engineVersion, ENGINE_VERSION);
};

/** The one line of spec 8.2 after `ENGINE_VERSION` changes; an empty log takes the new version silently. */
function RulesUpdated() {
  const state = rulesLine({
    ready: storeReady.value,
    stored: kvRecords.value[KV_KEYS.engineVersion]?.value,
    events: events.value.length,
  });
  useEffect(() => {
    if (state === 'stamp') stampEngine();
  }, [state]);
  if (state !== 'show') return null;
  return (
    <div class="banner banner-info" role="status">
      <span>Rules updated, progress recalculated.</span>
      <button class="link-button" type="button" onClick={stampEngine}>
        Dismiss
      </button>
    </div>
  );
}

/** The one promotion line of spec 3.4; Dismiss writes `rankSeen`, so neither a reload nor a replay brings it back. */
function RankUp() {
  const up = storeReady.value ? rankUp.value : null;
  if (up === null || exam.value !== null) return null;
  return (
    <div class="banner banner-info" role="status">
      <span>{rankUpLine(up)}</span>
      <button class="link-button" type="button" onClick={() => void writeKv(KV_KEYS.rankSeen, up.id)}>
        Dismiss
      </button>
    </div>
  );
}

function Body() {
  // Right after a login, every route waits for the first pull (`catchUp`).
  if (awaitsPull.value && !storeReady.value) return <FirstPull />;
  const error = loadError.value;
  const idx = index.value;
  if (error !== null) return <p role="alert">{error}</p>;
  if (idx === null) return <p class="muted">Loading</p>;
  return <Screen route={route.value} idx={idx} />;
}
