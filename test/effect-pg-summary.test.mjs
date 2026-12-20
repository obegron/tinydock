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
  assert.doesNotMatch(output, /peakTests/);
});

test("Effect summary distinguishes concurrent tests from serial handoffs", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-tests-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "run.log");
  function peak(intervals) {
    fs.writeFileSync(file, intervals.map(([startTime, duration]) =>
      "[pg-test] " + JSON.stringify({ startTime, duration })).join("\n"));
    return execFileSync(process.execPath, ["tools/effect-pg/summary.mjs", file], { encoding: "utf8" });
  }
  assert.match(peak([[10, 5], [0, 10.8], [15, 0.3]]), /timedTests: 3,\s+peakTests: 1/);
  assert.match(peak([[10, 5], [0, 11], [10, 4]]), /peakTests: 3/);
});

test("slow-test windows clip overlapping work and exclude the test itself", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-slow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "run.log");
  const tests = [[10, 20.6, "target"], [5, 10, "a"], [12, 6, "b"], [28, 8, "c"], [30, 2, "d"]];
  const rows = tests.map(([startTime, duration, name]) =>
    "[pg-test] " + JSON.stringify({ startTime, duration, name }));
  const run = () => execFileSync(process.execPath, ["tools/effect-pg/summary.mjs", "--slow-ms", "20", file],
    { encoding: "utf8" });
  fs.writeFileSync(file, rows.join("\n"));
  assert.doesNotMatch(run(), /restoreOverlapMs/);
  for (const atMs of [12, 14, 34]) {
    rows.push("[timing] " + JSON.stringify({ phase: "application-ready", status: "done", atMs, elapsedMs: 6 }));
  }
  fs.writeFileSync(file, rows.join("\n"));
  const text = run();
  assert.match(text, /name: 'target'/);
  assert.equal(text.match(/durationMs:/g).length, 1);
  assert.match(text, /otherTestsMs: 10,/);
  assert.match(text, /peakOtherTests: 2,/);
  assert.match(text, /restoreOverlapMs: 6/);
});
