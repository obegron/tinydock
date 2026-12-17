// Run from the isolated Effect checkout, with a prepared PostgreSQL snapshot.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

const [snapshot, output] = process.argv.slice(2);
if (!snapshot || !output || process.argv.length !== 4) {
  throw new Error("Usage: node concurrent.mjs SNAPSHOT NEW_LOG_DIR");
}
fs.mkdirSync(output, { mode: 0o700 });
const runner = path.join(import.meta.dirname, "run.sh");
const env = { ...process.env, TD_PG_TIMINGS: "1", TD_SKIP_READY_PROBE: "0", TD_PG_LONG_TIMEOUTS: "0" };

async function migration(file) {
  const fd = fs.openSync(file, "wx", 0o600);
  let child;
  try {
    child = spawn("bash", [runner, "snapshot", snapshot, "PgMigrator"], {
      env, stdio: ["ignore", fd, fd],
    });
  } finally { fs.closeSync(fd); }
  const [code] = await once(child, "close");
  const log = fs.readFileSync(file, "utf8");
  const events = [...log.matchAll(/^\[timing\] (.+)$/gm)].map(m => JSON.parse(m[1]));
  const ready = events.find(e => e.phase === "application-ready" && e.status === "done");
  if (code !== 0 || !ready || !/^\s*Tests\s+1 passed \(1\)/m.test(log) ||
      log.match(/container-start done/g)?.length !== 1 || log.match(/remove done/g)?.length !== 1) {
    throw new Error("Migration or lifecycle check failed in " + file);
  }
  return { port: ready.port, start: events[0].atMs, end: ready.atMs, readyMs: ready.elapsedMs,
    cpuMs: ready.cpuMs, peakMiB: Math.round(ready.peakKiB / 1024),
    phases: Object.fromEntries(events.filter(e => e.status === "done").map(e => [e.phase, e.durationMs])) };
}

// Each width appears twice in each position. Keep the original test deadlines.
const orders = [[1,2,4], [4,2,1], [2,4,1], [1,4,2], [4,1,2], [2,1,4]];
for (const [round, order] of orders.entries()) {
  for (const width of order) {
    const start = performance.now();
    const results = await Promise.allSettled(Array.from({ length: width }, (_, i) =>
      migration(path.join(output, `${round + 1}-${width}-${i + 1}.log`))));
    const wallMs = Math.round(performance.now() - start);
    const failed = results.filter(r => r.status === "rejected");
    if (failed.length) throw new AggregateError(failed.map(r => r.reason), "See " + output);
    const rows = results.map(r => r.value);
    const overlapMs = Math.min(...rows.map(r => r.end)) - Math.max(...rows.map(r => r.start));
    if (!(overlapMs > 0) || new Set(rows.map(r => r.port)).size !== width) {
      throw new Error("Expected overlapping restores on distinct ports in " + output);
    }
    const batch = { round: round + 1, width, wallMs, overlapMs, rows };
    fs.appendFileSync(path.join(output, "batches.jsonl"), JSON.stringify(batch) + "\n");
    console.log("Round", round + 1, "width", width, "wall ms", wallMs, "ready ms", rows.map(r => r.readyMs));
  }
}

function median(values) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

const batches = fs.readFileSync(path.join(output, "batches.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
console.table(orders[0].map(width => {
  const group = batches.filter(b => b.width === width);
  const rows = group.flatMap(b => b.rows);
  return {
    width, tests: rows.length, batchMs: median(group.map(b => b.wallMs)),
    readyMs: median(rows.map(r => r.readyMs)), maxReadyMs: Math.max(...rows.map(r => r.readyMs)),
    decodeMs: median(rows.map(r => r.phases.decode)),
    cpuMs: median(rows.map(r => r.cpuMs)), peakMiB: median(rows.map(r => r.peakMiB)),
  };
}));
