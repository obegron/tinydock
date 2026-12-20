import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Bochs profile counts only scheduler WASM self samples and rejects mismatched offsets", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-profile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A single empty () -> () function with a body beginning at byte 22.
  fs.writeFileSync(path.join(dir, "bochs.wasm"), Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 96, 0, 0,
    3, 2, 1, 0,
    10, 4, 1, 2, 0, 11,
  ]));
  fs.writeFileSync(path.join(dir, "bochs.symbols"), "0:example\\28\\29\n");
  const frame = { functionName: "wasm-function[0]", columnNumber: 22 };
  const nodes = [
    { id: 1, callFrame: { functionName: "tick", url: "file:///lib/bochs-scheduler.mjs" }, children: [2] },
    { id: 2, callFrame: frame, hitCount: 7 },
    { id: 3, callFrame: frame, hitCount: 100 },
  ];
  function summarize() {
    fs.writeFileSync(path.join(dir, "worker.cpuprofile"), JSON.stringify({ nodes }));
    return spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../tools/bochs-profile.mjs"), dir, dir],
      { encoding: "utf8" });
  }
  const result = summarize();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^7 WASM self samples.*\n100.00% 7 example\(\)/);
  frame.columnNumber++;
  const mismatch = summarize();
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Profile does not match Bochs WASM offsets/);
});
