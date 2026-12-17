#!/usr/bin/env bash
# Export a clean, stopped database without exposing a host port.
set -euo pipefail
umask 077
set -C
out=${1:?Expected a new tar path}
image=$(docker image inspect postgres:14-alpine --format '{{.Id}}')
pg=$(docker run -d -e POSTGRES_DB=test -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test "$image" postgres -c fsync=off)
trap 'docker rm -fv "$pg" >/dev/null' EXIT
for i in {1..30}; do
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U test -d test; then break; fi
  sleep 1
done
docker exec -e PGPASSWORD=test "$pg" psql -U test -h 127.0.0.1 -Atc 'select version()' --no-password
docker stop -t 30 "$pg"
docker cp "$pg":/var/lib/postgresql/data/. - > "$out"
