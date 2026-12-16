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
/** The most events and kv records one sync response carries; `more` asks the site to pull again. */
export const PULL_LIMIT = 1000;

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

/** The body of every error answer. */
export interface ErrorReply {
  error: string;
}
