# After v0.2.0

The development branch includes an experimental [Node.js API, local
snapshot aliases and a Testcontainers runner](docs/node-api.md), plus
[encrypted exports, local key rotation and streaming recovery](docs/snapshot-encryption.md)
for native snapshots.
The following items are candidates for future releases.

## PostgreSQL fixtures and performance

The [Effect experiment and improvement plan](docs/effect-postgres.md)
prioritize the following work.

1. Report setup phases, progress and timeout context. Reproduce the
   PostgreSQL 14 capture without a host Docker seed.
2. Measure restore through the first SQL query, then query latency, lock
   refreshes, clock behavior and resource use under concurrency.
3. Prototype a scoped Node fixture helper for port allocation, application
   readiness and reliable cleanup.
4. Repeat the PostgreSQL comparison with the original test deadlines.
   Try Immich's extension image and migrations after the smaller workload
   is reliable.

## Privacy and performance

- **Encryption review and storage support.** Follow the
  [internal review](docs/snapshot-security-review.md) with external review of the
  experimental format. Evaluate remote key rotation and
  how to avoid exposing retained chunks when exporting shared packs.
- **Incremental capture.** Investigate tracking changed memory during execution
  to avoid scanning the full heap at save time. Compare against a full capture
  for correctness and measure the overhead during normal execution.
- **Lazy RAM restoration.** Investigate whether the emulator can load pages on
  demand while checking integrity before use. Measure first useful response,
  later page faults and peak memory on real workloads.
