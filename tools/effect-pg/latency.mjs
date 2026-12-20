// Run from the disposable Effect checkout against its local PostgreSQL snapshot.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { restore } from "../../lib/index.mjs";
import { freePort, RELAY_PROFILE } from "../../lib/relay.mjs";

const [snapshot, mode = "default"] = process.argv.slice(2);
if (!snapshot || !["default", "ack", "off", "local", "bulk", "clock", "connect", "probe"].includes(mode)) {
  throw new Error("Usage: node latency.mjs SNAPSHOT [default|ack|off|local|bulk|clock|connect|probe]");
}
const { default: postgres } = createRequire(path.resolve("packages/sql/pg/package.json"))("postgres");
// Isolated process per experiment. Leave Tinydock's normal settings alone.
if (mode === "ack") RELAY_PROFILE.TCP_ACK_DELAY_MS = "0";
if (mode === "off") RELAY_PROFILE.TCP_PACING_MODE = "off";
// The server-side loop and the notification listener can both be silent
// for longer than the relay's default 45 s idle timeout.
if (mode === "bulk") RELAY_PROFILE.REVERSE_TCP_IDLE_TIMEOUT_MS = "600000";

async function sample(count, fn) {
  const values = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await fn();
    values.push(Number((performance.now() - start).toFixed(3)));
  }
  return values;
}

// Compare elapsed times, independent of the guest's initial wall-clock offset.
// The midpoint bounds the timestamp uncertainty to half the round trip.
async function clockProbe(sql) {
  async function stamp() {
    const before = performance.now();
    const [{ ms }] = await sql.unsafe("SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms");
    const after = performance.now();
    return { guest: Number(ms), host: (before + after) / 2, uncertainty: (after - before) / 2 };
  }
  await stamp(); // Establish the connection outside the measurement.
  const rows = [];
  for (const load of ["idle", "paced", "saturated"]) {
    const start = await stamp();
    const cpu = process.cpuUsage();
    let queries = 0;
    if (load === "idle") await sleep(3000);
    else while (performance.now() - start.host < 3000) {
      assert.equal((await sql.unsafe("SELECT 1 AS n"))[0].n, 1);
      queries++;
      if (load === "paced") await sleep(Math.max(0, start.host + queries * 50 - performance.now()));
    }
    const end = await stamp();
    const { user, system } = process.cpuUsage(cpu);
    const hostMs = end.host - start.host, guestMs = end.guest - start.guest;
    rows.push({ load, queries, hostMs, guestMs, driftMs: guestMs - hostMs,
      uncertaintyMs: start.uncertainty + end.uncertainty, cpuMs: (user + system) / 1000 });
  }
  return rows;
}

function psql(vm, port, guest, script) {
  const args = ["-X", "-w", "-qAt", "-h", "127.0.0.1", "-U", "test", "-d", "test", "-v", "ON_ERROR_STOP=1"];
  return guest
    ? vm.exec("docker exec -i -e PGPASSWORD=test pg psql " + args.join(" ") + " <<'SQL'\n" + script + "SQL\n")
    : new Promise((resolve, reject) => {
      const child = execFile("psql", [...args, "-p", String(port)], {
        env: { PATH: process.env.PATH, PGPASSWORD: "test", PGSSLMODE: "disable" },
        timeout: mode === "bulk" ? 600000 : 30000,
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin.end(script);
    });
}

// Use a separate listener on the host as a stopwatch. This excludes docker
// exec, psql startup and authentication, and avoids using the guest clock.
async function comparePaths(vm, sql, port) {
  const count = 200;
  const script = [
    "select 1;",
    "notify td_latency, 'start';",
    "select 'select 1 as n' from generate_series(1, " + count + ") \\gexec",
    "notify td_latency, 'end';",
  ].join("\n") + "\n";
  let start, finish;
  await sql.listen("td_latency", event => {
    if (event === "start") start = performance.now();
    if (event === "end") finish.resolve(performance.now());
  });
  const results = [];
  for (const guest of [true, false, false, true]) {
    start = undefined;
    finish = Promise.withResolvers();
    const text = await psql(vm, port, guest, script);
    assert.equal(text.trim(), Array(count + 1).fill("1").join("\n"));
    const end = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Missing end notification")), 5000);
      finish.promise.then(value => { clearTimeout(timer); resolve(value); });
    });
    assert.ok(end > start);
    results.push({ guest, count, meanMs: (end - start) / count });
  }
  return results;
}

const port = await freePort();
const start = performance.now();
// TD_PG_TIMINGS=1 prints the restore phases to stderr.
const onTiming = process.env.TD_PG_TIMINGS ? event => console.error(JSON.stringify(event)) : undefined;
const vm = await restore(snapshot, { publish: [port + ":25432"], onTiming });
const restoreMs = performance.now() - start;
const client = () => postgres({ host: "127.0.0.1", port, username: "test", password: "test", database: "test",
  max: 1, prepare: false });
let sql;
try {
  if (mode === "connect" || mode === "probe") {
    const probeStart = performance.now();
    if (mode === "probe") {
      await promisify(execFile)("pg_isready", ["-h", "127.0.0.1", "-p", String(port),
        "-U", "test", "-d", "test", "-t", "5"], { timeout: 10000 });
    }
    const probeMs = mode === "probe" ? performance.now() - probeStart : 0;
    let timeToQueryMs;
    const firstQueryMs = [];
    for (let i = 0; i < 5; i++) {
      sql = client();
      firstQueryMs.push(...await sample(1, async () => {
        assert.equal((await sql.unsafe("select 1 as n"))[0].n, 1);
      }));
      timeToQueryMs ??= performance.now() - start;
      await sql.end({ timeout: 1 });
      sql = undefined;
    }
    console.log(JSON.stringify({ mode, restoreMs, probeMs, timeToQueryMs, firstQueryMs }));
  } else {
    sql = client();
    await connected(sql);
  }
} finally {
  try { await sql?.end({ timeout: 1 }); } finally { await vm.close(); }
}

async function connected(sql) {
  if (mode === "clock") {
    console.log(JSON.stringify({ mode, results: await clockProbe(sql) }));
  } else if (mode === "bulk") {
    const { bulk } = await import("./bulk.mjs");
    await bulk(sql, (guest, script) => psql(vm, port, guest, script), ...process.argv.slice(4));
  } else if (mode === "local") {
    console.log(JSON.stringify({ mode, results: await comparePaths(vm, sql, port) }));
  } else {
    const get = async () => assert.equal((await sql.unsafe("select 1 as n"))[0].n, 1);
    const first = await sample(1, get);
    const query = await sample(100, get);
    const txn = await sample(20, async () => {
      await sql.unsafe("begin");
      await get();
      await sql.unsafe("commit");
    });
    console.log(JSON.stringify({ mode, first, query, txn }));
  }
}
