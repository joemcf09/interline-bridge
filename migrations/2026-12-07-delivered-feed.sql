-- Delivered feed (GET /api/v1/shipments/delivered): how each delivery was confirmed, and the flight-tracking system's own
-- flight and pilot IDs when a flight report confirmed it (FSHub's flight.arrived / flight.completed). Run once on the live database:
-- npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-12-07-delivered-feed.sql --yes
ALTER TABLE shipments ADD COLUMN delivered_via TEXT DEFAULT '';
ALTER TABLE shipments ADD COLUMN report_source TEXT DEFAULT '';
ALTER TABLE shipments ADD COLUMN report_flight_id TEXT DEFAULT '';
ALTER TABLE shipments ADD COLUMN report_pilot_id TEXT DEFAULT '';
CREATE INDEX IF NOT EXISTS shipments_delivered ON shipments (carrier_va, status, delivered_at);
