# Snapshot deduplication and stability measurements

Linux x64, Ryzen 7 5800H, Node 26.15.0, tinydock 0.1.1 guest distribution.
Snapshots and temporary transfers used memory-backed storage. Some tests
ran concurrently. Times describe this run and include host contention.

## What was measured

Each row compares a group of independent boots of the same workload.

- Three 256 MiB Alpine VMs wrote the same marker file.
- Three 1536 MiB Docker VMs imported BusyBox and launched a sleeper.
- Two 1536 MiB Docker VMs launched PostgreSQL 17.12 Alpine with the same
  seeded table and independent database identities. One capture was
  migrated from format 2, the other saved directly as format 3.

The baseline sums the compressed state and memory files for each group.
The offline benchmark validates their digests, decompresses them and splits
the bytes again. It counts every distinct SHA-256 chunk once per group,
separately for state and RAM. It compresses unique chunks with Zstandard
level 1 and adds 36 bytes per reference for a digest and length. Results
include reuse inside each capture and changes in compression efficiency.
They exclude filesystem allocation, object headers and transport costs.

The fixed variants use the same chunk size for both streams. The hybrid
uses fixed 256 KiB RAM chunks and content-defined boundaries for state.
The rolling variant uses content-defined boundaries for both. A Gear hash
selects cuts between 64 KiB and 1 MiB and resets at each existing 4 MiB RAM
frame. This lets repeated content match even when it moved between boots.

### Estimated storage savings across each group

| Workload | Format 3 | Fixed 4 MiB | Fixed 1 MiB | Fixed 256 KiB | Fixed 64 KiB | Hybrid | Rolling | Rolling size |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Alpine × 3 | 69.47 MiB | 30.41% | 53.48% | 60.78% | 61.90% | 60.33% | 71.15% | 20.04 MiB |
| Docker × 3 | 463.42 MiB | 14.77% | 15.87% | 17.26% | 14.71% | 44.26% | 47.16% | 244.85 MiB |
| PostgreSQL × 2 | 733.02 MiB | 4.30% | 4.42% | 5.64% | 3.08% | 14.26% | 40.21% | 438.30 MiB |

For PostgreSQL the rolling model used 317.49 MiB for the first capture
and 120.81 MiB more for the second. Its serialized state contributed only
1.17 MiB of new compressed data on the second capture. The equivalent
fixed 256 KiB model used 65.30 MiB for that state. Moving boundaries in RAM
accounted for a further 143.53 MiB of savings on the second capture.

The rolling model produced 199 unique chunks for Alpine, 2,902 for Docker
and 5,147 for PostgreSQL. One PostgreSQL reference table alone would take
187,560 bytes, exceeding the current 64 KiB index limit. A promising next
experiment is to group chunks into larger objects with a separately hashed
reference table. Measure cold and warm pulls, capture CPU time, restore
latency, recovery after interruption and reclamation of shared data before
changing the default format. The experiment compresses real bytes but does
not implement a new reader, writer or network protocol.

## Stability of the current format

Each cycle cancelled an in-progress copy, checked that staging was clean,
exported to an OCI layout and raced two imports to one destination. Exactly
one import succeeded, the other reported an existing destination, and
verification reproduced the native revision. A fresh process then restored
the copy and ran a guest command. The source passed verification again
after each series. All 25 cycles passed with these fixtures.

| Guest | Cycles | Median export | Median two imports plus verify | Median restore, command and exit |
| --- | ---: | ---: | ---: | ---: |
| Alpine | 10 | 36 ms | 62 ms | 1.509 s |
| Docker sleeper | 10 | 222 ms | 361 ms | 6.795 s |
| PostgreSQL | 5 | 526 ms | 852 ms | 10.293 s |

Alpine checked the marker and boot ID. Docker checked the sleeper's state,
PID and start time. Both checked that a file created after restore was
absent on the next restore. PostgreSQL queried its seeded row via docker exec.
The timings include process startup and shutdown. An initial Alpine trial
observed different boot IDs on first read across restores when the ID had
never been read before capture. Recording it before capture made all ten
checks stable. Do not rely on a restored VM obtaining a fresh identity.

A separate host psql test ran six pairs of restores on port 35432, five
pairs from the migrated fixture and one from the new fixture. Each pair
committed a change, verified it from another connection, then restored
and confirmed the original row, start time and database system identifier.
All 12 restores passed. First SQL response ranged from 5.637 to 5.856 s
with a median of 5.729 s. These short sequential tests do not establish
long-running reliability, concurrent clone safety or remote throughput.

## Reproduce

Use the same Node build and TINYDOCK_DIST for capture and restore. Keep trusted
disposable captures in a private directory. The benchmark reads format 3
directories in argument order. It rejects duplicate logical IDs and emits
JSON including per-capture incremental bytes and counts for both streams.

```sh
export TINYDOCK_DIST="$HOME/.cache/tinydock/dist/0.1.1"
work=$(mktemp -d)
for i in 1 2 3; do
  node tools/snapshot.mjs save "$work/alpine$i" --exec 'echo fixture >/tmp/marker'
  node tools/snapshot.mjs save "$work/docker$i" --docker --exec 'set -e
    cd /
    tar -cf - bin/busybox lib/ld-musl-x86_64.so.1 | docker import - snapshot-test >/dev/null
    docker run -d --name sleeper snapshot-test /bin/busybox sleep 3600 >/dev/null'
done
node tools/snapshot-benchmark.mjs "$work"/alpine*
node tools/snapshot-benchmark.mjs "$work"/docker*
node tools/snapshot.mjs save "$work/initialized" --exec \
  'echo fixture >/tmp/marker; cat /proc/sys/kernel/random/boot_id >/tmp/boot'
node tools/snapshot-stress.mjs "$work/initialized" \
  'set -e; test ! -f /tmp/change; touch /tmp/change; cmp /tmp/boot /proc/sys/kernel/random/boot_id; cat /tmp/marker /proc/sys/kernel/random/boot_id' 10
node tools/snapshot-stress.mjs "$work/docker1" \
  'set -e; test ! -f /tmp/change; touch /tmp/change; docker inspect -f "{{.State.Running}} {{.State.Pid}} {{.State.StartedAt}}" sleeper' 10
```

For PostgreSQL, prepare two independent [seeded guests](../tools/snapshot-probe.md#postgresql-example)
as pg1 and pg2 under the same work directory. Use a free loopback port.

```sh
node tools/snapshot-benchmark.mjs "$work/pg1" "$work/pg2"
node tools/snapshot-stress.mjs "$work/pg1" \
  'docker exec pg psql -U postgres -Atc "SELECT * FROM snapshot_probe ORDER BY id"' 5
for i in 1 2 3 4 5; do node tools/postgres-probe.mjs "$work/pg1" 35432; done
node tools/postgres-probe.mjs "$work/pg2" 35432
```

## Packed storage prototype

The following experiment exercises actual storage and transfer. The RustFS
probe runs under `tools/`. Local pack creation and direct restore are
opt-in CLI operations. The default cache and format 3 are unchanged. Only run it on **trusted disposable guests from one trust
boundary**. A reused pack can include bytes from the earlier guest that
the later guest does not need, including secrets. Anyone receiving the
pack can read those bytes. Never use this experiment for sharing snapshots
between tenants or for removing secrets.

`lib/snapshot/packs.mjs` applies the rolling splitter above to both streams,
compresses new chunks individually and groups them into files of at most
8 MiB. It can reuse a chunk across state and RAM. A separate digest-pinned
JSON table embeds the original native index and maps each chunk to its pack,
offset and lengths. It publishes the table last. An explicitly selected
base supplies reusable packs. Local hard links keep them alive even after
the base directory is removed. Use a single filesystem with hard-link
support and treat all packs as immutable. Overwriting a shared inode
would damage every reference. There is no remote garbage collector.

The reconstruction benchmark checks pack and chunk hashes, reconstructs the original Zstandard
streams, and passes them through the existing verified transfer coordinator.
Use matching Node and compression builds. If recompression changes the
original bytes, transfer fails before publishing the native destination.
The benchmark compares the manifest, state and memory byte for byte and
boots the reconstructed guest. A warm pull starts with the base packs
available locally. A cold pull starts with none. Both fetch and validate
the pinned table. This trial predated incremental uploads and sent
all referenced packs.

### Reproduce the RustFS comparison

Use the disposable captures above. This needs the same Docker, OpenSSL and
curl prerequisites as the [S3 integration tests](oci-snapshots.md#measurements-and-checks),
plus `cmp` and temporary storage for several copies. Each command provisions
its own local RustFS server, emits JSON measurements, then removes the server
and temporary transfers. The original source directories stay intact.

```sh
bash tools/rustfs-test.sh --packs "$work/alpine1" "$work/alpine2"
bash tools/rustfs-test.sh --packs "$work/pg1" "$work/pg2" --postgres
```

This second experiment used two new Alpine captures, the migrated
PostgreSQL fixture and a new PostgreSQL 17.12 capture. It used the same
host and guest build as the earlier experiment, with RustFS 1.0.7 on
loopback. Figures use decimal MB. Native sizes cover the two compressed
payloads. Packed sizes include JSON reference tables and whole packs.
Both exclude HTTP framing and filesystem overhead.

| Workload | Native pair | Packed pair | Saved | Second native | Cold packed | Warm packed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Alpine | 48.56 MB | 18.52 MB | 61.9% | 24.28 MB | 18.45 MB | 2.28 MB |
| PostgreSQL | 768.45 MB | 416.51 MB | 45.8% | 384.74 MB | 390.59 MB | 112.51 MB |

The PostgreSQL cold pull used 49 objects and transferred 1.5% more data
than native. With the base available, 15 objects were needed and payload
traffic fell 70.8%. Warm reuse still reads and verifies the local shared
packs. The two-snapshot storage totals count linked files only once.

### Timings from the optimized run

| Operation (seconds) | Alpine | PostgreSQL |
| --- | ---: | ---: |
| Pack base | 0.827 | 7.800 |
| Pack second capture | 0.781 | 6.474 |
| Native upload | 0.277 | 1.393 |
| Packed upload | 0.304 | 4.023 |
| Native download | 0.106 | 0.759 |
| Packed download, cold | 0.079 | 1.245 |
| Packed download, warm | 0.031 | 0.566 |
| Reconstruct cold copy | 0.600 | 6.781 |
| Reconstruct warm copy | 0.571 | 6.826 |
| Restore native, run command and exit | 1.581 | 10.023 |
| Restore reconstructed, run command and exit | 1.514 | 9.932 |

The Alpine command printed a marker. Both PostgreSQL restores returned
`1|saved` through an in-guest SQL query. This measures a complete command
including teardown. It differs from time to first host SQL response above.
These are single observations on loopback. Native ran before packed and
the warm transfer followed the cold transfer. Caches and host load can
affect the timings.

The optimized splitter skips bytes that cannot affect the first possible
cut and uses signed 32-bit arithmetic. PostgreSQL base packing fell from
18.248 s to 7.800 s with the same table digest. The warm pull plus native
reconstruction still took 7.392 s versus 0.759 s for native download.
Keep native delivery as the default. The follow-up below tests loading chunks directly into guest memory.

## Direct restore timings

The follow-up used local files on tmpfs with the same host, Node build and
guest distribution. Each workload used the same saved guest for all three
paths. The Alpine measurement includes a guest marker read and process exit.
The PostgreSQL measurement ends at the first successful host SQL response.
Each cell shows the median in seconds. Reconstruction is a separate one-time
measurement, excluded from the restored native copy's boot time.

| Workload | Runs per path | Native | Direct from packs | Reconstructed copy | One-time reconstruction |
| --- | ---: | ---: | ---: | ---: | ---: |
| Alpine | 3 | 1.445 | 1.379 | 1.424 | 0.551 |
| PostgreSQL 17.12 | 4 | 5.707 | 6.023 | 5.674 | 6.720 |

For a PostgreSQL guest available only in packed form, reconstruction plus
the first restore cost about 12.39 s. Direct restore took about 6.02 s and
avoided writing another 384 MB of native files. An existing native copy
remained about 0.32 s faster. The samples are small and other tests ran
on the same machine. The comparison excludes network time and initial
packing. The PostgreSQL fixture used a standalone pack directory.
A separate RustFS test exercised a shared Alpine pack with its original
base directory removed.

The host SQL probe ran twice per path. Each invocation verifies a committed
write from another connection and starts a second guest to verify the saved
row and database identity. To repeat a pair with a trusted packed guest,
use the pack revision and a free host port.

```sh
node tools/postgres-probe.mjs ./pg-packed 35432 "$PACK_DIGEST"
```

## Incremental upload and restore profiling

The S3 integration test now uploads a base Alpine capture and a related
capture to one prefix, repeats the second push, then downloads and checks
the result. In one local run, Garage reused 17,204,224 bytes and uploaded
2,360,838 bytes on the second push. RustFS reused 17,195,644 bytes and
uploaded 2,361,100 bytes. Both repeated pushes sent zero object bodies.
The counters exclude HEAD requests, HTTP headers and TLS traffic. These
are independent captures per provider, so their byte counts can differ.

For the PostgreSQL 17.12 fixture, the V8 CPU profiles showed more time
in hashing during packed decode. It verifies packs, individual chunks and
the assembled RAM and state streams. All checks remain enabled. Sizing
Zstandard output buffers to fit a decoded frame or chunk reduced time
spent joining small buffers. A spare byte lets the decompressor finish
when the output exactly fills a frame. The decoded size limits still apply.

To isolate decoding from guest startup, use a trusted local snapshot with
the same Node and guest distribution. Each invocation allocates a fresh
WASM heap, loads snapshot data and deserializes state without scheduling
guest execution. The probe prints `cpuMs` (process user and system CPU time
during decode, including thread pool work), `partsMs`, `copiedBytes` and `skippedBytes`
alongside the total. See the [decode timing fields](node-api.md#snapshot-timings-and-setup-progress).
Run from a private working directory or choose a private
`--cpu-prof-dir` to store the profiles.

```sh
node --cpu-prof --cpu-prof-dir="$work" tools/snapshot-decode-probe.mjs "$work/pg1"
node --cpu-prof --cpu-prof-dir="$work" tools/snapshot-decode-probe.mjs "$work/packed" "$PACK_DIGEST"
```

### Before and after sizing decompression buffers

Using the migrated PostgreSQL fixture on tmpfs, I compared commit
`a3202ad` with the buffer change on the same host and Node build.
The decode column is the median of three fresh profiled processes.
Host SQL timings are medians of four restores per path and build,
alternating builds in forward and reverse order. All 16 restores passed
the host query, committed write and subsequent snapshot rollback checks.

| Path | Decode before | Decode after | First SQL before | First SQL after |
| --- | ---: | ---: | ---: | ---: |
| Native | 3.786 s | 3.360 s | 5.642 s | 5.204 s |
| Direct packed | 4.146 s | 3.890 s | 5.990 s | 5.725 s |

Both paths improved on this fixture. Native gained more, leaving packed
restore about 0.52 s behind it. The profiles attributed roughly 1.8 s of
packed decode and 1.2 s of native decode to hash updates. These are sample
estimates from a single host. Recheck with representative workloads before
trading away integrity checks or changing the default format.

## Skipping identical RAM writes

A restore compares each decoded RAM frame (native) or chunk (packed) with
the corresponding bytes in the paused WASM heap. If they match, the decoder
skips the write. This lets the OS leave untouched zero pages unallocated.
If even the last byte differs, the decoder writes the entire range.
All compressed and decoded checksums still apply.

The migrated PostgreSQL fixture had 196 entirely zero 4 MiB RAM frames.
The table compares commit `6a6132e` with this change on local tmpfs. For each
path and build, the decode probe ran twice in fresh processes. The values
are arithmetic means. The probe reports peak process RSS as `peakKiB`,
including state, buffers and runtime overhead. It stops before the guest
runs, so this measures decode memory use only.

| Restore path | Decode before | Decode after | Peak RSS before | Peak RSS after |
| --- | ---: | ---: | ---: | ---: |
| Native | 3.244 s | 3.072 s | 2,131 MiB | 1,295 MiB |
| Direct packed | 3.769 s | 3.615 s | 2,094 MiB | 1,298 MiB |

Savings depend on how much of the saved heap matches the initial heap.
A guest that has written to most of its memory may see little benefit.

For the end-to-end check, the host PostgreSQL probe ran in build order
before, after, after, before. Each round exercised native and packed
restores twice each. All 16 restores passed. Each pair verified database
identity, a committed update and insert from a separate connection, and
the original saved data on the second restore.

| Restore path | Median first SQL before | Median first SQL after |
| --- | ---: | ---: |
| Native | 5.188 s | 4.993 s |
| Direct packed | 5.712 s | 5.549 s |

These four samples per build and path describe one fixture on one host.

## Verifying the guest image during native restore

On multicore hosts the state worker hashes the kernel, configuration and
root filesystem while the VM worker restores RAM. The launcher checks
the emulator before loading it. The state worker verifies the guest
image before deserializing state. An image mismatch stops restore
before deserialization or guest execution. Single-CPU hosts check the
image inline. Packed and legacy snapshots retain their earlier checks.

Five pairs per workload alternated which build ran first, comparing
`24b71a6` and the parallel check on Linux x64 with Node 26.15.0 and
rootlessrelay 0.6.3. Each measurement used a new Node process and the
same local native snapshot for both builds. Times run from calling
`restore` until it resolves, including Docker ping for Docker guests.
No application readiness callback or port remapping was requested.
Peak RSS was sampled at that point. All values are medians.

| Guest | Before | Parallel check | Peak RSS before | Peak RSS after |
| --- | ---: | ---: | ---: | ---: |
| Alpine shell, 256 MiB | 747 ms | 557 ms | 336 MiB | 367 MiB |
| Idle Docker, 1536 MiB | 1,695 ms | 1,502 ms | 736 MiB | 711 MiB |
| Docker with PostgreSQL 14, 1536 MiB | 1,890 ms | 1,707 ms | 1,393 MiB | 1,403 MiB |

Small guests now start a state worker too, which can increase peak
memory. The standalone decode probe verifies the image outside its
timer, so use end-to-end restore timings for this comparison.

## HTTP startup on host Docker and in a VM

Run from the checkout after building the guest with `./build.sh`. The
probe uses the local `tinydock-rootfs` image and the guest's own BusyBox.
It needs no registry. The Docker mode creates a disposable container on
the configured Docker daemon, so use a local development daemon.

```sh
export TINYDOCK_DIST="$PWD/dist"
work=$(mktemp -d)
node tools/http-startup.mjs save "$work/http"
node tools/http-startup.mjs docker
node tools/http-startup.mjs restore "$work/http"
```

Each invocation measures one startup in a fresh Node process. Alternate
the last two commands to compare the paths. Both bind a loopback port and
check the first HTTP response body. The timer excludes port selection,
snapshot preparation, container creation and cleanup. `startMs` ends at
return from the Docker CLI or Tinydock restore. `firstResponseMs` ends
after reading the response and includes startup.

Host Docker starts a previously created container, writes a tiny response
script and starts the listener. Tinydock restores a full guest with Docker
and the listener already running, verifies the image and snapshot, syncs
the clock and forwards the port. The comparison measures these two ways
to get a working HTTP endpoint. It does not measure a cold Docker daemon
or application initialization for a larger service.

Five alternating pairs on Linux x64 and Node 26.15.0 gave these medians.
Both images were local. Docker Engine was already running. The five-pair
measurements here and below preceded a shutdown-only change that keeps
the agent alive while disk and sharing helpers exit.

| Startup path | Start returned | First successful HTTP response |
| --- | ---: | ---: |
| Host Docker | 194 ms | 214 ms |
| Tinydock, 1536 MiB guest | 1,471 ms | 1,575 ms |

## Guest command dispatch

The `guest-clock` phase includes sending the first shell command to the
guest and waiting for its reply. The shell agent used to launch several
utilities to process every job. The new `tdio agent` keeps polling in
one process, runs each job in its own shell and posts its output file
directly. The job UUID becomes a comment on line one of the shell script,
so shell diagnostic line numbers can increase by one. The wire protocol
is unchanged. Use each snapshot with the guest image that created it.
Capture again with the rebuilt root filesystem to use the faster agent.

Five alternating pairs per workload compared the guest built from
`e8ccb3c` with the new agent. Both builds used the same Node launcher
and separate local captures. Times are medians in milliseconds. Restore
runs through the return of `restore()`, including explicit port forwarding
for HTTP and PostgreSQL. The clock phase includes network setup for Docker
guests. The last column times an empty shell command after exercising the
guest and clock once more.

| Guest | Clock phase, old → new | Restore, old → new | Empty command, old → new |
| --- | ---: | ---: | ---: |
| Alpine shell | 329 → 132 | 569 → 368 | 123 → 42 |
| Idle Docker | 358 → 207 | 1,503 → 1,349 | 119 → 38 |
| BusyBox HTTP | 374 → 220 | 1,577 → 1,448 | 127 → 35 |
| PostgreSQL 14 | 372 → 206 | 1,779 → 1,697 | 129 → 37 |

In this comparison the first HTTP response arrived in 1,541 ms, down
from 1,674 ms. The PostgreSQL fixture took 2,015 ms to the first successful
`psql` result, up from 1,920 ms. Both measurements include restore.

A follow-up compared two PostgreSQL captures made with the new agent.
One was captured immediately after the final checkpoint and removal of
the temporary forward. The other ran for two more seconds before capture.
Across five alternating pairs, median restore times were 1,627 and
1,619 ms respectively. The first successful `psql` result arrived at
1,967 and 1,732 ms. PgMigrator and StartupParameters passed with both
captures. There was only one capture per condition, so background work
and differences between boots may affect the result. The Effect fixture
builder now includes this pause. The general snapshot API has no delay.

## Block checksums and zero-filled RAM

The 1536 MiB Docker fixture had 351 full zero blocks, or 1,404 MiB.
Hashing all of them in sequence took longer than restoring the useful
data. New native snapshots use [block checksums](oci-snapshots.md#native-format-3).
The decoder compares each compressed frame byte for byte with the local
encoding of a 4 MiB zero block. On a match it reuses the zero block's
digest. It also skips the destination read if the entire range was newly
allocated by WASM memory growth. Previously allocated memory still gets
compared and cleared if needed. Other encodings and partial final frames
take the ordinary decompression path.

Five pairs per workload alternated which build ran first on Linux x64,
Node 26.15.0, with 16 available CPUs. Each trial used a fresh Node process
and a local snapshot. The baseline was `cc7fd12`. Both versions used the
same state and memory files. For the new index we verified the original
streams and independently computed the ordered block checksum and new ID.
The state worker also overlapped guest image verification with state
decompression. Times are medians in milliseconds.

| Guest | Restore before | Restore after | First response before | First response after |
| --- | ---: | ---: | ---: | ---: |
| Alpine shell | 376 | 355 | — | — |
| Idle Docker | 1,348 | 684 | — | — |
| BusyBox HTTP | 1,440 | 891 | 1,535 | 986 |
| PostgreSQL 14 | 1,659 | 1,222 | 1,772 | 1,337 |

Docker restore includes the API ping. HTTP and PostgreSQL restore also
include explicit port forwarding. First response includes restore and
a successful HTTP GET or a fresh authenticated `psql` query. HTTP ranged
from 968 to 1,000 ms. The PostgreSQL fixture had only 206 zero blocks.
Its RAM copy alone took a median 486 ms. These measurements depend on
guest contents, host CPU and filesystem cache.

For idle Docker, block verification alone reduced median restore to 824 ms.
Overlapping state decompression with image verification brought that to
684 ms. Median process CPU through restore went from 3,517 to 2,205 ms
and peak RSS from 721 to 722 MiB across the two builds.

A separate run of the HTTP startup tool used a freshly captured v2 guest
and five alternating pairs with host Docker. Median first response was
986 ms for Tinydock (984–1,001 ms) and 212 ms for a precreated container
on the running host daemon (209–223 ms). A fresh idle Docker capture also
restored in 692 ms. A direct restore from its deduplicated pack passed
the marker check but took 2.84 s to Docker readiness in one CLI run.
The zero-frame shortcut applies to native snapshots only.

### Overlapping native RAM reads and heap writes

Five alternating pairs per guest compared the same local v2 snapshots
against `367f0b5` in fresh Node 26.15.0 processes on the same Linux x64
host. Each run checked the shell marker, HTTP response or authenticated
SQL result. Times are medians in milliseconds.

| Guest | Restore before | Restore after | First response before | First response after |
| --- | ---: | ---: | ---: | ---: |
| Alpine shell | 367 | 373 | — | — |
| Idle Docker | 697 | 704 | — | — |
| BusyBox HTTP | 899 | 909 | 994 | 1,006 |
| PostgreSQL 14 | 1,280 | 1,091 | 1,397 | 1,206 |

The extra worker runs when the stored native RAM blob is at least
128 MiB and Node reports at least four available CPUs. Only PostgreSQL
qualified here (286 MiB). Reading, checking and decompressing frames
overlapped copying RAM into WASM. The worker waits for the VM to accept
each frame before sending another. Restore still requires both the stored
and logical checksums to match.

PostgreSQL decode fell from 821 to 639 ms. Median process CPU through
restore rose from 4,164 to 4,288 ms and peak RSS from 1,384 to 1,417 MiB.
All five PostgreSQL restores improved, with the new times ranging from
1,087 to 1,147 ms. Copying 868 MiB into WASM still took 550 ms at the
median. The three smaller workloads stayed on the inline reader and
showed small increases within the spread of the five runs.

### Allocating fresh WASM pages during the copy

Five alternating pairs per guest compared the Linux split write with
`4836c67` on the same host and local snapshots. Only PostgreSQL met the
128 MiB stored RAM threshold. Times are medians in milliseconds.

| Guest | Restore before | Restore after | First response before | First response after |
| --- | ---: | ---: | ---: | ---: |
| Alpine shell | 367 | 361 | — | — |
| Idle Docker | 692 | 701 | — | — |
| BusyBox HTTP | 902 | 899 | 999 | 996 |
| PostgreSQL 14 | 1,101 | 1,031 | 1,215 | 1,150 |

On the PostgreSQL fixture, `ramCopy` fell from 549 to 430 ms. Waiting
for frames and their checksums took longer as copying sped up, so
the total decode improvement was smaller (646 to 581 ms). Restore
improved in all five pairs and ranged from 1,029 to 1,061 ms after
the change. Median process CPU rose from 4,314 to 4,545 ms while
peak RSS stayed close to 1,419 MiB.

The Linux path uses an asynchronous read from `/dev/zero` to allocate
the second half of a fresh 4 MiB block while copying the first half.
Only full, changed blocks in newly grown WASM memory qualify. The VM
waits for the read to finish before overwriting all of the second half.
We separately read back and hashed the full 1,770,782,720-byte heap
after decode with 16 available CPUs and again with affinity restricted
to four CPUs to exercise the direct copy fallback. Both digests matched.

### Direct guest resume

In three fresh restores of the previous PostgreSQL fixture, a shell
no-op took a median 90 ms, clock sync took 135 ms and clock sync with
network setup took 203 ms. The updated guest agent handles clock sync
in its polling process and launches BusyBox arping directly for the
default Docker network. Ordinary shell jobs keep their own processes.

Five alternating pairs per guest compared launcher `5461f67` with direct
resume on Node 26.15.0. Each pair used the same newly captured snapshot
and guest image in fresh Node processes. The previous launcher ran the
original shell commands. Times are medians in milliseconds.

| Guest | Clock and network before → after | Restore before → after | First response before → after |
| --- | ---: | ---: | ---: |
| Alpine shell | 143 → 62 | 378 → 299 | — |
| BusyBox HTTP | 214 → 127 | 894 → 821 | 995 → 942 |
| PostgreSQL 14 | 221 → 130 | 1,010 → 933 | 1,132 → 1,068 |

All five PostgreSQL restores completed in 919–957 ms including the
Docker ping and explicit port forwarding. Through the first authenticated
`psql` result they took 1,055–1,091 ms. First successful HTTP responses
took 931–969 ms. The PostgreSQL migration and startup-parameter tests
from Effect passed with the separate readiness probe disabled. This was
a targeted check of two tests.

The first PostgreSQL fixture build stalled during the readiness check
after container startup. The successful build allowed 3.5 seconds before
probing and used guest timeouts on Docker logs and `pg_isready`. These
changes affect fixture creation only. A guest with a changed DNS setting
also exercised the agent's refusal and the DHCP fallback. The original
PostgreSQL snapshot restored with its original image and shell commands.

### Docker readiness and explicit port mappings

On the PostgreSQL snapshot, the original forwarding phase took a median
114.5 ms. Fetching the live Docker container list took about 108 ms and
the application rule request to the relay took 2.8 ms. Relay IPC already
reports listener readiness and the guest IP. Docker supplies the current
container IDs, published ports and protocols.

The launcher now starts binding the private Docker API port during guest
clock sync. It waits for the relay to learn the expected IP before sending
a Docker request. With explicit mappings the list request also checks
Docker readiness. Restores without mappings still ping Docker. This moves
the list into `docker-api`, so compare the **sum** of `docker-api` and
`port-forwarding` across versions.

Six runs per variant and guest used all six orderings of three variants
in fresh Node 26.15.0 processes. The snapshots were identical across
variants and no fixture builds ran during the comparison. Times are
medians in milliseconds. First response includes restore and an HTTP GET
or an authenticated `psql` query.

| Guest | Variant | API + forwarding | Restore | First response |
| --- | --- | ---: | ---: | ---: |
| BusyBox HTTP | `19a6950` | 127 | 833.5 | 959 |
| BusyBox HTTP | Earlier bind only | 111 | 815 | 945 |
| BusyBox HTTP | Earlier bind and live list probe | 90.5 | 796.5 | 941 |
| PostgreSQL 14 | `19a6950` | 162 | 944 | 1,080 |
| PostgreSQL 14 | Earlier bind only | 143 | 937.5 | 1,079 |
| PostgreSQL 14 | Earlier bind and live list probe | 119 | 902 | 1,055 |

A separate HTTP capture that requested the container list once before save
reduced the list request time, with little change to first response.
An additional PostgreSQL fixture stalled during container readiness
before that experiment could run. Capture behavior remains unchanged.

### Scheduling restored CPU callbacks and checking PostgreSQL from the host

The Effect fixture now verifies the database through the relay with a
host-side deadline. Two early connection failures were followed by a
successful authenticated query, checkpoint and Docker port check. Preparing
this snapshot took 213 seconds with cached layers. The previous guest-side
readiness command sometimes stalled even with a guest timeout. The cause
of that stall remains unknown.

Five alternating pairs per snapshot compared `60acc63` with immediate
scheduling of fresh zero-delay CPU continuations and packet wakeups.
Saved timers keep their original deadlines. Numbers are medians in ms on
the same Linux x64 host with Node 26.15.0. First response includes restore
and a successful HTTP request or authenticated `psql` query.

| Snapshot | Docker API before → after | Restore before → after | First response before → after |
| --- | ---: | ---: | ---: |
| BusyBox HTTP | 84 → 82 | 800 → 787 | 944 → 933 |
| Original PostgreSQL 14 | 111 → 108 | 905 → 900 | 1,057 → 1,054 |
| Host-checked PostgreSQL 14 | 97 → 94 | 862 → 853 | 1,062 → 1,043 |

The two PostgreSQL captures differ in readiness checks, checkpoint client,
time of capture and whether Docker served a list request before capture.
The list check alone cannot explain the difference. Restore continues to
query Docker for live mappings. Neither capture reached a one-second median
through the first SQL result.

Six alternating pairs of the Effect latency probe on the host-checked
snapshot measured established postgres.js connections. Each variant ran
600 single SELECTs and 120 transactions consisting of BEGIN, SELECT and
COMMIT. Values are pooled latencies in ms with nearest-rank p95.

| Operation | Median before → after | p95 before → after |
| --- | ---: | ---: |
| SELECT | 3.35 → 2.00 | 4.50 → 5.21 |
| Transaction | 8.94 → 5.08 | 12.03 → 8.94 |

A separate three-second saturated run completed 938 → 1,487 queries,
using 2,079 → 2,921 ms of process CPU. Across idle, paced and saturated
three-second samples, the largest absolute guest versus host elapsed-time
difference was 5.5 ms. The Effect migration and startup-parameter tests
passed with the separate readiness probe disabled.

### Sharing compiled WASM across restores in one process

Each restore used to compile the emulator WASM in its own worker. The
parent now verifies the pinned bytes once per process, compiles them
and posts the `WebAssembly.Module` to each restoring worker. Every
worker still instantiates its own memory, tables and globals. A fresh
CLI process compiles as before, so only long-lived hosts such as test
runners benefit.

The larger saving is optimized code. V8 attaches TurboFan output to the
module, so later instances start with the hot emulator functions already
optimized. Tracing compilation over three restores of an Alpine snapshot
in one Node 26.15.1 process showed:

| Restore | Before | After |
| --- | --- | --- |
| First | 25 TurboFan functions, 943 ms | 26 functions, 944 ms |
| Second | 25 functions, 895 ms | 5 functions, 10 ms |
| Third | 25 functions, 907 ms | 4 functions, 2 ms |

Before the change each restore also repeated 151 Liftoff compilations.

Six alternating processes per variant each restored the host-checked
PostgreSQL snapshot five times. Each restore created the same table to
confirm no database state carried over. Times are medians in ms on
Node 26.15.0. Process CPU covers restore through the first query.

| Restore | Restore before → after | First SQL result before → after | CPU before → after |
| --- | ---: | ---: | ---: |
| First in the process | 832 → 827 | 1,061 → 1,055 | 3,991 → 3,999 |
| Second to fifth | 800 → 701 | 1,022 → 835 | 4,023 → 3,332 |

Four restores started together all shared one pending compilation and
each saw only its own table row. A restore from a mismatched WASM file
fails before a worker starts.

The full Effect suite ran four times in the order before, after, after,
before with concurrency two on a snapshot captured with Node 26.15.1.
Each run passed 255 of 256 tests. The 65,536-ID batch exceeded its
60-second deadline as before. Medians of 31 restores per run in ms:

| Variant | Guest clock | Docker API | Ready | Suite |
| --- | ---: | ---: | ---: | ---: |
| Before | 219, 225 | 60, 70 | 1,170, 1,197 | 266.6 s, 271.5 s |
| After | 103, 104 | 40, 39 | 1,143, 1,147 | 268.2 s, 265.8 s |

About a third of fixtures restored while another test kept a VM busy and
took 1.4–1.6 s with either variant. The faster group moved from
945–1,240 ms to mostly 940–1,000 ms. Suite time is dominated by guest
execution and did not change.

### Bochs snapshot checks (2026-12-20)

Node 26.15.1, tinydock-bochs 0.2.0. Delaying WASM compilation by 350 ms
reproduced a lost relay notification on a cold Docker restore. Switching
engines in the same process also exposed reuse of the wrong module. After
retaining the notification and keying the single cached module by the
verified build digest, Bochs → Bochs → JSLinux → Bochs reached Docker API
readiness on all four restores with the same delay. Each engine used its
own Effect PostgreSQL snapshot.

Two pairs of concurrent Bochs restores shared one compilation across all
four VMs. Each created the same PostgreSQL table, inserted a distinct
marker and read back only its own row.

The plain guest integration tests passed against registry:2, RustFS and
Garage, including encrypted transfers, offline packed restores and
corruption checks. These are single runs of the S3 incremental pull test.
The warm pull reuses a local base pack.

| Store | Cold pull bytes | Warm pull bytes | Repeat push bytes |
| --- | ---: | ---: | ---: |
| RustFS | 26,780,778 | 6,985,644 | 0 |
| Garage | 26,497,828 | 6,763,129 | 0 |

### Bochs instruction dispatch (2026-12-20)

The Node 26.15.1 worker profile of the PostgreSQL 14.25 jemalloc snapshot
covered a 4,000-row write and retry over each of the three paths in
`tools/effect-pg/latency.mjs`. WASM accounted for 34,599 of 35,219 samples.
About 22.5% of all samples landed in `BX_CPU_C::cpu_loop`. The symbol build
reordered functions, so the lookup used unique disassembly matches after
removing direct call target numbers. Sample shares include the work of the
loop itself and do not predict the savings from eliminating a call.

The experiment used Clang's `musttail` for instruction dispatch and the
transition to `linkTrace`. The release had 36 `return_call_indirect` sites.
Forcing tail calls within traces produced 1,723. Adding trace linking and a
tail call into the linker produced 1,725. Trace linking remains opt-in.

Build from the tinydock-bochs checkout, then compare with the cached release
from the tinydock checkout using the same local image.

```sh
docker build --build-arg TRACE_LINKING=yes -f tinydock/Dockerfile -o tinydock/out .
cd ../jsdocker
node tools/bochs-cpu.mjs ../tinydock-bochs/tinydock/out
```

#### Check the guest timer before timing the workload

An early trace-linking prototype completed 250 of 256 Effect tests in
244 s. Three of the failures were early queue deliveries. Repeating just
the queue-delay tests reproduced all three failures. The release fixture
passed all four. An idle PostgreSQL clock advanced 15.98 seconds during
3.01 seconds on the host. This invalidated the initial speed comparison.

Both Alpine guests reported `refined-jiffies` as the clock source. The key
difference was the clock event device in
`/sys/devices/system/clockevents/clockevent0/current_device`. Linux had
selected `lapic` on the faster build. A four-second sleep finished in
773 ms. Booting with `noapictimer` kept interrupt routing intact and
selected the host-synchronized `pit` on both builds. A four-second sleep
then took 4,105 ms on the candidate and 4,110 ms on the release.
Existing snapshots retain their original timer selection.

Four alternating pairs of fresh Alpine restores compared Bochs 0.2.0
with the opt-in Docker build. The probe checked the clock device, timed
a guest sleep, verified the arithmetic result and compared decompressed
data with the original input. The medians for the 10,000-iteration awk
loop were 1,205 and 1,009 ms. Gzip on 512 KiB of zeros took 282 and
240 ms. PostgreSQL fixture preparation ran during part of this test.

#### PostgreSQL after the timer fix

Bochs 0.2.0 and the opt-in build from tinydock-bochs `de74397bc` used
separate captures of the same guest image, seed, postgres:14-alpine
image ID and jemalloc. The candidate used a fresh boot with `noapictimer`.
The original release fixture already used a host-paced timer. The new
candidate passed the four isolated delay tests. Over three seconds per
load, the difference between guest and host elapsed time was −10 ms idle,
+8 ms paced and +4 ms saturated. The measurement uncertainties from the
SQL round trips were about 9, 5 and 6 ms respectively.

Each row gives the mean of two observations per build, in release,
candidate, candidate, release order. The `connect` and `bulk 4000 1`
commands in [the fixture guide](../tools/effect-pg/README.md) each started
in a fresh process. Times are milliseconds.

| Measurement | Release | Candidate | Time saved |
| --- | ---: | ---: | ---: |
| Restore | 1,094 | 1,058 | 3.2% |
| Launch through first SQL result | 1,296 | 1,239 | 4.4% |
| Guest loopback write | 3,292 | 2,738 | 16.8% |
| Forwarded write | 3,328 | 2,711 | 18.5% |
| Server-side write | 3,149 | 2,421 | 23.1% |
| Guest loopback retry | 1,584 | 1,350 | 14.8% |
| Forwarded retry | 1,752 | 1,378 | 21.3% |
| Server-side retry | 1,749 | 1,214 | 30.6% |

Each path checked the row count, distinct IDs and contents after both
passes. The samples give stronger evidence for faster execution than for
a change in restore latency.

The corrected candidate ran the full Effect suite in 258.99 s with 247
of 256 tests passing and all 31 VMs closed. Eight tests exceeded five
seconds and the 65,536-ID batch exceeded 60 seconds. All queue delay
assertions passed. The earlier release run took 268.94 s with 250 passing.
These were separate runs and the number of timeouts varied with load.

The isolated `SqlEventJournal` file used the original five-second deadline.
Run it with `TD_PG_CONCURRENCY=2` or `5` and the fixture guide's
`run.sh snapshot SNAPSHOT_DIR SqlEventJournal` command.

| Concurrent tests | Release passed | Candidate passed |
| --- | ---: | ---: |
| 2 | 11/11 | 11/11 |
| 5 | 2/11 | 8/11 |

All failures in these isolated runs were timeouts. Keep trace linking
opt-in while testing sustained clock accuracy, load sensitivity and the
large batch deadline.

### Bochs idle CPU (2026-12-20)

An idle Bochs guest needed slices for its timers, and each one was costly.
The worker ran a halted guest every millisecond. Each slice then stepped
the halted CPU 10 ticks at a time through 10 ms of emulated time.
tinydock-bochs 0.3.0 skips a halted CPU to the next timer event while the
PIT and RTC lag host time. Once they catch up, it returns, and the worker
sleeps for the time `_td_idle_usec()` reports. Input, packets, fetch
completions and agent jobs end the sleep early. Builds without the export
back off from 1 to 5 ms.

The guest kernel uses jiffies, so it keeps a 100 Hz tick while idle.
Counting Bochs timer events on an idle guest found several more frequent
sources: the 8042 keyboard controller every 250 µs, and the PIIX3 USB
controller, the devices handler and the realtime clock check every
millisecond. Release 0.3.0 builds without USB and runs the headless devices
handler every 10 ms. The bochsrc sets `keyboard: serial_delay=10000`.

Skipping to the next event alone broke the guest clock: `sleep 5` took
11–34 s. Bochs's realtime sync advances guest time only up to the next
virtual timer event per check, and the old spin loop supplied many checks.
Pacing emulated time to host time also ran the guest clock at about half
speed. The halted CPU therefore keeps running while the realtime timers lag
host time, and sleeps only once they have caught up.

The measurements used fresh Alpine snapshots and process CPU for the
whole Node process. The table gives two or three runs per configuration.

| Build and worker | Idle CPU during `sleep 5` | `sleep 5` | 100 × `usleep 10000` | `exec true` round trip |
| --- | ---: | ---: | ---: | ---: |
| 0.2.0, 1 ms poll | 36–43% | 5.02–5.05 s | 1.32–1.63 s | 26.5–29.7 ms |
| 0.2.0, 1–5 ms back-off | 23–26% | 4.98–5.03 s | 1.57–1.84 s | 25.5–30.2 ms |
| 0.3.0, sleep until due | 16–19% | 5.05–5.06 s | 1.48–2.07 s | 25.3–33.0 ms |

During a pure 10-second `sleep`, 0.3.0 used 15.7–17.1% of a core. The
worker ran about 310 slices a second, all halted, and spent 13% of the time
inside `_td_run()`. The guest's own accounting over the same window showed
`tdio` as the main user: it polls `/.fscmd` while the agent's long poll is
pending.

`tools/bochs-cpu.mjs` compared 0.2.0 with the 0.3.0 candidate on fresh
boots. Both used the `pit` clock event device. CPU over a 2-second guest
sleep was 498–526 ms on 0.2.0 and 351–411 ms on the candidate. The awk and
gzip timings matched. The real-image smoke test booted Docker in 35.7 s on
0.2.0 and 34.1–37.2 s on 0.3.0.

The PostgreSQL 14 jemalloc fixture was prepared again for the candidate.
Two alternating rounds ran `latency.mjs connect` and `bulk 4000 1`. Times
are milliseconds.

| Measurement | 0.2.0 | 0.3.0 candidate |
| --- | ---: | ---: |
| Restore | 993–1,068 | 917–976 |
| Launch through first SQL result | 1,171–1,257 | 1,063–1,132 |
| Later first queries on fresh connections | 89–112 | 81–97 |
| Guest loopback write | 2,899–3,325 | 3,179–3,312 |
| Forwarded write | 2,904–3,193 | 2,821–2,969 |
| Server-side write | 2,562–2,719 | 2,709–2,866 |

#### Held `/.fscmd` reads (tinydock-bochs 0.4.0)

TinyEMU answers a `/.fscmd` read with nothing while its request is in
flight. `tdio` therefore polled with a back-off capped at 2 ms. On the
jiffies kernel each nap rounds up to the 10 ms tick, so an idle guest woke
about 100 times a second during the agent's long poll. Release 0.4.0
holds the read in the 9p server and answers it when the request completes.
In the guest's own accounting over a 10-second sleep, `tdio` fell from
0.29 s of CPU to none.

| Build | Idle CPU during `sleep 5` | Pure 10 s `sleep` | `exec true` round trip |
| --- | ---: | ---: | ---: |
| 0.3.0 | 18–19% | 15.7–17.1% | 31.5–34.7 ms |
| 0.4.0 candidate | 8–9% | 8.6–8.9% | 25.1–26.2 ms |
| 0.4.0 release | 7–8% | 6.1–6.6% | 25.3–26.1 ms |

Guest sleeps stayed within 50 ms of host time. A guest-side test started
two `/.fscmd` requests to a host server that answered after three seconds.
The first read blocked and then returned status 0 with the body. The
second reader was killed with SIGKILL while held. Its Tflush answered the
held read empty before Rflush, and its late completion was dropped. A
directory walk of `/usr/lib` ran while a read was held, and the agent kept
working. A read held at snapshot capture was answered after restore.

The PostgreSQL jemalloc fixture was prepared again. Preparation took 216 s
instead of 228 s. Two alternating rounds against the 0.3.0 fixture gave
these times in milliseconds.

| Measurement | 0.3.0 | 0.4.0 candidate |
| --- | ---: | ---: |
| Restore | 1,008–1,031 | 987–1,014 |
| Launch through first SQL result | 1,180–1,199 | 1,150–1,185 |
| Guest loopback write | 3,712–3,778 | 2,902–3,100 |
| Forwarded write | 3,275–3,333 | 2,966–3,041 |
| Server-side write | 3,143–3,293 | 2,773–2,786 |

The 0.3.0 writes in this run were slower than in the earlier comparison,
so treat the write difference as load-sensitive. The real-image smoke test
booted Docker in 33.7 s on the candidate and 27.4 s on the release.

#### Guest clock after restore (tinydock-bochs 0.4.1)

On 0.4.0 the full Effect suite failed "never delivers a delayed offer early
at a second boundary": a 1-second delay ended after 508 ms. The clock mode
of `latency.mjs` showed PostgreSQL's clock 175–184 ms ahead after three idle
seconds on 0.4.0, against −8 to +2 ms on 0.2.0. Guest uptime gained
120–133 ms in the first second after restore and then kept time.
A plain Alpine guest kept exact time on both builds.

Logging `_td_realtime_lag_usec()` every 50 ms after restore showed the
realtime timers falling 67, 138 and 214 ms behind host time while the guest
was busy, then catching up at once. Skipping a halted CPU ahead to timer
events had inflated Bochs's estimate of emulated time per real second, so
a busy guest's next realtime check was scheduled too late. Re-syncing the
realtime clock at capture did not help. Pacing emulated time to host time
while halted, with the realtime check polled directly, made Alpine run
2–3% fast. 0.4.1 runs the check at least every millisecond of emulated time.

| Measurement, PostgreSQL fixture | 0.4.0 | 0.4.1 |
| --- | ---: | ---: |
| Guest uptime gain in the first second after restore | 120–133 ms | −7 to +9 ms |
| `latency.mjs clock` idle drift over 3 s | +175 to +184 ms | −8 to −6 ms |
| Paced and saturated drift | −4 to +6 ms | −3 to +3 ms |

On plain Alpine, 0.4.1 delivered 100.0–100.1 timer interrupts per host
second and used 8.3% of a core during a 10-second sleep (0.4.0: 6.1–6.6%).

#### Effect suite on Bochs (2026-12-20)

| Run | Passed | Duration | Failures |
| --- | ---: | ---: | --- |
| 0.4.0, original deadlines | 248/256 | 242 s | seven 5 s timeouts, 60 s batch |
| 0.4.0, long deadlines | 254/256 | 242 s | delayed offer early, lock refresh |
| 0.4.1 candidate, original deadlines | 252/256 | 233 s | three 5 s timeouts, 60 s batch |
| 0.4.1 candidate, long deadlines | 256/256 | 236 s | none |
| 0.4.1 release, original deadlines | 251/256 | 232 s | four 5 s timeouts, 60 s batch |

With long deadlines, the 65,536-ID batch took 64.2 s against its 60 s limit.
The slowest 5-second tests took 6.5–7.2 s while the suite ran them
concurrently. Launch through the first SQL result on the 0.4.1 fixture
took 1,171–1,179 ms: restore 971–982 ms, including 700 ms of decode
that copies 1.09 GB of non-zero heap. Filling free guest memory with zeros
before capture saved only 25 MB of copying, so most of the non-zero heap is
in use or held by the emulator.

#### Where the Bochs 0.4.1 PostgreSQL snapshot spends memory

The 1,052 MiB copied during restore counts whole 4 MiB frames. A scan of
the same decoded heap at 4 KiB granularity gives a different breakdown.

| Region | Approximate MiB in pages containing nonzero bytes |
| --- | ---: |
| Before the guest RAM vector | 20 |
| Guest physical RAM (1,536 MiB capacity) | 723 |
| ROM and alignment after guest RAM | 2 |
| Allocator space following that allocation | 256 |

This is a diagnostic on a single build. Locate the large dlmalloc chunk
using the guest RAM size plus Bochs's 2 MiB BIOS, 128 KiB expansion ROM,
4 KiB extra page and alignment allowance. Round the payload start up to
4 KiB as in `alloc_vector_aligned`. Walking subsequent chunk headers up
to the allocator's top chunk gave about 197 MiB allocated and 65 MiB
free, including a 56 MiB top chunk. The scan cannot attribute those free
bytes to a particular subsystem.

Immediately after restore, Linux reported 525 MiB used (MemTotal minus
MemFree). The Docker tmpfs alone held 286 MiB. Linux can count a page
as free while its bytes remain nonzero. The gap between Linux usage and
copied frames therefore spans guest memory, live emulator allocations,
allocator slack and the frame granularity.

In a decode-only experiment, clearing the free payloads on a disposable
copy and re-encoding reduced copying by 56 MiB and compressed size by
23 MiB. Four alternating samples per version gave median verified decode
times of 675 and 641 ms. No guest executed the modified data. Production
code makes no assumptions about allocator metadata.

#### Parallel native RAM verification

For native V2 snapshots with a stored memory blob of at least 128 MiB
and at least eight available CPUs, two workers hash independent frames.
Restore combines the leaf digests in input order. Up to six frames can
be pending, up from three, at a cost of one additional worker and up to
12 MiB of extra frame buffers. The stored format and checksums are unchanged.

Five pairs alternated which decoder started first on the same 16-thread
Linux host with Node 26.15.1. Each sample ran a fresh process with
`TD_PG_TIMINGS=1 node tools/effect-pg/latency.mjs SNAPSHOT connect`
from the disposable Effect checkout, using the absolute tool path.
Medians for the same 0.4.1 PostgreSQL fixture were:

| Measurement | da14b53 | Two hash workers |
| --- | ---: | ---: |
| Waiting on RAM hashes | 106 ms | 15 ms |
| Waiting on the frame reader | 83 ms | 109 ms |
| Heap copy | 474 ms | 484 ms |
| Total decode | 673 ms | 615 ms |
| Restore including port publication | 949 ms | 901 ms |
| Launch to first SQL result | 1,143 ms | 1,101 ms |

First SQL ranged from 1,130–1,146 ms before and 1,087–1,116 ms after.
The copy and reader now account for most of decode. These timings cover
a single restore at a time and do not measure Effect suite throughput.

#### Bochs agent resume and RAM copy (2026-12-20)

The earlier 0.4.1 PostgreSQL fixture used a local guest image built before
the agent supported direct resume. Rebuilding the guest exposed a second
issue. Only the first poll advertises `resume=1`, and the Bochs adapter
checked the URL of the poll pending at capture. After setup or a poll
timeout, this URL no longer contains the flag. Capture now takes it from
the initial agent handshake. Older snapshots still use their saved flag.
To enable direct resume, capture again with the current rootfs.

On Node 26.15.1 and Linux x64 with 16 available CPUs, five interleaved
runs per variant used the same freshly captured Bochs 0.4.1 snapshot
(PostgreSQL 14.25 Alpine with jemalloc). Each run started a new process
and used the Effect latency tool's `connect` mode. For the shell control
a disposable launcher ignored the saved capability. The direct-only
variant retained the previous decoder and WebSocket initialization.
Values are medians in milliseconds.

| Phase | Shell | Direct only | Direct and optimized restore |
| --- | ---: | ---: | ---: |
| Decode | 623 | 627 | 590 |
| Resume | 32 | 29 | 8 |
| Guest clock and network announcement | 130 | 75 | 76 |
| Restore with published PostgreSQL port | 919 | 860 | 800 |
| Launch to first SQL | 1,081 | 1,048 | 990 |

The worker loads Node's WebSocket implementation during native Docker
decode. The connection still waits for verification. The parallel reader
allows three frames in flight, adding up to 8 MiB of buffering. On Linux
with at least eight available CPUs, the existing large V2 restore path
uses two libuv reads from `/dev/zero` to populate fresh WASM pages while
the VM copies the first third of each frame. It waits for both reads
before overwriting the remaining ranges with snapshot data. Verification still precedes resume.

Ten more consecutive optimized launches had median restore of 798 ms
and median first SQL of 1,007 ms. Across all 15 optimized launches,
median restore was 799 ms and first SQL was 1,005 ms (962–1,103 ms).
Seven reached SQL in under a second. A separate three-second clock probe
per load measured +1.6 ms idle, −2.6 ms paced and +6.4 ms saturated drift.

#### Direct guest ARP and Bochs 0.4.1 trace linking (2026-12-20)

The guest agent now sends one ARP request from eth0 for the default
gateway. It checks the retained IPv4 address and waits up to one second
for the matching reply. In separate Docker and PostgreSQL restores, a
test launcher dropped the first ARP reply or changed its sender IP.
Both cases returned a failed direct probe, retried via the existing shell
path and reached a working Docker API. A subsequent guest command passed.
Older images retain their original agent.

The comparison used Node 26.15.1 on Linux x64 and the same PostgreSQL
14.25 Alpine image, jemalloc and seed. Each column needed its own
capture. Changing either the guest image or the emulator invalidates
the build pin. The third column used tinydock-bochs `92615cc7a` with
`--build-arg TRACE_LINKING=yes`. Each variant ran six times in alternating
order using `latency.mjs connect`. Values are medians in milliseconds.

| Phase | BusyBox, release | Direct ARP, release | Direct ARP, linked |
| --- | ---: | ---: | ---: |
| Decode | 607 | 597 | 592 |
| Guest clock and network | 80 | 52 | 53 |
| Docker API with port listing | 57 | 97 | 54 |
| Restore | 838 | 845 | 795 |
| First connection and query | 217 | 171 | 189 |
| Launch to first SQL | 1,060 | 1,018 | 985 |

The direct probe shortened the network step. On the release build the
Docker API took longer on this capture and total restore was slightly
slower. Differences between captures also affect first connection cost.
Four of six linked launches reached SQL in under a second (954–1,046 ms).
All three clock workloads measured less than 8 ms absolute drift over
three seconds on both direct ARP builds.

A single `latency.mjs bulk 4000 1` run per direct ARP build measured
these durations in milliseconds. Each path checked row count, distinct
IDs and contents after both the write and retry.

| Path | Release write | Linked write | Release retry | Linked retry |
| --- | ---: | ---: | ---: | ---: |
| Guest loopback | 2,816 | 2,215 | 1,393 | 1,100 |
| Forwarded | 2,833 | 2,206 | 1,441 | 1,104 |
| Server-side | 2,642 | 2,071 | 1,270 | 1,032 |

The linked fixture ran the full Effect SQL PostgreSQL suite with its
original deadlines and concurrency. It passed 254/256 in 221.92 s and
closed all 31 VMs. The 65,536-ID batch passed its 60-second deadline.
Two tests exceeded five seconds, the PgConnection UNLISTEN case
(5,747 ms) and concurrent legacy migration in SqlEventJournal (5,686 ms).
The earlier 251/256 release run used a different guest image and launcher,
so the full-suite difference cannot be attributed to trace linking alone.
Trace linking remains opt-in.

Rerunning just PgConnection and SqlEventJournal at concurrency five
reproduced both timeouts (56/58 in 25.65 s). At concurrency two all
58 passed in 29.17 s with the same deadlines. This diagnostic changed
test scheduling only. The default suite settings are unchanged.

#### Linked build stability checks for v0.5.0

The earlier linked candidate passed a disk-backed Docker boot, API ping,
clean shutdown, disk lock check and marker read after a second boot.
Five Alpine cycles passed interrupted transfer, competing publication,
local OCI layout round trip and restore checks. Three rounds of four
concurrent Alpine restores kept private markers separate and reproduced
the SHA-256 of a 512 KiB file after compression and decompression.

Three concurrent PostgreSQL restores (one packed and two native) each
created the same table with a different value. A second connection to
each VM saw its own value. A fourth, fresh restore could create the
table again. This used the linked PostgreSQL capture from the comparison
above.

Four alternating Alpine pairs with `tools/bochs-cpu.mjs` on Node 26.15.1
used the PIT and verified the calculation and decompressed bytes. Median
awk time was 1,025 ms on v0.4.1 and 882 ms linked. Median gzip time was
235 ms and 197 ms respectively. Guest sleeps of two seconds took
2,028–2,036 ms linked. These short workload samples overlapped part of
a local build. They establish functional coverage and approximate timing.

The v0.5.0 release enables trace linking by default. Use
`--build-arg TRACE_LINKING=no` for an unlinked comparison build.
Bochs embeds the compilation time in its WASM binary. The earlier linked
candidate and the release therefore had distinct hashes. Rebuilding the
same source is insufficient to recover the exact binary for an existing
snapshot. Keep the matching archive or build directory.

The packaged v0.5.0 build repeated the disk smoke test, five storage
stress cycles, twelve Alpine restores in groups of four and the packed
and native PostgreSQL isolation check above using fresh snapshots.
The SQL clock probe measured +2.8 ms idle, −2.8 ms paced and +6.2 ms
saturated drift over three seconds per load.

After publication, Tinydock fetched the pinned GitHub archive. All five
installed emulator files matched the extracted release byte for byte.
Five fresh Node processes running `latency.mjs connect` on the new
PostgreSQL fixture gave a median 721 ms to restore and 895 ms to first
SQL (863–916 ms). These are absolute measurements on this capture.
They do not isolate the effect of trace linking from differences in
guest state or host load.

The published build passed 253/256 Effect SQL PostgreSQL tests in
206.18 s with original deadlines, including the 65,536-ID batch. All 31
VMs closed. Lock refresh, UNLISTEN during pin release and concurrent
legacy migration hit their five-second deadlines. Selecting only those
three cases with Vitest's test name filter passed all three with unchanged
deadlines (12.21 s total). The full concurrent suite still has timeouts.

#### Effect concurrency on the published Bochs v0.5.0 build

The three files containing the original five-second timeouts were
`Persistence`, `PgConnection` and `SqlEventJournal`. On the same PostgreSQL
snapshot and Node 26.15.1 host, two runs at the default concurrency of
five passed 98/101 in 73.20 s and 97/101 in 74.32 s. One run at three
passed 101/101 in 72.42 s. Test deadlines stayed unchanged.

| Case | Alone | With five concurrent tests | With three concurrent tests |
| --- | ---: | ---: | ---: |
| Queue lock refresh | 2.46–2.62 s | 5.23–6.52 s | 2.96 s |
| UNLISTEN during pin release | 2.19–2.33 s | 5.01–5.65 s | 2.28 s |
| Concurrent migration | 1.48–1.60 s | 5.11–5.58 s | 3.16 s |

These are reported test durations, including cancellation after timeout.
The [fixture guide](../tools/effect-pg/README.md#concurrency-diagnostics)
shows how to measure overlap. At five, each of these tests overlapped
other cases for its entire duration. Successful restore activity overlapped
at most 25 ms per case, including restores of other VMs.

A disposable diagnostic fixture sampled VM worker CPU every 250 ms and
counted connections to each forwarded port. It timed client connection
start through PostgreSQL's first ReadyForQuery and later request cycles
using frontend writes and ReadyForQuery responses. Counts and medians
cover **all clients of a VM** during a case, including competing tests.
A cycle can include multiple statements or server-side waits. No SQL or
passwords were logged by the probe.

For example, the UNLISTEN case opens ten sequential connections. In one
isolated run, median setup took 152 ms and later cycles took 4.5 ms.
With five tests active, 29 connections reached ReadyForQuery during that
case. The medians rose to 387 and 30 ms, and the VM worker consumed
5,000 ms of CPU in a 5,002 ms sample window. At three, 11 connections
completed setup, the medians fell to 147 and 4 ms and the case passed.
In the busy VM during the migration timeout, the worker used 5,502 ms
of CPU in 5,503 ms. These observations point to contention for one
emulated CPU. They do not measure the cost of individual PostgreSQL
functions or establish an optimal concurrency limit on other machines.

Forcing eager optimizing compilation in the Vitest fork with
`--no-liftoff --no-wasm-lazy-compilation` increased median worker start
from 56 to 443 ms across three restores. PgConnection and SqlEventJournal
still timed out in the same two cases (56/58). The launcher retains
Node's normal WASM compiler settings.

The full suite with `TD_PG_CONCURRENCY=3 TD_PG_TIMINGS=1` and the normal
fixture (no socket or CPU probe) passed **256/256 in 204.82 s**. The
reporter confirmed three overlapping tests at peak and 31 starts and
stops. Lock refresh took 3.02 s, UNLISTEN 2.20 s, migration 3.01 s and
the large batch 50.07 s. The previous default run passed 253/256 in
206.18 s. These single runs show similar elapsed time. The concurrency
limit is an explicit benchmark setting and the original five-way case
remains open.

#### Docker exec on Bochs v0.5.0 (2026-12-20)

The [exec probe](../tools/effect-pg/exec.mjs) used Node 26.15.1 and three
fresh restores of the same PostgreSQL 14 Alpine fixture per configuration.
The second configuration copied the guest Docker CLI and runc to tmpfs and
bind-mounted the copies over the original executables after each restore.
The host timed completed requests. The Docker API probe created an attached
exec, read the start response through EOF and verified the exit code. The
two exec paths swapped order on the second restore.

| Operation, median ms | Normal guest | Guest with tmpfs copies |
| --- | ---: | ---: |
| Copy and mount both binaries | — | 1,266 |
| Guest shell true | 67 | 55 |
| Guest docker --version | 1,164 | 435 |
| Guest docker inspect | 1,205 | 501 |
| Host Docker API container inspect | 20 | 18 |
| Guest docker exec pg true | 3,054 | 2,067 |
| Host Docker API exec (create + start + inspect) | 1,760 | 1,275 |
| Guest docker exec pg pg_isready over TCP | 3,426 | 2,150 |
| Host pg_isready over the forwarded port | 71 | 76 |

The host readiness check ran first. The guest probe ran after the exec
tests. Both target a database already running at capture. Container
inspection shows liveness only. Use a real application query to confirm
readiness during initialization.

In a separate guest BusyBox time -v sample, two consecutive docker exec
calls incurred 3,166 and 3,182 major faults in the CLI on the 9p root.
After copying just the CLI to tmpfs, both reported zero. These counters
describe the guest process and exclude dockerd and its runtime processes.
They do not measure physical disk I/O on the host.

Copying both binaries used 41,292 KiB of guest tmpfs. The copy cost exceeds
the median saving on a single CLI exec. For repeated commands it can pay
off, but it also hides subsequent updates to those files. Mounts are
confined to the disposable benchmark VM. Keep normal boots unchanged.
The two configurations ran in separate batches, with other setup work
running on the host. Treat the numbers as a guide to where time goes.

#### Reusing 9p executable pages (2026-12-20)

Linux 6.19.3 accepts a numeric cache mask for 9p. Setting `cache=2`
on the guest root enables `CACHE_META`. Keeping the inode between
executions lets Linux reuse the pages it faulted in for the executable.
The mount still uses direct read and write requests with Bochs's zero
qid versions. This setting covers the whole 9p root, including libraries.
It doesn't change the mount options of the Docker data disk or the FUSE
host share.

One pair of disposable Alpine boots with the same original rootfs and
kernel isolated the mount option. BusyBox `time -v docker --version`
measured 1.13, 1.01 and 1.03 seconds with the old settings and 1.56, 0.39
and 0.39 seconds with metadata caching. The first cold invocation can be
slower. With the rebuilt guest, dropping caches inside a disposable
restored VM changed the following measurements.

| Guest measurement | Warm | After dropping caches | Next invocation |
| --- | ---: | ---: | ---: |
| Cached memory before invocation, KiB | 13,140 | 812 | 12,688 |
| Major faults | 7 | 2,943 | 14 |
| Docker version, ms | 440 | 1,500 | 400 |

The guest can reclaim these pages. No tmpfs copies or bind mounts are
needed. The emulator creates fresh response files outside the guest
kernel, so Linux can retain a previous inode for a reused name. In the
initial experiment, consecutive `tdio get clock` calls returned identical
timestamps. The updated guest unlinks scratch responses through Linux
while holding the open file and uses rename for named destinations.
Rebuild the rootfs and configuration together. Keep the old image for
existing snapshots that pin it.

The disk smoke test reads a random payload from a host share, writes it
to the guest data disk, reboots and returns it through the share for
byte comparison. It also checks repeated clock requests and rewriting
an executable in place. The packaged restore test covers native, encrypted
and packed snapshot round trips.

Two independent cold PostgreSQL 14.25 fixtures used the same container
image, guest package versions, Node 26.15.1 and Bochs v0.5.0. Setup took
197 s originally and 198 s with the new image. The compressed native
memory files were 369.3 and 367.5 MB respectively. One capture each
doesn't establish a size or cold boot improvement.

Each pair ran `latency.mjs SNAPSHOT connect` and `exec.mjs SNAPSHOT 1`
in separate processes for each image. The original ran first in pairs
one and three. The second pair reversed the order. The CLI exec always
preceded the API exec within a restore. Neither image used tmpfs copies.

| Median across three runs, ms | Original | 9p metadata cache |
| --- | ---: | ---: |
| Restore in connect probe | 791 | 793 |
| Restore through first SQL result | 998 | 1,005 |
| Guest docker --version | 1,289 | 524 |
| Guest docker inspect | 1,318 | 544 |
| Guest docker exec pg true | 3,051 | 1,925 |
| Guest docker exec pg pg_isready | 3,310 | 2,084 |
| Host Docker API exec | 1,619 | 1,289 |

The guest CLI exec improved consistently across the three pairs. Host
API exec varied more, including one cached run of 2,272 ms. The SQL
probe uses the forwarded port and doesn't invoke the guest Docker CLI.

#### Reclaim under guest memory pressure (2026-12-20)

Run `node tools/bochs-cache.mjs` with the rebuilt 9p guest image. Set
`TINYDOCK_DIST` to choose another image. The probe creates a temporary 256 MiB
Alpine VM without a Docker daemon, warms the Docker CLI, saves and restores,
then fills a separate guest tmpfs. The last allocation depends on available
guest memory. It releases both allocations before launching the CLI again.
Command times include the agent round trip. File cache is the guest's
`Cached` minus `Shmem`, sampled before each command.

Two runs on Bochs v0.5.0 with Node 26.15.1 gave these ranges.

| Stage | Available KiB | File cache KiB | Major faults | Docker version ms |
| --- | ---: | ---: | ---: | ---: |
| Warm restore | 222,600–222,608 | 13,088–13,092 | 11–15 | 518–559 |
| 200 MiB in tmpfs | 21,944–22,316 | 13,172–13,192 | 11–16 | 500–504 |
| Peak pressure | 8,156–10,092 | 9,256–10,192 | — | — |
| After release | 226,972–227,200 | 9,260–10,192 | 743–819 | 699–756 |
| Repeat | 219,356–219,492 | 12,552–13,164 | 8–12 | 483–499 |

Linux reclaimed 771 and 1,035 file pages without an OOM kill. The first
command after release faulted pages back in. The next one reused them.
The reclaim count covers all guest files. This probe measures guest memory
reuse and doesn't establish a reduction in host RSS or WASM heap size.

#### Bochs CPU profile during overlapping Effect tests (2026-12-20)

The [profile procedure](../tools/effect-pg/README.md#guest-faults-and-wasm-samples)
used the v0.5.0 source, Emscripten 4.0.10, Node 26.15.1 and a fresh cold
PostgreSQL 14.25 musl fixture. Adding a symbol map changed the function
order. The probe rejected a release profile against this build. A second
capture used the exact symbol build for both preparation and restoration.

With five tests active at peak, PgConnection and SqlEventJournal gave
26,845 WASM self samples under Bochs scheduler ticks across all workers.
The table includes the five busiest functions and page invalidation.

| Function | Samples | Share |
| --- | ---: | ---: |
| CPU loop | 3,487 | 12.99% |
| Trace linking | 2,617 | 9.75% |
| 64-bit load (MOV_GqEqM) | 1,827 | 6.81% |
| 64-bit store (MOV_EqGqM) | 1,127 | 4.20% |
| fetchDecode64 | 888 | 3.31% |
| TLB_invlpg | 437 | 1.63% |

The profiled run passed 48/58 with ten five-second timeouts. These shares
describe work completed before cancellation and exclude JavaScript and
restore outside the scheduler. They include inlined routines. The CPU
loop and trace linking together account for 22.74% of these samples.
That percentage cannot predict a speedup. Before changing dispatch,
count attempted links, hits, misses and exits for events or timer checks.
Keep the guest clock and invalidation behavior covered by regression tests.

#### PostgreSQL allocator and journal timeouts (2026-12-20)

The earlier 256/256 concurrency-three result used a seeded jemalloc
fixture. The latest cold fixture used the Alpine image's musl allocator.
A preliminary run of SqlEventJournal at concurrency three passed 11/11
on the seeded fixture and 8/11 on each of two cold musl fixtures, one
with 9p metadata caching and one without. Those runs overlapped other
setup work and changed more than one variable.

For a closer comparison, both fixtures below used cold initialization,
the 9p metadata cache, Bochs v0.5.0, Node 26.15.1 and the same base
PostgreSQL 14.25 Alpine image. The jemalloc variant installed the package
in a derived container image and verified it in a running backend.
Two pairs ran in opposite order at concurrency three with
`TD_PG_FAULTS=1 TD_PG_LONG_TIMEOUTS=1`. Every run completed all 11
SqlEventJournal cases. Faults are summed over the two VMs per run.

| Run order | Allocator | Guest page faults | Major faults | File duration |
| --- | --- | ---: | ---: | ---: |
| 1 | jemalloc | 14,493 | 0 | 11.26 s |
| 2 | musl | 52,875 | 0 | 18.03 s |
| 3 | musl | 51,996 | 0 | 17.66 s |
| 4 | jemalloc | 15,463 | 0 | 12.24 s |

The difference is in minor faults. The 9p executable cache addresses a
different cost. Both VMs also run the guest kernel, Docker and the agent.
These counters cannot attribute all the faults to a specific allocator
function. Keep the upstream image as the default for Docker comparisons
and record the allocator with every fixture.

Separate runs of PgConnection and SqlEventJournal used the original
deadlines with the fault probe and profiler disabled. Each row represents
one run on the published Bochs build with the same cold fixtures.

| Allocator | Concurrency | Passed | Elapsed |
| --- | ---: | ---: | ---: |
| jemalloc | 3 | 58/58 | 26.83 s |
| jemalloc | 5 | 56/58 | 26.64 s |
| musl | 5 | 48/58 | 31.32 s |
| musl | 3 | 55/58 | 33.92 s |

All failures were five-second timeouts. With jemalloc at five, UNLISTEN
took 5.01 s and concurrent migration took 5.61 s including cancellation.
The three-way result applies to this subset. The full suite was not rerun.

## Bochs instruction dispatch and trace linking (2026-12-20)

Bochs keeps an index of decoded traces keyed by physical address and
fetch mode. With 65,536 entries, code addresses 64 KiB apart can compete
for the same slot. The Bochs candidate (`tinydock-bochs` commit `eed442d83`)
uses 262,144 entries in WASM. This costs 4.5 MiB per virtual CPU. The
decoded instruction pool, invalidation, timer and chain depth checks
are unchanged. Each build requires its own snapshot.

### Where chains end

[Trace counters](../tools/effect-pg/README.md#counting-bochs-trace-links)
on the v0.5.0 source measured two Effect files, PgConnection and
SqlEventJournal. Both runs completed 58/58 with extended deadlines
and five concurrent tests. Each restored a 1536 MiB guest with seeded
PostgreSQL 14.25 on Alpine using jemalloc, on Node 26.15.1.

| Sampled counter | 64K entries | 256K entries |
| --- | ---: | ---: |
| CPU-loop dispatches | 53,471,345 | 55,700,073 |
| CPU-loop misses per dispatch | 6.55% | 2.29% |
| Link attempts | 143,115,403 | 150,596,966 |
| Direct hits per attempt | 89.60% | 90.93% |
| Lookup misses per attempt | 1.61% | 0.52% |
| Event, depth or timer exits per attempt | 0.12% | 0.11% |

Most remaining links found an existing trace after lookup. A link miss
can also contribute to CPU-loop misses. The two rates have different
denominators and overlap. Sampling excludes work before the first agent
job and can miss the final partial 250 ms of each worker.

### Timing with counters disabled

Four alternating pairs on Alpine (v0.5.0) gave median awk times of
850 → 840 ms and gzip times of 194 → 188 ms. A two-second sleep took
2024–2044 ms with 130–208 ms of CPU across both builds. Inlining the
cached branch target and changing the chain budget each gave mixed
results, so both experiments were dropped.

The same two Effect files ran with the original deadlines. Each cell
shows elapsed seconds and passing tests out of 58. The v0.5.0 pairs
reversed order on the second run. Some preparation work overlapped
those runs. The v0.5.1 comparison used freshly captured fixtures from
the same seed with the same PostgreSQL image and allocator.

| Source | Concurrency | 64K entries | 256K entries |
| --- | ---: | --- | --- |
| v0.5.0 | 5 | 24.92 (56), 28.82 (55) | 22.32 (56), 23.47 (56) |
| v0.5.0 | 3 | 26.57 (58), 29.61 (56) | 23.74 (58), 23.87 (58) |
| v0.5.1 | 5 | 24.05 (56) | 23.53 (56) |
| v0.5.1 | 3 | 24.98 (58) | 23.20 (58) |

At five on v0.5.1, both builds timed out waiting for UNLISTEN at pin
release and migrating a legacy database on concurrent opens. At three,
both finished all tests. These are small samples and cancellation affects
elapsed time. The larger index reduced misses substantially, but the
wall-clock gain varied. Full-suite results follow below.

The first restore to application readiness in each v0.5.1 run took
884 and 944 ms on the release versus 980 and 949 ms on the candidate
(five and three respectively). Two later restores overlapped in each
run. The compressed memory files were 360.9 and 363.9 MB respectively
for the release and candidate, with one capture each.

### Clock and sustained queries on v0.5.1

Two clock probes per build ran in candidate, release, release, candidate
order. Each probe measured about three seconds per load level.

| Measurement | 64K entries | 256K entries |
| --- | ---: | ---: |
| Idle CPU time (ms) | 259, 271 | 218, 258 |
| Saturated queries completed | 1306, 1273 | 1432, 1425 |
| Largest absolute drift across idle, paced and saturated (ms) | 6.94 | 7.75 |

Mean saturated query count rose by 10.8%. Clock measurement uncertainty
ranged from 2.8 to 7.2 ms, so the small drift differences are inconclusive.

## Full Effect suite and isolated restores (2026-12-20)

Tinydock `e96129d`, Node 26.15.1, Vitest 5.1.2 and Effect `ae6ddf87a1`.
Both Bochs builds include the v0.5.1 randomness fix. The candidate is
`eed442d83` with diagnostics disabled. Each build restored its own local
1536 MiB snapshot from the same PostgreSQL 14.25 Alpine seed with jemalloc
and the same guest image. See the [Effect setup](../tools/effect-pg/README.md).

### Full suite with original deadlines

We ran all ten PostgreSQL files sequentially with one Vitest worker,
`TD_PG_TIMINGS=1` and the indicated `TD_PG_CONCURRENCY`. Each row is one
run, in order. Vitest can reorder files between runs. The reporter
confirmed the requested peak test overlap. Each run restored 31 VMs.
Ready is the median through successful `pg_isready`, including overlapping
restores. Peak RSS is the largest individual process high-water mark
reported by Linux `wait4` across the run.

| Bochs | Concurrency | Passed | Vitest | 65,536-ID batch | Ready | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.5.1 | 5 | 252/256 | 229.36 s | 51.56 s | 1506 ms | 6.05 GiB |
| 256K | 5 | 252/256 | 215.05 s | 49.06 s | 1509 ms | 6.12 GiB |
| 256K | 3 | 256/256 | 221.10 s | 51.99 s | 1203 ms | 3.84 GiB |
| v0.5.1 | 3 | 256/256 | 242.85 s | 58.73 s | 1108 ms | 3.77 GiB |

At five, both builds exceeded five seconds on queue lock refresh,
UNLISTEN at pin release and concurrent journal migration. The fourth
timeout affected concurrent projection updates on v0.5.1 and malformed
JSON handling on the candidate. At three, both builds passed all tests.
The candidate took 6.2% less time at five and 9.0% less at three. The
60-second batch passed in every run. Compare timings cautiously given
the different file orders and run-to-run variation.

Use three concurrent tests on this machine for the full suite. On the
candidate, that cost six seconds versus five concurrent tests, eliminated
four timeouts and lowered peak RSS by 2.3 GiB. Keep five as a separate
stress test. These measurements leave Effect's defaults unchanged.

### Isolated restore and first SQL result

We ran the [connect probe](../tools/effect-pg/README.md#postgresql-latency-and-relay-settings)
in fresh Node processes with phase timings enabled, one VM at a time.
After one warmup per build we measured 12 pairs, alternating which build
went first. Restore ends after port forwarding. First result includes
restore, authentication and the first verified SELECT without a preceding
readiness probe. Each process opened five connections before exit.
File caches were warm. RSS covers the process lifetime.

| Median | v0.5.1 | 256K | Median paired change |
| --- | ---: | ---: | ---: |
| Restore | 913.5 ms | 933.9 ms | +10.0 ms |
| Memory decode | 685 ms | 694 ms | +4 ms |
| First connection and query | 194.9 ms | 172.6 ms | −19.4 ms |
| Restore through first SQL result | 1109.5 ms | 1086.3 ms | −9.1 ms |
| Peak process RSS | 1297.8 MiB | 1303.0 MiB | +8.7 MiB |

The last column takes the median of candidate minus release within each
pair. Medians of separate columns need not add up. The candidate restored
faster in 6/12 pairs, connected and queried faster in 10/12 and reached
the first result sooner in 7/12. The data show no consistent restore
winner. The release fixture copied 1052 MiB of RAM and the candidate
1060 MiB. Each build used one capture, so the 8 MiB difference also
reflects guest state at capture.

## Bochs v0.5.2 release check and RAM copy overlap (2026-12-20)

The [release](https://github.com/obegron/tinydock-bochs/releases/tag/v0.5.2)
uses the same source as the 256K candidate above. Bochs embeds the build
time in the WASM binary. The clean release rebuild changed the file hash,
so the full-suite timings above apply to the pre-release binary. Tinydock
`e65f5d3` pins the published archive. Its downloaded files matched the
smoke-tested package. We captured a new PostgreSQL fixture from the same
seed, keeping the guest image and jemalloc settings unchanged.

### Decode experiments

We compared verified local restores with `tools/snapshot-decode-probe.mjs`
in fresh processes. Eight rounds reversed the order on alternate rounds.
The experiments started copying the next 4 MiB frame while waiting for
the previous frame's Linux page allocation to finish. Each asynchronous
read from `/dev/zero` populated a separate region of fresh WASM memory.
Times are medians in milliseconds.

| Strategy | Decode | Copy phase | Frame wait | Process CPU |
| --- | ---: | ---: | ---: | ---: |
| Existing, two reads | 570.5 | 440.8 | 102.3 | 3127 |
| Overlap, two reads | 568.5 | 396.3 | 144.3 | 3150 |
| Overlap, one read | 596.0 | 499.1 | 73.9 | 3061 |

The two-read experiment shifted time from copying to waiting for frames.
Its 2 ms difference was smaller than run-to-run variation. Neither change
shipped. A separate scan counted 1015.4 MiB of nonzero 4 KiB pages versus
1068 MiB of nonzero 4 MiB blocks, before comparing initialized heap bytes.
Finer skipping alone could avoid at most about 53 MiB on this fixture.

### Published build with PostgreSQL

After the initial smoke query and decode experiments, we ran 12 consecutive
`latency.mjs connect` probes with phase timings and the default downloaded
emulator. Each used a fresh Node process, the same local snapshot and warm
host file caches. Timing starts at the restore call. All 12 first verified
SQL results arrived in under one second.

| Stage | Median | Range |
| --- | ---: | ---: |
| Memory decode | 584 ms | 572–599 ms |
| Restore through forwarding | 798 ms | 780–806 ms |
| First connection and query | 142 ms | 138–160 ms |
| Restore through first SQL result | 943 ms | 925–956 ms |

This series used a fresh capture at a different time from the paired
comparison. It measures the published build on this host. It cannot
isolate the effect of the larger index or predict cold file-cache times.

## Compressed input lifetime and fresh RAM writes (2026-12-20)

The native reader now releases each dedicated compressed input buffer
when Zstd finishes with it. The stored checksum already includes those
bytes. On the existing Linux parallel copy path, each full 4 MiB frame
now starts with a 1 MiB VM write and two 1.5 MiB reads from `/dev/zero`.
The VM still waits for both reads and overwrites their entire ranges
from the verified stream before resuming the guest.

In ten rounds, reusing a fixed ring of compressed input buffers saved
about 70 MiB of peak RSS per pair but reached the first query later
in seven rounds. Releasing inputs immediately with the previous write
split saved about 62 MiB per pair and also reached SQL later in seven
rounds. We tested the combined change separately.

The comparison used the same PostgreSQL fixture and published Bochs
v0.5.2 as the release check, Node 26.15.1 and the `connect` probe. Each
pair ran in fresh processes with warm file caches and reversed the order
on alternate pairs. The first 12 pairs tested the prototype. Eight more
compared the final code with Tinydock `94b9fbc`. Phase timings were on.

| Median across 20 pairs | Previous | Combined | Median paired change |
| --- | ---: | ---: | ---: |
| Peak process RSS | 1309.5 MiB | 1251.3 MiB | −60.2 MiB |
| Process CPU | 5.18 s | 5.06 s | −0.10 s |
| Decode | 603.5 ms | 595.0 ms | −4.0 ms |
| Restore | 820.4 ms | 809.4 ms | −5.2 ms |
| Restore through first SQL | 971.9 ms | 963.4 ms | −1.8 ms |

Peak RSS fell in 20/20 pairs and CPU time fell in 16/20. First SQL was
faster in 8/12 prototype pairs and 2/8 final pairs. The final eight had
a median paired increase of 9.3 ms through first SQL. The consistent
benefit was lower memory use. There was no clear latency improvement.

The [decode probe](../tools/snapshot-decode-probe.mjs) now reports process
user and system CPU time and minor and major page faults during decode.
Use `--verify-heap` to read back the destination after recording timings.
The probe compares its digest with the manifest separately from the
normal checks on the input streams.

```sh
node tools/snapshot-decode-probe.mjs --verify-heap "$work/pg1"
node tools/snapshot-decode-probe.mjs --verify-heap "$work/packed" "$PACK_DIGEST"
```

The 2,018,836,480-byte PostgreSQL heap passed on 16 CPUs and with affinity
limited to four CPUs to exercise the direct copy path. A separate packed
shell fixture also passed. The two Effect files PgConnection and
SqlEventJournal passed 58/58 with three concurrent tests in 23.45 s.

## Clearing free emulator memory at capture (2026-12-20)

Bochs `f7167bcb3` exposes the allocator's free-region visitor. With
the CPU paused, Tinydock asks it to zero the unused payloads before
encoding the snapshot. dlmalloc excludes live allocations and allocator
bookkeeping. Guest physical memory is a live allocation, even for pages
Linux considers free. Clearing free emulator regions cannot remove all
secrets, so treat snapshots as sensitive. Builds without the export,
including the pinned v0.5.2 release, keep the previous capture behavior.

Two uncached builds produced identical files. We captured a seeded
PostgreSQL 14 Alpine guest with jemalloc and 1536 MiB of guest RAM
twice at the same pause point in a diagnostic launcher. The first
encode preceded the call to `_td_clear_free()` and the second followed
it without resuming the guest. The hook visited 65,804,872 bytes in
6.5 ms, including space that was already zero. The compressed memory
blob shrank from 361,518,734 to 338,799,252 bytes. Neither snapshot
needed a new format. Full heap readback matched the corresponding
manifest for each capture.

Ten pairs of [connect probes](../tools/effect-pg/README.md#postgresql-latency-and-relay-settings)
used Node 26.15.1, the same decoder, fresh processes, warm file caches
and alternating order. Times below are medians. The paired column
takes the median of the individual differences.

| Measurement | Original | Cleared | Paired change |
| --- | ---: | ---: | ---: |
| Copied RAM | 1060 MiB | 1000 MiB | −60 MiB |
| Peak process RSS | 1246.3 MiB | 1182.4 MiB | −65.3 MiB |
| Memory decode | 613 ms | 582 ms | −38.5 ms |
| Restore through forwarding | 808.6 ms | 776.9 ms | −28.2 ms |
| Restore through first SQL | 995.0 ms | 960.3 ms | −35.6 ms |

Peak RSS fell in all ten pairs. Eight decoded faster and seven reached
the first result sooner. Repeating the same snapshot isolates the
effect of clearing these particular free allocations. The amount
reclaimed will vary with the workload and allocation history.

The second build restored the first build's cleared snapshot for all
ten Effect PostgreSQL files. With three concurrent tests and the original
deadlines, 256/256 passed in 209.78 s, including the 65,536-ID batch in
49.35 s. All 31 fixtures started and stopped. Median readiness including
`pg_isready` was 982 ms. This was a compatibility run without a matching
uncleared full suite.

## Linux free-page clearing in Docker snapshots (2026-12-21)

Bochs v0.5.3 clears free emulator allocations. Linux still owns its
entire physical RAM allocation. For new Docker snapshot boots we now
pass `init_on_free=1` so Linux clears freed pages and heap objects.
No guest memory layout assumptions are needed. The guest keeps its
kernel setting after restore. The option leaves ordinary CLI boots,
plain shell captures and snapshots already on disk unchanged.

Two PostgreSQL 14 Alpine fixtures used the same seed, jemalloc, 1536 MiB
of guest RAM, Node 26.15.1 and the same Bochs v0.5.3 build. Both set up
Docker and imported the same image. We checked the boot arguments and
guest memory counters before saving. Linux reported 948,424 KiB free
by default and 944,540 KiB with clearing. The benefit comes from fewer
stale bytes in free pages. The snapshots remain sensitive.

Ten pairs of local `connect` probes ran in fresh processes with warm
host caches and alternating order. Each fixture was captured once.
Both decoded heaps matched their manifests on readback.

| Measurement | Default kernel | Clear on free |
| --- | ---: | ---: |
| Compressed memory blob | 342.6 MB | 256.8 MB |
| RAM copied | 1000 MiB | 908 MiB |
| Median peak RSS | 1187.8 MiB | 1091.0 MiB |
| Median decode | 521 ms | 473 ms |
| Median restore | 700.6 ms | 662.7 ms |
| Median restore through first SQL | 867.2 ms | 828.4 ms |

All ten pairs used less memory and reached the first result sooner.
The median paired savings were 98.3 MiB and 37.6 ms. These measurements
compare the two captures on this host. Other workloads may have different
amounts of freed data and different costs for zeroing it.

Each fixture also ran the ten Effect PostgreSQL files once with three
concurrent tests, the original deadlines and 31 VM starts. Both passed
256/256. With clearing, the suite took 201.74 s and the 65,536-ID batch
45.99 s. Without it, the suite took 199.25 s and the batch 45.53 s.
Median fixture readiness including overlapping starts and `pg_isready`
was 1492 and 1566 ms respectively. Some build and diagnostic work
overlapped the first run. The two suite timings do not establish a
steady-state speed difference.

### Skipping zero pages within nonzero frames

The Linux parallel decoder examines each fresh 4 MiB frame in 64 KiB
WASM pages. It joins adjacent populated pages and restricts both the
asynchronous reads from `/dev/zero` and the final writes to those ranges.
A single nonzero byte keeps the whole page. This only applies where the
allocator guarantees zero-initialized memory. The initial heap, short
last frame, packed decoder and direct copy fallback keep their existing
behavior. Full frames still go through RAM checksum verification.

Ten alternating pairs on the same guest-clearing snapshot compared
the previous full-frame writer with a prototype using vectored reads.

| Measurement | Full frames | Skip zero pages |
| --- | ---: | ---: |
| Copied RAM | 908 MiB | 802.6 MiB |
| Median peak RSS | 1090.1 MiB | 988.2 MiB |
| Median decode | 478 ms | 466 ms |
| Median restore | 666.1 ms | 655.7 ms |
| Median restore through first SQL | 827.8 ms | 817.2 ms |

The median paired peak memory reduction was 103.5 MiB, with a decrease
in every pair. Eight decoded faster, and six reached SQL faster. Median
paired time to first result fell by 4.3 ms. This series primarily shows
a memory saving. Its baseline already includes Linux free-page clearing.

The final decoder passed full heap readback on both PostgreSQL fixtures
and on the four-CPU fallback with clearing enabled. The full Effect
run with clearing and sparse writes passed 256/256 in 201.37 s at
concurrency three with original deadlines. The batch took 47.47 s.
All 31 fixtures started and stopped. Median readiness including
overlapping restores and the additional `pg_isready` probe was 1095 ms.
The isolated first SQL timings above use a single VM without that probe.

## Data disk baseline (2026-12-21)

Run `node tools/disk-profile.mjs [dist]` with a local image. This starts one
1536 MiB guest without Docker or networking on a disposable 1 GiB image.
Each of three trials writes 64 MiB from `/dev/zero` with `conv=fsync` and
reads it back to `/dev/null` in 1 MiB blocks. The guest syncs and drops
caches before each transfer. Host caches stay warm. The timer includes
agent command overhead. Only the worker's image descriptor is instrumented.

Medians on Linux, Ryzen 7 5800H, Node 26.15.1 and Bochs v0.5.3, during
a separate launcher boot series.

| Transfer | Guest tmpfs | Guest ext4 over NBD | Time inside host file calls on ext4 |
|---|---:|---:|---:|
| Write | 130.7 MiB/s | 18.4 MiB/s (3474 ms) | 15.5 ms |
| Read | 530.3 MiB/s | 33.3 MiB/s (1924 ms) | 15.3 ms |

The host column sums synchronous reads, writes and flushes per transfer
before taking the median. The remaining time includes the guest filesystem,
emulated CPU, copies and transport. A virtio-blk comparison is needed to
isolate the transport cost. Tmpfs has different cache and durability
semantics and serves only as a control.

## Node-backed virtio-blk (2026-12-21)

Bochs commit `0d1d1e85a` adds a single block queue when the launcher
supplies a disk. With the same rootfs and emulator on both runs, the
Linux virtio-blk driver can bypass the guest NBD process and 9p staging
files. Both paths use the same synchronous Node file operations and
ext4 mount options.

Use a local build of that emulator and a guest rebuilt with the new
`rootfs/init`. Run each command separately from the Tinydock checkout.

```sh
export TINYDOCK_BOCHS_DIR=../tinydock-bochs/tinydock/out
node tools/disk-profile.mjs dist
node tools/disk-profile.mjs dist --virtio
node tools/smoke.mjs dist --cross-disk
```

The smoke test uses two disposable 5 GiB images. It boots Docker on a
new image, checks the API, writes a random 2 MiB plus 17 bytes from a
host share and shuts down. A second boot with the other driver copies the
file back for byte comparison. Both directions passed, with all four
unmounts confirmed. A separate diskless snapshot saved and restored a
marker without attaching a block device.

Using the 64 MiB procedure above on the same laptop, with one VM at a
time, NBD first, then virtio, the medians of three transfers were as follows.

| Operation | NBD MiB/s | virtio-blk MiB/s | Ratio |
|---|---:|---:|---:|
| Write with fsync | 18.68 | 53.02 | 2.84× |
| Read after dropping guest caches | 33.04 | 166.56 | 5.04× |

Each timed write reached host fsync. Host caches remained warm on reads.
These are sequential transfers. They do not predict database commit
latency or image import time. A separate series overlapping the smoke
test showed more variability, with virtio medians of 40 MiB/s write
and 119 MiB/s read.

## crun, pulled Docker snapshots and the Effect suite on v0.5.4 (2026-12-21)

Tinydock `61a8a9e` plus the crun image, tinydock-bochs v0.5.4, Node
26.15.1, Vitest 5.1.2 and Effect `ae6ddf87a1`, on an AMD Ryzen 7 5800H.

### Container runtime

`tools/exec-bench.mjs` times eight calls each through the host Docker API
into a RAM-only Docker guest, after one warm-up call. Values are medians
with ranges.

| Runtime | `docker exec c true` | `docker run --rm alpine true` |
| --- | ---: | ---: |
| runc, default seccomp | 1131 ms (1091–1400) | 3265 ms (3056–3435) |
| runc, `seccomp=unconfined` | 610 ms (543–654) | 2858 ms (2474–3023) |
| crun, default seccomp | 393 ms (321–552) | 2121 ms (1964–2472) |

runc is a Go binary. The emulator starts it for every exec and reads it
over 9p, and runc compiles the seccomp filter each time. crun keeps the
default profile and is faster than runc without seccomp.

### Pulled Docker snapshots

On v0.3.0, a snapshot saved with `--pull` could not be restored. The
Docker API probe timed out after 10 s, which also failed
`tools/testcontainers-probe.sh`. At capture, the guest still held fast
pull's keep-alive connection, `10.0.2.15:2375` to `10.0.2.2:30000`. The
relay numbers host-side connections from 30000 after each start, so the
first connection after restore reused those addresses and the handshake
never completed. Saves now close host connections from the host side and
wait until the guest has none to the relay. The probe passes both
restore rounds.

### Effect suite

Each fixture was prepared with `prepare.mjs --cold` on the same image.
The full suite ran with `TD_PG_CONCURRENCY=3`, `TD_PG_TIMINGS=1` and the
original deadlines.

| Fixture | Passed | Vitest | 65,536-ID batch | Ready |
| --- | ---: | ---: | ---: | ---: |
| cold, musl malloc | 255/256 | 245.56 s | over 60 s (deadline) | 1365 ms |
| cold, jemalloc | 256/256 | 208.06 s | 48.32 s | 1467 ms |

The musl failure was the 65,536-ID batch. Run alone, it again exceeded
60 s, so the deadline miss came from the allocator, not from contention.
With long deadlines it took 94.5 s on the musl v0.5.4 fixture, and the
same with `init_on_free` disabled at capture. It took 106.7 s on a musl
v0.5.3 fixture built the same way. Earlier 256/256 results all used
jemalloc fixtures.

## Docker exec and PostgreSQL dump time (2026-12-21)

The [streaming compression trial](#streaming-postgresql-trial-2026-12-21)
took about ten seconds to send a 3.36 MB dump through the uncompressed
pipeline. To separate startup, transfer and SQL work, capture the same
25,000-row sample once and restore a fresh copy for each round. The guest
binds a private tmpfs directory into the container at `/io`. No launcher
host share is involved. Run from the repository with the local guest
image, the Docker CLI and the local PostgreSQL 14 Alpine image available.

```sh
docker save -o pg.tar postgres:14-alpine
bash tools/effect-pg/seed.sh seed.tar
node tools/compression-postgres.mjs dist pg.tar seed.tar --capture ./io-ready
node tools/exec-transfer.mjs dist ./io-ready 3
node tools/exec-transfer.mjs dist ./io-ready 4 --paired
node tools/exec-transfer.mjs dist ./io-ready 1 --statements
```

Measured on Node 26.15.1, Bochs v0.5.4 and crun. The earlier compression
trial ran after a fresh boot. These runs restored a snapshot and warmed
both Docker clients before starting each round. All times include the
command launch. Guest commands include an agent round trip. Host commands
use the host Docker CLI with the restored VM's forwarded API port.

### Where dump time went

Three rounds rotated the command order. Each full dump had 3,364,909
bytes. Redirecting inside the container avoided sending the dump through
Docker stdout while keeping the same underlying guest tmpfs.

| Command or operation | Median, ms | Range, ms |
| --- | ---: | ---: |
| Agent runs `true` | 29 | 21–49 |
| Guest `docker --version` | 470 | 455–959 |
| Guest `docker exec pg true` | 950 | 931–1,713 |
| Host `docker exec pg true` | 665 | 437–702 |
| Guest copies saved dump without Docker | 67 | 63–126 |
| Guest `docker exec pg cat /io/data.sql` | 1,170 | 1,092–1,185 |
| Guest `docker exec`, schema-only dump | 8,322 | 7,624–14,942 |
| Full dump redirected inside container | 8,939 | 8,936–9,586 |
| Full dump redirected by guest shell | 10,208 | 10,136–10,294 |
| `psql` with `COPY sample TO STDOUT` redirected inside container | 2,349 | 2,315–4,220 |

A separate dump with statement logging enabled just for its PostgreSQL
session took 9.71 s. The 58 logged statements summed to 7.96 s of guest
time, including 1.98 s for `COPY`. Queries for relation and type metadata
took 1.90 and 1.16 s respectively. Repeating on a newly prepared fixture
gave 9.03 s of statement time in 10.93 s, including 2.98 s for `COPY`.
The remaining statements took 5.98 and 6.05 s across the two runs.
The server times can include waits on
the client. Logging adds overhead and the guest clock has coarse resolution.
In the same diagnostic run, `pg_dump -a` took 9.19 s and `pg_dump -s` took
7.83 s to produce only 887 bytes. A raw table copy can be useful for
loading a fixture into a known schema. It omits the schema and other
backup metadata.

### Replaying fixed bytes

Four more restores alternated empty and full files, keeping each command
and its redirections the same. The benchmark checked SHA-256 outside
the timed region. The extra time is the median of within-round differences.

| Path | Empty median, ms | Full median, ms | Extra median, ms | Extra range, ms |
| --- | ---: | ---: | ---: | ---: |
| Guest Docker CLI, stdout to guest file | 1,005 | 1,133 | 107 | 92–151 |
| Guest Docker CLI, stdin to container file | 1,137 | 1,234 | 91 | −333–334 |
| Host Docker CLI, stdout over relay | 374 | 1,607 | 1,202 | 746–1,282 |

Guest stdin timing varied more than the estimated transfer cost. One
empty run was slower than its full counterpart. Moving a prepared file
through `cat` also has a different write pattern from a live `pg_dump`.
Use the direct dump comparison above for that workload. The host path
includes the CLI, Docker API, guest networking, relay and host buffering.
These numbers do not isolate the relay's share.

A follow-up on the second fixture compared two host CLI commands for
an existing file. Four fresh restores alternated command order. Both
paths were checked by SHA-256. Median elapsed time for
`docker cp pg:/io/data.sql FILE` to a new host temporary file was
2.38 s (2.36–2.53 s), compared with 1.11 s (0.99–1.28 s) for
`docker exec pg cat /io/data.sql` captured in a host buffer.
The commands use different sinks and Docker archive handling. Switching
to `docker cp` did not improve this single-file workload.

## Docker API throughput and relay pacing (2026-12-21)

`tools/api-throughput.mjs` moves 32 MiB of random data between a RAM-only
Docker guest and the host over each layer, in both directions, with
SHA-256 checks. Each row is the median of three rounds in rotated order
on tinydock-bochs v0.5.4, crun and Node 26.15.1.

| Path | Guest to host | Host to guest |
| --- | ---: | ---: |
| `docker exec` inside the guest | 15.0 MiB/s | 14.4 MiB/s |
| TCP over a relay forward, 16-segment pacing | 9.4 MiB/s | 4.3 MiB/s |
| Docker API, direct to the forward | 7.0 MiB/s | 2.1 MiB/s |
| Docker API through the launcher proxy | 7.0 MiB/s | 2.2 MiB/s |

`docker exec true` took 0.39 s direct and 0.41 s through the proxy. Host
to guest TCP matched the 16-segment pacing ceiling of about 4.5 MiB/s.

### Pacing sweep

One run per setting, three rounds each, MiB/s:

| `TCP_SEND_BURST_SEGMENTS` / interval | TCP in | API in | TCP out | API out |
| --- | ---: | ---: | ---: | ---: |
| 16 / 5 ms (previous) | 4.0 | 2.3 | 10.3 | 7.2 |
| 32 / 5 ms | 6.3, 6.4 | 3.3, 3.2 | 10.0, 9.8 | 7.3, 6.9 |
| 32 / 4 ms | 6.2 | 3.5 | 9.0 | 6.8 |
| 48 / 5 ms | 6.1 | 3.2 | 9.5 | 6.4 |
| 64 / 5 ms | 6.5 | 2.8 | 7.9 | 5.5 |
| pacing off | 7.9 | 2.5 | 8.1 | 5.9 |

32 segments every 5 ms is now the default. With it the Effect suite on
the jemalloc fixture passed 256/256 at concurrency 3 in 193.61 s, against
208.06 s with 16 segments. The 65,536-ID batch took 45.23 s instead of
48.32 s.

## Guest compression (2026-12-21)

### Compression trial, 2026-12-21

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

### Streaming PostgreSQL trial, 2026-12-21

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

### Streaming file comparison, 2026-12-21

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
