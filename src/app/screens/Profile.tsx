import { useEffect, useRef, useState } from 'preact/hooks';
import { SCHEMA_VERSION } from '../../../schemas/version.ts';
import { decisionsOf, driftOf } from '../../engine/capstone.ts';
import { studyDay } from '../../engine/day.ts';
import { level } from '../../engine/level.ts';
import { ENGINE_VERSION } from '../../engine/replay.ts';
import {
  APP_VERSION,
  type BackupData,
  backupFileName,
  makeBackup,
  parseBackup,
  previewLine,
  previewOf,
} from '../../store/backup.ts';
import { KV_KEYS } from '../../store/kv.ts';
import { Breadcrumbs } from '../../ui/Breadcrumbs.tsx';
import { useTitle } from '../../ui/useTitle.ts';
import { now } from '../clock.ts';
import { index } from '../content.ts';
import { shortDate } from '../dates.ts';
import { downloadText } from '../download.ts';
import { memory, rank, ranks, streak } from '../memory.ts';
import {
  events,
  kvRecords,
  lastExportAt,
  mergeIn,
  progress,
  record,
  replaceAll,
  writeKv,
} from '../progress.ts';
import { driftLine } from '../progress-lines.ts';
import { avatarLetter, session } from '../session.ts';
import { pushEverything, resetEverywhere } from '../sync.ts';
import { AccountSection } from './progress/AccountSection.tsx';
import { BadgeList } from './progress/BadgeList.tsx';
import { Calibration } from './progress/Calibration.tsx';
import { Causes } from './progress/Causes.tsx';
import { DayStrip } from './progress/DayStrip.tsx';
import { MockHistory } from './progress/MockHistory.tsx';
import { RankSection } from './progress/RankSection.tsx';
import { ReadinessSection } from './progress/ReadinessSection.tsx';
import { ResetSection } from './progress/ResetSection.tsx';

const count = (n: number): string => n.toLocaleString('en-US');
const plural = (n: number, one: string, many: string): string => `${count(n)} ${n === 1 ? one : many}`;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Saves the whole log and kv as a backup file and remembers when (spec 8.3). */
async function exportBackup(): Promise<void> {
  const now = new Date();
  await writeKv(KV_KEYS.lastExportAt, now.toISOString(), now);
  const backup = makeBackup(events.value, kvRecords.value, {
    appVersion: APP_VERSION,
    contentVersion: index.value?.contentVersion ?? '',
    now,
  });
  downloadText(backupFileName(now), JSON.stringify(backup), 'application/json');
}

type ImportState =
  | { step: 'idle' }
  | { step: 'error'; message: string }
  | { step: 'preview'; data: BackupData; confirmReplace: boolean }
  | { step: 'done'; message: string };

/**
 * The Profile page (`g p`, spec 7.3): who is logged in, with their level and rank, then every view of their progress,
 * then their account and data: sync, backup, the exam date and reset.
 */
export function Profile() {
  useTitle('Profile');
  const [state, setState] = useState<ImportState>({ step: 'idle' });

  const p = progress.value;
  const answers = [...p.answers.values()].reduce((sum, list) => sum + list.length, 0);
  const last = lastExportAt();
  const contentVersion = index.value?.contentVersion ?? '-';

  return (
    <div class="profile">
      <Breadcrumbs
        items={[
          { label: 'Home', href: '#/' },
          { label: 'Profile', href: '#/profile' },
        ]}
      />
      <ProfileHead answers={answers} lessons={p.lessonsDone.size} />

      <h2>Progress</h2>
      <LevelAndStreak />
      <RankSection />
      {index.value !== null && <ReadinessSection idx={index.value} />}
      <DayStrip />
      <Calibration />
      <Causes />
      {index.value !== null && <BadgeList idx={index.value} />}
      <MockHistory />
      <h3>Capstone</h3>
      <p class="muted drift-line">{driftLine(driftOf(decisionsOf(events.value)))}</p>

      <h2>Settings</h2>
      <AccountSection />

      <h3>Backup</h3>
      <p class="muted">
        {last === null ? 'No backup yet' : `Last backup ${shortDate(studyDay(new Date(last)))}`}
      </p>
      <p class="sheet-actions">
        <button class="button" type="button" onClick={() => void exportBackup()}>
          Export a backup
        </button>
        {/* The label is the visible control; the native file widget, wider than a phone column, stays hidden. */}
        <label class="button button-quiet file-button">
          Import a backup
          <input
            class="visually-hidden"
            type="file"
            accept="application/json,.json"
            onChange={(event) => {
              const input = event.currentTarget;
              const file = input.files?.[0];
              input.value = '';
              if (file === undefined) return;
              void file
                .text()
                .then(parseBackup)
                .then((result) =>
                  setState(
                    result.ok
                      ? { step: 'preview', data: result.data, confirmReplace: false }
                      : { step: 'error', message: result.error },
                  ),
                );
            }}
          />
        </label>
      </p>
      {state.step === 'error' && (
        <p class="import-error" role="alert">
          {state.message}
        </p>
      )}
      {state.step === 'preview' && (
        <ImportPreviewPanel
          data={state.data}
          confirmReplace={state.confirmReplace}
          onConfirmReplace={() => setState({ ...state, confirmReplace: true })}
          onCancel={() => setState({ step: 'idle' })}
          onMerge={() =>
            void mergeIn(state.data).then((added) => {
              // A backup's events sort among the ones already synced, so the next sync sends the whole log.
              if (added > 0) pushEverything();
              setState({ step: 'done', message: `Imported. ${plural(added, 'new event', 'new events')}.` });
            })
          }
          onReplace={() => {
            const { data } = state;
            let total = 0;
            void resetEverywhere(async () => {
              total = await replaceAll(data);
            }).then((problem) =>
              setState(
                problem === null
                  ? {
                      step: 'done',
                      message: `Replaced. Your account now has ${plural(total, 'event', 'events')}.`,
                    }
                  : { step: 'error', message: problem },
              ),
            );
          }}
        />
      )}
      {state.step === 'done' && (
        <p class="import-done" role="status">
          {state.message}
        </p>
      )}

      <ExamDate />

      <h3>Diagnostics</h3>
      <p class="muted">
        {p.unknownEvents > 0
          ? `${plural(p.unknownEvents, 'event refers', 'events refer')} to newer content`
          : 'Every event matches this content.'}
      </p>

      <h3>Versions</h3>
      <p class="muted">
        Content {contentVersion} · Engine {ENGINE_VERSION} · Storage {SCHEMA_VERSION} · App {APP_VERSION}
      </p>

      <ResetSection />
    </div>
  );
}

/** The head of the page, like a profile in a social app: the avatar, the name, the level and rank, three counts. */
function ProfileHead({ answers, lessons }: { answers: number; lessons: number }) {
  const user = session.value?.user ?? '';
  const m = memory.value;
  const shown = ranks.value.length > 0 ? rank.value : null;
  const days = streak.value?.current ?? 0;
  const standing = [m === null ? null : `Level ${level(m.xp)}`, shown?.name ?? null].filter(
    (x) => x !== null,
  );
  return (
    <header class="profile-head">
      <span class="avatar avatar-large" aria-hidden="true">
        {avatarLetter(user)}
      </span>
      <div class="profile-who">
        <h1>{user}</h1>
        {standing.length > 0 && <p class="profile-standing">{standing.join(' · ')}</p>}
      </div>
      <dl class="profile-stats">
        <div>
          <dt>{answers === 1 ? 'answer' : 'answers'}</dt>
          <dd>{count(answers)}</dd>
        </div>
        <div>
          <dt>{lessons === 1 ? 'lesson read' : 'lessons read'}</dt>
          <dd>{count(lessons)}</dd>
        </div>
        <div>
          <dt>day streak</dt>
          <dd>{count(days)}</dd>
        </div>
      </dl>
    </header>
  );
}

/** Level, XP and today's XP, then the streak with its freezes (spec 3.3 and 3.5). */
function LevelAndStreak() {
  const m = memory.value;
  const s = streak.value;
  const today = studyDay(now.value);
  return (
    <>
      {m !== null && (
        <p class="progress-line">
          Level {level(m.xp)} · {count(m.xp)} XP · {count(m.xpByDay.get(today) ?? 0)} today
        </p>
      )}
      {s !== null && (
        <p class="progress-line">
          Streak {plural(s.current, 'day', 'days')} · {plural(s.freezes, 'freeze', 'freezes')} · longest{' '}
          {count(s.longest)}
        </p>
      )}
    </>
  );
}

/**
 * The exam date (spec 7.5), editable here at any time; each change is a `settings` event, so replay re-caps every due.
 * Clearing it also marks the Home question as answered, so Home never asks again.
 */
function ExamDate() {
  const current = memory.value?.examDate ?? null;
  const [date, setDate] = useState(current ?? '');
  // The field follows the saved date when it changes (Save, Clear, a sync from another device), never on mount: the
  // mount effect runs a frame after the field appears and would wipe a date typed in that gap.
  const shown = useRef(current);
  useEffect(() => {
    if (shown.current === current) return;
    shown.current = current;
    setDate(current ?? '');
  }, [current]);
  const valid = ISO_DAY.test(date);
  return (
    <>
      <h3>Exam date</h3>
      {current === null && <p class="muted">No exam date set</p>}
      <form
        class="sheet-actions"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && date !== current) void record({ t: 'settings', patch: { examDate: date } });
        }}
      >
        <label class="date-field">
          Exam date
          <input type="date" value={date} onInput={(event) => setDate(event.currentTarget.value)} />
        </label>
        <button class="button" type="submit" disabled={!valid || date === current}>
          Save
        </button>
        {current !== null && (
          <button
            class="link-button"
            type="button"
            onClick={() => {
              void record({ t: 'settings', patch: { examDate: null } });
              void writeKv(KV_KEYS.examAsk, 'dismissed');
            }}
          >
            Clear
          </button>
        )}
      </form>
    </>
  );
}

function ImportPreviewPanel({
  data,
  confirmReplace,
  onConfirmReplace,
  onCancel,
  onMerge,
  onReplace,
}: {
  data: BackupData;
  confirmReplace: boolean;
  onConfirmReplace: () => void;
  onCancel: () => void;
  onMerge: () => void;
  onReplace: () => void;
}) {
  const merge = useRef<HTMLButtonElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    (confirmReplace ? replace : merge).current?.focus();
  }, [confirmReplace]);
  return (
    <div class="import-preview">
      <p>{previewLine(previewOf(data, events.value))}</p>
      {confirmReplace ? (
        <p class="sheet-actions">
          <button ref={replace} class="button" type="button" onClick={onReplace}>
            Replace all your progress
          </button>
          <button class="link-button" type="button" onClick={onCancel}>
            Cancel
          </button>
        </p>
      ) : (
        <p class="sheet-actions">
          <button ref={merge} class="button" type="button" onClick={onMerge}>
            Merge
          </button>
          <button class="button button-quiet" type="button" onClick={onConfirmReplace}>
            Replace
          </button>
          <button class="link-button" type="button" onClick={onCancel}>
            Cancel
          </button>
        </p>
      )}
    </div>
  );
}
