import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BOCHS_FILES } from "../lib/dist.mjs";
import { VM } from "../lib/vm.mjs";
import { restore, save } from "../lib/index.mjs";
import { decode, encode } from "../lib/snapshot/codec.mjs";
import { bochsAbi, bochsPins, compatibility } from "../lib/snapshot/format.mjs";
import { SnapshotVM } from "../lib/snapshot/runtime.mjs";

// A worker with a fake emulator, and a fake translator that writes to its memory.
function fixture(t, { driver = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "td-jit-"));
  const { TINYDOCK_JIT, TINYDOCK_BOCHS_DIR } = process.env;
  t.after(() => {
    for (const [name, value] of Object.entries({ TINYDOCK_JIT, TINYDOCK_BOCHS_DIR })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.TINYDOCK_JIT;
  process.env.TINYDOCK_BOCHS_DIR = dir;
  fs.mkdirSync(path.join(dir, "rootfs/files"), { recursive: true });
  for (const f of [...BOCHS_FILES, "kernel-tinydock.bin", "rootfs/head"]) fs.writeFileSync(path.join(dir, f), "");
  fs.writeFileSync(path.join(dir, "tinydock.cfg"), 'kernel: "kernel-tinydock.bin", cmdline: "", fs0: { file: "rootfs" }');
  fs.writeFileSync(path.join(dir, "bochs.js"), `
    Module.HEAPU8 = new Uint8Array(65536);
    Module.FS = { streams: [] };
    Module._emscripten_stack_get_current = () => 1024;
    Module._td_run = () => { Module.HEAPU8[1] = 1; return 1; };
    Module.tdNextRequest = 3;
    Module.tdRequests = new Map([[2, { url: "http://tinydock.local/agent/poll", arg: 0, onload: 1 }]]);
    Module.tdRootfsReady();
    Module.postRun[0]();
    require("node:worker_threads").parentPort.postMessage({ type: "agent-hello", info: {} });
  `);
  if (driver) {
    fs.mkdirSync(path.join(dir, "jit"));
    fs.writeFileSync(path.join(dir, "jit/driver.cjs"), `
      exports.start = (M, options) => ({
        run() { M.HEAPU8[2] = 2; return M._td_run(); },
        capture() { M.HEAPU8[2] = 0; M.HEAPU8[3] = 3; },
        set(more) { Object.assign(options, more); },
        report() { return { limit: options.limit, ran: M.HEAPU8[2] }; },
      });
    `);
  }
  return dir;
}

test("the translator runs unless it is turned off", { timeout: 10000 }, async t => {
  const distDir = fixture(t);
  for (const [env, jit, want] of [[, undefined, { limit: 7, ran: 2 }], [, false, undefined],
    ["0", undefined, undefined], ["0", true, { limit: 7, ran: 2 }], [, { limit: 5 }, { limit: 5, ran: 2 }]]) {
    if (env) process.env.TINYDOCK_JIT = env; else delete process.env.TINYDOCK_JIT;
    const vm = new VM({ distDir, jit }).start();
    try {
      await vm.ready;
      assert.deepEqual(await vm.jit(jit?.limit ? {} : { limit: 7 }), want);
    } finally { await vm.terminate(); }
  }
});

test("a capture takes translated code out of the memory", { timeout: 10000 }, async t => {
  const distDir = fixture(t);
  for (const jit of [true, false]) {
    const vm = new SnapshotVM({ distDir, manifest: { ...compatibility(distDir), docker: false }, jit }).start();
    const dest = path.join(distDir, "capture" + jit);
    try {
      await vm.ready;
      const manifest = await vm.capture(dest, AbortSignal.timeout(3000));
      let heap;
      await decode(dest, manifest, size => heap = Buffer.alloc(size));
      assert.deepEqual([...heap.subarray(0, 4)], [0, 1, 0, jit ? 3 : 0]);
    } finally { await vm.terminate(); }
  }
});

test("an emulator without the translator says so", t => {
  const distDir = fixture(t, { driver: false });
  assert.throws(() => new VM({ distDir, jit: true }), /has no JIT/);
  assert.doesNotThrow(() => new VM({ distDir }));
});

test("save and restore pass the option on", { timeout: 10000 }, async t => {
  const dist = fixture(t, { driver: false }), dir = path.join(dist, "saved");
  await assert.rejects(save(dir, { dist, jit: true }), /has no JIT/);
  await assert.rejects(save(dir, { dist, jit: "yes" }), /jit must be a boolean/);
  fs.mkdirSync(dir);
  const manifest = encode(dir, { ...compatibility(dist), abi: bochsAbi, emulatorFiles: bochsPins(dist), docker: true, ip: "10.0.2.15" },
    {
    engine: "bochs", size: 65536, stack: 1024, monotonic: 1, next: 2, fds: [],
    poll: { handle: 1, arg: 0, callback: 0 },
  }, () => Buffer.alloc(65536));
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  await assert.rejects(restore(dir, { dist, jit: true }), /has no JIT/);
  process.env.TINYDOCK_JIT = "1";
  await assert.rejects(restore(dir, { dist }), /has no JIT/);
});

test("VMs of one process share a store", { timeout: 10000 }, async t => {
  const distDir = fixture(t);
  fs.writeFileSync(path.join(distDir, "jit/driver.cjs"), `
    const { MessageChannel } = require("node:worker_threads");
    exports.store = () => {
      const seen = [];
      return { port() {
        const { port1, port2 } = new MessageChannel();
        port1.on("message", m => port1.postMessage(seen.push(m)));
        port1.unref();
        return port2;
      } };
    };
    exports.start = (M, { port }) => {
      if (!port) return { run() { return M._td_run(); }, capture() {}, set() {}, report() { return "alone"; } };
      let count;
      port.on("message", n => { count = n; }); port.unref(); port.postMessage("code");
      return { run() { return M._td_run(); }, capture() {}, set() {}, report() { return count; } };
    };
  `);
  const counts = [], manifest = { ...compatibility(distDir), docker: false };
  for (const make of [() => new VM({ distDir, jit: true, shareJit: true }), () => new SnapshotVM({ distDir, manifest, jit: true, shareJit: true })]) {
    const vm = make().start();
    try {
      await vm.ready;
      let n;
      while ((n = await vm.jit()) === undefined);
      counts.push(n);
    } finally { await vm.terminate(); }
  }
  assert.deepEqual(counts, [1, 2]);
  const alone = new VM({ distDir, jit: true }).start();
  try {
    await alone.ready;
    assert.equal(await alone.jit(), "alone");
  } finally { await alone.terminate(); }
});
