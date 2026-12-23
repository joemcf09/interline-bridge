-- Apply to the separate CARGO_DB database. The legacy schema and migration chain are independent.
CREATE TABLE cargo_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision >= 0)
);
INSERT INTO cargo_settings VALUES (1, 0, 0);

CREATE TABLE cargo_members (
  code TEXT PRIMARY KEY,
  grants TEXT NOT NULL,
  capabilities TEXT NOT NULL
);
CREATE TABLE cargo_profiles (
  id TEXT PRIMARY KEY,
  member TEXT NOT NULL,
  profile TEXT NOT NULL,
  retired_at TEXT
);
CREATE INDEX cargo_profiles_member ON cargo_profiles(member, id);
CREATE TABLE cargo_uld_types (
  id TEXT PRIMARY KEY,
  specification TEXT NOT NULL,
  retired_at TEXT
);
CREATE TABLE cargo_flights (
  member TEXT NOT NULL,
  ref TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN ('open', 'departed', 'cancelled')),
  declaration TEXT NOT NULL,
  PRIMARY KEY (member, ref)
);
CREATE TABLE cargo_shipments (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  sender_ref TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  awb_ref TEXT,
  commodity TEXT NOT NULL,
  passenger_policy TEXT NOT NULL,
  handling TEXT NOT NULL,
  splittable INTEGER NOT NULL CHECK (splittable IN (0, 1)),
  UNIQUE (owner, sender_ref)
);
CREATE TABLE cargo_ulds (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  marking TEXT NOT NULL UNIQUE,
  type_id TEXT NOT NULL REFERENCES cargo_uld_types(id),
  tare_g INTEGER NOT NULL CHECK (tare_g > 0),
  station TEXT NOT NULL,
  custodian TEXT NOT NULL,
  next_station TEXT,
  allocation_id TEXT REFERENCES cargo_allocations(id)
);
CREATE INDEX cargo_ulds_waiting ON cargo_ulds(station, next_station, id) WHERE allocation_id IS NULL;
CREATE INDEX cargo_ulds_custodian ON cargo_ulds(custodian, id);
CREATE TABLE cargo_pieces (
  id TEXT PRIMARY KEY,
  shipment_id TEXT NOT NULL REFERENCES cargo_shipments(id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  gross_g INTEGER NOT NULL CHECK (gross_g > 0),
  net_g INTEGER NOT NULL CHECK (net_g > 0 AND net_g <= gross_g),
  volume_cm3 INTEGER NOT NULL CHECK (volume_cm3 > 0),
  dimensions TEXT NOT NULL,
  orientation TEXT NOT NULL,
  stackable INTEGER NOT NULL CHECK (stackable IN (0, 1)),
  required_deck TEXT,
  required_uld_type TEXT REFERENCES cargo_uld_types(id),
  station TEXT NOT NULL,
  custodian TEXT NOT NULL,
  next_station TEXT,
  uld_id TEXT REFERENCES cargo_ulds(id),
  allocation_id TEXT REFERENCES cargo_allocations(id),
  delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  UNIQUE (shipment_id, ordinal)
);
CREATE INDEX cargo_pieces_waiting ON cargo_pieces(station, next_station, id)
  WHERE allocation_id IS NULL AND uld_id IS NULL AND delivered = 0;
CREATE INDEX cargo_pieces_uld ON cargo_pieces(uld_id, id);
CREATE INDEX cargo_pieces_custodian ON cargo_pieces(custodian, id);
CREATE TABLE cargo_allocations (
  id TEXT PRIMARY KEY,
  member TEXT NOT NULL,
  flight_ref TEXT NOT NULL,
  flight_revision INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  state TEXT NOT NULL CHECK (state IN ('held', 'loaded', 'departed', 'arrived', 'closed', 'released')),
  departure TEXT NOT NULL,
  arrival TEXT NOT NULL,
  zone TEXT NOT NULL,
  position_id TEXT,
  uld_id TEXT REFERENCES cargo_ulds(id),
  gross_g INTEGER NOT NULL CHECK (gross_g > 0),
  volume_cm3 INTEGER NOT NULL CHECK (volume_cm3 > 0),
  expires_at TEXT NOT NULL,
  FOREIGN KEY (member, flight_ref) REFERENCES cargo_flights(member, ref)
);
CREATE INDEX cargo_allocations_flight ON cargo_allocations(member, flight_ref, state, zone);
CREATE INDEX cargo_allocations_member ON cargo_allocations(member, id);
CREATE TABLE cargo_allocation_pieces (
  allocation_id TEXT NOT NULL REFERENCES cargo_allocations(id),
  piece_id TEXT NOT NULL REFERENCES cargo_pieces(id),
  previous_custodian TEXT NOT NULL,
  PRIMARY KEY (allocation_id, piece_id)
);
CREATE INDEX cargo_allocation_pieces_history ON cargo_allocation_pieces(piece_id, allocation_id);
CREATE TABLE cargo_occupancy (
  member TEXT NOT NULL,
  flight_ref TEXT NOT NULL,
  resource TEXT NOT NULL,
  allocation_id TEXT NOT NULL REFERENCES cargo_allocations(id),
  PRIMARY KEY (member, flight_ref, resource)
);
CREATE INDEX cargo_occupancy_allocation ON cargo_occupancy(allocation_id);
CREATE TABLE cargo_receipts (
  actor TEXT NOT NULL,
  operation TEXT NOT NULL,
  request TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (actor, operation)
);
CREATE TABLE cargo_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  member TEXT NOT NULL,
  subject TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX cargo_events_member ON cargo_events(member, seq);
CREATE INDEX cargo_events_action ON cargo_events(member, action, at);
CREATE TABLE cargo_diagnostics (
  member TEXT NOT NULL,
  code TEXT NOT NULL,
  last_at TEXT NOT NULL,
  occurrences INTEGER NOT NULL CHECK (occurrences > 0),
  PRIMARY KEY (member, code)
);
CREATE INDEX cargo_events_subject ON cargo_events(subject, seq);
