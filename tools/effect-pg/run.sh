#!/usr/bin/env bash
# Run from a disposable, dependency-installed Effect checkout. See README.md.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export EFFECT_INTEGRATION_TESTS=1 TESTCONTAINERS_RYUK_DISABLED=true PG_LIFECYCLE_DIAGNOSTICS=1
args=()
case ${1:-} in
  docker)
    if [[ -v TD_PG_CONCURRENCY ]]; then
      echo "TD_PG_CONCURRENCY requires the snapshot Vitest config" >&2
      exit 2
    fi
    shift ;;
  snapshot)
    export TD_PG_FIXTURE="$here/fixture.mjs"
    TD_PG_SNAPSHOT=$(realpath -e "${2:?Expected a PostgreSQL snapshot}")
    export TD_PG_SNAPSHOT
    # Fail if the test tries to create a container on the host.
    export DOCKER_HOST="unix://$PWD/no-docker.sock"
    args=(--config td.config.ts)
    if [[ ${TD_PG_LONG_TIMEOUTS:-0} == 1 ]]; then
      echo "Diagnostic run with 30s default and 300s large batch deadlines" >&2
      args+=(--testTimeout=30000)
    fi
    shift 2 ;;
  *) echo "Usage: $0 docker | snapshot SNAPSHOT_DIR [TestName ...]" >&2; exit 2 ;;
esac
# One test file at a time keeps timings comparable. TD_PG_FILES runs several.
parallel=(--maxWorkers=1 --no-file-parallelism)
if [[ -v TD_PG_FILES ]]; then parallel=(--maxWorkers="$TD_PG_FILES"); fi
if [[ ${TD_PG_TIMINGS:-0} == 1 ]]; then
  args+=(--reporter=default --reporter="$here/reporter.mjs")
fi
if [[ ${TD_PG_SERIAL:-0} == 1 ]]; then
  # Effect enables sequence.concurrent. Vitest 5.1.2 still ran five tests
  # at once in the sql-pg project with the CLI concurrency limit alone.
  echo "Diagnostic run with serial test scheduling" >&2
  args+=(--sequence.concurrent=false --maxConcurrency=1)
fi
if [[ -n ${TD_PG_PATTERN:-} ]]; then args+=(-t "$TD_PG_PATTERN"); fi
files=()
for name in "$@"; do
  [[ $name =~ ^[A-Za-z0-9]+$ ]] || exit 2
  files+=("packages/sql/pg/test/$name.integration.test.ts")
done
if (( ! ${#files[@]} )); then files=(packages/sql/pg/test/*.integration.test.ts); fi
time node node_modules/vitest/vitest.mjs run --project @effect/sql-pg \
  "${parallel[@]}" --no-passWithNoTests "${args[@]}" "${files[@]}"
