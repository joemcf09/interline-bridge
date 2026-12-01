-- Crew page, Discord alerts, give-back and member networks. Run once on the live database.
-- npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-12-01-crew-network.sql --yes
ALTER TABLE members ADD COLUMN network TEXT DEFAULT '{}';
ALTER TABLE members ADD COLUMN crew_hash TEXT DEFAULT '';
ALTER TABLE members ADD COLUMN discord_hook TEXT DEFAULT '';
ALTER TABLE members ADD COLUMN alert_mode TEXT DEFAULT 'each';
ALTER TABLE members ADD COLUMN giveback_hours INTEGER DEFAULT 0;
ALTER TABLE members ADD COLUMN digest_at TEXT DEFAULT '';
