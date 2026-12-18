// Experimental only. Import the regular worker, then intercept Emscripten's
// imports before asynchronous WASM compilation completes.
import { pollAgent } from "../emulator-worker.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { snapshotTimers } from "./timers.mjs";
import { decodeTimings } from "./timing.mjs";
import { encode, decode, decodePacked } from "./codec.mjs";
const g = globalThis;
const { snapshot, restore } = workerData;
const callbacks = snapshotTimers((func, arg) => g.getWasmTableEntry(func)(arg));
const send = (msg) => parentPort.postMessage(msg);
const { wasmImports, Browser, Module } = g;
const wget = wasmImports.j;
let poll, resumeAgent = false;
wasmImports.j = (...args) => {
  const handle = wget(...args);
  const xhr = Browser.wgetRequests[handle];
  if (xhr.url.pathname === "/agent/poll") {
    // Only the first poll announces guest capabilities. Save the flag
    // with the verified continuation, never infer it from the host version.
    if (xhr.url.searchParams.get("resume") === "1") resumeAgent = true;
    poll = { handle, arg: args[6], callback: args[8], resumeAgent };
  }
  return handle;
};

wasmImports.l = callbacks.schedule;

function capture(dir) {
  const requests = Object.keys(Browser.wgetRequests);
  if (requests.length !== 1 || !Browser.wgetRequests[poll?.handle]) {
    setTimeout(capture, 5, dir);
    return;
  }
  const timers = callbacks.capture();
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
  callbacks.stop();
}

if (restore) {
  // Defer console and Ethernet until asynchronous decode has verified the
  // heap. A socket callback during restore could mutate partially loaded RAM.
  // null means the relay is binding concurrently. undefined means offline.
  const network = workerData.netUrl === null && new Promise(resolve => {
    parentPort.on("message", function ready(msg) {
      if (msg.type !== "relay-ready") return;
      parentPort.off("message", ready);
      resolve(msg.url);
    });
  });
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
      : await decode(snapshot, workerData.manifest, allocate, profile, {
        distDir: workerData.distDir, zeroFrom: g.HEAPU8.length,
      });
    send({ type: "snapshot-phase", phase: "resume", decode: profile?.finish() });
    for (const fn of [s.poll.callback, ...s.timers.map(t => t[0])]) {
      if (typeof g.getWasmTableEntry(fn) !== "function") throw new Error("Invalid callback");
    }
    if (network) workerData.netUrl = await network;
    connect();
    g.__emscripten_stack_restore(s.stack);
    Browser.fbuf_table = s.files;
    Browser.fbuf_next_handle = s.nextFile;
    Browser.nextWgetRequestHandle = s.next;
    // A fresh Node process has a different performance.timeOrigin. Resume
    // the emulator's monotonic clock where it stopped, leaving Date.now real.
    const resumedAt = performance.now();
    g._emscripten_get_now = () => s.monotonic + (performance.now() - resumedAt);
    callbacks.resume(s.timers);
    if (g.net_state) g.net_state.onPacket = callbacks.onPacket;
    // Reattach the captured long poll to the normal job queue. The parent
    // sends clock sync after hello, so the guest can run it on this poll.
    send({ type: "agent-hello", info: { ...workerData.manifest, resumeAgent: s.poll.resumeAgent === true } });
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
