#!/usr/bin/env bash
# All 256 tests in about 47 s on 8 cores (16 threads). Run from the checkout:
#   TINYDOCK_JIT=1 divided.sh SNAPSHOT_DIR
# The same tests as "run.sh snapshot", unchanged. The groups of the two slowest
# files run in processes of their own, because Vitest runs them one after another.
# Logs are in divided-*.log. TD_PG_CONCURRENCY=3 is no faster and misses 5 s limits.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export TD_PG_CONCURRENCY=${TD_PG_CONCURRENCY:-2} TD_PG_TIMINGS=1
snapshot=$(realpath -e "${1:?Expected a PostgreSQL snapshot}") || exit 2
tests=packages/sql/pg/test encrypted=SqlEventLogServerEncrypted persistence=Persistence
failed=$(mktemp); trap 'rm -f "$failed"' EXIT
# group NAME WORKERS PATTERN TEST_FILE...: PATTERN chooses tests by name
group() {
  local name=$1 workers=$2 pattern=$3; shift 3
  TD_PG_FILES=$workers TD_PG_PATTERN=$pattern bash "$here/run.sh" snapshot "$snapshot" "$@" > "divided-$name.log" 2>&1 || echo "$name" >> "$failed"
}
others=()
for f in "$tests"/*.integration.test.ts; do
  f=$(basename "$f" .integration.test.ts)
  [[ $f == "$encrypted" || $f == "$persistence" ]] || others+=("$f")
done
SECONDS=0
# The longest first. Not all at once: the computer would be full at the start
# and half idle at the end.
group batch 1 "$encrypted storage" "$encrypted" &
group compaction 1 "$encrypted compaction" "$encrypted" &
{ group replication 1 "^Encrypted " "$encrypted"; group persistence 1 '^(?!.*PersistedQueue \(sql-pg\))' "$persistence"; } &
{ sleep 1; group queue 1 'PersistedQueue \(sql-pg\)' "$persistence"; } &
{ sleep 2; group others 2 "" "${others[@]}"; } &
wait
passed=$(cat divided-{batch,compaction,replication,persistence,queue,others}.log | grep -aE '^ +Tests ' | grep -oE '[0-9]+ passed' | awk '{s += $1} END {print s + 0}')
echo "$passed tests passed in $SECONDS s"
if [[ -s $failed ]]; then
  echo "Failed: $(paste -sd' ' "$failed")"
  grep -ahE '^ FAIL' $(sed 's/.*/divided-&.log/' "$failed") | sort -u
  exit 1
fi
