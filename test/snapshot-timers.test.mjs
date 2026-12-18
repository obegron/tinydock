import assert from "node:assert/strict";
import test from "node:test";
import { snapshotTimers } from "../lib/snapshot/timers.mjs";

function setup(t, next = [[7, 42, 10]], saved = [[7, 42, 0]]) {
  t.mock.timers.enable({ apis: ["setTimeout", "setImmediate", "Date"], now: 100 });
  const calls = [];
  const timers = snapshotTimers((fn, arg) => {
    calls.push([fn, arg]);
    if (calls.length === 1) for (const entry of next) timers.schedule(...entry);
  }, Date.now);
  timers.resume(saved);
  return { timers, calls, tick: ms => t.mock.timers.tick(ms) };
}

test("packet bursts wake an idle CPU once, asynchronously, without firing the old timer", t => {
  const { timers, calls, tick } = setup(t);
  tick(1);
  assert.deepEqual(timers.capture(), [[7, 42, 10]]);
  for (let i = 0; i < 100; i++) timers.onPacket();
  assert.equal(calls.length, 1);
  assert.deepEqual(timers.capture(), [[7, 42, 0]]);
  tick(1);
  assert.deepEqual(calls, [[7, 42], [7, 42]]);
  timers.onPacket();
  tick(20);
  assert.equal(calls.length, 2);
});

test("saved timers and nearly due callbacks retain their deadlines", t => {
  const { timers, calls, tick } = setup(t, undefined, [[7, 42, 10]]);
  timers.onPacket();
  tick(9);
  assert.equal(calls.length, 0);
  tick(1);
  tick(9);
  timers.onPacket();
  assert.deepEqual(timers.capture(), [[7, 42, 1]]);
  tick(1);
  assert.equal(calls.length, 2);
});

test("a matching timer scheduled outside the CPU callback keeps its deadline", t => {
  const { timers, calls, tick } = setup(t, []);
  tick(1);
  timers.schedule(7, 42, 10);
  tick(3);
  timers.onPacket();
  assert.deepEqual(timers.capture(), [[7, 42, 7]]);
  tick(7);
  assert.equal(calls.length, 2);
});

for (const [label, next, saved] of [
  ["different callback", [[8, 42, 10]]],
  ["different argument", [[7, 43, 10]]],
  ["non-idle delay", [[7, 42, 5]]],
  ["multiple pending callbacks", [[7, 42, 10], [8, 43, 10]]],
  ["ambiguous capture", [[7, 42, 10]], [[7, 42, 0], [8, 42, 0]]],
  ["unrecognized capture", [[7, 42, 10]], [[8, 42, 0]]],
]) {
  test("preserve timer order and delays for " + label, t => {
    const { timers, calls, tick } = setup(t, next, saved);
    tick(1);
    timers.onPacket();
    assert.deepEqual(timers.capture(), next);
    const count = calls.length;
    timers.stop();
    tick(20);
    assert.equal(calls.length, count);
  });
}

test("only fresh zero-delay CPU work uses the immediate queue and stop cancels it", t => {
  const timers = [];
  const immediate = [];
  t.mock.method(globalThis, "setTimeout", fn => timers.push(fn));
  t.mock.method(globalThis, "setImmediate", fn => immediate.push(fn));
  const cancel = t.mock.method(globalThis, "clearImmediate", () => {});
  let calls = 0;
  const cpu = snapshotTimers((fn, arg) => {
    calls++;
    cpu.schedule(fn, arg, 0);
  });
  cpu.resume([[7, 42, 0]]);
  assert.equal(immediate.length, 0);
  assert.equal(timers.length, 1);
  timers.shift()();
  assert.equal(calls, 1);
  assert.equal(immediate.length, 1);
  assert.deepEqual(cpu.capture(), [[7, 42, 0]]);
  cpu.stop();
  assert.equal(cancel.mock.callCount(), 1);
  immediate.shift()();
  assert.equal(calls, 1);
});
