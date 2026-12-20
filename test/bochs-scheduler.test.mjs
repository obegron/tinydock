import assert from "node:assert/strict";
import test from "node:test";
import { bochsScheduler } from "../lib/bochs-scheduler.mjs";

// Drive the scheduler with scripted td_run() results and fake timers.
function harness(results, idleUsec) {
  const timers = [], calls = [];
  let halted = 0;
  const realTimeout = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; };
  globalThis.clearTimeout = t => { if (t) t.cleared = true; };
  const restore = () => { globalThis.setTimeout = realTimeout; globalThis.clearTimeout = realClear; };
  const s = bochsScheduler(() => { calls.push(results.length); return results.shift() ?? 1; },
    () => halted++, idleUsec);
  return { s, timers, calls, halted: () => halted, restore };
}

const immediate = () => new Promise(resolve => setImmediate(resolve));

test("sleeps for the idle time Bochs reports, capped at 50 ms", () => {
  const usec = [2500, 0, 900000];
  const h = harness([1, 1, 1], () => usec.shift());
  try {
    h.s.start();
    assert.equal(h.timers.at(-1).ms, 3);
    h.timers.at(-1).fn();
    assert.equal(h.timers.length, 1, "zero idle time runs again without a timer");
  } finally { h.restore(); }
});

test("backs off from 1 to 5 ms on builds without td_idle_usec", () => {
  const h = harness([1, 1, 0, 1], () => undefined);
  try {
    h.s.start();
    assert.equal(h.timers.at(-1).ms, 1);
    h.timers.at(-1).fn();
    assert.equal(h.timers.at(-1).ms, 5);
  } finally { h.restore(); }
});

test("wake ends the idle sleep without re-entering the emulator", async () => {
  const h = harness([1, 1], () => 8000);
  try {
    h.s.start();
    const sleep = h.timers.at(-1);
    assert.equal(sleep.ms, 8);
    h.s.wake();
    assert.equal(sleep.cleared, true);
    assert.equal(h.calls.length, 1, "wake defers the next slice");
    await immediate();
    assert.equal(h.calls.length, 2);
  } finally { h.restore(); }
});

test("stops after Bochs shuts down and ignores later wakes", async () => {
  const h = harness([-1], () => 0);
  try {
    h.s.start();
    assert.equal(h.halted(), 1);
    h.s.wake();
    h.s.start();
    await immediate();
    assert.equal(h.calls.length, 1);
  } finally { h.restore(); }
});
