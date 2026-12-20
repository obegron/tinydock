# What Effect's PostgreSQL tests taught us

Tinydock can restore a running PostgreSQL server for a real application
test suite. On this machine, use native Docker when turnaround time matters
and Docker is available. The case for Tinydock is running the same database
fixture where the host cannot run Docker. The most useful next work is to
make expensive setup observable and understand latency during queries.

## Measurements

We ran the ten PostgreSQL integration files in Effect
`ae6ddf87a138ea4f7fb241964c9bbdabee1bd7a9` on Linux x64, Ryzen 7 5800H,
Node 26.15.0, Vitest 5.1.2 and Testcontainers 12.2.2. Tinydock was at
`c6bb358`. Host Docker Engine was 29.10.2. Both used PostgreSQL 14.25
Alpine, image ID `sha256:f9ced5a992d84a7585a00c34746fc25b02c39652744bcaa4e8a3ae9744342029`,
with `fsync=off`. See the [reproduction steps](../tools/effect-pg/README.md).

| Configuration | Passed | Vitest duration | Median fixture start | Median teardown |
| --- | ---: | ---: | ---: | ---: |
| Docker, cached image | 256/256 | 102.65 s | 1.810 s | 234 ms |
| Snapshot, original deadlines | 239/256 | 404.44 s | 5.183 s | 113 ms |
| Snapshot, longer deadlines | 255/256 | 489.69 s | 5.256 s | 109 ms |
| Docker, cached image and `--maxConcurrency=1` | 256/256 | 102.05 s | 2.104 s | 236 ms |
| Snapshot, longer deadlines and `--maxConcurrency=1` | 256/256 | 483.54 s | 5.279 s | 112 ms |

The two passing runs at `--maxConcurrency=1` took 102.05 and 483.54 seconds.
Tinydock took **4.74 times as long**. Docker retained the original deadlines.
The gap was 381.49 seconds. The 31 VM startup durations summed to 167.81
seconds, an upper bound on the time spent waiting for startup because
some overlapped. This makes query and workload profiling a priority even
if we improve restore time.

Each row is a single full run with 31 starts and 31 removals. Each snapshot
fixture restores a fresh 1536 MiB Docker VM from memory-backed storage and
checks the forwarded PostgreSQL port with `pg_isready`. The native fixture
creates a fresh container and waits for Testcontainers' configured health check.
The snapshot adapter replaces acquisition and cleanup, so this measures two
ways to run Effect's tests. It does not measure an unchanged Testcontainers
launch inside Tinydock. The application still speaks real PostgreSQL.

All runs use one worker with file parallelism off. Fixture lifetimes overlap.
The table reports Vitest duration and medians across fixtures within each
run. A failed test can end early. Only compare total time for equivalent
completed work. This experiment measured neither disk-backed recovery
nor fresh guest boot per test.

### Preparation and isolation

- The first attempt loaded the image in 197 seconds, then hit the 600-second
  guest setup deadline. The buffered command output did not identify which
  step stalled. We cannot attribute the timeout specifically to `initdb`.
- We initialized an empty database with the same image on host Docker,
  shut it down cleanly, and transferred the 51 MiB data archive into the
  guest. Starting from this seed, the guest builder took 221.7 seconds,
  including roughly 163 seconds importing the cached layers into guest
  Docker. The verified snapshot payload was 371,904,086 bytes. Host seed
  creation and image downloads are separate from the suite timings.
- Host Docker was used to **prepare** the successful fixture. Snapshot tests
  had a deliberately unavailable host Docker socket and an independent
  loopback port per VM. We checked that a missing snapshot failed. A fully
  Docker-free preparation workflow remains to be demonstrated for this image.

### Failures worth preserving

All 17 original failures were Vitest timeouts. Sixteen reached five seconds.
A batch with 65,536 IDs reached its explicit 60-second limit. Increasing
only the default to 30 seconds and that batch limit to 300 seconds exposed
one assertion failure in `PersistedQueue SQL locks`. The second consumer
acquired a held item. The test requests a refresh every 100 ms, expires a
lock after one second and checks the second consumer after 1.5 seconds.

With the longer default, the lock test passed three isolated runs and all
four related tests passed together. With `--maxConcurrency=1` and the same
extended deadlines, all 256 tests passed in one run. We changed no lock
settings or assertions. A later trace showed that this CLI flag alone left
five journal tests running concurrently. Treat the earlier rows as runs
with that flag, without assuming that tests ran serially.
The observations do not distinguish scheduling delays, query latency,
guest clock behavior or application logic. Keep the original assertion
and deadlines in the baseline.

## Instrumented restore follow-up

Five sequential runs of `PgMigrator.integration.test.ts` passed using
`TD_PG_TIMINGS=1`, the original deadlines and a rebuilt PostgreSQL 14.25
snapshot with 370,875,852 payload bytes on tmpfs. The following medians
measure the call to `restore` through the host's successful `pg_isready`
check. They exclude Vitest setup, the migration itself and teardown.

| Phase | Median ms |
| --- | ---: |
| Preparation and compatibility checks | 287 |
| Relay startup | 127 |
| Worker startup | 58 |
| Decode snapshot | 3,074 |
| Resume emulator | 1 |
| Guest clock sync and DHCP trigger | 552 |
| Relay network readiness | 3 |
| Docker forwarding and ping | 50 |
| Container port forwarding | 249 |
| PostgreSQL readiness check | 307 |
| **Total through readiness** | **4,712** |

Total times were 4,693, 4,751, 4,692, 4,823 and 4,712 ms. Independent phase
medians need not sum to the median total. Decode took 63.7–66.1% of startup.
Keep measuring query latency separately. A readiness probe does not run
the migration.

### Inside decode

We repeated the same migration with detailed worker timings. Five pairs
alternated which format ran first. All ten migrations passed with the
original deadlines. The native directory and 35-pack representation
held the same guest. Both were on tmpfs. For each category we summed the
relevant intervals within a run, then took the median across five runs.

| Median elapsed time | Native | Packed |
| --- | ---: | ---: |
| File reads and input buffers | 124 ms | 113 ms |
| Integrity hashes | 1,201 ms | 1,848 ms |
| Zstandard decompression | 1,127 ms | 950 ms |
| Heap allocation, RAM comparison and writes | 643 ms | 598 ms |
| State assembly, deserialization and other work | 2 ms | 131 ms |
| **Worker decode** | **3,093 ms** | **3,645 ms** |
| **Restore through PostgreSQL readiness** | **4,714 ms** | **5,326 ms** |

Hashing and decompression together accounted for about three quarters of
native decode. The largest single interval was hashing the decoded RAM
stream (907 ms). RAM comparison took 213 ms. The worker copied 872 MiB
and skipped writing 816.75 MiB of matching RAM, while hashing the full
stream. The timing alone cannot establish how much time skipping saved.

Packed restores spent 595 ms verifying individual decoded chunks in
addition to checking stored packs and the final streams. Smaller files
and faster decompression did not offset that cost here. Use native
snapshots as the local performance baseline. Repeat on disk before
drawing conclusions about storage bottlenecks elsewhere.

### Overlapping native RAM decompression

We compared commit `46866a4` with a native decoder that queues up to three
4 MiB RAM frames on Node's shared thread pool. The VM worker still checks
and restores frames in order. It waits for all integrity checks before
connecting guest Ethernet or scheduling callbacks. When the snapshot
records the serialized state length, Zstandard can decode it into one
buffer, avoiding a final concatenation.

Five pairs alternated which build ran first on the same tmpfs snapshot
with Node 26.15.0. All ten Effect migrations passed. Each migration was
followed by a separate fresh-process decode probe for CPU and memory.

| Median | Before | After |
| --- | ---: | ---: |
| Worker decode | 3,083 ms | 2,343 ms |
| Restore through PostgreSQL readiness | 4,719 ms | 4,022 ms |
| Standalone decode CPU time | 3,360 ms | 3,403 ms |
| Standalone peak RSS | 1,381 MiB | 1,299 MiB |

State decompression fell from 366 to 239 ms. The VM worker spent 50 ms
waiting for RAM frames. The remaining decompression ran concurrently
with reads, hashing and heap writes. The gain may shrink on a single
core or with other work using the thread pool. Packed restores still
use the synchronous chunk decoder.

### Overlapping native RAM verification

For native v3 heaps of at least 64 MiB on multicore hosts, the decoder
transfers each decompressed frame to a SHA-256 worker after comparing or
copying it into the paused heap. At most three frames await acknowledgement.
The worker hashes every byte in order, releases each buffer and returns
the same whole-RAM digest used by existing snapshots. Both this digest
and the compressed stream checksum must match before the VM resumes.
Smaller heaps and single-CPU hosts keep inline hashing.

Five alternating pairs compared commit `813a46a` with this change on the
same tmpfs fixture and Node 26.15.0. All ten Effect PgMigrator tests passed.

| Median | Before | After |
| --- | ---: | ---: |
| Worker decode | 2,365 ms | 1,592 ms |
| Restore through PostgreSQL readiness | 4,040 ms | 3,228 ms |
| Standalone decode CPU time | 3,442 ms | 3,266 ms |
| Standalone peak RSS | 1,297 MiB | 1,294 MiB |

Inline hashing occupied 910 ms of the VM worker's time. With the new
worker, handoff and waiting for verification took 193 ms (`ramHashWait`).
Most hashing now overlaps decompression and heap writes. Readiness ranged
from 3,183 to 3,294 ms with the change. These measurements cover a single
fixture at a time. Concurrent restores can compete for the same CPUs.

### Restoring state and RAM concurrently

The native v3 manifest already records the heap size. On multicore hosts
with a recorded serialized state size of at least 32 MiB, a separate
worker reads the state file, checks its stored digest, decompresses it,
checks the decoded length and digest, then transfers the buffer to the VM
worker. The paused heap can be populated in parallel. The VM worker
deserializes state after both streams pass verification and checks that
the state agrees with the manifest before resuming the guest.

Five alternating pairs compared commit `43b1905` with this change on the
same tmpfs fixture and Node 26.15.0. All ten Effect PgMigrator tests passed.

| Median | Before | After |
| --- | ---: | ---: |
| Worker decode | 1,588 ms | 1,189 ms |
| Restore through PostgreSQL readiness | 3,239 ms | 2,824 ms |
| Standalone decode CPU time | 3,249 ms | 3,379 ms |
| Standalone peak RSS | 1,297 MiB | 1,234 MiB |

Readiness ranged from 2,788 to 2,912 ms with the change. The VM worker
spent 2.47 ms starting and waiting for the state worker (`stateWait`).
Standalone CPU time rose 4%, so measure contention before extrapolating
to parallel fixtures. The longest phase outside decode was `guest-clock`
at 536 ms, including the guest command that triggers DHCP renewal.

### Reusing the agent poll and finding the DHCP client

The guest agent was receiving an empty reply on restore and polling
again for the clock command. It now receives that command on the saved
poll. For Docker guests, shell builtins scan process names and check
the command arguments for the `udhcpc -i eth0` client started by
`rootfs/init`. This avoids a separate `pidof` process and stops the scan
at the first match. The guest still runs `hwclock -s -u` and signals
lease renewal. The launcher checks the relay session and pings Docker.

Five alternating pairs compared commit `cda4596` with both changes on
the same tmpfs fixture and Node 26.15.0. All ten PgMigrator tests passed.

| Median | Before | After |
| --- | ---: | ---: |
| Guest clock sync and DHCP trigger | 541 ms | 322 ms |
| Relay session check | 2 ms | 3 ms |
| Docker API readiness | 44 ms | 79 ms |
| Restore through PostgreSQL readiness | 2,846 ms | 2,657 ms |

The relay check measures the remaining wait after the guest command
returns. DHCP processing can overlap that command. The new readiness
range was 2,601–2,685 ms. No relay or guest image changes were needed.

### Image verification and relay startup

The launcher now hashes the emulator and guest image files through one
reusable 1 MiB buffer. Every restore still checks all files in the original
order before starting the relay or VM. Relay readiness retries start at
10 ms and back off to 100 ms within the ten-second startup window.

Five alternating pairs compared commit `2454214` with these changes on
the same tmpfs fixture and Node 26.15.0. All ten PgMigrator tests passed.

| Median | Before | After |
| --- | ---: | ---: |
| Preparation | 287 ms | 146 ms |
| Relay startup | 128 ms | 101 ms |
| Restore through PostgreSQL readiness | 2,660 ms | 2,502 ms |

Readiness ranged from 2,446 to 2,549 ms with the changes. Two of five
runs finished below 2.5 seconds.

### Reusing Docker's published port list

When restore remaps a port, the launcher uses the same Docker container
list for conflict checks and initial forwarding. For this single-container
fixture that removes a second list request and one container inspection
before readiness. The watcher still refreshes the list after connecting
to the event stream. Containers without a port summary and later start
events still use inspection.

Five alternating pairs compared commit `1486151` with this change on the
same tmpfs fixture and Node 26.15.0. All ten Effect PgMigrator tests passed.

| Median | Before | After |
| --- | ---: | ---: |
| Port forwarding | 298 ms | 163 ms |
| Restore through PostgreSQL readiness | 2,483 ms | 2,376 ms |

Readiness ranged from 2,291 to 2,449 ms with the change. These measurements
include the external `pg_isready` check on the remapped loopback port.

## Concurrent Effect migrations

We ran the same PgMigrator test from independent Vitest processes using
Tinydock `8c7ab4f`, Node 26.15.0 and the same tmpfs snapshot. Six rounds
covered all orders of one, two and four processes. Each process restored
its own VM and ran the original migration and lock assertions. The
[concurrency runner](../tools/effect-pg/README.md#concurrent-restores)
checks for overlapping restores, distinct ports and one teardown per
fixture. Batch time includes Vitest startup, SQL and teardown.

The first attempt exposed a fixture race. Two processes chose the same
free port eight milliseconds apart and one failed with `EADDRINUSE`.
The fixture now holds a loopback listener until port forwarding begins.
Another process can still claim the port during handoff. A future relay
API could bind an ephemeral port itself and return the assigned port
after the listener is ready.

After that change we restarted the experiment. All 42 tests passed with
42 fixture removals and the original deadlines. The four-way batches
had at least 3.128 s of shared restore time. Values below are medians,
except for counts and the slowest restore.

| Concurrent VMs | Tests | Batch time | Ready per VM | Slowest ready | Decode | CPU per process | Peak RSS per process |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 6 | 5.391 s | 2.355 s | 2.465 s | 1.177 s | 5.375 s | 1,541 MiB |
| 2 | 12 | 5.671 s | 2.583 s | 2.701 s | 1.329 s | 5.988 s | 1,527 MiB |
| 4 | 24 | 6.665 s | 3.293 s | 3.433 s | 1.768 s | 7.848 s | 1,533 MiB |

CPU covers the fixture process and its threads during restore. RSS is
the process high-water mark by readiness, including Vitest. Separate
relay and client processes are excluded. The process peaks need not
coincide. Based on median batch times, two simultaneous migrations
delivered 1.90× the throughput of one with a 10% readiness penalty.
Four delivered 3.24× with a 40% penalty. For similar machines, start
with two when latency matters and try four for independent batch work.

From one to four VMs, median RAM comparison rose from 238 to 402 ms,
copying from 471 to 813 ms, and guest clock sync plus DHCP from 314 to
506 ms. Relay startup stayed near 100 ms. These timings identify where
contention appeared. Distinguishing memory bandwidth, page faults and CPU
scheduling requires additional measurements.

### Full PostgreSQL suite with original deadlines

We then ran all ten files on the same guest with one Vitest worker,
default test concurrency and timing enabled. Vitest reported 239/256
passing in 350.30 s. All 31 VMs reached readiness and closed, with
median fixture startup of 2.721 s and teardown of 97 ms. Sixteen tests
timed out at five seconds and one at 60 seconds. Nine failures came
from SqlEventJournal. The earlier 404.44 s run had the same pass count
and timeout distribution. These are single runs with different snapshot
captures, and timeouts truncate workloads.

The 31 restores summed to 90.626 s through readiness. At least one restore
was active for 51.875 s, about 15% of suite wall time. Other tests can run
during that interval. Peak overlap was five, with median readiness of
4.160 s for those five compared with 2.367 s for 15 non-overlapping
restores. These fixtures share a process and run different workloads,
so use the separate PgMigrator batches above for controlled comparisons.

### Measuring actual test concurrency

On Tinydock `d31de4f`, the same local PostgreSQL 14.25 snapshot, forwarded
`pg_isready` check and original deadlines gave the following single runs.
The [benchmark helper](../tools/effect-pg/README.md#concurrency-diagnostics)
now disables Effect's `sequence.concurrent` setting for `TD_PG_SERIAL=1`.
Default runs still use Effect's scheduling.

| Scheduling | Passed | Vitest duration | Median start | Median teardown | Peak restores |
| --- | ---: | ---: | ---: | ---: | ---: |
| Default | 242/256 | 264.08 s | 1.427 s | 83 ms | 5 |
| Two tests at a time | 255/256 | 267.57 s | 1.134 s | 88 ms | 2 |
| Serial | 255/256 | 295.52 s | 1.077 s | 89 ms | 1 |

Each run started and closed 31 VMs. Both limited runs cleared all 13
five-second timeouts, including nine in SqlEventJournal. The encrypted
storage test with 65,536 IDs still exceeded 60 seconds. Wall time with
a restore in progress was 26.23 s by default, 28.61 s at two and 33.35 s
at one. The limited runs also completed more work.

With `TD_PG_CONCURRENCY=2`, the reporter recorded 256 tests and confirmed
a peak of two. This run finished 27.95 s sooner than serial execution
with the same failure. Use two for local diagnostics on this machine
and keep the default run for comparisons with upstream scheduling.

In isolated journal runs, Vitest hooks measured five simultaneous tests
both by default and with `--maxConcurrency=1` alone. Each run passed 1/11.
Disabling concurrent scheduling reduced the peak to one and passed 11/11.
Setting `maxConcurrency` directly on the sql-pg project to two also passed
11/11, with a measured peak of two.

Separate temporary probes timed schema setup in Effect's SqlEventJournal.
For the local entry round trip, opening the journal took 4,968 ms at
default concurrency, 2,151 ms at two and 1,130 ms at one. Creating the
schema accounted for 3,734 ms, 1,477 ms and 793 ms respectively. The
first five tests use distinct table names. These wall times include waits
and cannot identify a particular database lock or separate guest CPU
time from I/O. They explain how the first test can use nearly its entire
five-second budget before writing an entry.

### Profiling the 65,536-ID batch

The two-test run recorded no other test overlapping the batch. To measure
the whole operation, we ran only `stores a batch with more ids than one
statement can bind` in SqlEventLogServerEncrypted with a diagnostic 300 s
deadline. Temporary Vitest transforms timed the test steps and each
`insertNew` call in the ID loop. Node sampled CPU profiles at 5 ms
intervals. The original assertions passed in 128.19 s on the same VM
snapshot. This single profiled run includes instrumentation overhead.

| Test step | Wall time | Time inside ID inserts | Median per insert |
| --- | ---: | ---: | ---: |
| Initialize storage and build batch | 1.42 s | | |
| First write | 74.49 s | 67.74 s | 202 ms |
| Retry identical batch | 51.67 s | 51.55 s | 151 ms |
| Read and check results | 0.61 s | | |

Effect splits each pass into 328 statements of up to 200 IDs. The first
pass inserted 65,536 IDs and the retry inserted zero. Together the calls
accounted for 119.28 s (93% of test time). Even eliminating all other
work would leave the test well over its original 60 s deadline.

Across the VM worker's lifetime, 24,879 of 25,329 CPU samples (98.2%)
landed in WebAssembly. The test thread used 1.38 CPU seconds during the
two writes. This points to sustained guest execution. The profile cannot
separate PostgreSQL, guest kernel and emulator costs.

### Bulk writes over three connection paths

The [bulk probe](../tools/effect-pg/README.md) isolates the ID inserts
and duplicate retry. It keeps the BYTEA primary key, integer sequence,
200-row chunks, conflict handling and `RETURNING entry_id`. It uses
deterministic IDs and literal SQL. Effect uses bound parameters and
performs additional operations, so compare paths within this experiment.

At 4,000 IDs, six rounds covered every order on one restored VM. Each
path started with a new table. The total is the median of paired write
and retry times. All times are in seconds.

| Path | Median write | Median retry | Median total | Total range |
| --- | ---: | ---: | ---: | ---: |
| Guest psql over TCP loopback | 4.62 | 3.24 | 7.93 | 7.80–8.07 |
| Host psql through the relay | 4.57 | 3.20 | 7.77 | 7.74–8.13 |
| Server loop | 4.57 | 3.23 | 7.92 | 7.74–9.34 |

At 65,536 IDs the first attempt lost its connection during the server
loop. A single silent statement can exceed rootlessRelay 0.6.3's 45 s
reverse TCP idle timeout. We repeated all three paths on a fresh restore
with a ten-minute relay idle timeout scoped to this probe. The following
times in seconds come from that one complete round. All ID and sequence
checks passed after both transactions on every path.

| Path | Write | Retry | Total |
| --- | ---: | ---: | ---: |
| Guest psql over TCP loopback | 80.09 | 57.32 | 137.41 |
| Host psql through the relay | 79.72 | 55.84 | 135.56 |
| Server loop | 75.28 | 55.95 | 131.23 |

The server loop issued 328 dynamic SQL statements per pass without
per-statement client round trips or returning rows to psql. Its total
was 4.33 s below the forwarded run. This difference includes execution
and result handling changes. Guest psql 14 also runs under emulation
while host psql 18 runs natively. These comparisons cannot isolate relay
overhead, but the server loop alone spent over 60 s on its first write.
For this workload, profile guest database execution next. Start with
PostgreSQL execution plans and buffer counts on fresh inserts and retries
to separate time spent planning from index conflict checks and writes.

## PostgreSQL latency and rootlessRelay

The local rootlessRelay checkout at `b36b9f3` matched the installed 0.6.2
JavaScript files. The relay enables TCP_NODELAY for forwarded sockets and
the WebSocket transport. Tinydock uses fixed bursts of 16 segments at
5 ms intervals. The relay acknowledges two received segments or waits
up to 10 ms for a delayed ACK. Neither setting predicts a fixed delay
per query.

The [latency probe](../tools/effect-pg/README.md#postgresql-latency-and-relay-settings)
uses the disposable Effect checkout and PostgreSQL 14.25 snapshot. Six
rounds covered all orders of three profiles on fresh VMs. Each profile
contributed 600 sequential SELECTs and 120 three-command transactions on
warm connections. The first query on each connection was timed separately.

| Relay profile | Median SELECT | Median transaction |
| --- | ---: | ---: |
| Tinydock default | 13.43 ms | 39.23 ms |
| Immediate ACKs | 13.67 ms | 39.48 ms |
| Pacing off | 13.48 ms | 38.64 ms |

Keep the current relay settings for now. A separate trace of 100 SELECTs
placed 96% of aggregate query time between the relay sending a WebSocket
frame and receiving the response. That interval includes both WebSocket
directions, VM scheduling, guest networking and PostgreSQL execution.

On two more restores, psql ran four batches of 200 queries per path
in total. Mean batch time per query ranged from 2.95 to 3.09 ms inside
the guest and 12.85 to 12.98 ms from the host. A host listener timed
each batch between PostgreSQL notifications to avoid relying on guest
wall time. Different clients and network paths limit direct attribution.

### Idle VM scheduling experiment

In one trace, 89 of 100 SELECT requests arrived while a 10 ms emulator
callback was pending. A temporary copy of Tinydock rescheduled the sole
pending continuation with zero delay after packet delivery when its
function and argument matched the single saved timer and more than 1 ms
remained. This kept the callback asynchronous. The release runtime and
relay were unchanged.

Three paired runs with callback instrumentation gave these pooled medians.

| Interval | Normal | Wake on packet |
| --- | ---: | ---: |
| Packet arrival to next emulator callback | 10.10 ms | 1.10 ms |
| Host SELECT | 13.49 ms | 3.30 ms |
| Three-command transaction | 38.77 ms | 8.62 ms |
| First query including connection setup | 335 ms | 343 ms |

Two alternating pairs of PgMigrator and SqlEventJournal with original
deadlines took 20.47 and 20.79 s normally, and 19.34 and 19.58 s with
the prototype. All four runs passed 3/12 tests and hit nine five-second
timeouts in SqlEventJournal. Timed-out work is truncated, so these runs
do not establish a speedup for completed journal workloads.

### Packet wakeups in restored VMs

The implementation limits wakeups to the pinned emulator's CPU loop
(table entry 7). The capture must contain one timer for that function.
Only a new 10 ms sleep scheduled by the loop itself with the same argument
is eligible. A packet can shorten that sleep if it is the only pending
callback and has more than 1 ms left. The replacement runs asynchronously
and subsequent packets leave it alone. Saved deadlines remain unchanged.

Five alternating pairs compared commit `e82258b` with this implementation
using the same PostgreSQL image and Node 26.15.0. The relay configuration
was unchanged. Medians pool 500 warm queries, 100 transactions and five
first queries per build.

| Median | Before | After |
| --- | ---: | ---: |
| Warm SELECT | 13.36 ms | 3.20 ms |
| Three-command transaction | 38.50 ms | 8.64 ms |
| First query including connection setup | 334 ms | 340 ms |

Three additional pairs measured CPU and guest clock behavior in roughly
three-second windows. On a single saturated connection the median rate
rose from 78 to 317 queries/s. Host process CPU time per window went
from 966 to 2,052 ms. At 20 queries/s it went from 551 to 562 ms, and
at idle from 371 to 350 ms. CPU includes the client and VM worker and
excludes the relay child.

With wakeups, the largest absolute difference between host and guest
elapsed time was 6.4 ms across nine windows. PostgreSQL clock readings
advanced in 10 ms steps. Sampling and clock resolution limit precision,
and short windows cannot establish long-term drift.

The packed PgMigrator smoke test passed. The native PgMigrator and
SqlEventJournal run still hit nine five-second journal timeouts. With
the diagnostic 30-second default, both builds passed all 12 tests
(23.00 s before and 22.17 s after, one run each). The large warm-query
gain did not carry over to the same degree in the concurrent journal
workload. Profile connection setup and that workload separately.

### Where a fresh connection spends its time

A host proxy timestamped every PostgreSQL message on five fresh
`postgres.js` connections after restore. Each took 181–185 ms to the first
result. About 110 ms passed between the startup packet and the
authentication request, and about 53 ms between the client's SCRAM proof
and ReadyForQuery. The SCRAM round trip took 2–8 ms and the query 7 ms.
The relay accepted the host connection in under 1 ms.

Inside the guest, without the relay and with `trust` authentication,
`pgbench -C` needed 168 ms per connection over TCP loopback and 156 ms over
a Unix socket. The guest CPU stayed busy, with no idle ticks, at about
88 ms user and 89 ms system time per connection. A new backend took about
530 minor page faults and 20–30 ms of its own CPU time. Most of the cost is
the postmaster's fork, the guest kernel and process exit. Pausing 300 ms
between connections showed about 100 ms to start a backend. Its exit costs
about 80 ms more, which delays the next connection if it starts at once.
Kernel CPU mitigations were already off.

### Why we dropped the warm backend experiment

A prototype captured authenticated PostgreSQL sessions and handled SCRAM
and access rules in the guest proxy. In three alternating restores its
first postgres.js query took 25–43 ms versus 196–202 ms directly. The
full Effect run improved from 239/256 in 4m43s to 242/256 in 4m37s.
The proxy cached role verifiers and interpreted access rules independently
of the database. Those results do not justify a second authentication
implementation or stale permissions.

We also tried preconnecting TCP sockets without sending startup packets.
On PostgreSQL 14 Alpine a password change took effect, but a pending
connection still accepted a login after a matching reject rule was
loaded. A cancel request sent through another pending socket failed
because its backend did not know the newer process. Keep the direct
connection path and measure readiness separately from the first query.
Discard snapshots made with the experimental proxy.

### Cost of the separate readiness connection

Five paired restores of the same PostgreSQL 14 Alpine snapshot alternated
which mode ran first. Node 26.15.0 on Linux x64 used rootlessrelay 0.6.3
and the guest with millisecond clock sync. Each run opened five fresh
postgres.js connections and checked `SELECT 1` on each. Medians in ms follow.

| Mode | Restore | pg_isready | First connection and query | Total to first result |
| --- | ---: | ---: | ---: | ---: |
| `connect` | 1,947 | — | 178 | 2,135 |
| `probe` | 1,946 | 206 | 200 | 2,352 |

Each column has its own median. For a database that was ready at capture,
skipping the disposable probe saved 217 ms to the first result. The
[Effect fixture](../tools/effect-pg/README.md) exposes this comparison via
`TD_SKIP_READY_PROBE=1`. Its default keeps the separate readiness measurement.
The direct guest also passed query cancellation, password rotation and a
reloaded host reject rule. PgMigrator and StartupParameters passed three
consecutive direct runs with all six fixtures closed. These runs did not
repeat the full Effect suite.

### Guest clock steps

In the first warm snapshot, "measures the delay from an offer made inside a
transaction" failed three times in seven runs. It saw 2,675–2,706 ms where
at least 2,900 ms was required. The plain snapshot passed all seven runs.
Watching `clock_timestamp()` for 130 s after restore showed one step in
each snapshot: +302 ms after 14.8 s in the warm one and -696 ms after 31.7 s
in the plain one. The guest re-ran `hwclock -s` every 120 s. The emulated
RTC has whole-second resolution, so each run stepped the clock by up to a
second. The loop's timer is part of the snapshot, so the step lands at the
same point after every restore. A forward step shortens measured delays.

`tdio clock` now reads the launcher's time in milliseconds over the
`.fscmd` channel and corrects for half the round trip. Restore and the
periodic loop use it and fall back to `hwclock`. The loop skips steps
below 20 ms. After the change, the offset stayed within ±6 ms for 130 s
with no steps. Before, it was a random 17–875 ms behind the host.

## Improvement plan

### 1. Make preparation observable and recoverable

The [fixture builder](../tools/effect-pg/README.md) now supports
`prepare.mjs --cold DEST`. This path needs the host PostgreSQL client
and uses the registry and Tinydock layer cache. It initializes the
database entirely inside the guest. The host checks container state
after connection failures and requires a successful TCP query within
five minutes of starting readiness checks.

One run on Bochs v0.5.0 and Node 26.15.1 reached guest Docker at 26 s,
started importing cached layers at 27 s and finished importing at 132 s.
The PostgreSQL 14.25 container started at 137 s. The first successful
query arrived at 190 s and capture completed at 197 s. Other benchmark
work overlapped part of this run. The same snapshot restored in 727 ms
and returned its first SQL result at 877 ms in one connection probe.
The PgMigrator and StartupParameters integration tests passed. An
image-only checkpoint could save much of the 105 s import on repeated
initialization experiments.

### 2. Measure the slow paths before changing the emulator

Build a short probe that runs against both backends. Measure first successful
SQL query, repeated queries on a single connection, new connections,
transactions, a lock heartbeat and a bulk insert. Record median and p95
latencies, missed refreshes, host CPU and peak RSS. Compare a single fixture
with several concurrent fixtures. Measure guest clock deltas against a host
monotonic timer during load. Keep the one-second lease unchanged.

Use at least five paired runs, alternating backend order. Compare guest-local
queries and forwarded queries to separate database execution from the relay.
Profile the slowest phase first. A faster restore alone cannot fix a query
that times out after the server is ready. Revisit lazy memory restoration
if decode is a significant part of time to first query.

### 3. Make the successful fixture pattern easy to use

Prototype a small Node helper around `restore` that maps a published guest
port to an available loopback port, waits for an application-specific check
and returns the endpoint with a scoped close operation. Exercise parallel
acquisition, port collision, startup failure and cleanup. Offer a configurable
limit on active VMs if the contention measurements justify it. Avoid adding
a PostgreSQL dependency to the core library.

Prove the helper on the migration and queue tests first. Verify that data
written by one fixture is absent from the next and that failed readiness
leaves no worker, relay or listening port. Keep one VM per fixture by default.
Reusing a live database changes isolation and needs a separate experiment.

### 4. Set a repeatable comparison gate

Keep the small probe available for development. Run the full Effect suite
manually before claiming an improvement. Report original deadlines and
diagnostic settings separately, along with image ID, pass counts, median
startup, total time and all fixture close counts. Aim for three consecutive
clean runs before calling a configuration stable.
