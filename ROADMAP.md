# After v0.2.0

The development branch includes an experimental [Node.js API and native
snapshot aliases](docs/node-api.md). The following items are candidates
for future releases.

## Testing and development

- **Testcontainers integration.** Start a saved environment, return its Docker
  endpoint and mapped ports, and clean it up when a suite ends.
- **Additional alias targets.** Consider cached revisions and packed
  snapshots if the local directory workflow proves useful.

## Privacy and performance

- **Snapshot encryption.** Design authenticated encryption and key management
  for guest memory, including retained chunks from shared packs. Document the
  tradeoffs for sharing and deduplication.
- **Incremental capture.** Investigate tracking changed memory during execution
  to avoid scanning the full heap at save time. Compare against a full capture
  for correctness and measure the overhead during normal execution.
- **Lazy RAM restoration.** Investigate whether the emulator can load pages on
  demand while checking integrity before use. Measure first useful response,
  later page faults and peak memory on real workloads.
