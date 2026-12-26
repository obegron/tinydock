import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { save, restore } from "tinydock/snapshot";
import { decodeTimings, timings } from "../lib/snapshot/timing.mjs";

test("worker decode intervals accumulate without double counting or extra phase events", () => {
  let time = 0;
  const profile = decodeTimings(() => time);
  profile.start("read");
  time += 1.25;
  profile.start("ramHash");
  time += 3;
  profile.start("read");
  time += 2.75;
  const events = [];
  const timer = timings("restore", event => events.push(event));
  timer.begin("decode");
  timer.begin("resume", profile.finish());
  timer.finish();
  assert.deepEqual(events.filter(e => e.decode).map(e => [e.phase, e.status, e.decode]), [
    ["decode", "done", { durationMs: 7, partsMs: { other: 0, read: 4, ramHash: 3 },
      copiedBytes: 0, skippedBytes: 0 }],
  ]);
  assert.equal(events.length, 4);
});

test("timing events are ordered, bounded and stop after a phase fails", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const events = [];
  const timer = timings("save", event => events.push(event));
  timer.begin("boot");
  timer.progress("ignored");
  timer.begin("setup");
  timer.progress("db-start");
  timer.progress("invalid\nmarker");
  timer.progress("x".repeat(65));
  t.mock.timers.tick(10000);
  const timeout = timer.failure(new DOMException("private data", "TimeoutError"));
  t.mock.timers.tick(20000);
  assert.equal(timeout.name, "TimeoutError");
  assert.equal(timeout.phase, "setup");
  assert.match(timeout.message, /setup after \d+ ms .*db-start/);
  assert.deepEqual(events.map(e => [e.phase, e.status, e.marker]), [
    ["boot", "start", undefined], ["boot", "done", undefined],
    ["setup", "start", undefined], ["setup", "progress", "db-start"],
    ["setup", "progress", "db-start"], ["setup", "error", "db-start"],
  ]);
  assert.ok(!JSON.stringify(events).includes("private data"));
  for (const [i, event] of events.entries()) {
    assert.equal(event.operation, "save");
    assert.ok(event.durationMs >= 0);
    if (i) assert.ok(event.elapsedMs >= events[i - 1].elapsedMs);
  }
});

test("bad timing callbacks cannot mask validation errors or reveal paths", async () => {
  const events = [];
  await assert.rejects(restore("@bad/name", {
    onTiming(event) {
      events.push(event);
      if (event.status === "start") throw new Error("observer threw");
      return Promise.reject(new Error("observer rejected"));
    },
  }), /alias/i);
  assert.deepEqual(events.map(e => e.status), ["start", "error"]);
  assert.ok(!JSON.stringify(events).includes("bad/name"));
});

test("reject invalid snapshot instrumentation options before starting a VM", async () => {
  await assert.rejects(restore("unused", { waitForReady: true }), /waitForReady/);
  await assert.rejects(save("unused", { onTiming: true }), /onTiming/);
  await assert.rejects(save("unused", { setupTimeoutMs: 100 }), /requires exec/);
  for (const setupTimeoutMs of [null, 0, -1, 0.25, 2 ** 31, "12", NaN]) {
    await assert.rejects(save("unused", { exec: "true", setupTimeoutMs }), /setupTimeoutMs/);
  }
  const cli = (...args) => execFileSync(process.execPath, ["bin/tinydock.mjs", "snapshot", ...args], { stdio: "pipe" });
  assert.throws(() => cli("verify", "unused", "--timings"), /--timings requires/);
  for (const args of [["save", "unused"], ["restore", "unused", "--exec", "true"]]) {
    assert.throws(() => cli(...args, "--setup-timeout-ms", "5"), /--setup-timeout-ms requires/);
  }
  assert.throws(() => cli("save", "unused", "--exec", "true", "--setup-timeout-ms", "1.5"), /requires/);
});
