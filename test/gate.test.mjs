import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { requestGate } from "../lib/gate.mjs";

test("a checkpoint waits for short requests, and new ones wait for it", async () => {
  const gate = requestGate(), first = new EventEmitter(), events = [];
  await gate.enter({ url: "/v1.45/containers/json?all=1" }, first);
  await gate.enter({ url: "/events?since=1" }, new EventEmitter()); // would never end
  const closing = gate.close().then(open => { events.push("closed"); return open; });
  const late = gate.enter({ url: "/info" }, new EventEmitter()).then(() => events.push("late"));
  await sleep(30);
  assert.deepEqual(events, []);
  first.emit("close");
  const open = await closing;
  await sleep(20);
  assert.deepEqual(events, ["closed"]);
  open();
  await late;
  assert.deepEqual(events, ["closed", "late"]);
});

test("a request that takes long does not hold up a checkpoint", async () => {
  const gate = requestGate();
  await gate.enter({ url: "/containers/json" }, new EventEmitter());
  (await gate.close(30))();
  await gate.enter({ url: "/info" }, new EventEmitter());
});
