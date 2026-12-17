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

The builder checks that the image IDs match. It uses the checkout's
`dist/` unless you set `TD_DIST`. Append file stems such as
`PgMigrator StartupParameters` to either run command for a smaller sample.
Keep the snapshot in a private location and delete the disposable archive
and guest when finished. The snapshot contains credentials and memory.

To time a short run, enable phase events on stderr. The fixture records
the host port on each event to distinguish concurrent restores. The final
phase includes the host `pg_isready` check. The first SQL query runs later.

```bash
TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" PgMigrator 2>&1 | tee migration.log
node "$td/tools/effect-pg/summary.mjs" migration.log
```

The summary includes `medianDecodePartsMs` when the log contains detailed
decode events. To compare packed restores, first pack the same guest and
pass the trusted revision printed by the pack command as `TD_PG_PACK_DIGEST`.

```bash
node "$td/bin/tinydock.mjs" snapshot pack "$work/ready" "$work/packed" > "$work/pack.json"
pin=$(node -p "require('./pack.json').revision")
TD_PG_PACK_DIGEST="$pin" TD_PG_TIMINGS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/packed" PgMigrator 2>&1 | tee packed.log
node "$td/tools/effect-pg/summary.mjs" migration.log packed.log
```

Run this separate diagnostic if the unchanged suite hits time limits.
It increases the Vitest default from 5 to 30 seconds and the explicit
65,536-ID batch deadline from 60 to 300 seconds. It keeps all assertions,
workload sizes and application-level timeouts intact.

```bash
TD_PG_LONG_TIMEOUTS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready" 2>&1 | tee longer.log
node "$td/tools/effect-pg/summary.mjs" longer.log
```

For the concurrency comparison, set `TD_PG_SERIAL=1` on both commands.
This passes `--maxConcurrency=1` to Vitest. Fixture setup can still overlap.

```bash
TD_PG_SERIAL=1 TD_PG_LONG_TIMEOUTS=1 bash "$td/tools/effect-pg/run.sh" snapshot "$work/ready"
TD_PG_SERIAL=1 bash "$td/tools/effect-pg/run.sh" docker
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

Both runs use one Vitest worker with file parallelism off. Tests within
a file can still run concurrently. Timings include Vitest startup, tests
and cleanup. Fixture durations overlap, so their sum is not wall time.
A valid complete run should show 256 passing tests, 31 starts, 31 removals,
and 31 VM markers for the snapshot run. A timing from a failed run only
measures the portion that ran.
