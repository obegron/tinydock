#!/usr/bin/env bash
# Single-node Garage v2.6.0 with disposable keys and no persistent volumes.
set -euo pipefail
image=dxflrs/garage@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013
config=$(mktemp)
cleanup() {
  if [[ -n ${server:-} ]]; then docker rm -f -v "$server" >/dev/null; fi
  rm -f "$config"
}
server=
trap cleanup EXIT
cat > "$config" <<CONFIG
metadata_dir = "/tmp/meta"
data_dir = "/tmp/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"
[s3_api]
s3_region = "garage"
api_bind_addr = "0.0.0.0:3900"
CONFIG
server=$(docker run -d -p 127.0.0.1::3900 -v "$config:/etc/garage.toml:ro" "$image")
garage() { docker exec "$server" /garage "$@"; }
for attempt in {1..30}; do
  if garage status >/dev/null 2>&1; then break; fi
  if [[ $attempt == 30 ]]; then docker logs "$server"; exit 1; fi
  sleep 1
done
node_id=$(garage node id -q)
garage layout assign -z test -c 1G "${node_id%%@*}"
garage layout apply --version 1
garage bucket create tinydock
export S3_TEST_ID="GK$(openssl rand -hex 12)"
export S3_TEST_SECRET
S3_TEST_SECRET=$(openssl rand -hex 32)
garage key import --yes -n snapshot-test "$S3_TEST_ID" "$S3_TEST_SECRET" >/dev/null
garage bucket allow --read --write tinydock --key snapshot-test
address=$(docker port "$server" 3900/tcp)
node tools/snapshot-integration.mjs "${address##*:}" --garage
