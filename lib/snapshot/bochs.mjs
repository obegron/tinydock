// Experimental snapshots for the Bochs emulator.
//
// Bochs keeps all guest and device state in WASM memory, including the root
// filesystem (fs_net file data). Between td_run() slices the C stack is
// unwound, so a capture saves the heap plus a little host state: the stack
// pointer, the clock Bochs's realtime sync reads, the agent's pending long
// poll and the emulator's open files. A restore instantiates the same build,
// skips main(), decodes the heap, restores that state, and completes the
// captured poll with the next agent job.
import { parentPort, workerData } from "node:worker_threads";
import { decodeTimings } from "./timing.mjs";
import { encode, decode, decodePacked } from "./codec.mjs";
import { bochsAbi, bochsPins, check } from "./format.mjs";
import { largePages } from "../large-pages.mjs";
import { endWhenAsked } from "./worker-end.mjs";

const g = globalThis;
const send = (msg) => parentPort.postMessage(msg);
const { snapshot, restore } = workerData;
let control;
endWhenAsked();
parentPort.ref();

g.tdSnapshotHooks = {
  ready(c) {
    control = c;
    if (restore) {
      resume().catch(error => queueMicrotask(() => { throw error; }));
    } else {
      c.connect();
      send({ type: "started" });
      c.start();
    }
  },
};
const { pollAgent, relayReady, compression, flushes } = await import("../emulator-worker.mjs");

const now = () => (g.Module.tdNow ? g.Module.tdNow() : performance.now());
const pollPath = url => new URL(url).pathname === "/agent/poll";

async function capture(dir, resumeAgent) {
  const M = g.Module;
  const only = () => {
    const requests = [...(M.tdRequests ?? new Map())];
    return requests.length === 1 && pollPath(requests[0][1].url) && requests[0];
  };
  // Only the agent's long poll may be in flight: any other request carries
  // a JS continuation that a snapshot cannot represent.
  let request;
  for (;;) {
    if (only()) {
      control.stop();
      await flushes?.idle(); // nobody would answer an open flush later
      if ((request = only())) break;
      control.resume();
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  compression.assertIdle();
  control.beforeCapture();
  // Only the allocator knows which host-side WASM ranges are free.
  // Older Bochs builds capture those bytes unchanged.
  M._td_clear_free?.();
  const [handle, poll] = request;
  const fds = M.FS.streams.filter(st => st && st.fd > 2)
    .map(st => ({ fd: st.fd, path: st.path, flags: st.flags, position: st.position }));
  const state = {
    // Addresses above 2 GiB come back from wasm as negative numbers.
    engine: "bochs", size: M.HEAPU8.length, stack: M._emscripten_stack_get_current() >>> 0,
    monotonic: now(), next: M.tdNextRequest, fds,
    poll: { handle, arg: poll.arg >>> 0, callback: poll.onload, resumeAgent },
  };
  const manifest = encode(dir,
    { ...workerData.manifest, abi: bochsAbi, emulatorFiles: bochsPins(workerData.bochsDir) },
    state, (offset, length) => M.HEAPU8.subarray(offset, offset + length));
  send({ type: "saved", manifest });
  // Stay paused until the controller terminates the worker.
}

async function resume() {
  const M = g.Module, FS = M.FS;
  const allocate = size => {
    if (size > M.HEAPU8.length && !M._td_grow_heap(size)) throw new Error("Cannot grow WASM memory");
    largePages(M.HEAPU8.buffer); // before the snapshot fills it
    return M.HEAPU8;
  };
  send({ type: "snapshot-phase", phase: "decode" });
  const profile = workerData.profileDecode ? decodeTimings() : undefined;
  const state = workerData.packDigest
    ? decodePacked(snapshot, workerData.packDigest, workerData.manifest, allocate, profile)
    : decode(snapshot, workerData.manifest, allocate, profile, {
      distDir: workerData.distDir, zeroFrom: M.HEAPU8.length, keep: workerData.keep,
    });
  // Node loads its WebSocket implementation lazily. Overlap that work
  // with native decode, keeping the socket closed until verification.
  if (workerData.manifest.docker && !workerData.packDigest) void g.WebSocket;
  const s = await state;
  if (workerData.keep?.finished) send({ type: "kept", index: workerData.keep.done });
  send({ type: "snapshot-phase", phase: "resume", decode: profile?.finish() });
  check(s.engine === "bochs", "Not a Bochs snapshot");
  check(typeof M.getWasmTableEntry(s.poll.callback) === "function", "Invalid callback");
  M.__emscripten_stack_restore(s.stack);
  // Same files as at capture (startBochs wrote /pack), on the same descriptors.
  for (const f of s.fds) {
    const stream = FS.open(f.path, f.flags & ~0o1300); // without O_CREAT, O_EXCL, O_TRUNC
    if (stream.fd !== f.fd) {
      FS.dupStream(stream, f.fd);
      FS.close(stream);
    }
    FS.streams[f.fd].position = f.position;
  }
  M.tdRequests = new Map();
  M.tdNextRequest = s.next;
  // A fresh process has a different clock origin: continue Bochs's
  // realtime clock where it stopped. Date.now stays real.
  const resumedAt = performance.now();
  M.tdNow = () => s.monotonic + (performance.now() - resumedAt);
  control.connect(await relayReady);
  control.start();
  // true: the agent resumes clock and network; 2: it also takes the host's DNS.
  send({ type: "agent-hello", info: { ...workerData.manifest,
    resumeAgent: s.poll.resumeAgent === true || s.poll.resumeAgent === 2, resumeDns: s.poll.resumeAgent === 2 } });
  const job = await pollAgent();
  // Addresses above 2 GiB come back from wasm as negative numbers.
  const ptr = M._malloc(job.length) >>> 0;
  if (!ptr && job.length) throw new Error("Cannot allocate restored agent response");
  try {
    M.HEAPU8.set(job, ptr);
    M.getWasmTableEntry(s.poll.callback)(s.poll.handle, s.poll.arg, ptr, job.length);
  } finally { M._free(ptr); }
}

parentPort.on("message", m => {
  if (m.type !== "save") return;
  workerData.manifest.ip = m.ip;
  capture(m.dir, m.resumeAgent).catch(error => queueMicrotask(() => { throw error; }));
});
