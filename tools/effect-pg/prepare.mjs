// Disposable fixture builder. Feed a stopped PostgreSQL 14 Alpine data tar
// to the guest privately over 9p. No host paths survive capture.
import os from "node:os";
import path from "node:path";
import { SnapshotVM } from "../../lib/snapshot/runtime.mjs";
import { compatibility } from "../../lib/snapshot/format.mjs";
import { Relay } from "../../lib/relay.mjs";
import { dockerClient } from "../../lib/docker-proxy.mjs";
import { fastPull } from "../../lib/fast-pull.mjs";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";

const [seed, dest] = process.argv.slice(2);
if (!seed || !dest || !fs.statSync(seed).isFile() || fs.existsSync(dest)) throw new Error("Expected seed tar and new directory");
const distDir = process.env.TD_DIST || fileURLToPath(new URL("../../dist", import.meta.url));
const manifest = { ...compatibility(distDir), docker: true };
const log = (...args) => console.log(Math.round(performance.now() / 1000), ...args);
const signal = AbortSignal.timeout(1200000);
const relay = new Relay();
let vm;
try {
  await relay.start(signal);
  vm = new SnapshotVM({ distDir, manifest, netUrl: relay.wsUrl });
  vm.on("log", log);
  vm.on("console", bytes => process.stdout.write(bytes));
  signal.addEventListener("abort", () => vm.terminate(), { once: true });
  const { ip } = await vm.start().ready;
  log("Docker ready");
  const { id: rule, host_port: port } = await relay.forwardLocal(ip, 2375);
  const docker = dockerClient(port);
  let last;
  await fastPull({ fromImage: "postgres:14-alpine", vm, docker, signal,
    cacheDir: path.join(os.homedir(), ".cache", "tinydock", "layers"),
    emit({ status }) { if (status !== last) log(status); last = status; } });
  const image = (await docker("GET", "/images/postgres:14-alpine/json")).json.Id;
  log(image);
  if (image !== process.env.PG_IMAGE_ID) throw new Error("Guest and host PostgreSQL image IDs differ");
  async function run(script) {
    const { output, rc } = await vm.run("set -eu\n" + script);
    log(output);
    if (rc) throw new Error("Guest command failed with " + rc);
  }
  const id = vm.shareFile(path.resolve(seed));
  try {
    await run("mkdir /tmp/pgdata; tdio cat file/" + id + " 8388608 | tar -xf - -C /tmp/pgdata; ls -ld /tmp/pgdata; cat /tmp/pgdata/PG_VERSION");
  } finally { vm.unshareFile(id); }
  await run("docker run -d --name pg -e POSTGRES_DB=test -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -v /tmp/pgdata:/var/lib/postgresql/data -p 25432:5432 postgres:14-alpine postgres -c fsync=off");
  // Give the emulated daemon a chance to finish container startup.
  // Bound both CLI calls so a stalled probe can reach the retry loop.
  await sleep(3500);
  for (let i = 0; i < 30; i++) {
    const { output, rc } = await vm.run("timeout 15 docker logs --tail 4 pg; " +
      "timeout 20 docker exec pg pg_isready -h 127.0.0.1 -U test -d test");
    log(output);
    if (!rc) break;
    // Right after `docker run` the state can lag; fail only once it has stopped.
    const state = (await docker("GET", "/containers/pg/json")).json?.State;
    if (i === 29 || ["exited", "dead"].includes(state?.Status)) {
      throw new Error(`PostgreSQL unavailable (container ${state?.Status ?? "unknown"})`);
    }
    await sleep(1000);
  }
  await run('docker exec pg psql -X -U test -d test -v ON_ERROR_STOP=1 -Atc "SELECT version(); SHOW fsync; CHECKPOINT;"');
  await relay.unforward(rule);
  // Give the guest time to finish background work after CHECKPOINT and
  // docker exec. Capturing immediately can delay the first restored query.
  await sleep(2000);
  log("Captured", (await vm.capture(dest, signal)).id);
} finally {
  await vm?.terminate();
  await relay.stop();
}
