// Interline Bridge - Cloudflare Worker
// Freight changes hands between member VAs at gateway airports. One VA delivers a piece to a gateway and hands it to
// the Bridge; another VA picks it up, flies it onward with its own ACARS, and marks it delivered; the VA that started
// it sees it delivered. No shared pilots, database or ACARS: the Bridge only records the handover.
//
// Member API (header  Authorization: Bearer <member key>):
//   GET  /api/v1/me                              who this key belongs to
//   POST /api/v1/shipments        {shipments:[]} hand pieces to the Bridge (repeat-safe: same ref = same shipment)
//   GET  /api/v1/shipments/waiting?gateway=PANC  pieces other VAs left at a gateway
//   GET  /api/v1/shipments/carrying              pieces this VA has claimed and not delivered yet
//   GET  /api/v1/shipments/sent?since=ISO        pieces this VA handed over, with their status
//   GET  /api/v1/shipments/:id                   one shipment and its history
//   POST /api/v1/shipments/:id/claim    {pilot?, flight?}  "we'll take it"
//   POST /api/v1/shipments/:id/release                     give a claimed piece back
//   POST /api/v1/shipments/:id/deliver  {pilot?, flight?}  delivered (claims it first if nobody had)
// Public:
//   GET  /api/public/board        recent shipments and counts, no pilot names
// Staff (header  X-Admin-Key: <ADMIN_KEY>):
//   GET  /api/admin/members
//   POST /api/admin/members         {code, name, site?}  add a member; its key is shown once
//   POST /api/admin/members/rotate  {code}               new key for a member (the old one stops working)
//   POST /api/admin/members/active  {code, active}       switch a member off or on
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

async function member(request, env) {
  const h = request.headers.get("authorization") || "";
  const key = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!key) return null;
  return env.DB.prepare("SELECT code, name, site FROM members WHERE key_hash = ? AND active = 1").bind(await sha256hex(key)).first();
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

async function carrying(env, me) {
  const { results } = await env.DB.prepare("SELECT * FROM shipments WHERE status = 'claimed' AND carrier_va = ? ORDER BY claimed_at")
    .bind(me.code).all();
  return json({ shipments: results.map(row) });
}

async function sent(url, env, me) {
  const since = clip(url.searchParams.get("since"), 25) || daysAgo(WAIT_DAYS);
  const { results } = await env.DB.prepare("SELECT * FROM shipments WHERE from_va = ? AND updated >= ? ORDER BY updated DESC LIMIT 500")
    .bind(me.code, since).all();
  return json({ shipments: results.map(row) });
}

async function one(id, env) {
  const s = await env.DB.prepare("SELECT * FROM shipments WHERE id = ?").bind(id).first();
  if (!s) return err("No such shipment.", 404);
  const { results } = await env.DB.prepare("SELECT at, va, kind, detail FROM events WHERE shipment_id = ? ORDER BY id").bind(id).all();
  return json({ shipment: row(s), history: results });
}

async function act(request, env, me, id, action) {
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
                                  claimed_at=COALESCE(NULLIF(claimed_at,''), ?), delivered_at=?, updated=?
                                  WHERE id=? AND (status='waiting' OR (status='claimed' AND carrier_va=?))`)
    .bind(me.code, pilot || s.carrier_pilot, flight || s.carrier_flight, t, t, t, id, me.code).run();
  if (!r.meta.changes) return err("Someone else just took it.", 409);
  await event(env, id, me.code, "delivered", [pilot || s.carrier_pilot, flight || s.carrier_flight].filter(Boolean).join(" · "));
  return one(id, env);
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
  if (path === "/api/admin/members/active") {
    await env.DB.prepare("UPDATE members SET active = ? WHERE code = ?").bind(b.active ? 1 : 0, code).run();
    return json({ code, active: !!b.active });
  }
  return err("Not found.", 404);
}

// ------------------------------------------------------------ router
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (!path.startsWith("/api/")) return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    try {
      if (path === "/api/ping") return json({ ok: true, bridge: "Interline Bridge", time: now() });
      if (path === "/api/public/board") {
        if (request.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*" } });
        return board(env);
      }
      if (path.startsWith("/api/admin/")) return admin(request, env, path);
      if (!path.startsWith("/api/v1/")) return err("Not found.", 404);

      const me = await member(request, env);
      if (!me) return err("Wrong or missing member key (Authorization: Bearer <key>).", 401);
      const get = request.method === "GET", post = request.method === "POST";
      if (get && path === "/api/v1/me") return json({ member: me });
      if (post && path === "/api/v1/shipments") return handOver(request, env, me);
      if (get && path === "/api/v1/shipments/waiting") return waiting(url, env, me);
      if (get && path === "/api/v1/shipments/carrying") return carrying(env, me);
      if (get && path === "/api/v1/shipments/sent") return sent(url, env, me);
      const m = path.match(/^\/api\/v1\/shipments\/([A-Za-z0-9_.-]{1,48})(?:\/(claim|release|deliver))?$/);
      if (m && get && !m[2]) return one(m[1], env);
      if (m && post && m[2]) return act(request, env, me, m[1], m[2]);
      return err("Not found.", 404);
    } catch (e) {
      return err("The Bridge hit an error: " + (e && e.message ? e.message : e), 500);
    }
  },
};
