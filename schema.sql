-- Manuqon database (Cloudflare D1). Run once:
--   npx wrangler d1 execute manuqon-db --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash     TEXT NOT NULL,
  pass_salt     TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  plan          TEXT NOT NULL DEFAULT 'free',   -- 'free' | 'pro' (used later for paid features)
  plan_until    INTEGER,                         -- unix seconds, NULL = no expiry
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS estimates (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  part_name      TEXT NOT NULL DEFAULT 'Unnamed part',
  part_no        TEXT NOT NULL DEFAULT '',
  process_family TEXT NOT NULL,
  summary        TEXT NOT NULL DEFAULT '{}',
  data           TEXT NOT NULL DEFAULT '{}',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS estimates_user ON estimates(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS masters (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  k  TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_k ON attempts(k, ts);
