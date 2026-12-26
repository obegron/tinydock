// Exercise a disposable snapshot created with postgres-setup.sh.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const dir = process.argv[2];
if (!dir) throw new Error("Usage: node tools/postgres-probe.mjs SNAPSHOT_DIR [HOST_PORT] [PACK_DIGEST]");
const cli = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));
const port = process.argv[3] || "25432";
const packed = process.argv[4] ? ["--pack-digest", process.argv[4]] : [];
const publish = port === "25432" ? [] : ["--map", port + ":25432"];

async function probe(write) {
  const started = performance.now();
  const child = spawn(process.execPath, [cli, "restore", dir, ...packed, ...publish], { stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(child, "exit");
  const ready = Promise.withResolvers();
  let forwarded = false, api;
  function check() { if (forwarded && api) ready.resolve(api); }
  createInterface({ input: child.stdout }).on("line", line => {
    api = /^export DOCKER_HOST=tcp:\/\/127\.0\.0\.1:(\d+)$/.exec(line)?.[1];
    check();
  });
  createInterface({ input: child.stderr }).on("line", line => {
    console.error(line);
    if (line.endsWith(` forward 127.0.0.1:${port}/tcp -> pg`)) forwarded = true;
    if (line.includes("cannot forward")) ready.reject(new Error(line));
    check();
  });
  const timer = setTimeout(() => ready.reject(new Error("Timed out waiting for PostgreSQL forwarding")), 60000);
  exit.then(() => ready.reject(new Error("VM exited before forwarding PostgreSQL")));
  try {
    const apiPort = await ready.promise;
    const res = await fetch(`http://127.0.0.1:${apiPort}/containers/pg/json`, { signal: AbortSignal.timeout(10000) });
    assert.equal(res.status, 200);
    const pg = await res.json();
    assert.equal(pg.Config.Image, "postgres:17-alpine");
    const password = pg.Config.Env.find(s => s.startsWith("POSTGRES_PASSWORD="))?.split("=")[1];
    assert.ok(password);
    function sql(query) {
      return execFileSync("psql", [
        "-X", "-w", "-qAt", "-h", "127.0.0.1", "-p", port, "-U", "postgres",
        "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", query,
      ], {
        encoding: "utf8", timeout: 30000,
        env: { PATH: process.env.PATH, PGPASSWORD: password, PGCONNECT_TIMEOUT: "10", PGSSLMODE: "disable" },
      }).trim();
    }
    const identity = sql("SELECT current_setting('server_version'), pg_postmaster_start_time(), (SELECT system_identifier FROM pg_control_system())");
    console.log(`First host SQL response after ${((performance.now() - started) / 1000).toFixed(3)}s: ${identity}`);
    const rows = "SELECT id, label FROM snapshot_probe ORDER BY id";
    assert.equal(sql(rows), "1|saved");
    if (write) {
      sql("BEGIN; UPDATE snapshot_probe SET label='changed' WHERE id=1; INSERT INTO snapshot_probe VALUES (2,'new'); COMMIT;");
      assert.equal(sql(rows), "1|changed\n2|new");
      console.log("Verified committed update and insert from a new connection");
    } else {
      console.log("Verified the original row and absence of the inserted row");
    }
    return identity;
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 10000);
    await exit;
    clearTimeout(kill);
  }
}

const first = await probe(true);
await sleep(250);
assert.equal(await probe(false), first);
console.log("PostgreSQL snapshot checks passed");
