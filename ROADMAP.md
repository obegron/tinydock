# After v0.2.0

The development branch includes an experimental [Node.js API, local
snapshot aliases and a Testcontainers runner](docs/node-api.md), plus
[encrypted exports, local key rotation and remote transfers](docs/snapshot-encryption.md)
for native snapshots.
The following items are candidates for future releases.

## Privacy and performance

- **Encryption review and storage support.** Seek external review of the
  experimental format. Evaluate remote key rotation, streaming recovery and
  how to avoid exposing retained chunks when exporting shared packs.
- **Incremental capture.** Investigate tracking changed memory during execution
  to avoid scanning the full heap at save time. Compare against a full capture
  for correctness and measure the overhead during normal execution.
- **Lazy RAM restoration.** Investigate whether the emulator can load pages on
  demand while checking integrity before use. Measure first useful response,
  later page faults and peak memory on real workloads.
