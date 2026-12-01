-- Interline accounts: airline contacts sign in, staff sign in with the admin key. Run once on the live database.
-- npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-11-30-accounts.sql
ALTER TABLE members ADD COLUMN hook_token TEXT DEFAULT '';
ALTER TABLE members ADD COLUMN key_set_at TEXT DEFAULT '';
ALTER TABLE members ADD COLUMN last_api_at TEXT DEFAULT '';
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_code TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  created TEXT NOT NULL,
  last_login TEXT DEFAULT '',
  active INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  member_code TEXT NOT NULL,
  contact_name TEXT DEFAULT '',
  created_by TEXT DEFAULT '',
  created TEXT NOT NULL,
  expires TEXT NOT NULL,
  used_at TEXT DEFAULT '',
  revoked INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER,
  role TEXT NOT NULL,
  created TEXT NOT NULL,
  expires TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_attempts (ip TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS login_attempts_ip ON login_attempts (ip, at);
