import { airport, bool, choice, cube, dimensions, distinct, handling, id, ids, integer, list,
  MAX_PIECES, object, positiveMass, requireThat, reject, DECKS } from "./input.mjs";
import { audit, cargoId, decode, encode, intakeLimit, requireCapability } from "./store.mjs";

const pieceFields = "p.*,s.owner,s.destination,s.passenger_policy,s.handling,s.splittable,s.awb_ref,s.commodity";
const pieceJoin = "FROM cargo_pieces p JOIN cargo_shipments s ON s.id=p.shipment_id";
export const pieceSelect = `SELECT ${pieceFields} ${pieceJoin}`;
const placeholders = n => Array(n).fill("?").join(",");

export function pieceData(row) {
  return { ...row, dimensions: decode(row.dimensions), handling: decode(row.handling) };
}

export async function piecesByIds(db, selected) {
  const rows = await db.all(`${pieceSelect} WHERE p.id IN (${placeholders(selected.length)}) ORDER BY p.id`, ...selected);
  requireThat(rows.length === selected.length, "CARGO_UNAVAILABLE", 404);
  return rows.map(pieceData);
}

export async function contents(db, id) {
  return (await db.all(`${pieceSelect} WHERE p.uld_id=? ORDER BY p.id LIMIT ?`, id, MAX_PIECES + 1)).map(pieceData);
}

export async function equipment(db, key) {
  const uld = await db.first("SELECT * FROM cargo_ulds WHERE id=?", key);
  requireThat(uld, "CARGO_UNAVAILABLE", 404);
  return uld;
}

export async function typeSpec(db, key) {
  const row = await db.first("SELECT specification FROM cargo_uld_types WHERE id=? AND retired_at IS NULL", key);
  requireThat(row, "INSUFFICIENT_ULD_REFERENCE_DATA", 422);
  return decode(row.specification);
}

function piece(x) {
  object(x, ["gross_g", "dimensions_mm", "orientation", "stackable"],
    ["count", "net_g", "required_deck", "required_uld_type"]);
  const d = dimensions(x.dimensions_mm);
  const gross = positiveMass(x.gross_g);
  const net = x.net_g === undefined ? gross : integer(x.net_g, 1, gross);
  const orientation = choice(x.orientation, ["upright", "any"]);
  bool(x.stackable);
  if (x.required_deck !== undefined) choice(x.required_deck, DECKS);
  if (x.required_uld_type !== undefined) id(x.required_uld_type);
  return { ...x, dimensions_mm: d, gross_g: gross, net_g: net, volume_cm3: cube(d), orientation,
    count: x.count === undefined ? 1 : integer(x.count, 1, MAX_PIECES) };
}

export async function tender(db, member, caps, input) {
  requireCapability(caps, "loose");
  object(input, ["sender_ref", "origin", "station", "next_station", "destination", "commodity",
    "passenger_policy", "splittable", "handling", "pieces"], ["awb_ref"]);
  // Require an enhanced-only source reference spelling. The legacy handover parser
  // rejects the colon. Adapters still own uniqueness of the underlying physical cargo.
  requireThat(typeof input.sender_ref === "string" && /^cargo:[A-Za-z0-9][A-Za-z0-9_.-]{0,33}$/.test(input.sender_ref),
    "ENHANCED_SOURCE_REFERENCE_REQUIRED");
  airport(input.origin); airport(input.station); airport(input.next_station); airport(input.destination);
  requireThat(input.station !== input.next_station && input.station !== input.destination);
  const tags = handling(input.handling);
  const commodity = choice(input.commodity, ["general", ...tags]);
  if (tags.length) requireCapability(caps, "special");
  if (bool(input.splittable)) requireCapability(caps, "split");
  choice(input.passenger_policy, ["allowed", "freighter_only", "unknown"]);
  const awb = input.awb_ref === undefined ? null : id(input.awb_ref);
  const groups = list(input.pieces, 1, MAX_PIECES, piece);
  requireThat(groups.reduce((n, p) => n + p.count, 0) <= MAX_PIECES, "PIECE_LIMIT_EXCEEDED", 422);
  for (const key of new Set(groups.map(p => p.required_uld_type).filter(Boolean))) {
    requireCapability(caps, "uld");
    await typeSpec(db, key);
  }
  await intakeLimit(db, member, "tender", 200);
  const shipment = cargoId("shipment");
  const writes = [db.stmt(
    `INSERT INTO cargo_shipments(id,owner,sender_ref,origin,destination,awb_ref,commodity,passenger_policy,handling,splittable)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    shipment, member, input.sender_ref, input.origin, input.destination, awb, commodity,
    input.passenger_policy, encode(tags), Number(input.splittable),
  )];
  const piece_ids = [];
  for (const p of groups) {
    for (let i = 0; i < p.count; i++) {
      const key = cargoId("piece");
      piece_ids.push(key);
      writes.push(db.stmt(
        `INSERT INTO cargo_pieces(id,shipment_id,ordinal,gross_g,net_g,volume_cm3,dimensions,orientation,
          stackable,required_deck,required_uld_type,station,custodian,next_station)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        key, shipment, piece_ids.length, p.gross_g, p.net_g, p.volume_cm3, encode(p.dimensions_mm),
        p.orientation, Number(p.stackable), p.required_deck ?? null, p.required_uld_type ?? null,
        input.station, member, input.next_station,
      ));
    }
  }
  writes.push(audit(db, member, member, shipment, "tender", { piece_ids }));
  return { writes, body: { shipment_id: shipment, piece_ids, awb_ref: awb }, status: 201 };
}

export async function registerUld(db, member, caps, input) {
  requireCapability(caps, "uld");
  object(input, ["type_id", "marking", "station", "tare_g"]);
  const spec = await typeSpec(db, id(input.type_id));
  const marking = id(input.marking).toUpperCase(), station = airport(input.station);
  const tare = integer(input.tare_g, 1, spec.max_gross_g - 1);
  await intakeLimit(db, member, "register_uld", 100);
  const key = cargoId("uld");
  const writes = [
    db.stmt("INSERT INTO cargo_ulds(id,owner,marking,type_id,tare_g,station,custodian) VALUES(?,?,?,?,?,?,?)",
      key, member, marking, input.type_id, tare, station, member),
    audit(db, member, member, key, "register_uld", { type_id: input.type_id, marking, station, tare_g: tare }),
  ];
  return { writes, body: { uld_id: key, custody: member, station, state: "empty" }, status: 201 };
}

// An upright load may rotate around the vertical axis. "any" explicitly allows all six axes.
export function fits(d, orientation, accept) {
  const rotations = [[d[0], d[1], d[2]], [d[1], d[0], d[2]]];
  if (orientation === "any") rotations.push(
    [d[0], d[2], d[1]], [d[2], d[0], d[1]], [d[1], d[2], d[0]], [d[2], d[1], d[0]],
  );
  return rotations.some(accept);
}

export function verifyPacked(uld, spec, pieces) {
  requireThat(pieces.length > 0 && pieces.length <= MAX_PIECES, "PIECE_LIMIT_EXCEEDED", 422);
  requireThat(pieces.every(p => !p.required_uld_type || p.required_uld_type === uld.type_id), "INCOMPATIBLE_ULD", 422);
  requireThat(pieces.reduce((m, p) => m + p.gross_g, uld.tare_g) <= spec.max_gross_g, "ULD_GROSS_LIMIT", 422);
  const envelope = spec.internal_lwh_mm ?? spec.external_lwh_mm;
  const cubeLimit = spec.max_volume_cm3 ?? cube(envelope);
  requireThat(pieces.reduce((v, p) => v + p.volume_cm3, 0) <= cubeLimit, "INSUFFICIENT_VOLUME", 422);
  requireThat(pieces.every(p => fits(p.dimensions, p.orientation, d => d.every((v, i) => v <= envelope[i]))),
    "INCOMPATIBLE_ULD", 422);
  const incompatibleCombined = pieces.length > 1 &&
    pieces.some(p => p.handling.some(t => ["dangerous_goods", "live_animals", "temperature_controlled", "pharmaceutical"].includes(t)));
  requireThat(!incompatibleCombined, "SPECIAL_HANDLING_RESTRICTION", 422);
}

export async function repack(db, member, caps, key, input) {
  requireCapability(caps, "uld");
  object(input, ["piece_ids", "packing_acceptance_ref"]);
  id(input.packing_acceptance_ref);
  const selected = ids(input.piece_ids, 0);
  const uld = await equipment(db, key);
  requireThat(uld.custodian === member && !uld.allocation_id, "CARGO_UNAVAILABLE", 409);
  const before = await contents(db, key);
  const after = selected.length ? await piecesByIds(db, selected) : [];
  requireThat(after.every(p => p.custodian === member && p.station === uld.station && !p.delivered &&
    !p.allocation_id && (!p.uld_id || p.uld_id === key)), "CARGO_UNAVAILABLE", 409);
  if (after.length) await verifyPacked(uld, await typeSpec(db, uld.type_id), after);
  await intakeLimit(db, member, "repack", 500);
  const writes = [
    db.stmt("UPDATE cargo_pieces SET uld_id=NULL,next_station=NULL WHERE uld_id=?", key),
    db.stmt("UPDATE cargo_ulds SET next_station=NULL WHERE id=?", key),
    ...after.map(p => db.stmt("UPDATE cargo_pieces SET uld_id=?,next_station=NULL WHERE id=?", key, p.id)),
    audit(db, member, member, key, "repack", { before: before.map(p => p.id), after: selected, acceptance_ref: input.packing_acceptance_ref }),
  ];
  return { writes, body: { uld_id: key, piece_ids: selected, state: selected.length ? "loaded" : "empty" } };
}

export async function retender(db, member, caps, input) {
  object(input, ["next_station"], ["piece_ids", "uld_id"]);
  const next = airport(input.next_station);
  const selected = await readLoad(db, input);
  const { uld, pieces } = selected;
  requireCapability(caps, uld ? "uld" : "loose");
  requireThat(!uld || uld.custodian === member && !uld.allocation_id && uld.station !== next, "CARGO_UNAVAILABLE", 409);
  requireThat(pieces.every(p => p.custodian === member && !p.allocation_id && !p.delivered &&
    p.station === pieces[0].station && p.station !== next && p.destination !== p.station), "CARGO_UNAVAILABLE", 409);
  await enforceWholeShipments(db, pieces, caps);
  if (pieces.some(p => p.handling.length)) requireCapability(caps, "special");
  await intakeLimit(db, member, "retender", 500);
  const writes = pieces.map(p => db.stmt("UPDATE cargo_pieces SET next_station=? WHERE id=?", next, p.id));
  if (uld) writes.push(db.stmt("UPDATE cargo_ulds SET next_station=? WHERE id=?", next, uld.id));
  writes.push(...auditsByShipment(db, member, pieces, "retender", { next, uld_id: uld?.id ?? null }));
  return { writes, body: { piece_ids: pieces.map(p => p.id), next_station: next } };
}

export async function readLoad(db, input) {
  requireThat((input.uld_id === undefined) !== (input.piece_ids === undefined));
  if (input.uld_id !== undefined) {
    const uld = await equipment(db, id(input.uld_id));
    const pieces = await contents(db, uld.id);
    requireThat(pieces.length > 0 && pieces.length <= MAX_PIECES, "CARGO_UNAVAILABLE", 409);
    return { uld, pieces };
  }
  const pieces = await piecesByIds(db, ids(input.piece_ids));
  requireThat(pieces.every(p => !p.uld_id), "CARGO_UNAVAILABLE", 409);
  return { pieces, uld: null };
}

export async function enforceWholeShipments(db, pieces, caps) {
  const shipments = distinct([...new Set(pieces.map(p => p.shipment_id))]);
  const totals = await db.all(
    `SELECT shipment_id,COUNT(*) AS n FROM cargo_pieces WHERE delivered=0 AND shipment_id IN (${placeholders(shipments.length)}) GROUP BY shipment_id`,
    ...shipments,
  );
  for (const { shipment_id, n } of totals) {
    const selected = pieces.filter(p => p.shipment_id === shipment_id);
    if (selected.length === n) continue;
    requireThat(selected[0].splittable, "INDIVISIBLE_SHIPMENT", 422);
    if (caps) requireCapability(caps, "split");
  }
}

export async function deliverStored(db, member, input) {
  object(input, ["piece_ids", "station", "evidence_ref"]);
  const station = airport(input.station);
  const evidence = id(input.evidence_ref);
  const selected = ids(input.piece_ids);
  const pieces = await piecesByIds(db, selected);
  requireThat(pieces.every(p => p.custodian === member && !p.allocation_id && !p.delivered &&
    p.station === station && p.destination === station), "DELIVERY_NOT_AT_DESTINATION", 409);
  await enforceWholeShipments(db, pieces, null);
  const writes = pieces.map(p => db.stmt("UPDATE cargo_pieces SET delivered=1,uld_id=NULL,next_station=NULL WHERE id=?", p.id));
  writes.push(...auditsByShipment(db, member, pieces, "deliver_stored", { station, evidence_ref: evidence }));
  return { writes, body: { delivered_piece_ids: selected } };
}

function auditsByShipment(db, member, pieces, action, detail) {
  const shipmentPieces = new Map();
  for (const piece of pieces) {
    if (!shipmentPieces.has(piece.shipment_id)) shipmentPieces.set(piece.shipment_id, []);
    shipmentPieces.get(piece.shipment_id).push(piece);
  }
  return [...shipmentPieces].map(([shipment, items]) =>
    audit(db, member, member, shipment, action, { ...detail, piece_ids: items.map(p => p.id) }));
}
