# After v0.2.0

The development branch includes an experimental [Node.js API, local
snapshot aliases and a Testcontainers runner](docs/node-api.md), plus
[encrypted exports, local key rotation and streaming recovery](docs/snapshot-encryption.md)
for native snapshots.
The following items are candidates for future releases.

## Bochs and fixture performance

The Bochs-only build and packaged restore checks pass. PostgreSQL 14
can now [initialize without a host Docker seed](docs/effect-postgres.md#1-make-preparation-observable-and-recoverable).
The [exec measurements](docs/snapshot-benchmarks.md#docker-exec-on-bochs-v050-2026-12-20)
show the cost of loading the Docker CLI over 9p and starting a process
inside the container.

1. **Reduce executable loading costs.** Compare repeated CLI and API
   calls with the tmpfs experiment. Investigate caching executable pages
   without duplicating whole binaries or affecting agent reads. Check
   memory pressure, snapshot size and cold boot before changing defaults.
2. **Profile the busy VM.** The [Effect runs](docs/snapshot-benchmarks.md#effect-concurrency-on-the-published-bochs-v050-build)
   passed 256/256 at concurrency three and 253/256 at five. Profile the
   overlapping cases at five before changing the emulator. Keep the original
   deadlines and repeat both settings. Check first SQL response, guest clock
   drift, idle CPU and a plain Alpine shell workload for regressions.
3. **Generalize fixture setup.** Prototype a scoped Node helper for dynamic
   ports, readiness and cleanup. Verify it with PostgreSQL and a small HTTP
   service, including cancellation during startup.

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
