# After v0.2.0

These are candidates for future releases. The first two focus on making
disposable environments easier to use from test suites.

## Testing and development

- **Programmatic Node.js API.** Expose save, restore, readiness and shutdown
  with explicit cancellation and cleanup. Test repeated runs in one process.
- **Testcontainers integration.** Start a saved environment, return its Docker
  endpoint and mapped ports, and clean it up when a suite ends.
- **Named snapshots and aliases.** Resolve local names to immutable revisions
  and show the digest before replacing a name.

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
