# Effect PostgreSQL comparison

This probe runs only the ten PostgreSQL integration files from Effect
`ae6ddf87a138ea4f7fb241964c9bbdabee1bd7a9`. It needs Linux, Node 26,
pnpm, the host PostgreSQL client tools, a local Docker Engine for the
baseline and a working Tinydock distribution for snapshot creation.
Use disposable test data. The example uses Effect's public test credentials.
Run only on an isolated development machine. Host Docker may publish
database ports on all interfaces.

Start in the Tinydock checkout. Work from a private archive so the probe
leaves the Effect checkout unchanged. Use the same Node version throughout.

```bash
set -eo pipefail
td=$PWD
effect=${EFFECT_DIR:-"$td/../effect"}
work=$(mktemp -d)
git -C "$effect" archive ae6ddf87a138ea4f7fb241964c9bbdabee1bd7a9 | tar -x -C "$work"
cp tools/effect-pg/config.ts "$work/td.config.ts"
cd "$work"
pnpm --filter . --filter @effect/sql-pg... --filter @effect/platform-node... \
  --filter @effect/ui-native... --filter @effect/vitest... install --ignore-scripts --frozen-lockfile
docker pull postgres:14-alpine
docker image inspect postgres:14-alpine --format '{{.Id}}'
bash "$td/tools/effect-pg/run.sh" docker 2>&1 | tee docker.log
export PG_IMAGE_ID=$(docker image inspect postgres:14-alpine --format '{{.Id}}')
time bash "$td/tools/effect-pg/seed.sh" "$work/seed.tar"
time node "$td/tools/effect-pg/prepare.mjs" "$work/seed.tar" "$work/ready"
status=0
bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" 2>&1 | tee snapshot.log || status=$?
node "$td/tools/effect-pg/summary.mjs" docker.log snapshot.log
echo "Snapshot suite exit code $status"
```

For a snapshot without host Docker or a seed archive, run the following
from the Tinydock checkout with a new destination. The host needs `psql`,
the guest image, Bochs and registry access. If set, `PG_IMAGE_ID` must
match the guest image ID. The seeded path always requires that match.

```bash
node tools/effect-pg/prepare.mjs --cold "$work/ready-cold"
node tools/effect-pg/exec.mjs "$work/ready-cold" 3
node tools/effect-pg/exec.mjs "$work/ready-cold" 3 tmpfs
```

The optional exec probes require host `pg_isready`. Each emits one JSON
record per restore. The tmpfs variant stages Docker and runc in the
disposable guest. See the [timings](../../docs/snapshot-benchmarks.md#docker-exec-on-bochs-v050-2026-12-20).

The builder checks container state through the Docker API after failed
connection attempts. It runs the host's `psql`
through a temporary loopback relay port to verify authenticated TCP access
and issue `CHECKPOINT`. The host enforces a 60-second readiness deadline for seeded runs
and five minutes for cold initialization
even if the guest stops responding. The builder closes the SQL forward,
checks Docker's live port list and waits two seconds before capture.
This one-time delay reduced first-query latency in the local comparison.
See the [guest command benchmarks](../../docs/snapshot-benchmarks.md#guest-command-dispatch).

The builder uses the checkout's `dist/` unless you set `TINYDOCK_DIST`. Append file stems such as
`PgMigrator StartupParameters` to either run command for a smaller sample.
Keep the snapshot in a private location and delete the disposable archive
and guest when finished. The snapshot contains credentials and memory.

To time a short run, enable phase events on stderr. The fixture records
the host port on each event to distinguish concurrent restores. The final
phase includes the host `pg_isready` check. The first SQL query runs later.
On either backend the Vitest reporter also records test names, start times
and durations. The summary distinguishes overlapping test cases (`peakTests`)
from overlapping VM startups (`peakRestores`). Test overlap is an estimate
at whole-millisecond resolution. Sub-millisecond tests do not contribute.

```bash
TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" PgMigrator 2>&1 | tee migration.log
node "$td/tools/effect-pg/summary.mjs" migration.log
```

For snapshots prepared here, `TD_SKIP_READY_PROBE=1` skips the separate
`pg_isready` connection. The first application query checks PostgreSQL.
This mode reports fixture startup through port forwarding and omits the
`application-ready` phase. Compare time through the first query with the
`connect` and `probe` measurements below. The concurrent benchmark always
uses the readiness check so its timings stay comparable.

The summary includes `medianDecodePartsMs` when the log contains detailed
decode events. Timestamped readiness events also give the peak number
of simultaneous successful restores (`peakRestores`) and wall time with
at least one such restore in progress (`restoreWallMs`). Other tests can
run during these intervals, so this is an upper bound on time saved by
eliminating startup.

To compare packed restores, first pack the same guest and
pass the trusted revision printed by the pack command as `TD_PG_PACK_DIGEST`.

```bash
node "$td/bin/tinydock.mjs" snapshot pack "$work/ready" "$work/packed" > "$work/pack.json"
pin=$(node -p "require('./pack.json').revision")
TD_PG_PACK_DIGEST="$pin" TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/packed" PgMigrator 2>&1 | tee packed.log
node "$td/tools/effect-pg/summary.mjs" migration.log packed.log
```

### Concurrent restores

Run the same Effect migration in independent Vitest processes. This starts
up to four full VMs at once. Allow memory for the Vitest processes and
relays as well as the guests. Use a new output directory for each run.

```bash
TINYDOCK_DIST="$td/dist" node "$td/tools/effect-pg/concurrent.mjs" "$work/ready" "$work/concurrent"
```

Six rounds run all permutations of one, two and four simultaneous
processes, for 42 migrations with the original deadlines. Each batch
must pass, start and remove one fixture per process, and show overlapping
restores on distinct ports. A failure stops the comparison after the
current batch finishes. Logs are named by round, process count and slot.

`batches.jsonl` records wall time including Vitest startup and teardown,
the shared restore interval and each process's restore phases. The final
table reports medians and the slowest readiness time. CPU time covers
the fixture process and its threads during restore. Peak RSS is that
process's lifetime high-water mark at readiness. Neither includes separate
relay and client processes. These figures are most useful for one fixture
per process. Multiple fixtures in the same process share the counters.

The fixture reserves its loopback port until the forwarding phase begins.
This keeps concurrent acquisitions from choosing the same port during VM
startup. The handoff to the relay still has a short window when another
process could bind the port.

### PostgreSQL latency and relay settings

Run from the same disposable Effect checkout. The probe uses its
`postgres` dependency, the snapshot's `pg` container and public test
credentials. Run one VM at a time. Each process restores a new VM.

```bash
export TINYDOCK_DIST="$td/dist"
for order in 'default ack off' 'off ack default' 'ack default off' \
             'off default ack' 'default off ack' 'ack off default'; do
  for mode in $order; do
    node "$td/tools/effect-pg/latency.mjs" "$work/ready" "$mode"
  done
done > latency.jsonl
node "$td/tools/effect-pg/latency.mjs" "$work/ready" local
node "$td/tools/effect-pg/latency.mjs" "$work/ready" bulk 4000 6 | tee bulk.jsonl
node "$td/tools/effect-pg/latency.mjs" "$work/ready" bulk 65536 1 | tee bulk-full.jsonl
node "$td/tools/effect-pg/latency.mjs" "$work/ready" clock
node "$td/tools/effect-pg/latency.mjs" "$work/ready" connect
node "$td/tools/effect-pg/latency.mjs" "$work/ready" probe
```

`default` uses Tinydock's relay profile. `ack` sets the relay's
`TCP_ACK_DELAY_MS=0`. `off` disables TCP burst pacing. Each JSON row
contains milliseconds for the first query including connection setup,
100 sequential queries on that connection and 20 transactions. Each
transaction sends BEGIN, SELECT and COMMIT separately.

`connect` reports restore time and the first authenticated SELECT on each
of five fresh connections. It skips pg_isready so the first connection
measures the cost immediately after restore. Closing each client happens
outside its measurement. `probe` adds the fixture's pg_isready call before
the first query. Both modes report `timeToQueryMs` from the start of restore
through the first authenticated result, including `probeMs` when enabled.

`local` compares TCP loopback inside the database container with the
forwarded host port. Both use psql to issue 200 separate SELECTs per
batch. A second connection receives PostgreSQL notifications on the host
to time the batch after warmup. This avoids guest clock drift and excludes
client launch. Notification delivery adds some jitter. The two paths
also differ in client build, CPU emulation and guest networking.

`bulk [ids] [rounds]` compares the ID inserts from the encrypted storage
test. The defaults are 4,000 IDs and six rounds. Each round tries three
paths in a different order. Six rounds cover every ordering. Use a fresh
restore for each invocation and allow several minutes for the full size.
This mode sets the relay's reverse TCP idle timeout to ten minutes in
the probe process. The server loop can run silently for longer than the
45-second default. The separate notification connection can also be idle
throughout a transaction.

* `guest` runs psql over TCP loopback in the database container.
* `forwarded` runs host psql through the published port.
* `server` executes the same SQL in a PL/pgSQL loop. PostgreSQL discards
  the returned rows internally. Only the loop invocation and transaction
  control cross the relay during the timed work.

Each path creates an empty table with a BYTEA primary key and an integer
sequence. Each transaction inserts deterministic 16-byte IDs in groups
of 200 with `ON CONFLICT DO NOTHING RETURNING entry_id`. The two psql
clients consume the returned IDs and send their output to `/dev/null`.
The probe checks the row count, distinct sequences and every ID mapping
after the first transaction and again after retrying the same IDs.

Each JSON line gives both elapsed times in milliseconds. A second host
connection times notifications around each transaction, including commit.
Client startup, SQL generation and verification are outside the intervals.
The client paths fetch the statements before starting the timer. The server
loop reads them from a temporary table during the measurement. This uses
literal SQL and deterministic data. Effect uses bound parameters and also
writes the encrypted batch, so compare paths within this probe.

`clock` compares elapsed PostgreSQL wall time with the host's monotonic
clock across three approximately three-second windows. It measures idle,
one query every 50 ms, then sequential queries with no pause. Each row
reports completed queries, process CPU time (excluding the separate relay),
and guest elapsed time minus host elapsed time. The host timestamps use
the midpoint of each clock query. `uncertaintyMs` covers the two sampling
round trips only. Guest clock granularity and periodic wall-clock corrections
can also affect the difference.

### Deadline diagnostics

Run this separate diagnostic if the unchanged suite hits time limits.
It increases the Vitest default from 5 to 30 seconds and the explicit
65,536-ID batch deadline from 60 to 300 seconds. It keeps all assertions,
workload sizes and application-level timeouts intact.

```bash
TD_PG_LONG_TIMEOUTS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" 2>&1 | tee longer.log
node "$td/tools/effect-pg/summary.mjs" longer.log
```

The patched deadline gets its own Vitest module cache
(`node_modules/.vitest-cache-td-long`). Vitest's cache key ignores the
environment, so a shared cache could serve the unpatched 60-second test.

### jemalloc fixture

musl's allocator returns large freed blocks to the kernel after almost
every statement. Each later page fault is slow under emulation, and in
bulk writes these faults took 40–50% of guest CPU. Set
`TD_PG_JEMALLOC=1` when preparing to install Alpine's jemalloc into a
derived image in the guest and start PostgreSQL with `LD_PRELOAD`. The
build needs guest network access and checks that a backend has mapped
jemalloc. Results no longer reflect the unchanged upstream image, so
keep default snapshots for comparisons with Docker.

```bash
TD_PG_JEMALLOC=1 node "$td/tools/effect-pg/prepare.mjs" "$work/seed.tar" "$work/ready-jemalloc"
```

On one snapshot pair, a 4,000-ID probe dropped from 13,807 to 417 page
faults. Its write took 2.68 s instead of 4.51 s, and its retry 1.53 s instead of 3.27 s.
The 65,536-ID batch passed in 70.4 s instead of 125.0 s with a 300 s
deadline. The full suite went from 17 failures in 268 s to 4 failures
in 230 s.

### Concurrency diagnostics

Set `TD_PG_SERIAL=1` to disable Effect's concurrent test scheduling and
set the Vitest concurrency limit to one. The limit alone left five tests
running together on Vitest 5.1.2. Operations within a test can still overlap.
Compare these runs with the default by omitting `TD_PG_SERIAL`. Both keep
the original deadlines.

```bash
TD_PG_SERIAL=1 TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" SqlEventJournal 2>&1 | tee serial.log
node "$td/tools/effect-pg/summary.mjs" serial.log
TD_PG_SERIAL=1 TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" docker SqlEventJournal
```

For an intermediate limit on snapshot runs, refresh the copied config
and set `TD_PG_CONCURRENCY` to a positive integer. This sets the limit
on the sql-pg project itself. Leave `TD_PG_SERIAL` unset. Check
`peakTests` in the summary to verify the observed overlap. The limit
applies to test cases, so the count of live fixtures can differ.

For the [full suite on Bochs v0.5.1 and the larger trace index](../../docs/snapshot-benchmarks.md#full-effect-suite-and-isolated-restores-2026-12-20),
three concurrent tests passed all 256 cases with the original deadlines
on the benchmark host. Use five to reproduce the higher load.

```bash
cp "$td/tools/effect-pg/config.ts" "$work/td.config.ts"
TD_PG_CONCURRENCY=3 TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" 2>&1 | tee three.log
node "$td/tools/effect-pg/summary.mjs" three.log
```

Test files run one after another, which keeps timings comparable. Set
`TD_PG_FILES` to run that many files at once, each with its own VMs. With
`TD_PG_FILES=10 TD_PG_CONCURRENCY=3` on a computer with 16 cores, all 256 tests
passed twice, in 87 and 90 s. One file at a time took 186 s. Ten VMs used about
15 GB of memory.

`divided.sh SNAPSHOT_DIR` is faster. It runs the test groups of the two slowest
files next to each other, and starts the longest first. On 2026-12-24, with
`TINYDOCK_JIT=1` and tinydock-bochs 0.10.1 on a laptop with 8 cores (16 threads),
all 256 tests passed six times in a row, in 46 to 47 s. With 0.12.0 it takes 42
to 43 s, and with 0.22.0 38 s. On the same computer,
`run.sh` with ten files at once took 65 to 69 s.

To investigate cases close to the five-second deadline, use the same
snapshot for both runs. Leave `TD_PG_LONG_TIMEOUTS` and `TD_PG_SERIAL`
unset. Run from the disposable Effect checkout.

```bash
for n in 5 3; do
  TD_PG_TIMINGS=1 TD_PG_CONCURRENCY=$n bash "$td/tools/effect-pg/run.sh" \
    snapshot "$work/ready" Persistence PgConnection SqlEventJournal 2>&1 | tee "limit-$n.log"
done
node "$td/tools/effect-pg/summary.mjs" --slow-ms 4000 limit-5.log limit-3.log
```

`slowTests` includes cases at or above the threshold, including passing
cases with longer deadlines. `otherTestsMs` counts wall time overlapping
one or more other cases and `peakOtherTests` counts the largest number
of simultaneous peers. With timestamped application readiness events,
`restoreOverlapMs` counts wall time overlapping any successful fixture
startup. Each measure counts overlapping intervals once. Tests can use
different VMs, so overlap alone cannot establish contention.

For a full run with the original deadlines and the three-test limit
that passed all 256 cases on the [v0.5.0 fixture](../../docs/snapshot-benchmarks.md#effect-concurrency-on-the-published-bochs-v050-build),
omit the file names.

```bash
TD_PG_CONCURRENCY=3 TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready"
```

## What changes

The original in-guest initialization attempt reached the ten-minute
setup command timeout. The repeatable path instead uses a stopped host
container to initialize an empty PostgreSQL data directory. It copies
that directory into the guest over 9p and starts a guest Docker container
using that copy. The guest has no live dependency on the host database
or the tar after capture. The seed contains secrets, so keep it private.

The Docker baseline uses Effect's own Testcontainers fixture with its
image cached. The helper disables Ryuk and relies on Effect's explicit
container removal. Check for leftover containers after interrupted runs.
The snapshot run uses a Vitest plugin scoped to the SQL PostgreSQL project
to replace fixture acquisition and release in memory. It disables host
Docker discovery and opens a fresh VM with a distinct loopback port per
fixture. The saved server has the same database, user and `fsync=off`
setting as Effect's container. The snapshot fixture checks readiness with
the host's `pg_isready`. Each release closes the whole VM.

Both runs use one Vitest worker with file parallelism off. By default,
tests within a file run concurrently. Timings include Vitest startup, tests
and cleanup. Fixture durations overlap, so their sum is not wall time.
A valid complete run should show 256 passing tests, 31 starts, 31 removals,
and 31 VM markers for the snapshot run. A timing from a failed run only
measures the portion that ran.

### Guest faults and WASM samples

Set `TD_PG_FAULTS=1` for one `[pg-faults]` record per VM. It reports
guest-wide page faults during the fixture lifetime, including major faults
as a subset. It adds guest commands at both ends, including agent overhead.
Use the same settings on both fixtures. Longer deadlines are useful to
keep cancellation from changing the amount of work. Verify normal deadlines
separately without instrumentation.

```bash
TD_PG_FAULTS=1 TD_PG_CONCURRENCY=3 TD_PG_LONG_TIMEOUTS=1 \
  bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" SqlEventJournal
```

For a named Bochs profile, build the v0.5.0 emulator with Emscripten's
`--emit-symbol-map` in the link flags and copy `bochs.symbols` to the
output directory alongside `bochs.wasm`. The example assumes neighboring
Tinydock and tinydock-bochs checkouts. It leaves the original Dockerfile
and normal Bochs cache alone.

```bash
bochs=$td/../tinydock-bochs
sed -e 's/LDFLAGS="$OPT /LDFLAGS="$OPT --emit-symbol-map /' \
    -e 's/cp bochs.wasm /cp bochs.symbols bochs.wasm /' \
    "$bochs/tinydock/Dockerfile" > "$work/Dockerfile.symbols"
docker build -f "$work/Dockerfile.symbols" -o "$work/symbols" "$bochs"
(
  export TINYDOCK_BOCHS_DIR="$work/symbols"
  node "$td/tools/effect-pg/prepare.mjs" --cold "$work/profile-pg"
  profiles=$(mktemp -d "$work/cpu-XXXXXX")
  status=0
  NODE_OPTIONS="--cpu-prof --cpu-prof-dir=$profiles" TD_PG_CONCURRENCY=5 \
    bash "$td/tools/effect-pg/run.sh" snapshot "$work/profile-pg" PgConnection SqlEventJournal || status=$?
  node "$td/tools/bochs-profile.mjs" "$TINYDOCK_BOCHS_DIR" "$profiles"
  exit "$status"
)
```

Use a profile directory without spaces and Node 26.15.1. Passing profiler
flags through `NODE_OPTIONS` enables collection in the VM workers. The
summary counts WASM self samples under scheduler ticks only. It checks V8
function offsets against the supplied binary. Keep the map and binary
from the same link together. Adding the map can change function order
even when the file size stays identical. Profiling adds overhead, so
use separate runs for timing comparisons.

### Counting Bochs trace links

Use a counter build for diagnostics and a separate build without counters
for timings. Both require their own snapshots. The example uses the same
disposable Effect checkout and paths as the profile procedure above.

```bash
docker build --build-arg TRACE_STATS=1 -f "$bochs/tinydock/Dockerfile" \
  -o "$work/trace-build" "$bochs"
(
  export TINYDOCK_BOCHS_DIR="$work/trace-build"
  TD_PG_JEMALLOC=1 node "$td/tools/effect-pg/prepare.mjs" --cold "$work/trace-pg"
  status=0
  NODE_OPTIONS="--require=$td/tools/bochs-traces.cjs" TD_PG_CONCURRENCY=5 \
    TD_PG_LONG_TIMEOUTS=1 bash "$td/tools/effect-pg/run.sh" snapshot \
    "$work/trace-pg" PgConnection SqlEventJournal >"$work/trace.log" 2>&1 || status=$?
  node "$td/tools/bochs-traces.cjs" "$work/trace.log"
  exit "$status"
)
```

The preload runs only in restored VM workers. It takes the first reading
at the first agent job, subtracting counts saved in the snapshot. It logs
deltas every 250 ms until worker termination, so each worker can omit a
partial final interval. Use sufficiently long workloads. The summary
aggregates all workers in a single log. A dispatch starts a chain in the
CPU loop. A link attempt either uses the cached target (`hit`), finds the
target after a lookup (`relink`), misses the lookup (`miss`), or exits for
an asynchronous event, depth limit or timer. A prefetch can interrupt
the lookup before any outcome is recorded (`unfinished`). The prefetch
counter overlaps outcomes. The CPU loop's `lookupMiss` count includes
lookups following a link miss, so don't add the two miss counts.
