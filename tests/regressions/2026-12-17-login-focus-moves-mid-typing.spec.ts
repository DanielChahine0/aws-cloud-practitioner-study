import { freshSyncState } from '../../src/app/sync-plan.ts';
import { HOME_TITLE } from '../e2e/exam-helpers.ts';
import { expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems, h1 } from '../e2e/helpers.ts';

failOnPageProblems();
test.use({ signedIn: false });

// With a username filled in from the log this browser holds, the login screen moved the cursor to the PIN field in an
// effect that runs after the next frame. On a slow device that frame came after someone had started typing another
// username, so the rest of it went into the PIN field and the login used the filled-in name: "Wrong username or PIN".
// It failed `login-in-place.spec.ts` this way on a loaded machine. Here the page's clock stands still once the screen
// shows, which holds any such effect back until the typing has started.
test('a username typed as the login screen shows keeps the cursor and logs in', async ({ page, api }) => {
  const kim = await api.signup('kim', '1357');
  await api.signup('sam', '4321');
  await page.goto('/');
  await page.evaluate(
    (state) => localStorage.setItem('ccp-sync', JSON.stringify(state)),
    freshSyncState('kim', kim.epoch),
  );
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.reload();
  // One step of the clock runs the effect that shows the login screen once its code arrives; then time stands still.
  await page.clock.runFor(100);
  const username = page.getByLabel('Username');
  await expect(username).toHaveValue('kim');
  await expect(page.getByLabel('PIN', { exact: true })).toBeFocused();

  await username.fill('s');
  await page.clock.runFor(1000);
  await page.keyboard.type('am');
  await expect(username).toBeFocused();
  await expect(username).toHaveValue('sam');

  await page.getByLabel('PIN', { exact: true }).fill('4321');
  await page.clock.resume();
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(h1(page, HOME_TITLE)).toBeVisible();
});
