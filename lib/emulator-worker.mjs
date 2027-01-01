// The worker runs the tinydock-bochs emulator. Its glue keeps TinyEMU's
// console, network and XHR entry points.
//
// The emulator does all of its I/O through XMLHttpRequest. We provide our own
// XHR that answers http://tinydock.local/ in-process:
//   /dist/<file>                   kernel, cfg, 9p root filesystem (read from disk)
//   /share?op=…&path=…             --share directory, for the guest's `tdio share` FUSE mount
//   /disk?op=read|write|flush      data disk (used by the guest's `tdio nbd`)
//   /file/<id>?off=&len=           host files the launcher exposes (fast pull)
//   /agent/poll, /agent/done       guest agent job queue (long poll)
//   /agent/halt                    console shell exited: shut down
//   /filter                       bounded gzip and gunzip streams
//   /clock                         wall-clock time in ms for the guest (`tdio clock`)
// Anything else goes out with fetch().
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { bochsScheduler } from "./bochs-scheduler.mjs";
import { HEAP_GUEST_MEM } from "./dist.mjs";
import { largePages } from "./large-pages.mjs";
import { DiskFlushes, diskIO } from "./disk.mjs";
import { DiskReset } from "./disk-reset.mjs";
import { Share } from "./share.mjs";
import { Compression } from "./compression.mjs";
import { rootFiles } from "./rootfs.mjs";
import { DiskUndo, SavedMemory } from "./checkpoint.mjs";
import { frameFor, outgoing } from "./link-packets.mjs";

const { distDir, cfg, mem, cmdline, disk, shareDir, bochsDir, kernelArgs, bootLog } = workerData;
const g = globalThis;
let bochs, jit; // jit: translates guest code
const post = (msg) => parentPort.postMessage(msg);

// ---- host resources --------------------------------------------------------
export const compression = new Compression();
let share = shareDir ? new Share(shareDir) : null;
const files = new Map(); // id -> path
const agentJobs = [];    // queued job texts
let composeAsked = false, composeProblem;
let agentWaiter = null;  // pending /agent/poll resolver
let life = 0; // counts up when the VM goes back to a checkpoint: older requests end there

function fileChunk(id, q) {
  const p = files.get(id);
  if (!p) throw new Error(`unknown file ${id}`);
  const off = Number(q.get("off") || 0);
  const len = Number(q.get("len") || 8 << 20);
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, off);
    post({ type: "file-read", id, end: off + n });
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function pollAgent() {
  if (agentJobs.length) return Buffer.from(agentJobs.shift());
  return new Promise((resolve) => {
    const timer = setTimeout(() => { agentWaiter = null; resolve(Buffer.from("")); }, 20000);
    agentWaiter = (job) => { clearTimeout(timer); agentWaiter = null; resolve(Buffer.from(job)); };
    agentWaiter.cancel = () => { clearTimeout(timer); agentWaiter = null; };
  });
}

// Returns a Buffer, or a Promise of one. Body (POST) must be consumed now:
// it is a view into the emulator heap.
function handleLocal(u, body) {
  const p = u.pathname;
  if (p === "/filter") return compression.handle(u.searchParams, body);
  if (p.startsWith("/dist/")) {
    const rel = decodeURIComponent(p.slice(6));
    const file = path.resolve(distDir, rel);
    if (!file.startsWith(path.resolve(distDir) + path.sep)) throw new Error("bad path");
    return fs.readFileSync(file);
  }
  if (p === "/disk") {
    if (!disk || disk.virtio) throw new Error("no NBD disk");
    const q = u.searchParams, op = q.get("op");
    return diskIO(disk, op, Number(q.get("off")), Number(q.get("len")), op === "write" ? body : undefined);
  }
  if (p === "/share") {
    if (!share) throw new Error("no share");
    return share.handle(u.searchParams, body);
  }
  if (p === "/compose") { // lib/compose.mjs. "ready", "wait", or what went wrong
    const state = files.has("compose") ? "ready" : composeProblem ?? "wait";
    if (state === "wait" && !composeAsked) { composeAsked = true; post({ type: "compose" }); }
    composeProblem = undefined;
    return Buffer.from(state);
  }
  if (p.startsWith("/file/")) return fileChunk(p.slice(6), u.searchParams);
  if (p === "/agent/poll") {
    const info = Object.fromEntries(u.searchParams);
    if (Object.keys(info).length) post({ type: "agent-hello", info });
    return pollAgent();
  }
  if (p === "/agent/done") {
    post({ type: "agent-done", id: u.searchParams.get("id"), rc: Number(u.searchParams.get("rc")),
           output: body ? Buffer.from(body).toString("utf8") : "" });
    return Buffer.from("ok");
  }
  if (p === "/clock") return Buffer.from(String(guestClock()));
  if (p === "/agent/halt") {
    post({ type: "halt" });
    return Buffer.from("ok");
  }
  if (p === "/agent/progress" || p === "/agent/output") {
    post({ type: p.slice(1).replace("/", "-"), id: u.searchParams.get("id"), output: body ? Buffer.from(body).toString("utf8") : "" });
    return Buffer.from("ok");
  }
  throw new Error(`no handler for ${p}`);
}

// The time the guest's clock should show now. The emulator's TSC follows the
// host's clock, so the guest owes no timer ticks (since tinydock-bochs 0.13).
let clockOffset = workerData.clockOffset ?? 0; // see lib/clock.mjs
function guestClock() { return Date.now() + clockOffset; }

// ---- XMLHttpRequest for the emulator ---------------------------------------
class XHR {
  life = life;
  open(method, url) {
    this.method = method;
    this.url = new URL(url, "http://tinydock.local/dist/");
  }
  setRequestHeader() {}
  abort() {}
  _finish(status, data) {
    if (this.life !== life) return;
    this.status = status;
    this.statusText = status === 200 ? "OK" : "Error";
    this.response = data ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : new ArrayBuffer(0);
    if (status === 200) this.onload?.({});
    else this.onerror?.({});
    bochs?.wake();
  }
  send(body) {
    if (this.url.hostname === "tinydock.local") {
      let r;
      try {
        r = handleLocal(this.url, body);
      } catch (e) {
        post({ type: "log", msg: `tinydock.local ${this.url.pathname}: ${e.message}` });
        setImmediate(() => this._finish(500, null));
        return;
      }
      Promise.resolve(r).then((buf) => {
        if (process.env.TD_DEBUG) post({ type: "log", msg: `${this.method} ${this.url.pathname}${this.url.search} body=${body?.length ?? 0} -> ${buf.length}` });
        this._finish(200, buf);
      }, () => this._finish(500, null));
      return;
    }
    // Root in the VM can ask for any address. Its network is the relay, with its limits.
    post({ type: "log", msg: `refused a request of the VM to ${this.url.origin}, past its network` });
    setImmediate(() => this._finish(403, null));
  }
}

// ---- globals the emulator glue expects --------------------------------------
const wasmJs = path.join(bochsDir, "bochs.js");
g.XMLHttpRequest = XHR;
g.require = createRequire(wasmJs);
g.__dirname = distDir;
g.__filename = wasmJs;
g.update_downloading = () => {};
g.graphic_display = null;
g.net_state = null;
let cols = 120, rows = 40;
g.term = {
  write: (s) => post({ type: "console", data: Buffer.from(s, "latin1") }),
  getSize: () => [cols, rows],
};

// Puts the characters of the serial port together to lines.
function bootLine() {
  let line = "";
  return code => {
    if (code === 10) { post({ type: "boot-log", line }); line = ""; }
    else if (code !== 13) line += String.fromCharCode(code);
  };
}

// For tinydock capture, see capture.mjs
let capturing = !!workerData.capture;
const seen = data => { if (capturing) post({ type: "packet", time: performance.timeOrigin + performance.now(), data: Uint8Array.from(data) }); };

// For tinydock link, see link.mjs
let peers = [], ownMac;

function Ethernet(url) {
  this.socket = new WebSocket(url);
  this.socket.binaryType = "arraybuffer";
  // A restored guest runs at once, often before the relay has answered, and
  // announces itself in one packet. When that gets lost, it waits a second.
  this.waiting = [];
  this.socket.onopen = () => {
    g.net_set_carrier(1);
    for (const packet of this.waiting.splice(0)) this.socket.send(packet);
  };
  this.socket.onclose = () => { g.net_set_carrier(0); post({ type: "log", msg: "relay connection closed" }); };
  this.socket.onerror = () => {};
  this.socket.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) {
      this.deliver(new Uint8Array(e.data));
    } else if (String(e.data).startsWith("ping:")) {
      this.socket.send("pong:" + String(e.data).slice(5));
    }
  };
}
Ethernet.prototype.deliver = function (buf) {
  seen(buf);
  // wasm returns addresses above 2 GiB as negative numbers.
  const p = g._malloc(buf.length) >>> 0;
  g.HEAPU8.set(buf, p);
  g.net_write_packet(p, buf.length);
  g._free(p);
  this.onPacket?.();
};
Ethernet.prototype.recv_packet = function (buf) {
  seen(buf);
  ownMac ??= Buffer.from(buf.subarray(6, 12));
  const linked = peers.length ? outgoing(buf, peers) : undefined;
  if (linked) {
    // Not now: the VM is still sending.
    if (linked.answer) { const now = life; setImmediate(() => { if (life === now) this.deliver(linked.answer); }); }
    if (linked.packet) post({ type: "link-packet", data: linked.packet });
    return;
  }
  if (this.socket.readyState === 1) this.socket.send(buf);
  else if (this.socket.readyState === 0 && this.waiting.length < 256) this.waiting.push(buf.slice()); // a copy: buf is emulator memory
};

// The relay can bind before the compiled module arrives. Retain its URL
// from the first message, even if the snapshot adapter is not ready yet.
const relay = workerData.netUrl === null ? Promise.withResolvers() : undefined;
export const relayReady = relay?.promise ?? workerData.netUrl;

parentPort.on("message", (m) => {
  switch (m.type) {
    case "relay-ready":
      relay?.resolve(m.url);
      break;
    case "console":
      for (const c of m.data) g.console_write1?.(c);
      bochs?.wake();
      break;
    case "resize":
      cols = m.cols; rows = m.rows;
      g.console_resize_event?.();
      break;
    case "jit":
      jit?.set(m.options);
      post({ type: "jit", report: jit?.report() });
      break;
    case "capture":
      capturing = m.on;
      break;
    case "links":
      peers = m.peers;
      break;
    case "link-packet":
      if (ownMac && !left) g.net_state?.deliver(frameFor(m.data, ownMac));
      break;
    case "compose":
      composeAsked = false;
      if (m.path) files.set("compose", m.path); else composeProblem = m.problem;
      break;
    case "file":
      if (m.path) files.set(m.id, m.path); else files.delete(m.id);
      break;
    case "checkpoint":
    case "prepare-reset":
    case "leave":
    case "revert": {
      const done = result => post({ type: "checkpoint-done", id: m.id, ...result });
      Promise.resolve(m.type === "revert" ? revert(m.name) : m.type === "prepare-reset" ? prepareReset(m.name, m.record) : m.type === "leave" ? leave(m.patience) : checkpoint(m.name, m.undoFile, m.hold)).then(result => done({ result }), error => done({ error: error.message }));
      break;
    }
    case "cancel-reset":
      try { reset?.cancel(); } catch (error) { post({ type: "checkpoint-done", id: m.id, error: error.message }); break; }
      reset = undefined;
      // falls through
    case "release":
      if (held) { held = false; goOn(); }
      post({ type: "checkpoint-done", id: m.id, result: {} });
      break;
    case "share":
      try { share = m.dir ? new Share(m.dir) : null; } catch (error) { post({ type: "checkpoint-done", id: m.id, error: error.message }); break; }
      post({ type: "checkpoint-done", id: m.id, result: {} });
      break;
    case "clock":
      clockOffset = m.offset;
      post({ type: "checkpoint-done", id: m.id, result: {} });
      break;
    case "forget":
      forget(m.name);
      post({ type: "checkpoint-done", id: m.id, result: {} });
      break;
    case "pause":
    case "resume":
      post({ type: "checkpoint-done", id: m.id, ...(m.type === "pause" ? pause() : resume()) });
      break;
    case "agent-job":
      if (agentWaiter) agentWaiter(m.job); else agentJobs.push(m.job);
      bochs?.wake();
      break;
  }
});

// ---- checkpoints -----------------------------------------------------------
// As for a snapshot (lib/snapshot/bochs.mjs), but the VM goes on, and can go
// back later without a new process.
const checkpointsByName = new Map();
function forget(name) {
  const gone = checkpointsByName.get(name);
  checkpointsByName.delete(name);
  if (gone?.undo) { undoLogs.delete(gone.undo); gone.undo.close(); }
  // Node sees no hurry, because the pages are not in its own heap.
  if (gone) setTimeout(() => {
    setFlagsFromString("--expose-gc");
    runInNewContext("gc")();
  }, 100).unref();
}
const undoLogs = new Set();
const beforeWrite = { before(offset, length) { for (const log of undoLogs) log.before(offset, length); } };
// Without the logs, which are for what the guest writes
function plainDisk(operation, bytes, offset) {
  disk.undo = undefined;
  try { diskIO(disk, operation, offset, bytes.length, bytes); } finally { disk.undo = beforeWrite; }
}
// Later answers to disk flushes, with emulators that can take them. A copy of
// the VM's memory must not hold an open one: nobody would answer it.
export const flushes = disk?.virtio && !disk.overlay ? new DiskFlushes(disk.fd, (number, error) => {
  if (error) post({ type: "log", msg: `virtio-blk: ${error.message}` });
  g.Module._td_block_done(number, error ? 1 : 0);
  bochs.wake();
}) : undefined;
const pollOf = requests => requests.length === 1 && new URL(requests[0][1].url).pathname === "/agent/poll" && requests[0];

// hold: the VM stands still afterwards until release. The VMs of a cluster go on
// only when all are saved: otherwise one could hold an answer that another has
// not sent yet.
let held = false;
async function checkpoint(name, undoFile, hold) {
  const M = g.Module;
  if (mem > HEAP_GUEST_MEM) throw new Error(`a checkpoint needs a VM with at most ${HEAP_GUEST_MEM} MiB`);
  // Only the agent's poll may be in flight: other requests have a continuation
  // in this worker, which would be missing later.
  const end = Date.now() + 10000;
  let poll;
  const ready = () => (poll = pollOf([...(M.tdRequests ?? [])])) && agentWaiter;
  for (;;) {
    if (ready()) {
      bochs.stop();
      await flushes?.idle();
      if (ready()) break;
      bochs.resume();
    }
    if (Date.now() > end) throw new Error("the VM is still busy with a file or a request");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  try {
    compression.assertIdle();
    jit?.capture();
    M._td_clear_free?.();
    const [handle, { arg, onload }] = poll;
    const memory = new SavedMemory(M.HEAPU8, [...checkpointsByName.values()].map(one => one.memory));
    const undo = disk && undoFile && new DiskUndo({ size: disk.size,
      read: (bytes, offset) => plainDisk("read", bytes, offset),
      write: (bytes, offset) => {
        for (const log of undoLogs) if (log !== undo) log.before(offset, bytes.length);
        plainDisk("write", bytes, offset);
      },
      open: () => { const fd = fs.openSync(undoFile, "wx+", 0o600); fs.unlinkSync(undoFile); return fd; } });
    forget(name);
    if (undo) { undoLogs.add(undo); disk.undo = beforeWrite; }
    checkpointsByName.set(name, { memory, undo, stack: M._emscripten_stack_get_current() >>> 0, monotonic: tdNow(), next: M.tdNextRequest,
      poll: { handle, url: poll[1].url, arg: arg >>> 0, onload },
      positions: M.FS.streams.map(stream => stream?.position) });
    held = !!hold;
    return { bytes: memory.bytes };
  } finally { if (!held) goOn(); }
}

// The guest's clock stands still too, so its programs do not notice.
let pausedAt;
function pause() {
  if (!bochs || !g.Module.tdRequests) return { error: "the VM is still starting" };
  if (pausedAt === undefined) {
    bochs.stop();
    pausedAt = tdNow();
    const at = pausedAt;
    g.Module.tdNow = () => at;
  }
  return { result: {} };
}
function resume() {
  if (pausedAt !== undefined) {
    const from = performance.now(), at = pausedAt;
    g.Module.tdNow = () => at + (performance.now() - from);
    pausedAt = undefined;
    goOn();
  }
  return { result: {} };
}

const tdNow = () => (g.Module.tdNow ? g.Module.tdNow() : performance.now());
function goOn() {
  if (jit) jit.set({ on: true });
  bochs.resume();
}

// Stops the VM and takes it off the network, before it goes back. The relay
// answers the end of a connection when it has passed on all that came before.
// So when all VMs of a cluster have left, no packet from now can reach one later.
let left; // { socket }
async function leave(patience = 2000) {
  const socket = g.net_state?.socket;
  bochs.stop();
  // From here on nothing from the time after the checkpoint reaches the guest.
  life++;
  agentWaiter?.cancel();
  agentJobs.length = 0;
  compression.clear();
  if (socket) {
    g.net_state.onPacket = undefined;
    socket.onopen = socket.onmessage = socket.onclose = null;
    if (socket.readyState !== WebSocket.CLOSED) {
      // The relay gives the address to one connection at a time.
      const closed = new Promise(resolve => { socket.onclose = () => resolve(true); setTimeout(resolve, patience).unref(); });
      socket.close();
      if (!await closed && patience > 2000) throw new Error("the VM's network did not close");
    }
  }
  left = { socket };
  return {};
}

// What can run out of room, before anything else of a reset: the old blocks are then in a file
// beside the disk, see disk-reset.mjs. The VM stands still from here to revert(), or to
// cancel-reset, after which it goes on as if nothing had been.
let reset;
async function prepareReset(name, record) {
  const { undo } = checkpointsByName.get(name) ?? {};
  bochs.stop();
  held = true;
  await flushes?.idle();
  if (!undo?.blocks.size) return {};
  const places = undo.places();
  // For the other checkpoints these blocks change, too.
  for (const log of undoLogs) if (log !== undo) for (const [offset, length] of places) log.before(offset, length);
  reset = DiskReset.prepare(disk, places, undo.old(), record);
  reset.mark();
  return {};
}

async function revert(name) {
  const M = g.Module;
  const saved = checkpointsByName.get(name);
  if (!saved) throw new Error("the VM has no such checkpoint");
  if (!left) await leave();
  const { socket } = left;
  left = undefined;
  // Jobs that came since leave() are for the time after the reset.
  // Their numbers come again after the reset.
  await flushes?.idle();
  jit?.capture();
  const { undo } = saved;
  if (undo?.blocks.size && !disk.overlay && !reset) throw new Error("the disk is not prepared for a reset");
  reset?.apply();
  const diskBytes = (reset ? undo.clear() : undo?.restore()) ?? 0, changed = saved.memory.restore(M.HEAPU8);
  reset = undefined;
  held = false;
  M.__emscripten_stack_restore(saved.stack);
  M.FS.streams.forEach((stream, fd) => { if (stream && saved.positions[fd] !== undefined) stream.position = saved.positions[fd]; });
  // The poll that was open then is open again.
  const { handle, url, arg, onload } = saved.poll, mine = life, requests = M.tdRequests = new Map([[handle, { url, arg, onload }]]);
  M.tdNextRequest = saved.next;
  const from = performance.now(), { monotonic } = saved;
  M.tdNow = () => monotonic + (performance.now() - from);
  if (socket) {
    g.net_state = new Ethernet(socket.url);
    g.net_state.onPacket = bochs.wake;
  }
  // Complete it with the next job.
  Promise.resolve(pollAgent()).then(job => {
    if (mine !== life) return;
    requests.delete(handle);
    const ptr = M._malloc(job.length) >>> 0;
    M.HEAPU8.set(job, ptr);
    M.getWasmTableEntry(onload)(handle, arg, ptr, job.length);
    M._free(ptr);
    bochs.wake();
  });
  goOn();
  return { changed, disk: diskBytes };
}

// Bochs: the guest runs in slices (td_run) on this event loop, so XHR
// replies, relay packets and console input arrive between slices. BIOS POST,
// then the boot sector in tdboot.img has Bochs copy the kernel into RAM.
function startBochs() {
  // Snapshots: lib/snapshot/bochs.mjs installs these hooks before importing
  // this worker. A restore skips main() and decodes the captured heap instead.
  const hooks = g.tdSnapshotHooks;
  if (workerData.restore && !hooks) throw new Error("Bochs restore needs lib/snapshot/bochs.mjs");
  const text = fs.readFileSync(path.join(distDir, cfg), "utf8");
  const field = (re, what) => {
    const m = re.exec(text);
    if (!m) throw new Error(`${cfg}: no ${what}`);
    return m[1];
  };
  const kernel = fs.readFileSync(path.join(distDir, field(/\bkernel:\s*"([^"]+)"/, "kernel")));
  const root = field(/\bfs0:\s*\{\s*file:\s*"([^"]+)"/, "fs0 file");
  // Bochs synchronizes the PIT to real time. Linux can sometimes accept
  // the instruction-driven local APIC timer at boot, making an idle guest
  // run several times faster than the host. Keep APIC interrupt routing.
  // Settings of the user can stop the kernel early. This port says why.
  const serial = bootLog || kernelArgs;
  const line = [field(/\bcmdline:\s*"([^"]*)"/, "cmdline"), cmdline,
    disk?.virtio && "TD_VIRTIO_BLK=1", "noapictimer",
    // RAM above 4 GiB makes Linux set aside 64 MiB for devices that cannot
    // reach it. The VirtIO devices can.
    mem > HEAP_GUEST_MEM && "swiotlb=noforce",
    // A serial port works from the kernel's first moments, the usual console
    // only when its driver has started.
    bootLog && "loglevel=7", serial && "earlycon=uart8250,io,0x3f8,115200n8 keep_bootcon",
    kernelArgs].filter(Boolean).join(" ");
  const bochsrc = [
    mem > HEAP_GUEST_MEM ? `memory: guest=${mem}, host=${HEAP_GUEST_MEM}, block_size=32` : `megs: ${mem}`,
    // The launcher always boots tdboot.img. Skip the BIOS F12 menu wait.
    "romimage: file=/pack/BIOS-bochs-latest, options=fastboot",
    "vgaromimage: file=/pack/VGABIOS-lgpl-latest",
    "pci: enabled=1, chipset=i440fx",
    "floppya: 1_44=/pack/tdboot.img, status=inserted",
    "boot: floppy",
    "mouse: enabled=0",
    // The guest has no PS/2 keyboard input. The default 250 µs serial delay
    // polls the 8042 controller 4,000 times a second, even while idle.
    "keyboard: serial_delay=10000",
    "cpu: count=1, ips=200000000, model=corei7_haswell_4770, reset_on_triple_fault=0",
    "clock: sync=realtime, time0=utc",
    "display_library: nogui",
    "vga: extension=none, update_freq=1",
    serial ? "com1: enabled=1, mode=file, dev=/dev/td-boot-log" : "com1: enabled=0",
    "log: /dev/null",
    "panic: action=fatal",
    "error: action=report",
  ].join("\n") + "\n";
  bochs = bochsScheduler(() => jit ? jit.run() : g.Module._td_run(), () => post({ type: "halt" }),
    () => g.Module._td_idle_usec?.());
  // A restored heap already holds the loaded root filesystem.
  let fsReady = !!workerData.restore, runtimeReady = false;
  const go = () => { if (fsReady && runtimeReady) bochs.start(); };
  const control = {
    stop: bochs.stop,
    resume: bochs.resume,
    connect: (url = workerData.netUrl) => {
      if (!url) return;
      // The link was up at capture. Linux drops packets while it is down.
      if (!workerData.restore) g.net_set_carrier(0);
      g.net_state = new Ethernet(url);
      g.net_state.onPacket = bochs.wake;
    },
    start: () => {
      if (!workerData.restore) largePages(g.Module.HEAPU8.buffer);
      if (workerData.jit) {
        const { driver, options } = workerData.jit;
        jit = g.require(driver).start(g.Module, { ...options, log: msg => post({ type: "log", msg }) });
      }
      runtimeReady = true;
      go();
    },
    // Snapshots hold no translated code, so they restore with and without it.
    beforeCapture: () => jit?.capture(),
  };
  const rootUrl = `http://tinydock.local/dist/${root}`;
  let booted = !!workerData.restore;
  g.Module = {
    noInitialRun: !!workerData.restore,
    locateFile: (f) => path.join(bochsDir, f),
    // The emulator asks for the kernel at each boot. A second one, after reboot -f, would
    // format a new disk again, and it fails later. So the VM ends, as when it is switched off.
    get tdKernel() {
      if (!booted) { booted = true; return kernel; }
      bochs.stop();
      post({ type: "halt", reboot: true });
    },
    tdCmdline: line,
    tdRootfsUrl: rootUrl,
    tdReadFile: rootFiles(path.join(distDir, root), rootUrl), // since tinydock-bochs 0.12
    // The kernel may keep contents of files that nobody has changed. Older images have a kernel
    // that shows wrong ones after O_APPEND.
    tdCacheFiles: /\bfile_cache:\s*1\b/.test(text), // since tinydock-bochs 0.22
    tdRootfsReady: () => { fsReady = true; go(); },
    tdDisk: disk?.virtio ? {
      size: disk.size,
      request(type, offset, bytes) {
        try {
          const op = type === 0 ? "read" : type === 1 ? "write" : type === 4 ? "flush" : null;
          if (!op) return 2;
          // For a flush, offset is its number.
          if (op === "flush" && flushes && g.Module._td_block_done) {
            flushes.add(offset);
            return -1;
          }
          diskIO(disk, op, offset, bytes.length, bytes);
          return 0;
        } catch (error) {
          post({ type: "log", msg: `virtio-blk: ${error.message}` });
          return 1;
        }
      },
    } : undefined,
    tdNetEnabled: !!workerData.netUrl,
    tdConsoleWrite: (bytes) => post({ type: "console", data: Buffer.from(bytes) }),
    tdConsoleSize: () => [cols, rows],
    print: (l) => post({ type: "log", msg: `bochs: ${l}` }),
    printErr: (l) => post({ type: "log", msg: `bochs: ${l}` }),
    preRun: [() => {
      const M = g.Module, FS = M.FS;
      if (disk?.virtio && M._td_block_abi?.() !== 1) throw new Error("Unsupported virtio-blk ABI");
      if (mem > HEAP_GUEST_MEM && !M._td_overflow_stat) {
        throw new Error(`This tinydock-bochs build supports at most ${HEAP_GUEST_MEM} MiB of guest RAM`);
      }
      FS.mkdir("/pack");
      for (const f of ["BIOS-bochs-latest", "VGABIOS-lgpl-latest", "tdboot.img"]) {
        FS.writeFile(`/pack/${f}`, fs.readFileSync(path.join(bochsDir, f)));
      }
      FS.writeFile("/pack/bochsrc", bochsrc);
      if (serial) FS.createDevice("/dev", "td-boot-log", null, bootLine());
      g.console_write1 = M.cwrap("console_queue_char", null, ["number"]);
      g.console_resize_event = M.cwrap("console_resize_event", null, []);
      g.net_write_packet = M.cwrap("net_write_packet", null, ["number", "number"]);
      g.net_set_carrier = M.cwrap("net_set_carrier", null, ["number"]);
    }],
    postRun: [() => {
      // Ethernet above uses globals; Bochs's glue keeps them on Module.
      for (const k of ["HEAPU8", "_malloc", "_free"]) {
        if (!(k in g)) Object.defineProperty(g, k, { get: () => g.Module[k], configurable: true });
      }
      if (hooks) return hooks.ready(control);
      control.connect();
      post({ type: "started" });
      control.start();
    }],
  };
  if (workerData.restore) {
    // The parent compiles the pinned build once and shares it (runtime.mjs).
    g.Module.instantiateWasm = (imports, receive) => {
      parentPort.on("message", function load(message) {
        if (message.type !== "emulator-module") return;
        parentPort.off("message", load);
        receive(new WebAssembly.Instance(message.module, imports), message.module);
      });
      return {};
    };
  }
  vm.runInThisContext(fs.readFileSync(wasmJs, "utf8"), { filename: "bochs.js" });
}

startBochs();
