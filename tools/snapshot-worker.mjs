// Experimental only. Import the regular worker, then intercept Emscripten's
// imports before asynchronous WASM compilation completes.
import "../lib/emulator-worker.mjs";
import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import { digest, verifiedFile } from "./snapshot-format.mjs";
import v8 from "node:v8";
import zlib from "node:zlib";

const g = globalThis;
const { snapshot, restore } = workerData;
const pending = new Map();
const send = (msg) => parentPort.postMessage(msg);
const { wasmImports, Browser, Module } = g;
const wget = wasmImports.j;
let poll;
wasmImports.j = (...args) => {
  const handle = wget(...args);
  const xhr = Browser.wgetRequests[handle];
  if (xhr.url.pathname === "/agent/poll") {
    poll = { handle, arg: args[6], callback: args[8] };
  }
  return handle;
};

// Preserve the function-table index and argument, not a JS closure.
function schedule(func, arg, delay) {
  const timer = setTimeout(() => {
    pending.delete(timer);
    g.getWasmTableEntry(func)(arg);
  }, delay);
  pending.set(timer, { func, arg, due: performance.now() + delay });
}
wasmImports.l = schedule;

function capture() {
  const requests = Object.keys(Browser.wgetRequests);
  if (requests.length !== 1 || !Browser.wgetRequests[poll?.handle]) {
    setTimeout(capture, 5);
    return;
  }
  const now = performance.now();
  const timers = Array.from(pending.values(), ({ func, arg, due }) =>
    [func, arg, Math.max(0, due - now)]);
  if (!timers.length) throw new Error("Missing CPU continuation");
  const state = {
    timers, poll, monotonic: g._emscripten_get_now(), stack: g._emscripten_stack_get_current(),
    next: Browser.nextWgetRequestHandle, files: Browser.fbuf_table,
    nextFile: Browser.fbuf_next_handle, size: g.HEAPU8.length,
  };
  // Bound temporary memory during decompression.
  let bytes = 0;
  state.chunks = [];
  const block = 4 << 20;
  for (let offset = 0; offset < state.size; offset += block) {
    const data = zlib.zstdCompressSync(g.HEAPU8.subarray(offset, offset + block), {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
    });
    fs.writeFileSync(snapshot + "/" + state.chunks.length, data);
    state.chunks.push(digest(data));
    bytes += data.length;
  }
  const meta = v8.serialize(state);
  fs.writeFileSync(snapshot + "/state", meta);
  send({ type: "saved", bytes: bytes + meta.length, size: state.size,
    stateHash: digest(meta) });
  process.exit(0);
}

if (restore) {
  // preRun still sets up console and Ethernet, but must not boot a second kernel.
  Module.ccall = () => {};
  Module.onRuntimeInitialized = () => {
    const s = v8.deserialize(verifiedFile(snapshot + "/state", workerData.stateHash));
    if (!g.growMemory(s.size)) throw new Error("Cannot grow WASM memory");
    let offset = 0;
    for (let i = 0; i < s.chunks.length; i++) {
      const data = zlib.zstdDecompressSync(verifiedFile(snapshot + "/" + i, s.chunks[i]), { maxOutputLength: 4 << 20 });
      g.HEAPU8.set(data, offset);
      offset += data.length;
    }
    if (offset !== s.size) throw new Error("Incomplete RAM image");
    g.__emscripten_stack_restore(s.stack);
    Browser.fbuf_table = s.files;
    Browser.fbuf_next_handle = s.nextFile;
    Browser.nextWgetRequestHandle = s.next;
    // A fresh Node process has a different performance.timeOrigin. Resume
    // the emulator's monotonic clock where it stopped, leaving Date.now real.
    const resumedAt = performance.now();
    g._emscripten_get_now = () => s.monotonic + (performance.now() - resumedAt);
    for (const timer of s.timers) schedule(...timer);
    // Complete the saved long poll as an empty response. The guest retries.
    const ptr = g._malloc(0);
    g.getWasmTableEntry(s.poll.callback)(s.poll.handle, s.poll.arg, ptr, 0);
    g._free(ptr);
    send({ type: "restored" });
  };
} else {
  parentPort.on("message", (m) => { if (m.type === "save") capture(); });
}
