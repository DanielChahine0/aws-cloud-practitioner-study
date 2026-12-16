import { useEffect, useState } from 'preact/hooks';
import type { AdminUser } from '../../../api/src/protocol.ts';
import type { ContentIndex } from '../../../schemas/chunks.ts';
import { StudyEvent } from '../../../schemas/events.ts';
import { studyDay, tzOffset } from '../../engine/day.ts';
import { Breadcrumbs } from '../../ui/Breadcrumbs.tsx';
import { useTitle } from '../../ui/useTitle.ts';
import { percentCell, readinessCell, summarize, type UserSummary, usersLine } from '../admin.ts';
import { api } from '../api.ts';
import { shortDate } from '../dates.ts';
import { entryProblem } from '../login.ts';
import { memoryContent } from '../memory.ts';
import { contentRefs } from '../progress.ts';
import { endSession, session } from '../session.ts';
import { SESSION_ENDED } from '../sync.ts';

type Load = { step: 'loading' } | { step: 'error'; message: string } | { step: 'done'; rows: UserSummary[] };

const count = (n: number): string => n.toLocaleString('en-US');

/** Every account with its progress replayed from its log; the API checks that the caller is an admin. */
async function loadRows(token: string): Promise<Load> {
  const refs = contentRefs.value;
  const content = memoryContent.value;
  if (refs === null || content === null) return { step: 'loading' };
  const users = await api<AdminUser[]>('GET', '/admin/users', { token });
  if (!users.ok) {
    if (users.status === 401) endSession(SESSION_ENDED);
    return { step: 'error', message: users.error };
  }
  const now = new Date();
  const rows: UserSummary[] = [];
  for (const user of users.data) {
    const log = await api<unknown[]>('GET', `/admin/events?user=${encodeURIComponent(user.name)}`, { token });
    if (!log.ok) return { step: 'error', message: log.error };
    const events: StudyEvent[] = [];
    for (const raw of log.data) {
      const parsed = StudyEvent.safeParse(raw);
      if (parsed.success) events.push(parsed.data);
    }
    rows.push(summarize(user, events, { refs, content, now, tz: tzOffset(now) }));
  }
  return { step: 'done', rows };
}

/** The admin page (`#/admin`): who the users are and how far each has got. */
export function Admin({ idx }: { idx: ContentIndex }) {
  useTitle('Users');
  const s = session.value;
  const [load, setLoad] = useState<Load>({ step: 'loading' });
  const [round, setRound] = useState(0);
  const ready = contentRefs.value !== null && memoryContent.value !== null;

  const token = s?.admin ? s.token : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh bumps `round` to load the table again
  useEffect(() => {
    if (token === null || !ready) return;
    let live = true;
    setLoad({ step: 'loading' });
    void loadRows(token).then((next) => {
      if (live) setLoad(next);
    });
    return () => {
      live = false;
    };
  }, [token, ready, round]);

  const lessonTotal = idx.modules.reduce((sum, m) => sum + m.lessons.length, 0);
  const moduleTotal = idx.modules.length;

  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Home', href: '#/' },
          { label: 'Users', href: '#/admin' },
        ]}
      />
      <h1>Users</h1>
      {s === null || !s.admin ? (
        <p>Only an admin can see this page.</p>
      ) : load.step === 'loading' ? (
        <p class="muted">Loading</p>
      ) : load.step === 'error' ? (
        <p role="alert">{load.message}</p>
      ) : (
        <>
          <p class="lede">{usersLine(load.rows, studyDay(new Date()))}</p>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls sideways needs keyboard focus (axe scrollable-region-focusable), like the lesson tables */}
          <section class="table-scroll" tabIndex={0} aria-label="Users, scrolls sideways">
            <table class="admin-table">
              <caption class="visually-hidden">Progress of every user</caption>
              <thead>
                <tr>
                  <th scope="col">User</th>
                  <th scope="col">Last studied</th>
                  <th scope="col">Lessons read</th>
                  <th scope="col">Answers</th>
                  <th scope="col">Level</th>
                  <th scope="col">Streak</th>
                  <th scope="col">Bosses</th>
                  <th scope="col">Labs</th>
                  <th scope="col">Readiness</th>
                  <th scope="col">Best mock</th>
                </tr>
              </thead>
              <tbody>
                {load.rows.map((r) => (
                  <tr key={r.name}>
                    <th scope="row">
                      {r.name}
                      <span class="admin-joined">joined {shortDate(r.joined)}</span>
                    </th>
                    <td>{r.lastStudied === null ? 'Never' : shortDate(r.lastStudied)}</td>
                    <td>
                      {count(r.lessonsRead)}/{count(lessonTotal)}
                    </td>
                    <td>{count(r.answers)}</td>
                    <td>
                      {r.level}
                      <span class="admin-joined">{count(r.xp)} XP</span>
                    </td>
                    <td>{r.streak === 0 ? '-' : `${r.streak}d`}</td>
                    <td>
                      {r.bossesPassed}/{moduleTotal}
                    </td>
                    <td>{r.labsDone}</td>
                    <td>{readinessCell(r.readiness)}</td>
                    <td>{percentCell(r.bestMock)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <p>
            <button class="button button-quiet" type="button" onClick={() => setRound((n) => n + 1)}>
              Refresh
            </button>
          </p>
          <SetPin token={s.token} users={load.rows.map((r) => r.name)} />
        </>
      )}
    </>
  );
}

/** Gives a user a new PIN, for one who forgot theirs; it also lifts a lock from too many wrong PINs. */
function SetPin({ token, users }: { token: string; users: readonly string[] }) {
  const [user, setUser] = useState(users[0] ?? '');
  const [pin, setPin] = useState('');
  const [line, setLine] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <h2>Set a PIN</h2>
      <form
        class="plan-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          const problem = entryProblem(user, pin);
          if (problem !== null) {
            setLine({ ok: false, text: problem });
            return;
          }
          setBusy(true);
          void api('POST', '/admin/pin', { token, body: { username: user, pin } }).then((res) => {
            setBusy(false);
            setPin('');
            setLine(
              res.ok
                ? { ok: true, text: `${user} can now log in with the new PIN.` }
                : { ok: false, text: res.error },
            );
          });
        }}
      >
        <div class="plan-row">
          <label class="date-field">
            User
            <select value={user} onChange={(event) => setUser(event.currentTarget.value)}>
              {users.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label class="date-field">
            New PIN
            <input
              type="password"
              value={pin}
              inputMode="numeric"
              autocomplete="new-password"
              pattern="[0-9]{4}"
              maxLength={4}
              onInput={(event) => setPin(event.currentTarget.value)}
            />
          </label>
        </div>
        {line !== null && (
          <p class={line.ok ? 'import-done' : 'import-error'} role={line.ok ? 'status' : 'alert'}>
            {line.text}
          </p>
        )}
        <button class="button" type="submit" disabled={busy}>
          Set PIN
        </button>
      </form>
    </>
  );
}
