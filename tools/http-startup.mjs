// A registry-free startup comparison. Use the same BusyBox from build.sh
// for a disposable HTTP server on host Docker and in the snapshotted VM.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { restore, save } from "../lib/index.mjs";
import { freePort } from "../lib/relay.mjs";

const [mode, dir] = process.argv.slice(2);
const responder = String.raw`#!/bin/busybox sh
read -r request
while read -r line; do [ "$line" = "$(printf '\r')" ] && break; done
printf "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n"
case "$request" in GET*) printf ok;; esac`;
const prepare = `cat >/respond <<'END'
${responder}
END
chmod +x /respond`;
const server = "/bin/busybox nc -lk -p 80 -e /respond";

async function measure(port, start) {
  const before = performance.now();
  const close = await start();
  const started = performance.now();
  try {
    const signal = AbortSignal.timeout(10000);
    let response;
    for (;;) {
      try {
        response = await fetch(`http://127.0.0.1:${port}/health`, { signal });
        break;
      } catch (error) {
        if (signal.aborted || error.cause?.code !== "ECONNREFUSED") throw error;
        await sleep(10, undefined, { signal });
      }
    }
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok");
    console.log(JSON.stringify({ mode, startMs: Math.round(started - before),
      firstResponseMs: Math.round(performance.now() - before) }));
  } finally { await close?.(); }
}

if (mode === "save" && dir) {
  await save(dir, { docker: true, exec: `set -eu
cd /
${prepare}
tar -cf - bin/busybox lib/ld-musl-x86_64.so.1 respond | docker import - probe:1
docker run -d -p 20800:80 probe:1 ${server}
sleep 1
test "$(wget -T 10 -qO- http://127.0.0.1:20800/health)" = ok` });
} else if (mode === "restore" && dir) {
  const port = await freePort();
  await measure(port, async () => {
    const vm = await restore(dir, { publish: [port + ":20800"] });
    return vm.close;
  });
} else if (mode === "docker" && !dir) {
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  const port = await freePort();
  const id = docker("create", "--pull=never", "-p", `127.0.0.1:${port}:80`,
    "tinydock-rootfs", "sh", "-ec", prepare + "\nexec " + server);
  try {
    await measure(port, () => { docker("start", id); });
  } finally { docker("rm", "-f", id); }
} else {
  throw new Error("Usage: node tools/http-startup.mjs save DIR | restore DIR | docker");
}
