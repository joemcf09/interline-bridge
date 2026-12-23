import { bool, choice, cube, DECKS, dimensions, distinct, futureTime, handling, id, ids, integer,
  label, list, MAX_MASS, MAX_VOLUME, memberCode, object, positiveMass, requireThat, source, volume, airport } from "./input.mjs";
import { reference } from "./reference.mjs";

const modes = ["passenger", "freighter", "combi"];
const orientations = ["longitudinal", "transverse", "centerline", "side_by_side"];
const reviewed = { status: "airline_attested_operational", evidence_grade: "operator_attested" };

function position(x) {
  object(x, ["id", "resources", "uld_types", "orientation", "clear_lwh_mm", "max_gross_g"]);
  id(x.id); ids(x.resources, 1, 8); ids(x.uld_types, 1, 8);
  choice(x.orientation, orientations); dimensions(x.clear_lwh_mm); positiveMass(x.max_gross_g);
  return x;
}

function compartment(x) {
  object(x, ["id", "deck", "max_gross_g", "max_volume_cm3", "door_wh_mm", "loose",
    "clear_lwh_mm", "max_piece_g", "handling", "positions"]);
  id(x.id); choice(x.deck, DECKS); positiveMass(x.max_gross_g); volume(x.max_volume_cm3);
  list(x.door_wh_mm, 2, 2, v => integer(v, 1, 5000)); bool(x.loose);
  dimensions(x.clear_lwh_mm); positiveMass(x.max_piece_g); handling(x.handling);
  requireThat(x.max_piece_g <= x.max_gross_g);
  const positions = list(x.positions, 0, 48, position);
  distinct(positions.map(p => p.id));
  requireThat(positions.every(p => p.max_gross_g <= x.max_gross_g));
  requireThat(x.loose || positions.length > 0);
  return x;
}

function layout(x) {
  object(x, ["id", "compartments"]);
  id(x.id);
  const zones = list(x.compartments, 1, 6, compartment);
  distinct(zones.map(z => z.id));
  distinct(zones.flatMap(z => z.positions.map(p => p.id)));
  // Occupancy keys may intentionally overlap across positions, including long-pallet patterns.
  return x;
}

export function operationalProfile(x) {
  object(x, ["id", "member", "variant", "mode", "attestation", "sources", "layouts"],
    ["reference_id", "manufacturer", "family", "icao", "conversion", "limitations"]);
  id(x.id); memberCode(x.member); label(x.variant); choice(x.mode, modes); label(x.attestation);
  list(x.sources, 1, 8, source);
  distinct(list(x.layouts, 1, 6, layout).map(l => l.id));
  const zones = x.layouts.flatMap(l => l.compartments);
  requireThat(x.mode !== "passenger" || zones.every(z => z.deck !== "main"), "AIRCRAFT_CONFIGURATION_MISMATCH", 422);
  for (const key of ["manufacturer", "family", "icao", "conversion", "limitations"]) {
    if (x[key] !== undefined) label(x[key]);
  }
  if (x.reference_id !== undefined) {
    label(x.reference_id);
    const base = reference.aircraft.find(r => r.id === x.reference_id);
    requireThat(base, "UNKNOWN_AIRCRAFT", 422);
    requireThat(
      base.configuration_class === "passenger" ? x.mode === "passenger" :
      base.configuration_class.includes("freighter") ? x.mode === "freighter" : true,
      "AIRCRAFT_CONFIGURATION_MISMATCH", 422,
    );
    // This explicitly adopted Phase 0 narrowbody reference combines the published
    // airport-planning lower volume and conservative operator aperture/piece observations.
    if (base.id === "737-800") {
      const [width, height] = base.facts.lower_forward_door_wh.value.map(v => Math.floor(v * 25.4));
      const piece = Math.floor(base.facts.bulk_piece_mass_limit.value * 453.59237);
      const lowerVolume = Math.floor(base.facts.lower_max_volume.value * 28_316.846592);
      requireThat(zones.every(z => z.door_wh_mm[0] <= width && z.door_wh_mm[1] <= height &&
        z.max_piece_g <= piece && z.positions.length === 0) && x.layouts.every(l =>
        l.compartments.reduce((total, z) => total + z.max_volume_cm3, 0) <= lowerVolume),
      "CAPACITY_EXCEEDS_REFERENCE", 422);
    }
  }
  return { ...x, ...reviewed };
}

export function equipmentType(x) {
  object(x, ["id", "type_code", "variant", "classification", "base_lw_mm", "external_lwh_mm",
    "max_gross_g", "sources", "attestation"], ["internal_lwh_mm", "max_volume_cm3", "contour", "reference_id"]);
  id(x.id); id(x.type_code); label(x.variant); label(x.attestation);
  choice(x.classification, ["container", "pallet"]);
  list(x.base_lw_mm, 2, 2, n => integer(n, 1, 20_000));
  dimensions(x.external_lwh_mm); positiveMass(x.max_gross_g);
  requireThat(x.base_lw_mm.every((n, index) => n <= x.external_lwh_mm[index]));
  list(x.sources, 1, 8, source);
  if (x.reference_id !== undefined) {
    label(x.reference_id);
    const research = reference.uld.find(r => r.id === x.reference_id);
    requireThat(research && research.type_code === x.type_code && research.classification === x.classification,
      "INCOMPATIBLE_ULD", 422);
    const gross = research.facts.published_max_gross;
    if (gross) requireThat(x.max_gross_g <= gross.value * 1000, "INCOMPATIBLE_ULD", 422);
  }
  if (x.contour !== undefined) label(x.contour);
  if (x.classification === "container") {
    dimensions(x.internal_lwh_mm); volume(x.max_volume_cm3);
    requireThat(x.internal_lwh_mm.every((n, index) => n <= x.external_lwh_mm[index]));
    requireThat(x.max_volume_cm3 <= cube(x.internal_lwh_mm));
  } else {
    requireThat(x.internal_lwh_mm === undefined && x.max_volume_cm3 === undefined);
  }
  return { ...x, ...reviewed };
}

function availability(x) {
  object(x, ["id", "gross_g", "volume_cm3", "positions"]);
  id(x.id); integer(x.gross_g, 0, MAX_MASS); integer(x.volume_cm3, 0, MAX_VOLUME); ids(x.positions, 0, 48);
  return x;
}

export function flightDeclaration(x, now) {
  object(x, ["flight_ref", "expected_revision", "profile_id", "layout_id", "aircraft_assignment",
    "departure", "arrival", "expires_at", "gross_g", "volume_cm3", "compartments", "handling"]);
  id(x.flight_ref); integer(x.expected_revision, 0, Number.MAX_SAFE_INTEGER - 1);
  id(x.profile_id); id(x.layout_id); id(x.aircraft_assignment);
  airport(x.departure); airport(x.arrival); requireThat(x.departure !== x.arrival);
  integer(x.gross_g, 0, MAX_MASS); integer(x.volume_cm3, 0, MAX_VOLUME); handling(x.handling);
  distinct(list(x.compartments, 1, 6, availability).map(z => z.id));
  const { expected_revision, ...value } = x;
  return { expected_revision, declaration: { ...value, expires_at: futureTime(x.expires_at, now) } };
}

export function validateFlightProfile(declaration, profile) {
  const layout = profile.layouts.find(l => l.id === declaration.layout_id);
  requireThat(layout, "UNKNOWN_CONFIGURATION", 422);
  for (const zone of declaration.compartments) {
    const referenceZone = layout.compartments.find(z => z.id === zone.id);
    requireThat(referenceZone, "UNKNOWN_CONFIGURATION", 422);
    requireThat(zone.gross_g <= referenceZone.max_gross_g && zone.volume_cm3 <= referenceZone.max_volume_cm3,
      "CAPACITY_EXCEEDS_PROFILE", 422);
    requireThat(zone.positions.every(id => referenceZone.positions.some(p => p.id === id)), "UNKNOWN_CONFIGURATION", 422);
  }
}
