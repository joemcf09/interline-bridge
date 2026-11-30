-- Discord-style webhooks (Nexus "Discord alerts" and similar): run once on the live database.
-- npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-11-30-webhooks.sql
ALTER TABLE members ADD COLUMN hook_hash TEXT DEFAULT '';
ALTER TABLE members ADD COLUMN hook_auto INTEGER DEFAULT 0;
CREATE TABLE IF NOT EXISTS hook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  va TEXT NOT NULL,
  at TEXT NOT NULL,
  kind TEXT DEFAULT '',             -- landed | filed | started | other, as read from the message
  flight TEXT DEFAULT '',
  dep TEXT DEFAULT '',
  arr TEXT DEFAULT '',
  delivered TEXT DEFAULT '[]',      -- shipment ids this message delivered (only with hook_auto on)
  matches TEXT DEFAULT '[]',        -- claimed shipments it would deliver
  raw TEXT DEFAULT ''               -- the message as received, clipped to 4 KB
);
CREATE INDEX IF NOT EXISTS hook_events_va ON hook_events (va, id);
