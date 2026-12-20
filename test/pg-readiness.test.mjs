import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { waitForPostgres } from "../tools/effect-pg/readiness.mjs";

const unavailable = () => { throw Object.assign(new Error("connecting"), { code: 2 }); };
const base = {
  signal: new AbortController().signal, timeoutMs: 5000,
  log: () => {}, query: unavailable, inspect: () => assert.fail("unexpected inspection"),
};

test("PostgreSQL readiness requires a query and propagates SQL errors", async () => {
  assert.equal(await waitForPostgres({ ...base, query: () => "ready" }), "ready");
  const error = Object.assign(new Error("query failed"), { code: 3 });
  await assert.rejects(waitForPostgres({ ...base, query: () => { throw error; } }), error);
});

test("PostgreSQL readiness reports a stopped container immediately", async () => {
  await assert.rejects(waitForPostgres({ ...base,
    inspect: () => ({ Running: false, Status: "exited", ExitCode: 1 }),
  }), /container exited \(exit 1\)/);
});

test("PostgreSQL readiness bounds retries and reports the last marker", async () => {
  const markers = [];
  await assert.rejects(waitForPostgres({ ...base, timeoutMs: 30,
    inspect: () => ({ Running: true }), log: marker => markers.push(marker),
  }), /timed out after 30 ms .*waiting-for-tcp-query/);
  assert.deepEqual(markers, ["waiting-for-tcp-query"]);
});

test("PostgreSQL readiness interrupts an in-flight query and preserves cancellation", async () => {
  const controller = new AbortController();
  const result = waitForPostgres({ ...base, signal: controller.signal,
    query: signal => sleep(10000, undefined, { signal }),
  });
  controller.abort(new Error("cancelled setup"));
  await assert.rejects(result, /cancelled setup/);
});
