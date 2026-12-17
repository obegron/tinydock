// Disposable fixture builder. Feed a stopped PostgreSQL 14 Alpine data tar
// to the guest privately over 9p. No host paths survive capture.
// TD_PG_WARM=N captures N warm connections for each client the Effect tests
// and probes use (Effect's PgPool and postgres.js). Run from the Effect
// workspace so those clients resolve.
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { SnapshotVM } from "../../lib/snapshot/runtime.mjs";
import { compatibility } from "../../lib/snapshot/format.mjs";
import { Relay } from "../../lib/relay.mjs";
import { dockerClient } from "../../lib/docker-proxy.mjs";
import { fastPull } from "../../lib/fast-pull.mjs";
import { captureWarm, parseWarmOption } from "../../lib/snapshot/warm.mjs";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";

const [seed, dest] = process.argv.slice(2);
if (!seed || !dest || !fs.statSync(seed).isFile() || fs.existsSync(dest)) throw new Error("Expected seed tar and new directory");
const distDir = process.env.TD_DIST || fileURLToPath(new URL("../../dist", import.meta.url));
const manifest = { ...compatibility(distDir), docker: true };
const log = (...args) => console.log(Math.round(performance.now() / 1000), ...args);
const signal = AbortSignal.timeout(1200000);
const warm = process.env.TD_PG_WARM ? parseWarmOption({ port: 25432, connections: Number(process.env.TD_PG_WARM), learn }, true) : [];

// Connect once with each client so tdwarm records its startup packet.
async function learn({ host, port }) {
  const req = createRequire(path.resolve("packages/sql/pg/package.json"));
  const { PgPool } = await import(req.resolve("@effect/sql-pg"));
  const { Effect, Redacted } = await import(req.resolve("effect"));
  const url = Redacted.make(`postgres://test:test@${host}:${port}/test`);
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const pool = yield* PgPool.make({ url, maxConnections: 1 });
    yield* (yield* pool.get).query("select 1");
  })));
  const { default: postgres } = req("postgres");
  const sql = postgres({ host, port, username: "test", password: "test", database: "test", max: 1, prepare: false });
  try { await sql.unsafe("select 1"); } finally { await sql.end({ timeout: 1 }); }
}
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
  for (let i = 0; i < 30; i++) {
    const { output, rc } = await vm.run("docker logs --tail 4 pg; docker exec pg pg_isready -h 127.0.0.1 -U test -d test");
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
  const warmed = await captureWarm(warm, {
    docker,
    run: async script => {
      const { output, rc } = await vm.run("set -eu\n" + script);
      if (rc) throw new Error(`Guest command failed with ${rc}: ${output}`);
      return output;
    },
    forward: async vmPort => {
      const { id, host_port } = await relay.forwardLocal(ip, vmPort);
      return { id, port: host_port };
    },
    unforward: id => relay.unforward(id),
    wait: promise => promise,
    log,
  });
  await relay.unforward(rule);
  log("Captured", (await vm.capture(dest, signal, { warm: warmed })).id);
} finally {
  await vm?.terminate();
  await relay.stop();
}
