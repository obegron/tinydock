#!/bin/sh
# Runs inside the guest, after postgres:17-alpine has been loaded.
set -eu
password=$(cat /proc/sys/kernel/random/uuid)
docker run -d --name pg -e POSTGRES_PASSWORD="$password" -p 25432:5432 postgres:17-alpine >/dev/null
# Only the final server listens on TCP. The init server uses a Unix socket.
until docker exec pg pg_isready -q -h 127.0.0.1 -U postgres; do
    if [ "$(docker inspect -f '{{.State.Running}}' pg)" != true ]; then
        docker logs pg
        exit 1
    fi
    sleep 2
done
docker exec -i pg psql -X -U postgres -v ON_ERROR_STOP=1 -At <<'SQL'
CREATE TABLE snapshot_probe (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO snapshot_probe VALUES (1, 'saved');
CHECKPOINT;
SELECT version(), pg_postmaster_start_time();
SQL
