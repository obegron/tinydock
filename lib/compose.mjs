// Docker Compose inside the VM. The VM has a small script in its place, which asks for
// the program when somebody uses it. This computer downloads it once, so it also works
// in a VM without a network.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const COMPOSE = {
  version: "5.8.1",
  sha256: "cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359",
  url: "https://github.com/docker/compose/releases/download",
};

let running;
// The program for the VM, downloaded and checked at its first use.
export function resolveCompose(options) {
  return running ??= find(options).finally(() => { running = undefined; });
}

async function find({ cacheBase = path.join(os.homedir(), ".cache", "tinydock", "compose"), release = COMPOSE } = {}) {
  const file = path.join(cacheBase, `docker-compose-${release.version}`);
  if (fs.existsSync(file)) return file;
  const url = `${release.url}/v${release.version}/docker-compose-linux-x86_64`, response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer()), have = crypto.createHash("sha256").update(data).digest("hex");
  if (have !== release.sha256) throw new Error(`checksum mismatch (got ${have}, want ${release.sha256})`);
  fs.mkdirSync(cacheBase, { recursive: true });
  const part = `${file}.${process.pid}.part`;
  try {
    fs.writeFileSync(part, data);
    fs.renameSync(part, file);
  } finally { fs.rmSync(part, { force: true }); }
  return file;
}

const PLUGIN = "/usr/local/lib/docker/cli-plugins/docker-compose";
const SCRIPT = `#!/bin/sh
# Docker Compose comes from tinydock at its first use, and then takes the place of this file.
if [ "$1" = docker-cli-plugin-metadata ]; then
  echo '{"SchemaVersion":"0.1.0","Vendor":"Docker Inc.","Version":"v${COMPOSE.version}","ShortDescription":"Docker Compose"}'
  exit
fi
said=
while :; do
  state=$(tdio cat compose 2>&1)
  case "$state" in
    ready) break ;;
    wait) [ "$said" ] || echo "tinydock: getting Docker Compose ${COMPOSE.version}, once" >&2; said=1; sleep 1 ;;
    *) echo "tinydock: cannot get Docker Compose: $state" >&2; exit 1 ;;
  esac
done
new=${PLUGIN}.$$
if tdio cat file/compose 8388608 >$new && chmod 755 $new && mv $new ${PLUGIN}; then exec ${PLUGIN} "$@"; fi
rm -f $new
echo "tinydock: cannot store Docker Compose" >&2
exit 1`;

// A line for the VM's shell. It keeps what is there, and does nothing without Docker.
export const offerCompose = `if [ ! -e ${PLUGIN} ] && command -v docker >/dev/null; then mkdir -p ${path.posix.dirname(PLUGIN)} && cat > ${PLUGIN}.new$$ <<'TINYDOCK' && chmod 755 ${PLUGIN}.new$$ && mv ${PLUGIN}.new$$ ${PLUGIN}
${SCRIPT}
TINYDOCK
fi`;
