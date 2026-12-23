INTERLINE BRIDGE (CLOUDFLARE)
=============================

The Bridge lets member VAs pass freight to each other at gateway airports.
PAC lands at Anchorage with village freight and hands it to the Bridge; PRA
sees it waiting, flies it to the village with its own pilots and ACARS, and
marks it delivered; PAC sees it delivered. Interline is only a bridge: no
shared pilots, database or ACARS. Each member just has a key.

It runs at https://bridge.pac-va.com on the same Cloudflare account as PRA,
and fits Cloudflare's free plan. The public page shows recent handovers
(no pilot names).

WHAT YOU NEED
- Node.js (you already have it if you deploy PRA with Wrangler)
- About 10 minutes

ONE-TIME SETUP
Open PowerShell in this folder, then run each line:

1. Log in to Cloudflare (skip if you're already logged in for PRA):
     npx wrangler login

2. The database is already created (interline-bridge-db) and its id is in
   wrangler.toml. On a fresh Cloudflare account you would run
     npx wrangler d1 create interline-bridge-db
   and paste the database_id it prints into wrangler.toml.

3. Create the tables:
     npx wrangler d1 execute interline-bridge-db --remote --file=schema.sql

4. Put it online:
     npx wrangler deploy

5. Set the staff key (it asks you to type it; make up a long one, keep it private):
     npx wrangler secret put ADMIN_KEY

6. Add PAC and PRA as members. Each command prints a key ONCE; copy it.
   (Replace YOUR-ADMIN-KEY with the key from step 5.)
     curl.exe -X POST https://bridge.pac-va.com/api/admin/members -H "X-Admin-Key: YOUR-ADMIN-KEY" -H "Content-Type: application/json" -d "{\"code\":\"PAC\",\"name\":\"Pagani Air Cargo\",\"site\":\"https://pac-va.com\"}"
     curl.exe -X POST https://bridge.pac-va.com/api/admin/members -H "X-Admin-Key: YOUR-ADMIN-KEY" -H "Content-Type: application/json" -d "{\"code\":\"PRA\",\"name\":\"Pagani Remote Aviation\",\"site\":\"https://pra.pac-va.com\"}"

7. Paste PAC's key into the PAC site: Staff > Site and rules > Interline Bridge,
   with the address https://bridge.pac-va.com, and switch it on.
   PRA's key goes into PRA when PRA's side is built (handoff steps 2 and 3).

LOST OR LEAKED KEY
     curl.exe -X POST https://bridge.pac-va.com/api/admin/members/rotate -H "X-Admin-Key: YOUR-ADMIN-KEY" -H "Content-Type: application/json" -d "{\"code\":\"PAC\"}"
   prints a new key; the old one stops working at once.

ADDING ANOTHER VA LATER (Heritage, Air Malpi...)
   Same as step 6 with their code and name. Give them the key and the API
   list at the top of src/worker.js. A manual page for VAs without their own
   site code comes later.

MEMBER ACCOUNTS (THE WEB APP)  ← the everyday way to run the Bridge
   One time, on the live database, then deploy:
     npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-11-30-accounts.sql
     npx wrangler deploy

   Staff: open https://bridge.pac-va.com/staff and sign in with the admin key.
     - Invite an airline: code, name, website, contact's name -> an invite link.
       Send the link privately (Discord DM). It works once, for 7 days.
     - Manage: see contacts, withdraw invites, switch an airline off, switch
       webhook auto-delivery, read the webhook messages a member's system sent.
     - Lost password: make a new invite link for that airline; the contact uses
       it with the same email to set a new password.
   Airline contacts: https://bridge.pac-va.com/signin
     - Freight: claim what's waiting at gateways, mark it delivered, give it back.
     - Hand over: leave freight at a gateway for another member, by hand.
     - Connection: make the API key (shown once) and the webhook address.
     - Team: invite teammates, remove them. Account: change password.
   No more curl commands for any of this. The admin calls below still work.

CREW PAGE, NETWORKS, DISCORD ALERTS, WIDGET (December 2026)
   One time, on the live database, then deploy (the deploy also turns on the hourly job):
     npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-12-01-crew-network.sql --yes
     npx wrangler deploy
   Each airline, on Connection › Your network and crew: its gateways and the airports it flies on to,
   a crew code for its pilots, a Discord webhook for alerts (each piece, or every 6 hours), and a
   give-back time. Pilots claim at /crew/<CODE>. PAC reads every member's network from
   /api/public/networks. The guide for members is /connect.html.

WEBHOOK ADDRESS FOR NEXUS AND OTHER "DISCORD ONLY" SYSTEMS
   Some VA systems can't call the Bridge's API but can post Discord webhooks
   (Nexus's free "Discord alerts" mod has a Webhook Override per event). The
   Bridge gives each member a webhook address that looks like a Discord one.
   When a "landed" message arrives, the Bridge reads the flight (flight number,
   departure, arrival) and finds that member's claimed shipments for that
   airport. One report delivers only the pieces claimed for that flight
   number; if none recorded one, those held by a pilot whose ID is in the
   report; otherwise just the oldest claim on that route. (A crew-page claim
   can carry an optional flight number for exactly this.) Automatic delivery starts OFF: messages are only recorded, so you
   can check the Bridge reads them right before switching it on.

   One time, on the live database (adds the columns and table):
     npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-11-30-webhooks.sql
     npx wrangler deploy

   For each member that needs one (example: Arctic Air). Add the member first
   (step 6 above, code ARC), then get its address. It is printed ONCE:
     curl.exe -X POST https://bridge.pac-va.com/api/admin/members/hook -H "X-Admin-Key: YOUR-ADMIN-KEY" -H "Content-Type: application/json" -d "{\"code\":\"ARC\"}"
   They paste it into the override for "ACARS Flight Completed" (not "ACARS Landed",
   which doesn't fire for every ACARS) and press Send Event Test.

   See what arrived and how the Bridge read it:
     curl.exe https://bridge.pac-va.com/api/admin/hooks?code=ARC -H "X-Admin-Key: YOUR-ADMIN-KEY"
   When real landings read correctly (kind "landed", the right dep and arr),
   switch automatic delivery on:
     curl.exe -X POST https://bridge.pac-va.com/api/admin/members/hook -H "X-Admin-Key: YOUR-ADMIN-KEY" -H "Content-Type: application/json" -d "{\"code\":\"ARC\",\"auto\":true}"
   A leaked address: same call with \"new\":true prints a new one; the old stops.

   DELIVERED FEED (GET /api/v1/shipments/delivered?since=ISO): a member's own
   deliveries, oldest first, with confirmed_by (flight_report | api | manual)
   and, when FSHub's webhook delivered it, FSHub's flight and pilot IDs. For
   members that pay pilots per delivery (FAE). One time, on the live database:
     npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-12-07-delivered-feed.sql --yes

   RELAY (systems that post to one Discord webhook only, e.g. phpVMS): pointing
   that webhook at the Bridge would take the posts out of the airline's own
   Discord. On its Connection page the airline pastes its channel's webhook
   under "Keep your Discord flight feed"; the Bridge posts a test there, then
   posts every message it gets on to that channel as the system sent it (name,
   avatar, text, embeds). The "Last messages" table shows each was posted.
   One time, on the live database:
     npx wrangler d1 execute interline-bridge-db --remote --file=migrations/2026-12-06-relay.sql --yes
     npx wrangler deploy

TESTS
     node tests/bridge.mjs
   Runs the real Worker against a throwaway database (needs Node 22 or newer).

UPDATING LATER
   Change files, then: npx wrangler deploy

Aircraft-aware cargo (IB-04A)
  The opt-in enhanced API, its separate migration and staff controls are described in
  docs/enhanced-cargo.md and docs/enhanced-cargo-api.md. Enhanced intake defaults off.
  Local regression with Node 22+: node tests/bridge.mjs; node tests/legacy-parity.mjs;
  node --test tests/cargo.mjs. Hosted D1 acceptance is required before activation.
