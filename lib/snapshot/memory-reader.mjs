import fs from "node:fs";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { on } from "node:events";
import { block, check, checkEnd, openFile, readExact } from "./format.mjs";
import { endWorker, zstdWorker } from "./worker-end.mjs";

const depth = 3; // Bound concurrent Zstd jobs on the shared libuv thread pool.

// Record failures as results until the corresponding frame is consumed.
function inflateFrame(data) {
  return new Promise(resolve => {
    zlib.zstdDecompress(data, { maxOutputLength: block, chunkSize: block + 1 }, (error, bytes) => {
      // readExact gives each frame a dedicated buffer. Both the stored
      // hash and Zstd have consumed it, so release it without waiting for GC.
      data.buffer.transfer(0);
      resolve({ error, bytes });
    });
  });
}

export async function* memoryFrames({ dir, blob, size, zeroFrame }, profile) {
  const count = Math.ceil(size / block);
  const hash = createHash("sha256");
  const header = Buffer.alloc(4);
  const pending = [];
  let fd;
  function read(i) {
    profile?.start("read");
    const len = readExact(fd, 4, header).readUInt32LE();
    check(len <= block + 65536);
    const data = readExact(fd, len);
    profile?.start("storedHash");
    hash.update(header).update(data);
    return data;
  }
  try {
    profile?.start("read");
    const memory = openFile(dir + "/memory");
    fd = memory.fd;
    check(memory.size === blob.size);
    let next = 0;
    for (let i = 0; i < count; i++) {
      while (next < count && pending.length < depth) {
        const data = read(next++);
        profile?.start("other");
        // Only the exact locally encoded full zero frame qualifies.
        pending.push(zeroFrame && next * block <= size && data.equals(zeroFrame)
          ? { bytes: null } : inflateFrame(data));
      }
      profile?.start("ramWait");
      const { error, bytes } = await pending.shift();
      if (error) throw error;
      yield bytes;
    }
    profile?.start("read");
    checkEnd(fd);
    profile?.start("storedHash");
    check("sha256:" + hash.digest("hex") === blob.digest, "Memory pack checksum mismatch");
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export async function* parallelFrames(options, profile) {
  const worker = zstdWorker(new URL("./memory-reader-worker.mjs", import.meta.url), {
    workerData: options, execArgv: [],
  });
  const messages = on(worker, "message", { close: ["exit"] });
  try {
    for (;;) {
      profile?.start("ramWait");
      const { done, value } = await messages.next();
      check(!done, "Memory reader exited early");
      const [bytes] = value;
      // null represents a zero frame. Only the explicit end message
      // confirms that the reader checked EOF and the stored digest.
      if (bytes === undefined) return;
      worker.postMessage(null);
      yield bytes && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
    }
  } finally { await endWorker(worker); }
}
