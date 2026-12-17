/**
 * The benchmark accounts: 25 learners whose logs the admin page replays, plus accounts the API cases write to.
 * The first learner is the bench admin, so the admin page with 1 user shows only them; the views with 10 and 25
 * users show the first 10 and all 25 (perf/lib/seed.ts parks the others).
 */
import { BENCH_ADMIN } from './bench.ts';

export interface Learner {
  name: string;
  /** The log size the generator aims for; it stops at the end of the activity that reaches it. */
  target: number;
  seed: number;
}

/** The last study day of every seeded log. */
export const SEED_END_DAY = '2026-12-15';

const learner = (name: string, target: number, seed: number): Learner => ({ name, target, seed });

export const POPULATION: readonly Learner[] = [
  learner(BENCH_ADMIN, 300, 1),
  learner('perf-heavy', 3500, 2),
  learner('perf-typical', 800, 3),
  learner('perf-new', 0, 4),
  learner('perf-u05', 400, 5),
  learner('perf-u06', 150, 6),
  learner('perf-u07', 60, 7),
  learner('perf-u08', 600, 8),
  learner('perf-u09', 20, 9),
  learner('perf-u10', 250, 10),
  learner('perf-u11', 0, 11),
  learner('perf-u12', 40, 12),
  learner('perf-u13', 100, 13),
  learner('perf-u14', 250, 14),
  learner('perf-u15', 10, 15),
  learner('perf-u16', 60, 16),
  learner('perf-u17', 150, 17),
  learner('perf-u18', 30, 18),
  learner('perf-u19', 0, 19),
  learner('perf-u20', 200, 20),
  learner('perf-u21', 50, 21),
  learner('perf-u22', 15, 22),
  learner('perf-u23', 120, 23),
  learner('perf-u24', 5, 24),
  learner('perf-u25', 80, 25),
];

/** The admin page sizes measured: the first N learners. */
export const ADMIN_VIEWS = [1, 10, 25] as const;

/**
 * Accounts outside the population: the push cases write to `perf-push` (which keeps what they write, so a run never
 * pays to delete it), the reset case resets `perf-reset`, and admin/pin sets the PIN of `perf-pin`.
 */
export const PUSH_USER = 'perf-push';
export const RESET_USER = 'perf-reset';
export const PIN_USER = 'perf-pin';
export const AUX_USERS = [PUSH_USER, RESET_USER, PIN_USER] as const;
/** Usernames the signup case makes, deleted after each run. */
export const SIGNUP_PREFIX = 'perf-su-';

/** The learners whose log sizes the cases and flows name. */
export const NEW_USER = 'perf-new';
export const LIGHT_USER = 'perf-u07';
export const TYPICAL_USER = 'perf-typical';
export const HEAVY_USER = 'perf-heavy';

/** The version of this population; a bench seeded from another version is seeded again. */
export const SEED_VERSION = 1;
