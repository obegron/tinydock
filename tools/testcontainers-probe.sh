#!/usr/bin/env bash
# Install the consumer in isolation so tinydock stays independent of its SDK.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm install --prefix "$work" --ignore-scripts --no-audit --no-fund testcontainers@11.14.0
cp tools/testcontainers-probe.mjs "$work/suite.mjs"
node bin/tinydock.mjs snapshot save "$work/docker" --docker --pull testcontainers/ryuk:0.14.0 \
  --exec 'set -e
    cd /
    tar -cf - bin/busybox lib/ld-musl-x86_64.so.1 | docker import - tinydock-probe:1'
for round in 1 2; do
  echo "Testcontainers restore $round"
  node bin/tinydock.mjs snapshot test "$work/docker" -- node --test "$work/suite.mjs"
done
