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
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { bochsScheduler } from "./bochs-scheduler.mjs";
import { HEAP_GUEST_MEM } from "./dist.mjs";
import { diskIO } from "./disk.mjs";
import { Share } from "./share.mjs";
import { Compression } from "./compression.mjs";
import { rootFiles } from "./rootfs.mjs";

const { distDir, cfg, mem, cmdline, disk, shareDir, bochsDir } = workerData;
const g = globalThis;
let bochs, jit; // jit: translates guest code, with --jit
const post = (msg) => parentPort.postMessage(msg);

// ---- host resources --------------------------------------------------------
export const compression = new Compression();
const share = shareDir ? new Share(shareDir) : null;
const files = new Map(); // id -> path
const agentJobs = [];    // queued job texts
let agentWaiter = null;  // pending /agent/poll resolver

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

// The time the guest's clock should show now. After heavy work or a pause the
// emulator owes the guest timer ticks, and delivers them later. Without them
// in the answer the guest would first set its clock forward, then count the
// late ticks too, and the next resync would set it back by as much.
function guestClock() {
  const owed = globalThis.Module?._td_realtime_lag_usec?.() ?? 0;
  return Math.round(Date.now() - Math.max(0, owed) / 1000);
}

// ---- XMLHttpRequest for the emulator ---------------------------------------
class XHR {
  open(method, url) {
    this.method = method;
    this.url = new URL(url, "http://tinydock.local/dist/");
    this.headers = {};
  }
  setRequestHeader(k, v) { this.headers[k] = v; }
  abort() {}
  _finish(status, data) {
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
    const b = body ? Buffer.from(body) : undefined; // copy out of the heap
    fetch(this.url, { method: this.method, headers: this.headers, body: b })
      .then(async (res) => this._finish(res.status, new Uint8Array(await res.arrayBuffer())))
      .catch(() => this._finish(0, null));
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
      const buf = new Uint8Array(e.data);
      // wasm returns addresses above 2 GiB as negative numbers.
      const p = g._malloc(buf.length) >>> 0;
      g.HEAPU8.set(buf, p);
      g.net_write_packet(p, buf.length);
      g._free(p);
      this.onPacket?.();
    } else if (String(e.data).startsWith("ping:")) {
      this.socket.send("pong:" + String(e.data).slice(5));
    }
  };
}
Ethernet.prototype.recv_packet = function (buf) {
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
    case "file":
      if (m.path) files.set(m.id, m.path); else files.delete(m.id);
      break;
    case "agent-job":
      if (agentWaiter) agentWaiter(m.job); else agentJobs.push(m.job);
      bochs?.wake();
      break;
  }
});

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
  const line = [field(/\bcmdline:\s*"([^"]*)"/, "cmdline"), cmdline,
    disk?.virtio && "TD_VIRTIO_BLK=1", "noapictimer",
    // RAM above 4 GiB makes Linux set aside 64 MiB for devices that cannot
    // reach it. The VirtIO devices can.
    mem > HEAP_GUEST_MEM && "swiotlb=noforce"].filter(Boolean).join(" ");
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
    "com1: enabled=0",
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
    connect: (url = workerData.netUrl) => {
      if (!url) return;
      // The link was up at capture. Linux drops packets while it is down.
      if (!workerData.restore) g.net_set_carrier(0);
      g.net_state = new Ethernet(url);
      g.net_state.onPacket = bochs.wake;
    },
    start: () => {
      if (workerData.jit) {
        const { driver, options } = workerData.jit;
        jit = g.require(driver).start(g.Module, { ...options, log: msg => post({ type: "log", msg }) });
      }
      runtimeReady = true;
      go();
    },
    // Snapshots hold no translated code, so they restore with and without --jit.
    beforeCapture: () => jit?.capture(),
  };
  const rootUrl = `http://tinydock.local/dist/${root}`;
  g.Module = {
    noInitialRun: !!workerData.restore,
    locateFile: (f) => path.join(bochsDir, f),
    tdKernel: kernel,
    tdCmdline: line,
    tdRootfsUrl: rootUrl,
    tdReadFile: rootFiles(path.join(distDir, root), rootUrl), // since tinydock-bochs 0.12
    tdRootfsReady: () => { fsReady = true; go(); },
    tdDisk: disk?.virtio ? {
      size: disk.size,
      request(type, offset, bytes) {
        try {
          const op = type === 0 ? "read" : type === 1 ? "write" : type === 4 ? "flush" : null;
          if (!op) return 2;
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
