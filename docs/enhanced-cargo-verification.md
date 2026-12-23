# IB-04A verification evidence

## Baseline and test coverage

Upstream Bridge `main` was `cd6c1071dab94216e5d7bb6b749ebd72ee0e0ed0`. The Bridge has a direct Node test script and no hosted CI workflow in the reviewed baseline. The pre-edit Bridge suite passed, and the current schema was valid in SQLite. The historical ALTER migrations are one-time migrations. Applying them to an already-current snapshot encounters pre-existing duplicate columns, as expected. The only new migration lives under `migrations/cargo` and does not alter the current schema or its historical chain.

PAC upstream `main` was `3d6e6ea104b89c028c55cdc05aaf1a363bc175d1`. The phpVMS module upstream `main` was `632ce68b1130a8aaab87199e44b0ba4ce41701b4`. Unmodified PAC transport and phpVMS parsing were exercised against the local Bridge. phpVMS production installation versions and live integration were outside the available environment. [PAC baseline](https://github.com/joemcf09/pac-acars/tree/3d6e6ea104b89c028c55cdc05aaf1a363bc175d1) · [phpVMS baseline](https://github.com/stupnikov4-oss/phpvms-interlinebridge/tree/632ce68b1130a8aaab87199e44b0ba4ce41701b4)

- `node tests/bridge.mjs` runs the original assertions unmodified. This includes the browser/public/crew/member and webhook paths, legacy custody, account handling and scheduled jobs.
- `node tests/legacy-parity.mjs` runs the pinned fixture against the upstream Worker and each branch posture. It holds the clock and fixture entropy constant and compares all 262 captured responses including raw bodies, status and headers. Five cases cover an absent enhanced binding, migrated/disabled, enabled for another VA with the research data unregistered, failed binding and legacy code rollback with cargo schema retained.
- `node --test tests/cargo.mjs` covers feature gates, exact simulation profile limits, physical and dimensional admission, multi-AWB manifests, partial custody, retained history, identity replay, shared position overlaps, stale substitution, retirement, cancellation, emergency drain and isolation during a deliberately failed write. SQLite's foreign key checks were enabled for enhanced storage.
- A locally bundled Miniflare D1 run applied the migration to a separate fixture database, verified contention, idempotency, a failed constraint and a failure before receipt insert, then exercised disable and rolled back the Worker while preserving enhanced records. The unmodified PAC HTTP adapter called the local Worker before migration, with enhanced traffic enabled, after disable and after rollback. The unmodified phpVMS parser consumed actual v1 fixture output. This exercises the local D1 binding and Worker runtime, not a hosted Cloudflare database.
- Node 22.24.0 was used. Node 22's experimental SQLite notice is expected. Intentional cargo-failure tests can emit the enhanced service diagnostic. Hosted D1, the production plan and contention profile, real fleet dispatch, tracker/OFP workflows and operator consistency still require approved staging.

## Local growth measurements

A synthetic single-process SQLite sample used 1,000 to 10,000 legacy rows and the same number of separate enhanced shipments with four pieces each, one eighth of stock in the queried gateway. Measurements used 50 warm-ups and 400 requests per case. Response sizes are uncompressed. Local elapsed time includes row conversion and JSON serialization. The legacy response cap stays at 500 and the enhanced test uses the default 25 items. This is a comparative read-path measurement, without the latency/CPU of hosted Workers, production traffic, real records or writes.

| Synthetic activity | Upstream v1 waiting p50 / p95 ms | Branch v1 waiting p50 / p95 ms | Branch enhanced p50 / p95 ms | Legacy / enhanced response bytes | Enhanced DB bytes |
|---|---:|---:|---:|---:|---:|
| 1x | 5.413 / 6.579 | 5.359 / 6.499 | 1.222 / 1.727 | 58,890 / 4,060 | 1,044,480 |
| 2x | 10.039 / 12.719 | 9.882 / 11.933 | 1.175 / 1.456 | 117,765 / 4,060 | 1,880,064 |
| 3x | 14.699 / 18.275 | 14.327 / 18.023 | 1.090 / 1.441 | 176,640 / 4,060 | 2,719,744 |
| 5x | 19.864 / 24.096 | 19.226 / 24.127 | 1.075 / 1.456 | 235,515 / 4,060 | 4,407,296 |
| 10x | 19.916 / 24.380 | 19.123 / 23.588 | 1.056 / 1.256 | 235,515 / 4,060 | 8,691,712 |

Legacy waiting used two reads per request, without enhanced DB reads. Enhanced discovery used four reads including identity, settings, grants and the bounded offer lookup. The SQLite plan used the waiting station/destination/id index and a shipment primary-key lookup. Timing variation in this synthetic run is not a speed guarantee. History, receipts, diagnostics, independent enhanced reads/writes and database storage add hosting cost only when used. At larger workloads measure selective denial, write retries and contention, receipts/history growth and list row reads in staging before increasing the cohort. The shared revision intentionally allows retryable conflicts on unrelated enhanced writes. No new process or infrastructure is needed on the PAC VPS or the phpVMS host merely to continue legacy use. [D1 limits and query costs](https://developers.cloudflare.com/d1/platform/limits/)

## Targeted defensive review

The review covered the Worker dispatch, admin and member boundaries, separate migration, mutation fence, restricted discovery, untrusted JSON, evidence scopes, authorization, physical inventory and audit relationships. Independent read-only review found and corrected these issues before submission.

- Legacy-only capabilities requests could have persisted empty changes. A nonempty staff grant is now required, unchanged declarations return a conflict, and successful changes are bounded.
- Enhanced offload could have cleared a loaded allocation after a sibling had recorded flight departure. That path now requires explicit reconciliation.
- A transverse slot could fit its own rotated limits while exceeding the surrounding compartment. Door fit and rotated slot/compartment bounds are independently enforced.
- Case variants of the same marked ULD could be registered as separate physical equipment. Markings now normalize and remain unique globally. Scope-sensitive audit history now filters action kinds and logs grouped deliveries/retenders per underlying shipment.
- A simultaneous same-key retry could fail during planning after the first write had committed. The service checks the receipt again before returning a planning rejection. Newly loaded shipments also recheck current capability grants.
- Diagnostic paging uses the indexed member/code tuple, and only authorized enhanced participants can produce stored member-level diagnostic summaries.

Residual activation risks are native dispatch/local custody evidence quality, actual hosted transaction behavior, cross-ledger physical identity mapping by issuers, and operation retries during increased write contention. No targeted audit can substitute for operator confirmation of physical envelope data. No deployed service or production data was accessed or changed in this work package.
