// Initialize PostgreSQL 14 Alpine inside the VM or supply a stopped data
// archive privately over 9p. No host paths survive capture.
import { execFile } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { SnapshotVM } from "../../lib/snapshot/runtime.mjs";
import { compatibility } from "../../lib/snapshot/format.mjs";
import { Relay } from "../../lib/relay.mjs";
import { dockerClient } from "../../lib/docker-proxy.mjs";
import { closeRelayConnections } from "../../lib/snapshot/network.mjs";
import { fastPull } from "../../lib/fast-pull.mjs";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";
import { waitForPostgres } from "./readiness.mjs";

const [seed, dest] = process.argv.slice(2);
const cold = seed === "--cold";
if (!seed || !dest || (!cold && !fs.statSync(seed).isFile()) || fs.existsSync(dest)) {
  throw new Error("Expected seed tar or --cold and a new directory");
}
const distDir = process.env.TINYDOCK_DIST || fileURLToPath(new URL("../../dist", import.meta.url));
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
  // One agent for every Docker API call, destroyed before capture.
  const agent = new http.Agent({ keepAlive: true });
  const docker = dockerClient(port, agent);
  let last;
  await fastPull({ fromImage: "postgres:14-alpine", vm, docker, signal,
    cacheDir: path.join(os.homedir(), ".cache", "tinydock", "layers"),
    emit({ status }) { if (status !== last) log(status); last = status; } });
  const image = (await docker("GET", "/images/postgres:14-alpine/json")).json.Id;
  log(image);
  if ((!cold || process.env.PG_IMAGE_ID) && image !== process.env.PG_IMAGE_ID) {
    throw new Error("Guest and host PostgreSQL image IDs differ");
  }
  async function run(script) {
    const { output, rc } = await vm.run("set -eu\n" + script);
    log(output);
    if (rc) throw new Error("Guest command failed with " + rc);
  }
  if (cold) {
    await run("mkdir /tmp/pgdata");
  } else {
    const id = vm.shareFile(path.resolve(seed));
    try {
      await run("mkdir /tmp/pgdata; tdio cat file/" + id + " 8388608 | tar -xf - -C /tmp/pgdata; ls -ld /tmp/pgdata; cat /tmp/pgdata/PG_VERSION");
    } finally { vm.unshareFile(id); }
  }
  // Opt-in: musl returns freed blocks to the kernel after almost every
  // statement, and each later page fault is slow under emulation.
  // jemalloc keeps them for reuse. Installing it needs guest network access.
  const jemalloc = process.env.TD_PG_JEMALLOC === "1";
  let pgImage = "postgres:14-alpine", preload = "";
  if (jemalloc) {
    await run("docker run --name jm postgres:14-alpine apk add -q --no-cache jemalloc; docker commit jm pg-jemalloc; docker rm jm");
    pgImage = "pg-jemalloc";
    preload = "-e LD_PRELOAD=/usr/lib/libjemalloc.so.2 ";
  }
  log("Starting PostgreSQL", cold ? "cold" : "seeded");
  await run("docker run -d --name pg " + preload + "-e POSTGRES_DB=test -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -v /tmp/pgdata:/var/lib/postgresql/data -p 25432:5432 " + pgImage + " postgres -c fsync=off");
  // Exercise the same TCP path as the restored tests. Host deadlines
  // still fire when a guest Docker CLI or its timeout process stalls.
  const pg = await relay.forwardLocal(ip, 25432);
  try {
    const execute = promisify(execFile);
    const args = ["-XwAt", "-h", "127.0.0.1", "-p", String(pg.host_port),
      "-U", "test", "-d", "test", "-v", "ON_ERROR_STOP=1"];
    const options = { signal, timeout: 10000,
      env: { PATH: process.env.PATH, PGPASSWORD: "test", PGSSLMODE: "disable" } };
    log("Waiting for PostgreSQL through the relay");
    const version = await waitForPostgres({
      signal, log, timeoutMs: cold ? 300000 : 60000,
      query: signal => execute("psql", [...args, "-c", "SELECT version()"], { ...options, signal }),
      async inspect(signal) {
        const response = await docker("GET", "/containers/pg/json", undefined, signal);
        if (response.status !== 200) throw new Error("Container inspection failed with " + response.status);
        return response.json.State;
      },
    });
    log(version.stdout.trim());
    const { stdout } = await execute("psql", [...args, "-c", "SHOW fsync", "-c", "CHECKPOINT"], options);
    log(stdout.trim());
    const maps = await execute("psql", [...args, "-c",
      "SELECT pg_read_file('/proc/self/maps') LIKE '%libjemalloc%'"], options);
    if ((maps.stdout.trim() === "t") !== jemalloc) throw new Error("Unexpected PostgreSQL allocator");
    log(jemalloc ? "PostgreSQL backend uses jemalloc" : "PostgreSQL backend uses musl malloc");
  } finally { await relay.unforward(pg.id); }
  const list = await docker("GET", "/containers/json", undefined, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
  if (list.status !== 200 || !list.json.some(c => c.Names.includes("/pg") &&
      c.Ports.some(p => p.PublicPort === 25432 && p.Type === "tcp"))) {
    throw new Error("PostgreSQL port missing from the Docker container list");
  }
  log("Verified Docker port mapping");
  agent.destroy();
  await relay.unforward(rule);
  await closeRelayConnections(vm);
  // Give the guest time to finish background work after CHECKPOINT and
  // client shutdown. Capturing immediately can delay the first restored query.
  await sleep(2000);
  log("Captured", (await vm.capture(dest, signal)).id);
} finally {
  await vm?.terminate();
  await relay.stop();
}
