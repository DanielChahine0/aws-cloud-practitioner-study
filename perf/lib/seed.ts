/**
 * Seeding the bench database with the population (perf/lib/population.ts), through the API the way the site syncs,
 * and putting it back after a run. Two tables of the bench's own sit beside the app's schema: `perf_meta` keeps the
 * seed manifest, and `perf_parked` holds the user rows hidden while the admin page is measured with fewer users.
 */
import type { KvItem, SyncReply } from '../../api/src/protocol.ts';
import { PUSH_LIMIT } from '../../api/src/protocol.ts';
import type { StudyEvent } from '../../schemas/events.ts';
import { api, type Budget, d1, d1CostOf, login, PIN } from './bench.ts';
import type { BuiltContent } from './content.ts';
import { studyLog } from './logs.ts';
import { AUX_USERS, POPULATION, SEED_END_DAY, SEED_VERSION, SIGNUP_PREFIX } from './population.ts';

export interface SeedManifest {
  version: number;
  seededAt: string;
  /** The highest item row after seeding; rows above it were written by runs and are deleted by `restore`. */
  maxRid: number;
  /** Events and kv keys per learner. */
  events: Record<string, number>;
  kv: Record<string, string[]>;
  /** JSON bytes of each learner's event log. */
  bytes: Record<string, number>;
}

const META_TABLES = `CREATE TABLE IF NOT EXISTS perf_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS perf_parked AS SELECT * FROM users WHERE 0;`;

const sqlString = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const names = (list: readonly string[]): string => list.map(sqlString).join(', ');

export async function readManifest(): Promise<SeedManifest | null> {
  const [, , read] = await d1(`${META_TABLES}\nSELECT v FROM perf_meta WHERE k = 'seed';`);
  const v = read?.results[0]?.v;
  return typeof v === 'string' ? (JSON.parse(v) as SeedManifest) : null;
}

/** The logs of the population, generated from the built content; the same every time for one content build. */
export function populationLogs(
  content: BuiltContent,
): Map<string, { events: StudyEvent[]; kv: Record<string, KvItem> }> {
  return new Map(
    POPULATION.map((l) => [
      l.name,
      studyLog(content, { target: l.target, seed: l.seed, endDay: SEED_END_DAY }),
    ]),
  );
}

/** Pushes a log the way the site does: at most `PUSH_LIMIT` events a request, kv with the first. */
async function pushLog(
  token: string,
  epoch: number,
  events: readonly StudyEvent[],
  kv: Record<string, KvItem>,
  budget: Budget,
): Promise<void> {
  let after = 0;
  const batches: StudyEvent[][] = [];
  for (let i = 0; i < events.length; i += PUSH_LIMIT) batches.push(events.slice(i, i + PUSH_LIMIT));
  if (batches.length === 0) batches.push([]);
  for (const [i, batch] of batches.entries()) {
    const res = await api<SyncReply>('POST', '/sync', {
      token,
      body: { epoch, after, events: batch, kv: i === 0 ? kv : {} },
    });
    budget.add(d1CostOf(res.headers.get('x-bench-d1')));
    if (res.status !== 200) throw new Error(`seed push answered ${res.status}: ${JSON.stringify(res.body)}`);
    after = res.body.cursor;
  }
}

async function signup(user: string, budget: Budget): Promise<{ token: string; epoch: number }> {
  const res = await api<{ token: string; epoch: number }>('POST', '/signup', {
    body: { username: user, pin: PIN },
  });
  budget.add(d1CostOf(res.headers.get('x-bench-d1')));
  if (res.status !== 201)
    throw new Error(`signup of ${user} answered ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** Wipes the bench database and seeds the population and the auxiliary accounts. */
export async function seed(
  content: BuiltContent,
  budget: Budget,
  log: (line: string) => void,
): Promise<SeedManifest> {
  budget.addSql(
    await d1(`${META_TABLES}
DELETE FROM items; DELETE FROM sessions; DELETE FROM users; DELETE FROM perf_parked; DELETE FROM perf_meta;`),
  );
  const logs = populationLogs(content);
  const manifest: SeedManifest = {
    version: SEED_VERSION,
    seededAt: new Date().toISOString(),
    maxRid: 0,
    events: {},
    kv: {},
    bytes: {},
  };
  for (const learner of POPULATION) {
    const generated = logs.get(learner.name);
    if (generated === undefined) continue;
    const session = await signup(learner.name, budget);
    await pushLog(session.token, session.epoch, generated.events, generated.kv, budget);
    manifest.events[learner.name] = generated.events.length;
    manifest.kv[learner.name] = Object.keys(generated.kv);
    manifest.bytes[learner.name] = JSON.stringify(generated.events).length;
    log(`seeded ${learner.name}: ${generated.events.length} events`);
  }
  for (const user of AUX_USERS) await signup(user, budget);
  const after = await d1('DELETE FROM sessions; SELECT coalesce(max(rid), 0) AS rid FROM items;');
  budget.addSql(after);
  manifest.maxRid = Number(after[1]?.results[0]?.rid ?? 0);
  budget.addSql(
    await d1(
      `INSERT OR REPLACE INTO perf_meta (k, v) VALUES ('seed', ${sqlString(JSON.stringify(manifest))});`,
    ),
  );
  return manifest;
}

/** Shows only the first `n` learners to the admin page (every other user row waits in `perf_parked`); null shows all. */
export async function park(n: number | null, budget: Budget): Promise<void> {
  const unpark = 'INSERT OR IGNORE INTO users SELECT * FROM perf_parked; DELETE FROM perf_parked;';
  if (n === null) {
    budget.addSql(await d1(`${META_TABLES}\n${unpark}`));
    return;
  }
  const keep = names(POPULATION.slice(0, n).map((l) => l.name));
  budget.addSql(
    await d1(`${META_TABLES}
${unpark}
INSERT INTO perf_parked SELECT * FROM users WHERE name NOT IN (${keep});
DELETE FROM users WHERE name NOT IN (${keep});`),
  );
  const left = await d1('SELECT count(*) AS n FROM users;');
  budget.addSql(left);
  const count = Number(left[0]?.results[0]?.n);
  if (count !== n) throw new Error(`parking left ${count} accounts, not ${n}`);
}

/**
 * Puts the bench back as seeded: deletes what runs wrote into the learners' logs (rows above the seed's last row),
 * recounts their events, pushes back any seeded kv record a run replaced, and deletes every session and the accounts
 * the signup case made. `perf-push` keeps what the push cases wrote.
 */
export async function restore(
  manifest: SeedManifest,
  content: BuiltContent,
  budget: Budget,
  log: (line: string) => void,
): Promise<void> {
  const learners = names(POPULATION.map((l) => l.name));
  budget.addSql(
    await d1(`${META_TABLES}
INSERT OR IGNORE INTO users SELECT * FROM perf_parked; DELETE FROM perf_parked;
DELETE FROM items WHERE rid > ${manifest.maxRid} AND user IN (${learners});
UPDATE users SET events = (SELECT count(*) FROM items WHERE items.user = users.name AND items.kind = 'e')
  WHERE name IN (${learners});
DELETE FROM items WHERE user LIKE '${SIGNUP_PREFIX}%';
DELETE FROM users WHERE name LIKE '${SIGNUP_PREFIX}%';`),
  );
  const kvRows = await d1(`SELECT user, key FROM items WHERE kind = 'k' AND user IN (${learners});`);
  budget.addSql(kvRows);
  const held = new Set((kvRows[0]?.results ?? []).map((r) => `${String(r.user)}/${String(r.key)}`));
  const missing = POPULATION.filter((l) =>
    (manifest.kv[l.name] ?? []).some((k) => !held.has(`${l.name}/${k}`)),
  );
  if (missing.length > 0) {
    const logs = populationLogs(content);
    for (const learner of missing) {
      const kv = logs.get(learner.name)?.kv ?? {};
      const session = await login(learner.name);
      const res = await api('POST', '/sync', {
        token: session.token,
        body: { epoch: session.epoch, after: manifest.maxRid, events: [], kv },
      });
      budget.add(d1CostOf(res.headers.get('x-bench-d1')), 2);
      log(`restored the kv of ${learner.name}`);
    }
    // The pushed-back records are part of the seed now, so the next restore keeps them.
    const top = await d1('SELECT coalesce(max(rid), 0) AS rid FROM items;');
    budget.addSql(top);
    manifest.maxRid = Number(top[0]?.results[0]?.rid ?? manifest.maxRid);
    budget.addSql(
      await d1(
        `INSERT OR REPLACE INTO perf_meta (k, v) VALUES ('seed', ${sqlString(JSON.stringify(manifest))});`,
      ),
    );
  }
  budget.addSql(await d1('DELETE FROM sessions;'));
}
