// Keeps the unpacked, checked memory of a snapshot for later restores of this
// user's processes. Unpacking and hashing costs several times the CPU of a copy,
// which matters when many short VMs start from one snapshot.
//
// It is in a file without a name in Linux's /dev/shm. The kernel then copies it
// into the VMs on several threads, and frees it when the last process that uses
// it ends, also after a crash. Others find it by a link to /proc/PID/fd/FD in a
// private folder. Only a process of the same user can open that, and such a
// process could change tinydock itself, too. The key holds the snapshot's
// identity, which covers the hash of the memory.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { block, check } from "./format.mjs";
import { imageStamp } from "../rootfs.mjs";

const read = promisify(fs.read), write = promisify(fs.write);

const IDLE = 60000; // forget it this long after the last VM
// For another one that fills the file. Only as long as it lives, but on a busy computer that
// can take a while, and a copy for each would be too much for its memory.
const PATIENCE = 60000;
const MAGIC = "tinydock kept memory 1\n";
const kept = new Map(); // by key
let full = false; // no room in /dev/shm: do not try again

function openMemory() {
  if (process.platform !== "linux" || full) return;
  const file = "/dev/shm/tinydock-" + randomUUID();
  try {
    const fd = fs.openSync(file, "wx+", 0o600);
    fs.unlinkSync(file);
    return fd;
  } catch { return undefined; }
}

const attempt = action => { try { return action(); } catch { return undefined; } };

// The links: KEY.fill while a process fills the file, then KEY.PID of each that has it open.
function linkFolder() {
  if (process.platform !== "linux") return;
  const dir = "/dev/shm/tinydock-" + process.getuid();
  attempt(() => fs.mkdirSync(dir, { mode: 0o700 }));
  const s = attempt(() => fs.lstatSync(dir));
  if (s?.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o77)) return dir;
}
const linkTo = fd => `/proc/${process.pid}/fd/${fd}`;
// The file behind a link, or undefined if its process has ended or closed it.
function behind(link) {
  const target = attempt(() => fs.readlinkSync(link));
  if (!/^\/proc\/\d+\/fd\/\d+$/.test(target)) return;
  if (/^\/dev\/shm\/tinydock-[0-9a-f-]{36} \(deleted\)$/.test(attempt(() => fs.readlinkSync(target)))) return target;
}

// After the blocks: what this is, and the place of each block.
const label = key => Buffer.from(MAGIC + key);
function finish(fd, key, index) {
  const data = Buffer.concat([label(key), Buffer.from(index.buffer, index.byteOffset, index.byteLength)]);
  return attempt(() => fs.writeSync(fd, data, 0, data.length, index.length * block)) === data.length;
}
function openKept(file, key, count) {
  const fd = attempt(() => fs.openSync(file, "r"));
  if (fd === undefined) return;
  const name = label(key), data = Buffer.alloc(name.length + count * 4), s = fs.fstatSync(fd);
  if (s.isFile() && s.uid === process.getuid() && attempt(() => fs.readSync(fd, data, 0, data.length, count * block)) === data.length &&
      data.subarray(0, name.length).equals(name)) {
    const index = new Int32Array(new Uint8Array(data.subarray(name.length)).buffer);
    if (index.every(at => at >= -1 && at < count)) return { fd, index };
  }
  fs.closeSync(fd);
}

// The memory of a process that has filled it.
function published(dir, key, count) {
  for (const name of attempt(() => fs.readdirSync(dir)) ?? []) {
    if (!name.startsWith(key + ".") || name.endsWith(".fill")) continue;
    const file = behind(path.join(dir, name)), found = file && openKept(file, key, count);
    if (found) return found;
  }
}

// Resolves to the memory another process has, or to nothing: then this one may
// fill its own. fill is the link that tells others to wait for that.
async function find(dir, key, count, { signal, patience }) {
  const end = performance.now() + patience, fill = path.join(dir, key + ".fill");
  // Processes that were killed leave their links.
  for (const name of attempt(() => fs.readdirSync(dir)) ?? []) if (!behind(path.join(dir, name))) attempt(() => fs.unlinkSync(path.join(dir, name)));
  for (;;) {
    const found = published(dir, key, count);
    if (found) return found;
    if (!fs.lstatSync(fill, { throwIfNoEntry: false })) return { fill };
    if (!behind(fill)) attempt(() => fs.unlinkSync(fill));
    else if (signal?.aborted || performance.now() > end) return {};
    else await sleep(15);
  }
}

const links = new Set();
const unlink = link => { if (links.delete(link)) attempt(() => fs.unlinkSync(link)); };
process.on("exit", () => { for (const link of links) unlink(link); });
function publish(dir, entry, key) {
  if (!dir) return;
  const link = path.join(dir, `${key}.${process.pid}`);
  attempt(() => fs.unlinkSync(link)); // of an earlier process with this number
  if (attempt(() => (fs.symlinkSync(linkTo(entry.fd), link), true))) links.add(entry.link = link);
}

async function open(manifest, key, options) {
  const count = Math.ceil(manifest.heap / block), dir = linkFolder();
  const join = found => {
    const entry = { fd: found.fd, index: found.index, users: 0, dir };
    publish(dir, entry, key);
    return entry;
  };
  for (;;) {
    const found = dir ? await find(dir, key, count, options) : {};
    if (found.index) return join(found);
    if (options.signal?.aborted || options.free < 2 * manifest.heap) return;
    const fd = openMemory();
    if (fd === undefined) return;
    const entry = { fd, users: 0, dir };
    if (!found.fill) return entry;
    if (attempt(() => (fs.symlinkSync(linkTo(fd), found.fill), true))) {
      links.add(entry.fill = found.fill);
      // One that finished after the look above has published its memory before it took
      // its link away, so now it can be seen.
      const late = published(dir, key, count);
      if (!late) return entry;
      unlink(entry.fill);
      fs.closeSync(fd);
      return join(late);
    }
    fs.closeSync(fd); // another process was faster
  }
}

// What a VM worker needs, or undefined to restore as usual. The first one fills
// the file while it restores, and others that start meanwhile wait for it.
export async function keepMemory(manifest, distDir, { free = process.availableMemory(), idle = IDLE, patience = PATIENCE, signal } = {}) {
  // The first restore checks the image, too. Another one needs that again.
  const key = createHash("sha256").update([manifest.id, path.resolve(distDir), imageStamp(distDir)].join("\n")).digest("hex");
  const first = !kept.has(key);
  if (first) kept.set(key, open(manifest, key, { free, patience, signal }).catch(() => undefined).then(entry => {
    if (!entry) { kept.delete(key); return; }
    entry.ready = new Promise(resolve => { entry.settle = resolve; });
    if (entry.index) entry.settle();
    kept.set(key, entry);
    return entry;
  }));
  const entry = await kept.get(key);
  if (!entry) return;
  if (!first && !entry.index) {
    let timer;
    await Promise.race([entry.ready, new Promise(resolve => { timer = setTimeout(resolve, patience); })]);
    clearTimeout(timer);
  }
  if (first || entry.index && kept.get(key) === entry) return use(key, entry, idle);
}

function use(key, entry, idle) {
  clearTimeout(entry.timer);
  entry.users++;
  let done = false;
  return {
    data: { fd: entry.fd, index: entry.index },
    // From the worker, after all checks have passed. No index: there was no room.
    filled(index) {
      if (!index) full = true;
      else if (!entry.index) {
        entry.index = index;
        if (finish(entry.fd, key, index)) publish(entry.dir, entry, key);
      }
      if (entry.fill) unlink(entry.fill);
      entry.settle();
    },
    // The VM has stopped.
    release() {
      if (done) return;
      done = true;
      entry.users--;
      const forget = () => {
        kept.delete(key);
        for (const link of [entry.fill, entry.link]) if (link) unlink(link);
        fs.closeSync(entry.fd);
        entry.settle();
      };
      if (!entry.index) forget();
      else if (!entry.users) entry.timer = setTimeout(forget, idle).unref();
    },
  };
}

// For a restore that fills the file: index holds the place of each block, or -1
// for zeros. Without room for it (/dev/shm is small in containers), later
// restores just work as usual.
export function keeper({ fd }, count) {
  const index = new Int32Array(count).fill(-1);
  let next = 0, failed = false;
  return {
    // Resolves when bytes may be used for something else.
    add(i, bytes) {
      if (failed) return;
      index[i] = next++;
      return write(fd, bytes, 0, bytes.length, index[i] * block)
        .then(({ bytesWritten }) => bytesWritten === bytes.length, () => false)
        .then(ok => {
          if (ok) return;
          failed = true;
          // Other programs need the room, too.
          try { fs.ftruncateSync(fd, 0); } catch {}
        });
    },
    get index() { return failed ? undefined : index; },
  };
}

// For a restore that uses it. Memory from zeroFrom on is known to be zero. The
// thread pool copies, and takes the page faults of the new memory.
export async function copyKept({ fd, index }, heap, zeroFrom, profile) {
  let next = 0, failure;
  async function lane() {
    while (next < index.length && !failure) {
      const i = next++, offset = i * block, length = Math.min(block, heap.length - offset);
      if (index[i] < 0) {
        if (offset < zeroFrom) heap.fill(0, offset, offset + length);
      } else try {
        const { bytesRead } = await read(fd, heap, offset, length, index[i] * block);
        check(bytesRead === length, "Kept snapshot memory is incomplete");
      } catch (error) { failure ??= error; }
      profile?.ram(length, index[i] >= 0);
    }
  }
  profile?.start("ramCopy");
  // Every read has to end before the memory is used or given up.
  await Promise.all(Array.from({ length: 4 }, lane));
  if (failure) throw failure;
  profile?.start("other");
}
