/**
 * The accounts API of CCP Study: a Cloudflare Worker over one D1 database (api/schema.sql), both on the free plan.
 * A user signs up or logs in with a username and a 4-digit PIN and gets a bearer token; sync then stores each user's
 * event log and kv records, the same data a backup file holds (spec 8.3), so the admin page can replay any user's
 * progress with the site's own engine.
 *
 * A 4-digit PIN has only 10,000 values, so no hash protects it once the database leaks; what keeps it from being guessed
 * is the throttle, which locks a username for `LOCK_MINUTES` after `MAX_FAILURES` wrong PINs in a row.
 *
 * Each D1 round trip costs about 30 ms (55 ms for a write) while its SQL takes under 1 ms, so every endpoint sends its
 * work as one `batch()` where it can, with the session check inside it: each statement takes its user from the session
 * in its own SQL, so for an ended session, an old epoch or a non-admin it reads and writes nothing.
 */
import type { D1Database, D1PreparedStatement, D1Result } from './d1.ts';
import {
  ADMIN_PAGE_EVENTS,
  type AdminUser,
  type Credentials,
  KV_LIMIT,
  type KvItem,
  LOCK_MINUTES,
  MAX_FAILURES,
  PIN,
  PULL_LIMIT,
  PUSH_LIMIT,
  type SessionReply,
  USERNAME,
} from './protocol.ts';

export interface Env {
  DB: D1Database;
  /** Usernames that may read every user's progress, comma-separated. */
  ADMINS: string;
  /** Origins whose pages may call the API, comma-separated. */
  ORIGINS: string;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** The largest request body read, about twice a full push of `PUSH_LIMIT` events. */
const MAX_BODY = 1_500_000;
const KV_KEY = /^[A-Za-z0-9_-]{1,64}$/;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const listOf = (csv: string): string[] =>
  csv
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');

function corsHeaders(origin: string | null, env: Env): Record<string, string> | null {
  if (origin === null) return {};
  if (!listOf(env.ORIGINS).includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** A JSON answer; a string body is sent as it is, because it is JSON built from stored JSON text. */
function reply(status: number, body: unknown, headers: Record<string, string>): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env, new Date());
  },
};

/** Answers one request at `now`; the tests call it directly with their own clock. */
export async function handle(request: Request, env: Env, now: Date): Promise<Response> {
  const cors = corsHeaders(request.headers.get('Origin'), env);
  if (cors === null) return reply(403, { error: 'This origin may not call the API' }, {});
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  try {
    const { status, body } = await route(request, env, now);
    return reply(status, body, cors);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { error: error.message }, cors);
    // Anything else is a bug or a D1 failure: `wrangler tail` and the Workers logs show it, the client a plain line.
    console.error(`${request.method} ${new URL(request.url).pathname} failed:`, error);
    return reply(500, { error: 'The server failed; try again later' }, cors);
  }
}

interface Answer {
  status: number;
  body: unknown;
}

async function route(request: Request, env: Env, now: Date): Promise<Answer> {
  const path = new URL(request.url).pathname;
  const key = `${request.method} ${path}`;
  switch (key) {
    case 'POST /signup':
      return { status: 201, body: await signup(env, await credentials(request), now) };
    case 'POST /login':
      return { status: 200, body: await login(env, await credentials(request), now) };
    case 'POST /logout':
      await logout(env, request);
      return { status: 200, body: { ok: true } };
    case 'POST /sync':
      return sync(env, request, now);
    case 'POST /reset':
      return { status: 200, body: await reset(env, request) };
    case 'GET /admin/users':
      return { status: 200, body: await adminUsers(env, request) };
    case 'POST /admin/pin':
      await setPin(env, request);
      return { status: 200, body: { ok: true } };
    case 'GET /admin/events': {
      const user = new URL(request.url).searchParams.get('user') ?? '';
      return { status: 200, body: await adminEvents(env, request, user) };
    }
    case 'GET /admin/logs': {
      const after = new URL(request.url).searchParams.get('after') ?? '';
      return { status: 200, body: await adminLogs(env, request, after) };
    }
    default:
      throw new HttpError(404, 'No such endpoint');
  }
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'The request is too large');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'The request is not JSON');
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

async function credentials(request: Request): Promise<Credentials> {
  const body = await readJson(request);
  if (!isRecord(body)) throw new HttpError(400, 'Send a username and a PIN');
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
  const pin = typeof body.pin === 'string' ? body.pin : '';
  if (!USERNAME.test(username)) {
    throw new HttpError(400, 'A username is 3 to 20 letters, digits, - or _');
  }
  if (!PIN.test(pin)) throw new HttpError(400, 'A PIN is 4 digits');
  return { username, pin };
}

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256(text: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

const pinHash = (salt: string, pin: string): Promise<string> => sha256(`${salt}:${pin}`);

function randomHex(bytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Compares two hex strings in time that does not depend on where they differ. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const isAdmin = (env: Env, user: string): boolean => listOf(env.ADMINS).includes(user);

/** A new bearer token, and its SHA-256, which is all `sessions` stores. */
async function newToken(): Promise<{ token: string; hash: string }> {
  const token = randomHex(32);
  return { token, hash: await sha256(token) };
}

/**
 * Opens the session ?1 for ?2 at ?3 beside the account this signup created: only that row holds the new salt ?4, so
 * the session and the account go in one round trip, and a taken username gets no session.
 */
const OPEN_FOR_SIGNUP = `INSERT INTO sessions (token_hash, user, created_at)
  SELECT ?1, name, ?3 FROM users WHERE name = ?2 AND salt = ?4`;

async function signup(env: Env, { username, pin }: Credentials, now: Date): Promise<SessionReply> {
  const db = env.DB;
  const salt = randomHex(16);
  const { token, hash } = await newToken();
  const at = now.toISOString();
  const [created] = await db.batch([
    db
      .prepare(
        'INSERT INTO users (name, salt, pin_hash, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (name) DO NOTHING',
      )
      .bind(username, salt, await pinHash(salt, pin), at),
    db.prepare(OPEN_FOR_SIGNUP).bind(hash, username, at, salt),
  ]);
  if ((created?.meta.changes ?? 0) === 0) throw new HttpError(409, 'That username is taken');
  return { user: username, token, admin: isAdmin(env, username), epoch: 0 };
}

interface UserRow {
  salt: string;
  pin_hash: string;
  epoch: number;
  failed: number;
  locked_until: string | null;
  locked: number;
}

/** 1 while the username ?1 is locked at the time ?2, else 0: one test for the read and the writes of a login. */
const LOCKED = 'coalesce(locked_until > ?2, 0)';
const FIND_USER = `SELECT salt, pin_hash, epoch, failed, locked_until, ${LOCKED} AS locked
  FROM users WHERE name = ?1`;
/**
 * Opens the session ?3 for ?1 at ?2 once the PIN has checked out, unless wrong PINs sent at the same time locked the
 * username since it was read: a burst of guesses cannot slip its right one in under the lock.
 */
const OPEN_SESSION = `INSERT INTO sessions (token_hash, user, created_at)
  SELECT ?3, name, ?2 FROM users WHERE name = ?1 AND NOT ${LOCKED}`;
/** A right PIN clears the count of wrong ones in the batch that opens its session; with nothing to clear, no write. */
const CLEAR_FAILURES = `UPDATE users SET failed = 0, locked_until = NULL
  WHERE name = ?1 AND NOT ${LOCKED} AND (failed != 0 OR locked_until IS NOT NULL)`;
/**
 * Counts a wrong PIN for ?1 in one statement, so wrong PINs sent at the same time all count: the ?2th in a row locks
 * the username until ?3 and starts the count again.
 */
const COUNT_FAILURE = `UPDATE users SET
    failed = CASE WHEN failed + 1 >= ?2 THEN 0 ELSE failed + 1 END,
    locked_until = CASE WHEN failed + 1 >= ?2 THEN ?3 ELSE locked_until END
  WHERE name = ?1 RETURNING locked_until`;

const minutesLeft = (until: string, now: Date): number =>
  Math.max(1, Math.ceil((Date.parse(until) - now.getTime()) / 60_000));

const lockedLine = (minutes: number): string =>
  `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;

/**
 * Reads the account, checks the PIN in the Worker (D1 has no SHA-256, and the hash needs the stored salt), then writes
 * the outcome in a second round trip: the session with the cleared count, or the counted failure. No session exists
 * before the PIN checks out. An unknown or locked username stops after the read.
 */
async function login(env: Env, { username, pin }: Credentials, now: Date): Promise<SessionReply> {
  const db = env.DB;
  const at = now.toISOString();
  const user = await db.prepare(FIND_USER).bind(username, at).first<UserRow>();
  if (user === null) throw new HttpError(401, 'Wrong username or PIN');
  if (user.locked !== 0 && user.locked_until !== null) {
    throw new HttpError(429, lockedLine(minutesLeft(user.locked_until, now)));
  }
  if (!sameHex(await pinHash(user.salt, pin), user.pin_hash)) {
    const until = new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString();
    const counted = await db
      .prepare(COUNT_FAILURE)
      .bind(username, MAX_FAILURES, until)
      .first<{ locked_until: string | null }>();
    if (counted?.locked_until === until) throw new HttpError(429, lockedLine(LOCK_MINUTES));
    throw new HttpError(401, 'Wrong username or PIN');
  }
  const { token, hash } = await newToken();
  const [opened] = await db.batch([
    db.prepare(OPEN_SESSION).bind(username, at, hash),
    db.prepare(CLEAR_FAILURES).bind(username, at),
  ]);
  // Wrong PINs sent at the same time locked the username after the read, so the lock has all its minutes to run.
  if ((opened?.meta.changes ?? 0) === 0) throw new HttpError(429, lockedLine(LOCK_MINUTES));
  return { user: username, token, admin: isAdmin(env, username), epoch: user.epoch };
}

function bearer(request: Request): string | null {
  const header = request.headers.get('Authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
}

/** The SHA-256 of the request's bearer token, the key `sessions` stores; a request without one stops here. */
async function tokenHash(request: Request): Promise<string> {
  const token = bearer(request);
  if (token === null) throw new HttpError(401, 'Log in first');
  return sha256(token);
}

/** The account of the session whose token hashes to ?1: its user and epoch, or no row once the session has ended. */
const SESSION = `SELECT s.user AS user, u.epoch AS epoch FROM sessions AS s JOIN users AS u ON u.name = s.user
  WHERE s.token_hash = ?1`;

interface Caller {
  user: string;
  epoch: number;
}

/**
 * Runs `statements` in one D1 batch after the lookup of the session `hash`, so checking the session costs no round
 * trip of its own, and answers 401 when it has ended. The batch runs before the Worker knows whether the session is
 * live, so each statement must check it in its own SQL: it takes its user from the session (`SESSION_USER`, or the
 * `me` of a sync) or carries `BY_ADMIN`, and then reads and writes nothing for a caller who may not run it.
 */
async function inSession(
  env: Env,
  hash: string,
  statements: D1PreparedStatement[],
): Promise<{ caller: Caller; results: D1Result<unknown>[] }> {
  const db = env.DB;
  const [found, ...results] = await db.batch([db.prepare(SESSION).bind(hash), ...statements]);
  const caller = found?.results[0] as Caller | undefined;
  if (caller === undefined) throw new HttpError(401, 'Your session has ended; log in again');
  return { caller, results };
}

/** The user of the request's session, for a check that has no statements to share a round trip with. */
async function authorize(env: Env, request: Request): Promise<string> {
  return (await inSession(env, await tokenHash(request), [])).caller.user;
}

async function authorizeAdmin(env: Env, request: Request): Promise<void> {
  if (!isAdmin(env, await authorize(env, request))) throw new HttpError(403, 'Only an admin may do that');
}

/** The user of the session ?1 while it lasts, else NULL, so a statement keyed on it touches no row after a logout. */
const SESSION_USER = '(SELECT user FROM sessions WHERE token_hash = ?1)';

/**
 * True when the session ?1 belongs to one of the admins, the JSON array ?2. Every admin statement carries it, so for
 * anyone else it reads and writes nothing, and it can share one round trip with the lookup of the caller's session.
 */
const BY_ADMIN =
  'EXISTS (SELECT 1 FROM sessions WHERE token_hash = ?1 AND user IN (SELECT value FROM json_each(?2)))';

/** What a statement under `BY_ADMIN` binds first, as ?1 and ?2. */
type AdminGuard = readonly [hash: string, admins: string];

/**
 * Runs statements under `BY_ADMIN` in one round trip with the lookup of the caller's session, then answers an ended
 * session (401) and a caller who is not an admin (403) as `authorizeAdmin` does.
 */
async function asAdmin(
  env: Env,
  request: Request,
  statements: (db: D1Database, guard: AdminGuard) => D1PreparedStatement[],
): Promise<D1Result<unknown>[]> {
  const hash = await tokenHash(request);
  const guard: AdminGuard = [hash, JSON.stringify(listOf(env.ADMINS))];
  const { caller, results } = await inSession(env, hash, statements(env.DB, guard));
  if (!isAdmin(env, caller.user)) throw new HttpError(403, 'Only an admin may do that');
  return results;
}

/**
 * Reads the request body with `read`; when it is malformed, runs `check` first, so a caller without a live session
 * (or who is not an admin) hears 401 (or 403) before the 400, as when the session was checked ahead of the body. A
 * good body costs no round trip for this: its check rides in the endpoint's own batch.
 */
async function checkedBody<T>(read: () => Promise<T>, check: () => Promise<unknown>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    await check();
    throw error;
  }
}

async function logout(env: Env, request: Request): Promise<void> {
  const token = bearer(request);
  if (token === null) return;
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?1')
    .bind(await sha256(token))
    .run();
}

interface Push {
  epoch: number;
  after: number;
  events: { id: string; at: string }[];
  kv: Record<string, KvItem>;
}

function parsePush(body: unknown): Push {
  if (!isRecord(body)) throw new HttpError(400, 'The sync request is malformed');
  const { epoch, after, events, kv } = body;
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(after) || (after as number) < 0) {
    throw new HttpError(400, 'The sync request needs an epoch and a cursor');
  }
  if (!Array.isArray(events) || events.length > PUSH_LIMIT) {
    throw new HttpError(400, `A sync pushes at most ${PUSH_LIMIT} events`);
  }
  for (const e of events) {
    if (!isRecord(e) || typeof e.id !== 'string' || !ULID.test(e.id) || typeof e.at !== 'string') {
      throw new HttpError(400, 'Every event needs a ULID id and a time');
    }
  }
  if (!isRecord(kv) || Object.keys(kv).length > KV_LIMIT) {
    throw new HttpError(400, `A sync pushes at most ${KV_LIMIT} kv records`);
  }
  for (const [key, item] of Object.entries(kv)) {
    if (!KV_KEY.test(key) || !isRecord(item) || typeof item.updatedAt !== 'string' || !('value' in item)) {
      throw new HttpError(400, 'Every kv record needs a value and an updatedAt time');
    }
  }
  return {
    epoch: epoch as number,
    after: after as number,
    events: events as Push['events'],
    kv: kv as Push['kv'],
  };
}

/**
 * The user of the session ?1 while the account's epoch is still ?2, as the table `me`: no row once the session has
 * ended or the account was reset on another device, so every statement of a sync, which takes its user from here,
 * then reads and writes nothing.
 */
const ME = `WITH me AS (SELECT s.user AS name FROM sessions AS s JOIN users AS u ON u.name = s.user
  WHERE s.token_hash = ?1 AND u.epoch = ?2)`;
/**
 * The rows after the cursor ?3, up to ?5 of them, without the kv records that the push ?4 holds newer versions of. It
 * runs ahead of the writes, so it leaves out this request's own rows, and the records the writes replace go too.
 */
const PULL = `${ME} SELECT rid, kind, key, body, updated_at FROM items
  WHERE user = (SELECT name FROM me) AND rid > ?3 AND NOT (kind = 'k' AND EXISTS (
    SELECT 1 FROM json_each(?4) AS j WHERE j.key = items.key AND (j.value ->> '$.updatedAt') > items.updated_at))
  ORDER BY rid LIMIT ?5`;
/**
 * Adds the pushed events ?3 that are new to the user's count, before the insert below stores them, and marks the
 * account seen at ?4; `INSERT OR IGNORE` skips only events stored already or repeated in the push, as this counts.
 */
const COUNT = `${ME} UPDATE users SET last_seen = ?4, events = events + (
    SELECT count(DISTINCT j.value ->> '$.id') FROM json_each(?3) AS j WHERE NOT EXISTS (
      SELECT 1 FROM items WHERE items.user = users.name AND items.kind = 'e' AND items.key = j.value ->> '$.id'))
  WHERE name = (SELECT name FROM me) RETURNING events`;
const INSERT_EVENTS = `${ME} INSERT OR IGNORE INTO items (user, kind, key, body, updated_at)
  SELECT me.name, 'e', j.value ->> '$.id', json(j.value), j.value ->> '$.at' FROM me CROSS JOIN json_each(?3) AS j`;
/** Drops each stored kv record that the push holds a newer version of, so the insert below stores that version. */
const DROP_OLDER_KV = `${ME} DELETE FROM items WHERE user = (SELECT name FROM me) AND kind = 'k' AND EXISTS (
  SELECT 1 FROM json_each(?3) AS j WHERE j.key = items.key AND (j.value ->> '$.updatedAt') > items.updated_at)`;
const INSERT_KV = `${ME} INSERT OR IGNORE INTO items (user, kind, key, body, updated_at)
  SELECT me.name, 'k', j.key, j.value -> '$.value', j.value ->> '$.updatedAt' FROM me CROSS JOIN json_each(?3) AS j`;
/** The user's newest row once the writes are in: the cursor of a client that now holds everything. */
const NEWEST = `${ME} SELECT rid FROM items WHERE user = (SELECT name FROM me) ORDER BY rid DESC LIMIT 1`;

interface PulledRow {
  rid: number;
  kind: 'e' | 'k';
  key: string;
  body: string;
  updated_at: string;
}

/**
 * Stores the pushed events (by id, once) and kv records (the newer `updatedAt` wins), then answers with what changed
 * after the client's cursor, other than this request's own writes. It is one batch, so one round trip and one
 * transaction: the session and epoch checks, the pull, the writes and the count all see the same database.
 */
async function sync(env: Env, request: Request, now: Date): Promise<Answer> {
  const hash = await tokenHash(request);
  const push = await checkedBody(
    async () => parsePush(await readJson(request)),
    () => authorize(env, request),
  );
  const db = env.DB;
  const pushedEvents = JSON.stringify(push.events);
  const pushedKv = JSON.stringify(push.kv);
  const me = [hash, push.epoch] as const;
  const { caller, results } = await inSession(env, hash, [
    db.prepare(PULL).bind(...me, push.after, pushedKv, PULL_LIMIT),
    db.prepare(COUNT).bind(...me, pushedEvents, now.toISOString()),
    db.prepare(INSERT_EVENTS).bind(...me, pushedEvents),
    db.prepare(DROP_OLDER_KV).bind(...me, pushedKv),
    db.prepare(INSERT_KV).bind(...me, pushedKv),
    db.prepare(NEWEST).bind(...me),
  ]);
  if (caller.epoch !== push.epoch) {
    return {
      status: 409,
      body: { error: 'This account was reset on another device', epoch: caller.epoch },
    };
  }

  const [pulled, counted, , , , top] = results;
  const count = (counted?.results[0] as { events: number } | undefined)?.events ?? 0;
  const rows = (pulled?.results ?? []) as PulledRow[];
  const more = rows.length === PULL_LIMIT;
  const newest = (top?.results[0] as { rid: number } | undefined)?.rid ?? 0;
  // Without `more`, the client now holds every row of the user's: the newest was pulled or just written.
  const cursor = more ? (rows.at(-1)?.rid ?? 0) : Math.max(push.after, newest);

  const events: string[] = [];
  const kv: string[] = [];
  for (const row of rows) {
    if (row.kind === 'e') events.push(row.body);
    else
      kv.push(
        `${JSON.stringify(row.key)}:{"value":${row.body},"updatedAt":${JSON.stringify(row.updated_at)}}`,
      );
  }
  return {
    status: 200,
    body: `{"events":[${events.join(',')}],"kv":{${kv.join(',')}},"cursor":${cursor},"more":${more},"count":${count}}`,
  };
}

/** Deletes the user's events and kv records and moves the account to a new epoch. */
async function reset(env: Env, request: Request): Promise<{ epoch: number }> {
  const hash = await tokenHash(request);
  const db = env.DB;
  const { results } = await inSession(env, hash, [
    db.prepare(`DELETE FROM items WHERE user = ${SESSION_USER}`).bind(hash),
    db
      .prepare(`UPDATE users SET events = 0, epoch = epoch + 1 WHERE name = ${SESSION_USER} RETURNING epoch`)
      .bind(hash),
  ]);
  return { epoch: (results[1]?.results[0] as { epoch: number } | undefined)?.epoch ?? 0 };
}

/** Every account, in one round trip with the admin check. */
async function adminUsers(env: Env, request: Request): Promise<AdminUser[]> {
  const [users] = await asAdmin(env, request, (db, guard) => [
    db
      .prepare(
        `SELECT name, created_at AS createdAt, last_seen AS lastSeen, events FROM users WHERE ${BY_ADMIN} ORDER BY name`,
      )
      .bind(...guard),
  ]);
  return (users?.results ?? []) as AdminUser[];
}

/** Gives a user a new PIN and lifts any lock; their open sessions stay open. */
async function setPin(env: Env, request: Request): Promise<void> {
  const { username, pin } = await checkedBody(
    () => credentials(request),
    () => authorizeAdmin(env, request),
  );
  const salt = randomHex(16);
  const hashed = await pinHash(salt, pin);
  const [changed] = await asAdmin(env, request, (db, guard) => [
    db
      .prepare(
        `UPDATE users SET salt = ?4, pin_hash = ?5, failed = 0, locked_until = NULL WHERE name = ?3 AND ${BY_ADMIN}`,
      )
      .bind(...guard, username, salt, hashed),
  ]);
  if ((changed?.meta.changes ?? 0) === 0) throw new HttpError(404, 'No such user');
}

/** One user's whole event log, as stored JSON text joined into an array, in one round trip with the admin check. */
async function adminEvents(env: Env, request: Request, user: string): Promise<string> {
  const [log] = await asAdmin(env, request, (db, guard) => [
    db
      .prepare(`SELECT body FROM items WHERE user = ?3 AND kind = 'e' AND ${BY_ADMIN} ORDER BY key`)
      .bind(...guard, user),
  ]);
  return `[${((log?.results ?? []) as { body: string }[]).map((r) => r.body).join(',')}]`;
}

/**
 * The users after the name ?3, in name order, each marked `in_page` while the events through them add up to at most
 * ?4, and always the first, however many it has: a page of whole users.
 */
const ADMIN_PAGE = `SELECT name, created_at, last_seen, events, (upto <= ?4 OR upto = events) AS in_page FROM (
    SELECT name, created_at, last_seen, events, sum(events) OVER (ORDER BY name ROWS UNBOUNDED PRECEDING) AS upto
    FROM users WHERE name > ?3 AND ${BY_ADMIN})`;
const ADMIN_PAGE_USERS = `SELECT name, created_at AS createdAt, last_seen AS lastSeen, events, in_page AS inPage
  FROM (${ADMIN_PAGE}) ORDER BY name`;
/** The events of the page's users, in the order `adminEvents` serves each log. */
const ADMIN_PAGE_LOGS = `SELECT user, body FROM items
  WHERE kind = 'e' AND user IN (SELECT name FROM (${ADMIN_PAGE}) WHERE in_page) ORDER BY user, key`;

/**
 * A page of the admin page's data (`AdminLogs`) in one request and one round trip: the users that `adminUsers` lists,
 * after `after`, each with the log `adminEvents` serves, joined from the stored JSON text.
 */
async function adminLogs(env: Env, request: Request, after: string): Promise<string> {
  const [listed, items] = await asAdmin(env, request, (db, guard) => [
    db.prepare(ADMIN_PAGE_USERS).bind(...guard, after, ADMIN_PAGE_EVENTS),
    db.prepare(ADMIN_PAGE_LOGS).bind(...guard, after, ADMIN_PAGE_EVENTS),
  ]);
  const rows = (listed?.results ?? []) as (AdminUser & { inPage: number })[];
  const users: AdminUser[] = rows
    .filter((r) => r.inPage === 1)
    .map(({ name, createdAt, lastSeen, events }) => ({ name, createdAt, lastSeen, events }));
  const logs = new Map<string, string[]>();
  for (const { user, body } of (items?.results ?? []) as { user: string; body: string }[]) {
    const log = logs.get(user);
    if (log === undefined) logs.set(user, [body]);
    else log.push(body);
  }
  const next = users.length < rows.length ? (users.at(-1)?.name ?? null) : null;
  const joined = users.map((u) => `[${(logs.get(u.name) ?? []).join(',')}]`);
  return `{"users":${JSON.stringify(users)},"logs":[${joined.join(',')}],"next":${JSON.stringify(next)}}`;
}
