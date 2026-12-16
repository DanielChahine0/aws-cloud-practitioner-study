/**
 * The accounts API of CCP Study: a Cloudflare Worker over one D1 database (api/schema.sql), both on the free plan.
 * A user signs up or logs in with a username and a 4-digit PIN and gets a bearer token; sync then stores each user's
 * event log and kv records, the same data a backup file holds (spec 8.3), so the admin page can replay any user's
 * progress with the site's own engine.
 *
 * A 4-digit PIN has only 10,000 values, so no hash protects it once the database leaks; what keeps it from being guessed
 * is the throttle, which locks a username for `LOCK_MINUTES` after `MAX_FAILURES` wrong PINs in a row.
 */
import type { D1Database, D1PreparedStatement } from './d1.ts';
import {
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
      return sync(env, await authorize(env, request), await readJson(request), now);
    case 'POST /reset':
      return { status: 200, body: await reset(env, await authorize(env, request)) };
    case 'GET /admin/users':
      await authorizeAdmin(env, request);
      return { status: 200, body: await adminUsers(env) };
    case 'POST /admin/pin':
      await authorizeAdmin(env, request);
      await setPin(env, await credentials(request));
      return { status: 200, body: { ok: true } };
    case 'GET /admin/events': {
      await authorizeAdmin(env, request);
      const user = new URL(request.url).searchParams.get('user') ?? '';
      return { status: 200, body: await adminEvents(env, user) };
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

async function openSession(env: Env, user: string, epoch: number, now: Date): Promise<SessionReply> {
  const token = randomHex(32);
  await env.DB.prepare('INSERT INTO sessions (token_hash, user, created_at) VALUES (?1, ?2, ?3)')
    .bind(await sha256(token), user, now.toISOString())
    .run();
  return { user, token, admin: isAdmin(env, user), epoch };
}

async function signup(env: Env, { username, pin }: Credentials, now: Date): Promise<SessionReply> {
  const salt = randomHex(16);
  const created = await env.DB.prepare(
    'INSERT INTO users (name, salt, pin_hash, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (name) DO NOTHING',
  )
    .bind(username, salt, await pinHash(salt, pin), now.toISOString())
    .run();
  if (created.meta.changes === 0) throw new HttpError(409, 'That username is taken');
  return openSession(env, username, 0, now);
}

interface UserRow {
  salt: string;
  pin_hash: string;
  epoch: number;
  failed: number;
  locked_until: string | null;
}

const minutesLeft = (until: string, now: Date): number =>
  Math.max(1, Math.ceil((Date.parse(until) - now.getTime()) / 60_000));

const lockedLine = (minutes: number): string =>
  `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;

async function login(env: Env, { username, pin }: Credentials, now: Date): Promise<SessionReply> {
  const user = await env.DB.prepare(
    'SELECT salt, pin_hash, epoch, failed, locked_until FROM users WHERE name = ?1',
  )
    .bind(username)
    .first<UserRow>();
  if (user === null) throw new HttpError(401, 'Wrong username or PIN');
  if (user.locked_until !== null && Date.parse(user.locked_until) > now.getTime()) {
    throw new HttpError(429, lockedLine(minutesLeft(user.locked_until, now)));
  }
  if (!sameHex(await pinHash(user.salt, pin), user.pin_hash)) {
    const failed = user.failed + 1;
    if (failed >= MAX_FAILURES) {
      await env.DB.prepare('UPDATE users SET failed = 0, locked_until = ?2 WHERE name = ?1')
        .bind(username, new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString())
        .run();
      throw new HttpError(429, lockedLine(LOCK_MINUTES));
    }
    await env.DB.prepare('UPDATE users SET failed = ?2 WHERE name = ?1').bind(username, failed).run();
    throw new HttpError(401, 'Wrong username or PIN');
  }
  if (user.failed !== 0 || user.locked_until !== null) {
    await env.DB.prepare('UPDATE users SET failed = 0, locked_until = NULL WHERE name = ?1')
      .bind(username)
      .run();
  }
  return openSession(env, username, user.epoch, now);
}

function bearer(request: Request): string | null {
  const header = request.headers.get('Authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
}

async function authorize(env: Env, request: Request): Promise<string> {
  const token = bearer(request);
  if (token === null) throw new HttpError(401, 'Log in first');
  const row = await env.DB.prepare('SELECT user FROM sessions WHERE token_hash = ?1')
    .bind(await sha256(token))
    .first<{ user: string }>();
  if (row === null) throw new HttpError(401, 'Your session has ended; log in again');
  return row.user;
}

async function authorizeAdmin(env: Env, request: Request): Promise<void> {
  if (!isAdmin(env, await authorize(env, request))) throw new HttpError(403, 'Only an admin may do that');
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

const MAX_RID = 'SELECT coalesce(max(rid), 0) AS rid FROM items';
const INSERT_EVENTS = `INSERT OR IGNORE INTO items (user, kind, key, body, updated_at)
  SELECT ?1, 'e', j.value ->> '$.id', json(j.value), j.value ->> '$.at' FROM json_each(?2) AS j`;
/** Drops each stored kv record that the push holds a newer version of, so the insert below stores that version. */
const DROP_OLDER_KV = `DELETE FROM items WHERE user = ?1 AND kind = 'k' AND EXISTS (
  SELECT 1 FROM json_each(?2) AS j WHERE j.key = items.key AND (j.value ->> '$.updatedAt') > items.updated_at)`;
const INSERT_KV = `INSERT OR IGNORE INTO items (user, kind, key, body, updated_at)
  SELECT ?1, 'k', j.key, j.value -> '$.value', j.value ->> '$.updatedAt' FROM json_each(?2) AS j`;
/** The rows after the cursor, without this request's own writes, which hold rids `(?3, ?4]`. */
const PULL = `SELECT rid, kind, key, body, updated_at FROM items
  WHERE user = ?1 AND rid > ?2 AND (rid <= ?3 OR rid > ?4) ORDER BY rid LIMIT ?5`;

interface PulledRow {
  rid: number;
  kind: 'e' | 'k';
  key: string;
  body: string;
  updated_at: string;
}

/**
 * Stores the pushed events (by id, once) and kv records (the newer `updatedAt` wins), then answers with what changed
 * after the client's cursor. The writes run as one batch, so no other request's rows land inside its rid range, and
 * the pull can leave out exactly the rows this request wrote.
 */
async function sync(env: Env, user: string, body: unknown, now: Date): Promise<Answer> {
  const push = parsePush(body);
  const account = await env.DB.prepare('SELECT epoch FROM users WHERE name = ?1')
    .bind(user)
    .first<{ epoch: number }>();
  if (account === null) throw new HttpError(401, 'Your session has ended; log in again');
  if (account.epoch !== push.epoch) {
    return {
      status: 409,
      body: { error: 'This account was reset on another device', epoch: account.epoch },
    };
  }

  let before = 0;
  let written = 0;
  let added = 0;
  if (push.events.length > 0 || Object.keys(push.kv).length > 0) {
    const db = env.DB;
    const events = JSON.stringify(push.events);
    const kv = JSON.stringify(push.kv);
    const results = await db.batch([
      db.prepare(MAX_RID),
      db.prepare(INSERT_EVENTS).bind(user, events),
      db.prepare(DROP_OLDER_KV).bind(user, kv),
      db.prepare(INSERT_KV).bind(user, kv),
      db.prepare(MAX_RID),
    ] satisfies D1PreparedStatement[]);
    before = (results[0]?.results[0] as { rid: number } | undefined)?.rid ?? 0;
    added = results[1]?.meta.changes ?? 0;
    written = (results[4]?.results[0] as { rid: number } | undefined)?.rid ?? 0;
  }

  const [counted, pulled] = await env.DB.batch([
    env.DB.prepare(
      'UPDATE users SET events = events + ?2, last_seen = ?3 WHERE name = ?1 RETURNING events',
    ).bind(user, added, now.toISOString()),
    env.DB.prepare(PULL).bind(user, push.after, before, written, PULL_LIMIT),
  ]);
  const count = (counted?.results[0] as { events: number } | undefined)?.events ?? 0;
  const rows = (pulled?.results ?? []) as PulledRow[];
  const more = rows.length === PULL_LIMIT;
  const last = rows.at(-1)?.rid ?? 0;
  const cursor = more ? last : Math.max(push.after, written, last);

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
async function reset(env: Env, user: string): Promise<{ epoch: number }> {
  const [, bumped] = await env.DB.batch([
    env.DB.prepare('DELETE FROM items WHERE user = ?1').bind(user),
    env.DB.prepare('UPDATE users SET events = 0, epoch = epoch + 1 WHERE name = ?1 RETURNING epoch').bind(
      user,
    ),
  ]);
  return { epoch: (bumped?.results[0] as { epoch: number } | undefined)?.epoch ?? 0 };
}

async function adminUsers(env: Env): Promise<AdminUser[]> {
  const { results } = await env.DB.prepare(
    'SELECT name, created_at AS createdAt, last_seen AS lastSeen, events FROM users ORDER BY name',
  ).all<AdminUser>();
  return results;
}

/** Gives a user a new PIN and lifts any lock; their open sessions stay open. */
async function setPin(env: Env, { username, pin }: Credentials): Promise<void> {
  const salt = randomHex(16);
  const changed = await env.DB.prepare(
    'UPDATE users SET salt = ?2, pin_hash = ?3, failed = 0, locked_until = NULL WHERE name = ?1',
  )
    .bind(username, salt, await pinHash(salt, pin))
    .run();
  if (changed.meta.changes === 0) throw new HttpError(404, 'No such user');
}

/** One user's whole event log, as stored JSON text joined into an array. */
async function adminEvents(env: Env, user: string): Promise<string> {
  const { results } = await env.DB.prepare(
    "SELECT body FROM items WHERE user = ?1 AND kind = 'e' ORDER BY key",
  )
    .bind(user)
    .all<{ body: string }>();
  return `[${results.map((r) => r.body).join(',')}]`;
}
