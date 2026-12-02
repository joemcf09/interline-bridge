-- Automatic freight: a member's landings (reported through its webhook) at another member's gateway make freight
-- for that member's onward airports. Run once on the live database.
-- npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-12-02-auto-freight.sql --yes
ALTER TABLE members ADD COLUMN auto_freight INTEGER DEFAULT 0;
