#!/usr/bin/env bash
# Disposable host test: PostgreSQL 14 Alpine with tdwarm inside the container.
set -euo pipefail
# Usage: tools/tdwarm-host-test.sh PATH_TO_STATIC_TDWARM
bin=$(realpath -e "${1:?Expected the static tdwarm binary}")
name=tdwarm-test-$$
docker run -d --name "$name" -e POSTGRES_DB=test -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test \
  -p 127.0.0.1::6432 -p 127.0.0.1::5432 postgres:14-alpine postgres -c fsync=off >/dev/null
trap 'docker rm -fv "$name" >/dev/null' EXIT
for i in $(seq 1 60); do docker exec "$name" pg_isready -q -h 127.0.0.1 -U test && break; sleep 0.5; done
sleep 1
for i in $(seq 1 60); do docker exec "$name" pg_isready -q -h 127.0.0.1 -U test && break; sleep 0.5; done
docker cp "$bin" "$name":/usr/local/bin/tdwarm >/dev/null
docker exec -d -u postgres "$name" sh -c 'tdwarm serve --listen 0.0.0.0:6432 --control /tmp/tdwarm.sock --learn 2>/tmp/tdwarm.log'
sleep 0.5
proxy=$(docker port "$name" 6432/tcp | head -1 | cut -d: -f2)
direct=$(docker port "$name" 5432/tcp | head -1 | cut -d: -f2)
echo "proxy=$proxy direct=$direct"
export PGHOST=127.0.0.1 PGUSER=test PGDATABASE=test PGSSLMODE=disable PGGSSENCMODE=disable
q() { PGPASSWORD=$1 psql -X -p "$2" -Atc "$3" 2>&1 || true; }
echo "== learn: forwarded connection"; q test "$proxy" "select 'forwarded ok', inet_client_addr()"
echo "== warm 3"; docker exec "$name" tdwarm ctl /tmp/tdwarm.sock "warm 3"
docker exec "$name" tdwarm ctl /tmp/tdwarm.sock "learn off" >/dev/null
echo "== warm hit"; q test "$proxy" "select 'warm ok', pg_backend_pid(), inet_client_addr(), current_setting('application_name')"
echo "== wrong password via proxy";  q wrong "$proxy" "select 1"
echo "== wrong password direct";     q wrong "$direct" "select 1"
echo "== missing db via proxy";      PGPASSWORD=test psql -X -p "$proxy" -d nosuchdb -Atc "select 1" 2>&1 || true
echo "== missing db direct";         PGPASSWORD=test psql -X -p "$direct" -d nosuchdb -Atc "select 1" 2>&1 || true
echo "== other startup params (cold, proxy auth)"; PGOPTIONS="-c lock_timeout=2345" PGPASSWORD=test psql -X -p "$proxy" -Atc "show lock_timeout" 2>&1
echo "== pg_isready via proxy"; pg_isready -h 127.0.0.1 -p "$proxy" -U test -d test
echo "== cancel via proxy (warm backend)"
PGPASSWORD=test psql -X -p "$proxy" -Atc "select pg_sleep(30)" > /tmp/tdwarm-cancel.$$ 2>&1 &
psql_pid=$!
sleep 1.5
kill -INT "$psql_pid"; wait "$psql_pid" || true
cat /tmp/tdwarm-cancel.$$; rm -f /tmp/tdwarm-cancel.$$
echo "== stats"; docker exec "$name" tdwarm ctl /tmp/tdwarm.sock stats
echo "== log"; docker exec "$name" cat /tmp/tdwarm.log
