-- Relay: a member whose VA system can post to only one Discord webhook points it at the Bridge, and the Bridge posts
-- each message on to the member's own Discord channel, so its PIREP feed keeps working. Run once on the live database.
-- npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-12-06-relay.sql --yes
ALTER TABLE members ADD COLUMN relay_hook TEXT DEFAULT '';
ALTER TABLE hook_events ADD COLUMN relayed INTEGER DEFAULT 0;
