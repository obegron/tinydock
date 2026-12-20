import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BOCHS_FILES } from "../lib/dist.mjs";
import { decode, encode } from "../lib/snapshot/codec.mjs";
import { bochsAbi, bochsPins, compatibility } from "../lib/snapshot/format.mjs";
import { SnapshotVM } from "../lib/snapshot/runtime.mjs";

// Exercise the actual worker and restore path without downloading a guest.
// Each tiny WASM build exports one page of memory under a different name.
function fixture(dir, name) {
  fs.mkdirSync(path.join(dir, "rootfs/files"), { recursive: true });
  for (const f of [...BOCHS_FILES, "kernel-tinydock.bin", "rootfs/head"]) {
    fs.writeFileSync(path.join(dir, f), "");
  }
  fs.writeFileSync(path.join(dir, "tinydock.cfg"), 'kernel: "kernel-tinydock.bin", cmdline: "", fs0: { file: "rootfs" }');
  fs.writeFileSync(path.join(dir, "bochs.wasm"), Buffer.from([
    0,97,115,109,1,0,0,0, 5,3,1,0,1, 7,5,1,1,name.charCodeAt(0),2,0,
  ]));
  fs.writeFileSync(path.join(dir, "bochs.js"), `
    globalThis.WebSocket = class {
      constructor(url) { require("node:assert/strict").equal(url, "ws://test"); }
    };
    require("node:assert/strict").ok(Module.tdCmdline.split(" ").includes("noapictimer"));
    Module.instantiateWasm({}, instance => {
      Module.HEAPU8 = new Uint8Array(instance.exports.${name}.buffer);
      Module.getWasmTableEntry = () => () => {};
      Module.__emscripten_stack_restore = () => {};
      globalThis.net_set_carrier = () => {};
      Module._td_run = () => {
        require("node:assert/strict").ok(globalThis.net_state);
        return 1;
      };
      Module.postRun[0]();
    });
  `);
  return encode(dir, {
    ...compatibility(dir), abi: bochsAbi, emulatorFiles: bochsPins(dir), docker: true, ip: "10.0.2.15",
  }, {
    engine: "bochs", size: 65536, stack: 1024, monotonic: 1, next: 2, fds: [],
    poll: { handle: 1, arg: 0, callback: 0 },
  }, () => Buffer.alloc(65536));
}

test("Bochs keeps early relay readiness and switches compiled builds", { timeout: 10000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-bochs-"));
  const env = process.env;
  t.after(() => {
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const name of ["a", "b"]) {
    const dir = path.join(root, name);
    process.env = { ...env, TINYDOCK_BOCHS_DIR: dir };
    const manifest = fixture(dir, name);
    const vm = new SnapshotVM({ distDir: dir, manifest, restoreDir: dir, netUrl: null }).start();
    const timeout = setTimeout(() => vm.terminate(), 4000);
    try {
      // Synchronous delivery queues this ahead of the compilation promise.
      vm.worker.postMessage({ type: "relay-ready", url: "ws://test" });
      assert.equal((await vm.ready).emulator, manifest.emulator);
    } finally {
      clearTimeout(timeout);
      await vm.terminate();
    }
  }
});

test("Bochs captures the initial resume capability on a later plain poll", { timeout: 10000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "td-bochs-capture-"));
  const env = process.env;
  t.after(() => {
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const supported of [true, false]) {
    const dir = path.join(root, String(supported));
    process.env = { ...env, TINYDOCK_BOCHS_DIR: dir };
    fixture(dir, "a");
    // Simulate a booted agent after a setup job consumed its first poll.
    fs.writeFileSync(path.join(dir, "bochs.js"), `
      Module.HEAPU8 = new Uint8Array(65536);
      Module.HEAPU8.set([42, 99]);
      ${supported ? "Module._td_clear_free = () => { Module.HEAPU8[1] = 0; };" : ""}
      Module.FS = { streams: [] };
      Module._emscripten_stack_get_current = () => 1024;
      Module.tdNextRequest = 3;
      Module.tdRequests = new Map([[2, {
        url: "http://tinydock.local/agent/poll", arg: 0, onload: 1
      }]]);
      Module.postRun[0]();
      require("node:worker_threads").parentPort.postMessage({
        type: "agent-hello", info: ${supported ? '{resume: "1"}' : "{}"}
      });
    `);
    const vm = new SnapshotVM({ distDir: dir, manifest: { ...compatibility(dir), docker: false } }).start();
    const dest = path.join(dir, "capture");
    try {
      await vm.ready;
      const manifest = await vm.capture(dest, AbortSignal.timeout(3000));
      let heap;
      const state = await decode(dest, manifest, size => heap = Buffer.alloc(size));
      assert.equal(state.poll.resumeAgent, supported);
      assert.deepEqual([...heap.subarray(0, 2)], [42, supported ? 0 : 99]);
    } finally { await vm.terminate(); }
  }
});
