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

[virtio-blk](README.md#disk-drivers) now uses the kernel driver,
one synchronous queue and the worker's locked file descriptor. NBD remains
selectable and is the fallback on older builds. See the [disk measurements](docs/snapshot-benchmarks.md#data-disk-baseline-2026-12-21)
and `tools/disk-switch.mjs` for Docker data and volume checks across drivers.

- Exercise interrupted writes and recovery on disposable images. Inject
  flush failures and verify guest-visible errors and write ordering.
- Stress the queue with fragmented memory, repeated descriptor reuse
  and long transfers. Measure network latency during disk-heavy workloads.

Bochs v0.5.4 advertises SHA instructions that existing guest programs can
use. Keep checking both accelerated and fallback paths with
`tools/sha-correctness.mjs` when changing the emulator.

### Guest compression

Fast pulls already decompress gzip and zstd layers in Node before sending
an uncompressed archive to Docker. Snapshot packs also use host zstd.
Focus on guest jobs such as exporting a compressed backup.

1. Measure the complete path with `node tools/compression-bench.mjs dist`.
   Compare guest gzip with a round trip over a private host share and Node
   zlib, including both copies. Verify the resulting bytes in the guest.
2. If a real workload benefits, prototype an explicit stdin/stdout filter
   through the existing 9p channel. Use bounded chunks, backpressure and
   per-stream limits. Include cancellation, corrupt input and truncated
   streams in the tests. Release host state on exit and refuse capture
   while streams are active. Never accept host paths from the guest.
3. Compare a real backup and restore with the guest tools at similar
   compressed sizes. Measure throughput, CPU, peak memory and small inputs.
   Keep the guest fallback for small jobs. Consider a virtio queue only
   if measurements show the 9p transport limits throughput.

Keep this opt-in. A global `LD_PRELOAD` shim misses static binaries and
Go's internal compression routines. Only consider a library adapter for
a measured dynamic zlib consumer. Containers need an explicit way to
access the filter without exposing the VM's control channel.

#### Compression trial, 2026-12-21

On Bochs v0.5.4 and Node 26.15.1, the median of three runs on the first
64 KiB and 4 MiB of the guest Docker CLI gave these wall times.

| Input size before compression | Operation | Guest BusyBox | Node via share |
| --- | --- | ---: | ---: |
| 64 KiB | gzip | 106 ms | 81 ms |
| 64 KiB | gunzip | 51 ms | 76 ms |
| 4 MiB | gzip | 6,511 ms | 721 ms |
| 4 MiB | gunzip | 1,514 ms | 525 ms |

Both paths request level 6. The 4 MiB gzip outputs were 1,771,724 bytes
in the guest and 1,767,375 bytes on the host. Both decompression paths
read the same BusyBox stream. Every output passed byte comparison outside
the timed region. The host route includes two guest commands, a temporary
RAM-backed share and whole-buffer zlib. Some trials overlapped a separate
Effect test rerun. These results justify testing a streaming filter on a
real backup. They do not predict Docker pull times or the cost of a new
device.
