-- Interline Bridge database (Cloudflare D1)
-- npx wrangler d1 execute interline-bridge-db --remote --file=schema.sql

-- A member VA. Its key is shown once when staff create it; only a hash is kept.
CREATE TABLE IF NOT EXISTS members (
  code TEXT PRIMARY KEY,            -- PAC, PRA, ...
  name TEXT NOT NULL,
  site TEXT DEFAULT '',
  key_hash TEXT NOT NULL,
  active INTEGER DEFAULT 1,
  created TEXT NOT NULL,
  hook_hash TEXT DEFAULT '',        -- the member's Discord-style webhook token (hashed); see /api/webhooks
  hook_auto INTEGER DEFAULT 0,      -- 1: a landed/filed message delivers the matching claimed shipments
  hook_token TEXT DEFAULT '',       -- the webhook token, so the airline's contact can see and copy its address
  key_set_at TEXT DEFAULT '',       -- when the airline last made an API key
  last_api_at TEXT DEFAULT '',      -- last call with the API key (updated at most every 10 minutes)
  network TEXT DEFAULT '{}',        -- {"gateways": {"PANC": ["PALJ", ...]}}: where the airline takes freight on from, and to
  crew_hash TEXT DEFAULT '',        -- the crew code pilots claim with (hashed)
  discord_hook TEXT DEFAULT '',     -- the airline's own Discord webhook for new-freight alerts
  alert_mode TEXT DEFAULT 'each',   -- each | digest (every 6 hours) | off
  auto_freight INTEGER DEFAULT 0,  -- make freight for other members when this member's webhook reports a landing at their gateway
  giveback_hours INTEGER DEFAULT 0, -- a claimed piece not delivered in this many hours goes back on the board (0: never)
  digest_at TEXT DEFAULT '',        -- when the last digest went out
  relay_hook TEXT DEFAULT ''        -- the airline's own Discord webhook: every message its webhook address gets is posted there too
);

-- A piece of freight one VA delivered to a gateway, waiting for another VA to fly it onward.
CREATE TABLE IF NOT EXISTS shipments (
  id TEXT PRIMARY KEY,              -- "<from_va>-<ref>", e.g. PAC-PRA-48213-1
  from_va TEXT NOT NULL,
  ref TEXT NOT NULL,                -- the sending VA's own reference
  gateway TEXT NOT NULL,            -- where it is waiting, e.g. PANC
  dest TEXT NOT NULL,               -- final airport, e.g. PAMC
  dest_name TEXT DEFAULT '',
  description TEXT NOT NULL,
  lb INTEGER DEFAULT 0,
  pcs INTEGER DEFAULT 1,
  shc TEXT DEFAULT '[]',            -- special handling codes, JSON list
  shipper TEXT DEFAULT '',
  consignee TEXT DEFAULT '',
  note TEXT DEFAULT '',
  arrived_flight TEXT DEFAULT '',   -- the sending VA's flight that brought it to the gateway
  handed_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',  -- waiting | claimed | delivered
  carrier_va TEXT DEFAULT '',
  carrier_pilot TEXT DEFAULT '',
  carrier_flight TEXT DEFAULT '',
  claimed_at TEXT DEFAULT '',
  delivered_at TEXT DEFAULT '',
  delivered_via TEXT DEFAULT '',    -- flight_report | api | manual
  report_source TEXT DEFAULT '',    -- the flight report's system: fshub | discord
  report_flight_id TEXT DEFAULT '', -- that system's own flight ID (FSHub), when it sends one
  report_pilot_id TEXT DEFAULT '',  -- that system's own pilot ID (FSHub)
  updated TEXT NOT NULL,
  UNIQUE (from_va, ref)
);
CREATE INDEX IF NOT EXISTS shipments_waiting ON shipments (status, gateway);
CREATE INDEX IF NOT EXISTS shipments_from ON shipments (from_va, updated);
CREATE INDEX IF NOT EXISTS shipments_delivered ON shipments (carrier_va, status, delivered_at);

-- What happened to each shipment, in order.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id TEXT NOT NULL,
  at TEXT NOT NULL,
  va TEXT NOT NULL,
  kind TEXT NOT NULL,               -- handed | claimed | released | delivered
  detail TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS events_shipment ON events (shipment_id, id);

-- Messages a member's VA system sent to its Discord-style webhook address (Nexus "Discord alerts" and similar).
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
  raw TEXT DEFAULT '',              -- the message as received, clipped to 4 KB
  relayed INTEGER DEFAULT 0         -- 1: posted on to the airline's Discord, -1: Discord refused it, 0: no relay set
);
CREATE INDEX IF NOT EXISTS hook_events_va ON hook_events (va, id);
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
