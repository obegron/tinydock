#!/usr/bin/env bash
# RustFS 1.0.7, pinned to the tested docker.io/rustfs/rustfs:latest digest.
set -euo pipefail
image=docker.io/rustfs/rustfs@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c
export S3_TEST_ID S3_TEST_SECRET
S3_TEST_ID=$(openssl rand -hex 10)
S3_TEST_SECRET=$(openssl rand -hex 20)
server=$(docker run -d -p 127.0.0.1::9000 -e RUSTFS_ACCESS_KEY="$S3_TEST_ID" \
  -e RUSTFS_SECRET_KEY="$S3_TEST_SECRET" -e RUSTFS_CONSOLE_ENABLE=false "$image")
trap 'docker rm -f -v "$server" >/dev/null' EXIT
address=$(docker port "$server" 9000/tcp)
curl --fail --silent --show-error --retry 20 --retry-delay 1 --retry-all-errors \
  --aws-sigv4 aws:amz:us-east-1:s3 -u "$S3_TEST_ID:$S3_TEST_SECRET" \
  -X PUT -H 'Content-Length: 0' "http://$address/tinydock"
if [[ ${1:-} == --packs ]]; then
  node tools/snapshot-pack-probe.mjs "${address##*:}" "${@:2}"
else
  node tools/snapshot-integration.mjs "${address##*:}" --rustfs
fi
