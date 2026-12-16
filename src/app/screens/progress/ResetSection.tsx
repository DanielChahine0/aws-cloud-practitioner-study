import { useState } from 'preact/hooks';
import { resetAll } from '../../progress.ts';
import { RESET_WORD } from '../../progress-lines.ts';
import { resetEverywhere } from '../../sync.ts';

/** Deletes all progress after the reset word is typed (spec 7.3 settings); no modal, the confirmation is inline. */
export function ResetSection() {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [done, setDone] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <>
      <h3>Reset</h3>
      {done ? (
        <p class="import-done" role="status">
          Deleted. Your account has no progress now.
        </p>
      ) : !open ? (
        <p class="sheet-actions">
          <button class="button button-quiet" type="button" onClick={() => setOpen(true)}>
            Reset all progress
          </button>
        </p>
      ) : (
        <div class="reset">
          <p>Type {RESET_WORD} to delete every event and setting in your account, on every device.</p>
          <label class="date-field">
            Reset word
            <input
              type="text"
              value={typed}
              autocomplete="off"
              spellcheck={false}
              onInput={(event) => setTyped(event.currentTarget.value)}
            />
          </label>
          {problem !== null && (
            <p class="import-error" role="alert">
              {problem}
            </p>
          )}
          <p class="sheet-actions">
            <button
              class="button"
              type="button"
              disabled={typed !== RESET_WORD}
              onClick={() => {
                setProblem(null);
                void resetEverywhere(resetAll).then((line) => {
                  if (line === null) setDone(true);
                  else setProblem(line);
                });
              }}
            >
              Delete everything
            </button>
            <button class="link-button" type="button" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </p>
        </div>
      )}
    </>
  );
}
