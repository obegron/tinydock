# After v0.2.0

The development branch includes an experimental [Node.js API, local
snapshot aliases and a Testcontainers runner](docs/node-api.md), plus
[encrypted exports, local key rotation and streaming recovery](docs/snapshot-encryption.md)
for native snapshots.
The following items are candidates for future releases.

## Bochs and fixture performance

The Bochs-only build and packaged restore checks pass. PostgreSQL 14
can now [initialize without a host Docker seed](docs/effect-postgres.md#1-make-preparation-observable-and-recoverable).
The [9p cache measurements](docs/snapshot-benchmarks.md#reusing-9p-executable-pages-2026-12-20)
cover repeated executable loads, snapshot size and restoring Docker guests.

The [small VM probe](docs/snapshot-benchmarks.md#reclaim-under-guest-memory-pressure-2026-12-20)
confirmed reclaim and reuse of guest executable pages. The [worker profile](docs/snapshot-benchmarks.md#bochs-cpu-profile-during-overlapping-effect-tests-2026-12-20)
identified the main CPU loop and trace linking as the largest individual
sources of WASM samples.

The [256K trace index](docs/snapshot-benchmarks.md#bochs-instruction-dispatch-and-trace-linking-2026-12-20)
reduced misses. The [full Effect comparison](docs/snapshot-benchmarks.md#full-effect-suite-and-isolated-restores-2026-12-20)
used matching jemalloc fixtures and the original deadlines. Both builds
passed 256/256 at concurrency three and 252/256 at five.

1. **Check restore cost across captures.** Measure how much decoded RAM
   each snapshot copies and how long it takes. Compare independent
   captures on the same build to separate fixture variation from the
   cost of a larger index.
2. **Investigate five-way timeouts.** Compare queue locks, UNLISTEN and
   journal migration at three and five concurrent tests. Measure guest
   faults separately to avoid adding work to timed runs.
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

## Node-backed devices

Start with an opt-in virtio-blk prototype for `--disk`. The shipped kernel
already has `CONFIG_VIRTIO_BLK=y`. Today a block request crosses guest NBD,
`tdio`, 9p and the worker's local XHR handler before reaching Node.
The [disk profile](docs/snapshot-benchmarks.md#data-disk-baseline-2026-12-21)
shows that the host file calls take less than 1% of the elapsed time.

1. Add one virtio PCI block queue to tinydock-bochs only when a disk is
   attached. Bound descriptor walks, guest memory spans and total lengths.
   Start with ordered reads, writes and flushes. Return I/O errors to Linux.
2. Pass requests to the worker's synchronous disk backend using the existing
   locked descriptor. Keep paths and host device access out of the guest
   interface. No host mounts, privileged helpers or native addons are needed.
3. Reuse the ext4 format, new-disk check and shutdown logic. Keep NBD as a
   fallback selected before mounting. Test both directions of reopening an
   image across transports, flush ordering, full disks and interrupted writes.
4. Compare the same 64 MiB transfers, small random I/O, Docker image import,
   PostgreSQL commits and clean shutdown. Check that diskless guests and
   snapshots incur no new device work before changing the default.

Consider crypto once a measured workload can use the offload. The current
kernel disables `CONFIG_CRYPTO_DEV_VIRTIO`, and applications doing crypto
entirely in userspace would need a way to submit that work to the device.
