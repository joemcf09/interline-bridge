// Interline Bridge - Cloudflare Worker
// Freight changes hands between member VAs at gateway airports. One VA delivers a piece to a gateway and hands it to
// the Bridge; another VA picks it up, flies it onward with its own ACARS, and marks it delivered; the VA that started
// it sees it delivered. No shared pilots, database or ACARS: the Bridge only records the handover.
//
// Member API (header  Authorization: Bearer <member key>):
//   GET  /api/v1/me                              who this key belongs to
//   POST /api/v1/shipments        {shipments:[]} hand pieces to the Bridge (repeat-safe: same ref = same shipment)
//   GET  /api/v1/shipments/waiting?gateway=PANC  pieces other VAs left at a gateway
//   GET  /api/v1/shipments/carrying              pieces this VA has claimed and not delivered yet, each with its due time
//   GET  /api/v1/shipments/sent?since=ISO        pieces this VA handed over, with their status
//   GET  /api/v1/shipments/delivered?since=ISO   pieces this VA delivered: how it was confirmed, FSHub flight and pilot IDs
//   GET  /api/v1/shipments/:id                   one shipment and its history
//   POST /api/v1/shipments/:id/claim    {pilot?, flight?}  "we'll take it"
//   POST /api/v1/shipments/:id/release                     give a claimed piece back
//   POST /api/v1/shipments/:id/deliver  {pilot?, flight?}  delivered (claims it first if nobody had)
//   POST /api/v1/shipments/:id/withdraw                    take back a piece you handed over, while nobody has claimed it
//   GET  /api/v1/network   POST /api/v1/network {gateways: {PANC: ["PALJ"], KCVG: []}}  this member's gateways (empty list: anywhere)
// Discord-style webhook (for VA systems that only speak Discord, like Nexus's "Discord alerts" mod):
//   POST /api/webhooks/<CODE>/<hook token>       a Discord webhook message (JSON or multipart payload_json).
//        The flight in it is read (landed / filed / started, flight number, departure, arrival). If it landed at
//        the destination of a shipment that member has claimed, that shipment is a match; with hook_auto on, a
//        match is delivered. With auto_freight on, a landing at another member's gateway also makes freight for the
//        airports that member flies on to (so VAs without their own cargo system still hand freight over).
//        Answers like Discord does (204, or 200 with ?wait=true).
// Accounts (cookie session; the web app at /app uses these):
//   POST /api/auth/login {email, password}      an airline contact signs in
//   POST /api/auth/staff {key}                  Interline staff sign in with the admin key
//   POST /api/auth/logout      GET /api/auth/me
//   GET  /api/join/:token      POST /api/join/:token {name, email, password}   accept an invite link
//   /api/my/*     the signed-in airline: freight, hand over, connection (key, webhook), team
//   /api/staff/*  staff: members, invites, switches, webhook messages
// Crew (pilots, no account; the airline's crew code):
//   GET  /api/public/crew/:CODE                 freight waiting at that airline's gateways (also the website widget)
//   POST /api/crew/:CODE/claim/:id {pilot, code}   a pilot claims a piece for their flight
//   POST /api/crew/:CODE/release/:id {pilot, code} the same pilot gives it back
// Public:
//   GET  /api/public/board        recent shipments and counts, no pilot names
//   GET  /api/public/networks     each member's gateways and the airports it flies on to (PAC reads this)
// Every hour (cron): Discord digests, and claimed pieces past an airline's give-back time go back on the board.
// Staff (header  X-Admin-Key: <ADMIN_KEY>):
//   GET  /api/admin/members
//   POST /api/admin/members         {code, name, site?}  add a member; its key is shown once
//   POST /api/admin/members/rotate  {code}               new key for a member (the old one stops working)
//   POST /api/admin/members/active  {code, active}       switch a member off or on
//   POST /api/admin/members/hook    {code, auto?, new?}  the member's webhook address (new: a new token, shown once);
//                                                       auto: true/false turns automatic delivery on or off
//   GET  /api/admin/hooks?code=ARC                       the last 20 webhook messages from a member, as read
// Secrets (wrangler secret put): ADMIN_KEY.  D1 binding: DB.

const WAIT_DAYS = 30;          // a piece nobody picks up in a month drops off the waiting list
const MAX_BATCH = 50;
const ICAO = /^[A-Z0-9]{3,4}$/;
const REF = /^[A-Za-z0-9_.-]{1,40}$/;
const CODE = /^[A-Z0-9]{2,6}$/;

// ------------------------------------------------------------ helpers
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
const err = (msg, status = 400) => json({ error: msg }, status);
const clip = (s, n) => String(s ?? "").trim().slice(0, n);
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const daysAgo = (d) => new Date(Date.now() - d * 86400e3).toISOString().replace(/\.\d{3}Z$/, "Z");

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function newKey(code) {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return `ib_${code.toLowerCase()}_` + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function readJson(request) {
  try { const d = await request.json(); return d && typeof d === "object" ? d : null; } catch { return null; }
}

async function member(request, env, recordActivity = true) {
  const h = request.headers.get("authorization") || "";
  const key = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!key) return null;
  const m = await env.DB.prepare("SELECT code, name, site, last_api_at FROM members WHERE key_hash = ? AND active = 1").bind(await sha256hex(key)).first();
  if (recordActivity && m && (!m.last_api_at || m.last_api_at < new Date(Date.now() - 600e3).toISOString())) {
    try { await env.DB.prepare("UPDATE members SET last_api_at = ? WHERE code = ?").bind(now(), m.code).run(); } catch { /* older database */ }
  }
  if (m) delete m.last_api_at;
  return m;
}

const isAdmin = (request, env) => safeEqual(request.headers.get("x-admin-key"), env.ADMIN_KEY);

function row(s) {
  if (!s) return s;
  let shc = [];
  try { shc = JSON.parse(s.shc || "[]"); } catch { /* keep [] */ }
  return { ...s, shc };
}

async function event(env, id, va, kind, detail = "") {
  await env.DB.prepare("INSERT INTO events (shipment_id, at, va, kind, detail) VALUES (?,?,?,?,?)")
    .bind(id, now(), va, kind, clip(detail, 200)).run();
}

// ------------------------------------------------------------ shipments
function cleanPiece(p, me) {
  if (!p || typeof p !== "object") return { error: "Each shipment must be an object." };
  const ref = clip(p.ref, 40);
  const gateway = clip(p.gateway, 4).toUpperCase();
  const dest = clip(p.dest, 4).toUpperCase();
  if (!REF.test(ref)) return { ref, error: "ref must be 1-40 letters, digits, dot, dash or underscore." };
  if (!ICAO.test(gateway)) return { ref, error: "gateway must be an airport code like PANC." };
  if (!ICAO.test(dest)) return { ref, error: "dest must be an airport code like PAMC." };
  if (dest === gateway) return { ref, error: "dest is the gateway itself; nothing to fly onward." };
  const description = clip(p.description, 120);
  if (!description) return { ref, error: "description is required." };
  const lb = Math.round(Number(p.lb) || 0);
  if (lb < 0 || lb > 200000) return { ref, error: "lb is out of range." };
  const pcs = Math.max(1, Math.min(999, Math.round(Number(p.pcs) || 1)));
  const shc = Array.isArray(p.shc) ? p.shc.map((c) => clip(c, 4).toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c)).slice(0, 8) : [];
  return {
    piece: {
      id: `${me.code}-${ref}`, from_va: me.code, ref, gateway, dest, dest_name: clip(p.dest_name, 60), description, lb, pcs,
      shc: JSON.stringify(shc), shipper: clip(p.shipper, 80), consignee: clip(p.consignee, 80), note: clip(p.note, 200),
      arrived_flight: clip(p.arrived_flight, 20),
    },
  };
}

async function handOver(request, env, me) {
  const b = await readJson(request);
  const list = b && Array.isArray(b.shipments) ? b.shipments : null;
  if (!list) return err("Send {shipments: [...]}.");
  if (list.length > MAX_BATCH) return err(`At most ${MAX_BATCH} shipments per call.`);
  const out = { accepted: [], unchanged: [], rejected: [] };
  for (const raw of list) {
    const c = cleanPiece(raw, me);
    if (c.error) { out.rejected.push({ ref: c.ref || null, error: c.error }); continue; }
    const p = c.piece;
    const had = await env.DB.prepare("SELECT status FROM shipments WHERE id = ?").bind(p.id).first();
    if (had && had.status !== "waiting") { out.unchanged.push(p.id); continue; }   // already on its way: leave it alone
    const t = now();
    if (had) {
      await env.DB.prepare(`UPDATE shipments SET gateway=?, dest=?, dest_name=?, description=?, lb=?, pcs=?, shc=?, shipper=?,
                            consignee=?, note=?, arrived_flight=?, updated=? WHERE id=?`)
        .bind(p.gateway, p.dest, p.dest_name, p.description, p.lb, p.pcs, p.shc, p.shipper, p.consignee, p.note, p.arrived_flight, t, p.id).run();
      out.unchanged.push(p.id);
      continue;
    }
    await env.DB.prepare(`INSERT INTO shipments (id, from_va, ref, gateway, dest, dest_name, description, lb, pcs, shc, shipper,
                          consignee, note, arrived_flight, handed_at, status, updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'waiting',?)`)
      .bind(p.id, p.from_va, p.ref, p.gateway, p.dest, p.dest_name, p.description, p.lb, p.pcs, p.shc, p.shipper, p.consignee,
        p.note, p.arrived_flight, t, t).run();
    await event(env, p.id, me.code, "handed", p.arrived_flight ? `Arrived on ${p.arrived_flight}` : "");
    out.accepted.push(p.id);
  }
  if (out.accepted.length) { try { await alertNew(env, me.code, out.accepted); } catch { /* an alert never blocks a handover */ } }
  return json(out, out.accepted.length || out.unchanged.length || !out.rejected.length ? 200 : 400);
}

async function waiting(url, env, me) {
  const gw = clip(url.searchParams.get("gateway"), 4).toUpperCase();
  if (gw && !ICAO.test(gw)) return err("gateway must be an airport code like PANC.");
  const sql = `SELECT * FROM shipments WHERE status = 'waiting' AND from_va != ? AND handed_at >= ?
               ${gw ? "AND gateway = ?" : ""} ORDER BY handed_at LIMIT 500`;
  const args = gw ? [me.code, daysAgo(WAIT_DAYS), gw] : [me.code, daysAgo(WAIT_DAYS)];
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return json({ shipments: results.map(row) });
}

// Each piece's due time is when the hourly sweep gives it back to the board: claimed_at plus this member's give-back
// hours (Connection page). null when give-back is off. Same rule as the crew page, so a module needn't read that page.
async function carrying(env, me) {
  const { results } = await env.DB.prepare("SELECT * FROM shipments WHERE status = 'claimed' AND carrier_va = ? ORDER BY claimed_at")
    .bind(me.code).all();
  const m = await env.DB.prepare("SELECT giveback_hours FROM members WHERE code = ?").bind(me.code).first();
  const hours = (m && m.giveback_hours) || 0;
  const due = (at) => hours && Date.parse(at)
    ? new Date(Date.parse(at) + hours * 3600e3).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
  return json({ giveback_hours: hours, shipments: results.map((x) => ({ ...row(x), due: due(x.claimed_at) })) });
}

async function sent(url, env, me) {
  const since = clip(url.searchParams.get("since"), 25) || daysAgo(WAIT_DAYS);
  const { results } = await env.DB.prepare("SELECT * FROM shipments WHERE from_va = ? AND updated >= ? ORDER BY updated DESC LIMIT 500")
    .bind(me.code, since).all();
  return json({ shipments: results.map(row) });
}

// The delivered feed: pieces this member carried and delivered, oldest first from `since` (inclusive), for members that
// credit their pilots per delivery. Poll it with since = the last next_since; a delivery can appear twice at the boundary,
// so key on shipment_id. Weights are pounds.
async function delivered(url, env, me) {
  const since = clip(url.searchParams.get("since"), 25) || daysAgo(WAIT_DAYS);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z?$/.test(since)) return err("since must be an ISO time like 2026-12-07T15:00:00Z.");
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") || "200", 10) || 200));
  const { results } = await env.DB.prepare(`SELECT * FROM shipments WHERE carrier_va = ? AND status = 'delivered' AND delivered_at >= ?
                                            ORDER BY delivered_at, id LIMIT ?`).bind(me.code, since, limit).all();
  return json({ deliveries: results.map(deliveryOut), next_since: results.length ? results[results.length - 1].delivered_at : since,
    more: results.length === limit });
}

function deliveryOut(s) {
  return {
    shipment_id: s.id, ref: s.ref, from_va: s.from_va, description: s.description, pcs: s.pcs,
    weight: s.lb, weight_unit: "lb",
    departure: s.gateway, arrival: s.dest,
    delivered: true, delivered_at: s.delivered_at, claimed_at: s.claimed_at || null,
    confirmed_by: s.delivered_via || "unknown",            // flight_report | api | manual (unknown: delivered before this feed)
    pilot_id: s.carrier_pilot || null, flight: s.carrier_flight || null,
    report_source: s.report_source || null,
    fshub: s.report_source === "fshub" ? { flight_id: s.report_flight_id || null, pilot_id: s.report_pilot_id || null } : null,
  };
}

async function one(id, env) {
  const s = await env.DB.prepare("SELECT * FROM shipments WHERE id = ?").bind(id).first();
  if (!s) return err("No such shipment.", 404);
  const { results } = await env.DB.prepare("SELECT at, va, kind, detail FROM events WHERE shipment_id = ? ORDER BY id").bind(id).all();
  return json({ shipment: row(s), history: results });
}

async function act(request, env, me, id, action, via = "api") {
  const b = (await readJson(request)) || {};
  const pilot = clip(b.pilot, 20), flight = clip(b.flight, 20);
  const s = await env.DB.prepare("SELECT * FROM shipments WHERE id = ?").bind(id).first();
  if (!s) return err("No such shipment.", 404);
  if (s.from_va === me.code) return err("This is your own shipment; another member flies it onward.", 409);
  const t = now();
  if (action === "claim") {
    if (s.status === "claimed" && s.carrier_va === me.code) return one(id, env);
    if (s.status !== "waiting") return err(`Already ${s.status} by ${s.carrier_va}.`, 409);
    const r = await env.DB.prepare(`UPDATE shipments SET status='claimed', carrier_va=?, carrier_pilot=?, carrier_flight=?, claimed_at=?, updated=?
                                    WHERE id=? AND status='waiting'`).bind(me.code, pilot, flight, t, t, id).run();
    if (!r.meta.changes) return err("Someone else just claimed it.", 409);
    await event(env, id, me.code, "claimed", [pilot, flight].filter(Boolean).join(" · "));
    return one(id, env);
  }
  if (action === "release") {
    if (s.status !== "claimed" || s.carrier_va !== me.code) return err("You don't hold this shipment.", 409);
    await env.DB.prepare(`UPDATE shipments SET status='waiting', carrier_va='', carrier_pilot='', carrier_flight='', claimed_at='', updated=?
                          WHERE id=?`).bind(t, id).run();
    await event(env, id, me.code, "released");
    return one(id, env);
  }
  // deliver
  if (s.status === "delivered") return s.carrier_va === me.code ? one(id, env) : err(`Already delivered by ${s.carrier_va}.`, 409);
  if (s.status === "claimed" && s.carrier_va !== me.code) return err(`Claimed by ${s.carrier_va}.`, 409);
  const r = await env.DB.prepare(`UPDATE shipments SET status='delivered', carrier_va=?, carrier_pilot=?, carrier_flight=?,
                                  claimed_at=COALESCE(NULLIF(claimed_at,''), ?), delivered_at=?, updated=?, delivered_via=?
                                  WHERE id=? AND (status='waiting' OR (status='claimed' AND carrier_va=?))`)
    .bind(me.code, pilot || s.carrier_pilot, flight || s.carrier_flight, t, t, t, via, id, me.code).run();
  if (!r.meta.changes) return err("Someone else just took it.", 409);
  await event(env, id, me.code, "delivered", [pilot || s.carrier_pilot, flight || s.carrier_flight].filter(Boolean).join(" · "));
  return one(id, env);
}

// The airline that handed a piece over takes it back, while it's still waiting (handed over too early, wrong gateway).
// The piece and its history are deleted, so the same reference can be handed over again later.
async function withdraw(env, me, id) {
  const s = await env.DB.prepare("SELECT * FROM shipments WHERE id = ?").bind(id).first();
  if (!s) return err("No such shipment.", 404);
  if (s.from_va !== me.code) return err("Only the airline that handed it over can withdraw it.", 403);
  if (s.status !== "waiting") return err(`It's already ${s.status} by ${s.carrier_va || "another member"}, so it can't be withdrawn now.`, 409);
  const r = await env.DB.prepare("DELETE FROM shipments WHERE id = ? AND from_va = ? AND status = 'waiting'").bind(id, me.code).run();
  if (!r.meta.changes) return err("Someone just claimed it, so it can't be withdrawn now.", 409);
  await env.DB.prepare("DELETE FROM events WHERE shipment_id = ?").bind(id).run();
  return json({ ok: true, withdrawn: id });
}

// ------------------------------------------------------------ Discord-style webhooks
const HOOK_BIG = 8 * 1024 * 1024;   // FSHub's flight.completed carries the whole flight path
// An airport code in a flight report: ICAO (PANC) or a 3-character local code with a digit in it (RK1, A69, 3AK), which
// members list for Alaska strips. Plain 3-letter words ("THE", "SEA") aren't codes, so a 3-character one needs a digit.
const APT = "[A-Z][A-Z0-9]{3}|(?=[A-Z0-9]{0,2}[0-9])[A-Z0-9]{3}";

// Every piece of text in a Discord message: content, embed titles, descriptions, fields, author and footer.
function hookText(msg) {
  const parts = [], fields = [];
  const add = (v) => { if (typeof v === "string" && v.trim()) parts.push(v.trim()); };
  add(msg.content); add(msg.username);
  for (const e of Array.isArray(msg.embeds) ? msg.embeds.slice(0, 10) : []) {
    if (!e || typeof e !== "object") continue;
    add(e.title); add(e.description); add(e.author && e.author.name); add(e.footer && e.footer.text);
    for (const f of Array.isArray(e.fields) ? e.fields.slice(0, 25) : []) {
      if (f && typeof f === "object") { fields.push([String(f.name || ""), String(f.value || "")]); add(f.name); add(f.value); }
    }
  }
  return { text: parts.join("\n").replace(/[*_`~|>]/g, ""), fields };
}

// What a message says about the flight. Reads labelled fields first (Arrival: PAMC), then routes in the text (PANC → PAMC).
// FSHub's own webhooks ("raw" delivery to a web server): {_type: "flight.arrived", _data: {plan, airport, ...}}
function readFsHub(msg) {
  const t = String(msg._type || ""), d = msg._data || {}, plan = d.plan || {};
  const kind = { "flight.arrived": "landed", "flight.completed": "filed", "flight.departed": "started" }[t] || "other";
  const icao = (v) => (typeof v === "string" && new RegExp(`^(?:${APT})$`).test(v.toUpperCase()) ? v.toUpperCase() : "");
  const at = icao((d.airport || {}).icao);
  const dep = icao(plan.departure || plan.icao_dep || (d.departure || {}).icao) || (kind === "started" ? at : "");
  const arr = (kind === "landed" ? at : "") || icao(plan.arrival || plan.icao_arr || ((d.arrival || {}).icao)) || (kind === "landed" ? at : "");
  const flight = String(plan.flight_no || plan.callsign || "").replace(/\s+/g, "").toUpperCase().slice(0, 20);
  // FSHub's own IDs, for members that pay their pilots per delivery (delivered feed)
  const id = (v) => (v === undefined || v === null || typeof v === "object" ? "" : String(v).slice(0, 40));
  const user = d.user || d.pilot || {};
  return { kind, flight, dep, arr, source: "fshub", flight_id: id(d.id ?? d.flight_id ?? (d.flight || {}).id), pilot_id: id(user.id ?? d.user_id) };
}

function readFlight(msg) {
  if (typeof msg._type === "string" && msg._data && typeof msg._data === "object") return readFsHub(msg);
  const { text, fields } = hookText(msg);
  const clean = (v) => v.replace(/[*_`~|>]/g, "").toUpperCase();
  // phpVMS sends bold labels ("**Dep.Airport**"), so markdown is stripped from the name before matching it
  const field = (re) => { const f = fields.find(([n]) => re.test(n.replace(/[*_`~|>]/g, ""))); return f ? clean(f[1]) : ""; };
  const apt = (v) => { const m = v && v.match(new RegExp(`\\b(${APT})\\b`)); return m ? m[1] : ""; };
  let dep = apt(field(/^\s*(dep|departure|origin|from)\b/i)), arr = apt(field(/^\s*(arr|arrival|destination|dest|to)\b/i));
  if (!dep || !arr) {
    const U = clean(text);
    const m = U.match(new RegExp(`\\b(${APT})\\s*(?:→|->|➜|⇒|>|–|—|-|TO)\\s*(${APT})\\b`));
    if (m) { dep = dep || m[1]; arr = arr || m[2]; }
  }
  const lower = text.toLowerCase();
  const kind = /\b(landed|landing|arrived|touchdown|on blocks|in blocks)\b/.test(lower) ? "landed"
    : /\b(pirep|filed|completed|accepted)\b/.test(lower) ? "filed"
    : /\b(started|departed|departing|took off|takeoff|boarding|pushback)\b/.test(lower) ? "started" : "other";
  let flight = field(/^\s*(flight|flight\s*(number|no\.?|#)|callsign|flt)\s*:?\s*$/i)   // the whole name: phpVMS also sends "Flight Time"
   .replace(/\s+/g, "").slice(0, 12);
  if (!flight) { const m = clean(text).match(/\b([A-Z]{2,3}\s?\d{1,4}[A-Z]?)\b/); flight = m ? m[1].replace(/\s/g, "") : ""; }
  return { kind, flight: flight.slice(0, 20), dep, arr };
}

// Which of an airline's claims one flight report delivers. A report names a flight and a route, not a shipment, and an
// airline can hold several pieces on the same route for different pilots, so one landing must not deliver them all:
//   1. the pieces claimed for this flight number, when the claim recorded one;
//   2. otherwise the pieces held by a pilot whose ID appears in the report;
//   3. otherwise only the oldest claim on that route (the rest wait for their own flights, or for Delivered by hand).
// a phpVMS leg suffix ("FA3835/L.2") is the same flight: compared without it
const normFlight = (v) => String(v || "").split("/")[0].toUpperCase().replace(/[^A-Z0-9]/g, "");
// A pilot often types just the number when claiming ("8066") while the report says "FA8066": same flight.
const sameFlight = (claim, report) => {
  const a = normFlight(claim), b = normFlight(report);
  if (!a || !b) return false;
  if (a === b) return true;
  const num = (v) => v.replace(/^[A-Z]+/, "");
  return (/^\d+[A-Z]?$/.test(a) || /^\d+[A-Z]?$/.test(b)) && num(a) === num(b);
};
function pickDeliveries(claims, f, text) {
  if (!claims.length) return [];
  const flt = normFlight(f.flight);
  if (flt) {
    const byFlight = claims.filter((c) => sameFlight(c.carrier_flight, flt));
    if (byFlight.length) return byFlight.map((c) => c.id);
  }
  const U = String(text || "").toUpperCase();
  const byPilot = claims.filter((c) => c.carrier_pilot && c.carrier_pilot.length >= 3
    && new RegExp(`(^|[^A-Z0-9])${c.carrier_pilot.replace(/[^A-Z0-9_-]/g, "")}([^A-Z0-9]|$)`).test(U));
  if (byPilot.length) return byPilot.map((c) => c.id);
  return [claims[0].id];
}

async function hookMessage(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("multipart/form-data")) {
    const form = await request.formData();
    const p = form.get("payload_json");
    try { return { msg: JSON.parse(typeof p === "string" ? p : await p.text()), raw: String(p).slice(0, 4096) }; } catch { return null; }
  }
  const raw = await request.text();
  if (raw.length > HOOK_BIG) return null;
  try { const msg = JSON.parse(raw); return msg && typeof msg === "object" ? { msg, raw: raw.slice(0, 4096) } : null; } catch { return null; }
}

// A call to a member's webhook address that the Bridge turned away, so the member and staff can see it happened
// (an old address, a cut-off copy, a format it can't read). Never stores the token.
async function hookRefused(env, code, why, raw = "") {
  try {
    if (!(await env.DB.prepare("SELECT code FROM members WHERE code = ?").bind(code).first())) return;
    await env.DB.prepare(`INSERT INTO hook_events (va, at, kind, flight, dep, arr, delivered, matches, raw) VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(code, now(), why.slice(0, 120), "", "", "", "[]", "[]", String(raw).slice(0, 4096)).run();
  } catch { /* logging never breaks the answer */ }
}

// Relay: post the member's own message on to its own Discord channel, as its system sent it (name, avatar, text and
// embeds; attachments and buttons can't be passed on). For systems that post to one webhook only, such as phpVMS.
async function relay(hook, msg) {
  const out = {};
  for (const k of ["content", "embeds", "username", "avatar_url", "tts", "allowed_mentions"]) if (msg[k] !== undefined) out[k] = msg[k];
  if (typeof out.content === "string") out.content = out.content.slice(0, 2000);
  if (Array.isArray(out.embeds)) out.embeds = out.embeds.slice(0, 10);
  if (!out.content && !(Array.isArray(out.embeds) && out.embeds.length)) return false;
  return postDiscord(hook, out);
}

async function webhook(request, env, url, code, token) {
  const who = await env.DB.prepare("SELECT code, hook_hash, hook_auto, auto_freight, relay_hook FROM members WHERE code = ? AND active = 1").bind(code).first();
  if (!who || !who.hook_hash || !safeEqual(who.hook_hash, await sha256hex(token))) {
    await hookRefused(env, code, who && who.hook_hash ? "refused: old or wrong address (make sure the newest one is pasted)" : "refused: no webhook address set up yet");
    return err("Unknown webhook.", 404);
  }
  // a sender that gets an error retries and then switches the webhook off (FSHub does), so never refuse a big one outright
  if (Number(request.headers.get("content-length") || 0) > HOOK_BIG) {
    await env.DB.prepare(`INSERT INTO hook_events (va, at, kind, flight, dep, arr, delivered, matches, raw) VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(code, now(), "too large", "", "", "", "[]", "[]", "(message over 8 MB, not read)").run();
    return new Response(null, { status: 204 });
  }
  const copy = request.clone();
  const got = await hookMessage(request);
  if (!got) {
    let peek = "";
    try { peek = (await copy.text()).slice(0, 2000); } catch { /* unreadable body */ }
    await hookRefused(env, code, `refused: couldn't read the message (${(request.headers.get("content-type") || "no content type").slice(0, 60)})`, peek);
    return err("Send a Discord webhook message (JSON).");
  }
  const relayed = who.relay_hook ? ((await relay(who.relay_hook, got.msg)) ? 1 : -1) : 0;
  const f = readFlight(got.msg);
  let matches = [];
  if (f.arr && (f.kind === "landed" || f.kind === "filed")) {
    const { results } = await env.DB.prepare(`SELECT id, carrier_flight, carrier_pilot FROM shipments WHERE status = 'claimed' AND carrier_va = ? AND dest = ?
                                              ${f.dep ? "AND gateway = ?" : ""} ORDER BY claimed_at LIMIT 50`)
      .bind(...(f.dep ? [code, f.arr, f.dep] : [code, f.arr])).all();
    matches = pickDeliveries(results, f, String(got.raw || ""));   // the whole message, so a pilot ID anywhere in it counts
  }
  const delivered = [];
  if (who.hook_auto && matches.length) {
    const t = now();
    for (const id of matches) {
      const r = await env.DB.prepare(`UPDATE shipments SET status='delivered', carrier_flight=COALESCE(NULLIF(?, ''), carrier_flight),
                                      delivered_at=?, updated=?, delivered_via='flight_report', report_source=?, report_flight_id=?, report_pilot_id=?
                                      WHERE id=? AND status='claimed' AND carrier_va=?`)
        .bind(f.flight, t, t, f.source || "discord", f.flight_id || "", f.pilot_id || "", id, code).run();
      if (r.meta.changes) { delivered.push(id); await event(env, id, code, "delivered", `${f.flight || "Flight"} landed ${f.arr} (webhook)`); }
    }
  }
  if (who.auto_freight && f.arr && (f.kind === "landed" || f.kind === "filed")) {
    try { await autoFreight(env, code, f); } catch { /* freight making never breaks a delivery */ }
  }
  await env.DB.prepare(`INSERT INTO hook_events (va, at, kind, flight, dep, arr, delivered, matches, raw, relayed) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(code, now(), f.kind, f.flight, f.dep, f.arr, JSON.stringify(delivered), JSON.stringify(matches), got.raw, relayed).run();
  // answer like Discord: 204, or the "message" with ?wait=true
  if (url.searchParams.get("wait") === "true") return json({ id: String(Date.now()), type: 0, content: "", channel_id: "interline-bridge" });
  return new Response(null, { status: 204 });
}

// Automatic freight. A landing at another member's gateway makes one piece for each member that flies on from there to
// airports it names (a member that names none gets nothing: the Bridge never guesses its routes). The same flight
// reported twice (landed, then filed) makes the same pieces once.
const AUTO_CARGO = [["Store restock: dry goods", 120, 900], ["Mail and parcels", 60, 600], ["Medical supplies", 40, 300, "PIL"],
  ["Spare parts", 50, 700], ["Fresh produce", 150, 800, "PER"], ["Tools and hardware", 80, 650], ["Clinic supplies", 30, 250, "PIL"],
  ["Electronics", 40, 400], ["Construction fittings", 200, 1200], ["School supplies", 60, 400]];
async function autoFreight(env, code, f) {
  const day = now().slice(0, 10);
  const seed = await sha256hex(`auto:${code}:${f.flight || ""}:${f.dep || ""}:${f.arr}:${day}`);
  let n = 0;
  const pick = (max) => parseInt(seed.slice((n++ * 4) % 56, (n * 4) % 56 || 56), 16) % max;
  const pieces = [];
  for (const m of (await watchers(env, f.arr, code)).slice(0, 4)) {
    const dests = (parseNet(m.network).gateways[f.arr] || []).filter((d) => d !== f.arr);
    if (!dests.length) continue;
    const [what, lo, hi, shc] = AUTO_CARGO[pick(AUTO_CARGO.length)];
    const ref = `AF${seed.slice(0, 10).toUpperCase()}${m.code}`;
    pieces.push({ ref, gateway: f.arr, dest: dests[pick(dests.length)], description: what, lb: Math.round((lo + pick(hi - lo + 1)) / 5) * 5,
      pcs: 1 + pick(8), shc: shc ? [shc] : [], arrived_flight: f.flight, note: "" });
  }
  const added = [];
  for (const raw of pieces) {
    const c = cleanPiece(raw, { code });
    if (c.error) continue;
    const p = c.piece, t = now();
    if (await env.DB.prepare("SELECT id FROM shipments WHERE id = ?").bind(p.id).first()) continue;
    await env.DB.prepare(`INSERT INTO shipments (id, from_va, ref, gateway, dest, dest_name, description, lb, pcs, shc, shipper,
                          consignee, note, arrived_flight, handed_at, status, updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'waiting',?)`)
      .bind(p.id, p.from_va, p.ref, p.gateway, p.dest, p.dest_name, p.description, p.lb, p.pcs, p.shc, p.shipper, p.consignee,
        p.note, p.arrived_flight, t, t).run();
    await event(env, p.id, code, "handed", `${f.flight || "Flight"} landed ${f.arr} (automatic freight)`);
    added.push(p.id);
  }
  if (added.length) { try { await alertNew(env, code, added); } catch { /* alerts never block */ } }
  return added;
}

// ------------------------------------------------------------ public board
async function board(env) {
  const since = daysAgo(WAIT_DAYS);
  const { results } = await env.DB.prepare(`SELECT from_va, gateway, dest, dest_name, description, lb, pcs, shc, status, carrier_va,
                                             handed_at, delivered_at FROM shipments WHERE updated >= ? ORDER BY updated DESC LIMIT 40`)
    .bind(since).all();
  const counts = { waiting: 0, claimed: 0, delivered: 0 };
  const { results: c } = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM shipments WHERE updated >= ? GROUP BY status").bind(since).all();
  for (const r of c) counts[r.status] = r.n;
  const { results: m } = await env.DB.prepare("SELECT code, name, site FROM members WHERE active = 1 ORDER BY created").all();
  return json({ members: m, counts, days: WAIT_DAYS, shipments: results.map(row), generated: now() }, 200,
    { "access-control-allow-origin": "*" });
}

// ------------------------------------------------------------ staff
async function admin(request, env, path) {
  if (!env.ADMIN_KEY) return err("ADMIN_KEY is not set on the Worker (npx wrangler secret put ADMIN_KEY).", 503);
  if (!isAdmin(request, env)) return err("Wrong or missing admin key.", 403);
  if (request.method === "GET" && path === "/api/admin/hooks") {
    const code = clip(new URL(request.url).searchParams.get("code"), 6).toUpperCase();
    const { results } = await env.DB.prepare(`SELECT id, va, at, kind, flight, dep, arr, delivered, matches, raw FROM hook_events
                                              ${code ? "WHERE va = ?" : ""} ORDER BY id DESC LIMIT 20`).bind(...(code ? [code] : [])).all();
    return json({ events: results.map((e) => ({ ...e, delivered: JSON.parse(e.delivered || "[]"), matches: JSON.parse(e.matches || "[]") })) });
  }
  if (request.method === "GET" && path === "/api/admin/members") {
    const { results } = await env.DB.prepare("SELECT code, name, site, active, created FROM members ORDER BY created").all();
    return json({ members: results });
  }
  if (request.method !== "POST") return err("Not found.", 404);
  const b = (await readJson(request)) || {};
  const code = clip(b.code, 6).toUpperCase();
  if (!CODE.test(code)) return err("code must be 2-6 capital letters or digits, like PAC.");
  const had = await env.DB.prepare("SELECT code FROM members WHERE code = ?").bind(code).first();
  if (path === "/api/admin/members") {
    if (had) return err(`${code} is already a member. Use rotate for a new key.`, 409);
    const name = clip(b.name, 80);
    if (!name) return err("name is required.");
    const key = newKey(code);
    await env.DB.prepare("INSERT INTO members (code, name, site, key_hash, active, created) VALUES (?,?,?,?,1,?)")
      .bind(code, name, clip(b.site, 120), await sha256hex(key), now()).run();
    return json({ code, name, key, note: "Give this key to the member. It is not shown again." }, 201);
  }
  if (!had) return err(`${code} is not a member.`, 404);
  if (path === "/api/admin/members/rotate") {
    const key = newKey(code);
    await env.DB.prepare("UPDATE members SET key_hash = ? WHERE code = ?").bind(await sha256hex(key), code).run();
    return json({ code, key, note: "The old key has stopped working." });
  }
  if (path === "/api/admin/members/hook") {
    const cur = await env.DB.prepare("SELECT hook_hash, hook_auto FROM members WHERE code = ?").bind(code).first();
    const out = { code };
    if (b.new || !cur.hook_hash) {
      const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      await setHook(env, code, token);
      out.url = `${new URL(request.url).origin}/api/webhooks/${code}/${token}`;
      out.note = "Paste this address where the VA system asks for a Discord webhook URL. It is not shown again; send new:true for another.";
    } else {
      out.note = "This member already has a webhook address. Send new:true to replace it (the old one stops working).";
    }
    if (typeof b.auto === "boolean") {
      await env.DB.prepare("UPDATE members SET hook_auto = ? WHERE code = ?").bind(b.auto ? 1 : 0, code).run();
      out.auto = b.auto;
    } else {
      out.auto = !!cur.hook_auto;
    }
    return json(out, out.url ? 201 : 200);
  }
  if (path === "/api/admin/members/active") {
    await env.DB.prepare("UPDATE members SET active = ? WHERE code = ?").bind(b.active ? 1 : 0, code).run();
    return json({ code, active: !!b.active });
  }
  return err("Not found.", 404);
}

// ------------------------------------------------------------ accounts, invites and sessions
const SESSION_DAYS = 30, INVITE_DAYS = 7, PBKDF2_ROUNDS = 20000;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const token = (n = 24) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const daysFromNow = (d) => new Date(Date.now() + d * 86400e3).toISOString().replace(/\.\d{3}Z$/, "Z");

async function setHook(env, code, tok) {
  await env.DB.prepare("UPDATE members SET hook_hash = ?, hook_token = ? WHERE code = ?").bind(await sha256hex(tok), tok, code).run();
}

async function hashPassword(pw, salt = token(16)) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: PBKDF2_ROUNDS }, k, 256);
  return `pbkdf2$${PBKDF2_ROUNDS}$${salt}$${b64u(new Uint8Array(bits))}`;
}
async function checkPassword(pw, stored) {
  const [, , salt] = String(stored || "").split("$");
  return !!salt && safeEqual(await hashPassword(pw, salt), stored);
}

const ipOf = (request) => request.headers.get("cf-connecting-ip") || "local";
async function tooManyLogins(env, request) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND at >= ?")
    .bind(ipOf(request), new Date(Date.now() - 15 * 60e3).toISOString()).first();
  return (r && r.n) >= 10;
}
async function failedLogin(env, request) {
  await env.DB.prepare("INSERT INTO login_attempts (ip, at) VALUES (?, ?)").bind(ipOf(request), new Date().toISOString()).run();
  await env.DB.prepare("DELETE FROM login_attempts WHERE at < ?").bind(new Date(Date.now() - 86400e3).toISOString()).run();
}

function cookieOf(request, name) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : "";
}
// staff and airline sign-ins use separate cookies, so one person can be signed in as both in the same browser
const COOKIE = { staff: "ib_staff", member: "ib_s" };
const sessionCookie = (tok, days, role = "member") => `${COOKIE[role]}=${tok}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${days * 86400}`;

async function startSession(env, role, accountId) {
  const tok = token(32);
  await env.DB.prepare("INSERT INTO sessions (token_hash, account_id, role, created, expires) VALUES (?,?,?,?,?)")
    .bind(await sha256hex(tok), accountId ?? null, role, now(), daysFromNow(role === "staff" ? 1 : SESSION_DAYS)).run();
  return sessionCookie(tok, role === "staff" ? 1 : SESSION_DAYS, role);
}

// The signed-in person: {role:"staff"} or {role:"member", account, member}. Browser calls must also send X-Interline: 1
// (a page on another site can't add that header, so a stolen click can't act for the user).
async function session(request, env, role = "member") {
  const tok = cookieOf(request, COOKIE[role]);
  if (!tok) return null;
  const s = await env.DB.prepare("SELECT * FROM sessions WHERE token_hash = ? AND expires > ? AND role = ?").bind(await sha256hex(tok), now(), role).first();
  if (!s) return null;
  if (s.role === "staff") return env.ADMIN_KEY ? { role: "staff" } : null;
  const a = await env.DB.prepare("SELECT id, member_code, name, email, last_login FROM accounts WHERE id = ? AND active = 1").bind(s.account_id).first();
  if (!a) return null;
  const m = await env.DB.prepare("SELECT code, name, site FROM members WHERE code = ? AND active = 1").bind(a.member_code).first();
  return m ? { role: "member", account: a, member: m } : null;
}
const browserCall = (request) => request.method === "GET" || request.headers.get("x-interline") === "1";

async function authRoutes(request, env, path) {
  if (!browserCall(request)) return err("Missing X-Interline header.", 403);
  const as = new URL(request.url).searchParams.get("as") === "staff" ? "staff" : "member";
  if (path === "/api/auth/me") {
    const me = await session(request, env, as);
    if (!me) return json({ signed_in: false });
    return json({ signed_in: true, role: me.role, account: me.account || null, member: me.member || null });
  }
  if (request.method !== "POST") return err("Not found.", 404);
  if (path === "/api/auth/logout") {
    const tok = cookieOf(request, COOKIE[as]);
    if (tok) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256hex(tok)).run();
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0, as) });
  }
  if (await tooManyLogins(env, request)) return err("Too many sign-in attempts. Wait 15 minutes and try again.", 429);
  const b = (await readJson(request)) || {};
  if (path === "/api/auth/staff") {
    if (!env.ADMIN_KEY) return err("ADMIN_KEY is not set on the Worker.", 503);
    if (!isAdmin({ headers: new Headers({ "x-admin-key": String(b.key || "").trim() }) }, env)) { await failedLogin(env, request); return err("That isn't the admin key.", 403); }
    return json({ ok: true, role: "staff" }, 200, { "set-cookie": await startSession(env, "staff") });
  }
  if (path === "/api/auth/login") {
    const email = clip(b.email, 254).toLowerCase();
    const a = await env.DB.prepare("SELECT id, pass_hash FROM accounts WHERE email = ? AND active = 1").bind(email).first();
    if (!a || !(await checkPassword(String(b.password || ""), a.pass_hash))) { await failedLogin(env, request); return err("Wrong email or password.", 403); }
    await env.DB.prepare("UPDATE accounts SET last_login = ? WHERE id = ?").bind(now(), a.id).run();
    return json({ ok: true, role: "member" }, 200, { "set-cookie": await startSession(env, "member", a.id) });
  }
  return err("Not found.", 404);
}

async function newInvite(env, code, contactName, by) {
  const tok = token(24);
  await env.DB.prepare("INSERT INTO invites (token_hash, member_code, contact_name, created_by, created, expires) VALUES (?,?,?,?,?,?)")
    .bind(await sha256hex(tok), code, clip(contactName, 60), clip(by, 60), now(), daysFromNow(INVITE_DAYS)).run();
  return tok;
}
async function inviteRow(env, tok) {
  return env.DB.prepare(`SELECT i.*, m.name AS member_name FROM invites i JOIN members m ON m.code = i.member_code
                         WHERE i.token_hash = ? AND i.used_at = '' AND i.revoked = 0 AND i.expires > ? AND m.active = 1`)
    .bind(await sha256hex(tok), now()).first();
}

async function joinRoutes(request, env, tok) {
  const inv = await inviteRow(env, tok);
  if (!inv) return err("This invite link has been used, has expired, or was withdrawn. Ask Interline staff for a new one.", 404);
  if (request.method === "GET") return json({ member: { code: inv.member_code, name: inv.member_name }, contact_name: inv.contact_name, expires: inv.expires });
  if (request.method !== "POST" || !browserCall(request)) return err("Not found.", 404);
  const b = (await readJson(request)) || {};
  const name = clip(b.name, 60), email = clip(b.email, 254).toLowerCase(), pw = String(b.password || "");
  if (!name) return err("Enter your name.");
  if (!EMAIL.test(email)) return err("Enter a valid email address.");
  if (pw.length < 10 || pw.length > 200) return err("Use a password of at least 10 characters.");
  const had = await env.DB.prepare("SELECT id, member_code FROM accounts WHERE email = ?").bind(email).first();
  if (had && had.member_code !== inv.member_code) return err("That email already belongs to another airline's account. Use a different email.", 409);
  let id;
  if (had) {    // an invite for an existing contact resets their password (lost passwords go through staff)
    await env.DB.prepare("UPDATE accounts SET name = ?, pass_hash = ?, active = 1 WHERE id = ?").bind(name, await hashPassword(pw), had.id).run();
    await env.DB.prepare("DELETE FROM sessions WHERE account_id = ?").bind(had.id).run();
    id = had.id;
  } else {
    const r = await env.DB.prepare("INSERT INTO accounts (member_code, name, email, pass_hash, created) VALUES (?,?,?,?,?) RETURNING id")
      .bind(inv.member_code, name, email, await hashPassword(pw), now()).first();
    id = r.id;
  }
  const used = await env.DB.prepare("UPDATE invites SET used_at = ? WHERE id = ? AND used_at = ''").bind(now(), inv.id).run();
  if (!used.meta.changes) return err("This invite link was just used.", 409);
  await env.DB.prepare("UPDATE accounts SET last_login = ? WHERE id = ?").bind(now(), id).run();
  return json({ ok: true, member: inv.member_code }, 200, { "set-cookie": await startSession(env, "member", id) });
}

// ------------------------------------------------------------ the airline's own pages (/api/my/*)
async function lastActivity(env, code) {
  const r = await env.DB.prepare("SELECT at, kind FROM events WHERE va = ? ORDER BY id DESC LIMIT 1").bind(code).first();
  return r ? { at: r.at, kind: r.kind } : null;
}

async function myRoutes(request, env, url, path, me) {
  const code = me.member.code, get = request.method === "GET", post = request.method === "POST";
  const m = me.member;
  if (get && path === "/api/my/freight") {
    const gw = clip(url.searchParams.get("gateway"), 4).toUpperCase();
    const w = await (await waiting(url, env, m)).json();
    const c = await (await carrying(env, m)).json();
    const s = await (await sent(url, env, m)).json();
    const { results: gws } = await env.DB.prepare(`SELECT gateway, COUNT(*) AS n FROM shipments WHERE status = 'waiting' AND from_va != ? AND handed_at >= ?
                                                   GROUP BY gateway ORDER BY n DESC`).bind(code, daysAgo(WAIT_DAYS)).all();
    return json({ waiting: w.shipments || [], carrying: c.shipments || [], sent: s.shipments || [], gateways: gws, gateway: gw });
  }
  if (post && path === "/api/my/handover") return handOver(request, env, m);
  const act_ = path.match(/^\/api\/my\/shipments\/([A-Za-z0-9_.-]{1,48})\/(claim|release|deliver)$/);
  if (post && act_) return act(request, env, m, act_[1], act_[2], "manual");   // the member's own page
  const wd = path.match(/^\/api\/my\/shipments\/([A-Za-z0-9_.-]{1,48})\/withdraw$/);
  if (post && wd) return withdraw(env, m, wd[1]);
  if (get && path === "/api/my/connection") {
    const row = await env.DB.prepare("SELECT hook_hash, hook_token, hook_auto, key_set_at, last_api_at, relay_hook FROM members WHERE code = ?").bind(code).first();
    const { results } = await env.DB.prepare("SELECT at, kind, flight, dep, arr, delivered, matches, relayed FROM hook_events WHERE va = ? ORDER BY id DESC LIMIT 10").bind(code).all();
    return json({
      hook_url: row.hook_token ? `${url.origin}/api/webhooks/${code}/${row.hook_token}` : "",
      hook_hidden: !!row.hook_hash && !row.hook_token,        // made before addresses were kept: replace it to see it here
      hook_auto: !!row.hook_auto, key_set_at: row.key_set_at || "", last_api_at: row.last_api_at || "",
      relay_set: !!row.relay_hook, relay_hint: row.relay_hook ? row.relay_hook.replace(/\/[A-Za-z0-9_-]{20,100}$/, "/••••") : "",
      hook_events: results.map((e) => ({ ...e, delivered: JSON.parse(e.delivered || "[]"), matches: JSON.parse(e.matches || "[]") })),
    });
  }
  if (post && path === "/api/my/key") {
    const key = newKey(code);
    await env.DB.prepare("UPDATE members SET key_hash = ?, key_set_at = ? WHERE code = ?").bind(await sha256hex(key), now(), code).run();
    return json({ key, note: "Copy it now: it isn't shown again. Any older key has stopped working." });
  }
  if (post && path === "/api/my/hook") {
    const b = (await readJson(request)) || {};
    const out = {};
    if (b.new) { const tok = token(24); await setHook(env, code, tok); out.hook_url = `${url.origin}/api/webhooks/${code}/${tok}`; }
    if (typeof b.auto === "boolean") { await env.DB.prepare("UPDATE members SET hook_auto = ? WHERE code = ?").bind(b.auto ? 1 : 0, code).run(); out.hook_auto = b.auto; }
    if (typeof b.relay === "string") {
      const h = b.relay.trim();
      if (h && !DISCORD_HOOK.test(h)) return err("That isn't a Discord webhook address (it starts https://discord.com/api/webhooks/).");
      if (h && !(await postDiscord(h, { embeds: [{ title: "Interline Bridge relay is on", color: 0xB5873A,
        description: `Flight reports ${code}'s system sends to its Bridge webhook address will be posted here too.` }] })))
        return err("Discord didn't accept a test message at that address. Check the webhook in your Discord channel settings.", 502);
      await env.DB.prepare("UPDATE members SET relay_hook = ? WHERE code = ?").bind(h, code).run();
      out.relay_set = !!h;
    }
    return json(out);
  }
  if (get && path === "/api/my/team") {
    const { results: people } = await env.DB.prepare("SELECT id, name, email, created, last_login FROM accounts WHERE member_code = ? AND active = 1 ORDER BY created").bind(code).all();
    const { results: pending } = await env.DB.prepare("SELECT id, contact_name, created, expires FROM invites WHERE member_code = ? AND used_at = '' AND revoked = 0 AND expires > ? ORDER BY id DESC")
      .bind(code, now()).all();
    return json({ people: people.map((p) => ({ ...p, you: p.id === me.account.id })), pending });
  }
  if (post && path === "/api/my/team/invite") {
    const b = (await readJson(request)) || {};
    const tok = await newInvite(env, code, b.name, me.account.name);
    return json({ link: `${url.origin}/join/${tok}`, expires_days: INVITE_DAYS });
  }
  if (post && path === "/api/my/team/remove") {
    const b = (await readJson(request)) || {};
    if (Number(b.id) === me.account.id) return err("You can't remove yourself. Ask a teammate or Interline staff.", 409);
    const r = await env.DB.prepare("UPDATE accounts SET active = 0 WHERE id = ? AND member_code = ?").bind(Number(b.id), code).run();
    await env.DB.prepare("DELETE FROM sessions WHERE account_id = ?").bind(Number(b.id)).run();
    return r.meta.changes ? json({ ok: true }) : err("Not on your team.", 404);
  }
  if (post && path === "/api/my/team/revoke") {
    const b = (await readJson(request)) || {};
    await env.DB.prepare("UPDATE invites SET revoked = 1 WHERE id = ? AND member_code = ?").bind(Number(b.id), code).run();
    return json({ ok: true });
  }
  if (get && path === "/api/my/crew") {
    const r = await env.DB.prepare("SELECT network, crew_hash, discord_hook, alert_mode, giveback_hours, auto_freight, hook_hash FROM members WHERE code = ?").bind(code).first();
    return json({ network: parseNet(r.network), crew_code_set: !!r.crew_hash, discord_set: !!r.discord_hook,
      auto_freight: !!r.auto_freight, hook_set: !!r.hook_hash,
      discord_hint: r.discord_hook ? r.discord_hook.replace(/\/[A-Za-z0-9_-]{20,100}$/, "/••••") : "", alert_mode: r.alert_mode || "each",
      giveback_hours: r.giveback_hours || 0, crew_url: `${url.origin}/crew/${code}` });
  }
  if (post && path === "/api/my/crew") {
    const b = (await readJson(request)) || {};
    if (b.network !== undefined) {
      const c = cleanNetwork(b.network);
      if (c.error) return err(c.error);
      await env.DB.prepare("UPDATE members SET network = ? WHERE code = ?").bind(JSON.stringify(c.network), code).run();
    }
    if (typeof b.crew_code === "string" && b.crew_code.trim()) {
      if (b.crew_code.trim().length < 6) return err("Use a crew code of at least 6 characters.");
      await env.DB.prepare("UPDATE members SET crew_hash = ? WHERE code = ?").bind(await crewHash(b.crew_code, code), code).run();
    }
    if (typeof b.discord_webhook === "string") {
      const h = b.discord_webhook.trim();
      if (h && !DISCORD_HOOK.test(h)) return err("That isn't a Discord webhook address (it starts https://discord.com/api/webhooks/).");
      await env.DB.prepare("UPDATE members SET discord_hook = ? WHERE code = ?").bind(h, code).run();
    }
    if (typeof b.auto_freight === "boolean") await env.DB.prepare("UPDATE members SET auto_freight = ? WHERE code = ?").bind(b.auto_freight ? 1 : 0, code).run();
    if (["each", "digest", "off"].includes(b.alert_mode)) await env.DB.prepare("UPDATE members SET alert_mode = ? WHERE code = ?").bind(b.alert_mode, code).run();
    if (b.giveback_hours !== undefined) {
      const h = Math.round(Number(b.giveback_hours));
      if (!(h === 0 || (h >= 6 && h <= 720))) return err("Give-back time is 6 to 720 hours, or 0 for never.");
      await env.DB.prepare("UPDATE members SET giveback_hours = ? WHERE code = ?").bind(h, code).run();
    }
    return json({ ok: true });
  }
  if (post && path === "/api/my/crew/test") {
    const r = await env.DB.prepare("SELECT discord_hook FROM members WHERE code = ?").bind(code).first();
    if (!r.discord_hook) return err("Save your Discord webhook first.");
    const ok = await postDiscord(r.discord_hook, { embeds: [{ title: "Test from the Interline Bridge", color: 0xB5873A,
      description: `New interline freight at ${m.name}'s gateways will be posted here. Pilots claim it at ${url.origin}/crew/${code}` }] });
    return ok ? json({ ok: true }) : err("Discord didn't accept the message. Check the webhook address in your Discord channel settings.", 502);
  }
  if (post && path === "/api/my/password") {
    const b = (await readJson(request)) || {};
    const a = await env.DB.prepare("SELECT pass_hash FROM accounts WHERE id = ?").bind(me.account.id).first();
    if (!(await checkPassword(String(b.current || ""), a.pass_hash))) return err("Your current password isn't right.", 403);
    if (String(b.password || "").length < 10) return err("Use a password of at least 10 characters.");
    await env.DB.prepare("UPDATE accounts SET pass_hash = ? WHERE id = ?").bind(await hashPassword(String(b.password)), me.account.id).run();
    return json({ ok: true });
  }
  return err("Not found.", 404);
}

// ------------------------------------------------------------ staff pages (/api/staff/*)
async function staffRoutes(request, env, url, path) {
  const get = request.method === "GET", post = request.method === "POST";
  if (get && path === "/api/staff/members") {
    const { results: ms } = await env.DB.prepare("SELECT code, name, site, active, created, hook_hash, hook_auto, key_set_at, last_api_at FROM members ORDER BY created").all();
    const out = [];
    for (const m of ms) {
      const { results: people } = await env.DB.prepare("SELECT id, name, email, last_login FROM accounts WHERE member_code = ? AND active = 1 ORDER BY created").bind(m.code).all();
      const { results: pending } = await env.DB.prepare("SELECT id, contact_name, created, expires FROM invites WHERE member_code = ? AND used_at = '' AND revoked = 0 AND expires > ?").bind(m.code, now()).all();
      const hook = await env.DB.prepare("SELECT at, kind FROM hook_events WHERE va = ? ORDER BY id DESC LIMIT 1").bind(m.code).first();
      const counts = await env.DB.prepare(`SELECT SUM(from_va = ?) AS handed, SUM(carrier_va = ? AND status = 'delivered') AS delivered,
                                           SUM(carrier_va = ? AND status = 'claimed') AS carrying FROM shipments`).bind(m.code, m.code, m.code).first();
      out.push({ code: m.code, name: m.name, site: m.site, active: !!m.active, created: m.created, people, pending,
        connection: { api: !!m.last_api_at, last_api_at: m.last_api_at || "", hook: !!m.hook_hash, hook_auto: !!m.hook_auto, last_hook: hook || null },
        activity: await lastActivity(env, m.code), counts: { handed: counts.handed || 0, delivered: counts.delivered || 0, carrying: counts.carrying || 0 } });
    }
    return json({ members: out });
  }
  if (get && path === "/api/staff/hooks") {
    const code = clip(url.searchParams.get("code"), 6).toUpperCase();
    const { results } = await env.DB.prepare(`SELECT id, va, at, kind, flight, dep, arr, delivered, matches, raw FROM hook_events
                                              ${code ? "WHERE va = ?" : ""} ORDER BY id DESC LIMIT 30`).bind(...(code ? [code] : [])).all();
    return json({ events: results });
  }
  if (!post) return err("Not found.", 404);
  const b = (await readJson(request)) || {};
  const code = clip(b.code, 6).toUpperCase();
  if (path === "/api/staff/invite") {
    if (!CODE.test(code)) return err("Code must be 2-6 capital letters or digits, like ARC.");
    const had = await env.DB.prepare("SELECT code FROM members WHERE code = ?").bind(code).first();
    if (!had) {
      const name = clip(b.name, 80);
      if (!name) return err("Enter the airline's name.");
      // a new member starts with a key nobody knows; its contact makes the real one on the Connection page
      await env.DB.prepare("INSERT INTO members (code, name, site, key_hash, active, created) VALUES (?,?,?,?,1,?)")
        .bind(code, name, clip(b.site, 120), await sha256hex(token(32)), now()).run();
    }
    const tok = await newInvite(env, code, b.contact_name, "Interline staff");
    return json({ code, link: `${url.origin}/join/${tok}`, expires_days: INVITE_DAYS, new_member: !had });
  }
  if (path === "/api/staff/invite/revoke") {
    await env.DB.prepare("UPDATE invites SET revoked = 1 WHERE id = ?").bind(Number(b.id)).run();
    return json({ ok: true });
  }
  if (!(await env.DB.prepare("SELECT code FROM members WHERE code = ?").bind(code).first())) return err(`${code || "That"} is not a member.`, 404);
  if (path === "/api/staff/member") {
    if (typeof b.active === "boolean") await env.DB.prepare("UPDATE members SET active = ? WHERE code = ?").bind(b.active ? 1 : 0, code).run();
    if (typeof b.auto === "boolean") await env.DB.prepare("UPDATE members SET hook_auto = ? WHERE code = ?").bind(b.auto ? 1 : 0, code).run();
    if (typeof b.name === "string" && clip(b.name, 80)) await env.DB.prepare("UPDATE members SET name = ? WHERE code = ?").bind(clip(b.name, 80), code).run();
    if (typeof b.site === "string") await env.DB.prepare("UPDATE members SET site = ? WHERE code = ?").bind(clip(b.site, 120), code).run();
    return json({ ok: true });
  }
  if (path === "/api/staff/person") {
    await env.DB.prepare("UPDATE accounts SET active = ? WHERE id = ? AND member_code = ?").bind(b.active ? 1 : 0, Number(b.id), code).run();
    if (!b.active) await env.DB.prepare("DELETE FROM sessions WHERE account_id = ?").bind(Number(b.id)).run();
    return json({ ok: true });
  }
  return err("Not found.", 404);
}

// ------------------------------------------------------------ networks, crew page, alerts, give-back
const DIGEST_HOURS = 6;
const DISCORD_HOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,100}$/;
const parseNet = (t) => { try { const n = JSON.parse(t || "{}"); return n && typeof n.gateways === "object" && n.gateways ? n : { gateways: {} }; } catch { return { gateways: {} }; } };
const crewHash = (code, member) => sha256hex(`crew:${member}:${String(code || "").trim().toLowerCase()}`);

function cleanNetwork(raw) {
  const gws = raw && typeof raw.gateways === "object" && raw.gateways ? raw.gateways : null;
  if (!gws) return { error: "Send {gateways: {PANC: [\"PALJ\", ...]}}." };
  const out = {};
  for (const [g0, list] of Object.entries(gws).slice(0, 20)) {
    const g = clip(g0, 4).toUpperCase();
    if (!ICAO.test(g)) return { error: `${g0} isn't an airport code.` };
    const dests = [...new Set((Array.isArray(list) ? list : String(list || "").split(/[\s,;]+/)).map((d) => clip(d, 4).toUpperCase()).filter(Boolean))];
    const bad = dests.find((d) => !ICAO.test(d));
    if (bad) return { error: `${bad} isn't an airport code.` };
    out[g] = dests.filter((d) => d !== g).slice(0, 300);
  }
  return { network: { gateways: out } };
}

// Members whose network starts at this gateway (and, when they list destinations, flies on to dest)
async function watchers(env, gateway, fromVa) {
  const { results } = await env.DB.prepare("SELECT code, name, network, discord_hook, alert_mode FROM members WHERE active = 1 AND code != ?").bind(fromVa).all();
  return results.filter((m) => gateway in parseNet(m.network).gateways);
}

async function postDiscord(hook, payload) {
  if (!DISCORD_HOOK.test(hook || "")) return false;
  try {
    const r = await fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "Interline Bridge", ...payload }) });
    return r.ok;
  } catch { return false; }
}
const pieceLine = (x) => `**${x.description}** · ${x.gateway} → ${x.dest}${x.dest_name ? ` (${x.dest_name})` : ""} · ${x.lb ? `${x.lb.toLocaleString("en-US")} lb` : "light"}${x.note ? ` · ${x.note}` : ""}`;

async function alertNew(env, fromVa, ids, origin = "https://bridge.pac-va.com") {
  const marks = ids.map(() => "?").join(",");
  const { results: pcs } = await env.DB.prepare(`SELECT * FROM shipments WHERE id IN (${marks})`).bind(...ids).all();
  const byGw = {};
  for (const x of pcs) (byGw[x.gateway] ||= []).push(x);
  const from = await env.DB.prepare("SELECT name FROM members WHERE code = ?").bind(fromVa).first();
  for (const [gw, list] of Object.entries(byGw)) {
    for (const m of await watchers(env, gw, fromVa)) {
      if (m.alert_mode !== "each" || !m.discord_hook) continue;
      const dests = parseNet(m.network).gateways[gw];
      const mine = dests && dests.length ? list.filter((x) => dests.includes(x.dest)) : list;
      if (!mine.length) continue;
      await postDiscord(m.discord_hook, { embeds: [{ title: `New interline freight at ${gw}`, color: 0xB5873A,
        description: mine.slice(0, 10).map(pieceLine).join("\n") + (mine.length > 10 ? `\n…and ${mine.length - 10} more` : ""),
        footer: { text: `Left by ${from ? from.name : fromVa}${mine[0].arrived_flight ? ` on ${mine[0].arrived_flight}` : ""}` },
        url: `${origin}/crew/${m.code}` }], content: `Claim it: ${origin}/crew/${m.code}` });
    }
  }
}

async function crewData(env, code) {
  const m = await env.DB.prepare("SELECT code, name, site, network, crew_hash, giveback_hours FROM members WHERE code = ? AND active = 1").bind(code).first();
  if (!m) return null;
  const gws = parseNet(m.network).gateways;
  const list = Object.keys(gws);
  const { results } = await env.DB.prepare(`SELECT id, from_va, gateway, dest, dest_name, description, lb, pcs, shc, note, arrived_flight, handed_at, status,
                                            carrier_va, carrier_pilot, claimed_at FROM shipments WHERE handed_at >= ? AND from_va != ?
                                            AND (status = 'waiting' OR (status = 'claimed' AND carrier_va = ?))
                                            ${list.length ? `AND gateway IN (${list.map(() => "?").join(",")})` : ""} ORDER BY handed_at LIMIT 200`)
    .bind(daysAgo(WAIT_DAYS), code, code, ...list).all();
  const fits = (x) => !gws[x.gateway] || !gws[x.gateway].length || gws[x.gateway].includes(x.dest);
  return { member: { code: m.code, name: m.name, site: m.site }, gateways: gws, crew_ready: !!m.crew_hash, giveback_hours: m.giveback_hours || 0,
    waiting: results.filter((x) => x.status === "waiting" && fits(x)).map((x) => ({ ...row(x), carrier_pilot: undefined, carrier_va: undefined })),
    taken: results.filter((x) => x.status === "claimed").map((x) => ({ id: x.id, description: x.description, gateway: x.gateway, dest: x.dest,
      pilot: x.carrier_pilot, claimed_at: x.claimed_at, due: m.giveback_hours ? new Date(Date.parse(x.claimed_at) + m.giveback_hours * 3600e3).toISOString() : "" })) };
}

async function crewAction(request, env, code, id, action) {
  if (await tooManyLogins(env, request)) return err("Too many wrong crew codes. Wait 15 minutes and try again.", 429);
  const b = (await readJson(request)) || {};
  const pilot = clip(b.pilot, 20).toUpperCase();
  if (!/^[A-Z0-9_-]{2,20}$/.test(pilot)) return err("Enter your pilot ID, like ARC0012.");
  const m = await env.DB.prepare("SELECT code, crew_hash, network FROM members WHERE code = ? AND active = 1").bind(code).first();
  if (!m || !m.crew_hash) return err("This airline hasn't set a crew code yet. Ask your airline's staff.", 404);
  if (!safeEqual(await crewHash(b.code, code), m.crew_hash)) { await failedLogin(env, request); return err("That crew code isn't right.", 403); }
  const s = await env.DB.prepare("SELECT * FROM shipments WHERE id = ?").bind(id).first();
  if (!s) return err("No such shipment.", 404);
  const t = now();
  if (action === "claim") {
    if (s.from_va === code) return err("This is your own airline's shipment; another member flies it onward.", 409);
    const gws = parseNet(m.network).gateways;
    if (Object.keys(gws).length && !(s.gateway in gws)) return err(`${s.gateway} isn't one of your airline's gateways.`, 409);
    const flight = normFlight(b.flight).slice(0, 12);   // optional: lets a flight report deliver exactly this piece
    const r = await env.DB.prepare(`UPDATE shipments SET status='claimed', carrier_va=?, carrier_pilot=?, carrier_flight=?, claimed_at=?, updated=?
                                    WHERE id=? AND status='waiting'`).bind(code, pilot, flight, t, t, id).run();
    if (!r.meta.changes) return err("Someone just took it. Pick another one.", 409);
    await event(env, id, code, "claimed", `${[pilot, flight].filter(Boolean).join(" · ")} (crew page)`);
  } else {
    if (s.status !== "claimed" || s.carrier_va !== code || s.carrier_pilot !== pilot) return err("It isn't held for you.", 409);
    await env.DB.prepare(`UPDATE shipments SET status='waiting', carrier_va='', carrier_pilot='', carrier_flight='', claimed_at='', updated=? WHERE id=?`).bind(t, id).run();
    await event(env, id, code, "released", `${pilot} (crew page)`);
  }
  return one(id, env);
}

async function networks(env) {
  const { results } = await env.DB.prepare("SELECT code, name, site, network FROM members WHERE active = 1 ORDER BY created").all();
  // every active member, with or without a network yet, so members' own pages can show who still has to list theirs
  return json({ members: results.map((m) => ({ code: m.code, name: m.name, site: m.site, gateways: parseNet(m.network).gateways })),
    generated: now() }, 200, { "access-control-allow-origin": "*" });
}

// The hourly job: digests for airlines that asked for them, and the give-back of pieces held too long
async function hourly(env) {
  const { results: ms } = await env.DB.prepare("SELECT code, name, network, discord_hook, alert_mode, giveback_hours, digest_at FROM members WHERE active = 1").all();
  let released = 0, digests = 0;
  for (const m of ms) {
    if (m.giveback_hours > 0) {
      const cut = new Date(Date.now() - m.giveback_hours * 3600e3).toISOString().replace(/\.\d{3}Z$/, "Z");
      const { results: old } = await env.DB.prepare("SELECT id, carrier_pilot FROM shipments WHERE status = 'claimed' AND carrier_va = ? AND claimed_at < ?").bind(m.code, cut).all();
      for (const x of old) {
        const r = await env.DB.prepare(`UPDATE shipments SET status='waiting', carrier_va='', carrier_pilot='', carrier_flight='', claimed_at='', updated=?
                                        WHERE id=? AND status='claimed' AND carrier_va=?`).bind(now(), x.id, m.code).run();
        if (r.meta.changes) { released++; await event(env, x.id, m.code, "released", `Not delivered within ${m.giveback_hours} h${x.carrier_pilot ? ` (${x.carrier_pilot})` : ""}`); }
      }
    }
    if (m.alert_mode === "digest" && m.discord_hook && (!m.digest_at || Date.parse(m.digest_at) < Date.now() - DIGEST_HOURS * 3600e3 + 60e3)) {
      const gws = parseNet(m.network).gateways, list = Object.keys(gws);
      if (!list.length) continue;
      const since = m.digest_at || daysAgo(1);
      const { results: fresh } = await env.DB.prepare(`SELECT * FROM shipments WHERE status = 'waiting' AND from_va != ? AND handed_at > ?
                                                       AND gateway IN (${list.map(() => "?").join(",")}) ORDER BY handed_at`).bind(m.code, since, ...list).all();
      const mine = fresh.filter((x) => !gws[x.gateway].length || gws[x.gateway].includes(x.dest));
      await env.DB.prepare("UPDATE members SET digest_at = ? WHERE code = ?").bind(now(), m.code).run();
      if (!mine.length) continue;
      digests++;
      await postDiscord(m.discord_hook, { embeds: [{ title: `${mine.length} new interline ${mine.length === 1 ? "piece" : "pieces"} at your gateways`, color: 0xB5873A,
        description: mine.slice(0, 15).map(pieceLine).join("\n") + (mine.length > 15 ? `\n…and ${mine.length - 15} more` : ""),
        url: `https://bridge.pac-va.com/crew/${m.code}` }], content: `Claim: https://bridge.pac-va.com/crew/${m.code}` });
    }
  }
  return { released, digests };
}

// ------------------------------------------------------------ router
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(hourly(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/staff/cargo" || path === "/api/v1/cargo" || path.startsWith("/api/v1/cargo/")) {
      try {
        const { cargoFetch } = await import("./cargo/routes.mjs");
        return await cargoFetch(request, env, url, path, {
          member: () => member(request, env, false),
          staff: async () => isAdmin(request, env) || (browserCall(request) && !!await session(request, env, "staff")),
          staffSession: () => session(request, env, "staff"),
          activeMember: (code) => env.DB.prepare("SELECT code FROM members WHERE code = ? AND active = 1").bind(code).first(),
        });
      } catch {
        console.error("Enhanced cargo request failed");
        return json({ error: { code: "CARGO_SERVICE_UNAVAILABLE" } }, 503);
      }
    }
    if (!path.startsWith("/api/")) {
      if (!env.ASSETS) return new Response("Not found", { status: 404 });
      // the web app: sign-in, invite links, the airline's pages and staff pages are all /app.html
      if (path === "/app" || path === "/staff" || path === "/signin" || path.startsWith("/join/") || path.startsWith("/app/") || path.startsWith("/crew/"))
        // ask for "/app", not "/app.html": Cloudflare redirects .html addresses to the bare name, which would lose /staff
        return env.ASSETS.fetch(new Request(new URL("/app", url), request));
      return env.ASSETS.fetch(request);
    }
    try {
      if (path === "/api/ping") return json({ ok: true, bridge: "Interline Bridge", time: now() });
      if (path === "/api/public/networks") return networks(env);
      const pc = path.match(/^\/api\/public\/crew\/([A-Z0-9]{2,6})$/);
      if (pc) {
        const d = await crewData(env, pc[1]);
        return d ? json(d, 200, { "access-control-allow-origin": "*" }) : err("No such airline.", 404);
      }
      const ca = path.match(/^\/api\/crew\/([A-Z0-9]{2,6})\/(claim|release)\/([A-Za-z0-9_.-]{1,48})$/);
      if (ca) return request.method === "POST" && browserCall(request) ? crewAction(request, env, ca[1], ca[3], ca[2]) : err("Not found.", 404);
      if (path === "/api/public/board") {
        if (request.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*" } });
        return board(env);
      }
      if (path.startsWith("/api/admin/")) return admin(request, env, path);
      if (path.startsWith("/api/auth/")) return authRoutes(request, env, path);
      const join = path.match(/^\/api\/join\/([A-Za-z0-9_-]{16,64})$/);
      if (join) return joinRoutes(request, env, join[1]);
      if (path.startsWith("/api/my/") || path.startsWith("/api/staff/")) {
        if (!browserCall(request)) return err("Missing X-Interline header.", 403);
        const staffPath = path.startsWith("/api/staff/");
        const me = await session(request, env, staffPath ? "staff" : "member");
        if (!me) return err(staffPath ? "Sign in as Interline staff first." : "Sign in first.", 401);
        return staffPath ? staffRoutes(request, env, url, path) : myRoutes(request, env, url, path, me);
      }
      const hook = path.match(/^\/api\/webhooks\/([A-Za-z0-9]{2,6})\/([A-Za-z0-9_-]{16,64})\/?$/);
      if (hook) {
        if (request.method === "POST") return webhook(request, env, url, hook[1].toUpperCase(), hook[2]);
        await hookRefused(env, hook[1].toUpperCase(), `refused: ${request.method} instead of POST`);
        return err("Not found.", 404);
      }
      const near = path.match(/^\/api\/webhooks\/([A-Za-z0-9]{2,6})(\/|$)/);
      if (near) { await hookRefused(env, near[1].toUpperCase(), "refused: address cut short or changed (copy the whole address)"); return err("Not found.", 404); }
      if (!path.startsWith("/api/v1/")) return err("Not found.", 404);

      const me = await member(request, env);
      if (!me) return err("Wrong or missing member key (Authorization: Bearer <key>).", 401);
      const get = request.method === "GET", post = request.method === "POST";
      if (get && path === "/api/v1/me") return json({ member: me });
      if (post && path === "/api/v1/shipments") return handOver(request, env, me);
      if (path === "/api/v1/network") {
        if (get) return json({ network: parseNet((await env.DB.prepare("SELECT network FROM members WHERE code = ?").bind(me.code).first()).network) });
        if (post) {
          const c = cleanNetwork(await readJson(request));
          if (c.error) return err(c.error);
          await env.DB.prepare("UPDATE members SET network = ? WHERE code = ?").bind(JSON.stringify(c.network), me.code).run();
          return json({ ok: true, network: c.network });
        }
      }
      if (get && path === "/api/v1/shipments/waiting") return waiting(url, env, me);
      if (get && path === "/api/v1/shipments/carrying") return carrying(env, me);
      if (get && path === "/api/v1/shipments/sent") return sent(url, env, me);
      if (get && path === "/api/v1/shipments/delivered") return delivered(url, env, me);
      const m = path.match(/^\/api\/v1\/shipments\/([A-Za-z0-9_.-]{1,48})(?:\/(claim|release|deliver|withdraw))?$/);
      if (m && get && !m[2]) return one(m[1], env);
      if (m && post && m[2] === "withdraw") return withdraw(env, me, m[1]);
      if (m && post && m[2]) return act(request, env, me, m[1], m[2]);
      return err("Not found.", 404);
    } catch (e) {
      return err("The Bridge hit an error: " + (e && e.message ? e.message : e), 500);
    }
  },
};
