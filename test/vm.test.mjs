import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VM } from "../lib/vm.mjs";

// These fixtures supply minimal JSLinux glue and test its pinned WASM.
process.env.TINYDOCK_EMULATOR = "jslinux";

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

test("snapshot resume commands require guest support and stay separate from shell jobs", async () => {
  const { SnapshotVM } = await import("../lib/snapshot/runtime.mjs");
  const vm = new SnapshotVM({ manifest: { docker: true }, restoreDir: "fixture" });
  vm.phase = "ready";
  vm.info = {};
  const payloads = [];
  let rc = 0;
  vm.worker = { postMessage({ job }) {
    const id = job.slice(0, 36);
    assert.match(id, /^[0-9a-f-]{36}$/);
    payloads.push(job.slice(36));
    vm._onMessage({ type: "agent-done", id, rc, output: "" });
  } };
  assert.equal(await vm.resumeGuest(true), false);
  assert.deepEqual(payloads, []);
  vm.info.resumeAgent = true;
  assert.equal(await vm.resumeGuest(false), true);
  assert.equal(await vm.resumeGuest(true), true);
  rc = 1;
  assert.equal(await vm.resumeGuest(true), false);
  await vm.run("N");
  await vm.run("C");
  assert.deepEqual(payloads, ["C", "N", "N", "\nN\n", "\nC\n"]);
  assert.equal(vm.jobs.size, 0);
});

test("a restore compiles only the pinned emulator build", async (t) => {
  const { SnapshotVM } = await import("../lib/snapshot/runtime.mjs");
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-vm-"));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(distDir, "x86_64emu-wasm.wasm"), "\0asm\x01\0\0\0");
  const vm = new SnapshotVM({ distDir, manifest: { docker: false }, restoreDir: "fixture" });
  assert.throws(() => vm.start(), /Unsupported emulator build \(x86_64emu-wasm\.wasm\)/);
  assert.equal(vm.worker, undefined);
});
