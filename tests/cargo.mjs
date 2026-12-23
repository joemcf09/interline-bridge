import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import worker from "../src/worker.js";

const read = f => readFileSync(new URL(f, import.meta.url), "utf8");
const schema = read("../migrations/cargo/0001-cargo.sql");
const adminKey = "test-staff-key";
const path = "/api/v1/cargo";
const source = { organization: "Simulation test fixture", title: "Synthetic operator envelope", url: "https://example.test/fixture", revision: "1", section: "Test configuration" };
const allCaps = ["loose", "uld", "split", "special"];

function d1(db, controls = {}) {
  function statement(sql, args = []) {
    return {
      bind: (...values) => statement(sql, values),
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      execute: () => {
        if (controls.fail && sql.includes(controls.fail)) throw new Error("injected database failure");
        return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } };
      },
      run: async () => statement(sql, args).execute(),
    };
  }
  return {
    prepare: statement,
    async batch(commands) {
      if (controls.beforeBatch) await controls.beforeBatch();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = commands.map(c => c.execute());
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

async function harness({ migrate = true } = {}) {
  const legacy = new DatabaseSync(":memory:");
  const cargo = new DatabaseSync(":memory:");
  const controls = {};
  legacy.exec(read("../schema.sql"));
  cargo.exec("PRAGMA foreign_keys=ON");
  if (migrate) cargo.exec(schema);
  const env = { ADMIN_KEY: adminKey, DB: d1(legacy), CARGO_DB: d1(cargo, controls) };
  const keys = {};
  let sequence = 0;
  async function request(method, route, body, authorization = {}, key) {
    const headers = { "content-type": "application/json", ...authorization };
    if (method === "POST") headers["idempotency-key"] = key ?? "test-" + (++sequence);
    const response = await worker.fetch(new Request("https://bridge.test" + route, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, headers: response.headers };
  }
  const adminHeader = { "x-admin-key": adminKey };
  const admin = (route, body, key) => request(body === undefined ? "GET" : "POST", path + "/admin/" + route, body, adminHeader, key);
  const client = (member, route, body, key) => request(body === undefined ? "GET" : "POST", path + "/" + route, body,
    { authorization: "Bearer " + keys[member] }, key);
  for (const code of ["PAC", "BEL", "OTH"]) {
    const created = await request("POST", "/api/admin/members", { code, name: code }, adminHeader);
    assert.equal(created.status, 201);
    keys[code] = created.data.key;
  }
  async function activate(codes = ["PAC", "BEL", "OTH"]) {
    env.ENHANCED_CARGO_ENABLED = "true";
    expect(await admin("settings", { enabled: true }), 200);
    for (const member of codes) {
      expect(await admin("members", { member, grants: allCaps }), 200);
      expect(await client(member, "capabilities", { capabilities: allCaps }), 200);
    }
  }
  return { legacy, cargo, controls, env, keys, admin, client, request, activate };
}

function expect(r, status, code) {
  assert.equal(r.status, status, JSON.stringify(r.data));
  if (code) assert.equal(r.data.error?.code, code);
  return r.data;
}

function position(id, resources = [id], wh = [3180, 2440, 2440]) {
  return { id, resources, uld_types: ["ake-model1"], orientation: "longitudinal", clear_lwh_mm: wh, max_gross_g: 1_300_000 };
}

function profile(member, mode = "freighter", id = member + "-sim", referenceId = member === "BEL" ? "737-800" : "767-300F") {
  return {
    id, member, variant: "Synthetic " + referenceId, reference_id: referenceId, mode,
    attestation: "Synthetic exact loader profile for test only", sources: [source],
    layouts: [{ id: "layout", compartments: [{
      id: "bay", deck: mode === "passenger" ? "lower" : "main", max_gross_g: 2_500_000,
      max_volume_cm3: 12_000_000, door_wh_mm: mode === "passenger" ? [1143, 711] : [3400, 2600],
      loose: true, clear_lwh_mm: mode === "passenger" ? [2000, 1143, 711] : [6000, 3400, 2600],
      max_piece_g: mode === "passenger" ? 150_000 : 2_500_000,
      handling: mode === "passenger" ? ["mail"] : ["mail", "heavy", "oversized"],
      positions: mode === "passenger" ? [] : [position("R1"), position("R2"), position("LONG", ["R1", "R2"])],
    }] }, { id: "alternate", compartments: [{
      id: "bay", deck: mode === "passenger" ? "lower" : "main", max_gross_g: 2_500_000, max_volume_cm3: 12_000_000,
      door_wh_mm: mode === "passenger" ? [1143, 711] : [3400, 2600], loose: true, clear_lwh_mm: mode === "passenger" ? [2000, 1143, 711] : [6000, 3400, 2600],
      max_piece_g: mode === "passenger" ? 150_000 : 1_000_000,
      handling: [], positions: mode === "passenger" ? [] : [position("ALT", ["R1", "R2"])],
    }] }],
  };
}

const type = {
  id: "ake-model1", type_code: "AKE", reference_id: "AKE", variant: "Synthetic active AKE for tests",
  classification: "container", base_lw_mm: [1562, 1534], external_lwh_mm: [1562, 2006, 1626],
  internal_lwh_mm: [1450, 1500, 1450], max_gross_g: 1_588_000, max_volume_cm3: 3_100_000,
  sources: [source], attestation: "Synthetic unit with checked model restriction",
};

function declaration(member = "BEL", flight = "b1", opts = {}) {
  const { gross = 2_000_000, volume = 8_000_000, positions = member === "BEL" ? [] : ["R1", "R2", "LONG"], ...rest } = opts;
  return {
    flight_ref: flight, expected_revision: 0, profile_id: member + "-sim", layout_id: "layout",
    aircraft_assignment: member + "-tail-v1", departure: "KORD", arrival: "KDFW",
    expires_at: new Date(Date.now() + 1200_000).toISOString(), gross_g: gross, volume_cm3: volume,
    compartments: [{ id: "bay", gross_g: gross, volume_cm3: volume, positions }], handling: [], ...rest,
  };
}

function offer(ref, opts = {}) {
  return {
    sender_ref: "cargo:" + ref, origin: "KSEA", station: "KORD", next_station: "KDFW", destination: "KDFW",
    awb_ref: "SIM-" + ref, commodity: "general", passenger_policy: "allowed", handling: [], splittable: false,
    pieces: [{ gross_g: 20_000, net_g: 19_000, dimensions_mm: [400, 300, 200], orientation: "upright", stackable: false }],
    ...opts,
  };
}
const check = (piece_ids, flight_ref = "b1", more = {}) => ({ flight_ref, flight_revision: 1, piece_ids, ...more });
const accept = (piece_ids, flight_ref = "b1", more = {}) => check(piece_ids, flight_ref, { acceptance_ref: "dispatch-accept", ...more });
const step = (expected_revision, action, station, more = {}) => ({ expected_revision, action, station, evidence_ref: action + "-test", ...more });
const publish = async (h, ref, opts) => expect(await h.client("PAC", "offers", offer(ref, opts)), 201);
const run = async (h, member, a, revision, action, station, more) => expect(await h.client(member,
  "allocations/" + a.allocation_id + "/transitions", step(revision, action, station, more)), 200);

async function setup(h, operations = ["BEL", "OTH"]) {
  await h.activate();
  expect(await h.admin("uld-types", type), 201);
  for (const code of operations) expect(await h.admin("profiles", profile(code, code === "BEL" ? "passenger" : "freighter")), 201);
}

test("legacy runs with absent, unmigrated, disabled and failed cargo storage", async () => {
  const h = await harness({ migrate: false });
  const auth = { authorization: "Bearer " + h.keys.PAC };
  const staff = { "x-admin-key": adminKey };
  const legacy = { shipments: [{ ref: "one", gateway: "KORD", dest: "KDFW", description: "test", lb: 220 }] };
  const sent = expect(await h.request("POST", "/api/v1/shipments", legacy, auth), 200);
  assert.equal(sent.accepted.length, 1);
  expect(await h.client("PAC", "capabilities"), 503, "CARGO_SERVICE_UNAVAILABLE");
  const baseline = expect(await h.request("GET", "/api/v1/shipments/" + sent.accepted[0], undefined, auth), 200);
  h.cargo.exec(schema);
  assert.equal(expect(await h.admin("settings"), 200).enabled, false);
  expect(await h.admin("settings", { enabled: true }), 409, "RUNTIME_GATE_DISABLED");
  await h.activate();
  const enhanced = await publish(h, "separate", { passenger_policy: "freighter_only" });
  expect(await h.request("POST", "/api/v1/shipments", {
    shipments: [{ ...legacy.shipments[0], ref: "cargo:separate" }],
  }, auth), 400);
  const publicBoard = expect(await h.request("GET", "/api/public/board"), 200);
  assert.ok(!JSON.stringify(publicBoard).includes(enhanced.shipment_id));
  expect(await h.request("GET", "/api/v1/shipments/" + enhanced.shipment_id, undefined, auth), 404);
  expect(await h.request("POST", "/api/v1/shipments/" + enhanced.shipment_id + "/claim", {}, auth), 404);
  expect(await h.request("GET", path + "/admin/settings", undefined, auth), 403, "STAFF_REQUIRED");
  expect(await h.request("GET", "/staff/cargo"), 303);
  expect(await h.request("POST", "/api/auth/staff", { key: adminKey }, { "x-interline": "1" }), 200);
  expect(await h.request("GET", "/api/admin/members", undefined, staff), 200);
  h.env.CARGO_DB = { prepare() { throw new Error("database disconnected"); } };
  expect(await h.client("PAC", "capabilities"), 503, "CARGO_SERVICE_UNAVAILABLE");
  assert.deepEqual(expect(await h.request("GET", "/api/v1/shipments/" + sent.accepted[0], undefined, auth), 200), baseline);
  assert.equal(h.cargo.prepare("SELECT count(*) AS n FROM cargo_shipments").get().n, 1);
  assert.equal(h.legacy.prepare("SELECT count(*) AS n FROM shipments").get().n, 1);
});

test("whole passenger freight, dispatch constraints, stale changes and lost acknowledgment", async () => {
  const h = await harness();
  await setup(h);
  const { piece_ids, shipment_id } = await publish(h, "belly");
  expect(await h.client("BEL", "flights", declaration("BEL", "x", { profile_id: "unknown" })), 422, "UNKNOWN_AIRCRAFT");
  expect(await h.client("BEL", "flights", declaration("BEL", "x", { layout_id: "unknown" })), 422, "UNKNOWN_CONFIGURATION");
  expect(await h.client("BEL", "flights", declaration()), 201);
  expect(await h.client("OTH", "flights", declaration("OTH", "f1")), 201);
  assert.equal(expect(await h.client("BEL", "evaluations", check(piece_ids)), 200).outcome, "ELIGIBLE");
  const oversize = await publish(h, "too-wide", { pieces: [offer("x").pieces[0], {
    ...offer("x").pieces[0], dimensions_mm: [900, 900, 900],
  }] });
  expect(await h.client("BEL", "allocations", accept(oversize.piece_ids)), 422, "CARGO_DOOR_RESTRICTION");
  assert.equal(expect(await h.client("OTH", "evaluations", check(oversize.piece_ids, "f1")), 200).outcome, "ELIGIBLE");
  const unknown = await publish(h, "unknown", { passenger_policy: "unknown" });
  expect(await h.client("BEL", "allocations", accept(unknown.piece_ids)), 422, "INSUFFICIENT_REFERENCE_DATA");
  const restricted = await publish(h, "freighter", { passenger_policy: "freighter_only" });
  expect(await h.client("BEL", "allocations", accept(restricted.piece_ids)), 422, "FREIGHTER_REQUIRED");
  const special = await publish(h, "special", { commodity: "heavy", handling: ["heavy"] });
  expect(await h.client("BEL", "allocations", accept(special.piece_ids)), 422, "SPECIAL_HANDLING_RESTRICTION");
  expect(await h.client("BEL", "flights", declaration("BEL", "low-payload", { gross: 19_999 })), 201);
  expect(await h.client("BEL", "allocations", accept(piece_ids, "low-payload")), 422, "INSUFFICIENT_PAYLOAD");
  expect(await h.client("BEL", "flights", declaration("BEL", "low-volume", { volume: 23_999 })), 201);
  expect(await h.client("BEL", "allocations", accept(piece_ids, "low-volume")), 422, "INSUFFICIENT_VOLUME");
  expect(await h.client("BEL", "allocations", accept(piece_ids, "b1", { flight_revision: 2 })), 409, "STALE_CAPACITY_DECLARATION");
  const a = expect(await h.client("BEL", "allocations", accept(piece_ids), "lost-response"), 201);
  assert.equal(a.gross_g, 20_000);
  const replay = await h.client("BEL", "allocations", accept(piece_ids), "lost-response");
  assert.deepEqual(expect(replay, 201), a);
  assert.equal(replay.headers.get("x-cargo-replayed"), "true");
  assert.deepEqual(expect(await h.client("BEL", "operations/lost-response"), 200).response, a);
  expect(await h.client("BEL", "allocations", accept(oversize.piece_ids), "lost-response"), 409, "OPERATION_ID_REUSED");
  expect(await h.client("OTH", "allocations/" + a.allocation_id), 404, "ALLOCATION_NOT_FOUND");
  expect(await h.client("BEL", "flights", declaration("BEL", "b1", { gross: 0, expected_revision: 1,
    aircraft_assignment: "substitute" })), 409, "CAPACITY_RECONCILIATION_REQUIRED");
  await run(h, "BEL", a, 1, "load", "KORD");
  await run(h, "BEL", a, 2, "depart", "KORD");
  await run(h, "BEL", a, 3, "arrive", "KDFW");
  await run(h, "BEL", a, 4, "receive", "KDFW", { deliver_piece_ids: piece_ids });
  const done = expect(await h.client("PAC", "shipments/" + shipment_id), 200);
  assert.equal(done.complete, true);
  assert.equal(done.total_net_g, 19_000);
  expect(await h.client("BEL", "deliveries", { piece_ids, station: "KDFW", evidence_ref: "repeat" }), 409,
    "DELIVERY_NOT_AT_DESTINATION");
  assert.equal(h.cargo.prepare("SELECT count(*) AS n FROM cargo_allocations").get().n, 1);
});

test("ULD fit, multi-AWB custody, overlapping layouts and partial multi-leg delivery", async () => {
  const h = await harness();
  await setup(h, ["OTH", "PAC"]);
  const otherType = { ...type, id: "unsupported-type", reference_id: undefined };
  expect(await h.admin("uld-types", otherType), 201);
  expect(await h.client("PAC", "ulds", { type_id: "missing-type", station: "KORD", tare_g: 90_000, marking: "MISSING" }),
    422, "INSUFFICIENT_ULD_REFERENCE_DATA");
  const x = await publish(h, "split-root", { splittable: true, pieces: [{ ...offer("x").pieces[0], count: 2 }] });
  const y = await publish(h, "second-awb", { destination: "KMIA" });
  const z = await publish(h, "overlap");
  const a = expect(await h.client("PAC", "ulds", { type_id: type.id, station: "KORD", tare_g: 95_000, marking: "AKE-SIM1" }), 201);
  const b = expect(await h.client("PAC", "ulds", { type_id: type.id, station: "KORD", tare_g: 95_000, marking: "AKE-SIM2" }), 201);
  const c = expect(await h.client("PAC", "ulds", { type_id: otherType.id, station: "KORD", tare_g: 95_000, marking: "AKE-SIM3" }), 201);
  for (const [uld, assigned] of [[a, [x.piece_ids[0], y.piece_ids[0]]], [b, [x.piece_ids[1]]], [c, z.piece_ids]]) {
    expect(await h.client("PAC", "ulds/" + uld.uld_id + "/contents", { piece_ids: assigned, packing_acceptance_ref: "local-packing" }), 200);
    expect(await h.client("PAC", "retenders", { uld_id: uld.uld_id, next_station: "KDFW" }), 200);
  }
  expect(await h.client("OTH", "flights", declaration("OTH", "u1", { volume: 11_000_000 })), 201);
  const load = (uld, pos, flight_ref = "u1") => ({ flight_ref, flight_revision: 1, uld_id: uld.uld_id, position_id: pos, acceptance_ref: "ULD-dispatch" });
  expect(await h.client("OTH", "allocations", load(c, "R1")), 422, "INCOMPATIBLE_ULD");
  const waiting = [];
  h.controls.beforeBatch = () => new Promise(resolve => {
    waiting.push(resolve);
    if (waiting.length === 2) waiting.forEach(release => release());
  });
  const result = await Promise.all([
    h.client("OTH", "allocations", load(a, "LONG")),
    h.client("OTH", "allocations", load(a, "LONG")),
  ]);
  assert.deepEqual(result.map(r => r.status).sort(), [201, 409]);
  h.controls.beforeBatch = null;
  const first = result.find(r => r.status === 201).data;
  const manifest = expect(await h.client("PAC", "ulds/" + a.uld_id), 200);
  assert.equal(manifest.net_g, 38_000);
  assert.equal(manifest.gross_g, 135_000);
  assert.equal(first.gross_g, 135_000);
  assert.equal(h.cargo.prepare("SELECT count(*) AS n FROM cargo_occupancy").get().n, 2);
  expect(await h.client("OTH", "allocations", load(b, "R1")), 422, "NO_COMPATIBLE_POSITION");
  expect(await h.client("OTH", "flights", declaration("OTH", "u2", { layout_id: "alternate" })), 422, "UNKNOWN_CONFIGURATION");
  expect(await h.client("OTH", "flights", declaration("OTH", "u2", { layout_id: "alternate", positions: ["ALT"] })), 201);
  const second = expect(await h.client("OTH", "allocations", load(b, "ALT", "u2")), 201);
  await run(h, "OTH", first, 1, "load", "KORD");
  assert.ok(!expect(await h.client("PAC", "ulds/" + a.uld_id), 200).pieces);
  await run(h, "OTH", first, 2, "depart", "KORD");
  await run(h, "OTH", first, 3, "arrive", "KDFW");
  expect(await h.client("OTH", "allocations/" + first.allocation_id + "/transitions",
    step(4, "receive", "KDFW", { deliver_piece_ids: y.piece_ids })), 422, "DELIVERY_NOT_AT_DESTINATION");
  await run(h, "OTH", first, 4, "receive", "KDFW", { deliver_piece_ids: [x.piece_ids[0]] });
  let partial = expect(await h.client("PAC", "shipments/" + x.shipment_id), 200);
  assert.equal(partial.remaining_count, 1);
  assert.equal(partial.remaining_net_g, 19_000);
  assert.equal(partial.total_net_g, 38_000);
  assert.equal(expect(await h.client("OTH", "ulds/" + a.uld_id), 200).pieces.length, 1);
  expect(await h.client("OTH", "retenders", { uld_id: a.uld_id, next_station: "KMIA" }), 200);
  expect(await h.client("PAC", "flights", declaration("PAC", "onward", { departure: "KDFW", arrival: "KMIA" })), 201);
  const next = expect(await h.client("PAC", "allocations", load(a, "R2", "onward")), 201);
  await run(h, "PAC", next, 1, "load", "KDFW");
  await run(h, "PAC", next, 2, "depart", "KDFW");
  await run(h, "PAC", next, 3, "arrive", "KMIA");
  await run(h, "PAC", next, 4, "receive", "KMIA", { deliver_piece_ids: y.piece_ids });
  await run(h, "OTH", second, 1, "load", "KORD");
  await run(h, "OTH", second, 2, "depart", "KORD");
  await run(h, "OTH", second, 3, "arrive", "KDFW");
  await run(h, "OTH", second, 4, "receive", "KDFW", { deliver_piece_ids: [x.piece_ids[1]] });
  partial = expect(await h.client("PAC", "shipments/" + x.shipment_id), 200);
  assert.equal(partial.remaining_count, 0);
  assert.equal(partial.total_net_g, 38_000);
  assert.equal(expect(await h.client("PAC", "ulds/" + a.uld_id), 200).state, "empty");
});

test("idempotent intake, contention and rollback across custody and receipts", async () => {
  const h = await harness();
  await setup(h);
  expect(await h.client("BEL", "flights", declaration()), 201);
  expect(await h.client("OTH", "flights", declaration("OTH", "f1")), 201);
  const grouped = await publish(h, "whole", { pieces: [{ ...offer("x").pieces[0], count: 2 }] });
  expect(await h.client("BEL", "allocations", accept(grouped.piece_ids.slice(0, 1))), 422, "INDIVISIBLE_SHIPMENT");
  expect(await h.client("PAC", "offers", offer("negative", { pieces: [{ ...offer("x").pieces[0], gross_g: -1 }] })), 400, "INVALID_INPUT");
  expect(await h.client("PAC", "offers", offer("large", { pieces: [{ ...offer("x").pieces[0], count: 21 }] })), 400, "INVALID_INPUT");
  const item = await publish(h, "race");
  h.controls.fail = "INSERT INTO cargo_receipts";
  expect(await h.client("BEL", "allocations", accept(item.piece_ids), "fault"), 503, "CARGO_SERVICE_UNAVAILABLE");
  assert.equal(h.cargo.prepare("SELECT COUNT(*) AS n FROM cargo_allocations").get().n, 0);
  assert.equal(h.cargo.prepare("SELECT allocation_id FROM cargo_pieces WHERE id=?").get(item.piece_ids[0]).allocation_id, null);
  assert.equal(h.cargo.prepare("SELECT COUNT(*) AS n FROM cargo_events WHERE action='reserve'").get().n, 0);
  h.controls.fail = null;

  const participants = [];
  h.controls.beforeBatch = () => new Promise(resolve => {
    participants.push(resolve);
    if (participants.length === 2) participants.forEach(release => release());
  });
  const race = await Promise.all([
    h.client("BEL", "allocations", accept(item.piece_ids), "fault"),
    h.client("OTH", "allocations", accept(item.piece_ids, "f1"), "race-other"),
  ]);
  assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
  assert.equal(h.cargo.prepare("SELECT COUNT(*) AS n FROM cargo_events WHERE action='reserve'").get().n, 1);
  assert.equal(h.cargo.prepare("SELECT COUNT(*) AS n FROM cargo_allocations").get().n, 1);
  h.controls.beforeBatch = null;
});

test("kill switch retains outstanding cargo and permits explicit drain and reconciliation", async () => {
  const h = await harness();
  await setup(h);
  expect(await h.client("BEL", "flights", declaration()), 201);
  expect(await h.client("BEL", "flights", declaration("BEL", "cancelled")), 201);
  const held = await publish(h, "held");
  const loaded = await publish(h, "loaded");
  const a = expect(await h.client("BEL", "allocations", accept(held.piece_ids, "cancelled")), 201);
  const b = expect(await h.client("BEL", "allocations", accept(loaded.piece_ids)), 201);
  await run(h, "BEL", b, 1, "load", "KORD");
  expect(await h.client("BEL", "flights/cancelled/cancel", { expected_revision: 1, evidence_ref: "dispatch-cancel" }), 200);
  expect(await h.client("BEL", "allocations/" + a.allocation_id + "/transitions", step(1, "load", "KORD")), 409, "STALE_CAPACITY_DECLARATION");
  expect(await h.admin("settings", { enabled: false }), 200);
  expect(await h.client("BEL", "offers?station=KORD&next_station=KDFW"), 409, "ENHANCED_CARGO_DISABLED");
  expect(await h.client("PAC", "offers", offer("disabled")), 409, "ENHANCED_CARGO_DISABLED");
  assert.equal(expect(await h.client("BEL", "holdings"), 200).items.length, 2);
  await run(h, "BEL", a, 1, "release", "KORD");
  await run(h, "BEL", b, 2, "depart", "KORD");
  await run(h, "BEL", b, 3, "arrive", "KDFW");
  await run(h, "BEL", b, 4, "receive", "KDFW", { deliver_piece_ids: loaded.piece_ids });
  expect(await h.admin("settings", { enabled: true }), 200);
  expect(await h.client("PAC", "retenders", { piece_ids: held.piece_ids, next_station: "KDFW" }), 200);
  assert.equal(expect(await h.client("BEL", "offers?station=KORD&next_station=KDFW"), 200).items.length, 1);
});

test("reference pagination, staff page authorization and explicit capability opt-in", async () => {
  const h = await harness();
  h.env.ENHANCED_CARGO_ENABLED = "true";
  expect(await h.admin("settings", { enabled: true }), 200);
  expect(await h.client("BEL", "capabilities", { capabilities: ["uld"] }), 403, "UNSUPPORTED_AIRLINE_CAPABILITY");
  expect(await h.client("BEL", "capabilities", { capabilities: [] }), 403, "UNSUPPORTED_AIRLINE_CAPABILITY");
  expect(await h.client("BEL", "offers?station=KORD&next_station=KDFW"), 403, "UNSUPPORTED_AIRLINE_CAPABILITY");
  assert.equal(h.cargo.prepare("SELECT count(*) AS n FROM cargo_receipts WHERE actor='BEL'").get().n, 0);
  expect(await h.admin("members", { member: "BEL", grants: ["loose"] }), 200);
  expect(await h.client("BEL", "offers?station=KORD&next_station=KDFW"), 403, "UNSUPPORTED_AIRLINE_CAPABILITY");
  expect(await h.client("BEL", "capabilities", { capabilities: ["loose"] }), 200);
  expect(await h.client("BEL", "capabilities", { capabilities: ["loose"] }), 409, "CAPABILITIES_UNCHANGED");
  assert.deepEqual(expect(await h.client("BEL", "offers?station=KORD&next_station=KDFW"), 200).items, []);
  const ref = await h.client("BEL", "reference?limit=2");
  const data = expect(ref, 200);
  assert.equal(data.items.length, 2);
  assert.equal(data.items[0].status, "research_only");
  const next = expect(await h.client("BEL", "reference?limit=2&after=" + data.next_after), 200);
  assert.notEqual(next.items[0].id, data.items[0].id);
  expect(await h.request("GET", path + "/reference?limit=2", undefined,
    { authorization: "Bearer " + h.keys.BEL, "if-none-match": ref.headers.get("etag") }), 304);
  const login = await h.request("POST", "/api/auth/staff", { key: adminKey }, { "x-interline": "1" });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const ui = await h.request("GET", "/staff/cargo", undefined, { cookie });
  assert.match(expect(ui, 200), /Disable enhanced intake/);
  assert.match(ui.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  expect(await h.request("POST", path + "/admin/settings", { enabled: false }, { cookie }), 403, "STAFF_REQUIRED");
});

test("reference retirement blocks new movement and preserves existing holds for reconciliation", async () => {
  const h = await harness();
  await setup(h);
  const forged = profile("BEL", "passenger", "overstated");
  forged.layouts[0].compartments[0].door_wh_mm[1] = 2300;
  expect(await h.admin("profiles", forged), 422, "CAPACITY_EXCEEDS_REFERENCE");
  expect(await h.client("BEL", "flights", declaration()), 201);
  const item = await publish(h, "retire-demo");
  const held = expect(await h.client("BEL", "allocations", accept(item.piece_ids)), 201);
  expect(await h.admin("retire", { kind: "profile", id: "BEL-sim", evidence_ref: "reviewed-data-correction" }), 200);
  expect(await h.client("BEL", "allocations/" + held.allocation_id + "/transitions", step(1, "load", "KORD")),
    422, "UNKNOWN_AIRCRAFT");
  const view = expect(await h.client("BEL", "profiles/BEL-sim"), 200);
  assert.ok(view.retired_at);
  await run(h, "BEL", held, 1, "release", "KORD");
  const history = expect(await h.client("PAC", "shipments/" + item.shipment_id + "/history"), 200);
  assert.deepEqual(history.items.map(x => x.action), ["tender", "reserve", "release"]);
  expect(await h.client("OTH", "shipments/" + item.shipment_id + "/history"), 404, "SHIPMENT_NOT_FOUND");
  assert.ok(expect(await h.admin("diagnostics"), 200).items.some(x => x.code === "UNKNOWN_AIRCRAFT"));
  const reference = expect(await h.client("BEL", "reference?limit=50"), 200);
  const layouts = reference.items.find(o => o.id === "767-300BDSF")?.facts ??
    expect(await h.client("BEL", "reference?limit=50&after=" + reference.next_after), 200).items.find(o => o.id === "767-300BDSF").facts;
  assert.deepEqual(Object.keys(layouts).sort(), ["main_layout_A","main_layout_B","main_layout_C","main_layout_D","main_layout_E","main_layout_F"]);
  assert.deepEqual(Object.keys(layouts).sort().map(k => layouts[k].value.reduce((n, position) => n + position.count, 0)), [24,26,13,17,16,8]);
});

test("physical ULD markings are unique and transverse loads must fit the whole compartment", async () => {
  const h = await harness();
  await setup(h);
  const original = expect(await h.client("PAC", "ulds", { type_id: type.id, station: "KORD", tare_g: 95_000,
    marking: "AKE-SIM1" }), 201);
  expect(await h.client("OTH", "ulds", { type_id: type.id, station: "KORD", tare_g: 95_000,
    marking: "ake-sim1" }), 409, "RECORD_ALREADY_EXISTS");
  const prof = profile("OTH", "freighter", "transverse-fixture");
  const zone = prof.layouts[0].compartments[0];
  zone.clear_lwh_mm = [1800, 3000, 2500];
  zone.positions = [{ ...position("R1"), orientation: "transverse" }];
  expect(await h.admin("profiles", prof), 201);
  expect(await h.client("OTH", "flights", declaration("OTH", "t1", { profile_id: prof.id, positions: ["R1"] })), 201);
  const { piece_ids } = await publish(h, "transpose");
  expect(await h.client("PAC", "ulds/" + original.uld_id + "/contents",
    { piece_ids, packing_acceptance_ref: "compact" }), 200);
  expect(await h.client("PAC", "retenders", { uld_id: original.uld_id, next_station: "KDFW" }), 200);
  expect(await h.client("OTH", "allocations", { flight_ref: "t1", flight_revision: 1, acceptance_ref: "transverse",
    uld_id: original.uld_id }), 422, "INCOMPATIBLE_ULD");
});

test("same-key races replay and a departed flight cannot ordinarily offload a sibling load", async () => {
  const h = await harness();
  await setup(h);
  const { piece_ids, shipment_id } = await publish(h, "siblings-first");
  const second = await publish(h, "siblings-second");
  expect(await h.client("BEL", "flights", declaration("BEL", shipment_id)), 201);
  const requests = [];
  h.controls.beforeBatch = () => new Promise(resolve => {
    requests.push(resolve);
    if (requests.length === 2) requests.forEach(release => release());
  });
  const duplicate = await Promise.all([
    h.client("BEL", "allocations", accept(piece_ids, shipment_id), "same-operation"),
    h.client("BEL", "allocations", accept(piece_ids, shipment_id), "same-operation"),
  ]);
  h.controls.beforeBatch = null;
  const first = expect(duplicate[0], 201);
  assert.deepEqual(first, expect(duplicate[1], 201));
  const b = expect(await h.client("BEL", "allocations", accept(second.piece_ids, shipment_id)), 201);
  await run(h, "BEL", first, 1, "load", "KORD");
  await run(h, "BEL", b, 1, "load", "KORD");
  await run(h, "BEL", first, 2, "depart", "KORD");
  expect(await h.client("BEL", "allocations/" + b.allocation_id + "/transitions", step(2, "offload", "KORD")),
    409, "CUSTODY_RECONCILIATION_REQUIRED");
  assert.equal(expect(await h.client("BEL", "allocations/" + b.allocation_id), 200).state, "loaded");
  assert.deepEqual(expect(await h.client("PAC", "shipments/" + shipment_id + "/history"), 200).items.map(e => e.action),
    ["tender", "reserve", "load", "depart"]);
});
