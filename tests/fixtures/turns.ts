import { setImmediate } from 'node:timers';

/**
 * Turns the event loop until `done` holds, for up to `ms` of real time, and says whether it did.
 * A count of turns is no bound here: work off the main thread, such as the API's `crypto.subtle` hashing, finishes on
 * its own clock, and an idle turn takes microseconds, so on a busy machine 200 turns ran out before one hash had.
 * Fake timers leave `setImmediate` and `performance` alone when `toFake` does not name them.
 */
export async function turnUntil(done: () => boolean, ms = 10_000): Promise<boolean> {
  const end = performance.now() + ms;
  do {
    await new Promise((resolve) => setImmediate(resolve));
    if (done()) return true;
  } while (performance.now() < end);
  return false;
}
