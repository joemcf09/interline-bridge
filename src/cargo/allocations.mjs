import { airport, choice, cube, id, ids, integer, object, requireThat, reject } from "./input.mjs";
import { audit, cargoId, decode, encode, intakeLimit, requireCapability } from "./store.mjs";
import { enforceWholeShipments, equipment, fits, piecesByIds, readLoad, typeSpec, verifyPacked } from "./freight.mjs";
import { flightDeclaration, validateFlightProfile } from "./profiles.mjs";

async function profileFor(db, key, member) {
  const row = await db.first("SELECT profile FROM cargo_profiles WHERE id=? AND member=? AND retired_at IS NULL", key, member);
  requireThat(row, "UNKNOWN_AIRCRAFT", 422);
  return decode(row.profile);
}

export async function flightFor(db, member, ref) {
  const flight = await db.first("SELECT * FROM cargo_flights WHERE member=? AND ref=?", member, ref);
  requireThat(flight, "UNKNOWN_FLIGHT", 404);
  return { ...flight, declaration: decode(flight.declaration) };
}

export async function declareFlight(db, member, caps, input) {
  requireThat(caps.includes("loose") || caps.includes("uld"), "UNSUPPORTED_AIRLINE_CAPABILITY", 403);
  const { declaration: flight, expected_revision: expected } = flightDeclaration(input, Date.now());
  const profile = await profileFor(db, flight.profile_id, member);
  validateFlightProfile(flight, profile);
  const existing = await db.first("SELECT revision,status FROM cargo_flights WHERE member=? AND ref=?", member, flight.flight_ref);
  requireThat((existing?.revision ?? 0) === expected, "STALE_CAPACITY_DECLARATION", 409);
  if (existing) {
    requireThat(existing.status === "open", "FLIGHT_NOT_OPEN", 409);
    const hold = await db.first(
      "SELECT id FROM cargo_allocations WHERE member=? AND flight_ref=? AND state!='released' LIMIT 1",
      member, flight.flight_ref,
    );
    requireThat(!hold, "CAPACITY_RECONCILIATION_REQUIRED", 409);
  }
  await intakeLimit(db, member, "declare_capacity", 500);
  const revision = expected + 1;
  const writes = [db.stmt(
    `INSERT INTO cargo_flights(member,ref,revision,status,declaration) VALUES(?,?,?,'open',?)
     ON CONFLICT(member,ref) DO UPDATE SET revision=excluded.revision,declaration=excluded.declaration`,
    member, flight.flight_ref, revision, encode(flight),
  ), audit(db, member, member, flight.flight_ref, "declare_capacity", { revision, profile_id: flight.profile_id, layout_id: flight.layout_id })];
  return { writes, body: { flight_ref: flight.flight_ref, revision, status: "open" }, status: existing ? 200 : 201,
    deadline: flight.expires_at };
}

export async function cancelFlight(db, member, key, input) {
  object(input, ["expected_revision", "evidence_ref"]);
  const evidence = id(input.evidence_ref);
  const current = await flightFor(db, member, key);
  requireThat(integer(input.expected_revision, 1, Number.MAX_SAFE_INTEGER) === current.revision, "STALE_CAPACITY_DECLARATION", 409);
  requireThat(current.status === "open", "FLIGHT_NOT_OPEN", 409);
  const revision = current.revision + 1;
  return { writes: [
    db.stmt("UPDATE cargo_flights SET revision=?,status='cancelled' WHERE member=? AND ref=?", revision, member, key),
    audit(db, member, member, key, "cancel_flight", { revision, evidence_ref: evidence }),
  ], body: { flight_ref: key, revision, status: "cancelled", reconciliation_required: true } };
}

async function usedCapacity(db, member, ref) {
  return db.all(
    `SELECT zone, SUM(gross_g) AS gross_g, SUM(volume_cm3) AS volume_cm3
     FROM cargo_allocations WHERE member=? AND flight_ref=? AND state!='released' GROUP BY zone`, member, ref,
  );
}
const sum = (items, field) => items.reduce((n, x) => n + x[field], 0);
const containsAll = (available, required) => required.every(v => available.includes(v));

const doorFits = (d, zone) => d[1] <= zone.door_wh_mm[0] && d[2] <= zone.door_wh_mm[1];
const stows = (d, zone) => d.every((n, i) => n <= zone.clear_lwh_mm[i]);
const envelope = (d, zone) => doorFits(d, zone) && stows(d, zone);

const zoneCodes = [
  "NO_COMPATIBLE_COMPARTMENT", "SPECIAL_HANDLING_RESTRICTION", "CARGO_DOOR_RESTRICTION", "INCOMPATIBLE_ULD",
  "NO_COMPATIBLE_POSITION", "INSUFFICIENT_PAYLOAD", "INSUFFICIENT_VOLUME",
];
function evaluateZone(zone, available, pieces, equipment, occupied, gross, cubeUsed, requiredTags, positionId) {
  if (pieces.some(p => p.required_deck && p.required_deck !== zone.deck)) return zoneCodes[0];
  if (!containsAll(zone.handling, requiredTags)) return zoneCodes[1];
  if (equipment && !doorFits(equipment.spec.external_lwh_mm, zone)) return zoneCodes[2];
  if (!equipment && (!zone.loose || pieces.some(p => p.required_uld_type))) return zoneCodes[3];
  if (!equipment && !pieces.every(p => fits(p.dimensions, p.orientation, d => envelope(d, zone)))) return zoneCodes[2];
  if (!equipment && pieces.some(p => p.gross_g > zone.max_piece_g)) return zoneCodes[5];
  let position;
  if (equipment) {
    const plausible = zone.positions.filter(p => p.uld_types.includes(equipment.uld.type_id));
    if (!plausible.length) return zoneCodes[3];
    const availablePositions = plausible.filter(p => available.positions.includes(p.id) &&
      (!positionId || p.id === positionId) && p.resources.every(resource => !occupied.has(resource)));
    if (!availablePositions.length) return zoneCodes[4];
    position = availablePositions.find(p => {
      const [l, w, h] = equipment.spec.external_lwh_mm;
      const dimensions = p.orientation === "transverse" ? [w, l, h] : [l, w, h];
      return gross <= p.max_gross_g && stows(dimensions, zone) && stows(dimensions, p);
    });
    if (!position) return zoneCodes[3];
  }
  if (gross > available.gross_g) return zoneCodes[5];
  if (cubeUsed > available.volume_cm3) return zoneCodes[6];
  return { zone: zone.id, position };
}

export async function evaluate(db, member, caps, input, reservation = false) {
  object(input, ["flight_ref", "flight_revision"], ["piece_ids", "uld_id", "zone_id", "position_id", ...(reservation ? ["acceptance_ref"] : [])]);
  if (reservation) id(input.acceptance_ref);
  if (input.zone_id !== undefined) id(input.zone_id);
  if (input.position_id !== undefined) {
    id(input.position_id);
    requireThat(input.uld_id !== undefined);
  }
  const flight = await flightFor(db, member, id(input.flight_ref));
  const f = flight.declaration;
  requireThat(integer(input.flight_revision, 1, Number.MAX_SAFE_INTEGER) === flight.revision &&
    flight.status === "open" && Date.parse(f.expires_at) > Date.now(), "STALE_CAPACITY_DECLARATION", 409);
  const profile = await profileFor(db, f.profile_id, member);
  const layout = profile.layouts.find(l => l.id === f.layout_id);
  requireThat(layout, "UNKNOWN_CONFIGURATION", 422);

  const { uld, pieces } = await readLoad(db, input);
  requireCapability(caps, uld ? "uld" : "loose");
  requireThat(!uld || !uld.allocation_id && uld.station === f.departure && uld.next_station === f.arrival,
    "CARGO_UNAVAILABLE", 404);
  requireThat(pieces.every(p => !p.allocation_id && !p.delivered && p.station === f.departure &&
    p.next_station === f.arrival), "CARGO_UNAVAILABLE", 404);
  await enforceWholeShipments(db, pieces, caps);
  requireThat(profile.mode === "freighter" || !pieces.some(p => p.passenger_policy === "freighter_only"), "FREIGHTER_REQUIRED", 422);
  requireThat(profile.mode === "freighter" || pieces.every(p => p.passenger_policy === "allowed"),
    "INSUFFICIENT_REFERENCE_DATA", 422);
  const tags = [...new Set(pieces.flatMap(p => p.handling))];
  if (tags.length) requireCapability(caps, "special");
  // Hazard classes are metadata for simulation. Operational approval needs a separate policy and review.
  requireThat(!tags.includes("dangerous_goods") && containsAll(f.handling, tags), "SPECIAL_HANDLING_RESTRICTION", 422);
  let spec;
  if (uld) {
    spec = await typeSpec(db, uld.type_id);
    verifyPacked(uld, spec, pieces);
  }
  const gross = sum(pieces, "gross_g") + (uld?.tare_g ?? 0);
  const volume = spec ? cube(spec.external_lwh_mm) : sum(pieces, "volume_cm3");
  const consumed = await usedCapacity(db, member, flight.ref);
  requireThat(gross + sum(consumed, "gross_g") <= f.gross_g, "INSUFFICIENT_PAYLOAD", 422);
  requireThat(volume + sum(consumed, "volume_cm3") <= f.volume_cm3, "INSUFFICIENT_VOLUME", 422);
  const occupied = new Set(uld ? (await db.all("SELECT resource FROM cargo_occupancy WHERE member=? AND flight_ref=?", member, flight.ref))
    .map(x => x.resource) : []);
  const failures = new Set();
  for (const available of f.compartments) {
    if (input.zone_id && input.zone_id !== available.id) continue;
    const zone = layout.compartments.find(z => z.id === available.id);
    if (!zone) continue;
    const usage = consumed.find(z => z.zone === available.id);
    const budget = { ...available, gross_g: available.gross_g - (usage?.gross_g ?? 0),
      volume_cm3: available.volume_cm3 - (usage?.volume_cm3 ?? 0) };
    const outcome = evaluateZone(zone, budget, pieces, uld && { uld, spec }, occupied, gross, volume, tags, input.position_id);
    if (typeof outcome === "string") failures.add(outcome);
    else return { flight, equipment: uld, pieces, gross, volume, ...outcome };
  }
  const priority = ["INSUFFICIENT_VOLUME", "INSUFFICIENT_PAYLOAD", "NO_COMPATIBLE_POSITION",
    "CARGO_DOOR_RESTRICTION", "INCOMPATIBLE_ULD", "SPECIAL_HANDLING_RESTRICTION"];
  reject(priority.find(code => failures.has(code)) ?? "NO_COMPATIBLE_COMPARTMENT", 422);
}

export function eligibleView(x) {
  return { outcome: "ELIGIBLE", evidence_grade: "operator_attested", flight_revision: x.flight.revision,
    zone_id: x.zone, position_id: x.position?.id ?? null, gross_g: x.gross, volume_cm3: x.volume };
}

export async function reserve(db, member, caps, input) {
  const x = await evaluate(db, member, caps, input, true);
  await intakeLimit(db, member, "reserve", 500);
  const count = await db.first(
    "SELECT COUNT(*) AS n FROM cargo_allocations WHERE member=? AND flight_ref=? AND state!='released'",
    member, x.flight.ref,
  );
  requireThat(count.n < 128, "FLIGHT_ALLOCATION_LIMIT", 409);
  const key = cargoId("allocation");
  const f = x.flight.declaration;
  const expiry = new Date(Math.min(Date.parse(f.expires_at), Date.now() + 30 * 60e3)).toISOString();
  const writes = [db.stmt(
    `INSERT INTO cargo_allocations(id,member,flight_ref,flight_revision,revision,state,departure,arrival,zone,
       position_id,uld_id,gross_g,volume_cm3,expires_at) VALUES (?,?,?,?,1,'held',?,?,?,?,?,?,?,?)`,
    key, member, x.flight.ref, x.flight.revision, f.departure, f.arrival, x.zone, x.position?.id ?? null,
    x.equipment?.id ?? null, x.gross, x.volume, expiry,
  )];
  const piece_ids = [];
  for (const piece of x.pieces) {
    piece_ids.push(piece.id);
    writes.push(
      db.stmt("INSERT INTO cargo_allocation_pieces(allocation_id,piece_id,previous_custodian) VALUES(?,?,?)",
        key, piece.id, piece.custodian),
      db.stmt("UPDATE cargo_pieces SET allocation_id=? WHERE id=?", key, piece.id),
    );
  }
  if (x.equipment) {
    writes.push(db.stmt("UPDATE cargo_ulds SET allocation_id=? WHERE id=?", key, x.equipment.id));
    writes.push(...x.position.resources.map(resource => db.stmt("INSERT INTO cargo_occupancy VALUES(?,?,?,?)",
      member, x.flight.ref, resource, key)));
  }
  writes.push(audit(db, member, member, key, "reserve", { piece_ids, uld_id: x.equipment?.id ?? null,
    acceptance_ref: input.acceptance_ref, flight_ref: x.flight.ref, resources: x.position?.resources ?? [] }));
  return { writes, body: { ...eligibleView(x), allocation_id: key, revision: 1, state: "held", expires_at: expiry, piece_ids }, status: 201, deadline: expiry };
}

const transitions = {
  load: ["held", "loaded"],
  depart: ["loaded", "departed"],
  arrive: ["departed", "arrived"],
  receive: ["arrived", "closed"],
  release: ["held", "released"],
  offload: ["loaded", "released"],
};

export async function allocationFor(db, member, key) {
  const row = await db.first("SELECT * FROM cargo_allocations WHERE id=?", key);
  requireThat(row && row.member === member, "ALLOCATION_NOT_FOUND", 404);
  const links = await db.all("SELECT piece_id,previous_custodian FROM cargo_allocation_pieces WHERE allocation_id=? ORDER BY piece_id", key);
  return { ...row, pieces: links };
}

export async function transition(db, member, key, input, enabled, caps) {
  object(input, ["expected_revision", "action", "station", "evidence_ref"], ["deliver_piece_ids"]);
  const action = choice(input.action, Object.keys(transitions));
  const station = airport(input.station);
  const evidence = id(input.evidence_ref);
  requireThat(input.deliver_piece_ids === undefined || action === "receive");
  const delivered = input.deliver_piece_ids === undefined ? [] : ids(input.deliver_piece_ids, 0);
  const row = await allocationFor(db, member, key);
  const [from, to] = transitions[action];
  requireThat(row.state === from &&
    row.revision === integer(input.expected_revision, 1, Number.MAX_SAFE_INTEGER), "ALLOCATION_STATE_CHANGED", 409);
  const atArrival = action === "arrive" || action === "receive";
  requireThat(station === (atArrival ? row.arrival : row.departure), "STATION_MISMATCH", 422);
  if (action === "offload") {
    const flight = await flightFor(db, member, row.flight_ref);
    requireThat(flight.status !== "departed", "CUSTODY_RECONCILIATION_REQUIRED", 409);
  }
  let deadline;
  if (action === "load" || action === "depart") {
    const flight = await flightFor(db, member, row.flight_ref);
    requireThat(flight.revision === row.flight_revision && flight.status !== "cancelled" &&
      Date.parse(flight.declaration.expires_at) > Date.now(),
      "STALE_CAPACITY_DECLARATION", 409);
    deadline = flight.declaration.expires_at;
    await profileFor(db, flight.declaration.profile_id, member);
    if (row.uld_id) await typeSpec(db, (await equipment(db, row.uld_id)).type_id);
    if (action === "load") {
      deadline = row.expires_at;
      requireThat(enabled, "ENHANCED_CARGO_DISABLED", 409);
      requireCapability(caps, row.uld_id ? "uld" : "loose");
      requireThat(flight.status === "open" && Date.parse(row.expires_at) > Date.now(), "STALE_CAPACITY_DECLARATION", 409);
    }
  }
  const pieces = await piecesByIds(db, row.pieces.map(p => p.piece_id));
  requireThat(pieces.every(p => p.allocation_id === key), "CUSTODY_RECONCILIATION_REQUIRED", 409);
  if (action === "load") {
    if (pieces.some(p => p.handling.length)) requireCapability(caps, "special");
    await enforceWholeShipments(db, pieces, caps);
  }
  if (action === "receive" && delivered.length) {
    const finalPieces = pieces.filter(p => delivered.includes(p.id) && p.destination === station && !p.delivered);
    requireThat(finalPieces.length === delivered.length, "DELIVERY_NOT_AT_DESTINATION", 422);
    await enforceWholeShipments(db, finalPieces, null);
  }

  const revision = row.revision + 1;
  const writes = [db.stmt("UPDATE cargo_allocations SET revision=?,state=? WHERE id=?", revision, to, key)];
  if (action === "load") {
    writes.push(db.stmt("UPDATE cargo_pieces SET custodian=? WHERE allocation_id=?", member, key));
    if (row.uld_id) writes.push(db.stmt("UPDATE cargo_ulds SET custodian=? WHERE allocation_id=?", member, key));
  }
  if (action === "depart") {
    writes.push(db.stmt("UPDATE cargo_flights SET status='departed' WHERE member=? AND ref=?", member, row.flight_ref));
  }
  if (action === "arrive") {
    writes.push(db.stmt("UPDATE cargo_pieces SET station=?,next_station=NULL WHERE allocation_id=?", station, key));
    if (row.uld_id) writes.push(db.stmt("UPDATE cargo_ulds SET station=?,next_station=NULL WHERE allocation_id=?", station, key));
  }
  if (action === "receive") {
    writes.push(db.stmt("UPDATE cargo_pieces SET allocation_id=NULL WHERE allocation_id=?", key));
    for (const id of delivered) writes.push(db.stmt("UPDATE cargo_pieces SET delivered=1,uld_id=NULL WHERE id=?", id));
    if (row.uld_id) writes.push(db.stmt("UPDATE cargo_ulds SET allocation_id=NULL WHERE allocation_id=?", key));
  }
  if (action === "release" || action === "offload") {
    // Release requires positive station evidence. Released stock stays with the proven
    // custodian and is withdrawn from discovery until that custodian retenders it.
    writes.push(db.stmt("UPDATE cargo_pieces SET allocation_id=NULL,next_station=NULL WHERE allocation_id=?", key));
    if (row.uld_id) writes.push(db.stmt("UPDATE cargo_ulds SET allocation_id=NULL,next_station=NULL WHERE allocation_id=?", key));
    writes.push(db.stmt("DELETE FROM cargo_occupancy WHERE allocation_id=?", key));
  }
  writes.push(audit(db, member, member, key, action, { evidence_ref: evidence, station, from, to, delivered_piece_ids: delivered }));
  return { writes, body: { allocation_id: key, revision, state: to, station, delivered_piece_ids: delivered }, deadline };
}
