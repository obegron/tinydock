import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VM } from "../lib/vm.mjs";

function startWorker(t, script) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-vm-"));
  fs.writeFileSync(path.join(distDir, "x86_64emu-wasm.js"), script);
  const vm = new VM({ distDir }).start();
  t.after(async () => {
    await vm.terminate();
    fs.rmSync(distDir, { recursive: true, force: true });
  });
  return vm;
}

test("a boot error rejects readiness with the original error", async (t) => {
  const vm = startWorker(t, 'throw new Error("failed to initialize")');
  await assert.rejects(vm.ready, /failed to initialize/);
});

const hello = 'require("node:worker_threads").parentPort.postMessage({type:"agent-hello",info:{}});';

test("an unexpected exit rejects queued and future jobs", async (t) => {
  const vm = startWorker(t, hello + `
    require("node:worker_threads").parentPort.once("message", () => process.exit(0));
  `);
  const error = once(vm, "error");
  await vm.ready;
  await assert.rejects(vm.run("first"), /unexpectedly/);
  assert.match((await error)[0].message, /unexpectedly/);
  assert.equal(vm.jobs.size, 0);
  await assert.rejects(vm.run("second"), /unexpectedly/);
});

test("intentional termination cancels jobs without reporting a crash", async (t) => {
  const vm = startWorker(t, hello);
  await vm.ready;
  const pending = assert.rejects(vm.run("pending"), /terminated/);
  await vm.terminate();
  await pending;
});
