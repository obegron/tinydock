import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { endWorker, zstdWorker } from "../lib/snapshot/worker-end.mjs";

const url = JSON.stringify(new URL("../lib/snapshot/worker-end.mjs", import.meta.url).href);
const run = code => zstdWorker(`(async () => { const { endWhenAsked, zstdWorker } = await import(${url}); const { parentPort } = require("node:worker_threads"); ${code} })()`, { eval: true });
const ZSTD = `endWhenAsked(); const zlib = require("node:zlib"); parentPort.postMessage(1);
  (function next() { for (let i = 0; i < 50; i++) zlib.createZstdDecompress().destroy(); setImmediate(next); })();`;

test("a thread that makes zstd streams ends without taking the process along", { timeout: 60_000 }, async () => {
  for (let i = 0; i < 15; i++) {
    const worker = run(ZSTD);
    await once(worker, "message");
    const exit = once(worker, "exit");
    await endWorker(worker);
    assert.deepEqual(await exit, [0], "it ended itself");
    await endWorker(worker);
  }
});

test("a thread ends its own threads first", { timeout: 60_000 }, async () => {
  const worker = run(`endWhenAsked(); setInterval(() => {}, 1000);
    const child = zstdWorker(${JSON.stringify(`(async () => { const { endWhenAsked } = await import(${url}); const { parentPort } = require("node:worker_threads"); ${ZSTD} })()`)}, { eval: true });
    child.on("message", () => parentPort.postMessage("child"));
    child.on("exit", code => parentPort.postMessage("child ended " + code));`);
  const seen = [];
  worker.on("message", message => seen.push(message));
  await once(worker, "message");
  await endWorker(worker);
  assert.deepEqual(seen, ["child", "child ended 0"]);
});

test("a thread that hangs is stopped after a while, and an idle one ends on its own", { timeout: 60_000 }, async () => {
  const worker = run(`endWhenAsked(); parentPort.postMessage(1); for (;;);`);
  await once(worker, "message");
  await endWorker(worker);
  assert.equal(worker.threadId, -1);
  assert.deepEqual(await once(run("endWhenAsked();"), "exit"), [0]);
});

test("messages that come early stay for the thread to read", { timeout: 60_000 }, async () => {
  const worker = run(`endWhenAsked(); await new Promise(resolve => setTimeout(resolve, 200)); parentPort.once("message", message => parentPort.postMessage(message + " read"));`);
  worker.postMessage("early");
  assert.deepEqual(await once(worker, "message"), ["early read"]);
  await endWorker(worker);
});
