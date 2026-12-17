import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTitle } from '../../ui/useTitle.ts';
import { loadIndexAhead } from '../content.ts';
import { type Entry, enter } from '../login.ts';
import { NOTICE_KEY } from '../session.ts';
import { readSyncState } from '../sync-plan.ts';

/** Why the last session ended, shown once. */
function takeNotice(): string | null {
  const notice = sessionStorage.getItem(NOTICE_KEY);
  sessionStorage.removeItem(NOTICE_KEY);
  return notice;
}

/**
 * The login screen, shown until someone logs in: a username and a 4-digit PIN, then Log in, or Create account for a
 * username that is not taken yet.
 */
export function Login() {
  const [notice] = useState(takeNotice);
  // After a session ends, the username of the log this browser still holds is filled in.
  const [username, setUsername] = useState(() => readSyncState()?.user ?? '');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState<Entry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const pinField = useRef<HTMLInputElement>(null);

  // The tab gets back the title it had before this screen as the screen goes, so a site starting in place after the
  // login shows the page's own title until its first screen sets one, as on a page load.
  useEffect(() => {
    const before = document.title;
    return () => {
      document.title = before;
    };
  }, []);
  useTitle('Log in');
  // A filled-in username starts the cursor on the PIN. It is placed as the screen is drawn, not a frame later as an
  // effect would, so on a slow device it never moves out of a field someone has already started typing in.
  useLayoutEffect(() => {
    (first.current?.value === '' ? first : pinField).current?.focus();
  }, []);
  // Home cannot show before the content index has loaded, so it loads while someone types.
  useEffect(loadIndexAhead, []);

  const go = (entry: Entry): void => {
    if (busy !== null) return;
    setBusy(entry);
    setError(null);
    void enter(entry, username, pin).then((problem) => {
      // On success the site takes this screen's place, or the page reloads; only a problem comes back to show.
      if (problem === null) return;
      setBusy(null);
      setError(problem);
    });
  };

  return (
    <div class="login">
      <h1>CCP Study</h1>
      <p class="lede">
        Log in with your username and 4-digit PIN. Your progress saves to your account, so it follows you to
        any device.
      </p>
      {notice !== null && (
        <p class="login-notice" role="status">
          {notice}
        </p>
      )}
      <form
        class="plan-form login-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          go('login');
        }}
      >
        <label class="date-field">
          Username
          <input
            ref={first}
            type="text"
            name="username"
            value={username}
            autocomplete="username"
            autocapitalize="none"
            spellcheck={false}
            maxLength={20}
            onInput={(event) => setUsername(event.currentTarget.value)}
          />
        </label>
        <label class="date-field">
          PIN
          <input
            ref={pinField}
            type="password"
            name="pin"
            value={pin}
            inputMode="numeric"
            autocomplete="current-password"
            pattern="[0-9]{4}"
            maxLength={4}
            onInput={(event) => setPin(event.currentTarget.value)}
          />
        </label>
        {error !== null && (
          <p class="import-error login-error" role="alert">
            {error}
          </p>
        )}
        <p class="sheet-actions login-actions">
          <button class="button" type="submit" disabled={busy !== null}>
            {busy === 'login' ? 'Logging in' : 'Log in'}
          </button>
          <button
            class="button button-quiet"
            type="button"
            disabled={busy !== null}
            onClick={() => go('signup')}
          >
            {busy === 'signup' ? 'Creating account' : 'Create account'}
          </button>
        </p>
      </form>
      <p class="muted login-help">
        New here? Pick a username and a PIN, then press Create account. Forgot your PIN? Ask Dani to set a new
        one.
      </p>
    </div>
  );
}
