// Diagnostic preload for a Bochs build with TD_TRACE_STATS. All counters
// live in WASM memory, including counts from before snapshot capture.
const { isMainThread, workerData, parentPort } = require("node:worker_threads");
const names = ["dispatch", "lookupMiss", "attempt", "hit", "relink", "miss",
  "event", "depth", "timer", "prefetch", "poolFlush"];

if (!isMainThread && workerData?.bochsDir && workerData.restore) {
  function read() {
    const m = globalThis.Module;
    if (!m?._td_trace_stats) throw new Error("Expected a TD_TRACE_STATS Bochs build");
    // Memory growth can replace HEAPU8 between samples.
    const { buffer } = m.HEAPU8;
    return [...new BigUint64Array(buffer, m._td_trace_stats(), names.length - 1),
      new BigUint64Array(buffer, m._td_pool_flush_count(), 1)[0]];
  }
  function start(message) {
    if (message.type !== "agent-job") return;
    parentPort.off("message", start);
    let last = read();
    setInterval(() => {
      const now = read();
      const delta = names.map((key, i) => [key, Number(now[i] - last[i])]);
      last = now;
      console.error("[trace-stats] " + JSON.stringify(Object.fromEntries(delta)));
    }, 250).unref();
  }
  parentPort.on("message", start);
}

if (require.main === module) {
  const fs = require("node:fs");
  if (!process.argv[2]) throw new Error("Usage: node tools/bochs-traces.cjs LOG");
  const totals = Object.fromEntries(names.map(name => [name, 0]));
  const log = fs.readFileSync(process.argv[2], "utf8");
  for (const [, json] of log.matchAll(/^\[trace-stats\] (.+)$/gm)) {
    const delta = JSON.parse(json);
    for (const name of names) {
      if (!Number.isSafeInteger(delta[name]) || delta[name] < 0) throw new Error("Invalid counter " + name);
      totals[name] += delta[name];
    }
  }
  if (!totals.attempt) throw new Error("No trace attempts in log");
  // Prefetch can raise a guest exception before the final lookup.
  const { attempt, hit, relink, miss, event, depth, timer } = totals;
  const unfinished = attempt - hit - relink - miss - event - depth - timer;
  if (unfinished < 0) throw new Error("Inconsistent trace outcomes");
  console.log(JSON.stringify({ ...totals, unfinished }));
}
