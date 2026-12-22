import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { Worker } from "node:worker_threads";

const tool = path.resolve(import.meta.dirname, "../tools/bochs-traces.cjs");

test("trace probe subtracts the restored counters and follows WASM memory growth", { timeout: 5000 }, async t => {
  const worker = new Worker(`
    const { parentPort } = require("node:worker_threads");
    const counts = new BigUint64Array(12).fill(2n ** 54n);
    globalThis.Module = { HEAPU8: new Uint8Array(counts.buffer), _td_trace_stats: () => 8, _td_pool_flush_count: () => 88 };
    parentPort.on("message", () => {
      const grown = new BigUint64Array(32);
      grown.set(counts);
      grown[1] += 12n;
      grown[3] += 5n;
      grown[4] += 3n;
      grown[6] += 1n;
      grown[11] += 2n;
      Module.HEAPU8 = new Uint8Array(grown.buffer);
    });
  `, { eval: true, execArgv: ["--require", tool], stderr: true, workerData: { restore: true, bochsDir: "test" } });
  t.after(() => worker.terminate());
  const lines = createInterface({ input: worker.stderr });
  const first = once(lines, "line");
  worker.postMessage({ type: "agent-job" });
  const [line] = await first;
  assert.match(line, /^\[trace-stats\] /);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-traces-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "run.log");
  fs.writeFileSync(file, [line, "unrelated output", line].join("\n"));
  const summary = spawnSync(process.execPath, [tool, file], { encoding: "utf8" });
  assert.equal(summary.status, 0, summary.stderr);
  assert.deepEqual(JSON.parse(summary.stdout), {
    dispatch: 24, lookupMiss: 0, attempt: 10, hit: 6, relink: 0, miss: 2,
    event: 0, depth: 0, timer: 0, prefetch: 0, poolFlush: 4, unfinished: 2,
  });
});
