import { hash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { noSockets } from "./registry.mjs";

function parseSize(value) {
  const m = /^(\d+(?:\.\d+)?)(?:([KMGT])(?:i?B)?|B)?$/i.exec(value.trim());
  if (!m) throw new Error(`invalid --disk-size: ${value}`);
  const power = m[2] ? "KMGT".indexOf(m[2].toUpperCase()) + 1 : 0;
  const bytes = Math.floor(Number(m[1]) * 1024 ** power);
  if (!Number.isSafeInteger(bytes) || bytes < 4096) throw new Error(`invalid --disk-size: ${value}`);
  return bytes;
}

// virtio-blk needs both a guest image and an emulator build that support
// it. An explicit --disk-driver virtio fails on older builds. The default
// falls back to NBD there and returns a note to print.
export function chooseDiskDriver(requested, distDir, bochsDir) {
  if (requested === "nbd") return { virtio: false };
  const missing = [];
  if (!/\bvirtio_blk:\s*1,/.test(fs.readFileSync(path.join(distDir, "tinydock.cfg"), "utf8")))
    missing.push("guest image built with virtio-blk support");
  if (!fs.readFileSync(path.join(bochsDir, "bochs.js"), "utf8").includes("_td_block_abi"))
    missing.push("tinydock-bochs build with virtio-blk support");
  if (!missing.length) return { virtio: true };
  if (requested === "virtio") throw new Error(`virtio requires a ${missing[0]}`);
  return { virtio: false, note: `using the NBD disk driver: virtio-blk needs a ${missing.join(" and a ")}` };
}

// Keep the same descriptor through boot so the worker never reopens a
// replacement file with permission to format it. The launcher owns the fd.
export function prepareDisk(file, requestedSize, { readOnly = false } = {}) {
  const p = path.resolve(file);
  const stat = fs.statSync(p, { throwIfNoEntry: false });
  if (!stat) {
    if (readOnly) throw new Error(`${p} does not exist. Create it first, without --disk-readonly.`);
    const size = parseSize(requestedSize);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const fd = fs.openSync(p, "wx+", 0o600);
    try {
      fs.ftruncateSync(fd, size);
    } catch (e) {
      fs.closeSync(fd);
      fs.unlinkSync(p);
      throw e;
    }
    return { path: p, fd, size: size - size % 4096, fresh: true };
  }

  if (!stat.isFile()) throw new Error(`${p} is not a regular file`);
  // Older guests format unrecognized disks. Check the ext superblock magic
  // and extents feature before handing them an existing file.
  const fd = fs.openSync(p, readOnly ? "r" : "r+");
  try {
    const size = fs.fstatSync(fd).size;
    const sb = Buffer.alloc(1024);
    if (!readOnly && isEmpty(fd)) return { path: p, fd, size: size - size % 4096, fresh: true, found: true };
    if (size < 4096 || fs.readSync(fd, sb, 0, sb.length, 1024) !== sb.length ||
        sb.readUInt16LE(0x38) !== 0xef53 || !(sb.readUInt32LE(0x60) & 0x40)) {
      throw new Error(`${p} is not a recognized ext4 image. Use a new path to create a disk.`);
    }
    return { path: p, fd, size: size - size % 4096, fresh: false, overlay: readOnly };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

// At the end: a new disk that the VM has never formatted (it says so by being
// ready) would only be in the way at the next start. Without the lock, it is another VM's.
export function dropUnused(disk) {
  if (disk.fresh && disk.locked && !disk.used) fs.rmSync(disk.path, { force: true });
}
// The same after a crash. Nothing was ever written to such a file.
const isEmpty = fd => {
  const start = Buffer.alloc(1 << 20);
  return fs.fstatSync(fd).blocks === 0 && fs.readSync(fd, start, 0, start.length, 0) > 4096 && start.every(byte => !byte);
};

const gigabytes = bytes => `${Number((bytes / 2 ** 30).toFixed(1))} GiB`;
// Like prepareDisk, for a disk that can be in any folder. Cards and sticks often
// have a file system (exFAT, FAT32) that cannot leave empty space out: the
// whole disk is then written now, which takes minutes and needs the room.
// Windows also takes the room at once, but quickly.
export async function openDisk(file, requestedSize, { readOnly = false, say = () => {}, step = 256 << 20,
  stat = fd => fs.fstatSync(fd), room = dir => { const { bavail, bsize } = fs.statfsSync(dir); return bavail * bsize; } } = {}) {
  const p = path.resolve(file);
  if (readOnly || fs.existsSync(p)) return prepareDisk(p, requestedSize, { readOnly });
  const wanted = parseSize(requestedSize), size = wanted - wanted % 4096;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const free = room(path.dirname(p)), fd = fs.openSync(p, "wx+", 0o600);
  const remove = () => { try { fs.closeSync(fd); } catch {} fs.rmSync(p, { force: true }); };
  const interrupted = () => { remove(); process.exit(130); }, signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, interrupted);
  try {
    let whole = false, told = Date.now();
    for (let done = 0; done < size;) {
      const first = !done;
      done = Math.min(done + step, size);
      await new Promise((resolve, reject) => fs.ftruncate(fd, done, error => error ? reject(error) : resolve()));
      if (first && (stat(fd).blocks ?? 0) * 512 >= done / 2) {
        whole = true;
        if (free < size) throw new Error(`files in ${path.dirname(p)} cannot leave empty space out, so a disk of ${gigabytes(size)} needs all of it now, and only ${gigabytes(free)} are free. Choose a smaller one, such as --disk-size 4G`);
        say(`creating ${p}. Files in this folder cannot leave empty space out, so it takes all ${gigabytes(size)} now. --disk-size 4G makes a smaller one`);
      }
      if (whole && done < size && Date.now() - told > 5000) { told = Date.now(); say(`${gigabytes(done)} of ${gigabytes(size)} are written. This can take minutes`); }
    }
    return { path: p, fd, size, fresh: true, whole };
  } catch (error) {
    remove();
    if (error.code === "EFBIG") throw new Error(`the file system of ${path.dirname(p)} has no room for files of ${gigabytes(size)}. FAT32 ends at 4 GiB: choose --disk-size 3G`);
    throw error;
  } finally { for (const signal of signals) process.off(signal, interrupted); }
}

// An exclusive local socket keyed by file identity also covers hard links.
// Linux abstract sockets and Windows named pipes disappear on process exit;
// elsewhere a stale socket file is removed when nothing answers on it.
// Read-only users share the lock: the first one listens and greets, the
// others stay connected and one of them takes over when it leaves.
export async function lockDisk(disk, { shared = false, onLost } = {}) {
  const { dev, ino } = fs.fstatSync(disk.fd, { bigint: true });
  const name = `tinydock-${dev}-${ino}`;
  const files = process.platform !== "linux" && process.platform !== "win32";
  const address = process.platform === "linux" ? `\0${name}`
    : process.platform === "win32" ? `\\\\.\\pipe\\${name}`
    : path.join(os.tmpdir(), name + ".sock");
  const inUse = () => Object.assign(new Error(`${disk.path} is already in use by another tinydock instance`), { code: "EBUSY" });
  let held, closed = false;

  // Ask first: Wine lets a second process create the same named pipe, so
  // EADDRINUSE alone does not prove exclusivity there.
  const join = () => new Promise((resolve, reject) => {
    const socket = net.connect(address);
    let joined = false;
    socket.once("error", (e) => {
      // A socket file left by a crashed launcher refuses connections.
      if (e.code === "ECONNREFUSED" && files) {
        try { fs.unlinkSync(address); } catch {}
      }
      if (!joined) resolve(null);
    });
    socket.once("connect", () => {
      if (!shared) { socket.destroy(); reject(inUse()); }
    });
    socket.once("data", () => {
      joined = true;
      socket.unref();
      resolve({ close: () => socket.destroy() });
    });
    // An exclusive holder hangs up without a greeting.
    socket.once("close", () => {
      if (!joined) reject(inUse());
      else if (!closed) acquire().catch((e) => onLost?.(e));
    });
  });
  const listen = () => new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      if (!shared) return socket.destroy();
      sockets.add(socket);
      socket.unref();
      socket.on("error", () => {});
      socket.once("close", () => sockets.delete(socket));
      socket.write("shared");
      socket.resume();
    });
    server.unref();
    server.once("error", reject);
    server.listen(address, () => resolve({ close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    } }));
  });
  // In a sandbox that forbids these sockets: files that name the process
  function lockFile() {
    const folder = os.tmpdir(), own = path.join(folder, `${name}.${shared ? `${process.pid}-${randomUUID().slice(0, 8)}.shared` : "lock"}`);
    const alive = file => {
      let pid;
      try { pid = Number(fs.readFileSync(file, "utf8")); } catch { return false; }
      try { if (pid) process.kill(pid, 0); return true; } catch (e) { if (e.code === "EPERM") return true; }
      fs.rmSync(file, { force: true });
      return false;
    };
    const close = () => { process.off("exit", close); fs.rmSync(own, { force: true }); };
    if (!shared && alive(own)) throw inUse();
    try { fs.writeFileSync(own, String(process.pid), { flag: "wx", mode: 0o600 }); } catch (e) { throw e.code === "EEXIST" ? inUse() : e; }
    process.on("exit", close);
    // Each writes its own file first and then looks, so two never miss each other.
    const others = shared ? [`${name}.lock`] : fs.readdirSync(folder).filter(file => file.startsWith(name + ".") && file.endsWith(".shared"));
    if (others.some(file => alive(path.join(folder, file)))) { close(); throw inUse(); }
    return { close };
  }
  // Where sockets are files: between a look at an old one and its removal, another process could
  // have put its own there.
  async function oneByOne(step) {
    if (!files) return step();
    const turn = address + ".turn";
    for (;;) {
      try { fs.closeSync(fs.openSync(turn, "wx", 0o600)); break; } catch (e) { if (e.code !== "EEXIST") return step(); }
      const since = fs.statSync(turn, { throwIfNoEntry: false })?.mtimeMs;
      if (since < Date.now() - 5000) fs.rmSync(turn, { force: true }); // it crashed just then
      await new Promise(resolve => setTimeout(resolve, 5 + Math.random() * 10));
    }
    try { return await step(); } finally { fs.rmSync(turn, { force: true }); }
  }
  async function acquire() {
    for (let attempt = 0; ; attempt++) {
      try {
        held = await oneByOne(async () => await join() ?? await listen());
        break;
      } catch (e) {
        if (noSockets(e)) { held = lockFile(); break; }
        // Two read-only users can start listening at the same moment.
        if (e.code !== "EADDRINUSE") throw e;
        if (!shared || attempt === 20) throw inUse();
        await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40));
      }
    }
    if (closed) held.close();
  }
  await acquire();
  disk.locked = true;
  // Until now, another VM could have formatted it.
  if (disk.found) disk.fresh = isEmpty(disk.fd);
  return { close() { closed = true; held.close(); } };
}

// Restored snapshots and --disk-readonly share a disk without writing to it.
// Each VM keeps its own writes in RAM. A snapshot's blocks are also checked
// on first use.
export const diskBlock = 256 << 10;
const page = 16 << 10;
function savedDisk(disk) {
  const { fd, size, sums } = disk;
  const checked = new Uint8Array(Math.ceil(size / diskBlock));
  const written = new Map(); // page number -> bytes
  const block = Buffer.allocUnsafe(diskBlock);
  function exact(target, position) {
    for (let done = 0; done < target.length;) {
      const n = fs.readSync(fd, target, done, target.length - done, position + done);
      if (!n) throw new Error("short disk read");
      done += n;
    }
  }
  // target lies within one page, and so within one block.
  function base(target, position) {
    const index = Math.floor(position / diskBlock);
    if (!sums || checked[index]) return exact(target, position);
    const start = index * diskBlock;
    const bytes = block.subarray(0, Math.min(diskBlock, size - start));
    exact(bytes, start);
    if (!hash("sha256", bytes, "buffer").equals(sums.subarray(index * 32, index * 32 + 32))) {
      throw new Error("the snapshot's disk image is damaged (checksum mismatch)");
    }
    checked[index] = 1;
    bytes.copy(target, 0, position - start);
  }
  return (op, offset, buffer) => {
    for (let done = 0; done < buffer.length;) {
      const position = offset + done, index = Math.floor(position / page), at = position % page;
      const part = buffer.subarray(done, done + page - at);
      let own = written.get(index);
      if (op === "read") {
        if (own) own.copy(part, 0, at);
        else base(part, position);
      } else {
        if (!own) {
          own = Buffer.alloc(page);
          if (part.length < page) base(own.subarray(0, Math.min(page, size - index * page)), index * page);
          written.set(index, own);
        }
        part.copy(own, at);
      }
      done += part.length;
    }
  };
}

// Flushes that do not stop the VM: only the guest program that asked for one
// waits. done(number, failed) answers a flush after an fdatasync that began
// when it arrived or later, so what was written before it is on the disk.
export class DiskFlushes {
  #asked = [];
  #writing = false;
  #waiting = [];

  constructor(fd, done, sync = fs.fdatasync) {
    Object.assign(this, { fd, done, sync });
  }

  add(number) {
    this.#asked.push(number);
    if (!this.#writing) this.#write();
  }

  // Resolves when every flush has its answer.
  async idle() {
    if (this.#writing) await new Promise(resolve => this.#waiting.push(resolve));
  }

  #write() {
    const now = this.#asked;
    this.#asked = [];
    this.#writing = true;
    this.sync(this.fd, error => {
      for (const number of now) this.done(number, error);
      if (this.#asked.length) return this.#write();
      this.#writing = false;
      for (const resolve of this.#waiting.splice(0)) resolve();
    });
  }
}

// Synchronous requests run in order on the emulator worker. The launcher
// owns the descriptor. Guest offsets are limited to the advertised capacity.
export function diskIO(disk, op, offset, length, body) {
  const { fd, size } = disk;
  if (op === "flush") {
    // Also writes the metadata that is needed to read the data back.
    if (!disk.overlay) fs.fdatasyncSync(fd);
    return Buffer.alloc(0);
  }
  if (op !== "read" && op !== "write") throw new Error("bad disk op");
  // Linux nbd permits at most 65536 sectors per request.
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length <= 0 || length > 65536 * 512 ||
      offset > size - length) throw new Error("invalid disk range");
  const read = op === "read";
  const buffer = read ? body ?? Buffer.alloc(length) : body;
  if (buffer?.length !== length) throw new Error(`disk ${op}: got ${buffer?.length} of ${length}`);
  if (!read) disk.undo?.before(offset, length);
  if (disk.overlay) {
    disk.io ??= savedDisk({ ...disk, sums: disk.sums && Buffer.from(disk.sums) });
    // Buffer methods, also for a view of the emulator's heap.
    disk.io(op, offset, Buffer.from(buffer.buffer, buffer.byteOffset, length));
    return read ? buffer : Buffer.alloc(0);
  }
  let done = 0;
  while (done < length) {
    const n = read
      ? fs.readSync(fd, buffer, done, length - done, offset + done)
      : fs.writeSync(fd, buffer, done, length - done, offset + done);
    // Sparse holes read as zeros. EOF here means the image was truncated.
    if (!n) throw new Error(`short disk ${op}`);
    done += n;
  }
  return read ? buffer : Buffer.alloc(0);
}
