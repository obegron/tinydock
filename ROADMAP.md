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
The [guest filters](README.md#guest-gzip-and-gunzip-experimental) let
shell pipelines opt into host zlib over the existing 9p channel.
No new kernel or emulator support is needed.

- Check guest interoperability, early pipe closure and capture safety with
  `node tools/compression-smoke.mjs dist`.
- Compare CPU time, wall time and process peak RSS with
  `node tools/compression-bench.mjs dist --stream`. Omit `--stream`
  to repeat the original whole-file experiment using a private share.
- Use [the PostgreSQL benchmark](tools/compression-postgres.mjs) to include
  database and Docker overhead. Its first three comment lines give the
  setup commands.

The [Docker exec measurements](docs/snapshot-benchmarks.md#docker-exec-and-postgresql-dump-time-2026-12-21)
put most of the dump cost in database work. Profile guest CPU during
PostgreSQL catalog queries before changing the guest transfer path.
For host-side bulk output, compare the forwarded Docker API with a
plain TCP stream in the same direction before attributing cost to the relay.

A global `LD_PRELOAD` shim misses static binaries and Go's internal
compression routines. Only consider a library adapter for a measured
dynamic zlib consumer. Keep the 9p control channel outside containers.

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

#### Streaming PostgreSQL trial, 2026-12-21

`tools/compression-postgres.mjs` ran PostgreSQL 14 Alpine in Docker on
a RAM-backed guest with Bochs v0.5.4 and Node 26.15.1. The fixture has
25,000 rows of repetitive text with a distinct suffix per row. The plain
SQL dump was 3,364,909 bytes. Guest gzip produced 597,513 bytes and
`tdio gzip` produced 595,265 bytes. Compression ratios depend on the data.

The filter comparison used the same dump on stdin. Both decompressors
read the same guest gzip file. Each decoded result matched the original
byte for byte. Times below are medians and ranges over three trials,
including a guest command round trip. Both paths slowed down late in
the run. The cause remains open.

| Filter | Guest, ms | Via Node, ms |
| --- | ---: | ---: |
| gzip | 2,359 (2,244–4,317) | 210 (210–591) |
| gunzip | 1,586 (766–1,604) | 167 (156–884) |

For the complete pipelines the benchmark rotated the order of the three
paths over three rounds. Each backup included `docker exec`, `pg_dump`,
the filter and writing the result to guest tmpfs. Restore included the
filter and piping SQL to `docker exec -i` running `psql`. The uncompressed
control used `cat`. Dropping the table and verifying the restored row
count and ordered payload checksum were outside the timed regions.

| Pipeline | Backup median (range), ms | Restore median (range), ms |
| --- | ---: | ---: |
| Guest gzip | 12,428 (11,486–16,626) | 4,981 (4,602–5,454) |
| Node via 9p | 9,986 (9,595–10,306) | 4,079 (3,841–4,368) |
| Plain | 10,134 (9,619–16,338) | 4,160 (3,630–4,239) |

All nine restores matched. Relative to guest gzip, Node reduced median
backup time by 20% and restore time by 18%. Its medians were within 2%
of the uncompressed control. With three observations and overlapping
ranges, treat the small difference from plain as noise.

#### Streaming file comparison, 2026-12-21

Repeating the Docker CLI prefix experiment with `--stream` removed the
host share and timed one guest command per operation. These are medians
of three runs. CPU time covers the Node process including its workers.

| Input before compression | Filter | Guest wall / CPU, ms | Via Node wall / CPU, ms |
| --- | --- | ---: | ---: |
| 64 KiB | gzip | 115 / 117 | 41 / 42 |
| 64 KiB | gunzip | 53 / 54 | 42 / 44 |
| 4 MiB | gzip | 7,227 / 7,238 | 442 / 455 |
| 4 MiB | gunzip | 1,584 / 1,581 | 230 / 238 |

Peak process RSS reached 321 MiB during the combined run. This includes
the emulated guest and both filter paths, so it cannot isolate the
incremental memory used by zlib.
