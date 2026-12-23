import { allocationFor, cancelFlight, declareFlight, eligibleView, evaluate, flightFor, reserve, transition } from "./allocations.mjs";
import { contents, deliverStored, equipment, pieceData, pieceSelect, registerUld, repack, retender, tender } from "./freight.mjs";
import { airport, bool, CAPABILITIES, CargoError, choice, distinct, id, list, memberCode, object, page,
  pageResult, readBody, reject, requireThat } from "./input.mjs";
import { equipmentType, operationalProfile } from "./profiles.mjs";
import { reference } from "./reference.mjs";
import { audit, command, decode, encode, intakeLimit, memberOperation, memberships, reply, requireCapability, settings, storage } from "./store.mjs";
import { adminPage } from "./admin-page.mjs";

const root = "/api/v1/cargo";
const captain = "staff";
const capsList = x => distinct(list(x, 0, CAPABILITIES.length, v => choice(v, CAPABILITIES)));

function runtimeEnabled(env) {
  return env.ENHANCED_CARGO_ENABLED === "true";
}

function allowIntake(enabled) {
  requireThat(enabled, "ENHANCED_CARGO_DISABLED", 409);
}

async function adminCommand(db, auth, env, route, body) {
  if (route === "settings") {
    object(body, ["enabled"]);
    if (bool(body.enabled)) requireThat(runtimeEnabled(env), "RUNTIME_GATE_DISABLED", 409);
    return { writes: [
      db.stmt("UPDATE cargo_settings SET enabled=? WHERE singleton=1", Number(body.enabled)),
      audit(db, captain, captain, "global", body.enabled ? "enable_intake" : "disable_intake"),
    ], body: { enabled: body.enabled } };
  }
  if (route === "members") {
    object(body, ["member", "grants"]);
    const member = memberCode(body.member);
    requireThat(await auth.activeMember(member), "MEMBER_NOT_FOUND", 404);
    const grants = capsList(body.grants);
    const current = await memberships(db, member);
    const capabilities = current.capabilities.filter(c => grants.includes(c));
    return { writes: [
      db.stmt(`INSERT INTO cargo_members(code,grants,capabilities) VALUES(?,?,?)
        ON CONFLICT(code) DO UPDATE SET grants=excluded.grants,capabilities=excluded.capabilities`,
      member, encode(grants), encode(capabilities)),
      audit(db, captain, member, member, "grant_capabilities", { grants, capabilities }),
    ], body: { member, grants, capabilities } };
  }
  if (route === "profiles") {
    const profile = operationalProfile(body);
    requireThat(await auth.activeMember(profile.member), "MEMBER_NOT_FOUND", 404);
    const types = new Set(profile.layouts.flatMap(l => l.compartments.flatMap(z => z.positions.flatMap(p => p.uld_types))));
    requireThat(types.size <= 20, "PROFILE_TYPE_LIMIT_EXCEEDED");
    if (types.size) {
      const values = [...types];
      const rows = await db.all(`SELECT id FROM cargo_uld_types WHERE retired_at IS NULL AND id IN (${values.map(() => "?").join(",")})`, ...values);
      requireThat(rows.length === types.size, "INSUFFICIENT_ULD_REFERENCE_DATA", 422);
    }
    return { writes: [
      db.stmt("INSERT INTO cargo_profiles(id,member,profile) VALUES(?,?,?)", profile.id, profile.member, encode(profile)),
      audit(db, captain, profile.member, profile.id, "approve_profile", { reference_id: profile.reference_id ?? null }),
    ], body: { profile }, status: 201 };
  }
  if (route === "uld-types") {
    const spec = equipmentType(body);
    return { writes: [
      db.stmt("INSERT INTO cargo_uld_types(id,specification) VALUES(?,?)", spec.id, encode(spec)),
      audit(db, captain, captain, spec.id, "approve_uld_type", { type_code: spec.type_code }),
    ], body: { specification: spec }, status: 201 };
  }
  if (route === "retire") {
    object(body, ["kind", "id", "evidence_ref"]);
    const kind = choice(body.kind, ["profile", "uld_type"]);
    const key = id(body.id);
    const evidence = id(body.evidence_ref);
    const table = kind === "profile" ? "cargo_profiles" : "cargo_uld_types";
    const row = await db.first(`SELECT * FROM ${table} WHERE id=?`, key);
    requireThat(row && !row.retired_at, "ACTIVE_REFERENCE_NOT_FOUND", 404);
    const at = new Date().toISOString();
    return { writes: [
      db.stmt(`UPDATE ${table} SET retired_at=? WHERE id=?`, at, key),
      audit(db, captain, row.member ?? captain, key, "retire_reference", { kind, evidence_ref: evidence }),
    ], body: { id: key, kind, retired_at: at } };
  }
  reject("NOT_FOUND", 404);
}

const administration = {
  members: ["code", "SELECT code,grants,capabilities FROM cargo_members WHERE code>? ORDER BY code LIMIT ?", ["grants", "capabilities"]],
  profiles: ["id", "SELECT id,member,profile,retired_at FROM cargo_profiles WHERE id>? ORDER BY id LIMIT ?", ["profile"]],
  "uld-types": ["id", "SELECT id,specification,retired_at FROM cargo_uld_types WHERE id>? ORDER BY id LIMIT ?", ["specification"]],
  shipments: ["id", "SELECT * FROM cargo_shipments WHERE id>? ORDER BY id LIMIT ?", ["handling"]],
  pieces: ["id", "SELECT * FROM cargo_pieces WHERE id>? ORDER BY id LIMIT ?", ["dimensions"]],
  ulds: ["id", "SELECT * FROM cargo_ulds WHERE id>? ORDER BY id LIMIT ?", []],
  allocations: ["id", "SELECT * FROM cargo_allocations WHERE id>? ORDER BY id LIMIT ?", []],
};

async function readAdmin(db, url, route, setting) {
  if (route === "settings") return setting;
  if (route === "events") return events(db, url);
  if (route === "diagnostics") {
    const { after, limit } = page(url);
    const [member = "", reason = ""] = after.split(".");
    const rows = await db.all(
      "SELECT member,code,last_at,occurrences FROM cargo_diagnostics WHERE (member,code)>(?,?) ORDER BY member,code LIMIT ?",
      member, reason, limit + 1,
    );
    return pageResult(rows.map(r => ({ ...r, key: r.member + "." + r.code })), limit, "key");
  }
  if (route === "flights") {
    const member = memberCode(url.searchParams.get("member"));
    const { after, limit } = page(url);
    const rows = await db.all(
      "SELECT * FROM cargo_flights WHERE member=? AND ref>? ORDER BY ref LIMIT ?", member, after, limit + 1,
    );
    return pageResult(rows.map(r => ({ ...r, declaration: decode(r.declaration) })), limit, "ref");
  }
  const def = Object.hasOwn(administration, route) ? administration[route] : null;
  requireThat(def, "NOT_FOUND", 404);
  const [key, sql, fields] = def;
  const { after, limit } = page(url);
  const rows = await db.all(sql, after, limit + 1);
  for (const row of rows) for (const field of fields) row[field] = decode(row[field]);
  return pageResult(rows, limit, key);
}

async function events(db, url, member = null) {
  const { after, limit } = page(url);
  requireThat(!after || /^\d{1,15}$/.test(after));
  const cursor = Number(after);
  const rows = member
    ? await db.all("SELECT * FROM cargo_events WHERE member=? AND seq>? ORDER BY seq LIMIT ?", member, cursor, limit + 1)
    : await db.all("SELECT * FROM cargo_events WHERE seq>? ORDER BY seq LIMIT ?", cursor, limit + 1);
  return pageResult(rows.map(r => ({ ...r, detail: decode(r.detail) })), limit, "seq");
}

async function discover(db, caps, url) {
  const station = airport(url.searchParams.get("station"));
  const dest = airport(url.searchParams.get("next_station"));
  const { after, limit } = page(url);
  const unitized = (url.searchParams.get("kind") ?? "loose") === "uld";
  if (unitized) {
    requireCapability(caps, "uld");
    // Bounded SQL filtering before paging. Sensitive manifests stay scoped to custodians.
    const rows = await db.all(
      `SELECT id,type_id,station,next_station FROM cargo_ulds u
       WHERE station=? AND next_station=? AND allocation_id IS NULL AND id>?
       AND EXISTS (SELECT 1 FROM cargo_pieces p WHERE p.uld_id=u.id AND p.delivered=0)
       AND (?=1 OR NOT EXISTS (SELECT 1 FROM cargo_pieces p JOIN cargo_shipments s ON s.id=p.shipment_id
         WHERE p.uld_id=u.id AND s.handling!='[]'))
       ORDER BY id LIMIT ?`,
      station, dest, after, Number(caps.includes("special")), limit + 1,
    );
    return pageResult(rows, limit);
  }
  choice(url.searchParams.get("kind") ?? "loose", ["loose"]);
  requireCapability(caps, "loose");
  const rows = await db.all(
    `SELECT p.id,p.shipment_id,p.gross_g,p.volume_cm3,p.dimensions,s.passenger_policy,s.handling,s.splittable
     FROM cargo_pieces p JOIN cargo_shipments s ON p.shipment_id=s.id
     WHERE p.station=? AND p.next_station=? AND p.allocation_id IS NULL AND p.uld_id IS NULL AND p.delivered=0
     AND p.required_uld_type IS NULL AND p.id>? AND (?=1 OR s.handling='[]')
     ORDER BY p.id LIMIT ?`,
    station, dest, after, Number(caps.includes("special")), limit + 1,
  );
  return pageResult(rows.map(r => ({ ...r, dimensions: decode(r.dimensions), handling: decode(r.handling) })), limit);
}

async function ownShipment(db, member, key) {
  const s = await db.first("SELECT * FROM cargo_shipments WHERE id=? AND owner=?", key, member);
  requireThat(s, "SHIPMENT_NOT_FOUND", 404);
  const pieces = (await db.all(`${pieceSelect} WHERE p.shipment_id=? ORDER BY p.ordinal`, key)).map(pieceData);
  const remaining = pieces.filter(p => !p.delivered);
  const net = rows => rows.reduce((value, p) => value + p.net_g, 0);
  return { shipment: { ...s, handling: decode(s.handling) }, pieces, remaining_count: remaining.length,
    remaining_net_g: net(remaining), total_net_g: net(pieces), complete: remaining.length === 0 };
}

async function ownUld(db, member, key) {
  const row = await equipment(db, key);
  requireThat(row.custodian === member || row.owner === member, "ULD_NOT_FOUND", 404);
  // Equipment owners can recover their equipment record without seeing a third party's freight.
  if (row.custodian !== member) return { uld: row };
  const pieces = await contents(db, key);
  const allocation = row.allocation_id ? await db.first("SELECT state FROM cargo_allocations WHERE id=?", row.allocation_id) : null;
  const state = allocation ? allocation.state : pieces.length ? "loaded" : "empty";
  return { uld: row, state, pieces, net_g: pieces.reduce((m, p) => m + p.net_g, 0),
    gross_g: pieces.reduce((m, p) => m + p.gross_g, row.tare_g) };
}

function readReference(request, url) {
  const section = choice(url.searchParams.get("section") ?? "aircraft", ["aircraft", "uld", "sources"]);
  let items = section === "sources" ? Object.entries(reference.sources).map(([id, row]) => ({ id, ...row })) : reference[section];
  const { after, limit } = page(url);
  items = [...items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  let cursor = after;
  // Research IDs contain spaces and punctuation, so use stable numeric offsets inside an immutable revision.
  if (cursor) requireThat(/^\d{1,4}$/.test(cursor) && Number(cursor) <= items.length);
  cursor = Number(cursor);
  const etag = `"${reference.revision}-${section}-${cursor}-${limit}"`;
  const headers = { etag, "cache-control": "private, max-age=300" };
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return reply({ revision: reference.revision, section, items: items.slice(cursor, cursor + limit),
    next_after: cursor + limit < items.length ? String(cursor + limit) : null }, 200, headers);
}

async function memberCommand(db, member, caps, grants, enabled, route, input) {
  if (route === "capabilities") {
    object(input, ["capabilities"]);
    const declared = capsList(input.capabilities);
    requireThat(declared.every(c => grants.includes(c)), "UNSUPPORTED_AIRLINE_CAPABILITY", 403);
    requireThat(grants.length > 0, "UNSUPPORTED_AIRLINE_CAPABILITY", 403);
    requireThat(declared.length !== caps.length || declared.some(c => !caps.includes(c)), "CAPABILITIES_UNCHANGED", 409);
    await intakeLimit(db, member, "declare_capabilities", 20);
    return { writes: [
      db.stmt("UPDATE cargo_members SET capabilities=? WHERE code=?", encode(declared), member),
      audit(db, member, member, member, "declare_capabilities", { capabilities: declared }),
    ], body: { capabilities: declared } };
  }
  const [group, key, verb] = route.split("/");
  if (group === "allocations" && key && verb === "transitions") return transition(db, member, id(key), input, enabled, caps);
  if (group === "flights" && key && verb === "cancel") return cancelFlight(db, member, id(key), input);
  if (route === "deliveries") return deliverStored(db, member, input);
  allowIntake(enabled);
  if (route === "flights") return declareFlight(db, member, caps, input);
  if (route === "offers") return tender(db, member, caps, input);
  if (route === "retenders") return retender(db, member, caps, input);
  if (route === "allocations") return reserve(db, member, caps, input);
  if (route === "ulds") return registerUld(db, member, caps, input);
  if (group === "ulds" && key && verb === "contents") return repack(db, member, caps, id(key), input);
  reject("NOT_FOUND", 404);
}

const mutations = /^(?:capabilities|flights|offers|retenders|allocations|ulds|deliveries|allocations\/[\w.-]+\/transitions|flights\/[\w.-]+\/cancel|ulds\/[\w.-]+\/contents)$/;

async function memberRead(db, request, url, member, info, enabled, route) {
  if (route === "capabilities") return reply({ revision: 1, enabled, ...info });
  if (route === "reference") {
    requireThat(info.grants.length > 0, "UNSUPPORTED_AIRLINE_CAPABILITY", 403);
    return readReference(request, url);
  }
  if (route === "offers") {
    allowIntake(enabled);
    return reply(await discover(db, info.capabilities, url));
  }
  const [group, key] = route.split("/");
  if (key && route.split("/").length === 2) {
    id(key);
    if (group === "shipments") return reply(await ownShipment(db, member, key));
    if (group === "ulds") return reply(await ownUld(db, member, key));
    if (group === "allocations") return reply(await allocationFor(db, member, key));
    if (group === "operations") return reply(await memberOperation(db, member, key));
    if (group === "flights") return reply(await flightFor(db, member, key));
    if (group === "profiles") {
      const row = await db.first("SELECT profile,retired_at FROM cargo_profiles WHERE member=? AND id=?", member, key);
      requireThat(row, "UNKNOWN_AIRCRAFT", 404);
      return reply({ profile: decode(row.profile), retired_at: row.retired_at });
    }
    if (group === "uld-types" && info.grants.includes("uld")) {
      const row = await db.first("SELECT specification,retired_at FROM cargo_uld_types WHERE id=?", key);
      requireThat(row, "INSUFFICIENT_ULD_REFERENCE_DATA", 404);
      return reply({ specification: decode(row.specification), retired_at: row.retired_at });
    }
  }
  if (group === "shipments" && key && route === `shipments/${key}/history`) {
    id(key);
    const row = await db.first("SELECT id FROM cargo_shipments WHERE id=? AND owner=?", key, member);
    requireThat(row, "SHIPMENT_NOT_FOUND", 404);
    const { after, limit } = page(url);
    requireThat(!after || /^\d{1,15}$/.test(after));
    const rows = await db.all(
      `SELECT seq, member, subject, action, at FROM cargo_events
       WHERE seq>? AND (
         (subject=? AND action IN ('tender','retender','deliver_stored')) OR
         (action IN ('reserve','load','depart','arrive','receive','release','offload') AND subject IN (
           SELECT ap.allocation_id FROM cargo_pieces p JOIN cargo_allocation_pieces ap ON ap.piece_id=p.id WHERE p.shipment_id=?
         ))
       ) ORDER BY seq LIMIT ?`, Number(after), key, key, limit + 1,
    );
    return reply(pageResult(rows, limit, "seq"));
  }
  if (route === "events") return reply(await events(db, url, member));
  if (route === "holdings") {
    const { after, limit } = page(url);
    return reply(pageResult(await db.all(
      "SELECT * FROM cargo_allocations WHERE member=? AND id>? ORDER BY id LIMIT ?", member, after, limit + 1,
    ), limit));
  }
  reject("NOT_FOUND", 404);
}

async function diagnostic(db, member, code) {
  if (!db || !member) return;
  // Diagnostic summaries are advisory and never take part in a custody transaction.
  // Coalesce by member and reason, throttling repeated writes within the same minute.
  try {
    const now = new Date().toISOString();
    const previousMinute = new Date(Date.now() - 60_000).toISOString();
    await db.stmt(
      `INSERT INTO cargo_diagnostics VALUES(?,?,?,1) ON CONFLICT(member,code)
       DO UPDATE SET last_at=excluded.last_at,occurrences=occurrences+1 WHERE last_at<=?`,
      member, code, now, previousMinute,
    ).run();
  } catch {
    console.warn("Enhanced cargo diagnostic unavailable", { code });
  }
}

export async function cargoFetch(request, env, url, path, auth) {
  let db, member, diagnosticMember;
  try {
    if (path === "/staff/cargo") {
      if (request.method !== "GET") reject("NOT_FOUND", 404);
      if (!await auth.staffSession()) return new Response(null, { status: 303, headers: { location: "/staff" } });
      return adminPage();
    }
    const route = path.slice(root.length + 1);
    const admin = route.startsWith("admin/");
    if (admin) requireThat(await auth.staff(), "STAFF_REQUIRED", 403);
    else {
      member = (await auth.member())?.code;
      requireThat(member, "MEMBER_AUTH_REQUIRED", 401);
    }
    if (!env.CARGO_DB) reject(runtimeEnabled(env) ? "CARGO_SERVICE_UNAVAILABLE" : "ENHANCED_CARGO_DISABLED",
      runtimeEnabled(env) ? 503 : 409);
    db = storage(env.CARGO_DB);
    const state = await settings(db);
    requireThat(state, "CARGO_SERVICE_UNAVAILABLE", 503);
    const enabled = runtimeEnabled(env) && state.enabled === 1;
    const get = request.method === "GET", post = request.method === "POST";
    if (admin) {
      const action = route.slice(6);
      if (get) return reply(await readAdmin(db, url, action, { enabled, intake_switch: !!state.enabled, runtime_gate: runtimeEnabled(env) }));
      if (post && ["settings", "members", "profiles", "uld-types", "retire"].includes(action)) {
        const key = id(request.headers.get("idempotency-key"));
        const body = await readBody(request);
        return await command(db, state, captain, key, route, body, () => adminCommand(db, auth, env, action, body));
      }
      reject("NOT_FOUND", 404);
    }
    const info = await memberships(db, member);
    if (info.grants.length) diagnosticMember = member;
    if (get) return await memberRead(db, request, url, member, info, enabled, route);
    if (post && route === "evaluations") {
      allowIntake(enabled);
      const body = await readBody(request);
      try {
        return reply(eligibleView(await evaluate(db, member, info.capabilities, body)));
      } catch (error) {
        if (error instanceof CargoError && error.status === 422) {
          await diagnostic(db, diagnosticMember, error.code);
          return reply({ outcome: error.code });
        }
        throw error;
      }
    }
    if (post && mutations.test(route)) {
      const key = id(request.headers.get("idempotency-key"));
      const body = await readBody(request);
      return await command(db, state, member, key, route, body,
        () => memberCommand(db, member, info.capabilities, info.grants, enabled, route, body));
    }
    reject("NOT_FOUND", 404);
  } catch (error) {
    if (error instanceof CargoError) {
      if (error.status >= 409) await diagnostic(db, diagnosticMember, error.code);
      return reply({ error: { code: error.code } }, error.status);
    }
    // Diagnostics must survive a failed cargo binding. Request inputs and database details
    // may contain private shipment data and are intentionally excluded.
    console.error("Enhanced cargo request failed", { code: "CARGO_SERVICE_UNAVAILABLE" });
    return reply({ error: { code: "CARGO_SERVICE_UNAVAILABLE" } }, 503);
  }
}
