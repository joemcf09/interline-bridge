# Enhanced cargo API

All paths below are relative to `/api/v1/cargo`. Existing v1 methods, fields, pounds, lifecycle and error formats retain their previous contract. Requests use JSON and authenticated successes return JSON. A new mutation requires an `Idempotency-Key` header. Use a stable opaque 1–80 character ID containing letters, digits, dots, underscores or hyphens. A successful repeat returns the original status and body with `X-Cargo-Replayed: true`. The same key with altered content or action returns 409. Errors in this namespace use `{"error":{"code":"…"}}`. Advisory eligibility is HTTP 200 with an outcome. A reservation repeats the authoritative evaluation and may fail even after a positive advisory result.

## Member routes

| Method and route | Request | Success |
|---|---|---|
| GET `/capabilities` | Active member bearer | Contract revision, effective intake flag, staff grants and member declarations |
| POST `/capabilities` | `{capabilities:[...]}` subset of staff grants | Declared caps. Supported flags are `loose`, `uld`, `split`, `special`. |
| GET `/reference` | Any staff-granted member. `section=aircraft\|uld\|sources`, optional `limit`, `after`, `If-None-Match` | Paged research observations and source IDs with release revision and ETag; 304 when matching. Cursor is a numeric offset within an immutable section. |
| GET `/profiles/:id`, `/uld-types/:id` | Member's own profile or approved equipment for granted ULD member | Reviewed immutable record and retirement timestamp or null |
| POST `/flights` | Example below. Zero expected revision creates; otherwise compare and revise. | 201 on create, 200 on update, returns `flight_ref,revision,status` |
| GET `/flights/:ref` | Flight owner only | Capacity declaration, revision and flight state |
| POST `/flights/:ref/cancel` | `{expected_revision,evidence_ref}` | Cancelled state, newer revision and explicit reconciliation flag |
| POST `/offers` | Example below. `pieces` entries may include `count`, `net_g`, `required_deck`, `required_uld_type`. | 201 `{shipment_id,piece_ids,awb_ref}`. Origin sender reference is permanently unique for that member. |
| GET `/offers` | `station`, `next_station`; `kind=loose\|uld`; `after`, `limit` | Matching bounded summaries, eligible capability required. No AWB/customer detail on discovery. |
| GET `/shipments/:id`, `/shipments/:id/history` | Original issuer only. History supports `after` event sequence and `limit`. | Root and pieces with total and remaining net/piece quantities; or lineage events across carrier movements |
| POST `/retenders` | `{next_station,piece_ids}` or `{next_station,uld_id}`. Current custodian only. | Piece IDs and offered next station. Physical packed contents move together. |
| POST `/ulds`, GET `/ulds/:id` | Register with `{type_id,marking,station,tare_g}` and a globally unique, case-insensitive marking; read by current custodian or equipment owner | Registration 201 with ID; read state, custody and equipment. Contents and totals visible only to custodian. |
| POST `/ulds/:id/contents` | `{piece_ids,packing_acceptance_ref}`, replacing the full list. Empty explicitly unloads all. | Current piece list and loaded or empty state. Authorize by custody, station and active allocation. |
| POST `/evaluations` | Allocation request without `acceptance_ref`; no operation identity required | Structured outcome. Eligible result includes evidence grade, zone, position or null, gross g, volume cm³ and flight revision. |
| POST `/allocations` | Example below | 201 with eligibility summary, allocation ID, revision, lease expiry and exact piece IDs |
| GET `/allocations/:id`, `/holdings` | Carrier-scoped current/historical reservations. Holdings supports `limit`, `after`. | Allocation snapshot(s), including state, flight, route, expiry and pinned revision. Detail includes piece IDs and prior custody. |
| POST `/allocations/:id/transitions` | `{expected_revision,action,station,evidence_ref}`. Only `receive` accepts optional `deliver_piece_ids`. | Versioned state, station and explicitly credited pieces. Approved verbs are load, depart, arrive, receive, release, offload. |
| POST `/deliveries` | `{piece_ids,station,evidence_ref}` for previously received and stored cargo at its original final station | IDs marked delivered once. Validates current custody and final destination. |
| GET `/operations/:key`, `/events` | Member-scoped operation lookup and cursor-paged audit. For events `after` is the last sequence number. | Saved mutation response and original HTTP status; or own audited events |

Limits are 32 KiB JSON, 20 physical pieces per tender or allocation, 20 pieces per ULD manifest, up to 50 results per page, eight shared resource keys per position, and 128 non-released allocations per flight. Intake budgets are 20 capability changes, 200 tenders, 100 equipment registrations, 500 flight declarations, 500 reservations, 500 retenders and 500 repacks per member per UTC day. These caps apply only to enhanced intake. The 20-piece original root bounds tracked fragments. Count and dimension calculations use bounded integers, and mode/qualification keys are strict.

### Examples

An airline publishes a general cargo piece as an enhanced-only offer.

```json
{
  "sender_ref": "cargo:booking091",
  "awb_ref": "SIM-0091",
  "origin": "KSEA",
  "station": "KORD",
  "next_station": "KDFW",
  "destination": "KDFW",
  "commodity": "general",
  "passenger_policy": "allowed",
  "splittable": false,
  "handling": [],
  "pieces": [
    { "gross_g": 20000, "net_g": 19000, "dimensions_mm": [400,300,200], "orientation": "upright", "stackable": false }
  ]
}
```

The passenger carrier declares capacity after native loads using a reviewed 737 belly profile. In a real adapter use the actual flight expiry and current assignment revision.

```json
{
  "flight_ref": "book-410-dated-sector",
  "expected_revision": 0,
  "profile_id": "carrier-737-reviewed-v1",
  "layout_id": "belly-loose",
  "aircraft_assignment": "book-410-tail-v2",
  "departure": "KORD",
  "arrival": "KDFW",
  "expires_at": "2027-01-10T11:50:00Z",
  "gross_g": 150000,
  "volume_cm3": 170000,
  "handling": [],
  "compartments": [{ "id": "forward", "gross_g": 150000, "volume_cm3": 170000, "positions": [] }]
}
```

Send the returned piece IDs to evaluations or reserve with an operator acceptance reference. The freighter uses its own reviewed profile and flight budget with this same request shape. A `freighter_only` offer can only reserve against a freighter-mode profile. A heavy or oversized offer additionally needs affirmative flight and zone handling and dimensions.

```json
{
  "flight_ref": "book-410-dated-sector",
  "flight_revision": 1,
  "piece_ids": ["cg-piece-sample"],
  "zone_id": "forward",
  "acceptance_ref": "dispatch-9008"
}
```

For ULD carriage use `uld_id` instead of `piece_ids`, optionally supplying the permitted `position_id`. Register equipment with its actual tare and approved exact type, then post `{"piece_ids":["cg-piece-first-awb","cg-piece-second-awb"],"packing_acceptance_ref":"manifest-871"}` to its `contents` route. Retender it with `{"uld_id":"cg-uld-sample","next_station":"KDFW"}`. Every packed piece follows the unit. The unit's tare is applied once. The customer records remain associated with their original separate issuers and AWB refs.

For a split shipment, tender `splittable: true` with exact pieces (or identical count groups). Allocate disjoint piece subsets on separate flights with the granted split capability. At authorized arrival, `receive` explicitly delivers only selected final-station pieces. This example would leave undelivered pieces in storage or packed for a separate onward movement.

```json
{
  "expected_revision": 4,
  "action": "receive",
  "station": "KDFW",
  "evidence_ref": "accepted-local-report-41",
  "deliver_piece_ids": ["cg-piece-first-awb"]
}
```

Retry a lost reservation response with the original body and key. `GET /operations/key` reports the saved status and response. When an aircraft or exact ULD specification is missing, surface `UNKNOWN_AIRCRAFT` or `INSUFFICIENT_ULD_REFERENCE_DATA` to operations and retain the offer. Continue eligible independent legacy cargo via existing v1 paths. Do not reissue the enhanced offer as legacy cargo.

## Staff routes

`/admin/settings` GET shows effective, stored and runtime intake flags; POST `{enabled}` pauses or resumes intake. `/admin/members` GET lists grants, POST `{member,grants}` authorizes a subset of supported caps. `/admin/profiles` and `/admin/uld-types` GET list reviewed records with retirements, and POST create immutable approval records. `/admin/retire` POST `{kind,id,evidence_ref}` accepts kind `profile` or `uld_type`. Staff can use GET `/admin/{shipments,pieces,ulds,flights,allocations,events,diagnostics}` to inspect permitted operational state. `flights` requires `member`. Lists use `after` and `limit`. The separate staff browser page uses this contract.

An operational profile includes `id,member,variant,mode,attestation,sources,layouts` with optional `reference_id,manufacturer,family,icao,conversion,limitations`. Modes are passenger, freighter and combi. A source has `organization,title,url,revision,section`. A layout is `{id,compartments}`. A compartment uses `id,deck,max_gross_g,max_volume_cm3,door_wh_mm,loose,clear_lwh_mm,max_piece_g,handling,positions`. A position uses `id,resources,uld_types,orientation,clear_lwh_mm,max_gross_g`. Orientations are longitudinal, transverse, centerline and side_by_side. Decks are main, lower and bulk. [Executable examples](../tests/cargo.mjs)

An equipment record includes `id,type_code,variant,classification,base_lw_mm,external_lwh_mm,max_gross_g,sources,attestation` with optional `reference_id,contour`. Classification is container or pallet. For containers also supply `internal_lwh_mm,max_volume_cm3`. Review form-factor and position-specific fit before approving.

## Outcomes and errors

| HTTP | Codes and action |
|---|---|
| 400 / 413 / 415 | `INVALID_INPUT`, `INVALID_JSON`, `ENHANCED_SOURCE_REFERENCE_REQUIRED`, `PROFILE_TYPE_LIMIT_EXCEEDED`, `REQUEST_TOO_LARGE`, `JSON_REQUIRED`. Correct input. |
| 401 / 403 | `MEMBER_AUTH_REQUIRED`, `STAFF_REQUIRED`, `UNSUPPORTED_AIRLINE_CAPABILITY`. Use authorized credentials and an explicitly granted and declared feature. |
| 404 | `NOT_FOUND`, `MEMBER_NOT_FOUND`, `CARGO_UNAVAILABLE`, `SHIPMENT_NOT_FOUND`, `ALLOCATION_NOT_FOUND`, `ULD_NOT_FOUND`, `OPERATION_NOT_FOUND`, `UNKNOWN_FLIGHT`, or no visible active reference. Check ownership, current state and scope. |
| 409 | `ENHANCED_CARGO_DISABLED`, `RUNTIME_GATE_DISABLED`, `CONCURRENT_UPDATE`, `STALE_CAPACITY_DECLARATION`, `CAPACITY_RECONCILIATION_REQUIRED`, `CAPABILITIES_UNCHANGED`, `FLIGHT_NOT_OPEN`, `FLIGHT_ALLOCATION_LIMIT`, `ALLOCATION_STATE_CHANGED`, `RECORD_ALREADY_EXISTS`, `OPERATION_ID_REUSED`, `CUSTODY_RECONCILIATION_REQUIRED`. Refresh state and reconcile. Retry true races with the same operation key and bounded jitter. |
| 422 | `UNKNOWN_AIRCRAFT`, `UNKNOWN_CONFIGURATION`, `INSUFFICIENT_REFERENCE_DATA`, `INSUFFICIENT_ULD_REFERENCE_DATA`, `AIRCRAFT_CONFIGURATION_MISMATCH`, `CAPACITY_EXCEEDS_PROFILE`, `CAPACITY_EXCEEDS_REFERENCE`, `INSUFFICIENT_PAYLOAD`, `INSUFFICIENT_VOLUME`, `INCOMPATIBLE_ULD`, `ULD_GROSS_LIMIT`, `NO_COMPATIBLE_POSITION`, `NO_COMPATIBLE_COMPARTMENT`, `CARGO_DOOR_RESTRICTION`, `FREIGHTER_REQUIRED`, `SPECIAL_HANDLING_RESTRICTION`, `INDIVISIBLE_SHIPMENT`, `PIECE_LIMIT_EXCEEDED`, `STATION_MISMATCH`, `DELIVERY_NOT_AT_DESTINATION`. Resolve missing facts or retain cargo in its existing ledger. |
| 429 | `INTAKE_LIMIT_REACHED`. Wait for intake budget reset or reconcile existing stock. |
| 503 | `CARGO_SERVICE_UNAVAILABLE`. Keep pending intent and retry with the original identity. Legacy operations remain independent. |
