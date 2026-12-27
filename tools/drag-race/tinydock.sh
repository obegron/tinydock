#!/bin/sh
# tinydock from npm, or of this commit with VERSION=source
set -e
if [ "$VERSION" = source ]; then
  here=$(cd "$(dirname "$0")/../.." && pwd)
  (cd "$here" && npm ci --omit=dev --silent --no-audit --no-fund)
  exec node "$here/bin/tinydock.mjs" "$@"
fi
exec npx -y "tinydock@${VERSION:-latest}" "$@"
