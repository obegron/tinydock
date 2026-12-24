// Only the PostgreSQL fixture lifecycle changes. Each acquisition gets a fresh VM.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { restore } from "../../lib/index.mjs";
import net from "node:net";
import { once } from "node:events";

// Include every process in the guest. The two samples also include some
// agent work, so use only for comparisons with the same probe enabled.
async function faults(vm) {
  const output = await vm.exec("grep -E '^(pgfault|pgmajfault) ' /proc/vmstat");
  const values = Object.fromEntries(output.trim().split("\n").map(line => line.split(/\s+/)));
  const total = Number(values.pgfault), major = Number(values.pgmajfault);
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(major)) throw new Error("Missing guest fault counters");
  return { total, major };
}

export async function start() {
  const host = "127.0.0.1";
  // Hold the ephemeral port while other Vitest processes choose theirs.
  // Release it immediately before the relay binds the listener.
  const reservation = net.createServer().listen(0, host);
  await once(reservation, "listening");
  const { port } = reservation.address();
  function release() {
    if (reservation.listening) reservation.close();
  }
  const timed = process.env.TD_PG_TIMINGS === "1";
  const cpu = timed && process.cpuUsage();
  const vm = await restore(process.env.TD_PG_SNAPSHOT, {
    packDigest: process.env.TD_PG_PACK_DIGEST,
    publish: [port + ":25432"],
    keepMemory: process.env.TD_PG_KEEP !== "0",
    onTiming(event) {
      if (event.phase === "port-forwarding" && event.status === "start") release();
      if (!timed) return;
      const row = { port, atMs: Date.now(), ...event };
      if (event.phase === "application-ready" && event.status === "done") {
        const { user, system } = process.cpuUsage(cpu);
        row.cpuMs = Math.round((user + system) / 1000);
        row.peakKiB = process.resourceUsage().maxRSS;
      }
      process.stderr.write("[timing] " + JSON.stringify(row) + "\n");
    },
    waitForReady: process.env.TD_SKIP_READY_PROBE === "1" ? undefined : ({ signal }) => promisify(execFile)("pg_isready",
      ["-h", host, "-p", String(port), "-U", "test", "-d", "test", "-t", "5"], { signal }),
  }).finally(release);
  let close = () => vm.close();
  if (process.env.TD_PG_FAULTS === "1") {
    let before;
    try { before = await faults(vm); }
    catch (error) { await vm.close(); throw error; }
    close = async () => {
      try {
        const after = await faults(vm);
        const row = { port, total: after.total - before.total, major: after.major - before.major };
        process.stderr.write("[pg-faults] " + JSON.stringify(row) + "\n");
      } finally { await vm.close(); }
    };
  }
  return {
    getId: () => "vm-" + port,
    getHost: () => host,
    getPort: () => port,
    getMappedPort(n) {
      if (n !== 5432) throw new Error("Unexpected PostgreSQL port");
      return port;
    },
    getDatabase: () => "test",
    getUsername: () => "test",
    getPassword: () => "test",
    getConnectionUri: () => "postgres://test:test@" + host + ":" + port + "/test",
    close,
  };
}
