// Experimental only. Import the regular worker, then intercept Emscripten's
// imports before asynchronous WASM compilation completes.
import { pollAgent } from "../emulator-worker.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { decodeTimings } from "./timing.mjs";
import { encode, decode, decodePacked } from "./codec.mjs";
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

function capture(dir) {
  const requests = Object.keys(Browser.wgetRequests);
  if (requests.length !== 1 || !Browser.wgetRequests[poll?.handle]) {
    setTimeout(capture, 5, dir);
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
  const manifest = encode(dir, workerData.manifest, state,
    (offset, length) => g.HEAPU8.subarray(offset, offset + length));
  send({ type: "saved", manifest });
  // Leave the worker paused until the controller terminates it.
  for (const timer of pending.keys()) clearTimeout(timer);
}

if (restore) {
  // Defer console and Ethernet until asynchronous decode has verified the
  // heap. A socket callback during restore could mutate partially loaded RAM.
  const connect = Module.preRun;
  Module.preRun = () => {};
  Module.ccall = () => {};
  Module.onRuntimeInitialized = () => {
    resume().catch(error => queueMicrotask(() => { throw error; }));
  };
  async function resume() {
    const allocate = size => {
      if (!g.growMemory(size)) throw new Error("Cannot grow WASM memory");
      return g.HEAPU8;
    };
    send({ type: "snapshot-phase", phase: "decode" });
    const profile = workerData.profileDecode ? decodeTimings() : undefined;
    const s = workerData.packDigest
      ? decodePacked(snapshot, workerData.packDigest, workerData.manifest, allocate, profile)
      : await decode(snapshot, workerData.manifest, allocate, profile);
    send({ type: "snapshot-phase", phase: "resume", decode: profile?.finish() });
    for (const fn of [s.poll.callback, ...s.timers.map(t => t[0])]) {
      if (typeof g.getWasmTableEntry(fn) !== "function") throw new Error("Invalid callback");
    }
    connect();
    g.__emscripten_stack_restore(s.stack);
    Browser.fbuf_table = s.files;
    Browser.fbuf_next_handle = s.nextFile;
    Browser.nextWgetRequestHandle = s.next;
    // A fresh Node process has a different performance.timeOrigin. Resume
    // the emulator's monotonic clock where it stopped, leaving Date.now real.
    const resumedAt = performance.now();
    g._emscripten_get_now = () => s.monotonic + (performance.now() - resumedAt);
    for (const timer of s.timers) schedule(...timer);
    // Reattach the captured long poll to the normal job queue. The parent
    // sends clock sync after hello, so the guest can run it on this poll.
    send({ type: "agent-hello", info: workerData.manifest });
    const job = await pollAgent();
    const ptr = g._malloc(job.length);
    if (!ptr && job.length) throw new Error("Cannot allocate restored agent response");
    try {
      g.HEAPU8.set(job, ptr);
      g.getWasmTableEntry(s.poll.callback)(s.poll.handle, s.poll.arg, ptr, job.length);
    } finally { g._free(ptr); }
  }
} else {
  parentPort.on("message", m => {
    if (m.type !== "save") return;
    workerData.manifest.ip = m.ip;
    capture(m.dir);
  });
}
