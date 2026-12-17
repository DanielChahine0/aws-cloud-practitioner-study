/**
 * What the site and the accounts API (api/src/index.ts) send each other; both import this file, so they agree on
 * names, limits and shapes.
 */

/** 3 to 20 lowercase letters, digits, `-` or `_`, starting with a letter or digit; the site lowercases what is typed. */
export const USERNAME = /^[a-z0-9][a-z0-9_-]{2,19}$/;
/** Exactly 4 digits. */
export const PIN = /^\d{4}$/;
/** Wrong PINs in a row before a username locks. */
export const MAX_FAILURES = 5;
/** How long a locked username stays locked. */
export const LOCK_MINUTES = 15;
/** The most events one sync request may push; the site sends a bigger log in several requests. */
export const PUSH_LIMIT = 500;
/** The most kv records one sync request may push. */
export const KV_LIMIT = 100;
/**
 * The most events and kv records one sync response carries; `more` asks the site to pull again. A heavy log (3,580
 * events, about 1 MB of JSON) comes in one response, and the Worker's part of 5,000 rows (parsing D1's answer and
 * joining the stored JSON) takes about 3 ms of CPU on an M4, inside the free plan's 10 ms on a slower server core.
 */
export const PULL_LIMIT = 5000;

/** A kv record as the site stores it (spec 8.1). */
export interface KvItem {
  value: unknown;
  updatedAt: string;
}

/** `POST /signup` and `POST /login`. */
export interface Credentials {
  username: string;
  pin: string;
}

/** The answer to a signup or a login. */
export interface SessionReply {
  user: string;
  token: string;
  admin: boolean;
  /** The account's reset count, which every sync must send back. */
  epoch: number;
}

/** `POST /sync`: the events and kv records the server may lack, and the cursor to pull from. */
export interface SyncRequest {
  epoch: number;
  after: number;
  events: readonly { id: string; at: string }[];
  kv: Readonly<Record<string, KvItem>>;
}

/** The answer to a sync: what changed on the server after the cursor, other than this request's own writes. */
export interface SyncReply {
  events: unknown[];
  kv: Record<string, KvItem>;
  cursor: number;
  /** True when the reply hit `PULL_LIMIT` and more rows wait after `cursor`. */
  more: boolean;
  /** How many events the server holds for this user. */
  count: number;
}

/** The answer to a sync whose epoch is out of date: the account was reset on another device. */
export interface EpochReply {
  error: string;
  epoch: number;
}

/** `GET /admin/users`: one row per account. */
export interface AdminUser {
  name: string;
  createdAt: string;
  lastSeen: string | null;
  events: number;
}

/**
 * The most events one page of `GET /admin/logs` carries, unless its first user alone has more. The Worker passes the
 * stored JSON through, but it still parses D1's answer, at about 0.5 ms per 1,000 events on an Apple M4 and more on
 * Cloudflare's slower cores, so this keeps a page under the free plan's 10 ms of CPU however many users the site gets.
 */
export const ADMIN_PAGE_EVENTS = 8000;

/**
 * `GET /admin/logs` and `GET /admin/logs?after=<name>`: a page of accounts in name order, each with its whole event
 * log, so the admin page needs one request where it needed one per user. A page holds whole users while their events
 * add up to at most `ADMIN_PAGE_EVENTS`, and always at least one.
 */
export interface AdminLogs {
  users: AdminUser[];
  /** `logs[i]` is the event log of `users[i]`, as `GET /admin/events?user=` serves it. */
  logs: unknown[][];
  /** The `after` of the next page, or null when this page ends with the last user. */
  next: string | null;
}

/** The body of every error answer. */
export interface ErrorReply {
  error: string;
}
