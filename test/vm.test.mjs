import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VM } from "../lib/vm.mjs";
import { BOCHS_FILES } from "../lib/dist.mjs";

// These fixtures replace the Bochs glue with a minimal script.
function fixture(t, script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tinydock-vm-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const distDir = path.join(root, "dist"), bochsDir = path.join(root, "bochs");
  fs.mkdirSync(distDir);
  fs.mkdirSync(bochsDir);
  fs.mkdirSync(path.join(distDir, "rootfs/files"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "tinydock.cfg"), 'kernel: "kernel", cmdline: "", fs0: { file: "rootfs" }');
  fs.writeFileSync(path.join(distDir, "kernel"), "");
  for (const name of BOCHS_FILES) fs.writeFileSync(path.join(bochsDir, name), "");
  fs.writeFileSync(path.join(bochsDir, "bochs.js"), script);
  return { distDir, bochsDir };
}

function startWorker(t, script) {
  const vm = new VM(fixture(t, script)).start();
  t.after(() => vm.terminate());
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

test("only new Docker snapshot boots request Linux free-page clearing", async () => {
  const { SnapshotVM } = await import("../lib/snapshot/runtime.mjs");
  const options = (docker, restoreDir) => new SnapshotVM({ manifest: { docker }, restoreDir }).opts;
  assert.match(options(true).cmdline, /\binit_on_free=1\b/);
  assert.doesNotMatch(options(false).cmdline, /init_on_free/);
  assert.doesNotMatch(options(true, "fixture").cmdline, /init_on_free/);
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
  const { distDir, bochsDir } = fixture(t, "");
  const vm = new SnapshotVM({ distDir, manifest: { docker: false, emulator: "0".repeat(64) }, restoreDir: "fixture" });
  vm.opts.bochsDir = bochsDir;
  assert.throws(() => vm.start(), /Incompatible snapshot: emulator differs/);
  assert.equal(vm.worker, undefined);
});

test("virtio-blk uses the worker's bounded disk descriptor and fills only the DMA view", async (t) => {
  const { distDir, bochsDir } = fixture(t, `
    const assert = require("node:assert/strict");
    assert.match(Module.tdCmdline, /TD_VIRTIO_BLK=1/);
    const { request, size } = Module.tdDisk;
    const page = new Uint8Array(4096).fill(42);
    const view = page.subarray(512, 1024);
    assert.equal(request(1, size - 512, view), 0);
    page.fill(7);
    assert.equal(request(4, 0, page.subarray(0, 0)), 0);
    assert.equal(request(0, size - 512, view), 0);
    assert.ok(view.every(b => b === 42));
    assert.equal(page[511], 7);
    assert.equal(page[1024], 7);
    assert.equal(request(1, size, view), 1);
    assert.equal(request(99, 0, view), 2);
    ${hello}
  `);
  const fd = fs.openSync(path.join(distDir, "data.img"), "wx+");
  t.after(() => fs.closeSync(fd));
  const disk = { fd, size: 8192, virtio: true };
  fs.ftruncateSync(fd, disk.size);
  const vm = new VM({ distDir, bochsDir, disk }).start();
  t.after(() => vm.terminate());
  await vm.ready;
  assert.equal(fs.fstatSync(fd).size, disk.size);
});

test("diskless guests omit the block device", async (t) => {
  const vm = startWorker(t, `
    if (Module.tdDisk || Module.tdCmdline.includes("TD_VIRTIO_BLK")) throw new Error("unexpected block device");
    ${hello}
  `);
  await vm.ready;
});
