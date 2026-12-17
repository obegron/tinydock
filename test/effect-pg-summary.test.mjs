import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Effect summary counts overlapping restores once and accepts older logs", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-summary-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "current.log"), old = path.join(dir, "old.log");
  function timing([atMs, elapsedMs]) {
    return "[timing] " + JSON.stringify({ phase: "application-ready", status: "done", durationMs: 1, atMs, elapsedMs });
  }
  // [0,100), [50,130), [130,190), [290,300), and [70,80).
  fs.writeFileSync(file, [[100,100], [130,80], [190,60], [300,10], [80,10]].map(timing).join("\n"));
  fs.writeFileSync(old, timing([undefined, 100]));
  const output = execFileSync(process.execPath, ["tools/effect-pg/summary.mjs", file, old], { encoding: "utf8" });
  assert.match(output, /restoreWallMs: 200,/);
  assert.match(output, /peakRestores: 3,/);
  assert.equal(output.match(/peakRestores/g).length, 1);
});
