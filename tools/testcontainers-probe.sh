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
    tar -cf - bin/busybox lib/ld-musl-x86_64.so.1 | docker import - tinydock-probe:1
    # crun 1.28 ignores --pid=host when Docker also asks for a time namespace.
    [ "$(docker run --rm --pid=host tinydock-probe:1 /bin/busybox readlink /proc/self/ns/pid)" = "$(readlink /proc/self/ns/pid)" ]
    [ "$(docker run --rm tinydock-probe:1 /bin/busybox readlink /proc/self/ns/pid)" != "$(readlink /proc/self/ns/pid)" ]'
suite=(node bin/tinydock.mjs snapshot test "$work/docker" -- node --test "$work/suite.mjs")
echo "Testcontainers restore, default settings"
env -u TESTCONTAINERS_RYUK_DISABLED "${suite[@]}"
echo "Testcontainers restore, with Ryuk"
TESTCONTAINERS_RYUK_DISABLED=false EXPECT_RYUK=1 "${suite[@]}"
echo "One VM per test"
SNAPSHOT="$work/docker" node --test tools/native-probe.mjs
