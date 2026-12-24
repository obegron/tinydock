// Keeps the unpacked, checked memory of a snapshot for later restores in this
// process. Unpacking and hashing costs several times the CPU of a copy, which
// matters when many short VMs start from one snapshot.
//
// It is in a file without a name in Linux's /dev/shm. The kernel then copies it
// into the VMs on several threads, and frees it when the process ends.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { block, check } from "./format.mjs";
import { imageStamp } from "../rootfs.mjs";

const read = promisify(fs.read), write = promisify(fs.write);

const IDLE = 60000; // forget it this long after the last VM
const kept = new Map(); // by snapshot and VM image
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

// What a VM worker needs, or undefined to restore as usual. The first one fills
// the file while it restores. Others that start meanwhile do not wait for it.
export function keepMemory(manifest, distDir, { free = process.availableMemory(), idle = IDLE } = {}) {
  // The first restore checks the image, too. Another one needs that again.
  const key = [manifest.id, distDir, imageStamp(distDir)].join("\n");
  let entry = kept.get(key);
  if (!entry) {
    if (free < 2 * manifest.heap) return;
    const fd = openMemory();
    if (fd === undefined) return;
    entry = { fd, users: 0 };
    kept.set(key, entry);
  } else if (!entry.index) return;
  clearTimeout(entry.timer);
  entry.users++;
  let done = false;
  return {
    data: { fd: entry.fd, index: entry.index },
    // From the worker, after all checks have passed. No index: there was no room.
    filled(index) { if (index) entry.index ??= index; else full = true; },
    // The VM has stopped.
    release() {
      if (done) return;
      done = true;
      entry.users--;
      const forget = () => { kept.delete(key); fs.closeSync(entry.fd); };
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
