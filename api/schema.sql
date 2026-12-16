-- The accounts database of the API (api/src/index.ts), a Cloudflare D1 database on the free plan.
-- Apply it with `wrangler d1 execute ccp-study --remote --file api/schema.sql`; every statement is safe to run again.

-- One row per account: the lowercase username, the salted PIN hash and the login throttle.
-- `events` counts the user's stored events, so a sync can tell the client whether the two logs differ without a scan.
-- `epoch` goes up on every reset, so a device holding the log from before the reset drops it instead of uploading it again.
CREATE TABLE IF NOT EXISTS users (
  name TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen TEXT,
  events INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT
);

-- A login: the SHA-256 of the bearer token, never the token itself.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Each user's event log (`kind` 'e', keyed by event id) and kv records (`kind` 'k', keyed by kv key).
-- `rid` only ever grows, and a changed kv record is stored as a new row, so `rid` is the cursor a device pulls from.
CREATE TABLE IF NOT EXISTS items (
  rid INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('e', 'k')),
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user, kind, key)
);

CREATE INDEX IF NOT EXISTS items_by_user ON items (user, rid);
